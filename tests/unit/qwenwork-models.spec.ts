import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import {
  QWENWORK,
  QWENWORKINTL,
} from '../../src/qwenwork-product.js'
import {
  type QwenworkCredential,
  decodeJwtPayload,
  fetchQwenworkCatalog,
  isUsableQwenworkCredential,
  normalizeExpiresAtMs,
  parseQwenworkChatModes,
  parseQwenworkCredential,
  protocolOfModelEntry,
  qwenworkGatewayHeaders,
} from '../../src/qwenwork.js'

function loadFixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`../fixtures/qwenwork/${name}`, import.meta.url), 'utf8'))
}

function makeJwt(payload: Record<string, unknown>): string {
  const enc = (o: Record<string, unknown>) => Buffer.from(JSON.stringify(o)).toString('base64url')
  return `${enc({ alg: 'RS256', typ: 'JWT' })}.${enc(payload)}.sig`
}

function sampleCred(overrides: Partial<QwenworkCredential> = {}): QwenworkCredential {
  return {
    access_token: 'tok-123',
    refresh_token: 'ref-123',
    expires_at: Date.now() + 3_600_000,
    client_id: QWENWORK.clientId,
    redirect_uri: QWENWORK.redirectUri,
    site: 'cn',
    ...overrides,
  }
}

describe('qwenwork product configs', () => {
  it('defines exact cn and intl product constants', () => {
    expect(QWENWORK).toMatchObject({
      id: 'qwenwork', site: 'cn', displayName: '千问办公',
      origin: 'https://qwenwork.cn', gatewayBaseUrl: 'https://gateway.qwenwork.cn',
      clientId: 'e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb', redirectUri: 'qwenwork-cn://',
      clientVersion: '2.9.1', userAgent: 'QwenWork/2.9.1 (Windows; x64)',
      defaultCredentialRef: 'QWENWORK_ACCESS_TOKEN', settingsNamespace: 'llm-qwenwork',
      desktopUserDataDirs: ['QwenWorkCN'],
    })
    expect(QWENWORKINTL).toMatchObject({
      id: 'qwenworkintl', site: 'intl', displayName: '千问办公 (国际版)',
      origin: 'https://qwenwork.ai', gatewayBaseUrl: 'https://gateway.qwenwork.ai',
      clientId: 'cc65e5fc-05bd-4f5d-a4e8-0df19aa3d75a', redirectUri: 'qwenwork://',
      clientVersion: '2.9.1', userAgent: 'QwenWork/2.9.1 (Windows; x64)',
      defaultCredentialRef: 'QWENWORKINTL_ACCESS_TOKEN', settingsNamespace: 'llm-qwenworkintl',
      desktopUserDataDirs: ['QwenWork', 'QwenWorkIntl'],
    })
    expect(QWENWORK.fallbackModels).toHaveLength(16)
    expect(QWENWORKINTL.fallbackModels).toHaveLength(10)
  })

  it('fallbackModels 对齐：国内站每个 id 都在真机 chat-modes-cn.json 的模型 id 集合中，且 protocol 一致', () => {
    // 防止以后再次往兜底清单写入真机目录中不存在的幽灵模型 ID。
    // 国际站真机 10 模型（qwen3.8-flash / glm-5.3 / gpt-6.1-sol / qwen3.8-max / deepseek-flash /
    // glm-5.3-flash / kimi-k3.1-pro / qwen4-max / minimax-m4 / minimax-m3.1-flash）无 fixture 可对，
    // 仅在 QWENWORKINTL.fallbackModels 断言数量（见上一用例 === 10）。
    const models = parseQwenworkChatModes(loadFixture('chat-modes-cn.json'))
    const byId = new Map(models.map(m => [m.id, m]))
    for (const fb of QWENWORK.fallbackModels) {
      const real = byId.get(fb.id)
      expect(real, `国内站兜底模型「${fb.id}」不在真机模型清单中`).toBeDefined()
      expect(fb.protocol, `兜底模型「${fb.id}」protocol 与真机目录不一致`).toBe(real!.protocol)
    }
  })

  it('★★ 双站桌面端候选目录互不交叉（CN 不得把国际站目录当回退）', () => {
    // 真机参考：国内版 `%APPDATA%\\QwenWorkCN`，国际版 `%APPDATA%\\QwenWork`
    // （magpie-qwenwork-firee docs/reverse/qwenwork-cn/endpoints.json builds.global.userDataDir）。
    // 修复前 CN 的候选里带着 `QwenWork` ⇒ 只装国际站的机器上 CN 导入会拿到国际站的 token 再盖成 site:'cn'。
    expect(QWENWORK.desktopUserDataDirs).toContain('QwenWorkCN')
    for (const dir of QWENWORK.desktopUserDataDirs) {
      expect(QWENWORKINTL.desktopUserDataDirs, `两站候选目录不得共享「${dir}」`).not.toContain(dir)
    }
    expect(QWENWORKINTL.desktopUserDataDirs).toContain('QwenWork')
  })
})

