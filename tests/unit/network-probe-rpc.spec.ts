import { createServer, type Server } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { clearChannelAccountProxyLookups, closeAllChannelTransports } from '../../src/channel-http-client.js'
import { loadNetworkConfig, setActiveNetworkConfig } from '../../src/network-config.js'
import { HARDCODED_PROBE_EXIT_URL, handleNetworkProbeRpc } from '../../src/network-probe-rpc.js'

const servers: Server[] = []

async function startServer(
  handler: Parameters<typeof createServer>[0],
): Promise<{ url: string; host: string; port: number }> {
  const server = createServer(handler)
  servers.push(server)
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const addr = server.address()
  if (typeof addr !== 'object' || addr === null) throw new Error('server address unavailable')
  return {
    url: `http://127.0.0.1:${addr.port}`,
    host: `127.0.0.1:${addr.port}`,
    port: addr.port,
  }
}

afterEach(async () => {
  clearChannelAccountProxyLookups()
  await closeAllChannelTransports(50)
  setActiveNetworkConfig(undefined)
  while (servers.length > 0) {
    const s = servers.pop()!
    await new Promise<void>((resolve) => s.close(() => resolve()))
  }
})

describe('network-probe-rpc：network.probeExit 硬编码目标与分流自测', () => {
  it('分别验证 gemini 走代理拿到代理出口 IP，codearts 直连拿到本机服务端出口 IP', async () => {
    expect(HARDCODED_PROBE_EXIT_URL).toBe('https://api.ipify.org?format=json')

    const directEcho = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ip: '100.64.0.1' }))
    })

    const proxyRequests: string[] = []
    const proxyServer = await startServer((req, res) => {
      proxyRequests.push(req.url ?? '')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ip: '203.0.113.88' }))
    })

    setActiveNetworkConfig(
      loadNetworkConfig({
        env: {
          C2A_PROXY_GEMINI: proxyServer.url,
        },
      }),
    )

    const geminiRes = await handleNetworkProbeRpc(
      {} as never,
      {},
      'network.probeExit',
      { channel: 'gemini' },
      { unitTestProbeUrl: 'http://probe.external.invalid/ip' },
    )
    expect(geminiRes).toMatchObject({
      ok: true,
      value: {
        channel: 'gemini',
        effectiveMode: 'proxy',
        source: 'channel',
        proxyLabel: proxyServer.url,
        exitIp: '203.0.113.88',
        status: 200,
      },
    })
    expect(proxyRequests).toEqual(['http://probe.external.invalid/ip'])

    const codeartsRes = await handleNetworkProbeRpc(
      {} as never,
      {},
      'network.probeExit',
      { channel: 'codearts' },
      { unitTestProbeUrl: `${directEcho.url}/ip` },
    )
    expect(codeartsRes).toMatchObject({
      ok: true,
      value: {
        channel: 'codearts',
        effectiveMode: 'direct',
        source: 'domestic_direct',
        proxyLabel: 'direct',
        exitIp: '100.64.0.1',
        status: 200,
      },
    })
    expect(proxyRequests).toHaveLength(1)

    // 4 个新增海外渠道支持独立走代理；国内直连渠道即使配置 defaults.proxy 也保持 domestic_direct
    setActiveNetworkConfig(
      loadNetworkConfig({
        env: {
          C2A_PROXY_DEFAULT: proxyServer.url,
        },
      }),
    )
    for (const intlChannel of ['workbuddy', 'agnescodeintl', 'todayintl', 'magicrewintl', 'qwenworkintl', 'autoclawintl']) {
      const res = await handleNetworkProbeRpc(
        {} as never,
        {},
        'network.probeExit',
        { channel: intlChannel },
        { unitTestProbeUrl: 'http://probe.external.invalid/ip' },
      )
      expect(res, intlChannel).toMatchObject({
        ok: true,
        value: {
          channel: intlChannel,
          effectiveMode: 'proxy',
          source: 'global',
          proxyLabel: proxyServer.url,
          exitIp: '203.0.113.88',
          status: 200,
        },
      })
    }
    for (const domesticChannel of ['qodercn', 'qwenwork', 'autoclaw']) {
      const domesticRes = await handleNetworkProbeRpc(
        {} as never,
        {},
        'network.probeExit',
        { channel: domesticChannel },
        { unitTestProbeUrl: `${directEcho.url}/ip` },
      )
      expect(domesticRes, domesticChannel).toMatchObject({
        ok: true,
        value: {
          channel: domesticChannel,
          effectiveMode: 'direct',
          source: 'domestic_direct',
          proxyLabel: 'direct',
          exitIp: '100.64.0.1',
          status: 200,
        },
      })
    }
  })

  it('强制禁止外部传入 probeUrl（探测目标硬编码不可覆盖），同时校验支持渠道边界', async () => {
    setActiveNetworkConfig(loadNetworkConfig({ env: {} }))

    for (const evilTarget of ['http://192.168.1.1/status', 'https://evil.example.com/ip', 'http://127.0.0.1:8080/healthz']) {
      const blocked = await handleNetworkProbeRpc(
        {} as never,
        {},
        'network.probeExit',
        { channel: 'gemini', probeUrl: evilTarget },
      )
      expect(blocked, evilTarget).toMatchObject({
        ok: false,
        error: { message: expect.stringMatching(/probeUrl|硬编码/) },
      })
    }

    const unsupportedRes = await handleNetworkProbeRpc(
      {} as never,
      {},
      'network.probeExit',
      { channel: 'unknown-provider-xyz' },
    )
    expect(unsupportedRes).toMatchObject({
      ok: false,
      error: { code: 'bad-request', message: expect.stringMatching(/未知渠道/) },
    })

    const unknownMethod = await handleNetworkProbeRpc(
      {} as never,
      {},
      'gemini.setProxy',
      {},
    )
    expect(unknownMethod).toBeUndefined()
  })

  it('国内渠道 probeExit 走隔离直连连接池而非全局 fetch，不受 NODE_USE_ENV_PROXY 污染', async () => {
    const directEcho = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ip: '100.64.0.9' }))
    })
    setActiveNetworkConfig(loadNetworkConfig({ env: {} }))
    vi.stubEnv('NODE_USE_ENV_PROXY', '1')
    vi.stubEnv('HTTP_PROXY', 'http://127.0.0.1:9')
    vi.stubEnv('HTTPS_PROXY', 'http://127.0.0.1:9')
    try {
      const res = await handleNetworkProbeRpc(
        {} as never,
        {},
        'network.probeExit',
        { channel: 'codearts' },
        { unitTestProbeUrl: `${directEcho.url}/ip` },
      )
      expect(res).toMatchObject({
        ok: true,
        value: {
          channel: 'codearts',
          effectiveMode: 'direct',
          source: 'domestic_direct',
          proxyLabel: 'direct',
          exitIp: '100.64.0.9',
        },
      })
    } finally {
      vi.unstubAllEnvs()
    }
  })
})
