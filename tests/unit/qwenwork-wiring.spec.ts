/**
 * 千问办公（qwenwork / qwenworkintl）接线守卫（Task 9B Step 6）。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createServer, type RequestListener, type Server } from 'node:http'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { descriptorOf, creditCapabilitiesOf } from '../../src/provider-registry.js'
import { providerOfAccountRef } from '../../src/jet-hub-store.js'
import { createProviderCredits } from '../../src/provider-credits.js'
import { createProviderOnboarding } from '../../src/provider-onboarding.js'
import { QWENWORK, QWENWORKINTL, type QwenworkProduct } from '../../src/qwenwork-product.js'
import { exchangeQwenworkPat, pollQwenworkDeviceToken, refreshQwenworkCredential } from '../../src/qwenwork-oauth.js'
import { QwenworkAuth } from '../../src/qwenwork-auth.js'
import { QwenworkMaasSessionBroker } from '../../src/qwenwork-maas.js'
import { QwenworkAdapter } from '../../src/qwenwork-adapter.js'
import { closeAllChannelTransports } from '../../src/channel-http-client.js'
import { isProxySupportedChannel, loadNetworkConfig, PROXY_SUPPORTED_CHANNELS, resolveEffectiveProxy, setActiveNetworkConfig } from '../../src/network-config.js'
import { jetHubAuthsCallKeys } from '../helpers/jet-hub-auths.js'

const SRC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src')
const indexSrc = readFileSync(join(SRC_DIR, 'index.ts'), 'utf8')
const rpcSrc = readFileSync(join(SRC_DIR, 'jet-hub-rpc.ts'), 'utf8')
const aggSrc = readFileSync(join(SRC_DIR, 'aggregate-adapter.ts'), 'utf8')

describe('★ registry 声明', () => {
  for (const id of ['qwenwork', 'qwenworkintl']) {
    it(id + ' 在 PROVIDER_REGISTRY 且 channel:true', () => {
      const d = descriptorOf(id)
      expect(d).toBeDefined()
      expect(d?.channel).toBe(true)
      expect(d?.id).toMatch(/^[a-z]+$/)
    })
    it(id + ' 能力位：dailyCheckin=false、onboardingTasks=true、balance=true', () => {
      const d = descriptorOf(id)
      expect(d?.credits.dailyCheckin).toBe(false)
      expect(d?.credits.onboardingTasks).toBe(true)
      expect(d?.credits.balance).toBe(true)
      expect(creditCapabilitiesOf()[id]?.dailyCheckin).toBe(false)
    })
  }
})

describe('★ 账号 ref 前缀映射', () => {
  it('QWENWORK_ACCOUNT_X / QWENWORKINTL_ACCOUNT_X 映射回各自 provider', () => {
    expect(providerOfAccountRef('QWENWORK_ACCOUNT_ABCDEF')).toBe('qwenwork')
    expect(providerOfAccountRef('QWENWORKINTL_ACCOUNT_ABCDEF')).toBe('qwenworkintl')
  })
})

describe('★ 聚合通道与表项', () => {
  it('AGGREGATE_CHANNELS 含两个 id', () => {
    expect(aggSrc).toMatch(/'qwenwork'\s*,\s*'qwenworkintl'|"qwenwork"\s*,\s*"qwenworkintl"/)
  })
  it('createProviderCredits 表含两个 key', () => {
    const credits = createProviderCredits({} as never)
    expect(credits.qwenwork).toBeDefined()
    expect(credits.qwenworkintl).toBeDefined()
  })
  it('createProviderOnboarding 表含两个 key', () => {
    const onboarding = createProviderOnboarding()
    expect(onboarding.qwenwork).toBeDefined()
    expect(onboarding.qwenworkintl).toBeDefined()
  })
})

describe('★ index.ts / jet-hub-rpc.ts 接线', () => {
  it('index.ts 注册 QwenworkAuth 与 registerQwenworkLlm 两站', () => {
    expect(indexSrc).toMatch(/new QwenworkAuth\(ctx, \{ product: QWENWORK \}\)/)
    expect(indexSrc).toMatch(/new QwenworkAuth\(ctx, \{ product: QWENWORKINTL \}\)/)
    expect(indexSrc).toMatch(/registerQwenworkLlm\(/)
  })
  it('auths 命名对象含 qwenwork 与 qwenworkintl 键', () => {
    const keys = Object.keys(jetHubAuthsCallKeys(indexSrc))
    expect(keys).toContain('qwenwork')
    expect(keys).toContain('qwenworkintl')
  })
  it('account.create 有千问分支，SELF_HEAL_REFRESHABLE_PROVIDERS 含两 id', () => {
    expect(rpcSrc).toMatch(/provider === QWENWORK\.id \|\| provider === QWENWORKINTL\.id/)
    expect(rpcSrc).toMatch(/SELF_HEAL_REFRESHABLE_PROVIDERS[\s\S]{0,600}QWENWORK\.id/)
  })
})

/**
 * 对抗审计（2026-12-26）指出的一条**互相补偿链**：`getBroker(accountIdOverride)` →
 * `fetchForAccount` 把「与自身 accountKey 相同且未显式指定」的 id 归零成 `''` →
 * `index.ts` 的 `accountId || entry?.id || ''` 再把 `''` 兜回该账号 id。
 * 三者**成对存在**才能保证「探测/非轮换模式下 MaaS 会话仍走账号级代理」；
 * 单独改任一处都不会有测试红（M9/M10/M12 实测全绿）。
 *
 * 这条守卫是**源码级**的，专门锁「三处必须同时改」这个约束：
 * 行为级很难构造（需要同时命中三条分支），而漏改一处的后果是静默降级到渠道池。
 */
