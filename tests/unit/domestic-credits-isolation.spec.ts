/**
 * 国内渠道额度与临期折算数据面隔离守卫。
 *
 * 验证在配置全局代理 + 注入 `NODE_USE_ENV_PROXY=1` + 非测试环境下包装 `globalThis.fetch` 时：
 * 所有国内渠道（含 `agnescode` / `today` / `minimax` / `buddy` / `magicrew` / `codearts` / `doubao` / `autoclaw`）
 * 的额度、状态、签到与折算链路全部通过 `getChannelFetcher` → `channelFetch` 的隔离直连池出网，
 * 零调用全局 `globalThis.fetch`，且传递给 `proxyFetch` 的代理参数恒为 `undefined`。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

const proxyFetchCalls: Array<{ url: string; proxy: unknown }> = []

vi.mock('../../src/opencode-proxy.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/opencode-proxy.js')>()
  return {
    ...actual,
    buildProxyDispatcher: vi.fn(() => ({ close: vi.fn(), destroy: vi.fn() })),
    proxyFetch: vi.fn(async (url: string, _init: RequestInit, proxy: unknown) => {
      proxyFetchCalls.push({ url, proxy })
      if (url.includes('/api/token')) {
        return new Response(JSON.stringify({ token: 'today-jwt-stub' }), { status: 200 })
      }
      if (url.includes('/v1/pricing/status')) {
        return new Response(JSON.stringify({ data: { status: { plan: 'Pro', usage: { progress: 10 } } } }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }),
  }
})

import { closeAllChannelTransports } from '../../src/channel-http-client.js'
import { loadNetworkConfig, setActiveNetworkConfig } from '../../src/network-config.js'
import { createProviderCredits } from '../../src/provider-credits.js'
import { createProviderExpiry } from '../../src/provider-expiry.js'
// PR #313：直调**未注入 fetcher** 的原始函数，专测「兜底也必须走隔离池」这条腿
import { fetchAutoclawBalanceDetailed } from '../../src/autoclaw-credits.js'

describe('国内渠道额度与折算隔离守卫', () => {
  const originalFetch = globalThis.fetch

  afterEach(async () => {
    globalThis.fetch = originalFetch
    proxyFetchCalls.length = 0
    vi.unstubAllEnvs()
    await closeAllChannelTransports(50)
    setActiveNetworkConfig(undefined)
  })

  it('agnescode / today / minimax / buddy / magicrew / codearts / doubao 全走隔离直连，零触碰 globalThis.fetch', async () => {
    setActiveNetworkConfig(loadNetworkConfig({ env: { C2A_PROXY_DEFAULT: 'http://127.0.0.1:7890' } }))
    vi.stubEnv('NODE_USE_ENV_PROXY', '1')
    vi.stubEnv('HTTP_PROXY', 'http://127.0.0.1:9')
    vi.stubEnv('HTTPS_PROXY', 'http://127.0.0.1:9')
    vi.stubEnv('VITEST', '')
    vi.stubEnv('NODE_ENV', 'production')

    const globalFetchCalls: string[] = []
    globalThis.fetch = ((input: RequestInfo | URL) => {
      globalFetchCalls.push(String(input))
      return Promise.reject(new Error(`GLOBAL_FETCH_LEAK:${String(input)}`))
    }) as typeof fetch

    const credits = createProviderCredits()
    const expiry = createProviderExpiry()
    const callCtx = {
      accountId: 'domestic-acc-1',
      warn: () => {},
      resolveCredential: async () => undefined,
      accountPool: {} as never,
    }
    const entry = {
      id: 'domestic-acc-1',
      provider: 'agnescode',
      credentialRef: 'ref',
      enabled: true,
      refreshable: true,
      nickname: 'domestic',
      createdAt: 0,
    }

    const agnesCred = JSON.stringify({ access_token: 'tok-agnes' })
    const todayCred = JSON.stringify({ cookie_raw: 'today_session=abc', realm: 'cn' })
    const mmCred = { access_token: 'tok-mm', group_id: 'g1', real_user_id: 'u1' }
    const buddyCred = { access_token: 'tok-buddy', user_id: 'u1', enterprise_id: 'e1' }
    const magicCred = { jwt: 'jwt-magic', organizationCode: 'org-1' }
    const caCred = { access_key_id: 'ak-1', secret_access_key: 'sk-1' }
    const dbCred = { cookie: 'sessionid=db-1' }
    // PR #313：国内站 autoclaw 也从裸 `globalThis.fetch` 迁到了隔离直连池 —— 正是本守卫要锁的形态
    const acCred = { access_token: 'tok-autoclaw', refresh_token: 'rt-autoclaw', expires_at: Date.now() + 3600_000 }

    await credits.agnescode.fetchBalanceDetailed!(agnesCred, callCtx)
    await credits.today.fetchBalanceDetailed!(todayCred, callCtx)
    await credits.minimax.fetchBalanceDetailed!(mmCred, callCtx)
    await credits.minimax.fetchStatus!(mmCred, callCtx)
    await credits.minimax.claim!(mmCred, { ...entry, provider: 'minimax' }, callCtx)
    await credits.buddy.fetchBalanceDetailed!(buddyCred, callCtx)
    await credits.buddy.fetchStatus!(buddyCred, callCtx)
    await credits.buddy.claim!(buddyCred, { ...entry, provider: 'buddy' }, callCtx)
    await credits.magicrew.fetchBalanceDetailed!(magicCred, callCtx)
    await credits.magicrew.claim!(magicCred, { ...entry, provider: 'magicrew' }, callCtx)
    await credits.codearts.fetchBalanceDetailed!(caCred, callCtx)
    await credits.codearts.claim!(caCred, { ...entry, provider: 'codearts' }, callCtx)
    await credits.doubao.fetchBalanceDetailed!(dbCred, callCtx)
    await credits.autoclaw.fetchBalanceDetailed!(acCred, callCtx)
    /**
     * ⚠️ 这一行是**关键**：`provider-credits` 现在会显式注入 `fetcher`，所以上面那行
     * 走的不是「函数自身的兜底」。而兜底才是「哪天谁忘了注入」时的安全网 ——
     * 它必须是 `getChannelFetcher` 而不是 `globalThis.fetch`。
     * 变异实测：把兜底改回全局 fetch，**只有这一条**会红。
     */
    await fetchAutoclawBalanceDetailed(acCred, {})

    const expiryCtx = { accountId: 'domestic-acc-1' } as never
    await expiry.agnescode.credentialExpiry(agnesCred, expiryCtx)
    await expiry.today.credentialExpiry(todayCred, expiryCtx)
    await expiry.buddy.credentialExpiry(buddyCred, expiryCtx)
    await expiry.magicrew.credentialExpiry(magicCred, expiryCtx)
    await expiry.minimax.credentialExpiry(mmCred, expiryCtx)
    await expiry.autoclaw.credentialExpiry(acCred, expiryCtx)

    expect(globalFetchCalls).toEqual([])
    expect(proxyFetchCalls.length).toBeGreaterThanOrEqual(15)
    expect(proxyFetchCalls.every((call) => call.proxy === undefined)).toBe(true)
    expect(proxyFetchCalls.some((call) => call.url.includes('agnes') || call.url.includes('/quota'))).toBe(true)
    expect(proxyFetchCalls.some((call) => call.url.includes('/v1/pricing/status'))).toBe(true)
    expect(proxyFetchCalls.some((call) => call.url.includes('/minimax-cloud/'))).toBe(true)
    expect(proxyFetchCalls.some((call) => call.url.includes('copilot.tencent.com'))).toBe(true)
    expect(proxyFetchCalls.some((call) => call.url.includes('doubao.com'))).toBe(true)
    expect(proxyFetchCalls.some((call) => call.url.includes('autoclaw'))).toBe(true)
  })
})
