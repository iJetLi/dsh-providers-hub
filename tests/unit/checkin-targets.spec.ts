import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { selectCheckinProviders } from '../../src/checkin-targets.js'
import { DEFAULT_AUTO_CHECKIN, createAutoCheckin, sanitizeAutoCheckin } from '../../src/auto-checkin.js'
import type { AutoCheckinDeps } from '../../src/auto-checkin.js'

function makePool(closed: readonly string[], accounts: Record<string, Array<{ enabled?: boolean }>>) {
  return {
    providerClosedFor: (id: string) => closed.includes(id),
    listAccounts: async (id: string) => accounts[id] ?? [],
  }
}

describe('checkin targets: 渠道级 opt-in 筛选', () => {
  it('开关关闭时仅去重，保持旧行为', async () => {
    const pool = makePool(['closed'], {})
    const result = await selectCheckinProviders(pool, ['a', 'closed', 'a', 'disabled'], false)
    expect(result).toEqual(['a', 'closed', 'disabled'])
  })

  it('开关打开时只保留已开启且有启用账号的渠道；老账号缺 enabled 视为启用', async () => {
    const pool = makePool(['closed'], {
      open: [{ enabled: true }, { enabled: false }],
      closed: [{ enabled: true }],
      disabled: [{ enabled: false }],
      legacy: [{ id: 'legacy' }],
      empty: [],
    })
    const result = await selectCheckinProviders(pool, ['open', 'closed', 'disabled', 'legacy', 'empty', 'open'], true)
    expect(result).toEqual(['open', 'legacy'])
  })

  it('单个渠道账号读取失败只跳过该渠道并告警，不拖垮整轮', async () => {
    const warnings: string[] = []
    const pool = {
      providerClosedFor: () => false,
      listAccounts: async (id: string) => {
        if (id === 'bad') throw new Error('pool corrupt')
        return [{ enabled: true }]
      },
    }
    const result = await selectCheckinProviders(pool, ['bad', 'open'], true, (message) => warnings.push(message))
    expect(result).toEqual(['open'])
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('bad')
  })

  it('非法候选输入拒绝，空数组合法返回空', async () => {
    const pool = makePool([], {})
    await expect(selectCheckinProviders(pool, ['a', 7 as never], true)).rejects.toThrow('providers 必须是字符串数组')
    await expect(selectCheckinProviders(pool, [], true)).resolves.toEqual([])
  })
})

describe('checkin scope setting: onlyOpenProviders', () => {
  it('sanitization: 只有 true 落盘，false 与脏数据删键', () => {
    expect(sanitizeAutoCheckin({ onlyOpenProviders: true }).onlyOpenProviders).toBe(true)
    expect(sanitizeAutoCheckin({ onlyOpenProviders: false }).onlyOpenProviders).toBeUndefined()
    expect(sanitizeAutoCheckin({ onlyOpenProviders: 'true' }).onlyOpenProviders).toBeUndefined()
    expect(DEFAULT_AUTO_CHECKIN.onlyOpenProviders).toBeUndefined()
  })

  it('createAutoCheckin.state 暴露生效值，setter 按 opt-in 落盘', async () => {
    let doc = sanitizeAutoCheckin(DEFAULT_AUTO_CHECKIN)
    const runner = createAutoCheckin({
      store: { kind: 'memory', load: () => ({ ...doc }), save: async (next) => { doc = next } },
      listProviderIds: async () => [],
      claim: async () => ({ ok: true, value: { results: [], summary: { claimed: 0, totalCredit: 0, alreadyClaimed: 0, inactive: 0, failed: 0 } } }),
      delayMs: 0,
    })
    expect(runner.state().onlyOpenProviders).toBe(false)
    await runner.setOnlyOpenProviders(true)
    expect(runner.state().onlyOpenProviders).toBe(true)
    await runner.setOnlyOpenProviders(false)
    expect(runner.state().onlyOpenProviders).toBe(false)
    expect(doc.onlyOpenProviders).toBeUndefined()
  })
})

describe('auto checkin zero targets: 全被筛掉与账号池真空', () => {
  function makeRunner(initial: Partial<import('../../src/auto-checkin.js').AutoCheckinDoc>, hasAccounts: boolean) {
    let doc = sanitizeAutoCheckin({ ...DEFAULT_AUTO_CHECKIN, enabled: true, ...initial })
    let claims = 0
    const runner = createAutoCheckin({
      store: { kind: 'memory', load: () => ({ ...doc }), save: async (next) => { doc = next } },
      listProviderIds: async () => [],
      hasAccountCandidates: async () => hasAccounts,
      claim: async () => {
        claims += 1
        return { ok: true, value: { results: [], summary: { claimed: 0, totalCredit: 0, alreadyClaimed: 0, inactive: 0, failed: 0 } } }
      },
      now: () => Date.UTC(2026, 11, 7, 1, 5, 0),
      delayMs: 0,
    } satisfies AutoCheckinDeps)
    return { runner, claims }
  }

  it('有账号但全部被筛掉：推进当前时段水位线，不重试', async () => {
    const { runner, claims } = makeRunner({ onlyOpenProviders: true }, true)
    await runner.runIfDue()
    expect(claims).toBe(0)
    expect(runner.state().ranToday).toBe(true)
    expect(runner.state().lastSlot).toContain('#09:00')
    expect(runner.state().lastResult).toContain('没有已开启且存在启用账号')
  })

  it('账号池真空：保留旧重试语义，不推进水位线', async () => {
    const { runner, claims } = makeRunner({ onlyOpenProviders: true }, false)
    await runner.runIfDue()
    expect(claims).toBe(0)
    expect(runner.state().ranToday).toBe(false)
    expect(runner.state().lastSlot).toBe('')
  })
})

describe('client wiring: 两处全部签到使用 claimTargets', () => {
  const settings = readFileSync(new URL('../../plugin-src/client/jet-hub.js', import.meta.url), 'utf8')
  const badge = readFileSync(new URL('../../plugin-src/client/usage-badge.js', import.meta.url), 'utf8')
  const index = readFileSync(new URL('../../plugin-src/client/index.js', import.meta.url), 'utf8')

  it('设置面板先读目标再逐渠道 claimAll，空目标/失败时不回退全量', () => {
    expect(settings).toContain("rpcCall('credits.claimTargets', { providers: checkinProviders() })")
    expect(settings).toContain("for (const provider of providers) {")
    expect(settings).not.toContain('for (const provider of checkinProviders()) {')
    expect(settings).toContain('读取可签到渠道失败')
  })

  it('积分弹窗共用目标端点并复用 claimCredits', () => {
    expect(badge).toContain('await readCheckinTargets()')
    expect(index).toContain("readCheckinTargets: () => rpcCall('credits.claimTargets'")
    expect(badge).not.toContain('const providers = checkinProviders();')
  })

  it('设置面板新开关按旧宿主兼容规则渲染', () => {
    expect(settings).toContain("typeof a?.onlyOpenProviders === 'boolean'")
    expect(settings).toContain('全部签到只包含已开启供应商')
  })
})
