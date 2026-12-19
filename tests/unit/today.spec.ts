import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { LlmError, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { DSML_INVOKE_CLOSE, DSML_INVOKE_OPEN_PREFIX, DSML_PARAM_CLOSE, DSML_PARAM_OPEN_PREFIX, DSML_TOOL_CALLS_CLOSE, DSML_TOOL_CALLS_OPEN } from '../../src/dsml.js'
import { NEVER, UNUSABLE } from '../../src/aggregate-core.js'
import { buildVirtualModels } from '../../src/aggregate-catalog.js'
import { todayExpiry } from '../../src/aggregate-expiry.js'
import { providerOfAccountRef } from '../../src/jet-hub-store.js'
import { TodayAuth } from '../../src/today-auth.js'
import { fetchTodayBalanceDetailed, parseTodayBalanceFromStatus } from '../../src/today-credits.js'
import { TODAY, TODAY_INTL, resolveTodayModelEntry, type TodayProduct } from '../../src/today-product.js'
import {
  TodayUpstreamError,
  authenticateTodayCookie,
  clearTodayRuntimeCaches,
  diagnoseTodayCookieFailure,
  ensureTodayModelOption,
  exchangeTodayJwt,
  extractTodayCookiesFromHeaders,
  fetchTodayPricingStatus,
  fetchTodayModels,
  normalizeTodayCookieInput,
  parseTodayCredential,
  parseTodayModelItems,
  pollTodayReply,
  sendTodayMessage,
} from '../../src/today.js'
import {
  TodayAdapter,
  buildTodayPrompt,
  clearTodayThreadCache,
  selectUsableTodaySlots,
} from '../../src/today-adapter.js'
import { handleTodayRpc, todaySlotNamesOf } from '../../src/today-rpc.js'

afterEach(() => {
  clearTodayRuntimeCaches()
  vi.useRealTimers()
})

function okJson(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })
}

function makeCred(tok = 'valid.sig', realm: 'cn' | 'global' = 'cn') {
  return {
    cookie_raw: `__Secure-better-auth.session_token=${tok}`,
    realm,
  } as const
}

// ── 组 A：Cookie 清洗、解码/编码保真、同名去重、Max-Age=0 与 realm 严格隔离 ──

describe('Today Cookie 清洗、去重与 realm 严格校验', () => {
  it('支持裸值、多前缀头、cURL（含 Windows ^ 换行）、fetch、PS、Tab 行及 4 种 JSON', () => {
    const bare = normalizeTodayCookieInput('abc.def/+=')
    expect(bare.header).toBe('__Secure-better-auth.session_token=abc.def%2F%2B%3D')

    const headerMulti = normalizeTodayCookieInput(
      'Cookie: Set-Cookie: __Secure-better-auth.session_token=h1.sig; Path=/; HttpOnly; SameSite=Lax',
    )
    expect(headerMulti.header).toBe('__Secure-better-auth.session_token=h1.sig')

    const curlWin = normalizeTodayCookieInput(
      `curl ^"https://todayai.cn/api/token^" ^\r\n  -H ^"cookie: __Secure-better-auth.session_token=win.sig=^"`,
    )
    expect(curlWin.realmHint).toBe('cn')
    expect(curlWin.header).toBe('__Secure-better-auth.session_token=win.sig%3D')

    const curlB = normalizeTodayCookieInput(
      `curl 'https://today.ai/api/token' -b '__Secure-better-auth.session_token=intl.sig'`,
    )
    expect(curlB.realmHint).toBe('global')
    expect(curlB.header).toBe('__Secure-better-auth.session_token=intl.sig')

    const fetchSnippet = normalizeTodayCookieInput(
      `fetch("https://today.ai/api/token", {"headers": {"cookie": "__Secure-better-auth.session_token=f1.sig"}})`,
    )
    expect(fetchSnippet.header).toBe('__Secure-better-auth.session_token=f1.sig')

    const psSnippet = normalizeTodayCookieInput(
      `$session.Cookies.Add((New-Object System.Net.Cookie("__Secure-better-auth.session_token", "ps.sig", "/", "todayai.cn")))`,
    )
    expect(psSnippet.header).toBe('__Secure-better-auth.session_token=ps.sig')

    const tabRows = normalizeTodayCookieInput(
      'Name\tValue\tDomain\n__Secure-better-auth.session_token\ttab.sig\t.todayai.cn',
    )
    expect(tabRows.realmHint).toBe('cn')
    expect(tabRows.header).toBe('__Secure-better-auth.session_token=tab.sig')

    const jsonArr = normalizeTodayCookieInput(JSON.stringify([
      { domain: '.today.ai', name: '__Secure-better-auth.session_token', value: 'intl.tok=' },
    ]))
    expect(jsonArr.realmHint).toBe('global')
    expect(jsonArr.header).toBe('__Secure-better-auth.session_token=intl.tok%3D')

    const jsonSessObj = normalizeTodayCookieInput(JSON.stringify({
      domain: 'todayai.cn',
      session: { token: 'nested.tok' },
    }))
    expect(jsonSessObj.realmHint).toBe('cn')
    expect(jsonSessObj.header).toBe('__Secure-better-auth.session_token=nested.tok')
  })

  it('编码 + / = 保真且二次归一化保持严格幂等', () => {
    const first = normalizeTodayCookieInput('tok+a/b==')
    expect(first.header).toBe('__Secure-better-auth.session_token=tok%2Ba%2Fb%3D%3D')
    const second = normalizeTodayCookieInput(first.header)
    expect(second.header).toBe(first.header)
  })

  it('分号多段同名 Cookie 后者覆盖前者，不保留过期同名值', () => {
    const out = normalizeTodayCookieInput(
      '__Secure-better-auth.session_token=stale.sig; other=1; __Secure-better-auth.session_token=fresh.sig',
    )
    expect(out.header).toBe('__Secure-better-auth.session_token=fresh.sig; other=1')
  })

  it('extractTodayCookiesFromHeaders 忽略 Max-Age<=0、无关 Cookie，并对同名 Set-Cookie 去重', () => {
    const h = new Headers()
    h.append('set-cookie', '__Secure-better-auth.session_token=cleared.sig; Max-Age=0; Path=/')
    h.append('set-cookie', '__Secure-better-auth.session_data=neg.sig; Max-Age=-1; Path=/')
    h.append('set-cookie', 'theme=dark; Path=/')
    h.append('set-cookie', '__Secure-better-auth.session_token=first.sig; Path=/; HttpOnly')
    h.append('set-cookie', '__Secure-better-auth.session_token=latest.sig=; Path=/; HttpOnly')

    expect(extractTodayCookiesFromHeaders(h)).toBe('__Secure-better-auth.session_token=latest.sig%3D')
  })

  it('parseTodayCredential 按 realm / realmHint / expectedRealm / global 正确兜底，且拦截跨站错配', () => {
    // 显式匹配
    expect(parseTodayCredential(JSON.stringify(makeCred('a.b', 'cn')), 'cn')?.realm).toBe('cn')
    // 跨站显式 realm 不匹配 -> 拒绝
    expect(parseTodayCredential(JSON.stringify(makeCred('a.b', 'global')), 'cn')).toBeUndefined()
    // 缺 realm 但带跨站 URL 提示 -> 拒绝
    expect(parseTodayCredential(JSON.stringify({ cookie_raw: 'curl https://today.ai -b a.b' }), 'cn')).toBeUndefined()
    // 无显式 realm 与 hint 时兜底到 expectedRealm
    expect(parseTodayCredential(JSON.stringify({ cookie_raw: 'a.b' }), 'cn')?.realm).toBe('cn')
    // 连 expectedRealm 也无时兜底到 global
    expect(parseTodayCredential(JSON.stringify({ cookie_raw: 'a.b' }))?.realm).toBe('global')
    // 非法 realm / 坏 JSON -> undefined
    expect(parseTodayCredential(JSON.stringify({ cookie_raw: 'a.b', realm: 'eu' }), 'cn')).toBeUndefined()
    expect(parseTodayCredential('{bad-json')).toBeUndefined()
  })

  it('诊断缺失/缺签名/过期 Cookie', () => {
    expect(diagnoseTodayCookieFailure('foo=bar')).toContain('未在粘贴内容中找到')
    expect(diagnoseTodayCookieFailure('__Secure-better-auth.session_token=nosig')).toContain('缺少签名段')
    expect(diagnoseTodayCookieFailure('__Secure-better-auth.session_token=tok.sig')).toContain('已被上游拒绝')
  })
})

// ── 组 B：JWT 缓存、临期刷新、401 自愈与模型选择 TTL ──

describe('Today JWT 缓存、401 自愈与模型选择 TTL', () => {
  it('JWT 在有效期内复用缓存；expiresIn<60s 提前重换；两站缓存相互隔离；401 清缓存', async () => {
    let tokenCalls = 0
    const fetcher: typeof fetch = vi.fn(async (input) => {
      const u = String(input)
      if (u === `${TODAY.appBase}/api/token`) {
        tokenCalls++
        return okJson({ token: `jwt-cn-${tokenCalls}`, expiresIn: tokenCalls === 1 ? 3600 : 30 })
      }
      if (u === `${TODAY_INTL.appBase}/api/token`) {
        tokenCalls++
        return okJson({ token: `jwt-intl-${tokenCalls}`, expiresIn: 30 })
      }
      return new Response('not found', { status: 404 })
    })

    const cnCred = makeCred('same.sig', 'cn')
    const intlCred = makeCred('same.sig', 'global')
    expect(await exchangeTodayJwt(cnCred, TODAY, { fetcher })).toBe('jwt-cn-1')
    expect(await exchangeTodayJwt(cnCred, TODAY, { fetcher })).toBe('jwt-cn-1')
    expect(tokenCalls).toBe(1)

    // 同指纹切换成国际站不得命中 cn 缓存；且 expiresIn=30 < 60s 提前量，每次都会重换
    expect(await exchangeTodayJwt(intlCred, TODAY_INTL, { fetcher })).toBe('jwt-intl-2')
    expect(await exchangeTodayJwt(intlCred, TODAY_INTL, { fetcher })).toBe('jwt-intl-3')
    expect(tokenCalls).toBe(3)
  })

  it('业务接口首次返回 401 时强制刷新一次 JWT 并重试成功；连败则只重试一次后抛出', async () => {
    let tokenCount = 0
    let statusCalls = 0
    const fetcher: typeof fetch = vi.fn(async (input, init) => {
      const u = String(input)
      const headers = (init?.headers ?? {}) as Record<string, string>
      if (u === `${TODAY.appBase}/api/token`) {
        tokenCount++
        return okJson({ token: `jwt-${tokenCount}`, expiresIn: 3600 })
      }
      if (u === `${TODAY.apiBase}/v1/pricing/status`) {
        statusCalls++
        if (headers.Authorization === 'Bearer jwt-1') {
          return new Response('expired jwt', { status: 401 })
        }
        return okJson({ data: { status: { usage: { progress: 10 } } } })
      }
      return new Response('not found', { status: 404 })
    })

    const cred = makeCred('u401.sig', 'cn')
    const statusObj = await fetchTodayPricingStatus(cred, TODAY, { fetcher })
    expect(tokenCount).toBe(2)
    expect(statusCalls).toBe(2)
    expect((statusObj.usage as { progress: number }).progress).toBe(10)

    // 永远 401 时仅触发一次强制刷新，不陷入无限递归
    clearTodayRuntimeCaches()
    let foreverStatusCalls = 0
    const always401Fetch: typeof fetch = vi.fn(async (input) => {
      if (String(input).endsWith('/api/token')) return okJson({ token: 'bad-jwt', expiresIn: 3600 })
      foreverStatusCalls++
      return new Response('still 401', { status: 401 })
    })
    await expect(fetchTodayPricingStatus(cred, TODAY, { fetcher: always401Fetch })).rejects.toThrow(/401/)
    expect(foreverStatusCalls).toBe(2)
  })

  it('ensureTodayModelOption 跳过已选中模型、遵守 10 分钟 TTL 并在 401/429 时直接上抛', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-28T00:00:00Z'))

    let statusReads = 0
    let putCalls = 0
    let selected = 'model.glm-5.3'
    const fetcher: typeof fetch = vi.fn(async (input, init) => {
      const u = String(input)
      if (u.endsWith('/api/token')) return okJson({ token: 'jwt-m', expiresIn: 7200 })
      if (u.endsWith('/v1/model-services/selection')) {
        if (init?.method === 'PUT') {
          putCalls++
          selected = JSON.parse(String(init.body)).optionId
        } else {
          statusReads++
        }
        return okJson({ data: { selection: { type: 'official', optionId: selected } } })
      }
      return new Response('not found', { status: 404 })
    })

    const cred = makeCred('mopt.sig', 'cn')
    // 1. 已选中目标模型 -> 只读不 PUT，且写入 TTL 缓存
    await ensureTodayModelOption(cred, TODAY, 'model.glm-5.3', { fetcher })
    expect(statusReads).toBe(1)
    expect(putCalls).toBe(0)

    // 2. TTL 内同一模型 -> 0 网络请求
    await ensureTodayModelOption(cred, TODAY, 'model.glm-5.3', { fetcher })
    expect(statusReads).toBe(1)
    expect(putCalls).toBe(0)

    // 3. 切换新模型 -> 发 PUT 更新选中
    await ensureTodayModelOption(cred, TODAY, 'model.deepseek-v4.1-flash', { fetcher })
    expect(putCalls).toBe(1)

    // 4. 推进超过 10 分钟 -> 缓存过期，重新查一次状态
    vi.advanceTimersByTime(10 * 60_000 + 1)
    await ensureTodayModelOption(cred, TODAY, 'model.deepseek-v4.1-flash', { fetcher })
    expect(statusReads).toBe(3)
    expect(putCalls).toBe(1)

    // 5. model-services/selection 返回 429 时不吞错（留给外层冷却换号）
    clearTodayRuntimeCaches()
    const rateLimitedFetch: typeof fetch = vi.fn(async (input) => {
      if (String(input).endsWith('/api/token')) return okJson({ token: 'jwt-rl', expiresIn: 3600 })
      return new Response('too many', { status: 429 })
    })
    await expect(
      ensureTodayModelOption(cred, TODAY, 'model.glm-5.3', { fetcher: rateLimitedFetch }),
    ).rejects.toMatchObject({ status: 429 })
  })
})

