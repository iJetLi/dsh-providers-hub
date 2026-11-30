/**
 * **Gemini 登录的代理三级优先级守卫**（账号级 > 渠道级 > 全局默认）。
 *
 * 已移除旧版「池内同 provider 单账号代理借用兜底（`geminiProxyForAny`）」，
 * 确保：
 * - 第 1 个 Gemini 账号登录（`accountId = ''` 或新建占位 ID）只需在 `/data/network.yaml` 配
 *   `channels.gemini.proxy`（或环境变量 `C2A_PROXY_GEMINI`）即可直接出网；
 * - 未配置渠道/全局/账号级代理时，新账号绝不悄悄借用其它已有账号的出口；
 * - 账号级设为 `'direct'` 时可强制直连并忽略渠道级代理；
 * - 保留裸 `fetch failed` 的可诊断兜底提示（`isBareFetchFailure` / `GEMINI_LOGIN_NETWORK_FALLBACK`）。
 */
import { createServer, type Server } from 'node:http'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { closeAllChannelTransports, resolveChannelRoute } from '../../src/channel-http-client.js'
import { exchangeGeminiCode } from '../../src/gemini-oauth.js'
import {
  GEMINI_LOGIN_NETWORK_FALLBACK,
  geminiFetchForAccount,
  geminiLoginFetchForAccount,
  isBareFetchFailure,
  setGeminiProxyPool,
} from '../../src/gemini-proxy.js'
import { loadNetworkConfig, setActiveNetworkConfig } from '../../src/network-config.js'

const here = dirname(fileURLToPath(import.meta.url))
const tempDirs: string[] = []
const servers: Server[] = []

function makeTempYaml(yaml: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'gemini-login-proxy-'))
  tempDirs.push(dir)
  writeFileSync(join(dir, 'network.yaml'), yaml, 'utf8')
  return dir
}

function poolWith(known: Record<string, string>) {
  return {
    geminiProxyFor: (accountId: string) => known[accountId] ?? '',
  }
}