describe('parseQwenworkChatModes and protocolOfModelEntry', () => {
  it('parses real CN fixture into 16 models with 13 chat and 3 anthropic protocols', () => {
    const models = parseQwenworkChatModes(loadFixture('chat-modes-cn.json'))
    expect(models).toHaveLength(16)
    expect(models.filter(m => m.protocol === 'openai/chat-completions')).toHaveLength(13)
    const anth = models.filter(m => m.protocol === 'anthropic/messages').map(m => m.id).sort()
    expect(anth).toEqual(['minimax-m3.1-flash', 'minimax-m4', 'qwen4-max'])
    const flash = models.find(m => m.id === 'flash')
    expect(flash).toMatchObject({
      displayName: '标准', protocol: 'openai/chat-completions', rateMultiplier: 0,
      supportsReasoning: true, contextWindow: 1_000_000, inputModalities: ['text', 'image'],
    })
    // 兜底模型与真机目录逐条对齐（id / protocol / rateMultiplier / displayName / 模态 / 上下文）
    expect(QWENWORK.fallbackModels.map(m => m.id)).toEqual(models.map(m => m.id))
    for (let i = 0; i < models.length; i++) {
      const fb = QWENWORK.fallbackModels[i]
      const m = models[i]
      expect(fb.protocol).toBe(m.protocol)
      expect(fb.rateMultiplier).toBe(m.rateMultiplier)
      expect(fb.name).toBe(m.displayName)
      expect(fb.supportsReasoning).toBe(m.supportsReasoning)
      expect(fb.supportsImage).toBe(m.inputModalities.includes('image'))
      expect(fb.contextWindow).toBe(m.contextWindow)
    }
  })

  it('prioritizes protocol/default_protocol gemini, then format, defaulting to chat', () => {
    expect(protocolOfModelEntry({ protocol: 'gemini', format: 'openai/chat-completions' })).toBe('gemini')
    expect(protocolOfModelEntry({ default_protocol: 'gemini', format: 'openai/chat-completions' })).toBe('gemini')
    expect(protocolOfModelEntry({ format: 'openai/responses' })).toBe('openai/responses')
    expect(protocolOfModelEntry({ format: 'anthropic/messages' })).toBe('anthropic/messages')
    expect(protocolOfModelEntry({ format: 'gemini' })).toBe('gemini')
    expect(protocolOfModelEntry({})).toBe('openai/chat-completions')
    expect(protocolOfModelEntry({ format: 'weird' })).toBe('openai/chat-completions')
  })

  it('parses four-protocols synthetic fixture and supports data.catalog array form', () => {
    const raw = loadFixture('chat-modes-four-protocols-synthetic.json') as { catalog: unknown[] }
    const models = parseQwenworkChatModes({ data: { catalog: raw.catalog } })
    expect(models).toHaveLength(4)
    expect(models.map(m => m.id)).toEqual(['flash', 'qwen4-max', 'gpt-5.4', 'gemini-3-pro'])
    expect(models.map(m => m.protocol)).toEqual(['openai/chat-completions', 'anthropic/messages', 'openai/responses', 'gemini'])
    for (const p of ['openai/chat-completions', 'anthropic/messages', 'openai/responses', 'gemini']) {
      expect(models.filter(m => m.protocol === p)).toHaveLength(1)
    }
  })

  it('filters disabled, user-sourced and keyless entries; resolves fallbacks', () => {
    const models = parseQwenworkChatModes({
      catalog: {
        a: { key: 'ok', enable: true, source: 'system', default_context_window: 128000, is_reasoning: false, price_factor: 1.5 },
        b: { key: 'disabled', enable: false },
        c: { key: 'custom', source: 'user' },
        d: { key: '' },
        e: { format: 'openai/chat-completions' },
        f: { key: 'fallbacks', context_config: { bad: { token_count: -1 } }, max_input_tokens: 64000, display_name: 'Display', is_vl: true },
        g: { key: 'fallback-200k' },
      },
    })
    expect(models.map(m => m.id)).toEqual(['ok', 'fallbacks', 'fallback-200k'])
    expect(models[0]).toEqual({
      id: 'ok', displayName: 'ok', protocol: 'openai/chat-completions',
      contextWindow: 128000, inputModalities: ['text'], supportsReasoning: false, rateMultiplier: 1.5,
    })
    expect(models[1]).toMatchObject({ displayName: 'Display', contextWindow: 64000, inputModalities: ['text', 'image'], supportsReasoning: false })
    expect(models[2]).toMatchObject({ displayName: 'fallback-200k', contextWindow: 200000 })
    expect(parseQwenworkChatModes(null)).toEqual([])
    expect(parseQwenworkChatModes({})).toEqual([])
  })
})

  it('prioritizes default_context_window over max_input_tokens and reads nested context tiers', () => {
    const models = parseQwenworkChatModes({
      catalog: [
        { key: 'explicit', default_context_window: 200000, max_input_tokens: 1000000 },
        { key: 'camel', defaultContextWindow: 131072, maxInputTokens: 1000000 },
        { key: 'nested', context_config: { available_context_windows: [{ token_count: 400000 }, { tokenCount: 200000, isDefault: true }] } },
        { key: 'options', context_config: { options: { a: { window: 320000 }, b: { contextWindow: 160000 } } }, max_input_tokens: 64000 },
      ],
    })
    expect(models.map(m => m.contextWindow)).toEqual([200000, 131072, 200000, 320000])
  })

  it('supports camelCase flags and rejects negative price_factor', () => {
    const models = parseQwenworkChatModes({
      catalog: [
        { key: 'camel-flags', enabled: true, isVl: true, isReasoning: true, price_factor: -1 },
        { key: 'camel-disabled', enabled: false },
      ],
    })
    expect(models).toHaveLength(1)
    expect(models[0]).toEqual({
      id: 'camel-flags', displayName: 'camel-flags', protocol: 'openai/chat-completions',
      contextWindow: 200000, inputModalities: ['text', 'image'], supportsReasoning: true,
    })
  })