describe('★ qwenwork 探测路径的「账号级代理」三处补偿必须成对（源码级）', () => {
  it('★★ index.ts 两站 probeById 都必须传入 entry.id 并把空串兜回账号 id', () => {
    for (const channel of ['QWENWORK', 'QWENWORKINTL']) {
      expect(indexSrc, `${channel} 的 fetchFor 必须把空串兜回 entry.id`)
        .toContain(`getChannelFetcher(${channel}.id, accountId || entry?.id || '')`)
    }
    // MaaS 探测的 accountIdOverride 必须来自 entry.id（否则 broker 键退化成 'default'，
    //  MaaS 会话就会用渠道池而不是账号池）。⚠️ 不写成「probeById … accountIdOverride」的
    //  邻接正则：两者之间隔着 2000+ 字符的构造代码，邻接断言会假红。

    // ⚠️ 断言**两处**（qwenwork / qwenworkintl 各一），不能只 toContain ——
    // 只留一处仍会长绿，而少的那一站会静默退回渠道池（本仓「漏接一家」的经典形态）。
    const overrideCount = indexSrc.split('accountIdOverride: entry.id').length - 1
    expect(overrideCount, '两站的 MaaS 探测都必须传 accountIdOverride: entry.id').toBe(2)
  })

  it('★★ adapter 必须把「与自身 accountKey 相同且未显式指定」的 id 归零成空串', () => {
    const adapterSrc = readFileSync(join(SRC_DIR, 'qwenwork-adapter.ts'), 'utf8')
    expect(adapterSrc)
      .toContain('accountId === this.accountKey && this.options.accountKey === undefined ? \'\' : accountId')
  })
})