afterEach(async () => {
  setGeminiProxyPool(undefined)
  await closeAllChannelTransports(50)
  setActiveNetworkConfig(undefined)
  while (servers.length > 0) {
    const s = servers.pop()!
    s.closeAllConnections?.()
    await new Promise<void>((resolve) => s.close(() => resolve()))
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Gemini 登录代理三级优先级（无池内借用兜底）', () => {
  it('已彻底移除池内单账号借用方法 `geminiProxyForAny`', () => {
    const poolSrc = readFileSync(join(here, '../../src/account-pool.ts'), 'utf8')
    const rpcSrc = readFileSync(join(here, '../../src/jet-hub-rpc.ts'), 'utf8')
    expect(poolSrc).not.toMatch(/geminiProxyForAny/)
    expect(rpcSrc).not.toMatch(/geminiProxyForAny/)
  })

  it('未配渠道/全局代理时，即使已有账号配了代理，新账号登录也不得借用', () => {
    setActiveNetworkConfig(loadNetworkConfig({ env: {} }))
    setGeminiProxyPool(poolWith({ 'old-1': 'http://127.0.0.1:7890' }))
    const route = resolveChannelRoute('gemini', 'new-1', 'https://oauth2.googleapis.com/token', {
      poolAccountProxy: '',
    })
    expect(route.mode).toBe('direct')
    expect(route.source).toBe('none')
    expect(typeof geminiLoginFetchForAccount('new-1')).toBe('function')
    expect(typeof geminiFetchForAccount('new-1')).toBe('function')
  })

  it('配置渠道级代理（channels.gemini.proxy）时，首个新账号（池全空）登录直接走渠道代理', () => {
    const dir = makeTempYaml('channels:\n  gemini:\n    proxy: http://127.0.0.1:7897\n')
    setActiveNetworkConfig(loadNetworkConfig({ home: dir, env: {} }))
    setGeminiProxyPool(poolWith({}))

    const route = resolveChannelRoute('gemini', 'first-account', 'https://oauth2.googleapis.com/token', {
      poolAccountProxy: '',
    })
    expect(route.mode).toBe('proxy')
    expect(route.source).toBe('channel')
    if (route.mode === 'proxy') {
      expect(route.proxy.url).toBe('http://127.0.0.1:7897')
    }
    expect(typeof geminiLoginFetchForAccount('first-account')).toBe('function')
  })

  it('★★★ accountId="" 新增第一个 Gemini 账号（池全空）时，登录与换 token 请求真实走渠道级代理', async () => {
    const httpProxyHits: string[] = []
    const connectTargets: string[] = []
    const proxyServer = createServer((req, res) => {
      httpProxyHits.push(`${req.method} ${req.url}`)
      res.writeHead(200, { 'content-type': 'application/json' })
      const token = ['mock', 'proxy', 'tok'].join('-')
      const refresh = ['mock', 'proxy', 'ref'].join('-')
      res.end(JSON.stringify({
        access_token: token,
        refresh_token: refresh,
        expires_in: 3600,
      }))
    })
    proxyServer.on('connect', (req, socket) => {
      connectTargets.push(req.url ?? '')
      socket.write('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')
      socket.destroy()
    })
    servers.push(proxyServer)
    await new Promise<void>((resolve) => {
      proxyServer.listen(0, '127.0.0.1', () => resolve())
    })
    const addr = proxyServer.address()
    if (typeof addr !== 'object' || addr === null) throw new Error('proxy port unavailable')
    const proxyUrl = `http://127.0.0.1:${addr.port}`

    const dir = makeTempYaml(`channels:\n  gemini:\n    proxy: ${proxyUrl}\n`)
    setActiveNetworkConfig(loadNetworkConfig({ home: dir, env: {} }))
    // 完全空池 + 空账号 id（模拟刚点「新建第一个 Gemini 账号」还没任何已有账号时）
    setGeminiProxyPool(poolWith({}))

    const routeEmptyId = resolveChannelRoute('gemini', '', 'https://oauth2.googleapis.com/token')
    expect(routeEmptyId.mode).toBe('proxy')
    expect(routeEmptyId.source).toBe('channel')

    // 1. 行为验证 A：geminiLoginFetchForAccount('') 真实经本地代理拿到 OAuth token JSON
    const loginFetcher = geminiLoginFetchForAccount('')
    const tokenRes = await loginFetcher('http://oauth2.googleapis.invalid/token', {
      method: 'POST',
      body: 'grant_type=authorization_code&code=abc',
    })
    expect(tokenRes.status).toBe(200)
    expect(await tokenRes.json()).toMatchObject({ access_token: 'mock-proxy-tok' })
    expect(httpProxyHits).toEqual(['POST http://oauth2.googleapis.invalid/token'])

    // 2. 行为验证 B：真实调用 exchangeGeminiCode 传入 geminiLoginFetchForAccount('')，验证 CONNECT 必打向渠道代理的 oauth2.googleapis.com:443
    await expect(
      exchangeGeminiCode('auth-code', 'http://127.0.0.1:1455/oauth2callback', {
        fetcher: geminiLoginFetchForAccount(''),
      }),
    ).rejects.toThrow(/\[channel=gemini\]/)
    expect(connectTargets).toEqual(['oauth2.googleapis.com:443'])
  })

  it('账号级代理优先级高于渠道级代理；账号级设为 direct 时强制直连', () => {
    const dir = makeTempYaml('channels:\n  gemini:\n    proxy: http://127.0.0.1:7897\n')
    setActiveNetworkConfig(loadNetworkConfig({ home: dir, env: {} }))

    const overrideRoute = resolveChannelRoute('gemini', 'own-1', 'https://oauth2.googleapis.com/token', {
      poolAccountProxy: 'http://10.0.0.1:8080',
    })
    expect(overrideRoute.mode).toBe('proxy')
    expect(overrideRoute.source).toBe('account')
    if (overrideRoute.mode === 'proxy') {
      expect(overrideRoute.proxy.url).toBe('http://10.0.0.1:8080')
    }

    const directRoute = resolveChannelRoute('gemini', 'direct-1', 'https://oauth2.googleapis.com/token', {
      poolAccountProxy: 'direct',
    })
    expect(directRoute.mode).toBe('direct')
    expect(directRoute.forcedDirect).toBe(true)
    expect(directRoute.source).toBe('account')
  })

  it('池未注入 / 传 undefined ⇒ 直连（不抛错，探测按钮不会崩）', () => {
    setActiveNetworkConfig(loadNetworkConfig({ env: {} }))
    setGeminiProxyPool(undefined)
    expect(typeof geminiLoginFetchForAccount('any')).toBe('function')
    expect(typeof geminiFetchForAccount('any')).toBe('function')
    const route = resolveChannelRoute('gemini', 'any')
    expect(route.mode).toBe('direct')
    expect(route.source).toBe('none')
  })

  it('★★★ 裸 fetch failed（无 cause 码）⇒ 判为网络失败，用兜底文案', () => {
    const bare = new TypeError('fetch failed')
    expect(isBareFetchFailure(bare), '裸 fetch failed 必须被认出').toBe(true)
    const noCode = Object.assign(new TypeError('fetch failed'), { cause: {} })
    expect(isBareFetchFailure(noCode)).toBe(true)
    expect(GEMINI_LOGIN_NETWORK_FALLBACK).toMatch(/代理|network\.yaml/)
    expect(GEMINI_LOGIN_NETWORK_FALLBACK).toMatch(/系统代理/)
  })

  it('★★ 有 cause 码 ⇒ 不走裸兜底（交给 geminiNetworkHint 的码表）', () => {
    const coded = Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
    })
    expect(isBareFetchFailure(coded), '有码时不该抢走码表的活').toBe(false)
  })

  it('★★ 非 fetch failed 的错误 ⇒ 不算', () => {
    expect(isBareFetchFailure(new Error('invalid_grant'))).toBe(false)
    expect(isBareFetchFailure(new Error(''))).toBe(false)
  })
})
