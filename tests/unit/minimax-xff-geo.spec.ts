import { describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  describeMinimaxGeoRoute,
  isMinimaxGeoRoute,
  minimaxFetch,
} from '../../src/minimax.js'
import {
  claimMinimaxDailyCheckin,
  fetchMinimaxCreditBalance,
} from '../../src/minimax-credits.js'
import { MINIMAX_INTL } from '../../src/minimax-product.js'
import type { MinimaxCredential } from '../../src/minimax.js'
import { createJetHubStore, jetHubSchema } from '../../src/jet-hub-store.js'
import { AccountPool } from '../../src/account-pool.js'
import { createMockContext } from './_support/account-pool-mock.js'
import { readFileSync as readSource } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { stripComments } from '../helpers/strip-comments.js'

// ⚠️ 2026-12-17 起签到签名要求凭据带 `user_id`（缺则 fail-closed），测试凭据必须给出。
const CRED: MinimaxCredential = { access_token: 'a'.repeat(60), user_id: 'test-user', token_type: 'Bearer' }

describe('isMinimaxGeoRoute：跟随**之前**的地理路由判别', () => {
  it('★★ 识别「国际站 307 到中国站」（本机实测的真实形态）', () => {
    expect(isMinimaxGeoRoute(
      'agent.minimax.io',
      307,
      'https://agent.minimaxi.com/minimax-cloud/api/v1/credit/details',
    )).toBe(true)
  })

  it('308 也算（同样是保留方法的永久重定向）', () => {
    expect(isMinimaxGeoRoute(
      'agent.minimax.io', 308, 'https://agent.minimaxi.com/x',
    )).toBe(true)
  })

  it('★★ 反向：非同族主机之间的 307 不算地理路由', () => {
    // 例如 account.minimax.io 的 OAuth 重定向、或任意别的迁移
    expect(isMinimaxGeoRoute('account.minimax.io', 307, 'https://agent.minimaxi.com/x')).toBe(false)
    expect(isMinimaxGeoRoute('agent.minimax.cn', 307, 'https://agent.minimaxi.com/x')).toBe(false)
    expect(isMinimaxGeoRoute('agent.minimax.io', 307, 'https://agent.minimax.io/x')).toBe(false)
    expect(isMinimaxGeoRoute('agent.minimax.io', 307, 'https://example.com/x')).toBe(false)
  })

  it('★★ 反向：非 3xx 状态码不算', () => {
    for (const status of [200, 301, 302, 303, 400, 401]) {
      expect(isMinimaxGeoRoute('agent.minimax.io', status, 'https://agent.minimaxi.com/x'),
        `status=${status} 不应算地理路由`).toBe(false)
    }
  })

  it('无 Location / 非法 Location 不算', () => {
    expect(isMinimaxGeoRoute('agent.minimax.io', 307, null)).toBe(false)
    expect(isMinimaxGeoRoute('agent.minimax.io', 307, '')).toBe(false)
    expect(isMinimaxGeoRoute('agent.minimax.io', 307, '不是URL')).toBe(false)
  })
})

describe('describeMinimaxGeoRoute：必须把用户引导到代理配置', () => {
  it('★★ 文案指向代理（三级代理入口），且不再出现 X-Forwarded-For', () => {
    const text = describeMinimaxGeoRoute()
    expect(text).toContain('代理')
    expect(text).toContain('渠道代理')
    expect(text).toContain('网络与代理')
    expect(text).not.toContain('X-Forwarded-For')
    // 必须明确「不是凭据问题」——否则用户会去重登（而重登一百次也没用）
    expect(text).toContain('不是凭据问题')
    expect(text).toContain('被判成中国区')
    expect(text).toContain('内网或无法解析的地址')
  })

  /**
   * ⚠️⚠️ **真实缺陷的守卫**（2026-10-17 自查发现，本组用例的存在理由）。
   *
   * `geoRouted` 只表示「这次请求**经历过** 307」，**不表示失败原因就是地理路由**。
   * 实测反例：`307 → 402 insufficient_balance_error`。
   *
   * 旧实现把文案整个换成地理路由说明 ⇒ 用户看到的全是「去走代理」，
   * 而**「去充值」这个唯一有效动作彻底消失** —— 他会一直折腾网络，
   * 永远不知道账号没钱。
   */
  it('★★★ 带业务错误原文时，**原文必须出现**（不能只报地理路由）', () => {
    const text = describeMinimaxGeoRoute('insufficient_balance_error')
    expect(text, '业务错误原文必须保留 —— 否则「去充值」这个动作消失')
      .toContain('insufficient_balance_error')
    // 地理路由的背景解释仍要在（两者共存，不是互相覆盖）
    expect(text).toContain('代理')
    // ⚠️ 业务错误要排在前面（它是用户当下要做的事）
    expect(text.indexOf('insufficient_balance_error'))
      .toBeLessThan(text.indexOf('代理'))
  })

  it('无业务错误时只给地理路由说明（不出现「上游还返回了：」这种空壳前缀）', () => {
    for (const empty of [undefined, '', '   ']) {
      const text = describeMinimaxGeoRoute(empty)
      expect(text).not.toContain('上游还返回了')
      expect(text).toContain('代理')
    }
  })

  it('超长业务错误被截断（它要进 UI 文案）', () => {
    const text = describeMinimaxGeoRoute('x'.repeat(1000))
    expect(text).toContain('…')
    expect(text.length).toBeLessThan(700)
  })
})