// ── 组 C：目录解析（disabled / 去重 / 不编造窗口）与 accountPool 过滤 ──

describe('Today 官方模型服务', () => {
  const catalog = '/v1/model-services/catalog'
  const selection = '/v1/model-services/selection'
  const luna = { optionId: 'model.gpt-6-luna', name: 'GPT-6 Luna', description: '消耗 1 倍 | 对话、任务执行免费' }
  const pro = { optionId: 'model.gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', description: '消耗 5.5 倍', tags: [{ text: 'Pro' }] }

  it('国际版只读取官方条目，保留小数倍率，按账号的 disabled 判定可用性', async () => {
    const items = [luna, luna, pro, { ...pro, optionId: 'model.other', disabled: true },
      { optionId: 'mode.fast' }, { optionId: 'custom.credential_1.model' }, null]
    const models = await fetchTodayModels(makeCred('a.sig', 'global'), TODAY_INTL, {
      fetcher: async (input, init) => {
        if (String(input).endsWith('/api/token')) return okJson({ token: 'jwt' })
        if (String(input).endsWith('/v1/pricing/status')) return okJson({ data: { status: { plan: 'free' } } })
        expect(String(input)).toBe(TODAY_INTL.apiBase + catalog)
        expect(init?.headers).toMatchObject({
          'X-Client-Platform': 'web', 'X-App-Version': '2.0.0', 'X-Client-Capabilities': 'pricing.model_options.v2',
        })
        return okJson({ success: true, data: { official: { items }, custom: { items: [luna] } } })
      },
    })
    expect(models).toMatchObject([
      { id: 'gpt-6-luna', creditsRate: 1, description: '对话、任务执行免费' },
      { id: 'gemini-4-hydrogen', creditsRate: 5.5, badge: { text: 'Pro', tone: 'info' } },
      { id: 'other', creditsRate: 5.5, restriction: 'membership' },
    ])
    // `Pro` 是**标签**，不是解释性长文本：走 badge（composer 会渲染），不进 description。
    expect(models[1]?.description).toBeUndefined()
    expect(resolveTodayModelEntry('mode.fast')).toBeUndefined()
    expect(resolveTodayModelEntry('model.mode.balanced')).toBeUndefined()
  })

  it.each([TODAY, TODAY_INTL])('$id 切换官方模型并仅缓存确认过的选择', async (product) => {
    const paths: string[] = []
    let confirmed = false
    const fetcher: typeof fetch = async (input, init) => {
      if (String(input).endsWith('/api/token')) return okJson({ token: 'jwt' })
      paths.push(init?.method + ' ' + new URL(String(input)).pathname)
      if (init?.method === 'GET') return okJson({ data: { selection: null } })
      expect(JSON.parse(String(init?.body))).toEqual({ optionId: luna.optionId })
      return okJson({ success: true, data: { selection: { type: 'official', optionId: confirmed ? luna.optionId : pro.optionId } } })
    }
    const select = () => ensureTodayModelOption(makeCred('a.sig', product.realm), product, luna.optionId, { fetcher })
    await expect(select()).rejects.toMatchObject({ status: 502 })
    confirmed = true
    await select()
    await select()
    expect(paths).toEqual(['GET ' + selection, 'PUT ' + selection, 'GET ' + selection, 'PUT ' + selection])
  })

  describe.each([TODAY, TODAY_INTL])('$id 模型接口失败', (product) => {
    it.each([404, 405, 501, 403, 429, 500])('返回 %i 不回退旧模型接口，也不填充静态目录', async (status) => {
      const requests: string[] = []
      const cred = makeCred('service.sig', product.realm)
      const fetcher: typeof fetch = async (input) => {
        if (String(input).endsWith('/api/token')) return okJson({ token: 'jwt' })
        requests.push(new URL(String(input)).pathname)
        return new Response(null, { status })
      }
      const adapter = new TodayAdapter({
        product,
        slots: async () => [{ accountId: 'a', credential: cred }],
        fetchImpl: fetcher,
      })
      await expect(fetchTodayModels(cred, product, { fetcher })).rejects.toMatchObject({ status })
      expect(await adapter.listModels(product.id)).toEqual([])
      expect(adapter.listAllModels()).toEqual([])
      await expect(ensureTodayModelOption(cred, product, luna.optionId, { fetcher })).rejects.toMatchObject({ status })
      expect(requests).toEqual([catalog, catalog, selection])
      // ⚠️ 两站都**不回退**：旧切换端点与旧目录接口一个字都不许出现（负向断言）。
      expect(requests).not.toContain('/v1/pricing/model-option')
      expect(requests).not.toContain('/v1/pricing/status')
    })
  })

  it.each([TODAY, TODAY_INTL])('$id 不把异常响应当成未选择，也不使用旧接口绕过限流', async (product) => {
    const paths: string[] = []
    const cred = makeCred('invalid.sig', product.realm)
    const fetcher: typeof fetch = async (input, init) => {
      if (String(input).endsWith('/api/token')) return okJson({ token: 'jwt' })
      const path = new URL(String(input)).pathname
      paths.push(init?.method + ' ' + path)
      if (path === catalog) return new Response(null, { status: 429, headers: { 'Retry-After': '60' } })
      return okJson({ success: true, data: {} })
    }
    await expect(fetchTodayModels(cred, product, { fetcher })).rejects.toMatchObject({ status: 429, retryAfterMs: 60_000 })
    await expect(ensureTodayModelOption(cred, product, luna.optionId, { fetcher })).rejects.toMatchObject({ status: 502 })
    expect(paths).toEqual(['GET ' + catalog, 'GET ' + selection])
  })

  it.each([TODAY, TODAY_INTL])('$id 全部受限时只在面板保留模型，不回填静态模型或尝试旧接口', async (product) => {
    const paths: string[] = []
    const adapter = new TodayAdapter({
      product,
      slots: async () => [{ accountId: 'a', credential: makeCred('no.sig', product.realm) }],
      fetchImpl: async (input) => {
        if (String(input).endsWith('/api/token')) return okJson({ token: 'jwt' })
        paths.push(new URL(String(input)).pathname)
        return okJson({ data: { official: { items: [{ ...pro, disabled: true }] } } })
      },
    })
    expect(await adapter.listModels(product.id)).toEqual([])
    expect(adapter.listAllModels()).toMatchObject([{
      id: 'gemini-4-hydrogen', accountRestrictions: [{ accountId: 'a', reason: 'membership' }],
    }])
    expect(paths).toEqual([catalog, '/v1/pricing/status'])
  })

  it.each([TODAY, TODAY_INTL])('$id 额度耗尽时面板保留倍率，聚合只使用可选项，重置后重查', async (product) => {
    vi.useFakeTimers()
    const resetAt = Date.now() + 60_000
    const paths: string[] = []
    const adapter = new TodayAdapter({
      product, slots: async () => [{ accountId: 'a', credential: makeCred('quota.sig', product.realm) }],
      fetchImpl: async (input) => {
        if (String(input).endsWith('/api/token')) return okJson({ token: 'jwt' })
        const path = new URL(String(input)).pathname
        paths.push(path)
        if (path === catalog) return okJson({ data: { official: { items: [
          { ...pro, disabled: Date.now() < resetAt }, luna,
        ] } } })
        if (path === '/v1/pricing/status') return okJson({ data: { status: {
          plan: 'pro', serviceState: 'usage_locked', usage: { resetAt: new Date(resetAt).toISOString() },
          modelOptions: { options: [{ id: 'model.legacy' }] },
        } } })
        throw new Error(path)
      },
    })
    const active = await adapter.listModels(product.id)
    expect(active.map((m) => m.id)).toEqual(['gpt-6-luna'])
    expect(buildVirtualModels({ [product.id]: active }).flatMap((m) => m.candidates.map((c) => c.realId))).toEqual(['gpt-6-luna'])
    expect(adapter.listAllModels()).toMatchObject([
      { name: 'Gemini 4 Hydrogen · x5.5', accountRestrictions: [{ accountId: 'a', reason: 'quota', resetAt }] },
      { id: 'gpt-6-luna' },
    ])
    const stream = adapter.stream({ provider: product.id, model: 'gemini-4-hydrogen',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] } as never)
    await expect(stream.next()).rejects.toThrow('可用目录')
    vi.advanceTimersByTime(60_001)
    expect(await adapter.listModels(product.id)).toHaveLength(2)
    expect(adapter.listAllModels()[0]).not.toHaveProperty('accountRestrictions')
    expect(paths).toEqual([catalog, '/v1/pricing/status', catalog])
  })

  it.each(['用量额度已耗尽，当前模型无法选择', 'Usage limit reached'])('额度接口异常时仍保留官方限制 %s', async (message) => {
    const rows = await fetchTodayModels(makeCred('quota.sig', 'global'), TODAY_INTL, {
      fetcher: async (input) => {
        if (String(input).endsWith('/api/token')) return okJson({ token: 'jwt' })
        if (String(input).endsWith(catalog)) return okJson({ data: { official: { items: [
          { ...pro, disabled: true, action: { toast: { message } } },
        ] } } })
        return new Response(null, { status: 503 })
      },
    })
    expect(rows[0]?.restriction).toBe('quota')
    expect(rows[0]).not.toHaveProperty('resetAt')
  })

  it('合并目录后跳过对所选模型无权限的账号，切换失败不发送消息', async () => {
    const requests: string[] = []
    const adapter = new TodayAdapter({
      product: TODAY_INTL,
      slots: async () => ['free', 'pro'].map((id) => ({ accountId: id, credential: makeCred(id + '.sig', 'global') })),
      fetchImpl: async (input, init) => {
        const url = String(input)
        const headers = new Headers(init?.headers)
        if (url.endsWith('/api/token')) return okJson({ token: headers.get('cookie')?.includes('free') ? 'free' : 'pro' })
        const token = headers.get('authorization')
        if (url.endsWith(catalog)) return okJson({ data: { official: { items: [{ ...pro, disabled: token === 'Bearer free' }] } } })
        if (url.endsWith('/v1/pricing/status')) return okJson({ data: { status: { plan: 'free' } } })
        requests.push(token + ' ' + init?.method + ' ' + new URL(url).pathname)
        if (init?.method === 'GET') return okJson({ data: { selection: { type: 'official', optionId: luna.optionId } } })
        return new Response(null, { status: 404 })
      },
    })
    expect(await adapter.listModels('todayintl')).toMatchObject([{ id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen · x5.5' }])
    expect(adapter.listAllModels()[0]?.accountRestrictions).toEqual([{ accountId: 'free', reason: 'membership' }])
    const stream = adapter.stream({
      provider: 'todayintl', model: 'gemini-4-hydrogen',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    } as never)
    await expect(stream[Symbol.asyncIterator]().next()).rejects.toThrow()
    expect(requests).toEqual(['Bearer pro GET ' + selection, 'Bearer pro PUT ' + selection])
  })
})

// ── 双审补齐：M2 告警 / S1 badge / S2 PUT 204 / S3 报错文案 / S4 用例 ──

describe('Today 双审补齐（目录告警、badge、204、目录规模与真实发送）', () => {
  const catalog = '/v1/model-services/catalog'
  const selection = '/v1/model-services/selection'
  const luna = { optionId: 'model.gpt-6-luna', name: 'GPT-6 Luna', description: '消耗 1 倍 | 对话、任务执行免费' }
  const pro = { optionId: 'model.gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', description: '消耗 5.5 倍', tags: [{ text: 'Pro' }] }

  it('M2：目录读取失败按账号打一条 warn（含 HTTP 状态），国际版不回填静态目录', async () => {
    const warns: string[] = []
    const adapter = new TodayAdapter({
      product: TODAY_INTL,
      slots: async () => [{ accountId: 'acc1', credential: makeCred('catalog-500.sig', 'global') }],
      warn: (message) => warns.push(message),
      fetchImpl: async (input) => {
        if (String(input).endsWith('/api/token')) return okJson({ token: 'jwt' })
        return new Response(null, { status: 500 })
      },
    })
    expect(await adapter.listModels('todayintl')).toEqual([])
    expect(warns).toEqual(['todayintl: 账号 acc1 模型目录读取失败（HTTP 500），本轮跳过'])
  })

  it('M2：形状不符的条目被丢弃时按账号聚合一条 warn，合法项仍保留', async () => {
    const warns: string[] = []
    const adapter = new TodayAdapter({
      product: TODAY_INTL,
      slots: async () => [{ accountId: 'acc1', credential: makeCred('shape.sig', 'global') }],
      warn: (message) => warns.push(message),
      fetchImpl: async (input) => {
        if (String(input).endsWith('/api/token')) return okJson({ token: 'jwt' })
        return okJson({
          data: {
            official: {
              items: [
                { optionId: 'model.gpt-6-luna', name: 'GPT-6 Luna' },
                { optionId: 'Model.Upper', name: 'Upper' },
                { optionId: 'gpt-no-prefix', name: 'No Prefix' },
                { optionId: 'mode.fast', name: 'Mode Fast' },
              ],
            },
          },
        })
      },
    })
    expect(await adapter.listModels('todayintl')).toMatchObject([{ id: 'gpt-6-luna', name: 'GPT-6 Luna' }])
    // **一条**（不是逐条刷屏），且示例取第一个被丢弃的 id。
    expect(warns).toEqual(['todayintl: 账号 acc1 有 3 个条目因 ID 形状不符被忽略（示例：Model.Upper）'])
  })

  it('S1：目录标签走 badge（DSH composer 会渲染），不进 name 也不重复进 description', async () => {
    const adapter = new TodayAdapter({
      product: TODAY_INTL,
      slots: async () => [{ accountId: 'a', credential: makeCred('badge.sig', 'global') }],
      fetchImpl: async (input) => {
        if (String(input).endsWith('/api/token')) return okJson({ token: 'jwt' })
        return okJson({ data: { official: { items: [pro] } } })
      },
    })
    const [listed] = await adapter.listModels('todayintl')
    expect(listed).toMatchObject({
      id: 'gemini-4-hydrogen',
      name: 'Gemini 4 Hydrogen · x5.5',
      badge: { text: 'Pro', tone: 'info' },
    })
    expect(listed?.name).not.toContain('Pro')
    expect(listed?.description).toBeUndefined()
  })

  it.each([TODAY, TODAY_INTL])('S2：$id PUT 返回 204 时紧接 GET selection 确认，未确认仍 502', async (product) => {
    const paths: string[] = []
    let honored = false
    let upstream = ''
    const fetcher: typeof fetch = async (input, init) => {
      if (String(input).endsWith('/api/token')) return okJson({ token: 'jwt' })
      const path = new URL(String(input)).pathname
      paths.push(init?.method + ' ' + path)
      if (init?.method === 'GET') {
        return okJson({ data: { selection: upstream ? { type: 'official', optionId: upstream } : null } })
      }
      if (honored) upstream = String((JSON.parse(String(init?.body)) as { optionId: string }).optionId)
      return new Response(null, { status: 204 })
    }
    // ① 204 但上游**没真的**切过去 ⇒ 不能把「没确认」当成已切换
    const never = makeCred('put204-never.sig', product.realm)
    await expect(ensureTodayModelOption(never, product, luna.optionId, { fetcher }))
      .rejects.toMatchObject({ status: 502 })
    expect(paths).toEqual(['GET ' + selection, 'PUT ' + selection, 'GET ' + selection])
    // ② 204 且确认切过去 ⇒ 成功，并写入选择缓存（第二次不再发请求）
    honored = true
    const ok = makeCred('put204-ok.sig', product.realm)
    await ensureTodayModelOption(ok, product, luna.optionId, { fetcher })
    expect(paths.slice(3)).toEqual(['GET ' + selection, 'PUT ' + selection, 'GET ' + selection])
    await ensureTodayModelOption(ok, product, luna.optionId, { fetcher })
    expect(paths).toHaveLength(6)
  })

  it('S3：目录里没有该模型时报错带上目录规模（冷热进程不对称的已知行为）', async () => {
    const adapter = new TodayAdapter({
      product: TODAY_INTL,
      slots: async () => [{ accountId: 'a', credential: makeCred('size.sig', 'global') }],
      fetchImpl: async (input) => {
        if (String(input).endsWith('/api/token')) return okJson({ token: 'jwt' })
        return okJson({ data: { official: { items: [luna, pro] } } })
      },
    })
    // 先预热目录（热进程路径）：目录里 2 项、都不含目标 id
    expect(await adapter.listModels('todayintl')).toHaveLength(2)
    const stream = adapter.stream({
      provider: 'todayintl',
      model: 'gpt-6-luna-typo',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    } as never)
    await expect(stream[Symbol.asyncIterator]().next())
      .rejects.toThrow('当前账号的可用目录中没有该模型「gpt-6-luna-typo」（本账号目录 2 项 / 其中可选 2 项）')
  })

  it('S4：官方目录缺 official.items ⇒ 502（不静默当成空目录）', async () => {
    const fetcher: typeof fetch = async (input) => {
      if (String(input).endsWith('/api/token')) return okJson({ token: 'jwt' })
      return okJson({ data: { official: {} } })
    }
    await expect(fetchTodayModels(makeCred('missing.sig', 'global'), TODAY_INTL, { fetcher }))
      .rejects.toMatchObject({ status: 502 })
  })

  it('S4：大写 optionId 必须丢弃，并触发 M2 的 warn', async () => {
    const warns: string[] = []
    const adapter = new TodayAdapter({
      product: TODAY_INTL,
      slots: async () => [{ accountId: 'a', credential: makeCred('upper.sig', 'global') }],
      warn: (message) => warns.push(message),
      fetchImpl: async (input) => {
        if (String(input).endsWith('/api/token')) return okJson({ token: 'jwt' })
        return okJson({
          data: {
            official: {
              items: [
                { optionId: 'model.gpt-6-luna', name: 'GPT-6 Luna' },
                { optionId: 'model.GPT-UPPER', name: 'Upper' },
              ],
            },
          },
        })
      },
    })
    expect(await adapter.listModels('todayintl')).toMatchObject([{ id: 'gpt-6-luna' }])
    expect(warns).toHaveLength(1)
    expect(warns[0]).toContain('有 1 个条目因 ID 形状不符被忽略')
  })

  it('S4：切换成功后真正发送消息（PUT 分支不再被跳过）', async () => {
    clearTodayThreadCache()
    const events: string[] = []
    const adapter = new TodayAdapter({
      product: { ...TODAY_INTL, initialPollIntervalMs: 1, maxPollIntervalMs: 1 },
      slots: async () => [{ accountId: 'acc1', credential: makeCred('put-send.sig', 'global') }],
      fetchImpl: async (input, init) => {
        const url = String(input)
        if (url.endsWith('/api/token')) return okJson({ token: 'jwt' })
        const path = new URL(url).pathname
        if (path === catalog) return okJson({ data: { official: { items: [luna] } } })
        if (path === selection && init?.method === 'GET') {
          return okJson({ data: { selection: { type: 'official', optionId: pro.optionId } } })
        }
        if (path === selection && init?.method === 'PUT') {
          events.push('PUT ' + String((JSON.parse(String(init.body)) as { optionId: string }).optionId))
          return okJson({ data: { selection: { type: 'official', optionId: luna.optionId } } })
        }
        if (path === '/v1/messages') {
          events.push('POST messages')
          return okJson({ threadId: 'th-put', messageId: 'u-put' }, 202)
        }
        if (url.includes('/v1/conversations/messages')) {
          return okJson({
            data: {
              items: [{
                id: 'a-put',
                threadId: 'th-put',
                role: 'assistant',
                state: 'completed',
                isFinal: true,
                body: { parts: [{ messageType: 'text', content: { text: 'PUT 之后真的发出去了' } }] },
              }],
            },
          })
        }
        throw new Error('unexpected request: ' + url)
      },
    })
    const text: string[] = []
    for await (const chunk of adapter.stream({
      provider: 'todayintl',
      model: 'gpt-6-luna',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    } as never)) {
      if (chunk.type === 'text-delta') text.push(chunk.text)
    }
    expect(events).toEqual(['PUT ' + luna.optionId, 'POST messages'])
    expect(text.join('')).toContain('PUT 之后真的发出去了')
  })

  it('S4：同一账号并发要两个模型时，切换是账号级的 —— A 的消息可能跑在 B 的模型上（已知行为）', async () => {
    clearTodayThreadCache()
    let upstream = ''
    const posted: Array<{ marker: string; upstream: string }> = []
    let releaseB: () => void = () => undefined
    const bSwitched = new Promise<void>((resolve) => { releaseB = resolve })
    const adapter = new TodayAdapter({
      product: { ...TODAY_INTL, initialPollIntervalMs: 1, maxPollIntervalMs: 1 },
      slots: async () => [{ accountId: 'acc1', credential: makeCred('race.sig', 'global') }],
      fetchImpl: async (input, init) => {
        const url = String(input)
        if (url.endsWith('/api/token')) return okJson({ token: 'jwt' })
        const path = new URL(url).pathname
        if (path === catalog) return okJson({ data: { official: { items: [luna, pro] } } })
        if (path === selection && init?.method === 'GET') {
          return okJson({ data: { selection: upstream ? { type: 'official', optionId: upstream } : null } })
        }
        if (path === selection && init?.method === 'PUT') {
          upstream = String((JSON.parse(String(init.body)) as { optionId: string }).optionId)
          // B 的切换完成 → 放行 A 的发送（A 因此发在 B 的模型上）
          if (upstream === pro.optionId) releaseB()
          return okJson({ data: { selection: { type: 'official', optionId: upstream } } })
        }
        if (path === '/v1/messages') {
          const body = JSON.parse(String(init?.body)) as { content: string }
          const marker = body.content.includes('B') ? 'B' : 'A'
          if (marker === 'A') await bSwitched
          posted.push({ marker, upstream })
          return okJson({ threadId: 'th-' + marker, messageId: 'u-' + marker }, 202)
        }
        if (url.includes('/v1/conversations/messages')) {
          return okJson({
            data: {
              items: ['A', 'B'].map((marker) => ({
                id: 'a-' + marker,
                threadId: 'th-' + marker,
                role: 'assistant',
                state: 'completed',
                isFinal: true,
                body: { parts: [{ messageType: 'text', content: { text: 'reply-' + marker } }] },
              })),
            },
          })
        }
        throw new Error('unexpected request: ' + url)
      },
    })
    const run = async (model: string, text: string) => {
      const deltas: string[] = []
      for await (const chunk of adapter.stream({
        provider: 'todayintl',
        model,
        messages: [{ role: 'user', content: [{ type: 'text', text }] }],
      } as never)) {
        if (chunk.type === 'text-delta') deltas.push(chunk.text)
      }
      return deltas.join('')
    }
    const [aText, bText] = await Promise.all([run('gpt-6-luna', 'hi-A'), run('gemini-4-hydrogen', 'hi-B')])
    expect(aText).toContain('reply-A')
    expect(bText).toContain('reply-B')
    // ⚠️ 这条断言**钉的是现状**，不是「正确」：选择是**账号级**的上游状态，
    //    两个并发请求要不同模型时，A 的消息可以跑在 B 的模型上（残余风险 L4）。
    //    真修它需要串行化或按请求隔离，属另一个改动，本 PR 只登记。
    expect(posted).toHaveLength(2)
    expect(posted.find((item) => item.marker === 'A')).toEqual({ marker: 'A', upstream: pro.optionId })
    expect(posted.find((item) => item.marker === 'B')).toEqual({ marker: 'B', upstream: pro.optionId })
  })
})

describe('Today 模型目录解析与有池过滤', () => {
  it.each([
    { product: TODAY, description: '消耗 0.5 倍 | 对话、任务执行免费', rate: 0.5, note: '对话、任务执行免费' },
    { product: TODAY_INTL, description: '2× usage | Free for chat', rate: 2, note: 'Free for chat' },
  ])('$product.id 使用本站倍率展示和聚合，调用仍用原名', async ({ product, description, rate, note }) => {
    const adapter = new TodayAdapter({
      product,
      slots: async () => [{ accountId: 'a', credential: makeCred('rates.sig', product.realm) }],
      fetchImpl: async (input) => {
        if (String(input) === `${product.appBase}/api/token`) return okJson({ token: 'jwt-rates', expiresIn: 3600 })
        if (String(input) !== `${product.apiBase}/v1/model-services/catalog`) throw new Error('请求了错误的模型接口')
        const items = [
          { optionId: 'model.glm-5.3', name: 'GLM 5.3', description },
          { optionId: 'model.custom-beta', name: 'Custom Beta', description: '速度提升 4 倍' },
        ]
        return okJson({ data: { official: { items } } })
      },
    })
    const listed = await adapter.listModels(product.id)
    const name = `GLM 5.3 · x${rate}`
    expect(listed).toMatchObject([
      { id: 'glm-5.3', name, description: note },
      { id: 'custom-beta', name: 'Custom Beta' },
    ])
    const all = adapter.listAllModels()
    expect(all[0]).toEqual({ id: 'glm-5.3', name, description: note })
    const models = buildVirtualModels({ [product.id]: listed })
    const glm = models.find((model) => model.key === 'glm-5-3')
    expect(glm?.candidates).toMatchObject([{ provider: product.id, realId: 'glm-5.3', price: rate }])
    expect(await adapter.resolveModel(product.id, 'glm-5.3')).toMatchObject({ id: 'glm-5.3', name: 'GLM 5.3' })
  })

  it.each([
    [{ description: '消耗 16 倍', tags: [{ text: 'Pro' }] }, 16],
    [{ description: '消耗 1 倍｜对话、任务执行免费' }, 1],
    [{ description: 'Consumes 0.5x', tags: [{ text: '0.50×' }] }, 0.5],
    [{ description: '消耗 0 倍' }, 0],
    [{ description: '对话、任务执行免费' }, undefined],
    [{ description: '4x faster' }, undefined],
    [{ description: '消耗 -1 倍', tags: [{ text: 2 }] }, undefined],
    [{ description: '消耗 2 倍', tags: [{ text: '3x' }] }, undefined],
  ] as const)('只接受明确且一致的倍率 %j', (fields, expected) => {
    const [model] = parseTodayModelItems([{ optionId: 'model.hy4-flash', ...fields }])
    expect(model?.id).toBe('hy4-flash')
    expect(model?.creditsRate).toBe(expected)
  })

  it('标记 disabled 模型、去重重复项，且未知模型不虚构 contextWindow / maxTokens', () => {
    const parsed = parseTodayModelItems([
      { optionId: 'model.disabled-one', disabled: true, name: 'Disabled' },
      { optionId: 'model.glm-5.3', name: 'GLM 5.3 官方标题' },
      { optionId: 'model.glm-5.3', name: 'GLM 5.3 重复项' },
      { optionId: 'model.custom-beta', name: 'Custom Beta' },
    ])
    expect(parsed).toEqual([
      { optionId: 'model.disabled-one', id: 'disabled-one', name: 'Disabled', restriction: 'unavailable' },
      {
        optionId: 'model.glm-5.3',
        id: 'glm-5.3',
        name: 'GLM 5.3 官方标题',
        contextWindow: 131_072,
        maxTokens: 8_192,
      },
      {
        optionId: 'model.custom-beta',
        id: 'custom-beta',
        name: 'Custom Beta',
        contextWindow: undefined,
        maxTokens: undefined,
      },
    ])
  })

  it('带 accountPool 时 listModels 隐藏禁用模型，listAllModels 保留并可用于重新打开', async () => {
    const adapter = new TodayAdapter({
      product: TODAY,
      slots: async () => [{ accountId: 'acc1', credential: makeCred('cat.sig', 'cn') }],
      accountPool: {
        disabledModelsFor: () => new Set(['glm-5.3']),
        providerClosedFor: () => false,
      } as never,
      fetchImpl: async (input) => {
        if (String(input).endsWith('/api/token')) return okJson({ token: 'jwt-cat', expiresIn: 3600 })
        expect(String(input)).toBe(TODAY.apiBase + '/v1/model-services/catalog')
        const items = [
          { optionId: 'model.deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' },
          { optionId: 'model.glm-5.3', name: 'GLM 5.3' },
          { optionId: 'model.disabled-m', disabled: true, name: '已下线' },
        ]
        return okJson({ data: { official: { items } } })
      },
    })

    const listed = await adapter.listModels('today')
    expect(listed.map((m) => m.id)).toEqual(['deepseek-v4.1-flash'])
    expect(adapter.listAllModels().map((m) => m.id)).toEqual(['deepseek-v4.1-flash', 'glm-5.3', 'disabled-m'])

    const unknownResolved = await adapter.resolveModel('today', 'unknown-custom-2026')
    expect(unknownResolved.context).toBeUndefined()
    expect(unknownResolved.defaultMaxTokens).toBeUndefined()
  })
})

// ── 组 D：轮询游标、消息 ID 锁定、非前缀改写防护、空完成与超时不烧池 ──

describe('Today 轮询游标状态机、改写防护、空完成与超时不烧池', () => {
  it('按排除集与 messageId 锁定本轮回复，忽略同 thread 旧消息、混入的无关消息及乱序短快照', async () => {
    let pollStep = 0
    const deltas: string[] = []
    const fetcher: typeof fetch = vi.fn(async (input) => {
      if (String(input).endsWith('/api/token')) return okJson({ token: 'jwt-p', expiresIn: 3600 })
      pollStep++
      const itemsByStep: Record<number, unknown[]> = {
        1: [
          // 第 1 轮旧已完成消息，必须在 excludeAssistantIds 里被跳过
          { id: 'm-old', threadId: 'th-1', role: 'assistant', state: 'completed', isFinal: true, body: { parts: [{ messageType: 'text', content: { text: '旧回复' } }] } },
          // 本轮消息开始输出
          { id: 'm-new', threadId: 'th-1', role: 'assistant', state: 'pending', isFinal: false, body: { parts: [{ messageType: 'text', content: { text: 'Hello ' } }] } },
        ],
        2: [
          // 即使中途突然插进来一条其它未排除 messageId 的消息，lockedMessageId=m-new 也不会跳读
          { id: 'm-intruder', threadId: 'th-1', role: 'assistant', state: 'completed', isFinal: true, body: { parts: [{ messageType: 'text', content: { text: '无关消息' } }] } },
          // 乱序到达的旧短快照，不得重复推送
          { id: 'm-new', threadId: 'th-1', role: 'assistant', state: 'pending', isFinal: false, body: { parts: [{ messageType: 'text', content: { text: 'Hel' } }] } },
        ],
        3: [
          { id: 'm-new', threadId: 'th-1', role: 'assistant', state: 'completed', isFinal: true, body: { parts: [{ messageType: 'text', content: { text: 'Hello World' } }] } },
        ],
      }
      return okJson({ data: { items: itemsByStep[pollStep] ?? [] } })
    })

    const res = await pollTodayReply(makeCred('p1.sig', 'cn'), TODAY, 'th-1', {
      fetcher,
      initialIntervalMs: 1,
      maxIntervalMs: 1,
      excludeAssistantIds: new Set(['m-old']),
      onDelta: (d) => deltas.push(d),
    })

    expect(deltas).toEqual(['Hello ', 'World'])
    expect(res).toEqual({ text: 'Hello World', messageId: 'm-new', rewritten: false })
  })

  it('非前缀改写（abcde -> 12345z）停止切片拼尾（不产出 abcdez），block-end 给出权威全文 12345z', async () => {
    let pollStep = 0
    const adapter = new TodayAdapter({
      product: TODAY,
      slots: async () => [{ accountId: 'acc1', credential: makeCred('rw.sig', 'cn') }],
      fetchImpl: async (input) => {
        const u = String(input)
        if (u.endsWith('/api/token')) return okJson({ token: 'jwt-rw', expiresIn: 3600 })
        if (u.endsWith('/v1/model-services/selection')) {
          return okJson({ data: { selection: { type: 'official', optionId: 'model.deepseek-v4.1-flash' } } })
        }
        if (u.endsWith('/v1/messages')) return okJson({ threadId: 'th-rw', messageId: 'u-1' }, 202)
        if (u.includes('/v1/conversations/messages')) {
          pollStep++
          const items = pollStep === 1
            ? [{ id: 'a-rw', threadId: 'th-rw', role: 'assistant', state: 'pending', isFinal: false, body: { parts: [{ messageType: 'text', content: { text: 'abcde' } }] } }]
            : [{ id: 'a-rw', threadId: 'th-rw', role: 'assistant', state: 'completed', isFinal: true, body: { parts: [{ messageType: 'text', content: { text: '12345z' } }] } }]
          return okJson({ data: { items } })
        }
        return new Response('not found', { status: 404 })
      },
    })

    const deltas: string[] = []
    let endText = ''
    for await (const chunk of adapter.stream({
      provider: 'today',
      model: 'deepseek-v4.1-flash',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })) {
      if (chunk.type === 'text-delta') deltas.push(chunk.text)
      if (chunk.type === 'block-end' && chunk.block.type === 'text') endText = chunk.block.text
    }

    expect(deltas.join('')).toBe('abcde')
    expect(deltas.join('')).not.toContain('z')
    expect(endText).toBe('12345z')
  })

  it('空完成（completed + text=""）立刻结束且绝不回退 504、绝不烧第二个账号', async () => {
    const sentTokens: string[] = []
    const adapter = new TodayAdapter({
      product: TODAY,
      slots: async () => [
        { accountId: 'acc1', credential: makeCred('empty1.sig', 'cn') },
        { accountId: 'acc2', credential: makeCred('empty2.sig', 'cn') },
      ],
      fetchImpl: async (input, init) => {
        const u = String(input)
        const headers = (init?.headers ?? {}) as Record<string, string>
        if (u.endsWith('/api/token')) {
          const ck = headers.Cookie ?? ''
          return okJson({ token: ck.includes('empty1') ? 'jwt-e1' : 'jwt-e2', expiresIn: 3600 })
        }
        if (u.endsWith('/v1/model-services/selection')) {
          return okJson({ data: { selection: { type: 'official', optionId: 'model.deepseek-v4.1-flash' } } })
        }
        if (u.endsWith('/v1/messages')) {
          sentTokens.push(headers.Authorization ?? '')
          return okJson({ threadId: 'th-empty', messageId: 'u-e' }, 202)
        }
        if (u.includes('/v1/conversations/messages')) {
          return okJson({
            data: {
              items: [{
                id: 'a-empty',
                threadId: 'th-empty',
                role: 'assistant',
                state: 'completed',
                isFinal: true,
                body: { parts: [] },
              }],
            },
          })
        }
        return new Response('not found', { status: 404 })
      },
    })

    const finishReasons: unknown[] = []
    for await (const chunk of adapter.stream({
      provider: 'today',
      model: 'deepseek-v4.1-flash',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })) {
      if (chunk.type === 'finish') finishReasons.push(chunk.reason)
    }

    expect(sentTokens).toEqual(['Bearer jwt-e1'])
    expect(finishReasons).toHaveLength(1)
  })

  it('失败态（state=failed）和轮询真超时（504）立即终止，绝不换下一个账号烧池', async () => {
    // 1. state=failed
    const failedTokens: string[] = []
    const failedAdapter = new TodayAdapter({
      product: TODAY,
      slots: async () => [
        { accountId: 'acc1', credential: makeCred('f1.sig', 'cn') },
        { accountId: 'acc2', credential: makeCred('f2.sig', 'cn') },
      ],
      fetchImpl: async (input, init) => {
        const u = String(input)
        const headers = (init?.headers ?? {}) as Record<string, string>
        if (u.endsWith('/api/token')) {
          return okJson({ token: (headers.Cookie ?? '').includes('f1') ? 'jwt-f1' : 'jwt-f2', expiresIn: 3600 })
        }
        if (u.endsWith('/v1/model-services/selection')) {
          return okJson({ data: { selection: { type: 'official', optionId: 'model.deepseek-v4.1-flash' } } })
        }
        if (u.endsWith('/v1/messages')) {
          failedTokens.push(headers.Authorization ?? '')
          return okJson({ threadId: 'th-fail', messageId: 'u-f' }, 202)
        }
        if (u.includes('/v1/conversations/messages')) {
          return okJson({ data: { items: [{ id: 'a-f', threadId: 'th-fail', role: 'assistant', state: 'failed', isFinal: false, body: { parts: [] } }] } })
        }
        return new Response('not found', { status: 404 })
      },
    })
    await expect(async () => {
      for await (const _ of failedAdapter.stream({
        provider: 'today',
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      })) { /* consume */ }
    }).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(failedTokens).toEqual(['Bearer jwt-f1'])

    // 2. 504 轮询超时不换号
    clearTodayRuntimeCaches()
    const fastTimeoutProduct: TodayProduct = {
      ...TODAY,
      fetchTimeoutMs: 5,
      initialPollIntervalMs: 2,
      maxPollIntervalMs: 2,
    }
    const timeoutTokens: string[] = []
    const timeoutAdapter = new TodayAdapter({
      product: fastTimeoutProduct,
      slots: async () => [
        { accountId: 'acc1', credential: makeCred('t1.sig', 'cn') },
        { accountId: 'acc2', credential: makeCred('t2.sig', 'cn') },
      ],
      fetchImpl: async (input, init) => {
        const u = String(input)
        const headers = (init?.headers ?? {}) as Record<string, string>
        if (u.endsWith('/api/token')) {
          return okJson({ token: (headers.Cookie ?? '').includes('t1') ? 'jwt-t1' : 'jwt-t2', expiresIn: 3600 })
        }
        if (u.endsWith('/v1/model-services/selection')) {
          return okJson({ data: { selection: { type: 'official', optionId: 'model.deepseek-v4.1-flash' } } })
        }
        if (u.endsWith('/v1/messages')) {
          timeoutTokens.push(headers.Authorization ?? '')
          return okJson({ threadId: 'th-to', messageId: 'u-t' }, 202)
        }
        if (u.includes('/v1/conversations/messages')) {
          return okJson({ data: { items: [] } })
        }
        return new Response('not found', { status: 404 })
      },
    })
    await expect(async () => {
      for await (const _ of timeoutAdapter.stream({
        provider: 'today',
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      })) { /* consume */ }
    }).rejects.toMatchObject({ code: 'TIMEOUT' })
    expect(timeoutTokens).toEqual(['Bearer jwt-t1'])
  })
})

// ── 组 E：同账号多轮 threadId 连续性与 404 回退 ──

describe('Today 多轮 threadId 会话连续性', () => {
  it('同账号多轮续聊复用上一轮 threadId；切换账号不串线；遇 404 自动回退新建会话', async () => {
    const sentBodies: Array<Record<string, unknown>> = []
    let turn = 0
    let return404OnceForTh = false
    let currentAccount = 'acc1'

    const adapter = new TodayAdapter({
      product: { ...TODAY, initialPollIntervalMs: 1, maxPollIntervalMs: 1 },
      slots: async () => [{
        accountId: currentAccount,
        credential: makeCred(`${currentAccount}.sig`, 'cn'),
      }],
      fetchImpl: async (input, init) => {
        const u = String(input)
        if (u.endsWith('/api/token')) return okJson({ token: `jwt-${currentAccount}`, expiresIn: 3600 })
        if (u.endsWith('/v1/model-services/selection')) {
          return okJson({ data: { selection: { type: 'official', optionId: 'model.deepseek-v4.1-flash' } } })
        }
        if (u.endsWith('/v1/messages')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
          sentBodies.push(body)
          if (return404OnceForTh && typeof body.threadId === 'string') {
            return404OnceForTh = false
            return new Response('thread expired', { status: 404 })
          }
          turn++
          const th = typeof body.threadId === 'string' ? body.threadId : `th-${turn}`
          return okJson({ threadId: th, messageId: `u-${turn}` }, 202)
        }
        if (u.includes('/v1/conversations/messages')) {
          if (turn === 1) {
            return okJson({
              data: { items: [{ id: 'a-1', threadId: 'th-1', role: 'assistant', state: 'completed', isFinal: true, body: { parts: [{ messageType: 'text', content: { text: '第一答' } }] } }] },
            })
          }
          if (turn === 2) {
            return okJson({
              data: {
                items: [
                  { id: 'a-1', threadId: 'th-1', role: 'assistant', state: 'completed', isFinal: true, body: { parts: [{ messageType: 'text', content: { text: '第一答' } }] } },
                  { id: 'a-2', threadId: 'th-1', role: 'assistant', state: 'completed', isFinal: true, body: { parts: [{ messageType: 'text', content: { text: '第二答' } }] } },
                ],
              },
            })
          }
          return okJson({
            data: { items: [{ id: `a-${turn}`, threadId: `th-${turn}`, role: 'assistant', state: 'completed', isFinal: true, body: { parts: [{ messageType: 'text', content: { text: '兜底新答' } }] } }] },
          })
        }
        return new Response('not found', { status: 404 })
      },
    })

    const consume = async (messages: Array<{ role: string; content: Array<{ type: string; text: string }> }>) => {
      let text = ''
      for await (const c of adapter.stream({
        provider: 'today',
        model: 'deepseek-v4.1-flash',
        system: '系统指令',
        messages: messages as never,
      })) {
        if (c.type === 'text-delta') text += c.text
      }
      return text
    }

    // 第 1 轮：无 threadId，发送完整 prompt
    const r1 = await consume([{ role: 'user', content: [{ type: 'text', text: '第一问' }] }])
    expect(r1).toBe('第一答')
    expect(sentBodies[0]!.threadId).toBeUndefined()

    // 第 2 轮：同账号续聊，带入 threadId='th-1' 且只传增量内容；并跳过旧的 a-1 只读 a-2
    const r2 = await consume([
      { role: 'user', content: [{ type: 'text', text: '第一问' }] },
      { role: 'assistant', content: [{ type: 'text', text: '第一答' }] },
      { role: 'user', content: [{ type: 'text', text: '第二问' }] },
    ])
    expect(r2).toBe('第二答')
    expect(sentBodies[1]!.threadId).toBe('th-1')
    expect(sentBodies[1]!.content).toBe('第二问')

    // 若账号中途切换为 acc2 -> 绝不发送 acc1 的 threadId
    currentAccount = 'acc2'
    await consume([
      { role: 'user', content: [{ type: 'text', text: '第一问' }] },
      { role: 'assistant', content: [{ type: 'text', text: '第一答' }] },
      { role: 'user', content: [{ type: 'text', text: '第二问' }] },
      { role: 'assistant', content: [{ type: 'text', text: '第二答' }] },
      { role: 'user', content: [{ type: 'text', text: '第三问' }] },
    ])
    expect(sentBodies[2]!.threadId).toBeUndefined()

    // 切回 acc1 且上游返回 404 时，先带 threadId 试探失败后自动回退无 threadId 全量重发
    currentAccount = 'acc1'
    return404OnceForTh = true
    const r3 = await consume([
      { role: 'user', content: [{ type: 'text', text: '第一问' }] },
      { role: 'assistant', content: [{ type: 'text', text: '第一答' }] },
      { role: 'user', content: [{ type: 'text', text: '第二问' }] },
      { role: 'assistant', content: [{ type: 'text', text: '第二答' }] },
      { role: 'user', content: [{ type: 'text', text: '第三问' }] },
    ])
    expect(r3).toBe('兜底新答')
    expect(sentBodies[3]!.threadId).toBe('th-1')
    expect(sentBodies[4]!.threadId).toBeUndefined()
    expect(String(sentBodies[4]!.content)).toContain('[历史对话]')
  })

  it('带 tools 的多轮续接：续接轮仍把 DSML 工具提示词随增量一起发给模型', async () => {
    const sentContents: string[] = []
    let turn = 0
    const adapter = new TodayAdapter({
      product: { ...TODAY, initialPollIntervalMs: 1, maxPollIntervalMs: 1 },
      slots: async () => [{ accountId: 'acc1', credential: makeCred('tools.sig', 'cn') }],
      fetchImpl: async (input, init) => {
        const u = String(input)
        if (u.endsWith('/api/token')) return okJson({ token: 'jwt-t', expiresIn: 3600 })
        if (u.endsWith('/v1/model-services/selection')) {
          return okJson({ data: { selection: { type: 'official', optionId: 'model.deepseek-v4.1-flash' } } })
        }
        if (u.endsWith('/v1/messages')) {
          sentContents.push(String(JSON.parse(String(init?.body ?? '{}')).content ?? ''))
          turn++
          const th = typeof JSON.parse(String(init?.body ?? '{}')).threadId === 'string'
            ? JSON.parse(String(init?.body ?? '{}')).threadId
            : `th-${turn}`
          return okJson({ threadId: th, messageId: `u-${turn}` }, 202)
        }
        if (u.includes('/v1/conversations/messages')) {
          return okJson({
            data: { items: [{ id: `a-${turn}`, threadId: 'th-1', role: 'assistant', state: 'completed', isFinal: true, body: { parts: [{ messageType: 'text', content: { text: `答${turn}` } }] } }] },
          })
        }
        return new Response('not found', { status: 404 })
      },
    })

    const tools = [{ name: 'pdsh_run', description: '跑命令', parameters: { type: 'object', properties: {} } }] as never
    const consume = async (messages: unknown) => {
      for await (const _ of adapter.stream({
        provider: 'today', model: 'deepseek-v4.1-flash', tools, messages: messages as never,
      })) { /* drain */ }
    }

    // 第 1 轮：全量 prompt，必带 DSML 工具提示
    await consume([
      { role: 'user', content: [{ type: 'text', text: '第一问' }] },
    ])
    expect(sentContents[0]).toContain(DSML_TOOL_CALLS_OPEN)

    // 第 2 轮：续接（有 assistant 历史 + 新 user），走增量分支。
    // 模型必须仍拿到 DSML 工具提示，否则它会以为自己没有工具。
    await consume([
      { role: 'user', content: [{ type: 'text', text: '第一问' }] },
      { role: 'assistant', content: [{ type: 'text', text: '答1' }] },
      { role: 'user', content: [{ type: 'text', text: '继续' }] },
    ])
    expect(sentContents[1]).toContain(DSML_TOOL_CALLS_OPEN)
  })
})

// ── 组 F：DSML 流内归一化、图片拒绝、400 不换号、冷却时长边界与选号器 ──

describe('Today DSML 流内归一化、错误处理与选号器边界', () => {
  it('stream() 把模型输出的 DSML 工具调用解析成 tool-call 块，正文不泄漏标签', async () => {
    let pollStep = 0
    let postedContent = ''
    const adapter = new TodayAdapter({
      product: { ...TODAY, initialPollIntervalMs: 1, maxPollIntervalMs: 1 },
      slots: async () => [{ accountId: 'acc1', credential: makeCred('dsml.sig', 'cn') }],
      fetchImpl: async (input, init) => {
        const u = String(input)
        if (u.endsWith('/api/token')) return okJson({ token: 'jwt-d', expiresIn: 3600 })
        if (u.endsWith('/v1/model-services/selection')) {
          return okJson({ data: { selection: { type: 'official', optionId: 'model.deepseek-v4.1-flash' } } })
        }
        if (u.endsWith('/v1/messages')) {
          postedContent = String(JSON.parse(String(init?.body ?? '{}')).content ?? '')
          return okJson({ threadId: 'th-d', messageId: 'u-d' }, 202)
        }
        if (u.includes('/v1/conversations/messages')) {
          pollStep++
          const invoke = `${DSML_INVOKE_OPEN_PREFIX} name="bash">${DSML_PARAM_OPEN_PREFIX} name="command" string="true">ls -la${DSML_PARAM_CLOSE}${DSML_INVOKE_CLOSE}`
          const toolBlock = `${DSML_TOOL_CALLS_OPEN}${invoke}${DSML_TOOL_CALLS_CLOSE}`
          const isLast = pollStep >= 2
          return okJson({
            data: {
              items: [{
                id: 'a-d',
                threadId: 'th-d',
                role: 'assistant',
                state: isLast ? 'completed' : 'pending',
                isFinal: isLast,
                body: { parts: [{ messageType: 'text', content: { text: pollStep === 2 ? `我先看看。${toolBlock}` : '我先看看。' } }] },
              }],
            },
          })
        }
        return new Response('not found', { status: 404 })
      },
    })

    const textPieces: string[] = []
    const toolBlocks: Array<{ name?: string; arguments?: string }> = []
    let finishReason: unknown
    for await (const c of adapter.stream({
      provider: 'today',
      model: 'deepseek-v4.1-flash',
      tools: [{ name: 'bash', description: 'run shell', parameters: { type: 'object' } }],
      messages: [{ role: 'user', content: [{ type: 'text', text: 'check' }] }],
    })) {
      if (c.type === 'text-delta') textPieces.push(c.text)
      if (c.type === 'block-end' && c.block.type === 'tool-call') toolBlocks.push(c.block)
      if (c.type === 'finish') finishReason = c.reason
    }

    expect(postedContent).toContain('bash')
    expect(postedContent).toContain(DSML_TOOL_CALLS_OPEN)
    expect(toolBlocks).toHaveLength(1)
    expect(toolBlocks[0].name).toBe('bash')
    expect(JSON.parse(String(toolBlocks[0].arguments))).toEqual({ command: 'ls -la' })
    expect(textPieces.join('')).toBe('我先看看。')
    expect(finishReason).toEqual({ kind: 'tool-calls' })
  })

  it('拒绝图片输入（UNSUPPORTED_CONTENT）且零网络；400 不换号且不写冷却', async () => {
    const fetchMock = vi.fn()
    const adapterImg = new TodayAdapter({
      product: TODAY,
      slots: async () => [{ accountId: 'acc1', credential: makeCred('i.sig', 'cn') }],
      fetchImpl: fetchMock as unknown as typeof fetch,
    })
    await expect(async () => {
      for await (const _ of adapterImg.stream({
        provider: 'today',
        model: 'deepseek-v4.1-flash',
        messages: [{
          role: 'user',
          content: [{ type: 'image', attachment: { attachmentId: 'att-img-1', mimeType: 'image/png' } }],
        } as never],
      })) { /* consume */ }
    }).rejects.toMatchObject({ code: 'UNSUPPORTED_CONTENT' })
    expect(fetchMock).not.toHaveBeenCalled()

    const callOrder: string[] = []
    const limited: unknown[] = []
    const adapter400 = new TodayAdapter({
      product: TODAY,
      slots: async () => [
        { accountId: 'acc1', credential: makeCred('b1.sig', 'cn') },
        { accountId: 'acc2', credential: makeCred('b2.sig', 'cn') },
      ],
      markLimited: async (a, m, r) => { limited.push({ a, m, r }) },
      fetchImpl: async (input, init) => {
        const u = String(input)
        const headers = (init?.headers ?? {}) as Record<string, string>
        if (u.endsWith('/api/token')) return okJson({ token: (headers.Cookie ?? '').includes('b1') ? 'jwt-b1' : 'jwt-b2', expiresIn: 3600 })
        if (u.endsWith('/v1/model-services/selection')) {
          return okJson({ data: { selection: { type: 'official', optionId: 'model.deepseek-v4.1-flash' } } })
        }
        if (u.endsWith('/v1/messages')) {
          callOrder.push(headers.Authorization ?? '')
          return new Response('bad request', { status: 400 })
        }
        return new Response('not found', { status: 404 })
      },
    })
    await expect(async () => {
      for await (const _ of adapter400.stream({
        provider: 'today',
        model: 'deepseek-v4.1-flash',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      })) { /* consume */ }
    }).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(callOrder).toEqual(['Bearer jwt-b1'])
    expect(limited).toEqual([])
  })

  it('429/402 冷却时长精确（默认 60s / 300s，Retry-After 封顶 30m），且 selectUsableTodaySlots 尊重冷却状态', async () => {
    vi.useFakeTimers()
    const baseNow = 1_700_000_000_000
    vi.setSystemTime(baseNow)

    const recorded: Array<{ accountId: string; resetAtMs: number }> = []
    const runCooldownCase = async (status: number, retryAfter?: string) => {
      clearTodayRuntimeCaches()
      const adapter = new TodayAdapter({
        product: TODAY,
        slots: async () => [{ accountId: 'acc1', credential: makeCred(`c${status}${retryAfter ?? ''}.sig`, 'cn') }],
        markLimited: async (accountId, _m, resetAtMs) => { recorded.push({ accountId, resetAtMs }) },
        fetchImpl: async (input) => {
          const u = String(input)
          if (u.endsWith('/api/token')) return okJson({ token: 'jwt-cd', expiresIn: 3600 })
          if (u.endsWith('/v1/model-services/selection')) {
            return okJson({ data: { selection: { type: 'official', optionId: 'model.deepseek-v4.1-flash' } } })
          }
          if (u.endsWith('/v1/messages')) {
            return new Response('limited', {
              status,
              ...(retryAfter !== undefined ? { headers: { 'retry-after': retryAfter } } : {}),
            })
          }
          return new Response('not found', { status: 404 })
        },
      })
      await expect(async () => {
        for await (const _ of adapter.stream({
          provider: 'today',
          model: 'deepseek-v4.1-flash',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        })) { /* consume */ }
      }).rejects.toThrow()
    }

    await runCooldownCase(429)
    await runCooldownCase(402)
    await runCooldownCase(429, '120')
    await runCooldownCase(429, '99999')

    expect(recorded.map((r) => r.resetAtMs - baseNow)).toEqual([
      60_000,
      300_000,
      120_000,
      1_800_000,
    ])

    // 验证 selectUsableTodaySlots：按 modelId 过滤冷却账号，不传 modelId 时放行，跨站/停用跳过
    const entries = [
      { id: 'disabled', enabled: false, credentialRef: 'REF_DIS' },
      { id: 'cooling', enabled: true, credentialRef: 'REF_COOL', modelRateLimits: { 'glm-5.3': baseNow + 60_000 } },
      { id: 'expired-cool', enabled: true, credentialRef: 'REF_EXP', modelRateLimits: { 'glm-5.3': baseNow - 1 } },
      { id: 'wrong-realm', enabled: true, credentialRef: 'REF_WRONG' },
    ]
    const creds = new Map([
      ['REF_DIS', JSON.stringify(makeCred('1.sig', 'cn'))],
      ['REF_COOL', JSON.stringify(makeCred('2.sig', 'cn'))],
      ['REF_EXP', JSON.stringify(makeCred('3.sig', 'cn'))],
      ['REF_WRONG', JSON.stringify(makeCred('4.sig', 'global'))],
    ])
    const resolveRaw = async (ref: string) => creds.get(ref)

    const forInfer = await selectUsableTodaySlots(entries, resolveRaw, TODAY, 'glm-5.3', baseNow)
    expect(forInfer.map((s) => s.accountId)).toEqual(['expired-cool'])

    const forCatalog = await selectUsableTodaySlots(entries, resolveRaw, TODAY, undefined, baseNow)
    expect(forCatalog.map((s) => s.accountId)).toEqual(['cooling', 'expired-cool'])
  })
})

// ── 组 G：TodayAuth 服务全方法验证 ──

describe('TodayAuth 认证服务与元数据对账', () => {
  it('覆盖 status / checkExpired / refresh / refreshAccountCredential / refreshAll', async () => {
    const creds = new Map<string, string>()
    const updates: Array<{ id: string; patch: Record<string, unknown> }> = []
    const warns: string[] = []
    const ctx = new Context()
    Object.assign(ctx, {
      credentials: {
        resolve: async (ref: string) => {
          const val = creds.get(ref)
          return val === undefined ? undefined : { value: val }
        },
      },
      logger: { warn: (m: string) => { warns.push(m) } },
    })

    const auth = new TodayAuth(ctx, { product: TODAY })
    expect(auth.name).toBe('todayAuth')
    expect(auth.credentialRefName).toBe('TODAY_SESSION')

    // 无池、无凭据
    expect(await auth.status()).toEqual({ configured: false, refreshable: false })
    expect(await auth.checkExpired()).toBe(true)
    await expect(auth.refresh()).rejects.toThrow(/Today \(国内版\)/)

    // 放入合法单凭据后可通过
    creds.set('TODAY_SESSION', JSON.stringify(makeCred('single.sig', 'cn')))
    expect(await auth.status()).toEqual({ configured: true, source: 'cookie', refreshable: false })
    await expect(auth.refresh()).resolves.toBeUndefined()

    const poolEntries = [
      { id: 'bad-acc', provider: 'today', credentialRef: 'TODAY_ACCOUNT_BAD', enabled: true, refreshable: true },
      { id: 'ok-acc', provider: 'today', credentialRef: 'TODAY_ACCOUNT_OK', enabled: true, refreshable: true },
      { id: 'missing-acc', provider: 'today', credentialRef: 'TODAY_ACCOUNT_MISS', enabled: true, refreshable: false },
    ]
    creds.set('TODAY_ACCOUNT_BAD', JSON.stringify(makeCred('wrong.sig', 'global')))
    creds.set('TODAY_ACCOUNT_OK', JSON.stringify({ ...makeCred('ok.sig', 'cn'), user_id: 'uid-1', email: 'cn@example.com' }))

    const pool = {
      listAccountsByProvider: () => poolEntries,
      updateAccount: async (id: string, patch: Record<string, unknown>) => {
        updates.push({ id, patch })
      },
    } as never

    expect(await auth.status(pool)).toEqual({ configured: true, source: 'cookie', refreshable: false })
    await auth.refreshAccountCredential('TODAY_ACCOUNT_MISS', pool, 'missing-acc')
    expect(warns.some((w) => w.includes('missing-acc'))).toBe(true)

    await auth.refreshAll(undefined)
    warns.length = 0
    await auth.refreshAccountCredential('TODAY_ACCOUNT_OK', pool, 'ok-acc')
    expect(warns).toEqual([])
    await auth.refreshAll(pool)
    expect(warns.some((w) => w.includes('bad-acc'))).toBe(true)
    expect(warns.some((w) => w.includes('missing-acc'))).toBe(true)
    expect(warns.some((w) => w.includes('ok-acc'))).toBe(false)
    expect(updates).toEqual([])
    await auth.logout()
    auth.stop()
  })
})

// ── 组 H & I：双站隔离守卫、hosts 对拍、todayExpiry 三态（含 NEVER） ──

describe('Today 双站隔离、主机分离与 todayExpiry 三态（含 NEVER）', () => {
  it('双站 refPrefix / defaultCredentialRef / Host 严格隔离且不互吞前缀', async () => {
    expect(TODAY.id).not.toBe(TODAY_INTL.id)
    expect(TODAY.realm).not.toBe(TODAY_INTL.realm)
    expect(TODAY.refPrefix).toBe('TODAY')
    expect(TODAY_INTL.refPrefix).toBe('TODAYINTL')
    expect(TODAY.defaultCredentialRef).toBe('TODAY_SESSION')
    expect(TODAY_INTL.defaultCredentialRef).toBe('TODAYINTL_SESSION')
    expect(new URL(TODAY.appBase).host).toBe('todayai.cn')
    expect(new URL(TODAY_INTL.appBase).host).toBe('today.ai')

    // TODAY 与 TODAYINTL 是前导超串关系，验证 jet-hub-store 恢复不互吞
    const cnSlot = todaySlotNamesOf(TODAY, { user_id: 'u-cn', cookie_raw: 'c1' })
    const intlSlot = todaySlotNamesOf(TODAY_INTL, { user_id: 'u-intl', cookie_raw: 'c2' })
    expect(providerOfAccountRef(cnSlot.refName)).toBe('today')
    expect(providerOfAccountRef(intlSlot.refName)).toBe('todayintl')

    // 验证余额查询确实打到各自站点域名（而非查错站）
    const cnHosts: string[] = []
    const intlHosts: string[] = []
    const hostRecorder = (bucket: string[]): typeof fetch => async (input) => {
      const u = new URL(String(input))
      bucket.push(u.host)
      if (u.pathname === '/api/token') return okJson({ token: 'jwt-bal', expiresIn: 3600 })
      expect(u.pathname).toBe('/v1/pricing/status')
      return okJson({ data: { status: { plan: 'pro', usage: { progress: 20 } } } })
    }
    const cnBal = await fetchTodayBalanceDetailed(TODAY, makeCred('bal1.sig', 'cn'), hostRecorder(cnHosts))
    const intlBal = await fetchTodayBalanceDetailed(TODAY_INTL, makeCred('bal2.sig', 'global'), hostRecorder(intlHosts))
    expect(cnBal.balance?.total).toBe(80)
    expect(intlBal.balance?.total).toBe(80)
    expect(cnHosts).toEqual(['todayai.cn', 'api.todayai.cn'])
    expect(intlHosts).toEqual(['today.ai', 'api.today.ai'])
  })

  it('todayExpiry 三态全覆盖：有 resetAt -> 截止时刻；有余额无 resetAt -> NEVER；无余额/失效 -> UNUSABLE', async () => {
    // ⚠️⚠️ resetAt 必须**相对现在**算，不能写死绝对时刻（2026-12-12 修）。
    //
    // 原实现写死 '2026-12-10T00:00:00.000Z'。而 `sharedPackageExpiry`
    // 有一条**刻意存在**的判据：「已作废的额度不参与可用额度与排序」
    // （`endMs <= Date.now()` ⇒ 不计入 `hasAnyCredit`，见 aggregate-expiry.ts）。
    // 写死的时刻一旦成为过去，这一格就**必然**从「截止时刻」翻成 UNUSABLE。
    // 到 2026-12-12 时那个时刻已过去两天 ⇒ 用例以 `expected -1 to be 1796860800000`
    // 失败，而产品代码一行没动 —— 是夹具随时间腐坏，不是回归。
    //
    // ⇒ 取「3 天后」：恒在未来（避开上面那条判据），且具体要求的是
    //   「有 resetAt ⇒ 返回该时刻」这一档，与「多久以后」无关。
    const resetAt = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString()
    const withDate = await todayExpiry(
      makeCred('e1.sig', 'cn'),
      TODAY,
      async () => parseTodayBalanceFromStatus({ usage: { progress: 10, resetAt } }),
    )
    expect(withDate).toBe(Date.parse(resetAt))

    // 有余额但无 resetAt -> 必须返回 NEVER（不编造 0 点也不判不可用）
    const noDate = await todayExpiry(
      makeCred('e2.sig', 'cn'),
      TODAY,
      async () => parseTodayBalanceFromStatus({ usage: { progress: 35 } }),
    )
    expect(noDate).toBe(NEVER)

    const exhausted = await todayExpiry(
      makeCred('e3.sig', 'cn'),
      TODAY,
      async () => parseTodayBalanceFromStatus({ usage: { progress: 100, resetAt } }),
    )
    expect(exhausted).toBe(UNUSABLE)

    const failed = await todayExpiry(
      makeCred('e4.sig', 'cn'),
      TODAY,
      async () => null,
    )
    expect(failed).toBe(UNUSABLE)
  })
})

// ── 组 J：聚合映射与 handleTodayRpc 全分支（去重 / 改 Cookie / 回滚 / OTP 校验） ──

describe('Today 聚合路由合并与 handleTodayRpc 完整校验', () => {
  it('today 与 todayintl 模型归并进聚合路由虚拟模型候选表', () => {
    const models = buildVirtualModels({
      today: [
        { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' },
        { id: 'glm-5.3', name: 'GLM 5.3' },
        { id: 'minimax-m31-flash', name: 'MiniMax M3.1 Flash' },
      ],
      todayintl: [
        { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' },
        { id: 'glm-5.3', name: 'GLM 5.3' },
        { id: 'minimax-m31-flash', name: 'MiniMax M3.1 Flash' },
      ],
      buddy: [
        { id: 'deepseek-v4.1-flash', name: 'Deepseek-V4.1-Flash' },
      ],
    })
    const ds = models.find((m) => m.key === 'deepseek-v4-1-flash')
    expect(ds?.candidates.map((c) => c.provider)).toEqual(['buddy', 'today', 'todayintl'])

    const mm = models.find((m) => m.key === 'minimax-m3-1-flash')
    expect(mm?.candidates.map((c) => c.provider)).toEqual(['today', 'todayintl'])
  })

  it('handleTodayRpc 支持跨站拦截、同号更新去重、失败回滚 unset、setCookie 保留昵称与 OTP 全分支', async () => {
    const creds = new Map<string, string>()
    const accounts: Array<{ id: string; provider: string; credentialRef: string; nickname?: string }> = []
    let throwOnAdd = false
    const ctx = {
      credentials: {
        resolve: async (ref: string) => {
          const val = creds.get(ref)
          return val === undefined ? undefined : { value: val }
        },
        set: async (ref: string, val: string) => { creds.set(ref, val) },
        unset: async (ref: string) => { creds.delete(ref) },
      },
    } as unknown as Context
    const pool = {
      listAccountsByProvider: (p: string) => accounts.filter((a) => a.provider === p).map((a) => ({ ...a, enabled: true })),
      addAccount: async (entry: { id: string; provider: string; credentialRef: string; nickname?: string }) => {
        if (throwOnAdd) throw new Error('disk full')
        accounts.push(entry)
      },
      updateAccount: async () => {},
      removeAccount: async () => {},
    }

    // 未知方法返回 undefined
    expect(await handleTodayRpc(ctx, pool, 'other.method', {}, TODAY)).toBeUndefined()

    // 跨站 URL 提示拦截
    const wrongRealm = await handleTodayRpc(
      ctx,
      pool,
      'today.addAccount',
      { cookie: `curl 'https://today.ai/api/token' -H 'cookie: __Secure-better-auth.session_token=x.y'` },
      TODAY,
    ) as { ok: boolean; error?: { message: string } }
    expect(wrongRealm.ok).toBe(false)
    expect(wrongRealm.error?.message).toContain('Today (国际版)')

    // addAccount 失败时回滚清理写入的 credential
    const cnFetch: typeof fetch = vi.fn(async (input) => {
      const url = String(input)
      if (url === `${TODAY.appBase}/api/token`) return okJson({ token: 'jwt-cn', expiresIn: 3600 })
      if (url === `${TODAY.apiBase}/v1/users/me`) return okJson({ id: 'u1', email: 'cn@example.com', plan: 'free' })
      return new Response('not found', { status: 404 })
    })
    throwOnAdd = true
    await expect(handleTodayRpc(ctx, pool, 'today.addAccount', { cookie: '__Secure-better-auth.session_token=valid.sig' }, TODAY, cnFetch))
      .resolves.toMatchObject({ ok: false })
    expect(creds.size).toBe(0)
    throwOnAdd = false

    // 正常新增 + 自定义昵称
    const added = await handleTodayRpc(
      ctx,
      pool,
      'today.addAccount',
      { cookie: '__Secure-better-auth.session_token=valid.sig', nickname: '主力 CN 号' },
      TODAY,
      cnFetch,
    ) as { ok: boolean; value?: { accountId: string; existed: boolean; nickname: string } }
    expect(added.ok).toBe(true)
    expect(added.value?.existed).toBe(false)
    expect(accounts).toHaveLength(1)

    // 同 user_id 用新 Cookie 再 add -> 去重走更新分支，不建新号
    const dedup = await handleTodayRpc(
      ctx,
      pool,
      'today.addAccount',
      { cookie: '__Secure-better-auth.session_token=rotated.sig' },
      TODAY,
      cnFetch,
    ) as { ok: boolean; value?: { accountId: string; existed: boolean; nickname: string } }
    expect(dedup.ok).toBe(true)
    expect(dedup.value?.existed).toBe(true)
    expect(dedup.value?.nickname).toBe('主力 CN 号')
    expect(accounts).toHaveLength(1)

    // setCookie 保留原自定义昵称，且对不存在账号报错
    const updated = await handleTodayRpc(
      ctx,
      pool,
      'today.setCookie',
      { accountId: added.value!.accountId, cookie: '__Secure-better-auth.session_token=newest.sig' },
      TODAY,
      cnFetch,
    ) as { ok: boolean; value?: { nickname: string } }
    expect(updated.ok).toBe(true)
    expect(updated.value?.nickname).toBe('主力 CN 号')

    const missingSet = await handleTodayRpc(
      ctx,
      pool,
      'today.setCookie',
      { accountId: 'no-such', cookie: 'a.b' },
      TODAY,
      cnFetch,
    ) as { ok: boolean }
    expect(missingSet.ok).toBe(false)

    // 国内版阻止 OTP
    const cnOtp = await handleTodayRpc(ctx, pool, 'today.sendOtp', { email: 'cn@example.com' }, TODAY) as { ok: boolean; error?: { message: string } }
    expect(cnOtp.ok).toBe(false)
    expect(cnOtp.error?.message).toContain('停用邮箱验证码')

    // 国际版 OTP 全流程
    const intlFetch: typeof fetch = vi.fn(async (input) => {
      const url = String(input)
      if (url.endsWith('/send-verification-otp')) return okJson({})
      if (url.endsWith('/sign-in/email-otp')) {
        return new Response('{}', {
          status: 200,
          headers: { 'set-cookie': '__Secure-better-auth.session_token=otp.sig; Path=/; HttpOnly' },
        })
      }
      if (url === `${TODAY_INTL.appBase}/api/token`) return okJson({ token: 'jwt-intl', expiresIn: 3600 })
      if (url === `${TODAY_INTL.apiBase}/v1/users/me`) return okJson({ id: 'u2', email: 'intl@example.com' })
      return new Response('not found', { status: 404 })
    })

    const sent = await handleTodayRpc(ctx, pool, 'todayintl.sendOtp', { email: 'intl@example.com' }, TODAY_INTL, intlFetch) as { ok: boolean }
    expect(sent.ok).toBe(true)

    const verified = await handleTodayRpc(
      ctx,
      pool,
      'todayintl.verifyOtp',
      { email: 'intl@example.com', otp: '123456' },
      TODAY_INTL,
      intlFetch,
    ) as { ok: boolean }
    expect(verified.ok).toBe(true)
    expect(accounts.some((a) => a.provider === 'todayintl')).toBe(true)
  })

  it('authenticateTodayCookie 对 401 无跨站成功时给出诊断文案，跨站通过时引导正确渠道', async () => {
    const mockAltOk: typeof fetch = vi.fn(async (input) => {
      if (String(input).startsWith(TODAY.appBase)) return new Response('unauthorized', { status: 401 })
      if (String(input).startsWith(TODAY_INTL.appBase)) return okJson({ token: 'jwt-alt', expiresIn: 3600 })
      return new Response('not found', { status: 404 })
    })
    await expect(
      authenticateTodayCookie('__Secure-better-auth.session_token=onlyintl.sig', TODAY, mockAltOk),
    ).rejects.toThrow(/Today \(国际版\)/)

    const mockBothFail: typeof fetch = vi.fn(async () => new Response('unauthorized', { status: 401 }))
    await expect(
      authenticateTodayCookie('__Secure-better-auth.session_token=expired.sig', TODAY, mockBothFail),
    ).rejects.toThrow(/已被上游拒绝/)
  })
})

describe('sendTodayMessage 基础发送契约', () => {
  it('携带可选 threadId 并返回 threadId / messageId / clientMessageId', async () => {
    const res = await sendTodayMessage(makeCred('s.sig', 'cn'), TODAY, '你好', {
      threadId: 'th-prev',
      fetcher: async (input, init) => {
        if (String(input).endsWith('/api/token')) return okJson({ token: 'jwt-s', expiresIn: 3600 })
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        expect(body.threadId).toBe('th-prev')
        expect(body.channel).toBe('main')
        return okJson({ threadId: 'th-prev', messageId: 'm-u-9' }, 202)
      },
    })
    expect(res.threadId).toBe('th-prev')
    expect(res.messageId).toBe('m-u-9')
    expect(res.clientMessageId).toMatch(/^msg_/)
  })
})

// ── 组 G：DSML 结构化输出的**协议契约**（PR #253 双审补）──
//
// ## 为什么单独补这一组（2026-12-17 双审实测）
//
// PR #253 把模型正文里的 DSML 解析成结构化 `tool-call` 块，但**协议结构层零覆盖**：
// 对抗审计的 25 条变异里有 9 条**全绿**（删 tool/text 的 `block-start`、把
// `tool-call-delta` 的 `name`/`argumentsDelta`/`index` 改死、text 块每次新开、
// `nextIndex` 恒 0、`id` 固定、丢 reasoning、只处理第一个调用、不调 `flush()`）。
// 现有用例只断言「整段拼起来的正文」与「tool-call 块数量」，**看不到帧结构**，
// 于是上面每一条都被完整放过。
//
// 本组按「一次流跑完 → 逐帧断言」的方式补：块的开闭、index、id、name、
// argumentsDelta、reasoning 与正文的分块、跨帧切标签与流尾 flush。

/** DSML 单次 invoke（参数一律标 string="true"，与注入提示词一致）。 */
function dsmlInvoke(name: string, params: Record<string, string> = {}): string {
  const inner = Object.entries(params)
    .map(([k, v]) => `${DSML_PARAM_OPEN_PREFIX} name="${k}" string="true">${v}${DSML_PARAM_CLOSE}`)
    .join('')
  return `${DSML_INVOKE_OPEN_PREFIX} name="${name}">${inner}${DSML_INVOKE_CLOSE}`
}

/** 单个 `<｜DSML｜tool_calls>` 块，可含多个 invoke。 */
function dsmlBlock(...invokes: string[]): string {
  return `${DSML_TOOL_CALLS_OPEN}${invokes.join('')}${DSML_TOOL_CALLS_CLOSE}`
}

interface TodayDsmlRun {
  readonly blockStarts: ReadonlyArray<{ index: number; blockType: string }>
  readonly textDeltas: readonly string[]
  readonly reasoningDeltas: readonly string[]
  readonly toolDeltas: ReadonlyArray<{ index: number; id: string; name?: string; argumentsDelta: string }>
  readonly finish: unknown
  /** 所有 `text-delta` 拼起来的正文。 */
  readonly text: string
  /** 所有 `reasoning-delta` 拼起来的推理。 */
  readonly reasoning: string
  readonly textEnds: ReadonlyArray<{ index: number; text: string }>
  readonly reasoningEnds: ReadonlyArray<{ index: number; text: string }>
  readonly toolCalls: ReadonlyArray<{ id: string; name: unknown; arguments: unknown }>
}

/** 把一条 chunk 流压成「可直接断言的结构」。 */
function summarizeDsmlStream(chunks: readonly StreamChunk[]): TodayDsmlRun {
  const blockStarts: Array<{ index: number; blockType: string }> = []
  const textDeltas: string[] = []
  const reasoningDeltas: string[] = []
  const toolDeltas: Array<{ index: number; id: string; name?: string; argumentsDelta: string }> = []
  const textEnds: Array<{ index: number; text: string }> = []
  const reasoningEnds: Array<{ index: number; text: string }> = []
  const toolCalls: Array<{ id: string; name: unknown; arguments: unknown }> = []
  let finish: unknown
  for (const c of chunks) {
    if (c.type === 'block-start') {
      blockStarts.push({ index: c.index, blockType: String(c.blockType) })
    } else if (c.type === 'block-end') {
      if (c.block.type === 'text') textEnds.push({ index: c.index, text: c.block.text })
      else if (c.block.type === 'reasoning') reasoningEnds.push({ index: c.index, text: c.block.text })
      else if (c.block.type === 'tool-call') {
        toolCalls.push({ id: String(c.block.id), name: c.block.name, arguments: c.block.arguments })
      }
    } else if (c.type === 'text-delta') {
      textDeltas.push(c.text)
    } else if (c.type === 'reasoning-delta') {
      reasoningDeltas.push(c.text)
    } else if (c.type === 'tool-call-delta') {
      toolDeltas.push({
        index: c.index,
        id: String(c.id),
        ...(c.name !== undefined ? { name: c.name } : {}),
        argumentsDelta: c.argumentsDelta,
      })
    } else if (c.type === 'finish') {
      finish = c.reason
    }
  }
  return {
    blockStarts,
    textDeltas,
    reasoningDeltas,
    toolDeltas,
    finish,
    text: textDeltas.join(''),
    reasoning: reasoningDeltas.join(''),
    textEnds,
    reasoningEnds,
    toolCalls,
  }
}

/**
 * 跑一次 Today 流：`snapshots` 是**逐次轮询返回的累积快照**（最后一项即终态），
 * 上游据此算出增量 delta —— 这正是生产接线的形态（`pollTodayReply` 的
 * `onDelta` 只给「本次新增的那几个字符」）。
 */
async function runTodayDsmlStream(config: {
  snapshots: readonly string[]
  tools?: readonly string[]
  product?: TodayProduct
  warn?: (message: string) => void
}): Promise<TodayDsmlRun> {
  // 多轮 threadId 缓存必须在每次运行前清掉：否则第二次运行会带上上一轮的
  // `excludeAssistantIds`，本轮那条 assistant 回复被排除 ⇒ 轮询一直等不到。
  clearTodayThreadCache()
  const product = config.product ?? TODAY
  const toolNames = config.tools ?? ['bash']
  const threadId = 'th-dsml'
  let pollStep = 0
  const adapter = new TodayAdapter({
    product: { ...product, initialPollIntervalMs: 1, maxPollIntervalMs: 1 },
    slots: async () => [{ accountId: 'acc1', credential: makeCred(`dsml${product.realm}.sig`, product.realm) }],
    ...(config.warn !== undefined ? { warn: config.warn } : {}),
    fetchImpl: async (input, init) => {
      const u = String(input)
      if (u.endsWith('/api/token')) return okJson({ token: `jwt-${product.id}`, expiresIn: 3600 })
      if (u.endsWith('/v1/model-services/selection')) {
        return okJson({ data: { selection: { type: 'official', optionId: 'model.deepseek-v4.1-flash' } } })
      }
      if (u.endsWith('/v1/messages')) {
        return okJson({ threadId, messageId: 'u-dsml' }, 202)
      }
      if (u.includes('/v1/conversations/messages')) {
        const index = Math.min(pollStep, config.snapshots.length - 1)
        pollStep += 1
        const isLast = index >= config.snapshots.length - 1
        return okJson({
          data: {
            items: [{
              id: 'a-dsml',
              threadId,
              role: 'assistant',
              state: isLast ? 'completed' : 'pending',
              isFinal: isLast,
              body: { parts: [{ messageType: 'text', content: { text: config.snapshots[index] ?? '' } }] },
            }],
          },
        })
      }
      return new Response('not found', { status: 404 })
    },
  })

  const chunks: StreamChunk[] = []
  for await (const c of adapter.stream({
    provider: product.id,
    model: 'deepseek-v4.1-flash',
    tools: toolNames.map((name) => ({ name, description: `${name} tool`, parameters: { type: 'object' } })),
    messages: [{ role: 'user', content: [{ type: 'text', text: 'check' }] }],
  })) chunks.push(c)
  return summarizeDsmlStream(chunks)
}

describe('Today DSML 结构化输出契约（PR #253 双审补）', () => {
  it('① 结构契约：text / tool-call 各自 block-start + delta + block-end，index 递增、id 非空（覆盖 E10/E11）', async () => {
    const block = dsmlBlock(dsmlInvoke('bash', { command: 'ls' }))
    const run = await runTodayDsmlStream({ snapshots: ['我先看看。', `我先看看。${block}`] })

    // ── text 块：必须有 block-start（E11 删掉它 ⇒ 全绿）。──
    const textStarts = run.blockStarts.filter((s) => s.blockType === 'text')
    expect(textStarts).toHaveLength(1)
    expect(run.textEnds).toHaveLength(1)
    expect(run.textEnds[0]!.index).toBe(textStarts[0]!.index)
    expect(run.text).toBe('我先看看。')

    // ── tool-call 块：必须有 block-start + tool-call-delta + block-end（E10）。──
    const toolStarts = run.blockStarts.filter((s) => s.blockType === 'tool-call')
    expect(toolStarts).toHaveLength(1)
    expect(run.toolCalls).toHaveLength(1)
    expect(run.toolDeltas).toHaveLength(1)
    expect(run.toolDeltas[0]!.index).toBe(toolStarts[0]!.index)

    // ── delta 三件套必须是真的：id 非空（C5）、name 来自解析（M7）、
    //    argumentsDelta 是真实参数 JSON（M8）。──
    const delta = run.toolDeltas[0]!
    expect(delta.id.length).toBeGreaterThan(0)
    expect(delta.name).toBe('bash')
    expect(JSON.parse(delta.argumentsDelta)).toEqual({ command: 'ls' })

    // ── index 严格递增、互不重叠（M12 `nextIndex` 恒 0 会撞在这里）。──
    const indices = run.blockStarts.map((s) => s.index)
    expect(indices).toEqual([...indices].sort((a, b) => a - b))
    expect(new Set(indices).size).toBe(indices.length)
    expect(indices).toHaveLength(2)

    expect(run.finish).toEqual({ kind: 'tool-calls' })
  })

  it('② 多调用：两个 invoke ⇒ 两个 tool 块，index 与 id 各自不同（覆盖 E5/M10/M12）', async () => {
    const block = dsmlBlock(
      dsmlInvoke('bash', { command: 'ls' }),
      dsmlInvoke('read', { path: 'a.txt' }),
    )
    const run = await runTodayDsmlStream({ snapshots: [block], tools: ['bash', 'read'] })

    // E5「只处理第一个 tool call」⇒ 这里只剩 1 个块。
    expect(run.toolCalls).toHaveLength(2)
    expect(run.toolCalls.map((c) => c.name)).toEqual(['bash', 'read'])
    expect(run.blockStarts.filter((s) => s.blockType === 'tool-call')).toHaveLength(2)

    const [first, second] = run.toolDeltas
    expect(run.toolDeltas).toHaveLength(2)
    // M7「name 改固定」⇒ 两帧 delta 的名字会被写死成同一个。
    // ⚠️ 必须断言 **delta** 上的 name（不是只断言 block-end 的 name）：
    //    双审的 M7 变异改的正是 `tool-call-delta` 那一帧，只查 block-end 会漏。
    expect(run.toolDeltas.map((d) => d.name)).toEqual(['bash', 'read'])
    // M10「id 固定」⇒ 两次调用同 id；M12「index 恒 0」⇒ 两个块同 index。
    expect(first!.id).not.toBe(second!.id)
    expect(first!.index).not.toBe(second!.index)
    expect(JSON.parse(first!.argumentsDelta)).toEqual({ command: 'ls' })
    expect(JSON.parse(second!.argumentsDelta)).toEqual({ path: 'a.txt' })
    expect(run.finish).toEqual({ kind: 'tool-calls' })
  })

  it('③ `<thought>` 不与正文拼接：text=正文甲正文乙、reasoning=内部推理（覆盖 B2/M11/E4）', async () => {
    const run = await runTodayDsmlStream({
      snapshots: [
        '正文甲',
        '正文甲<thought>内部推理',
        '正文甲<thought>内部推理</thought>正文乙',
      ],
    })

    // B2：旧实现 `visible = reasoning + text` ⇒ 这里会是「内部推理正文甲正文乙」。
    expect(run.text).toBe('正文甲正文乙')
    // M11「丢 reasoning」/ E4「reasoning 反序」⇒ reasoning 为空或字序错。
    expect(run.reasoning).toBe('内部推理')

    // reasoning 必须**独立成块**（有自己的 block-start / block-end / index）。
    const reasoningStarts = run.blockStarts.filter((s) => s.blockType === 'reasoning')
    expect(reasoningStarts).toHaveLength(1)
    expect(run.reasoningEnds).toHaveLength(1)
    expect(run.reasoningEnds[0]!.index).toBe(reasoningStarts[0]!.index)
    expect(run.reasoningEnds[0]!.text).toBe('内部推理')
    // 推理块与正文块必须是**不同**的 index（拼在同一块里正是 B2 的形态）。
    expect(run.blockStarts.filter((s) => s.blockType === 'text')).toHaveLength(1)
    expect(reasoningStarts[0]!.index).not.toBe(
      run.blockStarts.find((s) => s.blockType === 'text')!.index,
    )
    expect(run.finish).toEqual({ kind: 'stop' })
  })

  it('④ 空名调用不得静默消失：有正文/无正文都报 max-tokens 且留 warn（覆盖 B3/M6）', async () => {
    const block = dsmlBlock(dsmlInvoke('', { command: 'ls' }))

    const warnings: string[] = []
    const withBody = await runTodayDsmlStream({
      snapshots: [`正文。${block}`],
      warn: (message) => warnings.push(message),
    })
    // 空名块一个 chunk 都不许发（否则会话被 name:'' 污染）。
    expect(withBody.toolCalls).toEqual([])
    expect(withBody.toolDeltas).toEqual([])
    // B3：旧实现 `finish=stop` ⇒ harness 以为「正常答完了」，无报错中断。
    expect(withBody.finish).toEqual({ kind: 'max-tokens' })
    expect(warnings.length).toBeGreaterThan(0)
    expect(warnings[0]).toContain('无工具名')

    // 无正文时更糟：旧实现落 `error/EMPTY_RESPONSE`，整轮内容凭空消失。
    const empty = await runTodayDsmlStream({ snapshots: [block] })
    expect(empty.toolCalls).toEqual([])
    expect(empty.text).toBe('')
    expect(empty.finish).toEqual({ kind: 'max-tokens' })
  })

  it('⑤ 跨帧切标签 + 流尾半截前缀：仍解析出 tool-call，正文不含标签（补回净失覆盖，覆盖 M4）', async () => {
    const block = dsmlBlock(dsmlInvoke('bash', { command: 'ls' }))
    // 流尾刻意留一个**归一化器前缀**（`<｜｜D` 是 `<｜｜DSML` 的真前缀）：
    // 少一次 `flush()` 这几个字符就永久卡在待定缓冲里（M4 变红靠的就是它）。
    const full = `正文${block}尾巴<｜｜D`
    // 每帧 1~2 字符喂完整个 DSML —— 生产上 poll 快照就是这样把标签切碎的。
    const snapshots: string[] = []
    for (let i = 1; i <= full.length; i += 2) snapshots.push(full.slice(0, i))
    if (snapshots[snapshots.length - 1] !== full) snapshots.push(full)

    const run = await runTodayDsmlStream({ snapshots })
    expect(snapshots.length).toBeGreaterThan(20)
    expect(run.toolCalls).toHaveLength(1)
    expect(run.toolCalls[0]!.name).toBe('bash')
    expect(JSON.parse(String(run.toolCalls[0]!.arguments))).toEqual({ command: 'ls' })
    // 正文：标签被吃掉、流尾半截前缀**不丢**（flush 的职责）。
    expect(run.text).toBe('正文尾巴<｜｜D')
    expect(run.text).not.toContain(DSML_TOOL_CALLS_OPEN)
    expect(run.text).not.toContain(DSML_INVOKE_OPEN_PREFIX)
    expect(run.finish).toEqual({ kind: 'tool-calls' })
  })

  it('⑥ 流在 in-dsml 结束：锁住当前行为（正文含开标签 + finish=stop）—— 共享 flush 的既有行为，非本适配器承诺', async () => {
    // ⚠️ 这条**不是**在承诺「截断时把开标签当正文吐出」是对的。它是
    //    `dsml.ts` 共享 `flush()` 的既有行为（`in-dsml` 状态把
    //    `DSML_TOOL_CALLS_OPEN + 剩余` 当正文放行，方向遵循「宁可漏判不可误伤」：
    //    宁可让坏 DSML 以原文可见，也不让内容凭空消失）。本适配器**不改共享层**，
    //    故用用例把现状钉住：将来若有人改了共享 flush 的语义，这里会红一次、
    //    逼他确认那是不是有意的行为变更。
    const truncated = `正文${DSML_TOOL_CALLS_OPEN}${DSML_INVOKE_OPEN_PREFIX} name="bash">`
      + `${DSML_PARAM_OPEN_PREFIX} name="command" string="true">ls`
    const run = await runTodayDsmlStream({ snapshots: ['正文', truncated] })

    expect(run.toolCalls).toEqual([])
    expect(run.toolDeltas).toEqual([])
    // 现状：开标签 + 半截内容作为**正文**出现（可见、可诊断）。
    expect(run.text.startsWith('正文')).toBe(true)
    expect(run.text).toContain(DSML_TOOL_CALLS_OPEN)
    // 且**绝不能**声称有工具调用（那会让 harness 执行一个残缺参数）。
    expect(run.finish).toEqual({ kind: 'stop' })
  })

  it.each([TODAY, TODAY_INTL])('⑦ 双站语义一致（$id）：正文不泄漏标签 + 解析出 tool-call', async (product) => {
    const block = dsmlBlock(dsmlInvoke('bash', { command: 'uname -a' }))
    const run = await runTodayDsmlStream({
      snapshots: ['好的。', `好的。${block}`],
      product,
    })
    expect(run.text).toBe('好的。')
    expect(run.toolCalls).toHaveLength(1)
    expect(run.toolCalls[0]!.name).toBe('bash')
    expect(JSON.parse(String(run.toolCalls[0]!.arguments))).toEqual({ command: 'uname -a' })
    expect(run.finish).toEqual({ kind: 'tool-calls' })
  })
})
