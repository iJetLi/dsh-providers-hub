import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ChannelTransportError,
  activeChannelPoolCount,
  channelFetch,
  clearChannelAccountProxyLookups,
  closeAllChannelTransports,
  evictAccountTransports,
  getChannelTransport,
  isGlobalFetchStubbed,
  resolveChannelRoute,
} from '../../src/channel-http-client.js'
import { loadNetworkConfig, setActiveNetworkConfig } from '../../src/network-config.js'

const tempDirs: string[] = []
const servers: Server[] = []

async function startServer(
  handler: Parameters<typeof createServer>[0],
): Promise<{ url: string; port: number }> {
  const server = createServer(handler)
  servers.push(server)
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const addr = server.address()
  if (typeof addr !== 'object' || addr === null) throw new Error('server address unavailable')
  return { url: `http://127.0.0.1:${addr.port}`, port: addr.port }
}

afterEach(async () => {
  vi.useRealTimers()
  clearChannelAccountProxyLookups()
  await closeAllChannelTransports(50)
  setActiveNetworkConfig(undefined)
  while (servers.length > 0) {
    const s = servers.pop()!
    await new Promise<void>((resolve) => s.close(() => resolve()))
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('channel-http-client：每渠道/账号独立连接池、优雅关闭与错误边界', () => {
  it('相同代理 URL 或同为直连下，不同渠道与不同账号持有的底层连接池实例严格隔离（!==）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'c2a-pool-iso-'))
    tempDirs.push(dir)
    writeFileSync(
      join(dir, 'network.yaml'),
      `
channels:
  gemini:
    proxy: http://127.0.0.1:7897
  opencode:
    proxy: http://127.0.0.1:7897
`,
      'utf8',
    )
    const cfg = loadNetworkConfig({ home: dir, env: {} })
    setActiveNetworkConfig(cfg)

    const g1 = getChannelTransport('gemini', 'acct-1', 'https://oauth2.googleapis.com/token')
    const g2 = getChannelTransport('gemini', 'acct-2', 'https://oauth2.googleapis.com/token')
    const o1 = getChannelTransport('opencode', 'acct-1', 'https://opencode.ai/zen')
    const cDefault = getChannelTransport('codearts', '', 'https://api.codearts.example.com')
    const dDefault = getChannelTransport('doubao', '', 'https://www.doubao.com/api')

    expect(g1.transport).not.toBe(g2.transport)
    expect(g1.transport).not.toBe(o1.transport)
    expect(cDefault.transport).not.toBe(dDefault.transport)
    expect(activeChannelPoolCount()).toBe(5)

    // 同一 (channel, accountId, spec) 二次读取复用其自身连接池
    const g1Again = getChannelTransport('gemini', 'acct-1', 'https://cloudcode-pa.googleapis.com')
    expect(g1Again.transport).toBe(g1.transport)
  })

  it('账号级代理淘汰时先调 close() 放行在途流，超时未结束由 30s 兜底定时器触发 destroy()', async () => {
    vi.useFakeTimers()
    let neverResolveClose!: () => void
    const closeSpy = vi.fn(() => new Promise<void>((resolve) => {
      neverResolveClose = resolve
    }))
    const destroySpy = vi.fn(async () => {})
    const okCloseSpy = vi.fn(async () => {})
    const okDestroySpy = vi.fn(async () => {})

    let calls = 0
    getChannelTransport('gemini', 'acct-slow', 'https://oauth2.googleapis.com/token', {
      poolAccountProxy: 'http://127.0.0.1:7890',
      poolFactory: () => {
        calls += 1
        return calls === 1
          ? { close: closeSpy, destroy: destroySpy }
          : { close: okCloseSpy, destroy: okDestroySpy }
      },
    })

    // 切换代理时应自动摘除旧池并启动优雅关闭（默认 30s 宽限）
    const p = evictAccountTransports('gemini', 'acct-slow', 30_000)
    await Promise.resolve()
    expect(closeSpy).toHaveBeenCalledTimes(1)
    expect(destroySpy).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(29_999)
    expect(destroySpy).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    expect(destroySpy).toHaveBeenCalledTimes(1)

    neverResolveClose()
    await p

    // 正常秒关的场景下不得触发 destroy
    getChannelTransport('gemini', 'acct-fast', 'https://oauth2.googleapis.com/token', {
      poolAccountProxy: 'http://127.0.0.1:7891',
      poolFactory: () => ({ close: okCloseSpy, destroy: okDestroySpy }),
    })
    await evictAccountTransports('gemini', 'acct-fast', 30_000)
    expect(okCloseSpy).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(31_000)
    expect(okDestroySpy).not.toHaveBeenCalled()
  })

  it('精确区分「代理连接失败 / 代理 407 鉴权失败」与「上游 HTTP 4xx/5xx」，且错误含渠道名并脱敏密码', async () => {
    // 1. 代理端口不可达 -> ChannelTransportError(kind='proxy_connect')
    const unreachableCfg = loadNetworkConfig({
      env: { C2A_PROXY_GEMINI: 'http://proxyUser:SecretPw123@127.0.0.1:45998' },
    })
    await expect(
      channelFetch(
        'gemini',
        '',
        'http://example.invalid/v1',
        { method: 'GET' },
        { config: unreachableCfg, forceIsolatedPool: true },
      ),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(ChannelTransportError)
      const te = err as ChannelTransportError
      expect(te.kind).toBe('proxy_connect')
      expect(te.channel).toBe('gemini')
      expect(te.message).toContain('[channel=gemini]')
      expect(te.message).not.toContain('SecretPw123')
      return true
    })

    // 2. 代理返回 407 Proxy Authentication Required -> kind='proxy_auth'
    const proxy407 = await startServer((_req, res) => {
      res.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="proxy"' })
      res.end('proxy auth required')
    })
    const cfg407 = loadNetworkConfig({
      env: { C2A_PROXY_GEMINI: `http://u:myPass77@${new URL(proxy407.url).host}` },
    })
    await expect(
      channelFetch(
        'gemini',
        '',
        'http://api.external.test/v1',
        { method: 'GET' },
        { config: cfg407, forceIsolatedPool: true },
      ),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(ChannelTransportError)
      const te = err as ChannelTransportError
      expect(te.kind).toBe('proxy_auth')
      expect(te.channel).toBe('gemini')
      expect(te.message).toContain('407')
      expect(te.message).not.toContain('myPass77')
      return true
    })

    // 3. 代理联通后上游返回 401 / 502 -> 原样返回 Response，不伪装成代理故障
    const proxyUpstreamError = await startServer((_req, res) => {
      res.writeHead(502, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'upstream_bad_gateway' }))
    })
    const cfgUpstreamErr = loadNetworkConfig({
      env: { C2A_PROXY_GEMINI: proxyUpstreamError.url },
    })
    const resp = await channelFetch(
      'gemini',
      '',
      'http://api.external.test/v1/chat',
      { method: 'POST' },
      { config: cfgUpstreamErr, forceIsolatedPool: true },
    )
    expect(resp.status).toBe(502)
    expect(await resp.json()).toEqual({ error: 'upstream_bad_gateway' })
  })

  it('11 个海外渠道启用独立代理池，国内兄弟及直连渠道始终走直连且不共享连接池', async () => {
    const proxyHits: Array<{ host?: string; url?: string }> = []
    const proxyServer = await startServer((req, res) => {
      proxyHits.push({ host: req.headers.host, url: req.url })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ proxied: true }))
    })
    const directServer = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ direct: true }))
    })

    const cfg = loadNetworkConfig({
      env: {
        C2A_PROXY_DEFAULT: proxyServer.url,
        C2A_PROXY_CODEARTS: proxyServer.url,
        C2A_PROXY_QODERCN: proxyServer.url,
        C2A_PROXY_MONKEYCODE: proxyServer.url,
        C2A_PROXY_MINIMAX: proxyServer.url,
        C2A_PROXY_DOUBAO: proxyServer.url,
        C2A_PROXY_QWENWORK: proxyServer.url,
        C2A_PROXY_AUTOCLAW: proxyServer.url,
      },
    })

    // 海外渠道全部经由代理出网，且各自持有独立连接池实例
    const overseas = ['workbuddy', 'agnescodeintl', 'todayintl', 'magicrewintl', 'qwenworkintl', 'autoclawintl'] as const
    const transports = new Set<unknown>()
    for (const ch of overseas) {
      const t = getChannelTransport(ch, 'acc-1', 'https://api.overseas.invalid/v1', { config: cfg })
      expect(transports.has(t), ch).toBe(false)
      transports.add(t)

      const res = await channelFetch(ch, 'acc-1', 'http://api.overseas.invalid/v1/ping', { method: 'GET' }, {
        config: cfg,
        forceIsolatedPool: true,
      })
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ proxied: true })
    }
    expect(proxyHits).toHaveLength(overseas.length)

    // 国内直连渠道（含国内兄弟 buddy/agnescode/today/magicrew/qwenwork/autoclaw 与禁用渠道）绝不走代理
    const domestic = ['buddy', 'agnescode', 'today', 'magicrew', 'qwenwork', 'autoclaw', 'codearts', 'qodercn', 'monkeycode', 'minimax', 'doubao'] as const
    for (const ch of domestic) {
      const res = await channelFetch(ch, 'acc-1', `${directServer.url}/ping`, { method: 'GET' }, {
        config: cfg,
        forceIsolatedPool: true,
      })
      expect(res.status, ch).toBe(200)
      expect(await res.json(), ch).toEqual({ direct: true })
    }
    /**
     * ⚠️⚠️ **上面那圈 `channelFetch` 断言抓不到「国内继承全局代理」**（正向审计 M4 实测）：
     * 它打的是 `directServer.url` = `127.0.0.1:PORT`，而 `BUILTIN_NO_PROXY` 恒含
     * `127.0.0.1` ⇒ 任何代理都会在 `applyNoProxy` 里被绕过成直连 ⇒ 断言恒真。
     * 审计员变异「删掉 `resolveEffectiveProxy` 的国内早退」后该用例 **4/4 仍绿**。
     *
     * ⇒ 必须用一个**非回环**目标（`noProxy` 够不着）+ **路由解析**判据，
     *   而不是真的发请求（`*.invalid` 不可解析，真发必失败）。
     */
    for (const ch of domestic) {
      const route = resolveChannelRoute(ch, 'acc-1', `https://api.${ch}.invalid/ping`, { config: cfg })
      expect(route.mode, `★ ${ch} 不得继承全局代理（判据必须用非回环目标，否则 noProxy 会掩掉）`)
        .toBe('direct')
    }
    expect(proxyHits).toHaveLength(overseas.length)
  })

  it('proxy ↔ direct 来回切换时回收所有旧连接池，且国内数据面免疫 NODE_USE_ENV_PROXY', async () => {
    const closeLog: string[] = []
    const makeFactory = (tag: string) => () => ({
      close: () => { closeLog.push(tag) },
      destroy: vi.fn(),
    })
    const target = 'https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist'
    const proxyCfg = loadNetworkConfig({ env: { C2A_PROXY_GEMINI: 'http://127.0.0.1:7890' } })
    const directCfg = loadNetworkConfig({ env: {} })

    getChannelTransport('gemini', 'sw-1', target, { config: proxyCfg, poolFactory: makeFactory('p1') })
    getChannelTransport('gemini', 'sw-1', target, { config: directCfg, poolFactory: makeFactory('d1') })
    getChannelTransport('gemini', 'sw-1', target, { config: proxyCfg, poolFactory: makeFactory('p2') })
    getChannelTransport('gemini', 'sw-1', target, { config: directCfg, poolFactory: makeFactory('d2') })

    await Promise.resolve()
    expect(closeLog).toEqual(['p1', 'd1', 'p2'])
    expect(activeChannelPoolCount('gemini')).toBe(1)

    // 国内渠道数据面使用 channelFetch（隔离 Direct Agent），即使注入 NODE_USE_ENV_PROXY=1 + 死代理端口也不受影响
    const domesticServer = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })
    vi.stubEnv('NODE_USE_ENV_PROXY', '1')
    vi.stubEnv('HTTP_PROXY', 'http://127.0.0.1:9')
    vi.stubEnv('HTTPS_PROXY', 'http://127.0.0.1:9')
    try {
      const res = await channelFetch(
        'codearts',
        '',
        `${domesticServer.url}/ping`,
        { method: 'GET' },
        { config: directCfg, forceIsolatedPool: true },
      )
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ ok: true })
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('proxy 与 noProxy 目标交替访问时不反复拆建连接池，切回直连才淘汰旧代理池', async () => {
    const created: string[] = []
    const closed: string[] = []
    let seq = 0
    const poolFactory = () => {
      const id = `pool-${++seq}`
      created.push(id)
      return {
        close: () => { closed.push(id) },
        destroy: vi.fn(),
      }
    }
    const proxyCfg = loadNetworkConfig({
      env: {
        C2A_PROXY_GEMINI: 'http://127.0.0.1:7890',
        C2A_NO_PROXY: 'oauth2.googleapis.com',
      },
    })
    const directCfg = loadNetworkConfig({ env: {} })
    const proxiedUrl = 'https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist'
    const noProxyUrl = 'https://oauth2.googleapis.com/token'

    const seenProxyHandles = new Set<unknown>()
    const seenDirectHandles = new Set<unknown>()
    for (let i = 0; i < 5; i += 1) {
      const p = getChannelTransport('gemini', 'alt-1', proxiedUrl, { config: proxyCfg, poolFactory })
      const d = getChannelTransport('gemini', 'alt-1', noProxyUrl, { config: proxyCfg, poolFactory })
      expect(p.effective.mode).toBe('proxy')
      expect(d.effective).toMatchObject({ mode: 'direct', source: 'no_proxy' })
      seenProxyHandles.add(p.transport)
      seenDirectHandles.add(d.transport)
    }

    // 反序（先 noProxy 再 proxy）也不得抖动重建
    for (let i = 0; i < 3; i += 1) {
      const d = getChannelTransport('gemini', 'alt-2', noProxyUrl, { config: proxyCfg, poolFactory })
      const p = getChannelTransport('gemini', 'alt-2', proxiedUrl, { config: proxyCfg, poolFactory })
      expect(d.effective).toMatchObject({ mode: 'direct', source: 'no_proxy' })
      expect(p.effective.mode).toBe('proxy')
    }

    await Promise.resolve()
    expect(created).toHaveLength(4)
    expect(closed).toEqual([])
    expect(seenProxyHandles.size).toBe(1)
    expect(seenDirectHandles.size).toBe(1)
    expect(activeChannelPoolCount('gemini')).toBe(4)

    // 真正把 alt-1 切到直连（不再是 noProxy 旁路）时，必须淘汰它之前的代理池
    getChannelTransport('gemini', 'alt-1', proxiedUrl, { config: directCfg, poolFactory })
    await Promise.resolve()
    expect(closed).toEqual(['pool-1'])
    expect(activeChannelPoolCount('gemini')).toBe(3)
  })

  it('非测试环境下包装 globalThis.fetch 不得让国内直连绕过隔离连接池', async () => {
    const domesticServer = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ isolated: true }))
    })
    const directCfg = loadNetworkConfig({ env: {} })
    const originalFetch = globalThis.fetch
    const wrappedCalls: string[] = []
    globalThis.fetch = ((input: RequestInfo | URL) => {
      wrappedCalls.push(String(input))
      return Promise.reject(new Error('should-not-use-global-fetch'))
    }) as typeof fetch
    vi.stubEnv('VITEST', '')
    vi.stubEnv('NODE_ENV', 'production')
    try {
      expect(isGlobalFetchStubbed()).toBe(false)
      const res = await channelFetch(
        'codearts',
        '',
        `${domesticServer.url}/ping`,
        { method: 'GET' },
        { config: directCfg },
      )
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ isolated: true })
      expect(wrappedCalls).toEqual([])
    } finally {
      globalThis.fetch = originalFetch
      vi.unstubAllEnvs()
    }
  })
})