/**
 * ⚠️⚠️ **接线守卫**：上面那组只测 `describeMinimaxGeoRoute` 这个**纯函数**，
 * 证明不了「业务入口真的把业务错误传进去了」。
 *
 * 实测教训（本组用例的由来）：把 `requestEnvelope` 里
 * `describeMinimaxGeoRoute(describeMinimaxApiError(record))` 改成
 * `describeMinimaxGeoRoute()`（即不传业务错误）后，纯函数那几条**全绿**
 * 而缺陷已复活 —— 这正是本仓库反复记录的「函数对 ≠ 被用上」形态。
 * 故判据必须打在**业务入口**上。
 */
describe('★★★ 接线：业务入口在 307 → 402 时必须保留业务错误原文', () => {
  /** 先 307、再按给定状态/体应答。 */
  function geoThen(status: number, body: unknown) {
    let calls = 0
    const fn = async () => {
      calls += 1
      if (calls === 1) {
        return new Response(null, {
          status: 307,
          headers: { location: 'https://agent.minimaxi.com/minimax-cloud/api/v1/x' },
        })
      }
      return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      })
    }
    return fn
  }

  it('★★★ claim：307 → 402 的文案含 `insufficient_balance_error`（否则用户不知道要充值）', async () => {
    const outcome = await claimMinimaxDailyCheckin(
      CRED,
      geoThen(402, { error: 'insufficient_balance_error' }) as unknown as typeof fetch,
      MINIMAX_INTL,
    )
    expect(outcome.kind).toBe('failed')
    expect(outcome.message, '业务错误原文必须保留').toContain('insufficient_balance_error')
    expect(outcome.message).toContain('代理')
    expect(outcome.message).not.toContain('X-Forwarded-For')
  })

  it('★★ claim：307 → 401 的文案含 `invalid access token`（两个原因都要可见）', async () => {
    const outcome = await claimMinimaxDailyCheckin(
      CRED,
      geoThen(401, { error: 'invalid access token' }) as unknown as typeof fetch,
      MINIMAX_INTL,
    )
    expect(outcome.kind).toBe('failed')
    expect(outcome.message).toContain('invalid access token')
    expect(outcome.message).toContain('代理')
  })

  it('★★ 余额入口：307 → 402 时同样判失败（且不静默当成 0）', async () => {
    const balance = await fetchMinimaxCreditBalance(
      CRED,
      geoThen(402, { error: 'insufficient_balance_error' }) as unknown as typeof fetch,
      MINIMAX_INTL,
    )
    expect(balance, '402 是失败，不是「余额 0」').toBeNull()
  })

  it('★ 反向：307 → 200 成功时**不得**被地理路由文案影响（走正常解析）', async () => {
    const balance = await fetchMinimaxCreditBalance(
      CRED,
      geoThen(200, { total_count: 0, base_resp: { status_code: 0 } }) as unknown as typeof fetch,
      MINIMAX_INTL,
    )
    expect(balance).toEqual({ total: 0, packages: [], expiredTotal: 0 })
  })
})

describe('minimaxFetch 的 onGeoRoute：时机必须在跟随**之前**', () => {
  it('★★ 回调在 307 那一跳被调用（此时还没跟到中国站）', async () => {
    const seen = []
    const fetcher = vi.fn(async (input: RequestInfo | URL) => {
      seen.push(String(input))
      if (seen.length === 1) {
        return new Response(null, {
          status: 307,
          headers: { location: 'https://agent.minimaxi.com/minimax-cloud/api/v1/x' },
        })
      }
      return new Response('{"error":"invalid access token"}', { status: 401 })
    }) as unknown as typeof fetch

    let geo = 0
    const res = await minimaxFetch(
      'https://agent.minimax.io/minimax-cloud/api/v1/x',
      () => ({}),
      { fetcher, onGeoRoute: () => { geo += 1 } },
    )

    expect(geo, '应恰好回调一次').toBe(1)
    // 跟随仍然发生了（回调只作记录，不改变控制流）
    expect(res.status).toBe(401)
    expect(seen).toHaveLength(2)
  })

  it('★★ 反向：非地理路由的 307 不触发回调', async () => {
    const fetcher = vi.fn(async () => new Response(null, {
      status: 307,
      headers: { location: 'https://agent.minimax.cn/x' },
    })) as unknown as typeof fetch

    let geo = 0
    await minimaxFetch('https://agent.minimax.io/x', () => ({}), {
      fetcher, onGeoRoute: () => { geo += 1 }, maxHops: 1,
    })
    expect(geo, '同族但非 minimaxi.com 目标，不应算地理路由').toBe(0)
  })

  it('★ 正常 200 不触发回调', async () => {
    const fetcher = vi.fn(async () => new Response('{"ok":true}', { status: 200 })) as unknown as typeof fetch
    let geo = 0
    await minimaxFetch('https://agent.minimax.io/x', () => ({}), {
      fetcher, onGeoRoute: () => { geo += 1 },
    })
    expect(geo).toBe(0)
  })
})

