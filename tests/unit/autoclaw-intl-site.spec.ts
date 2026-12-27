/**
 * **AutoClaw 国际版「查对站」守卫**（2026-10-20 审计补，P1）。
 *
 * ## 为什么必须单独一份
 *
 * PR121 自己在注释里把「漏传 `product` 会静默查错站」列为**头号陷阱**，
 * 但审计实测：把三处 `AUTOCLAW_INTL` 分别改成 `AUTOCLAW`（或删掉 `product` 实参），
 * **9 个 spec / 545 passed 全绿**。连 `AUTOCLAW_INTL.apiBase` 改成国内基址也
 * **407 passed 全绿**。
 *
 * 根因：`credits-runtime-parity.spec.ts` 的 `BALANCE_PATH_OF` 只比对**路径**
 *（`/agent-assetmgr/api/v1/wallets_std` 之类），而两站**路径完全相同** ——
 * 主机才是唯一的判别维度，而**没有任何用例断言主机**。
 * 对照 `tests/unit/minimax-intl.spec.ts` 逐端点断言 `agent.minimax.io`，
 * autoclaw 缺一份等价 spec。
 *
 * ## 本文件的判据（打**行为**，不打源码文本）
 *
 * 1. `AUTOCLAW_INTL.apiBase` 的主机名**逐字**是国际站，且与国内不同；
 * 2. 通过 `credits.balances` 走**真实端点路径**，断言请求**真的打到**国际站主机；
 * 3. 通过 `provider-expiry` 的折算路径，断言它也用国际站主机
 *    （这条是「漏传 product」最隐蔽的一处 —— 折算恒 `UNUSABLE` 时静默）。
 *
 * ⚠️ 判据必须读**请求 URL 的主机**，不能读「有没有发请求」：
 *    查错站同样会发请求，只是打到 `autoglm-acceleration-api.zhipuai.cn`。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer, type RequestListener, type Server } from 'node:http'
import { Context } from '@deepseek-ai/cordis'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AUTOCLAW, AUTOCLAW_INTL, AUTOCLAW_INTL_API_BASE, AUTOCLAW_API_BASE } from '../../src/autoclaw-product.js'
import { createProviderCredits } from '../../src/provider-credits.js'
import { createProviderExpiry } from '../../src/provider-expiry.js'
import { clearProviderRuntimes } from '../../src/provider-runtime.js'
import { AccountPool } from '../../src/account-pool.js'
import { AutoclawAdapter } from '../../src/autoclaw-adapter.js'
import { AutoclawAuth } from '../../src/autoclaw-auth.js'
import { fetchAutoclawBalanceDetailed } from '../../src/autoclaw-credits.js'
import { fetchAutoclawZaiAuthUrl } from '../../src/autoclaw-oauth.js'
import { closeAllChannelTransports, getChannelFetcher } from '../../src/channel-http-client.js'
import { loadNetworkConfig, setActiveNetworkConfig } from '../../src/network-config.js'
import { resolveChannelRoute } from '../../src/channel-http-client.js'

let isolatedHome: string
let previousHome: string | undefined

beforeEach(() => {
  previousHome = process.env.DSH_JET_HUB_STATE_DIR
  isolatedHome = mkdtempSync(join(tmpdir(), 'dsh-intl-site-'))
  process.env.DSH_JET_HUB_STATE_DIR = isolatedHome
  clearProviderRuntimes()
})

afterEach(() => {
  clearProviderRuntimes()
  if (previousHome === undefined) delete process.env.DSH_JET_HUB_STATE_DIR
  else process.env.DSH_JET_HUB_STATE_DIR = previousHome
  rmSync(isolatedHome, { recursive: true, force: true })
  vi.unstubAllGlobals()
})

const INTL_HOST = 'autoglm-api.autoglm.ai'
const CN_HOST = 'autoglm-acceleration-api.zhipuai.cn'

describe('AutoClaw 两站的基址必须物理隔离', () => {
  it('★ AUTOCLAW_INTL.apiBase 的主机名必须是国际站（且与国内不同）', () => {
    // ⚠️ 原仓库只断言了 `AUTOCLAW.apiBase`（`autoclaw.spec.ts:734`），
    //    国际版这条**从未被断言** ⇒ 改成国内基址 407 条全绿（审计实测）。
    expect(new URL(AUTOCLAW_INTL.apiBase).host).toBe(INTL_HOST)
    expect(new URL(AUTOCLAW.apiBase).host).toBe(CN_HOST)
    expect(
      AUTOCLAW_INTL.apiBase,
      '★ 两站基址必须不同 —— 相同时「漏传 product」就再也查不出来',
    ).not.toBe(AUTOCLAW.apiBase)
    expect(AUTOCLAW_INTL_API_BASE).toBe(AUTOCLAW_INTL.apiBase)
    expect(AUTOCLAW_API_BASE).toBe(AUTOCLAW.apiBase)
  })

  it('★ 两站的 userData 目录必须不同（三个读点共用这一处真相源）', () => {
    // ⚠️ 这是 P0 的根因字段：登录页 `/autoclaw/import-local` 与 `resolveDeviceId`
    //    原先各自写死国内目录。收进产品配置后，两站**必须**不同。
    expect(AUTOCLAW_INTL.userDataDirName).toBe('AutoClaw-oversea-official')
    expect(AUTOCLAW.userDataDirName).toBe('AutoClaw-official')
    expect(AUTOCLAW_INTL.userDataDirName).not.toBe(AUTOCLAW.userDataDirName)
  })

  it('★ 凭据 ref 前缀必须分属两个命名空间（否则账号归属会判错）', () => {
    expect(AUTOCLAW_INTL.defaultCredentialRef.startsWith('AUTOCLAWINTL_')).toBe(true)
    expect(AUTOCLAW.defaultCredentialRef.startsWith('AUTOCLAW_')).toBe(true)
    // ⚠️ `AUTOCLAWINTL` 以 `AUTOCLAW` 开头（超串），故这里只断言**不相同**。
    expect(AUTOCLAW_INTL.defaultCredentialRef).not.toBe(AUTOCLAW.defaultCredentialRef)
  })
})

describe('积分端点：国际版必须真的打到国际站主机', () => {
  it('★ credits.balances("autoclawintl") 的请求 URL 主机是国际站', async () => {
    const urls: string[] = []
    vi.stubGlobal('fetch', async (input: unknown) => {
      urls.push(String(input))
      // 返回一个「读得到但空」的合法响应，避免重试/回退干扰。
      return new Response(JSON.stringify({ code: 0, data: { total_balance: 0, wallets: [] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    const credits = createProviderCredits()
    const entry = credits.autoclawintl
    expect(entry, 'autoclawintl 必须登记积分能力').toBeDefined()

    // ⚠️ 必须走**真实**的 fetchBalanceDetailed —— 那正是「漏传 product」的现场。
    await entry!.fetchBalanceDetailed({ access_token: 'tok', device_id: 'dev' } as never)

    expect(urls.length, '★ 必须真的发过请求（否则下面关于主机的断言是恒真的）')
      .toBeGreaterThan(0)
    const hosts = urls.map((u) => new URL(u).host)
    expect(
      hosts.every((h) => h === INTL_HOST),
      `★ 所有请求必须打到国际站 ${INTL_HOST}，实际：${[...new Set(hosts)].join(', ')}`
      + '（打到国内站 = 漏传 product，症状是 410000 且日志零字）',
    ).toBe(true)
  })

  it('★ 反向对照：国内版必须打到国内站（证明上一条不是恒真）', async () => {
    const urls: string[] = []
    vi.stubGlobal('fetch', async (input: unknown) => {
      urls.push(String(input))
      return new Response(JSON.stringify({ code: 0, data: { total_balance: 0, wallets: [] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    const credits = createProviderCredits()
    await credits.autoclaw!.fetchBalanceDetailed({ access_token: 'tok', device_id: 'dev' } as never)

    const hosts = urls.map((u) => new URL(u).host)
    expect(hosts.length).toBeGreaterThan(0)
    expect(
      hosts.every((h) => h === CN_HOST),
      `国内版必须打到 ${CN_HOST}，实际：${[...new Set(hosts)].join(', ')}`,
    ).toBe(true)
  })
})

describe('聚合折算：国际版的 expiry 也必须打到国际站主机', () => {
  it('★ provider-expiry 的 autoclawintl 折算请求主机是国际站', async () => {
    const urls: string[] = []
    vi.stubGlobal('fetch', async (input: unknown) => {
      urls.push(String(input))
      return new Response(JSON.stringify({ code: 0, data: { total_balance: 0, wallets: [] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    const expiry = createProviderExpiry()
    const entry = expiry.autoclawintl
    expect(entry, 'autoclawintl 必须登记临期折算能力').toBeDefined()

    await entry!.credentialExpiry({ access_token: 'tok', device_id: 'dev' } as never, undefined)

    expect(urls.length, '★ 必须真的发过请求').toBeGreaterThan(0)
    const hosts = urls.map((u) => new URL(u).host)
    expect(
      hosts.every((h) => h === INTL_HOST),
      `★ 折算必须用国际站基址（漏传 product ⇒ 恒 UNUSABLE ⇒ 聚合轮换里静默不可见），`
      + `实际：${[...new Set(hosts)].join(', ')}`,
    ).toBe(true)
  })
})


describe('★ AutoClaw 全链路出网隔离：账号级代理 > 渠道级代理，国内站严格直连', () => {
  const servers: Server[] = []
  const intlHttp = { ...AUTOCLAW_INTL, apiBase: 'http://autoclaw-intl.invalid' }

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

  it('Z.ai auth-url、余额查询、Adapter 请求与 AutoclawAuth 均命中账号级代理而非渠道级代理', async () => {
    const accountHits: string[] = []
    const channelHits: string[] = []
    const accountProxy = await startProxy((req, res) => {
      accountHits.push(req.url ?? '')
      const target = req.url ?? ''
      if (target.includes('/autoclaw/chat/completions')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end('data: {"choices":[{"delta":{"content":"proxied-hi"}}]}\n\ndata: [DONE]\n\n')
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      if (target.includes('zai-oauth-url')) {
        res.end(JSON.stringify({ code: 0, data: { oauth_url: 'https://chat.z.ai/api/oauth/authorize?state=aosi.proxy', state: 'aosi.proxy' } }))
        return
      }
      if (target.includes('/wallets')) {
        res.end(JSON.stringify({ code: 0, data: { total_balance: 100, wallets: [{ public_wallet_type: 'reward', display_name: '奖励积分', balance: 100, display: true, priority: 10 }] } }))
        return
      }
      if (target.includes('/refresh')) {
        res.end(JSON.stringify({ code: 0, data: { access_token: 'stub-at-r', refresh_token: 'stub-rt-2', expires_in: 3600 } }))
        return
      }
      res.end(JSON.stringify({}))
    })
    const channelProxy = await startProxy((req, res) => {
      channelHits.push(req.url ?? '')
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'channel proxy should not be used' }))
    })

    setActiveNetworkConfig(loadNetworkConfig({
      env: {
        C2A_PROXY_AUTOCLAWINTL: channelProxy.url,
        C2A_PROXY_AUTOCLAWINTL_ACCOUNT_ACCT_1: accountProxy.url,
      },
    }))

    const authUrl = await fetchAutoclawZaiAuthUrl('http://127.0.0.1:18432/auth/callback-zai', { product: intlHttp, accountId: 'acct-1' })
    expect(authUrl.ok).toBe(true)

    const balance = await fetchAutoclawBalanceDetailed(
      { access_token: 'tok-intl', refresh_token: 'rt-intl', device_id: 'dev-intl' },
      { product: intlHttp, accountId: 'acct-1' },
    )
    expect(balance.balance?.total).toBe(100)

    const adapter = new AutoclawAdapter({
      product: intlHttp,
      resolveCredential: async () => ({ access_token: 'tok-intl', refresh_token: 'rt-intl', device_id: 'dev-intl' }),
      fetchFor: (accountId) => getChannelFetcher(intlHttp.id, accountId),
      currentAccountId: () => 'acct-1',
    })
    const chunks: string[] = []
    for await (const chunk of adapter.stream({
      provider: intlHttp.id,
      model: 'zai_auto',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    } as never)) {
      if (chunk.type === 'text-delta') chunks.push(chunk.text)
    }
    expect(chunks.join('')).toBe('proxied-hi')

    const ctx = new Context()
    ctx.provide('credentials', {
      resolve: async () => undefined,
      describe: async () => ({ configured: false, writable: true }),
      set: async () => {},
      unset: async () => {},
    } as never)
    ctx.provide('commands', { register: () => () => {} } as never)
    const auth = new AutoclawAuth(ctx, {
      product: intlHttp,
      fetchForAccount: (accountId) => getChannelFetcher(intlHttp.id, accountId),
    })
    await auth.verifyCredentialSite({ access_token: 'tok-intl', refresh_token: 'rt-intl', device_id: 'dev-intl' }, 'acct-1')
    const refreshed = await auth.refreshCredential({ access_token: 'tok-intl', refresh_token: 'rt-intl', device_id: 'dev-intl' }, 'acct-1')
    expect(refreshed.access_token).toBe('stub-at-r')

    expect(accountHits.some((u) => u.includes('zai-oauth-url'))).toBe(true)
    expect(accountHits.some((u) => u.includes('/wallets'))).toBe(true)
    expect(accountHits.some((u) => u.includes('/autoclaw/chat/completions'))).toBe(true)
    expect(accountHits.some((u) => u.includes('/refresh'))).toBe(true)
    expect(channelHits).toEqual([])
  })

  it('国内站 autoclaw 即使配置渠道级与全局级代理也保持严格直连', async () => {
    const proxyHits: string[] = []
    const proxy = await startProxy((req, res) => {
      proxyHits.push(req.url ?? '')
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end('{}')
    })
    const directHits: string[] = []
    const direct = await startProxy((req, res) => {
      directHits.push(req.url ?? '')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ code: 0, data: { total_balance: 7, wallets: [{ public_wallet_type: 'reward', display_name: '奖励积分', balance: 7, display: true, priority: 10 }] } }))
    })

    const cnHttp = { ...AUTOCLAW, apiBase: direct.url }
    setActiveNetworkConfig(loadNetworkConfig({
      env: {
        C2A_PROXY_DEFAULT: proxy.url,
        C2A_PROXY_AUTOCLAW: proxy.url,
        C2A_PROXY_AUTOCLAW_ACCOUNT_ACCT_1: proxy.url,
      },
    }))

    const balance = await fetchAutoclawBalanceDetailed(
      { access_token: 'tok-cn', refresh_token: 'rt-cn', device_id: 'dev-cn' },
      { product: cnHttp, accountId: 'acct-1' },
    )
    expect(balance.balance?.total).toBe(7)
    expect(directHits.some((u) => u.includes('/wallets'))).toBe(true)
    expect(proxyHits).toEqual([])
    expect(resolveChannelRoute('autoclaw', 'acct-1', 'https://autoglm-acceleration-api.zhipuai.cn/agent-assetmgr/api/v2/wallets').mode).toBe('direct')
    expect(resolveChannelRoute('autoclawintl', 'acct-1', 'https://autoglm-api.autoglm.ai/agent-assetmgr/api/v2/wallets').mode).toBe('proxy')
  })
})
