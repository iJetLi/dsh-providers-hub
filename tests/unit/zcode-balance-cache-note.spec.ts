/**
 * ZCode `zcodeQuotaNote` 必须能**走过共享余额缓存**（PR #286 双审 F3）。
 *
 * 原 PR 用 `if (req.provider === ZCODE.id) return undefined` 永久绕过缓存：
 * 非 force 也每次真打 balance+preview 两跳/账号 ⇒ 请求放大；本文件锁住修好后的
 * 行为：
 * - 非 force 第二次读 ⇒ **0 上游请求**，且 `balance:null` 的行仍带着 `zcodeQuotaNote`
 *   与 `error === undefined`（不被 `collectCreditBalances` 改写成「余额查询失败」）；
 * - force ⇒ 仍回源，回源后仍拿到 note；
 * - 其它 provider 的普通读数缓存行为不变（命中不回源 / force 回源）。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { balanceReadingFromDetailed, createBalanceCache, BalanceFetchValue } from '../../src/balance-cache.js'
import { JET_HUB_API_PATH, registerJetHubRpc } from '../../src/jet-hub-rpc.js'
import { clearProviderRuntimes, registerBalanceCache } from '../../src/provider-runtime.js'

const NOTE = '暂无可用额度，可在 ZCode 查看编程套餐'

type Handler = (request: Request) => Promise<Response>

const CRED_JSON = JSON.stringify({ zcode_jwt: 'jwt', device_mid: 'mid', app_version: '3.14.4' })

describe('共享缓存承载 zcodeQuotaNote（F3）', () => {
  afterEach(() => {
    clearProviderRuntimes()
  })

  it('★★ 非 force 第二次读 0 上游；force 回源后仍有 note；其它 provider 行为不变', async () => {
    let upstreamCalls = 0
    const cache = createBalanceCache({
      ttlMs: 120_000,
      failureTtlMs: 15_000,
      // 模拟 `fetchBalanceReading`（index.ts）经 `balanceReadingFromDetailed`
      // 把 detailed 结果转成 BalanceFetchValue 进缓存。
      fetch: async () => {
        upstreamCalls += 1
        return balanceReadingFromDetailed({
          balance: null, error: undefined, extra: { zcodeQuotaNote: NOTE },
        })
      },
    })
    registerBalanceCache(cache)

    const accounts = [{
      id: 'a1', provider: 'zcode', nickname: '甲', enabled: true,
      credentialRef: 'ZCODE_ACCOUNT_A1', createdAt: 1, refreshable: false,
    }]
    let handler: Handler | undefined
    const ctx: Record<string, unknown> = {
      get: (key: string) => key === 'connection'
        ? {
            fetch: {
              register: (config: { path: string; fetch: Handler }) => {
                if (config.path === JET_HUB_API_PATH) handler = config.fetch
              },
            },
          }
        : undefined,
      inject: (_deps: string[], callback: (ctx: unknown) => void) => { callback(ctx) },
      logger: { warn: () => {}, info: () => {} },
      credentials: {
        resolve: async () => ({ value: CRED_JSON }),
        set: async () => {},
        unset: async () => {},
      },
    }
    const poolStub = {
      addAccount: async () => {},
      updateAccount: async () => {},
      removeAccount: async () => {},
      listAccounts: async (provider: string) => (provider === 'zcode' ? accounts : []),
      listAccountsByProvider: async (provider: string) => (provider === 'zcode' ? accounts : []),
    }
    const empty = {}
    const zcodeAuth = {
      // 端点自己的 fetchBalanceDetailed 若被调用 ⇒ 立刻失败（说明缓存路径漏了 / 重复了）。
      fetchBalanceFor: async () => { throw new Error('端点不应绕过缓存直打 zcode 上游') },
    }
    registerJetHubRpc(ctx as never, poolStub as never, {
      codearts: empty, buddy: empty, workbuddy: empty, lobsterai: empty,
      qoder: empty, qodercn: empty, trae: empty, cline: empty,
      loomy: empty, raccoon: empty, minimax: empty, gemini: empty, officeace: empty,
      zcode: zcodeAuth,
    } as never)
    if (handler === undefined) throw new Error('endpoint handler was not registered')

    const call = async (force = false) => {
      const response = await handler!(new Request('http://localhost/api/jet-hub', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          type: 'client-request', rpcId: 'r', method: 'jet-hub',
          payload: {
            method: 'credits.balances',
            payload: force ? { provider: 'zcode', force: true } : { provider: 'zcode' },
          },
        }),
      }))
      const body = await response.json() as {
        result: {
          ok: boolean
          value?: {
            accounts: Array<{
              accountId: string
              balance: unknown
              error?: string
              extra?: { zcodeQuotaNote?: string }
            }>
          }
        }
      }
      return body.result
    }

    // ① 首次（缓存空）⇒ 一次取数；行有 note、无 error
    const first = await call()
    expect(first.ok).toBe(true)
    expect(upstreamCalls).toBe(1)
    expect(first.value?.accounts[0]?.balance).toBeNull()
    expect(first.value?.accounts[0]?.error).toBeUndefined()
    expect(first.value?.accounts[0]?.extra?.zcodeQuotaNote).toBe(NOTE)

    // ② 非 force 第二次（面板重新挂载 / 徽标轮询）⇒ 0 上游，note 仍在
    const second = await call()
    expect(upstreamCalls, '★★ 命中缓存后不得再打上游').toBe(1)
    expect(second.value?.accounts[0]?.error, '不得把有 note 的空额度改写成「余额查询失败」').toBeUndefined()
    expect(second.value?.accounts[0]?.extra?.zcodeQuotaNote).toBe(NOTE)

    // ③ force ⇒ 回源一次，回来仍有 note
    const forced = await call(true)
    expect(upstreamCalls, '★ force 必须绕过缓存回源').toBe(2)
    expect(forced.value?.accounts[0]?.error).toBeUndefined()
    expect(forced.value?.accounts[0]?.extra?.zcodeQuotaNote).toBe(NOTE)
  })

  it('★ 其它 provider 的普通读数缓存行为不变：二次命中 0 上游，force 回源', async () => {
    let calls = 0
    const balance = { total: 5, packages: [] }
    const cache = createBalanceCache({
      ttlMs: 120_000,
      fetch: async () => { calls += 1; return balance },
    })
    const r1 = await cache.readStale('buddy', 'a1', { credential: {} })
    expect(r1.value).toEqual(balance)
    expect(r1.stale).toBe(false)
    expect(r1.extra).toBeUndefined()
    const r2 = await cache.readStale('buddy', 'a1', { credential: {} })
    expect(r2.value).toEqual(balance)
    expect(calls, '非 force 二次读命中缓存').toBe(1)
    await cache.readStale('buddy', 'a1', { credential: {} }, { force: true })
    expect(calls, 'force 回源').toBe(2)
  })

  it('★ BalanceFetchValue 原语：value 与 extra 一起进缓存，cachedBalanceOf 能还原', async () => {
    const cache = createBalanceCache({
      ttlMs: 120_000,
      fetch: async () => new BalanceFetchValue(null, { zcodeQuotaNote: NOTE }),
    })
    const reading = await cache.readStale('zcode', 'a1', { credential: {} })
    expect(reading.value).toBeNull()
    expect(reading.error).toBeUndefined()
    expect(reading.extra).toEqual({ zcodeQuotaNote: NOTE })
  })

  it('★ balanceReadingFromDetailed：note 行不抛；无 extra 的 null 仍抛；有余额带 extra 也包装', () => {
    const noted = balanceReadingFromDetailed({ balance: null, error: undefined, extra: { zcodeQuotaNote: NOTE } })
    expect(noted).toBeInstanceOf(BalanceFetchValue)
    expect((noted as BalanceFetchValue).value).toBeNull()
    expect(() => balanceReadingFromDetailed({ balance: null, error: undefined })).toThrow('余额查询失败')
    expect(() => balanceReadingFromDetailed({ balance: null, error: '上游 500' })).toThrow('上游 500')
    const plain = { total: 1, packages: [] }
    expect(balanceReadingFromDetailed({ balance: plain })).toBe(plain)
    expect(balanceReadingFromDetailed({ balance: plain, extra: { accountTier: { label: 'Pro' } } }))
      .toBeInstanceOf(BalanceFetchValue)
  })
})
