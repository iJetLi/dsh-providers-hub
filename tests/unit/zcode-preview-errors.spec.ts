/**
 * ZCode 可领取计划 preview 的**错误口径**（issue #285 / PR #286 双审 F1·F4·F6）。
 *
 * 硬要求（issue 原文）：鉴权失败（401）、业务码非 0、**字段缺失**与网络异常
 * 都要按错误提示暴露，**绝不伪装成空列表**。
 *
 * 本文件锁住四条容易被「只判 balances 空」写松的边界：
 * - `{code:0}` 缺 `data` / `data.plans` 非数组 ⇒ 抛错（不能当 `[]` 成功）；
 * - `{code:'0', data:{plans:[…]}}` 字符串业务码仍算成功；
 * - `balances:[]` + `plans` 非空 ⇒ **不得**设 `emptyQuota`（不是「暂无可用额度」）；
 * - marketing 回退：preview 抛 + marketing 空 ⇒ 抛原预览错误；marketing 非空 ⇒ 只返 marketing。
 */
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { ZcodeAuth } from '../../src/zcode-auth.js'
import { ZCODE } from '../../src/zcode-product.js'
import type { ZcodeCredential } from '../../src/zcode.js'
import { fetchZcodeBalance, fetchZcodeClaimablePlans } from '../../src/zcode-upstream.js'
import { createProviderCredits } from '../../src/provider-credits.js'
import { collectCreditBalances } from '../../src/jet-hub-rpc.js'

const CRED = { zcode_jwt: 'jwt', device_mid: 'mid', app_version: '3.14.4' } as ZcodeCredential

/** 按 URL 分派：`/preview` 用 previewBody，其余（balance）用 balanceBody。 */
function stubFetch(balanceBody: unknown, previewBody: unknown, previewStatus = 200) {
  return (async (url: string) => {
    if (String(url).includes('/preview')) {
      if (previewStatus !== 200) return new Response(null, { status: previewStatus })
      return Response.json(previewBody)
    }
    return Response.json(balanceBody)
  }) as unknown as typeof fetch
}

const EMPTY_BALANCE = { code: 0, data: { balances: [], plans: [] } }

async function panel(fetchImpl: typeof fetch) {
  const zcode = { fetchBalanceFor: () => fetchZcodeBalance(CRED, fetchImpl) }
  const impl = createProviderCredits({ zcode } as never).zcode!
  const [row] = await collectCreditBalances([{
    id: 'zcode-test', provider: 'zcode', nickname: 'test', enabled: true,
    credentialRef: 'ZCODE_TEST', createdAt: 1,
  } as never], undefined, {
    resolve: async () => ({ value: JSON.stringify(CRED) }) as never,
    fetchBalanceDetailed: () => impl.fetchBalanceDetailed!(CRED as never, {} as never),
  })
  return row!
}