describe('credential helpers', () => {
  it('normalizes seconds and milliseconds and supports JWT exp fallback', () => {
    expect(normalizeExpiresAtMs(1798123975)).toBe(1798123975000)
    expect(normalizeExpiresAtMs(1798123975000)).toBe(1798123975000)
    expect(normalizeExpiresAtMs('1798123975')).toBe(1798123975000)
    const jwt = makeJwt({ exp: 1798123975, sub: 'user-1' })
    expect(normalizeExpiresAtMs(jwt)).toBe(1798123975000)
    expect(normalizeExpiresAtMs(undefined)).toBeUndefined()
    expect(normalizeExpiresAtMs(-5)).toBeUndefined()
    expect(normalizeExpiresAtMs('abc')).toBeUndefined()
    expect(normalizeExpiresAtMs('1e3')).toBeUndefined()
    expect(normalizeExpiresAtMs('0x10')).toBeUndefined()
  })

  it('decodes JWT payloads safely', () => {
    const jwt = makeJwt({ exp: 1798123975, sub: 'u-42', aud: 'oauth_app' })
    expect(decodeJwtPayload(jwt)).toMatchObject({ exp: 1798123975, sub: 'u-42', aud: 'oauth_app' })
    expect(decodeJwtPayload('not-a-jwt')).toBeUndefined()
    expect(decodeJwtPayload('a.!!!.c')).toBeUndefined()
  })

  it('parses credential JSON with ms normalization and JWT exp fallback', () => {
    const jwt = makeJwt({ exp: 1798123975, sub: 'u-7' })
    const parsed = parseQwenworkCredential(JSON.stringify({
      access_token: jwt, refresh_token: 'rt', expires_at: 1798123975,
      client_id: 'cid', redirect_uri: 'qwenwork-cn://', site: 'cn', nickname: '测试',
    }))
    expect(parsed).toMatchObject({
      access_token: jwt, refresh_token: 'rt', expires_at: 1798123975000,
      client_id: 'cid', redirect_uri: 'qwenwork-cn://', site: 'cn', nickname: '测试',
    })
    const viaJwtExp = parseQwenworkCredential(JSON.stringify({ access_token: jwt, refresh_token: 'rt' }))
    expect(viaJwtExp?.expires_at).toBe(1798123975000)
    expect(viaJwtExp?.sub).toBe('u-7')
    expect(parseQwenworkCredential(undefined)).toBeUndefined()
    expect(parseQwenworkCredential('not json')).toBeUndefined()
    expect(parseQwenworkCredential('{"refresh_token":"rt"}')).toBeUndefined()
  })

  it('falls back to JWT exp when explicit expires_at is stale/expired', () => {
    const futureExp = Math.floor((Date.now() + 3_600_000) / 1000)
    const jwt = makeJwt({ exp: futureExp })
    const parsed = parseQwenworkCredential(JSON.stringify({ access_token: jwt, refresh_token: 'rt', expires_at: 1_600_000_000 }))
    expect(parsed?.expires_at).toBe(futureExp * 1000)
    expect(isUsableQwenworkCredential(parsed)).toBe(true)
  })
  it('checks credential usability with skew', () => {
    const now = 1_800_000_000_000
    expect(isUsableQwenworkCredential(sampleCred({ expires_at: now + 120_000 }), now, 60_000)).toBe(true)
    expect(isUsableQwenworkCredential(sampleCred({ expires_at: now + 30_000 }), now, 60_000)).toBe(false)
    expect(isUsableQwenworkCredential(sampleCred({ access_token: '' }), now)).toBe(false)
    expect(isUsableQwenworkCredential(undefined, now)).toBe(false)
  })

  it('builds gateway headers from token or credential; GET omits Content-Type, jsonBody adds it', () => {
    for (const h of [qwenworkGatewayHeaders(QWENWORK, 'tok-abc'), qwenworkGatewayHeaders(QWENWORK, sampleCred({ access_token: 'tok-abc' }))]) {
      expect(h).toMatchObject({
        Authorization: 'Bearer tok-abc',
        'User-Agent': 'QwenWork/2.9.1 (Windows; x64)',
        'x-client-source': 'desktop',
        'x-mule-language': 'zh-CN',
      })
      expect(h['Content-Type']).toBeUndefined()
    }
    for (const h of [qwenworkGatewayHeaders(QWENWORK, 'tok-abc', { jsonBody: true }), qwenworkGatewayHeaders(QWENWORK, sampleCred({ access_token: 'tok-abc' }), { jsonBody: true })]) {
      expect(h['Content-Type']).toBe('application/json')
    }
  })
})