describe('★ qwenworkintl 三级代理接入与全链路隔离连接池', () => {
  const servers: Server[] = []

  async function startProxy(handler: RequestListener): Promise<{ url: string }> {
    const server = createServer(handler)
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const addr = server.address()
    if (typeof addr !== 'object' || addr === null) throw new Error('proxy server address unavailable')
    return { url: `http://127.0.0.1:${addr.port}` }
  }

  afterEach(async () => {
    await closeAllChannelTransports(50)
    setActiveNetworkConfig(undefined)
    while (servers.length > 0) {
      const s = servers.pop()!
      await new Promise<void>((resolve) => s.close(() => resolve()))
    }
  })

  it('白名单包含 qwenworkintl 且排除国内站 qwenwork；三级优先级（账号 > 渠道 > 全局）生效', () => {
    expect(PROXY_SUPPORTED_CHANNELS).toContain('qwenworkintl')
    expect(isProxySupportedChannel('qwenworkintl')).toBe(true)
    expect(isProxySupportedChannel('qwenwork')).toBe(false)

    const cfg = loadNetworkConfig({
      env: {
        C2A_PROXY_DEFAULT: 'http://10.0.0.1:8000',
        C2A_PROXY_QWENWORKINTL: 'http://10.0.0.2:8002',
        C2A_PROXY_QWENWORKINTL_ACCOUNT_ACC_1: 'http://10.0.0.3:8003',
        C2A_PROXY_QWENWORKINTL_ACCOUNT_ACC_DIRECT: 'direct',
      },
    })

    const rAcc = resolveEffectiveProxy(cfg, 'qwenworkintl', 'acc-1', { targetUrl: 'https://gateway.qwenwork.ai/api/desktop-sessions' })
    expect(rAcc.mode).toBe('proxy')
    expect(rAcc.source).toBe('account')
    if (rAcc.mode === 'proxy') expect(rAcc.proxy.url).toBe('http://10.0.0.3:8003')

    const rDirect = resolveEffectiveProxy(cfg, 'qwenworkintl', 'acc-direct', { targetUrl: 'https://gateway.qwenwork.ai/api/desktop-sessions' })
    expect(rDirect).toEqual({ mode: 'direct', source: 'account', forcedDirect: true })

    const rChannel = resolveEffectiveProxy(cfg, 'qwenworkintl', 'acc-other', { targetUrl: 'https://gateway.qwenwork.ai/api/desktop-sessions' })
    expect(rChannel.mode).toBe('proxy')
    expect(rChannel.source).toBe('channel')
    if (rChannel.mode === 'proxy') expect(rChannel.proxy.url).toBe('http://10.0.0.2:8002')

    const rCn = resolveEffectiveProxy(cfg, 'qwenwork', 'acc-1', { targetUrl: 'https://gateway.qwenwork.cn/api/desktop-sessions' })
    expect(rCn).toEqual({ mode: 'direct', source: 'none', forcedDirect: false })
  })

  const httpIntlProduct: QwenworkProduct = {
    ...QWENWORKINTL,
    origin: 'http://qwenwork.invalid',
    gatewayBaseUrl: 'http://gateway.qwenwork.invalid',
  }

  it('PAT 兑换缺省 fetcher 走 qwenworkintl 渠道代理', async () => {
    const proxiedUrls: string[] = []
    const proxy = await startProxy((req, res) => {
      proxiedUrls.push(req.url ?? '')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: { device_token: 't1-proxied', refresh_token: 'rt-2', expires_in: 3600 } }))
    })
    setActiveNetworkConfig(loadNetworkConfig({ env: { C2A_PROXY_QWENWORKINTL: proxy.url } }))
    const patCred = await exchangeQwenworkPat(httpIntlProduct, 'pat-demo')
    expect(patCred.access_token).toBe('t1-proxied')
    expect(proxiedUrls.some((u) => u.includes('/api/v1/jobToken/exchange'))).toBe(true)
  })

  it('凭据续期缺省 fetcher 走 qwenworkintl 渠道代理', async () => {
    const proxiedUrls: string[] = []
    const proxy = await startProxy((req, res) => {
      proxiedUrls.push(req.url ?? '')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: { device_token: 't1-refreshed', refresh_token: 'rt-3', expires_in: 3600 } }))
    })
    setActiveNetworkConfig(loadNetworkConfig({ env: { C2A_PROXY_QWENWORKINTL: proxy.url } }))
    const refreshed = await refreshQwenworkCredential(httpIntlProduct, {
      access_token: 't1-old',
      refresh_token: 'rt-2',
      expires_at: Date.now() - 1000,
      client_id: httpIntlProduct.clientId,
      redirect_uri: httpIntlProduct.redirectUri,
      site: httpIntlProduct.site,
    })
    expect(refreshed.access_token).toBe('t1-refreshed')
    expect(proxiedUrls.some((u) => u.includes('/api/v1/deviceToken/refresh'))).toBe(true)
  })

  it('MaaS Broker 缺省 fetcher 走 qwenworkintl 渠道代理', async () => {
    const proxiedUrls: string[] = []
    const proxy = await startProxy((req, res) => {
      proxiedUrls.push(req.url ?? '')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ access_token: 't2-proxied', base_url: 'http://maas.qwenwork.invalid', ttl_ms: 3600_000 }))
    })
    setActiveNetworkConfig(loadNetworkConfig({ env: { C2A_PROXY_QWENWORKINTL: proxy.url } }))
    const broker = new QwenworkMaasSessionBroker({
      product: httpIntlProduct,
      getHostToken: async () => ({ token: 't1-proxied', accountKey: 'acct-1', endpoint: httpIntlProduct.gatewayBaseUrl }),
    })
    const session = await broker.resolve('sess-1')
    expect(session.accessToken).toBe('t2-proxied')
    expect(proxiedUrls.some((u) => u.includes('/api/desktop-sessions'))).toBe(true)
  })

  it('Adapter 目录拉取缺省 fetcher 走 qwenworkintl 渠道代理', async () => {
    const proxiedUrls: string[] = []
    const proxy = await startProxy((req, res) => {
      proxiedUrls.push(req.url ?? '')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ catalog: [{ key: 'flash', display_name: 'Flash', format: 'openai/chat-completions', enable: true }] }))
    })
    setActiveNetworkConfig(loadNetworkConfig({ env: { C2A_PROXY_QWENWORKINTL: proxy.url } }))
    const adapter = new QwenworkAdapter({
      product: httpIntlProduct,
      getAccessToken: async () => 't1-proxied',
    })
    const models = await adapter.listModels(httpIntlProduct.id)
    expect(models.some((m) => m.id === 'flash')).toBe(true)
    expect(proxiedUrls.some((u) => u.includes('/api/desktop/chat-modes'))).toBe(true)
  })

  /**
   * 正向审计（2026-12-26）点名的**第五条腿**：扫码登录的「设备授权轮询」
   * （`/api/v1/deviceToken/poll`）。上面两条用例覆盖了 PAT 兑换、续期、目录、MaaS 会话，
   * 但 `startLogin` 里「恒传 `fetcherFor(accountId)`」这一步没有代理级断言 ——
   * 把它改回 `globalThis.fetch` 也没有用例会红。
   *
   * 判据：product 的 `gatewayBaseUrl` 是不可解析的 `.invalid` 域名 ⇒ 只要请求绕过隔离池
   * 就必然连不上；能拿到代理返回的 token，就等于证明了「确实经 qwenworkintl 渠道代理出网」。
   */
  it('★ 设备授权轮询（deviceToken/poll）也走 qwenworkintl 渠道代理', async () => {
    const hits: string[] = []
    const nonce = 'nonce-from-proxy'
    const proxy = await startProxy((req, res) => {
      const target = req.url ?? ''
      hits.push(target)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: { device_token: 't-poll-proxied', nonce } }))
    })
    setActiveNetworkConfig(loadNetworkConfig({ env: { C2A_PROXY_QWENWORKINTL: proxy.url } }))
    const httpIntlProduct: QwenworkProduct = {
      ...QWENWORKINTL,
      origin: 'http://qwenwork.invalid',
      gatewayBaseUrl: 'http://gateway.qwenwork.invalid',
    }
    const credential = await pollQwenworkDeviceToken({
      product: httpIntlProduct,
      nonce,
      verifier: 'verifier-x',
      intervalMs: 5,
      timeoutMs: 5_000,
    })
    expect(credential.access_token).toBe('t-poll-proxied')
    expect(hits.some((u) => u.includes('/api/v1/deviceToken/poll'))).toBe(true)
  })

  /**
   * 对抗审计 M16 实测出的**真实退化且零守卫**的一条：
   * 把 `startLogin` 的 `fetchImpl: this.fetcherFor(options?.accountId)` 退回 PR 前形态
   * （条件透传 / 只在有 fetchImpl 时传），扫码登录的设备轮询就会**从账号级代理悄悄掉回
   * 渠道级代理** —— 行为确实变了，但 12 个 qwenwork spec 全绿。
   *
   * 判据：账号代理与渠道代理各起一个真实 HTTP 服务；`startLogin({accountId})` 后
   * `/api/v1/deviceToken/poll` 必须只出现在**账号**代理的命中日志里，渠道代理 0 命中。
   */
  it('★ startLogin({accountId}) 的设备轮询必须走**账号级**代理（渠道代理 0 命中）', async () => {
    const channelHits: string[] = []
    const accountHits: string[] = []
    const respond = (log: string[]): RequestListener => (req, res) => {
      const target = req.url ?? ''
      log.push(target)
      res.writeHead(200, { 'content-type': 'application/json' })
      if (target.includes('/api/v1/deviceToken/poll')) {
        res.end(JSON.stringify({ data: { device_token: 't-login-proxied' } }))
        return
      }
      res.end(JSON.stringify({ ok: true }))
    }
    const channelProxy = await startProxy(respond(channelHits))
    const accountProxy = await startProxy(respond(accountHits))
    setActiveNetworkConfig(loadNetworkConfig({
      env: {
        C2A_PROXY_QWENWORKINTL: channelProxy.url,
        C2A_PROXY_QWENWORKINTL_ACCOUNT_ACCT_1: accountProxy.url,
      },
    }))
    const httpIntlProduct: QwenworkProduct = {
      ...QWENWORKINTL,
      origin: 'http://qwenwork.invalid',
      gatewayBaseUrl: 'http://gateway.qwenwork.invalid',
    }
    const kv = new Map<string, string>()
    const auth = new QwenworkAuth(new Context(), {
      product: httpIntlProduct,
      store: {
        resolve: async (ref) => {
          const v = kv.get(String(ref))
          return v === undefined ? undefined : { value: v }
        },
        set: async (ref, value) => { kv.set(String(ref), value) },
        unset: async (ref) => { kv.delete(String(ref)) },
      },
      warnImpl: () => {},
    })
    const handle = auth.startLogin({ accountId: 'acct-1', openBrowser: () => false } as never)
    try {
      const deadline = Date.now() + 4_000
      while (Date.now() < deadline
        && !accountHits.some(u => u.includes('/api/v1/deviceToken/poll'))) {
        await new Promise<void>((resolve) => setTimeout(resolve, 10))
      }
      expect(accountHits.some(u => u.includes('/api/v1/deviceToken/poll')),
        '账号级代理必须收到设备轮询').toBe(true)
      expect(channelHits.filter(u => u.includes('/api/v1/deviceToken/poll')),
        '渠道级代理不得收到设备轮询（账号 > 渠道）').toEqual([])
    } finally {
      handle.close()
    }
  })

  it('QwenworkAuth 与账号级代理覆盖（账号 > 渠道）在 PAT、续期、目录与 MaaS 路径全链路生效', async () => {
    const channelHits: string[] = []
    const accountHits: string[] = []
    const makeHandler = (log: string[]): RequestListener => (req, res) => {
      const target = req.url ?? ''
      log.push(target)
      res.writeHead(200, { 'content-type': 'application/json' })
      if (target.includes('/api/v1/jobToken/exchange') || target.includes('/api/v1/deviceToken/refresh')) {
        res.end(JSON.stringify({ data: { device_token: 't1-auth-proxied', refresh_token: 'rt-auth', expires_in: 3600 } }))
        return
      }
      if (target.includes('/api/desktop-sessions')) {
        res.end(JSON.stringify({ access_token: 't2-auth-proxied', base_url: 'http://maas.qwenwork.invalid', ttl_ms: 3600_000 }))
        return
      }
      if (target.includes('/api/desktop/chat-modes')) {
        res.end(JSON.stringify({ catalog: [{ key: 'pro', display_name: 'Pro', format: 'openai/chat-completions', enable: true }] }))
        return
      }
      res.end(JSON.stringify({ ok: true }))
    }
    const channelProxy = await startProxy(makeHandler(channelHits))
    const accountProxy = await startProxy(makeHandler(accountHits))

    setActiveNetworkConfig(loadNetworkConfig({
      env: {
        C2A_PROXY_QWENWORKINTL: channelProxy.url,
        C2A_PROXY_QWENWORKINTL_ACCOUNT_ACCT_1: accountProxy.url,
      },
    }))

    const httpIntlProduct: QwenworkProduct = {
      ...QWENWORKINTL,
      origin: 'http://qwenwork.invalid',
      gatewayBaseUrl: 'http://gateway.qwenwork.invalid',
    }
    const kv = new Map<string, string>()
    const ctx = new Context()
    const auth = new QwenworkAuth(ctx, {
      product: httpIntlProduct,
      store: {
        resolve: async (ref) => {
          const v = kv.get(String(ref))
          return v === undefined ? undefined : { value: v }
        },
        set: async (ref, value) => { kv.set(String(ref), value) },
        unset: async (ref) => { kv.delete(String(ref)) },
      },
      warnImpl: () => {},
    })
    try {
      const fakePool = {
        listAccountsByProvider: () => [{ id: 'acct-1', credentialRef: 'QWENWORKINTL_ACCOUNT_ACCT1' }],
        updateAccount: async () => {},
        addAccount: async () => {},
      } as never

      const cred = await auth.loginWithPat('pat-auth', { accountId: 'acct-1', refName: 'QWENWORKINTL_ACCOUNT_ACCT1' })
      expect(cred.access_token).toBe('t1-auth-proxied')
      await auth.refreshAccount('QWENWORKINTL_ACCOUNT_ACCT1', fakePool, 'acct-1', true)
      const models = await auth.fetchModels(fakePool)
      expect(models.some((m) => m.id === 'pro')).toBe(true)
      const maas = await auth.resolveMaasSession('sess-auth', 'acct-1')
      expect(maas.accessToken).toBe('t2-auth-proxied')

      expect(accountHits.some((u) => u.includes('/api/v1/jobToken/exchange'))).toBe(true)
      expect(accountHits.some((u) => u.includes('/api/v1/deviceToken/refresh'))).toBe(true)
      expect(accountHits.some((u) => u.includes('/api/desktop/chat-modes'))).toBe(true)
      expect(accountHits.some((u) => u.includes('/api/desktop-sessions'))).toBe(true)
      expect(channelHits).toEqual([])
    } finally {
      auth.stop()
    }
  })

  it('broker() 按 refName:accountId 隔离缓存并按各自账号代理出网', async () => {
    const proxy1Hits: string[] = []
    const proxy2Hits: string[] = []
    const proxy1 = await startProxy((req, res) => {
      proxy1Hits.push(req.url ?? '')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ access_token: 't2-from-proxy-1', base_url: 'http://maas.qwenwork.invalid', ttl_ms: 3600_000 }))
    })
    const proxy2 = await startProxy((req, res) => {
      proxy2Hits.push(req.url ?? '')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ access_token: 't2-from-proxy-2', base_url: 'http://maas.qwenwork.invalid', ttl_ms: 3600_000 }))
    })

    setActiveNetworkConfig(loadNetworkConfig({
      env: {
        C2A_PROXY_QWENWORKINTL_ACCOUNT_ACCT_1: proxy1.url,
        C2A_PROXY_QWENWORKINTL_ACCOUNT_ACCT_2: proxy2.url,
      },
    }))

    const sharedCred = JSON.stringify({
      access_token: 't1-shared',
      refresh_token: 'rt-shared',
      expires_at: Date.now() + 3600_000,
    })
    const auth = new QwenworkAuth(new Context(), {
      product: httpIntlProduct,
      store: {
        resolve: async () => ({ value: sharedCred }),
        set: async () => {},
        unset: async () => {},
      },
      warnImpl: () => {},
    })
    try {
      const s1 = await auth.resolveMaasSession('same-session', 'acct-1')
      const s2 = await auth.resolveMaasSession('same-session', 'acct-2')
      expect(s1.accessToken).toBe('t2-from-proxy-1')
      expect(s2.accessToken).toBe('t2-from-proxy-2')
      expect(proxy1Hits.some((u) => u.includes('/api/desktop-sessions'))).toBe(true)
      expect(proxy2Hits.some((u) => u.includes('/api/desktop-sessions'))).toBe(true)
    } finally {
      auth.stop()
    }
  })

  it('importDesktopLogin({ accountId }) 透传账号级代理 fetcher（渠道代理 0 命中）', async () => {
    const channelHits: string[] = []
    const accountHits: string[] = []
    const channelProxy = await startProxy((req, res) => {
      channelHits.push(req.url ?? '')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })
    const accountProxy = await startProxy((req, res) => {
      accountHits.push(req.url ?? '')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })

    setActiveNetworkConfig(loadNetworkConfig({
      env: {
        C2A_PROXY_QWENWORKINTL: channelProxy.url,
        C2A_PROXY_QWENWORKINTL_ACCOUNT_ACCT_1: accountProxy.url,
      },
    }))

    const auth = new QwenworkAuth(new Context(), {
      product: httpIntlProduct,
      store: {
        resolve: async () => undefined,
        set: async () => {},
        unset: async () => {},
      },
      importDesktopImpl: async (_product, opts) => {
        const res = await opts?.fetchImpl?.(`${httpIntlProduct.gatewayBaseUrl}/api/desktop-import-probe`)
        expect(res?.ok).toBe(true)
        return {
          ok: true,
          credential: {
            access_token: 't1-imported',
            refresh_token: 'rt-imported',
            expires_at: Date.now() + 3600_000,
            client_id: httpIntlProduct.clientId,
            redirect_uri: httpIntlProduct.redirectUri,
            site: httpIntlProduct.site,
          },
        }
      },
      warnImpl: () => {},
    })
    try {
      const imported = await auth.importDesktopLogin({ accountId: 'acct-1' })
      expect(imported.access_token).toBe('t1-imported')
      expect(accountHits.some((u) => u.includes('/api/desktop-import-probe'))).toBe(true)
      expect(channelHits).toEqual([])
    } finally {
      auth.stop()
    }
  })
})