describe('preview 返回体：字段缺失与结构异常一律是错误（F1 / M5）', () => {
  it('★★ {code:0} 缺 data ⇒ fetchZcodeClaimablePlans（签到路径）仍抛 —— 严格不走宽容分支', async () => {
    const bad = stubFetch(EMPTY_BALANCE, { code: 0 })
    await expect(fetchZcodeClaimablePlans(CRED, bad)).rejects.toThrow('可领取计划返回异常')
  })

  it('★★ 余额展示窄兼容：balances/plans 皆空 + preview 数字 code 0 且 data 缺席 ⇒ 无 previewError、暂无可用额度（2026-12-22 真机实测）', async () => {
    const compat = stubFetch(EMPTY_BALANCE, { code: 0, msg: 'ok', logid: 'x' })
    const b = await fetchZcodeBalance(CRED, compat)
    expect(b?.previewError).toBeUndefined()
    expect(b?.claimablePlans).toEqual([])
    expect(b?.emptyQuota).toBe(true)
    const row = await panel(compat)
    expect(row.balance).toBeNull()
    expect(row.error).toBeUndefined()
    expect(row.extra?.zcodeQuotaNote).toContain('暂无可用额度')
  })

  it('★★ 同一 preview（code 0 无 data）但余额有桶 ⇒ 仍记 previewError（缺 data 不能单独判断有没有套餐）', async () => {
    const withBucket = { code: 0, data: { balances: [{ total_units: 5, used_units: 1, remaining_units: 4, available_units: 4, unit_type: 'token' }], plans: [] } }
    const r = await fetchZcodeBalance(CRED, stubFetch(withBucket, { code: 0 }))
    expect(r?.buckets.length).toBe(1)
    expect(r?.previewError).toContain('可领取计划返回异常')
    expect(r?.emptyQuota).toBeUndefined()
  })

  it('★ 窄兼容不适用于字符串 code:"0" + data 缺席（仍记 previewError）', async () => {
    const r = await fetchZcodeBalance(CRED, stubFetch(EMPTY_BALANCE, { code: '0' }))
    expect(r?.previewError).toContain('可领取计划返回异常')
  })

  it('★★ data:{} / data:null 仍是错误（只有「整个 data 缺席」才走窄兼容）', async () => {
    for (const body of [{ code: 0, data: {} }, { code: 0, data: null }]) {
      const r = await fetchZcodeBalance(CRED, stubFetch(EMPTY_BALANCE, body))
      expect(r?.previewError).toContain('可领取计划返回异常')
    }
  })

  it('★★ data.plans 非数组（"abc"）⇒ 抛 + 面板行有 error，不得当空列表（M5）', async () => {
    const bad = stubFetch(EMPTY_BALANCE, { code: 0, data: { plans: 'abc' } })
    await expect(fetchZcodeClaimablePlans(CRED, bad)).rejects.toThrow('可领取计划返回异常')
    const row = await panel(bad)
    expect(row.balance).toBeNull()
    expect(row.error).toContain('可领取计划返回异常')
    expect(row.extra).toBeUndefined()
  })

  it('★★ preview 401 ⇒ 抛（含 HTTP 401），面板行报错', async () => {
    const denied = stubFetch(EMPTY_BALANCE, null, 401)
    await expect(fetchZcodeClaimablePlans(CRED, denied)).rejects.toThrow('401')
    const row = await panel(denied)
    expect(row.error).toContain('401')
    expect(row.extra).toBeUndefined()
  })

  it('★ 字符串业务码 code:"0" + 合法 plans ⇒ 成功解析（X8）', async () => {
    const ok = stubFetch(EMPTY_BALANCE, {
      code: '0',
      data: { plans: [{ plan_id: 'p1', priority: 3, entitlements: [{ grant_units: 100, unit_type: 'token' }] }] },
    })
    const plans = await fetchZcodeClaimablePlans(CRED, ok)
    expect(plans).toHaveLength(1)
    expect(plans[0]?.planId).toBe('p1')
    expect(plans[0]?.grantUnits).toBe(100)
  })
})

describe('emptyQuota 的边界（M6）', () => {
  it('★★ balances:[] 但 balance.plans 非空 ⇒ 不设 emptyQuota，不走「暂无可用额度」note', async () => {
    const balance = { code: 0, data: { balances: [], plans: [{ plan_id: 'weird' }] } }
    const r = await fetchZcodeBalance(CRED, stubFetch(balance, { code: 0, data: { plans: [] } }))
    expect(r).toBeDefined()
    expect(r?.emptyQuota, 'plans 非空就不是「空额度」').toBeUndefined()
    const row = await panel(stubFetch(balance, { code: 0, data: { plans: [] } }))
    expect(row.extra?.zcodeQuotaNote, '不得显示「暂无可用额度」').toBeUndefined()
    expect(row.error, '既无桶也无待生效计划时应如实报错').toBeTruthy()
  })

  it('对照：balances:[] 且 plans:[] 且 preview 无 plan ⇒ emptyQuota + muted note', async () => {
    const row = await panel(stubFetch(EMPTY_BALANCE, { code: 0, data: { plans: [] } }))
    expect(row.balance).toBeNull()
    expect(row.error).toBeUndefined()
    expect(row.extra?.zcodeQuotaNote).toContain('暂无可用额度')
  })
})