describe('旧版 state.json 含 minimaxXff 字段：静默忽略、不抛错、重写不写出', () => {
  const makeCtx = (): never => ({
    get: () => undefined,
    logger: { warn: () => {}, info: () => {}, debug: () => {} },
  }) as never

  it('★★ 加载不报错、字段被忽略，重新保存后文件里不再有 minimaxXff', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'jet-hub-xff-'))
    const previous = process.env.DSH_JET_HUB_STATE_DIR
    process.env.DSH_JET_HUB_STATE_DIR = dir
    try {
      const statePath = join(dir, 'jet-hub', 'state.json')
      mkdirSync(join(dir, 'jet-hub'), { recursive: true })
      writeFileSync(statePath, JSON.stringify({
        accounts: [],
        disabledModels: {},
        minimaxXff: '8.8.8.8',
        providerOrder: [],
      }), 'utf8')
      const store = createJetHubStore(makeCtx())
      const loaded = store.load()
      expect(loaded, '旧文档必须能读出来，不得因残留 minimaxXff 抛错').toBeDefined()
      expect('minimaxXff' in (loaded as Record<string, unknown>)).toBe(false)
      await store.save({ ...loaded!, providerOrder: ['minimax'] })
      expect(existsSync(statePath)).toBe(true)
      const saved = readFileSync(statePath, 'utf8')
      expect(saved).not.toContain('minimaxXff')
      expect((JSON.parse(saved) as { providerOrder?: string[] }).providerOrder).toEqual(['minimax'])
    } finally {
      if (previous === undefined) delete process.env.DSH_JET_HUB_STATE_DIR
      else process.env.DSH_JET_HUB_STATE_DIR = previous
      rmSync(dir, { recursive: true, force: true })
    }
  })

  /**
   * ⚠️ 2026-12-26（#305）对抗审计实测：上面那条只走了**裸 `store.save`**，
   * 生产写路径是 `AccountPool.queueStoreSave`（`updateAccount` / `setProviderOrder` 都走它）。
   *
   * 实测结论（重要，别把这条当「万无一失」）：**真正挡住旧字段的是 `sanitizeState`
   * 的一次重建** —— 把 `minimaxXff` 硬塞进 `queueStoreSave` 的落盘载荷，它照样会被
   * 归一化掉（本机实测：载荷 22 个键、无 `minimaxXff`）。所以这条用例守的是
   * 「生产路径 + 归一化」这一整条链；若有人**同时**把字段加回 schema 与归一化，
   * 由上面那条 `jetHubSchema` 断言先红。
   */
  it('★★ 生产写路径（AccountPool.queueStoreSave）载荷里也不得写出 minimaxXff', async () => {
    const mock = createMockContext([])
    const pool = new AccountPool(mock as never)
    await pool.setProviderOrder(['minimax'])
    const payloads = mock.replacePayloads
    expect(payloads.length, '必须真的落过一次盘').toBeGreaterThan(0)
    for (const payload of payloads) {
      expect(Object.keys(payload), '整体替换的载荷不得含已删除的 minimaxXff 键').not.toContain('minimaxXff')
    }
  })

  it('★★ schema 里不得再有 minimaxXff（死字段会被旧版整体替换写回）', () => {
    // `Schema.object({...})` 的键集合：判据只要求「不含 minimaxXff」，不锁别的键，
    // 避免每加一个设置都要改这里。
    expect(Object.keys(jetHubSchema.dict ?? {})).not.toContain('minimaxXff')
  })
})

describe('#305 移除完整性（剥注释后的源码级守卫）', () => {
  /**
   * 对抗审计 M7 实测无牙：把 `minimax.getXff` / `minimax.setXff` 的 case 加回
   * `jet-hub-rpc.ts` 后，17 个相关 spec 全绿（客户端已无调用者 ⇒ 纯死代码）。
   * 死 RPC 的真正风险不是多几行，而是**将来有人照着它把客户端连回去**。
   */
  it('★★ 服务端不得再出现 minimax.getXff / minimax.setXff 的 case（剥注释后）', () => {
    const here = dirname(fileURLToPath(import.meta.url))
    const source = stripComments(readSource(join(here, '../../src/jet-hub-rpc.ts'), 'utf8'))
    expect(source).not.toContain('minimax.getXff')
    expect(source).not.toContain('minimax.setXff')
  })
})