describe('fetchQwenworkCatalog', () => {
  it('GETs gateway chat-modes with headers and returns parsed catalog', async () => {
    const fixture = loadFixture('chat-modes-cn.json')
    const fetcher = vi.fn(async () => new Response(JSON.stringify(fixture), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch
    const models = await fetchQwenworkCatalog(QWENWORK, sampleCred({ access_token: 'T1' }), fetcher)
    expect(models).toHaveLength(16)
    expect(fetcher).toHaveBeenCalledTimes(1)
    const [url, init] = (fetcher as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit]
    expect(url).toBe('https://gateway.qwenwork.cn/api/desktop/chat-modes')
    expect(init.method ?? 'GET').toBe('GET')
    const headers = new Headers(init.headers)
    expect(headers.get('authorization')).toBe('Bearer T1')
    expect(headers.get('x-client-source')).toBe('desktop')
    expect(headers.get('content-type')).toBeNull()
  })

  it('throws an error containing status code on non-2xx (401)', async () => {
    const fetcher = vi.fn(async () => new Response('unauthorized', { status: 401 })) as unknown as typeof fetch
    await expect(fetchQwenworkCatalog(QWENWORKINTL, sampleCred(), fetcher)).rejects.toThrow(/401/)
    const [url] = (fetcher as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string]
    expect(url).toBe('https://gateway.qwenwork.ai/api/desktop/chat-modes')
  })
})