describe('collectCreditBalances：只有 zcodeQuotaNote 才能豁免「余额查询失败」（M12）', () => {
  it('★★ balance:null、error:undefined，但 extra 是别的字段（无 zcodeQuotaNote）⇒ 仍覆写成「余额查询失败」', async () => {
    const [row] = await collectCreditBalances([{
      id: 'a1', provider: 'gemini', nickname: 'g', enabled: true,
      credentialRef: 'GEMINI_ACCOUNT_A1', createdAt: 1,
    } as never], undefined, {
      resolve: async () => ({ value: '{}' }) as never,
      fetchBalanceDetailed: async () => ({
        balance: null,
        error: undefined,
        extra: { accountTier: { label: 'Pro', title: 'Google AI Pro' } },
      }),
    } as never)
    expect(row?.error).toBe('余额查询失败')
  })

  it('对照：带 zcodeQuotaNote 时不覆写', async () => {
    const [row] = await collectCreditBalances([{
      id: 'a1', provider: 'zcode', nickname: 'z', enabled: true,
      credentialRef: 'ZCODE_ACCOUNT_A1', createdAt: 1,
    } as never], undefined, {
      resolve: async () => ({ value: JSON.stringify(CRED) }) as never,
      fetchBalanceDetailed: async () => ({
        balance: null,
        error: undefined,
        extra: { zcodeQuotaNote: '暂无可用额度' },
      }),
    } as never)
    expect(row?.error).toBeUndefined()
    expect(row?.extra?.zcodeQuotaNote).toBe('暂无可用额度')
  })
})

/* ───────────── F6：fetchAllClaimablePlans 的 marketing 回退 ───────────── */

const CREDENTIAL: ZcodeCredential = {
  zcode_jwt: 'a.b.c',
  device_mid: '11111111-2222-4333-8444-555555555555',
  app_version: '3.14.3',
  source: 'plugin',
}

class FakeCredentials {
  readonly store = new Map<string, string>()
  async resolve(ref: string) {
    const value = this.store.get(ref)
    return value === undefined ? undefined : { value, source: 'fake' }
  }
  async describe(ref: string) { return { configured: this.store.has(ref), writable: true } }
  async set(ref: string, value: string) { this.store.set(ref, value) }
  async unset(ref: string) { this.store.delete(ref) }
}

async function makeAuth(fetchImpl: typeof fetch): Promise<ZcodeAuth> {
  const ctx = new Context()
  ctx.logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never
  const credentials = new FakeCredentials()
  ctx.provide('credentials', credentials as never)
  await credentials.set(ZCODE.defaultCredentialRef, JSON.stringify(CREDENTIAL))
  return new ZcodeAuth(ctx, { fetchImpl })
}

function makeCheckinFetch(options: { previewStatus: number; deliveries: unknown }): typeof fetch {
  return (async (url: string) => {
    if (url.includes('/event/report')) return Response.json({})
    if (url.includes('/marketing/touch')) {
      return Response.json({ code: 0, data: { deliveries: options.deliveries } })
    }
    if (url.includes('/billing/preview')) {
      if (options.previewStatus !== 200) return new Response(null, { status: options.previewStatus })
      return Response.json({ code: 0, data: { plans: [] } })
    }
    throw new Error(`桩 fetch 收到未预期的 URL：${url}`)
  }) as unknown as typeof fetch
}

const MARKETING_DELIVERY = {
  campaign_id: 'c-1024',
  banner: {
    buttons: [{
      action: { type: 'claim_zcode_plan', args: { plan_id: 'zcode-v3-start-plan-1024' } },
    }],
  },
}

describe('fetchAllClaimablePlans 的 marketing 回退（F6 / M15 / M16）', () => {
  it('★★ preview 抛 + marketing 空 ⇒ 抛原预览错误（含 401），不得吞成空列表', async () => {
    const auth = await makeAuth(makeCheckinFetch({ previewStatus: 401, deliveries: [] }))
    await expect(auth.fetchCheckinStatus()).rejects.toThrow('401')
  })

  it('★★ preview 抛 + marketing 非空 ⇒ 只返 marketing，不抛', async () => {
    const auth = await makeAuth(makeCheckinFetch({ previewStatus: 401, deliveries: [MARKETING_DELIVERY] }))
    const status = await auth.fetchCheckinStatus()
    expect(status.active).toBe(true)
    // plans 非空 ⇒ todayCheckedIn=false（若落成空数组会被误判为「今日已领」）。
    expect(status.todayCheckedIn).toBe(false)
  })
})
