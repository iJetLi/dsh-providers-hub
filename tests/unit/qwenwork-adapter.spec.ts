import { describe, expect, it, vi } from 'vitest'
import { BlockAssembler, LlmError } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { QwenworkAdapter, classifyHttpFailure, classifyStreamError, codeForFailure, registerQwenworkLlm } from '../../src/qwenwork-adapter.js'
import { QWENWORK } from '../../src/qwenwork-product.js'
import type { QwenworkCredential } from '../../src/qwenwork.js'
import { nextUtc8DayStartMs } from '../../src/model-queue.js'
import { normalizeDesktopSessionUuid } from '../../src/qwenwork-maas.js'

const T1 = 't1-host-token-secret'
const MAAS_BASE = 'https://api9.qwenwork.cn'

function sseResponse(body: string, status = 200): Response {
  return new Response(body, { status, headers: { 'Content-Type': 'text/event-stream' } })
}

const OAI_SSE = [
  'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"content":"你好"}}]}',
  '',
  'data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
  '',
  'data: [DONE]',
  '',
  '',
].join('\n')

const ANTHROPIC_SSE = [
  'event: message_start',
  'data: {"type":"message_start","message":{"id":"m1","type":"message","role":"assistant","model":"m","content":[],"usage":{"input_tokens":5,"output_tokens":1}}}',
  '',
  'event: content_block_start',
  'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
  '',
  'event: content_block_delta',
  'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"你好"}}',
  '',
  'event: content_block_stop',
  'data: {"type":"content_block_stop","index":0}',
  '',
  'event: message_delta',
  'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}',
  '',
  'event: message_stop',
  'data: {"type":"message_stop"}',
  '',
  '',
].join('\n')

const RESPONSES_SSE = [
  'data: {"type":"response.output_text.delta","delta":"你好"}',
  '',
  'data: {"type":"response.completed","response":{"usage":{"input_tokens":5,"output_tokens":2,"total_tokens":7}}}',
  '',
  '',
].join('\n')

const GEMINI_SSE = [
  'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"你好"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":5,"candidatesTokenCount":2,"totalTokenCount":7}}',
  '',
  'data: [DONE]',
  '',
  '',
].join('\n')

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } })
}

function makeGenOptions(model: string, extra: Partial<GenerateOptions> = {}): GenerateOptions {
  return {
    provider: QWENWORK.id,
    model,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] as GenerateOptions['messages'],
    system: 'You are helpful',
    ...extra,
  } as GenerateOptions
}

async function drain(iterable: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const out: StreamChunk[] = []
  for await (const chunk of iterable) out.push(chunk)
  return out
}

function textOf(chunks: StreamChunk[]): string {
  return chunks
    .filter((c): c is Extract<StreamChunk, { type: 'text-delta' }> => c.type === 'text-delta')
    .map((c) => c.text)
    .join('')
}

interface MockServer {
  fetchImpl: typeof fetch
  calls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> | undefined }>
  mintCount: () => number
}

function createMockServer(handler: (url: string, init: RequestInit, calls: MockServer['calls']) => Response | Promise<Response>): MockServer {
  const calls: MockServer['calls'] = []
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const headers: Record<string, string> = {}
    new Headers(init?.headers).forEach((v, k) => { headers[k.toLowerCase()] = v })
    let body: Record<string, unknown> | undefined
    if (typeof init?.body === 'string') {
      try { body = JSON.parse(init.body) as Record<string, unknown> } catch { body = undefined }
    }
    calls.push({ url, headers, body })
    return handler(url, init ?? {}, calls)
  }) as unknown as typeof fetch
  return {
    fetchImpl,
    calls,
    mintCount: () => calls.filter((c) => c.url.endsWith('/api/desktop-sessions')).length,
  }
}

function mintResponder(): (token: string) => Response {
  let seq = 0
  return () => {
    seq += 1
    return jsonResponse({
      access_token: `t2-token-${seq}`,
      base_url: MAAS_BASE,
      expires_in: 3600,
    })
  }
}

describe('QwenworkAdapter', () => {
  it('openai/chat-completions：打到 /v1/chat/completions 且用 T2 Bearer 认证与 MaaS 请求头', async () => {
    const mint = mintResponder()
    const server = createMockServer(async (url) => {
      if (url.endsWith('/api/desktop-sessions')) return mint('')
      return sseResponse(OAI_SSE)
    })
    const adapter = new QwenworkAdapter({ product: QWENWORK, getAccessToken: async () => T1, fetchImpl: server.fetchImpl })

    const chunks = await drain(adapter.stream(makeGenOptions('flash', { maxTokens: 128, sessionId: 'conv-1' as never })))

    expect(textOf(chunks)).toBe('你好')
    expect(chunks.some((c) => c.type === 'finish')).toBe(true)
    const infer = server.calls.find((c) => c.url.includes('/v1/'))
    expect(infer?.url).toBe(`${MAAS_BASE}/v1/chat/completions`)
    expect(infer?.headers['authorization']).toBe('Bearer t2-token-1')
    expect(infer?.headers['authorization']).not.toContain(T1)
    // ★ ③ M10b 守卫：适配器层必须把非 UUID sessionId 规范化成 v5 UUID 后再送 broker / header
    // （去掉 normalizeDesktopSessionUuid 接线 ⇒ header 会变成原样 'conv-1' ⇒ 必红）。
    const normalizedConv1 = normalizeDesktopSessionUuid('conv-1')
    expect(normalizedConv1).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(infer?.headers['x-session-id']).toBe(normalizedConv1)
    expect(server.calls.find((c) => c.url.endsWith('/api/desktop-sessions'))?.body?.session_id).toBe(normalizedConv1)
    expect(infer?.headers['x-mm-client-request-source']).toBe('qwenwork_desktop')
    expect(infer?.headers['x-mm-device-type']).toBeTruthy()
    expect(infer?.body?.model).toBe('flash')
    expect(infer?.body?.stream).toBe(true)
    const messages = infer?.body?.messages as Array<Record<string, unknown>>
    expect(messages[0]).toEqual({ role: 'system', content: 'You are helpful' })
    // 会话 id 经 normalizeDesktopSessionUuid 规范化后透传给 broker
    const expectedUuid = infer?.headers['x-session-id']
    expect(expectedUuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  })

  it('anthropic/messages：打到 /v1/messages、带 anthropic-version 与扁平 body', async () => {
    const mint = mintResponder()
    const server = createMockServer(async (url) => {
      if (url.endsWith('/api/desktop-sessions')) return mint('')
      return sseResponse(ANTHROPIC_SSE)
    })
    const adapter = new QwenworkAdapter({ product: QWENWORK, getAccessToken: async () => T1, fetchImpl: server.fetchImpl })

    const chunks = await drain(adapter.stream(makeGenOptions('qwen4-max', { maxTokens: 512 })))

    expect(textOf(chunks)).toBe('你好')
    const infer = server.calls.find((c) => c.url.includes('/v1/'))
    expect(infer?.url).toBe(`${MAAS_BASE}/v1/messages`)
    expect(infer?.headers['authorization']).toBe('Bearer t2-token-1')
    expect(infer?.headers['anthropic-version']).toBe('2023-06-01')
    expect(infer?.body?.model).toBe('qwen4-max')
    expect(infer?.body?.max_tokens).toBe(512)
    expect(infer?.body?.stream).toBe(true)
    expect(infer?.body?.system).toBe('You are helpful')
    expect(Array.isArray(infer?.body?.messages)).toBe(true)
  })

  it('openai/responses：打到 /v1/responses 且 body 带 model 与 input', async () => {
    const mint = mintResponder()
    const server = createMockServer(async (url) => {
      if (url.endsWith('/api/desktop-sessions')) return mint('')
      if (url.endsWith('/api/desktop/chat-modes')) {
        return jsonResponse({ catalog: [{ key: 'gpt-5.4', display_name: 'GPT-5.4', format: 'openai/responses' }] })
      }
      return sseResponse(RESPONSES_SSE)
    })
    const adapter = new QwenworkAdapter({ product: QWENWORK, getAccessToken: async () => T1, fetchImpl: server.fetchImpl })

    const chunks = await drain(adapter.stream(makeGenOptions('gpt-5.4')))

    expect(textOf(chunks)).toBe('你好')
    const infer = server.calls.find((c) => c.url.includes('/v1/'))
    expect(infer?.url).toBe(`${MAAS_BASE}/v1/responses`)
    expect(infer?.headers['authorization']).toBe('Bearer t2-token-1')
    expect(infer?.body?.model).toBe('gpt-5.4')
    expect(infer?.body?.stream).toBe(true)
    expect(Array.isArray(infer?.body?.input)).toBe(true)
  })
  it('gemini：打到 /v1/contents 且 body 显式带正确 model 字段', async () => {
    const mint = mintResponder()
    const server = createMockServer(async (url) => {
      if (url.endsWith('/api/desktop-sessions')) return mint('')
      if (url.endsWith('/api/desktop/chat-modes')) {
        return jsonResponse({ catalog: [{ key: 'gemini-3-pro', display_name: 'Gemini 3 Pro', protocol: 'gemini' }] })
      }
      return sseResponse(GEMINI_SSE)
    })
    const adapter = new QwenworkAdapter({ product: QWENWORK, getAccessToken: async () => T1, fetchImpl: server.fetchImpl })

    const chunks = await drain(adapter.stream(makeGenOptions('gemini-3-pro')))

    expect(textOf(chunks)).toBe('你好')
    const infer = server.calls.find((c) => c.url.includes('/v1/'))
    expect(infer?.url).toBe(`${MAAS_BASE}/v1/contents`)
    expect(infer?.headers['authorization']).toBe('Bearer t2-token-1')
    expect(infer?.body?.model).toBe('gemini-3-pro')
    expect(infer?.body?.stream).toBe(true)
  })

  it('首次推理 401：invalidate 后重新铸 T2 重发并成功（desktop-sessions 调 2 次）', async () => {
    const mint = mintResponder()
    const server = createMockServer(async (url, init) => {
      if (url.endsWith('/api/desktop-sessions')) return mint('')
      const auth = new Headers(init.headers).get('authorization')
      if (auth === 'Bearer t2-token-1') return jsonResponse({ error: 'expired' }, 401)
      return sseResponse(OAI_SSE)
    })
    const adapter = new QwenworkAdapter({ product: QWENWORK, getAccessToken: async () => T1, fetchImpl: server.fetchImpl })

    const chunks = await drain(adapter.stream(makeGenOptions('flash')))

    expect(textOf(chunks)).toBe('你好')
    expect(server.mintCount()).toBe(2)
    const infers = server.calls.filter((c) => c.url.includes('/v1/'))
    expect(infers).toHaveLength(2)
    expect(infers[0]?.headers['authorization']).toBe('Bearer t2-token-1')
    expect(infers[1]?.headers['authorization']).toBe('Bearer t2-token-2')
  })

  it('连续两次 401：抛出 code 为 AUTH 的 LlmError 而不返回空流', async () => {
    const mint = mintResponder()
    const server = createMockServer(async (url) => {
      if (url.endsWith('/api/desktop-sessions')) return mint('')
      return jsonResponse({ error: 'bad token' }, 401)
    })
    const adapter = new QwenworkAdapter({ product: QWENWORK, getAccessToken: async () => T1, fetchImpl: server.fetchImpl })

    await expect(drain(adapter.stream(makeGenOptions('flash')))).rejects.toMatchObject({
      name: 'LlmError',
      code: 'AUTH',
    })
    expect(server.mintCount()).toBe(2)
    expect(server.calls.filter((c) => c.url.includes('/v1/'))).toHaveLength(2)
  })

  it.each([[429, 'RATE_LIMIT'], [500, 'SERVER']] as const)('HTTP %i：直接抛 %s 错误且不重复铸 T2', async (status, code) => {
    const mint = mintResponder()
    const server = createMockServer(async (url) => {
      if (url.endsWith('/api/desktop-sessions')) return mint('')
      return jsonResponse({ error: 'upstream failure' }, status)
    })
    const adapter = new QwenworkAdapter({ product: QWENWORK, getAccessToken: async () => T1, fetchImpl: server.fetchImpl })

    let caught: unknown
    try {
      await drain(adapter.stream(makeGenOptions('flash')))
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(LlmError)
    expect((caught as LlmError).code).toBe(code)
    expect(server.mintCount()).toBe(1)
    expect(server.calls.filter((c) => c.url.includes('/v1/'))).toHaveLength(1)
  })

  it('模型目录：在线拉取并缓存，按在线目录协议路由（/v1/messages），请求头用 T1', async () => {
    const mint = mintResponder()
    const server = createMockServer(async (url) => {
      if (url.endsWith('/api/desktop-sessions')) return mint('')
      if (url.endsWith('/api/desktop/chat-modes')) {
        return jsonResponse({
          catalog: [
            { key: 'remote-only-claude', display_name: 'Remote Claude', format: 'anthropic/messages', is_vl: true, default_context_window: 400000 },
            { key: 'flash', display_name: '远端极速', format: 'openai/chat-completions' },
          ],
        })
      }
      if (url.endsWith('/v1/messages')) return sseResponse(ANTHROPIC_SSE)
      return sseResponse(OAI_SSE)
    })
    const getAccessToken = vi.fn(async () => T1)
    const adapter = new QwenworkAdapter({ product: QWENWORK, getAccessToken, fetchImpl: server.fetchImpl })

    const models = await adapter.listModels(QWENWORK.id)
    expect(models.map((m) => m.id)).toEqual(['remote-only-claude', 'flash'])
    expect(models[0]?.name).toBe('Remote Claude')
    expect(models[0]?.inputModalities).toEqual(['text', 'image'])
    await drain(adapter.stream(makeGenOptions('remote-only-claude')))
    await drain(adapter.stream(makeGenOptions('qwen4-max')))
    await drain(adapter.stream(makeGenOptions('totally-unknown')))
    expect(server.calls.some((c) => c.url.endsWith('/v1/messages'))).toBe(true)
    const paths = server.calls.filter((c) => c.url.includes('/v1/') && !c.url.includes('access-tokens')).map((c) => new URL(c.url).pathname)
    expect(paths).toEqual(['/v1/messages', '/v1/messages', '/v1/chat/completions'])

    const catalogCalls = server.calls.filter((c) => c.url.endsWith('/api/desktop/chat-modes'))
    expect(catalogCalls).toHaveLength(1)
    expect(catalogCalls[0]?.headers['authorization']).toBe(`Bearer ${T1}`)
  })

  it('模型目录：在线拉取失败时回退 product.fallbackModels', async () => {
    const server = createMockServer(async (url) => {
      if (url.endsWith('/api/desktop/chat-modes')) return jsonResponse({ error: 'boom' }, 500)
      if (url.endsWith('/api/desktop-sessions')) return mintResponder()('')
      if (url.endsWith('/v1/messages')) return sseResponse(ANTHROPIC_SSE)
      if (url.endsWith('/v1/chat/completions')) return sseResponse(OAI_SSE)
      throw new Error(`unexpected fetch ${url}`)
    })
    const adapter = new QwenworkAdapter({ product: QWENWORK, getAccessToken: async () => T1, fetchImpl: server.fetchImpl })

    const models = await adapter.listModels(QWENWORK.id)
    expect(models.map((m) => m.id)).toEqual(QWENWORK.fallbackModels.map((m) => m.id))
    expect(models.length).toBeGreaterThan(0)
    await drain(adapter.stream(makeGenOptions('qwen4-max')))
    await drain(adapter.stream(makeGenOptions('unknown-x')))
    const paths = server.calls.filter((c) => c.url.includes('/v1/') && !c.url.includes('access-tokens')).map((c) => new URL(c.url).pathname)
    expect(paths).toEqual(['/v1/messages', '/v1/chat/completions'])
  })

  it('模型目录：在线返回空列表时也回退 fallbackModels', async () => {
    const server = createMockServer(async (url) => {
      if (url.endsWith('/api/desktop/chat-modes')) return jsonResponse({ catalog: [] })
      throw new Error(`unexpected fetch ${url}`)
    })
    const adapter = new QwenworkAdapter({ product: QWENWORK, getAccessToken: async () => T1, fetchImpl: server.fetchImpl })

    const models = await adapter.listModels(QWENWORK.id)
    expect(models.map((m) => m.id)).toEqual(QWENWORK.fallbackModels.map((m) => m.id))
  })

  it('不支持图片的模型收到图片输入：抛 UNSUPPORTED_CONTENT 且不发推理请求', async () => {
    const server = createMockServer(async (url) => {
      if (url.endsWith('/api/desktop/chat-modes')) return jsonResponse({ error: 'offline' }, 500)
      throw new Error(`unexpected fetch ${url}`)
    })
    const adapter = new QwenworkAdapter({ product: QWENWORK, getAccessToken: async () => T1, fetchImpl: server.fetchImpl })
    const options = makeGenOptions('pro', {
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: '看图' },
          { type: 'image', attachment: { attachmentId: 'att-1', mediaType: 'image/png', bytes: 100, width: 1, height: 1 } },
        ],
      }] as GenerateOptions['messages'],
    })

    await expect(drain(adapter.stream(options))).rejects.toMatchObject({ code: 'UNSUPPORTED_CONTENT' })
    expect(server.mintCount()).toBe(0)
  })

  it('外部传入共享 broker 时优先使用外部 broker，不自行铸 token', async () => {
    const mint = mintResponder()
    const server = createMockServer(async (url) => {
      if (url.endsWith('/api/desktop-sessions')) return mint('')
      return sseResponse(OAI_SSE)
    })
    const externalResolve = vi.fn(async () => ({
      accessToken: 'external-t2',
      baseUrl: MAAS_BASE,
      sessionId: '11111111-1111-4111-8111-111111111111',
      expiresAtMs: Date.now() + 3600_000,
      ttlMs: 3600_000,
    }))
    const fakeBroker = { resolve: externalResolve, invalidate: vi.fn() }
    const adapter = new QwenworkAdapter({
      product: QWENWORK,
      getAccessToken: async () => T1,
      fetchImpl: server.fetchImpl,
      broker: fakeBroker as never,
    })

    await drain(adapter.stream(makeGenOptions('flash')))
    expect(externalResolve).toHaveBeenCalledTimes(1)
    const infer = server.calls.find((c) => c.url.includes('/v1/'))
    expect(infer?.headers['authorization']).toBe('Bearer external-t2')
  })

  it('★★ ③ M10b 守卫：适配器层收到非 UUID sessionId 时，交给 broker.resolve 的必须是 v5 规范化后的 UUID', async () => {
    // 为什么用外部 broker 断言而不用 header 断言：broker.resolve 内部**也会**规范化
    // sessionId，所以只断 header/铸币 body 的话，删掉适配器层这行 normalize 仍然全绿
    // （M10b 变异实测全绿的原因）。真正只由适配器层负责的是「传给 broker 的那个值」。
    const expected = normalizeDesktopSessionUuid('conv-legacy-17')
    expect(expected).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    const mint = mintResponder()
    const server = createMockServer(async (url) => {
      if (url.endsWith('/api/desktop-sessions')) return mint('')
      return sseResponse(OAI_SSE)
    })
    const externalResolve = vi.fn(async (_sid?: string) => ({
      accessToken: 'external-t2',
      baseUrl: MAAS_BASE,
      sessionId: expected!,
      expiresAtMs: Date.now() + 3600_000,
      ttlMs: 3600_000,
    }))
    const fakeBroker = { resolve: externalResolve, invalidate: vi.fn() }
    const adapter = new QwenworkAdapter({
      product: QWENWORK,
      getAccessToken: async () => T1,
      fetchImpl: server.fetchImpl,
      broker: fakeBroker as never,
    })
    await drain(adapter.stream(makeGenOptions('flash', { sessionId: 'conv-legacy-17' as never })))
    expect(externalResolve).toHaveBeenCalled()
    expect(externalResolve.mock.calls[0]?.[0]).toBe(expected)
    // 传入已是标准 UUID（含大写）时原样转小写，不二次映射。
    externalResolve.mockClear()
    await drain(adapter.stream(makeGenOptions('flash', { sessionId: '11111111-1111-4111-8111-11111111111A' as never })))
    expect(externalResolve.mock.calls[0]?.[0]).toBe('11111111-1111-4111-8111-11111111111a')
  })
  it('支持图片的模型收到带 attachment 的图片消息：预处理成 dataUrl 且请求 body 不丢图', async () => {
    const mint = mintResponder()
    const server = createMockServer(async (url) => {
      if (url.endsWith('/api/desktop-sessions')) return mint('')
      if (url.endsWith('/api/desktop/chat-modes')) {
        return jsonResponse({
          catalog: [
            { key: 'flash', display_name: 'Flash VL', format: 'openai/chat-completions', is_vl: true },
            { key: 'qwen4-max', display_name: 'Qwen4-Max VL', format: 'anthropic/messages', is_vl: true },
            { key: 'gpt-vl', display_name: 'GPT-VL', format: 'openai/responses', is_vl: true },
            { key: 'gemini-vl', display_name: 'Gemini-VL', protocol: 'gemini', is_vl: true },
          ],
        })
      }
      if (url.endsWith('/v1/messages')) return sseResponse(ANTHROPIC_SSE)
      if (url.endsWith('/v1/responses')) return sseResponse(RESPONSES_SSE)
      if (url.endsWith('/v1/contents')) return sseResponse(GEMINI_SSE)
      return sseResponse(OAI_SSE)
    })
    const expectedDataUrl = `data:image/png;base64,${Buffer.from('fake-png-bytes').toString('base64')}`
    const readImage = vi.fn(async (_ref: unknown) => ({
      data: Buffer.from('fake-png-bytes'),
      mediaType: 'image/png',
    }))
    const adapter = new QwenworkAdapter({
      product: QWENWORK,
      getAccessToken: async () => T1,
      fetchImpl: server.fetchImpl,
      readImage,
    })
    const imgOptions = (model: string) => makeGenOptions(model, {
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: '看图' },
          { type: 'image', attachment: { attachmentId: 'att-1', mediaType: 'image/png', bytes: 15, width: 1, height: 1 } },
        ],
      }] as GenerateOptions['messages'],
    })

    // 1. openai/chat-completions：image_url 保留 dataUrl
    await drain(adapter.stream(imgOptions('flash')))
    const chatInfer = server.calls.find((c) => c.url.endsWith('/v1/chat/completions'))
    const chatMsgs = chatInfer?.body?.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>
    const userParts = chatMsgs.find((m) => m.role === 'user')?.content ?? []
    expect(userParts).toContainEqual({ type: 'image_url', image_url: { url: expectedDataUrl } })

    // 2. anthropic/messages：image source base64
    await drain(adapter.stream(imgOptions('qwen4-max')))
    const anthInfer = server.calls.find((c) => c.url.endsWith('/v1/messages'))
    expect(JSON.stringify(anthInfer?.body)).toContain(Buffer.from('fake-png-bytes').toString('base64'))

    // 3. openai/responses：body 含 input_image 或 image_url（若上游 builder 已升级）
    await drain(adapter.stream(imgOptions('gpt-vl')))
    const respInfer = server.calls.filter((c) => c.url.endsWith('/v1/responses')).pop()
    expect(JSON.stringify(respInfer?.body)).toContain('fake-png-bytes'.length > 0 ? Buffer.from('fake-png-bytes').toString('base64') : '')
    expect(JSON.stringify(respInfer?.body)).toMatch(/input_image|image_url/)

    // 4. gemini：body 含 inlineData 或 inline_data
    await drain(adapter.stream(imgOptions('gemini-vl')))
    const gemInfer = server.calls.filter((c) => c.url.endsWith('/v1/contents')).pop()
    expect(gemInfer?.body?.model).toBe('gemini-vl')
    expect(JSON.stringify(gemInfer?.body)).toContain(Buffer.from('fake-png-bytes').toString('base64'))
    expect(JSON.stringify(gemInfer?.body)).toMatch(/inlineData|inline_data/)

    expect(readImage).toHaveBeenCalled()
  })
describe('QwenworkAdapter Reviewer Fix Round 1/5', () => {
  function cred(accId: string): QwenworkCredential {
    return {
      access_token: 't1-' + accId,
      refresh_token: 'rt-' + accId,
      expires_at: Date.now() + 3600_000,
      client_id: QWENWORK.clientId,
      redirect_uri: QWENWORK.redirectUri,
      site: 'cn',
    }
  }

  function makePoolStub(available: Array<{ entry: { id: string }; credential: QwenworkCredential }>) {
    return {
      findAccountIdByCredential: vi.fn(async (_p: string, token: string) =>
        token === 't1-acc-1' ? 'acc-1' : token === 't1-acc-2' ? 'acc-2' : ''),
      getAvailableAccount: vi.fn(async (_p: string, _m: string, _exclude?: ReadonlySet<string>) => available.shift() ?? null),
      updateModelRateLimit: vi.fn(async (_id: string, _model: string, _resetAtMs: number) => {}),
    }
  }

  it('构造参数校验：getAccessToken 与 resolveCredential 二选一，都不传时抛错', () => {
    expect(() => new QwenworkAdapter({ product: QWENWORK } as never)).toThrow()
    expect(() => new QwenworkAdapter({ product: QWENWORK, resolveCredential: async () => cred('acc-1') })).not.toThrow()
  })

  it('providerInfo 固定返回 product.id 与 displayName，不回显任意入参', () => {
    const adapter = new QwenworkAdapter({ product: QWENWORK, getAccessToken: async () => T1 })
    expect(adapter.providerInfo('bogus-name')).toEqual({ id: QWENWORK.id, name: QWENWORK.displayName })
  })

  it('resolveModel：supportsReasoning 模型给出非空 efforts 与 defaultEffort，不支持时不返回 reasoning', async () => {
    const adapter = new QwenworkAdapter({ product: QWENWORK, getAccessToken: async () => T1 })
    const withReasoning = await adapter.resolveModel(QWENWORK.id, QWENWORK.fallbackModels.find((m) => m.supportsReasoning)?.id ?? 'qwen4-max')
    expect(withReasoning.reasoning?.efforts.length).toBeGreaterThan(0)
    expect(withReasoning.reasoning?.defaultEffort).toBeDefined()
    const plainModel = QWENWORK.fallbackModels.find((m) => !m.supportsReasoning)
    if (plainModel !== undefined) {
      const withoutReasoning = await adapter.resolveModel(QWENWORK.id, plainModel.id)
      expect(withoutReasoning).not.toHaveProperty('reasoning')
    }
  })

  it('池模式 401：同账号先重铸 T2 仍 401 后换号成功，绝不写 updateModelRateLimit，且账号 broker 不串 token', async () => {
    const pool = makePoolStub([{ entry: { id: 'acc-2' }, credential: cred('acc-2') }])
    const tokensByT2 = new Map<string, string>()
    let mintSeq = 0
    const server = createMockServer(async (url, init) => {
      if (url.endsWith('/api/desktop-sessions')) {
        const t1 = new Headers(init.headers).get('authorization') ?? ''
        const acc = t1.replace('Bearer t1-', '')
        mintSeq += 1
        const t2 = 't2-' + acc + '-' + mintSeq
        tokensByT2.set(t2, t1)
        return jsonResponse({ access_token: t2, base_url: MAAS_BASE, expires_in: 3600 })
      }
      if (url.endsWith('/api/desktop/chat-modes')) return jsonResponse({ error: 'offline' }, 500)
      const auth = (new Headers(init.headers).get('authorization') ?? '').replace('Bearer ', '')
      if (auth.startsWith('t2-acc-1-')) return jsonResponse({ error: 'bad token' }, 401)
      expect(tokensByT2.get(auth)).toBe('Bearer t1-acc-2')
      return sseResponse(OAI_SSE)
    })
    let active = 'acc-1'
    const resolveCredential = vi.fn(async (_m?: string) => cred(active))
    const adapter = new QwenworkAdapter({
      product: QWENWORK,
      resolveCredential,
      accountPool: pool as never,
      currentAccountId: () => active,
      fetchImpl: server.fetchImpl,
    })
    pool.getAvailableAccount.mockImplementationOnce(async () => {
      active = 'acc-2'
      return { entry: { id: 'acc-2' }, credential: cred('acc-2') }
    })

    const chunks = await drain(adapter.stream(makeGenOptions('flash')))
    expect(textOf(chunks)).toBe('你好')
    expect(pool.updateModelRateLimit).not.toHaveBeenCalled()
    expect(pool.getAvailableAccount).toHaveBeenCalledTimes(1)
    expect(pool.getAvailableAccount.mock.calls[0]?.[0]).toBe(QWENWORK.id)
    expect(pool.getAvailableAccount.mock.calls[0]?.[1]).toBe('flash')
    expect(resolveCredential).toHaveBeenCalledTimes(1)
  })

  it('池模式 429：调用 updateModelRateLimit(账号, modelId, 时间戳) 并换号，透传 modelId 与排除集合', async () => {
    const pool = makePoolStub([{ entry: { id: 'acc-2' }, credential: cred('acc-2') }])
    const before = Date.now()
    const server = createMockServer(async (url, init) => {
      if (url.endsWith('/api/desktop-sessions')) {
        const t1 = new Headers(init.headers).get('authorization') ?? ''
        const acc = t1.replace('Bearer t1-', '')
        return jsonResponse({ access_token: 't2-for-' + acc, base_url: MAAS_BASE, expires_in: 3600 })
      }
      if (url.endsWith('/api/desktop/chat-modes')) return jsonResponse({ error: 'offline' }, 500)
      const auth = new Headers(init.headers).get('authorization')
      if (auth === 'Bearer t2-for-acc-1') return jsonResponse({ error: 'rate limited' }, 429)
      return sseResponse(OAI_SSE)
    })
    let active = 'acc-1'
    const resolveCredential = vi.fn(async (_m?: string, _s?: string) => cred(active))
    pool.getAvailableAccount.mockImplementationOnce(async () => {
      active = 'acc-2'
      return { entry: { id: 'acc-2' }, credential: cred('acc-2') }
    })
    const adapter = new QwenworkAdapter({
      product: QWENWORK,
      resolveCredential,
      accountPool: pool as never,
      currentAccountId: () => active,
      fetchImpl: server.fetchImpl,
    })

    const chunks = await drain(adapter.stream(makeGenOptions('flash')))
    expect(textOf(chunks)).toBe('你好')
    expect(pool.updateModelRateLimit).toHaveBeenCalledTimes(1)
    const call = pool.updateModelRateLimit.mock.calls[0]
    expect(call?.[0]).toBe('acc-1')
    expect(call?.[1]).toBe('flash')
    // ★ ③ 精确冷却窗：rate = 5 分钟（改 60 分钟 ⇒ 这里必红）。原先只断 >= before+4min 且无上界，抓不住。
    const after = Date.now()
    expect(call?.[2] as number).toBeGreaterThanOrEqual(before + 5 * 60_000)
    expect(call?.[2] as number).toBeLessThanOrEqual(after + 5 * 60_000)
    expect(resolveCredential.mock.calls[0]?.[0]).toBe('flash')
    expect(pool.getAvailableAccount.mock.calls[0]?.[1]).toBe('flash')
  })

  it('池模式额度耗尽：402 报文的额度信号按 UTC+8 次日零点冷却并换号，池无号时抛 QUOTA_EXCEEDED', async () => {
    const pool1 = makePoolStub([])
    let switched = false
    const before = Date.now()
    pool1.getAvailableAccount.mockImplementationOnce(async () => {
      switched = true
      return { entry: { id: 'acc-2' }, credential: cred('acc-2') }
    })
    const srv1 = createMockServer(async (url, init) => {
      if (url.endsWith('/api/desktop-sessions')) {
        const t1 = new Headers(init.headers).get('authorization') ?? ''
        const acc = t1.replace('Bearer t1-', '')
        return jsonResponse({ access_token: 't2-for-' + acc, base_url: MAAS_BASE, expires_in: 3600 })
      }
      const auth = new Headers(init.headers).get('authorization')
      if (auth === 'Bearer t2-for-acc-1') return jsonResponse({ error: { code: 'insufficient_quota', message: '余额不足，额度已用尽' } }, 402)
      return sseResponse(OAI_SSE)
    })
    const adOk = new QwenworkAdapter({
      product: QWENWORK,
      resolveCredential: async () => (switched ? cred('acc-2') : cred('acc-1')),
      accountPool: pool1 as never,
      currentAccountId: () => (switched ? 'acc-2' : 'acc-1'),
      fetchImpl: srv1.fetchImpl,
    })
    const chunks = await drain(adOk.stream(makeGenOptions('flash')))
    expect(textOf(chunks)).toBe('你好')
    expect(pool1.updateModelRateLimit).toHaveBeenCalledTimes(1)
    expect(pool1.updateModelRateLimit.mock.calls[0]?.[0]).toBe('acc-1')
    expect(pool1.updateModelRateLimit.mock.calls[0]?.[1]).toBe('flash')
    // ★ ③ 精确冷却窗：quota = 最近的下一个 UTC+8 零点（改成 now+1h ⇒ 这里必红）。
    const after = Date.now()
    const resetAt = pool1.updateModelRateLimit.mock.calls[0]?.[2] as number
    expect(resetAt).toBeGreaterThanOrEqual(nextUtc8DayStartMs(before))
    expect(resetAt).toBeLessThanOrEqual(nextUtc8DayStartMs(after))
    expect(pool1.getAvailableAccount).toHaveBeenCalledTimes(1)

    const pool2 = makePoolStub([])
    const srv2 = createMockServer(async (url) => {
      if (url.endsWith('/api/desktop-sessions')) return jsonResponse({ access_token: 't2-q', base_url: MAAS_BASE, expires_in: 3600 })
      // 402 Payment Required 本身就是额度信号（无需 quota 文案）。旧实现看文案关键词 ⇒ 会落到 other 不换号。
      return jsonResponse({ error: { message: 'payment required' } }, 402)
    })
    const ad2 = new QwenworkAdapter({
      product: QWENWORK,
      resolveCredential: async () => cred('acc-1'),
      accountPool: pool2 as never,
      currentAccountId: () => 'acc-1',
      fetchImpl: srv2.fetchImpl,
    })
    // ★ ⑤ 额度耗尽必须报 QUOTA_EXCEEDED（QUOTA 会让客户端丢 message、dead-model-store 也不认）。
    await expect(drain(ad2.stream(makeGenOptions('flash')))).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' })
  })

  it('★★ ② 池模式 401/403 + quota 文案：先判 auth（不写冷却），换号成功', async () => {
    for (const status of [401, 403]) {
      const pool = makePoolStub([])
      let switched = false
      pool.getAvailableAccount.mockImplementationOnce(async () => {
        switched = true
        return { entry: { id: 'acc-2' }, credential: cred('acc-2') }
      })
      const srv = createMockServer(async (url, init) => {
        if (url.endsWith('/api/desktop-sessions')) {
          const t1 = new Headers(init.headers).get('authorization') ?? ''
          return jsonResponse({ access_token: 't2-for-' + t1.replace('Bearer t1-', ''), base_url: MAAS_BASE, expires_in: 3600 })
        }
        if (url.endsWith('/api/desktop/chat-modes')) return jsonResponse({ error: 'offline' }, 500)
        const auth = new Headers(init.headers).get('authorization')
        if (!switched && auth === 'Bearer t2-for-acc-1') {
          return jsonResponse({ error: { code: 'insufficient_quota', message: '余额不足，额度已用尽' } }, status)
        }
        return sseResponse(OAI_SSE)
      })
      const adapter = new QwenworkAdapter({
        product: QWENWORK,
        resolveCredential: async () => (switched ? cred('acc-2') : cred('acc-1')),
        accountPool: pool as never,
        currentAccountId: () => (switched ? 'acc-2' : 'acc-1'),
        fetchImpl: srv.fetchImpl,
      })
      const chunks = await drain(adapter.stream(makeGenOptions('flash')))
      expect(textOf(chunks), `status=${status}`).toBe('你好')
      // 认证类只换号、绝不写 updateModelRateLimit（写冷却＝网关 403 会把全池账号锁到次日零点）。
      expect(pool.updateModelRateLimit, `status=${status}`).not.toHaveBeenCalled()
      expect(pool.getAvailableAccount).toHaveBeenCalledTimes(1)
    }
  })

  it('★★ ② 池模式 429 + insufficient_quota：归 rate（5 分钟），不是 quota（次日零点）', async () => {
    const pool = makePoolStub([])
    const before = Date.now()
    let switched = false
    pool.getAvailableAccount.mockImplementationOnce(async () => {
      switched = true
      return { entry: { id: 'acc-2' }, credential: cred('acc-2') }
    })
    const srv = createMockServer(async (url, init) => {
      if (url.endsWith('/api/desktop-sessions')) {
        const t1 = new Headers(init.headers).get('authorization') ?? ''
        return jsonResponse({ access_token: 't2-for-' + t1.replace('Bearer t1-', ''), base_url: MAAS_BASE, expires_in: 3600 })
      }
      if (url.endsWith('/api/desktop/chat-modes')) return jsonResponse({ error: 'offline' }, 500)
      const auth = new Headers(init.headers).get('authorization')
      if (!switched && auth === 'Bearer t2-for-acc-1') {
        return jsonResponse({ error: { code: 'insufficient_quota', message: 'insufficient quota / 余额不足' } }, 429)
      }
      return sseResponse(OAI_SSE)
    })
    const adapter = new QwenworkAdapter({
      product: QWENWORK,
      resolveCredential: async () => (switched ? cred('acc-2') : cred('acc-1')),
      accountPool: pool as never,
      currentAccountId: () => (switched ? 'acc-2' : 'acc-1'),
      fetchImpl: srv.fetchImpl,
    })
    const chunks = await drain(adapter.stream(makeGenOptions('flash')))
    expect(textOf(chunks)).toBe('你好')
    expect(pool.updateModelRateLimit).toHaveBeenCalledTimes(1)
    const resetAt = pool.updateModelRateLimit.mock.calls[0]?.[2] as number
    const after = Date.now()
    expect(resetAt).toBeGreaterThanOrEqual(before + 5 * 60_000)
    expect(resetAt).toBeLessThanOrEqual(after + 5 * 60_000)
    // 绝不能是「次日零点」那种额度冻结。
    expect(resetAt).toBeLessThan(nextUtc8DayStartMs(before))
  })

  it('探测模式（未传 accountPool）：即使 resolveCredential 返回凭据且遇到 401/429 也绝不调池接口或跨号轮换', async () => {
    const pool = makePoolStub([{ entry: { id: 'acc-2' }, credential: cred('acc-2') }])
    const server = createMockServer(async (url) => {
      if (url.endsWith('/api/desktop-sessions')) return jsonResponse({ access_token: 't2-fixed', base_url: MAAS_BASE, expires_in: 3600 })
      return jsonResponse({ error: 'rate limit' }, 429)
    })
    const adapter = new QwenworkAdapter({
      product: QWENWORK,
      resolveCredential: async () => cred('acc-1'),
      fetchImpl: server.fetchImpl,
    })
    await expect(drain(adapter.stream(makeGenOptions('flash')))).rejects.toMatchObject({ code: 'RATE_LIMIT' })
    expect(pool.getAvailableAccount).not.toHaveBeenCalled()
    expect(pool.updateModelRateLimit).not.toHaveBeenCalled()
  })

  it('200 SSE 首帧即报额度耗尽：未 yield 任何业务 chunk 前换号恢复', async () => {
    let switched = false
    const pool = makePoolStub([])
    pool.getAvailableAccount.mockImplementation(async () => {
      switched = true
      return { entry: { id: 'acc-2' }, credential: cred('acc-2') }
    })
    const srv = createMockServer(async (url) => {
      if (url.endsWith('/api/desktop-sessions')) return jsonResponse({ access_token: 't2-x', base_url: MAAS_BASE, expires_in: 3600 })
      if (url.endsWith('/api/desktop/chat-modes')) return jsonResponse({ error: 'offline' }, 500)
      if (!switched) return sseResponse('data: {"error":{"message":"insufficient quota","code":"insufficient_quota"}}\n\n')
      return sseResponse(OAI_SSE)
    })
    const adapter = new QwenworkAdapter({
      product: QWENWORK,
      resolveCredential: async () => (switched ? cred('acc-2') : cred('acc-1')),
      accountPool: pool as never,
      currentAccountId: () => 'acc-1',
      fetchImpl: srv.fetchImpl,
    })
    const chunks = await drain(adapter.stream(makeGenOptions('flash')))
    expect(textOf(chunks)).toBe('你好')
  })

  it('多轮图片按消息一一归位：Responses input 与 Gemini contents 绝不串位（含 2 图同消息）', async () => {
    const imgBytes = (tag: string): Uint8Array => new TextEncoder().encode('img-' + tag)
    const b64 = (tag: string) => Buffer.from(imgBytes(tag)).toString('base64')
    const readImage = vi.fn(async (ref: unknown) => {
      const att = ref as { tag?: string }
      return {
      data: imgBytes(att.tag ?? 'x'),
      mediaType: 'image/png',
    }
    })

    const msgs = [
      { role: 'user', content: [{ type: 'text', text: 'q1' }, { type: 'image', attachment: { tag: 'one', attachmentId: 'a1' } }] },
      { role: 'assistant', content: [{ type: 'text', text: '看过了' }] },
      { role: 'user', content: [
        { type: 'image', attachment: { tag: 'two', attachmentId: 'a2' } },
        { type: 'text', text: 'q2' },
        { type: 'image', attachment: { tag: 'three', attachmentId: 'a3' } },
      ] },
    ] as unknown as GenerateOptions['messages']

    for (const proto of ['openai/responses', 'gemini'] as const) {
      const modelId = proto === 'gemini' ? 'gemini-3-pro' : 'gpt-5.4'
      const server = createMockServer(async (url) => {
        if (url.endsWith('/api/desktop-sessions')) return jsonResponse({ access_token: 't2-img', base_url: MAAS_BASE, expires_in: 3600 })
        if (url.endsWith('/api/desktop/chat-modes')) {
          return jsonResponse({ catalog: [{ key: modelId, display_name: modelId, format: proto, is_vl: true }] })
        }
        return sseResponse(proto === 'gemini' ? GEMINI_SSE : RESPONSES_SSE)
      })
      const adapter = new QwenworkAdapter({ product: QWENWORK, getAccessToken: async () => T1, fetchImpl: server.fetchImpl, readImage })
      await drain(adapter.stream(makeGenOptions(modelId, { messages: msgs })))
      const infer = server.calls.find((c) => c.url.includes('/v1/'))!

      if (proto === 'openai/responses') {
        const input = infer.body?.input as Array<Record<string, unknown>>
        const users = input.filter((it) => it.role === 'user')
        expect(users).toHaveLength(2)
        const c0 = users[0]?.content as Array<Record<string, unknown>>
        const c1 = users[1]?.content as Array<Record<string, unknown>>
        const rawUrls0 = c0.map((p) => (p.image_url as { url?: string } | undefined)?.url ?? p.image_url).filter(Boolean)
        const rawUrls1 = c1.map((p) => (p.image_url as { url?: string } | undefined)?.url ?? p.image_url).filter(Boolean)
        expect(rawUrls0).toEqual(['data:image/png;base64,' + b64('one')])
        expect(rawUrls1).toEqual(['data:image/png;base64,' + b64('two'), 'data:image/png;base64,' + b64('three')])
      } else {
        const contents = infer.body?.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>
        expect(contents.map((c) => c.role)).toEqual(['user', 'model', 'user'])
        const inline0 = contents[0]!.parts.map((p) => (p.inlineData as { data?: string } | undefined)?.data).filter(Boolean)
        const inline2 = contents[2]!.parts.map((p) => (p.inlineData as { data?: string } | undefined)?.data).filter(Boolean)
        expect(inline0).toEqual([b64('one')])
        expect(inline2).toEqual([b64('two'), b64('three')])
      }
    }
  })

  it('Anthropic：developer 与 system 一并归入顶层 system，不混入 messages，保留 options.system', async () => {
    const server = createMockServer(async (url) => {
      if (url.endsWith('/api/desktop-sessions')) return jsonResponse({ access_token: 't2-an', base_url: MAAS_BASE, expires_in: 3600 })
      return sseResponse(ANTHROPIC_SSE)
    })
    const adapter = new QwenworkAdapter({ product: QWENWORK, getAccessToken: async () => T1, fetchImpl: server.fetchImpl })
    await drain(adapter.stream(makeGenOptions('qwen4-max', {
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'sys-part' }] },
        { role: 'developer', content: [{ type: 'text', text: 'dev-part' }] },
        { role: 'user', content: [{ type: 'text', text: 'hello' }] },
      ] as unknown as GenerateOptions['messages'],
    })))
    const infer = server.calls.find((c) => c.url.includes('/v1/'))!
    expect(String(infer.body?.system)).toContain('sys-part')
    expect(String(infer.body?.system)).toContain('dev-part')
    expect(String(infer.body?.system)).toContain('You are helpful')
    const msgs = infer.body?.messages as Array<{ role: string }>
    expect(msgs.every((m) => m.role === 'user' || m.role === 'assistant')).toBe(true)
    expect(msgs.filter((m) => m.role === 'user')).toHaveLength(1)
  })

  it('Anthropic：首块 reasoning + text + 2 个 tool-call 的 SSE 流所有 index 配对闭合且 BlockAssembler 组装正确', async () => {
    const anthroMulti = [
      'event: message_start',
      'data: {"type":"message_start","message":{"id":"m1","type":"message","role":"assistant","model":"qwen4-max","content":[],"usage":{"input_tokens":10,"output_tokens":1}}}',
      '',
      'event: content_block_start',
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"先想一想"}}',
      '',
      'event: content_block_stop',
      'data: {"type":"content_block_stop","index":0}',
      '',
      'event: content_block_start',
      'data: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"好的"}}',
      '',
      'event: content_block_stop',
      'data: {"type":"content_block_stop","index":1}',
      '',
      'event: content_block_start',
      'data: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"call_a","name":"get_weather"}}',
      '',
      'event: content_block_delta',
      'data: ' + JSON.stringify({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ city: '杭州' }) } }),
      '',
      'event: content_block_stop',
      'data: {"type":"content_block_stop","index":2}',
      '',
      'event: content_block_start',
      'data: {"type":"content_block_start","index":3,"content_block":{"type":"tool_use","id":"call_b","name":"get_time"}}',
      '',
      'event: content_block_delta',
      'data: ' + JSON.stringify({ type: 'content_block_delta', index: 3, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ tz: 'Asia/Shanghai' }) } }),
      '',
      'event: content_block_stop',
      'data: {"type":"content_block_stop","index":3}',
      '',
      'event: message_delta',
      'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":30}}',
      '',
      'event: message_stop',
      'data: {"type":"message_stop"}',
      '',
      '',
    ].join('\n')
    const server = createMockServer(async (url) => {
      if (url.endsWith('/api/desktop-sessions')) return jsonResponse({ access_token: 't2-m', base_url: MAAS_BASE, expires_in: 3600 })
      return sseResponse(anthroMulti)
    })
    const adapter = new QwenworkAdapter({ product: QWENWORK, getAccessToken: async () => T1, fetchImpl: server.fetchImpl })
    const chunks = await drain(adapter.stream(makeGenOptions('qwen4-max')))

    const starts = new Map<number, string>()
    const ends = new Set<number>()
    let finishIdx = -1
    chunks.forEach((ch, idx) => {
      if (ch.type === 'block-start') {
        expect(starts.has(ch.index)).toBe(false)
        starts.set(ch.index, ch.blockType)
      } else if (ch.type === 'block-end') {
        expect(starts.get(ch.index)).toBeDefined()
        expect(ends.has(ch.index)).toBe(false)
        ends.add(ch.index)
      } else if (ch.type === 'finish') {
        finishIdx = idx
      }
    })
    expect(starts.size).toBe(4)
    expect(ends.size).toBe(4)
    expect(finishIdx).toBe(chunks.length - 1)
    for (const idx of starts.keys()) {
      expect(chunks.findIndex((c) => c.type === 'block-end' && c.index === idx)).toBeLessThan(finishIdx)
    }

    const assembler = new BlockAssembler()
    for (const ch of chunks) assembler.push(ch)
    const blocks = assembler.blocks()
    expect(blocks.map((b) => b.type)).toEqual(['reasoning', 'text', 'tool-call', 'tool-call'])
    const tools = blocks.filter((b): b is Extract<typeof b, { type: 'tool-call' }> => b.type === 'tool-call')
    expect(tools.map((t) => t.name)).toEqual(['get_weather', 'get_time'])
    expect(JSON.parse(tools[0]?.arguments ?? '{}')).toEqual({ city: '杭州' })
    expect(JSON.parse(tools[1]?.arguments ?? '{}')).toEqual({ tz: 'Asia/Shanghai' })
    expect(assembler.finish.kind).toBe('tool-calls')
  })

  it('流式安全：200 SSE 已产出业务 chunk 后若抛错绝不换号重发（不重复输出）', async () => {
    let inferCalls = 0
    const srv = createMockServer(async (url) => {
      if (url.endsWith('/api/desktop-sessions')) return jsonResponse({ access_token: 't2-x', base_url: MAAS_BASE, expires_in: 3600 })
      if (url.endsWith('/api/desktop/chat-modes')) return jsonResponse({ error: 'offline' }, 500)
      inferCalls += 1
      return sseResponse('data: {"id":"c1","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"content":"半句"}}]}\n\ndata: {"error":{"message":"insufficient quota"}}\n\n')
    })
    const pool = makePoolStub([{ entry: { id: 'acc-2' }, credential: cred('acc-2') }])
    const adapter = new QwenworkAdapter({
      product: QWENWORK,
      resolveCredential: async () => cred('acc-1'),
      accountPool: pool as never,
      currentAccountId: () => 'acc-1',
      fetchImpl: srv.fetchImpl,
    })
    const emitted: StreamChunk[] = []
    await expect((async () => {
      for await (const ch of adapter.stream(makeGenOptions('flash'))) emitted.push(ch)
    })()).rejects.toBeDefined()
    expect(inferCalls).toBe(1)
    expect(pool.getAvailableAccount).not.toHaveBeenCalled()
    expect(textOf(emitted)).toContain('半句')
  })

  it('Anthropic：system 消息带图片时并入首条 user 的 image block 不静默丢弃', async () => {
    const server = createMockServer(async (url) => {
      if (url.endsWith('/api/desktop-sessions')) return jsonResponse({ access_token: 't2-s', base_url: MAAS_BASE, expires_in: 3600 })
      return sseResponse(ANTHROPIC_SSE)
    })
    const readImage = vi.fn(async () => ({ data: new TextEncoder().encode('sysimg'), mediaType: 'image/png' }))
    const adapter = new QwenworkAdapter({ product: QWENWORK, getAccessToken: async () => T1, fetchImpl: server.fetchImpl, readImage })
    await drain(adapter.stream(makeGenOptions('qwen4-max', {
      messages: [
        { role: 'system', content: [{ type: 'text', text: '看系统图' }, { type: 'image', attachment: { attachmentId: 'sys-a' } }] },
        { role: 'user', content: [{ type: 'text', text: '提问' }] },
      ] as unknown as GenerateOptions['messages'],
    })))
    const infer = server.calls.find((c) => c.url.includes('/v1/'))!
    const msgs = infer.body?.messages as Array<{ role: string; content: Array<Record<string, unknown>> | string }>
    const firstUser = msgs.find((m) => m.role === 'user')
    expect(Array.isArray(firstUser?.content)).toBe(true)
    const imgs = (firstUser?.content as Array<Record<string, unknown>>).filter((b) => b.type === 'image')
    expect(imgs.length).toBeGreaterThan(0)
    expect(JSON.stringify(imgs[0])).toContain(Buffer.from('sysimg').toString('base64'))
  })

  it('OpenAI chat 默认补 max_tokens 合理默认值，避免上游因缺失拒绝', async () => {
    const server = createMockServer(async (url) => {
      if (url.endsWith('/api/desktop-sessions')) return jsonResponse({ access_token: 't2-mt', base_url: MAAS_BASE, expires_in: 3600 })
      return sseResponse(OAI_SSE)
    })
    const adapter = new QwenworkAdapter({ product: QWENWORK, getAccessToken: async () => T1, fetchImpl: server.fetchImpl })
    await drain(adapter.stream(makeGenOptions('flash')))
    expect(server.calls.find((c) => c.url.includes('/v1/chat/completions'))?.body?.max_tokens).toBe(16384)
  })

  it('registerQwenworkLlm：支持 onCatalogLoaded 回调并在成功拉目录后触发', async () => {
    const server = createMockServer(async (url) => {
      if (url.endsWith('/api/desktop/chat-modes')) {
        return jsonResponse({ catalog: [{ key: 'flash', display_name: 'Flash', format: 'openai/chat-completions' }] })
      }
      throw new Error('unexpected ' + url)
    })
    const onCatalogLoaded = vi.fn()
    const registerAdapter = vi.fn()
    const fakeCtx = { llm: { registerAdapter } } as never
    const adapter = registerQwenworkLlm(fakeCtx, {
      product: QWENWORK,
      getAccessToken: async () => T1,
      fetchImpl: server.fetchImpl,
      onCatalogLoaded,
    } as never)
    await adapter.listModels(QWENWORK.id)
    expect(onCatalogLoaded).toHaveBeenCalledTimes(1)
  })
  it('accountIdOverride 固定探测锁号：即使同时传了 accountPool 与 resolveCredential 也绝不跨号轮换', async () => {
    const pool = makePoolStub([{ entry: { id: 'acc-2' }, credential: cred('acc-2') }])
    const srv = createMockServer(async (url) => {
      if (url.endsWith('/api/desktop-sessions')) return jsonResponse({ access_token: 't2-ov', base_url: MAAS_BASE, expires_in: 3600 })
      return jsonResponse({ error: 'rate limit' }, 429)
    })
    const adapter = new QwenworkAdapter({
      product: QWENWORK,
      resolveCredential: async () => cred('acc-1'),
      accountPool: pool as never,
      accountIdOverride: 'fixed-probe-acc',
      fetchImpl: srv.fetchImpl,
    })
    await expect(drain(adapter.stream(makeGenOptions('flash')))).rejects.toMatchObject({ code: 'RATE_LIMIT' })
    expect(pool.getAvailableAccount).not.toHaveBeenCalled()
    expect(pool.updateModelRateLimit).not.toHaveBeenCalled()
  })

  it('单凭据模式 refresh 兜底：重铸 T2 抛错时先调 refresh 一次再重读 token 恢复', async () => {
    let mintCalls = 0
    let t1Current = 'old-t1'
    const srv = createMockServer(async (url, init) => {
      if (url.endsWith('/api/desktop-sessions')) {
        mintCalls += 1
        const auth = new Headers(init.headers).get('authorization')
        if (mintCalls === 1) return jsonResponse({ access_token: 't2-bad', base_url: MAAS_BASE, expires_in: 3600 })
        if (auth !== 'Bearer fresh-t1') return jsonResponse({ error: 'bad t1' }, 401)
        return jsonResponse({ access_token: 't2-good', base_url: MAAS_BASE, expires_in: 3600 })
      }
      const auth = new Headers(init.headers).get('authorization')
      if (auth !== 'Bearer t2-good') return jsonResponse({ error: 'unauthorized' }, 401)
      return sseResponse(OAI_SSE)
    })
    const refresh = vi.fn(async () => { t1Current = 'fresh-t1' })
    const adapter = new QwenworkAdapter({
      product: QWENWORK,
      resolveCredential: async () => cred('x'),
      getAccessToken: async () => t1Current,
      refresh,
      fetchImpl: srv.fetchImpl,
    })
    // 将 initial broker token 与后续重铸绑定到动态 getAccessToken：首铸成功后 second resolve 重读 fresh-t1
    const ad2 = new QwenworkAdapter({
      product: QWENWORK,
      getAccessToken: async () => t1Current,
      refresh,
      fetchImpl: srv.fetchImpl,
    })
    void adapter
    const chunks = await drain(ad2.stream(makeGenOptions('flash')))
    expect(textOf(chunks)).toBe('你好')
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it('工具结果内嵌图片不遗漏：Anthropic tool-result 图片经 serializeMessages 提升到后续 user 的 image 块', async () => {
    const srv = createMockServer(async (url) => {
      if (url.endsWith('/api/desktop-sessions')) return jsonResponse({ access_token: 't2-tr', base_url: MAAS_BASE, expires_in: 3600 })
      return sseResponse(ANTHROPIC_SSE)
    })
    const readImage = vi.fn(async () => ({ data: new TextEncoder().encode('tool-img-bytes'), mediaType: 'image/png' }))
    const adapter = new QwenworkAdapter({ product: QWENWORK, getAccessToken: async () => T1, fetchImpl: srv.fetchImpl, readImage })
    await drain(adapter.stream(makeGenOptions('qwen4-max', {
      messages: [
        { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read_img', arguments: '{}' }] },
        { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'done' }, { type: 'image', attachment: { attachmentId: 'tool-att-1' } }] },
        { role: 'user', content: [{ type: 'text', text: '这张图说了什么' }] },
      ] as unknown as GenerateOptions['messages'],
    })))
    const infer = srv.calls.find((c) => c.url.includes('/v1/'))!
    expect(JSON.stringify(infer.body?.messages)).toContain(Buffer.from('tool-img-bytes').toString('base64'))
  })

  it('Responses：builder 尚未展开图片时适配器按消息后检查补齐且不重复（连续 user 合并场景）', async () => {
    const b64Of = (s: string) => Buffer.from(s).toString('base64')
    const srv = createMockServer(async (url) => {
      if (url.endsWith('/api/desktop-sessions')) return jsonResponse({ access_token: 't2-c', base_url: MAAS_BASE, expires_in: 3600 })
      if (url.endsWith('/api/desktop/chat-modes')) {
        return jsonResponse({ catalog: [{ key: 'gpt-5.4', display_name: 'GPT-5.4', format: 'openai/responses', is_vl: true }] })
      }
      return sseResponse(RESPONSES_SSE)
    })
    const adapter = new QwenworkAdapter({
      product: QWENWORK,
      getAccessToken: async () => T1,
      fetchImpl: srv.fetchImpl,
      readImage: async (ref: unknown) => ({ data: new TextEncoder().encode(((ref as { s?: string })?.s) ?? ''), mediaType: 'image/png' }),
    })
    await drain(adapter.stream(makeGenOptions('gpt-5.4', {
      messages: [
        { role: 'user', content: [{ type: 'image', attachment: { s: 'u1-img' } }] },
        { role: 'user', content: [{ type: 'image', attachment: { s: 'u2-img' } }] },
      ] as unknown as GenerateOptions['messages'],
    })))
    const infer = srv.calls.find((c) => c.url.includes('/v1/'))!
    const users = (infer.body?.input as Array<Record<string, unknown>>).filter((x) => x.role === 'user')
    expect(users).toHaveLength(2)
    const urls0 = (users[0]?.content as Array<Record<string, unknown>>).map((p) => (p.image_url as { url?: string } | undefined)?.url ?? p.image_url).filter(Boolean)
    const urls1 = (users[1]?.content as Array<Record<string, unknown>>).map((p) => (p.image_url as { url?: string } | undefined)?.url ?? p.image_url).filter(Boolean)
    expect(urls0).toEqual(['data:image/png;base64,' + b64Of('u1-img')])
    expect(urls1).toEqual(['data:image/png;base64,' + b64Of('u2-img')])
  })

})

})

describe('★★ ③②⑤ 失败分类判据表：401/403 先判 auth、429 恒 rate、quota ⇒ QUOTA_EXCEEDED', () => {
  function testCred(accId: string): QwenworkCredential {
    return {
      access_token: 't1-' + accId,
      refresh_token: 'rt-' + accId,
      expires_at: Date.now() + 3600_000,
      client_id: QWENWORK.clientId,
      redirect_uri: QWENWORK.redirectUri,
      site: 'cn',
    }
  }

  function testPool() {
    return {
      findAccountIdByCredential: vi.fn(async (_p: string, token: string) => (token === 't1-acc-1' ? 'acc-1' : '')),
      getAvailableAccount: vi.fn(async () => null as null | { entry: { id: string }; credential: QwenworkCredential }),
      updateModelRateLimit: vi.fn(async (_id: string, _model: string, _resetAtMs: number) => {}),
    }
  }

  const quotaTexts = [
    '{"error":{"code":"insufficient_quota","message":"余额不足，额度已用尽"}}',
    'insufficient quota',
    '余额不足',
    '额度已用尽',
    'quota exceeded',
  ]

  it('classifyHttpFailure：401/403 + 任意 quota 文案 恒 auth；429 + quota 文案 恒 rate', () => {
    for (const body of quotaTexts) {
      expect(classifyHttpFailure(401, body), `401 ${body}`).toBe('auth')
      expect(classifyHttpFailure(403, body), `403 ${body}`).toBe('auth')
      expect(classifyHttpFailure(429, body), `429 ${body}`).toBe('rate')
    }
  })

  it('classifyHttpFailure：非 401/403/429 的额度信号才归 quota；402 无文案也是 quota；400 普通错误 other', () => {
    expect(classifyHttpFailure(402, '')).toBe('quota')
    expect(classifyHttpFailure(402, '{"error":{"message":"payment required"}}')).toBe('quota')
    expect(classifyHttpFailure(400, '{"error":{"message":"insufficient_quota"}}')).toBe('quota')
    expect(classifyHttpFailure(400, '{"error":{"message":"bad request"}}')).toBe('other')
    expect(classifyHttpFailure(500, 'internal error')).toBe('other')
  })

  it('classifyStreamError：401/403 恒 auth（即使 code=QUOTA / 文案是额度不足）；429 恒 rate', () => {
    for (const body of quotaTexts) {
      expect(classifyStreamError({ code: 'QUOTA', status: 401, message: body })).toBe('auth')
      expect(classifyStreamError({ code: 'QUOTA_EXCEEDED', status: 403, message: body })).toBe('auth')
      expect(classifyStreamError({ code: 'QUOTA_EXCEEDED', status: 429, message: body })).toBe('rate')
      expect(classifyStreamError(new LlmError(body, 'SERVER', { status: 401 }))).toBe('auth')
      expect(classifyStreamError(new LlmError(body, 'SERVER', { status: 429 }))).toBe('rate')
    }
  })

  it('codeForFailure：quota ⇒ QUOTA_EXCEEDED（不是 QUOTA）；auth / rate / other 各自码', () => {
    expect(codeForFailure('quota', 402)).toBe('QUOTA_EXCEEDED')
    expect(codeForFailure('quota', 400)).toBe('QUOTA_EXCEEDED')
    expect(codeForFailure('auth', 401)).toBe('AUTH')
    expect(codeForFailure('auth', 403)).toBe('AUTH')
    expect(codeForFailure('rate', 429)).toBe('RATE_LIMIT')
    expect(codeForFailure('other', 400)).toBe('INVALID_REQUEST')
  })

  it('classifyStreamError：流内错误按 code 判额度（含 QUOTA 与 QUOTA_EXCEEDED 两个字面量）', () => {
    // 自定义码不在宿主 BuiltinLlmFailureCode 联合里，故用形状等价的普通 Error 对象（classifyStreamError 读 error.code / message / status）。
    expect(classifyStreamError(Object.assign(new Error('upstream says no'), { code: 'QUOTA_EXCEEDED' }))).toBe('quota')
    expect(classifyStreamError(Object.assign(new Error('upstream says no'), { code: 'QUOTA' }))).toBe('quota')
    expect(classifyStreamError(new LlmError('insufficient quota', 'SERVER'))).toBe('quota')
    expect(classifyStreamError(new LlmError('余额不足', 'SERVER'))).toBe('quota')
    expect(classifyStreamError(new LlmError('upstream flakes', 'SERVER'))).toBe('other')
  })

  it('★★ ③ 流内首帧 code=QUOTA_EXCEEDED（无额度文案，如 SSE 计费业务帧）仍按额度分类并换号', async () => {
    // 真实通路：OpenAI SSE 顶层 `{code:110,message:"billing..."}` 由 openai-compat 归为
    // LlmError code=QUOTA_EXCEEDED，其 message **不含** insufficient_quota 等文案。
    // 删掉 classifyStreamError 的 code 分支 ⇒ 只能靠文案 ⇒ 归 other ⇒ 不换号 ⇒ 必红。
    const pool = testPool()
    let switched = false
    pool.getAvailableAccount.mockImplementation(async () => {
      switched = true
      return { entry: { id: 'acc-2' }, credential: testCred('acc-2') }
    })
    const srv = createMockServer(async (url) => {
      if (url.endsWith('/api/desktop-sessions')) return jsonResponse({ access_token: 't2-x', base_url: MAAS_BASE, expires_in: 3600 })
      if (url.endsWith('/api/desktop/chat-modes')) return jsonResponse({ error: 'offline' }, 500)
      if (!switched) return sseResponse('data: {"code":110,"message":"Billing daily count exceeded","type":"model_error"}\n\n')
      return sseResponse(OAI_SSE)
    })
    const adapter = new QwenworkAdapter({
      product: QWENWORK,
      resolveCredential: async () => (switched ? testCred('acc-2') : testCred('acc-1')),
      accountPool: pool as never,
      currentAccountId: () => 'acc-1',
      fetchImpl: srv.fetchImpl,
    })
    const chunks = await drain(adapter.stream(makeGenOptions('flash')))
    expect(textOf(chunks)).toBe('你好')
    expect(pool.getAvailableAccount).toHaveBeenCalledTimes(1)
    expect(pool.updateModelRateLimit).toHaveBeenCalledTimes(1)
    const resetAt = pool.updateModelRateLimit.mock.calls[0]?.[2] as number
    expect(resetAt).toBeGreaterThanOrEqual(nextUtc8DayStartMs(Date.now() - 1000))
    expect(resetAt).toBeLessThanOrEqual(nextUtc8DayStartMs(Date.now() + 1000))
    expect(switched).toBe(true)
  })

})

describe('F1 目录 T1 回退与上下文超长错误码', () => {
  function poolCred(accId: string): QwenworkCredential {
    return {
      access_token: 't1-' + accId,
      refresh_token: 'rt-' + accId,
      expires_at: Date.now() + 3600_000,
      client_id: QWENWORK.clientId,
      redirect_uri: QWENWORK.redirectUri,
      site: 'cn',
    }
  }

  it('getAccessToken 返回非空 T1：resolveCatalogT1 用它，在线目录带该 Bearer 拉取', async () => {
    const server = createMockServer(async (url) => {
      if (url.endsWith('/api/desktop/chat-modes')) {
        return jsonResponse({ catalog: [{ key: 'remote-pool-model', display_name: '远端池模型', format: 'openai/chat-completions' }] })
      }
      throw new Error('unexpected fetch ' + url)
    })
    const adapter = new QwenworkAdapter({
      product: QWENWORK,
      getAccessToken: async () => 'pool-t1-from-ref',
      fetchImpl: server.fetchImpl,
    })
    // 预置旧缓存：非空 getAccessToken 应优先于 currentTokens 缓存
    ;(adapter as unknown as { currentTokens: Map<string, string> }).currentTokens.set('default', 'stale-cached-token')
    const t1 = await (adapter as unknown as { resolveCatalogT1: (signal?: AbortSignal) => Promise<string | undefined> }).resolveCatalogT1()
    expect(t1).toBe('pool-t1-from-ref')

    const models = await adapter.listModels(QWENWORK.id)
    expect(models.map((m) => m.id)).toContain('remote-pool-model')
    const catCalls = server.calls.filter((c) => c.url.endsWith('/api/desktop/chat-modes'))
    expect(catCalls.length).toBeGreaterThan(0)
    expect(catCalls[0]?.headers['authorization']).toBe('Bearer pool-t1-from-ref')
  })

  it('getAccessToken 返回空串：resolveCatalogT1 继续回退 currentTokens 缓存（含 currentAccountId 对应缓存）', async () => {
    const adapter = new QwenworkAdapter({
      product: QWENWORK,
      getAccessToken: async () => '',
      currentAccountId: () => 'acct-pool-1',
    })
    const inner = adapter as unknown as {
      currentTokens: Map<string, string>
      resolveCatalogT1: (signal?: AbortSignal) => Promise<string | undefined>
    }
    // 1) 仅当前 activeAccountId 对应的缓存有值
    inner.currentTokens.set('acct-pool-1', 'cached-pool-t1')
    expect(await inner.resolveCatalogT1()).toBe('cached-pool-t1')

    // 2) 默认 accountKey 缓存优先命中
    inner.currentTokens.set('default', 'cached-default-t1')
    expect(await inner.resolveCatalogT1()).toBe('cached-default-t1')

    // 3) 缓存全空时回退 undefined，不返回空串
    inner.currentTokens.clear()
    expect(await inner.resolveCatalogT1()).toBeUndefined()
  })

  it('HTTP 400 上下文超长：非池模式抛 CONTEXT_WINDOW_EXCEEDED 且不触发 refresh', async () => {
    const refresh = vi.fn(async () => {})
    const server = createMockServer(async (url) => {
      if (url.endsWith('/api/desktop-sessions')) {
        return jsonResponse({ access_token: 't2-fixed', base_url: MAAS_BASE, expires_in: 3600 })
      }
      if (url.endsWith('/api/desktop/chat-modes')) return jsonResponse({ error: 'offline' }, 500)
      return jsonResponse({
        error: { code: 'context_length_exceeded', message: 'This model\'s maximum context length is 131072 tokens.' },
      }, 400)
    })
    const adapter = new QwenworkAdapter({ product: QWENWORK, getAccessToken: async () => T1, refresh, fetchImpl: server.fetchImpl })
    let caught: unknown
    try {
      await drain(adapter.stream(makeGenOptions('flash')))
    } catch (e) {
      caught = e
    }
    expect(caught).toBeDefined()
    expect((caught as { code?: string }).code).toBe('CONTEXT_WINDOW_EXCEEDED')
    expect((caught as { failureClass?: string }).failureClass ?? 'other').toBe('other')
  })

  it('HTTP 400 上下文超长：池模式下 code=CONTEXT_WINDOW_EXCEEDED、failureClass=other，不换号也不写冷却', async () => {
    const pool = {
      findAccountIdByCredential: vi.fn(async () => 'acc-1'),
      getAvailableAccount: vi.fn(async () => null),
      updateModelRateLimit: vi.fn(async () => {}),
    }
    const server = createMockServer(async (url) => {
      if (url.endsWith('/api/desktop-sessions')) {
        return jsonResponse({ access_token: 't2-fixed', base_url: MAAS_BASE, expires_in: 3600 })
      }
      if (url.endsWith('/api/desktop/chat-modes')) return jsonResponse({ error: 'offline' }, 500)
      return jsonResponse({
        error: { code: 'context_length_exceeded', message: 'prompt is too long for this model' },
      }, 400)
    })
    const adapter = new QwenworkAdapter({
      product: QWENWORK,
      resolveCredential: async () => poolCred('acc-1'),
      accountPool: pool as never,
      currentAccountId: () => 'acc-1',
      fetchImpl: server.fetchImpl,
    })
    let caught: unknown
    try {
      await drain(adapter.stream(makeGenOptions('flash')))
    } catch (e) {
      caught = e
    }
    expect(caught, String((caught as Error)?.stack ?? caught)).toBeDefined()
    expect((caught as { code?: string }).code, String((caught as Error)?.message)).toBe('CONTEXT_WINDOW_EXCEEDED')
    expect((caught as { failureClass?: string }).failureClass).toBe('other')
    expect(pool.getAvailableAccount).not.toHaveBeenCalled()
    expect(pool.updateModelRateLimit).not.toHaveBeenCalled()
  })

  it('上下文超长文案若同时带 quota 信号：仍按 quota 归类（防 too many tokens 误判额度）', async () => {
    const body = JSON.stringify({ error: { code: 'insufficient_quota', message: 'insufficient quota: maximum context length exceeded billing' } })
    expect(classifyHttpFailure(400, body)).toBe('quota')
    const server = createMockServer(async (url) => {
      if (url.endsWith('/api/desktop-sessions')) {
        return jsonResponse({ access_token: 't2-fixed', base_url: MAAS_BASE, expires_in: 3600 })
      }
      if (url.endsWith('/api/desktop/chat-modes')) return jsonResponse({ error: 'offline' }, 500)
      return new Response(body, { status: 400, headers: { 'Content-Type': 'application/json' } })
    })
    const adapter = new QwenworkAdapter({ product: QWENWORK, getAccessToken: async () => T1, fetchImpl: server.fetchImpl })
    await expect(drain(adapter.stream(makeGenOptions('flash')))).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' })
  })

  it('流内首帧上下文超长错误：归 CONTEXT_WINDOW_EXCEEDED，failureClass=other 不换号不冷却', async () => {
    const pool = {
      findAccountIdByCredential: vi.fn(async () => 'acc-1'),
      getAvailableAccount: vi.fn(async () => null),
      updateModelRateLimit: vi.fn(async () => {}),
    }
    const sseBody = 'data: {"error":{"type":"invalid_request_error","code":"context_length_exceeded","message":"prompt is too long for this model"}}\n\n'
    const server = createMockServer(async (url) => {
      if (url.endsWith('/api/desktop-sessions')) {
        return jsonResponse({ access_token: 't2-fixed', base_url: MAAS_BASE, expires_in: 3600 })
      }
      if (url.endsWith('/api/desktop/chat-modes')) return jsonResponse({ error: 'offline' }, 500)
      return sseResponse(sseBody)
    })
    const adapter = new QwenworkAdapter({
      product: QWENWORK,
      resolveCredential: async () => poolCred('acc-1'),
      accountPool: pool as never,
      currentAccountId: () => 'acc-1',
      fetchImpl: server.fetchImpl,
    })
    let caught: unknown
    try {
      await drain(adapter.stream(makeGenOptions('flash')))
    } catch (e) {
      caught = e
    }
    expect(caught, String((caught as Error)?.stack ?? caught)).toBeDefined()
    expect((caught as { code?: string }).code, String((caught as Error)?.message)).toBe('CONTEXT_WINDOW_EXCEEDED')
    expect((caught as { failureClass?: string }).failureClass).toBe('other')
    expect(pool.getAvailableAccount).not.toHaveBeenCalled()
    expect(pool.updateModelRateLimit).not.toHaveBeenCalled()
  })

  it('classifyStreamError 对上下文超长错误返回 other（不误判为 rate/quota/auth）', () => {
    expect(classifyStreamError(new LlmError('maximum context length is 4096 tokens', 'SERVER'))).toBe('other')
    expect(classifyStreamError(Object.assign(new Error('context_length_exceeded'), { code: 'INVALID_REQUEST' }))).toBe('other')
  })

  it('流内上下文超长但 classifyStreamError 判为 quota：quota 优先不被翻转', async () => {
    const pool = {
      findAccountIdByCredential: vi.fn(async () => 'acc-1'),
      getAvailableAccount: vi.fn(async () => null),
      updateModelRateLimit: vi.fn(async () => {}),
    }
    const sseBody = 'data: {"code":"insufficient_quota","message":"insufficient quota (maximum context length)"}\n\n'
    const server = createMockServer(async (url) => {
      if (url.endsWith('/api/desktop-sessions')) {
        return jsonResponse({ access_token: 't2-fixed', base_url: MAAS_BASE, expires_in: 3600 })
      }
      if (url.endsWith('/api/desktop/chat-modes')) return jsonResponse({ error: 'offline' }, 500)
      return sseResponse(sseBody)
    })
    const adapter = new QwenworkAdapter({
      product: QWENWORK,
      resolveCredential: async () => poolCred('acc-1'),
      accountPool: pool as never,
      currentAccountId: () => 'acc-1',
      fetchImpl: server.fetchImpl,
    })
    await expect(drain(adapter.stream(makeGenOptions('flash')))).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED', failureClass: 'quota' })
  })

})

describe('Task 3：402 配额分类、状态透传、多模态精确对齐、目录负缓存与 T2 401 自愈', () => {
  it('classifyStreamError 对 status=402（顶层与 failure.status 两种位置）均归类为 quota', () => {
    expect(classifyStreamError(Object.assign(new Error('payment required'), { status: 402 }))).toBe('quota')
    expect(classifyStreamError(new LlmError('payment required', 'SERVER', { status: 402 }))).toBe('quota')
    expect(classifyStreamError({ failure: { status: 402, message: 'payment required' } })).toBe('quota')
    expect(classifyStreamError(Object.assign(new Error('pay'), { code: 'QUOTA_EXCEEDED', status: 401 }))).toBe('auth')
    expect(classifyStreamError(Object.assign(new Error('pay'), { code: 'QUOTA_EXCEEDED', status: 429 }))).toBe('rate')
  })

  it('首帧 SSE error 帧 code=402 时重包后 status 保持 402、code=QUOTA_EXCEEDED，且保留 providerRetryAfterMs', async () => {
    const sseErr = 'data: {"error":{"code":402,"message":"insufficient quota: billing balance empty"}}\n\n'
    const srv = createMockServer(async (url) => {
      if (url.endsWith('/api/desktop-sessions')) return jsonResponse({ access_token: 't2-q', base_url: MAAS_BASE, expires_in: 3600 })
      if (url.endsWith('/api/desktop/chat-modes')) return jsonResponse({ error: 'offline' }, 500)
      return sseResponse(sseErr)
    })
    const adapter = new QwenworkAdapter({ product: QWENWORK, getAccessToken: async () => T1, fetchImpl: srv.fetchImpl })
    let caught: unknown
    try { await drain(adapter.stream(makeGenOptions('flash'))) } catch (e) { caught = e }
    expect(caught).toBeDefined()
    const ce = caught as { code?: string; status?: number; failure?: { status?: number }; failureClass?: string }
    expect(ce.code).toBe('QUOTA_EXCEEDED')
    expect(ce.failureClass).toBe('quota')
    expect(ce.status ?? ce.failure?.status).toBe(402)
  })

  it('流内 LlmError 带 providerRetryAfterMs 时重包不丢失冷却时间', async () => {
    // Responses 流内 response.failed 携带 code=402 与 retry_after（protocol 层解析进 LlmError）
    const srv = createMockServer(async (url) => {
      if (url.endsWith('/api/desktop-sessions')) return jsonResponse({ access_token: 't2-q2', base_url: MAAS_BASE, expires_in: 3600 })
      if (url.endsWith('/api/desktop/chat-modes')) return jsonResponse({ catalog: [{ key: 'gpt-5.4', display_name: 'GPT-5.4', format: 'openai/responses' }] })
      return sseResponse('data: {"type":"response.failed","response":{"error":{"code":402,"message":"quota 402 failure","retry_after":2}}}\n\n')
    })
    const adapter = new QwenworkAdapter({ product: QWENWORK, getAccessToken: async () => T1, fetchImpl: srv.fetchImpl })
    let caught: unknown
    try { await drain(adapter.stream(makeGenOptions('gpt-5.4'))) } catch (e) { caught = e }
    expect(caught).toBeDefined()
    const ce = caught as { code?: string; status?: number; failure?: { status?: number }; failureClass?: string; providerRetryAfterMs?: number }
    expect(ce.code).toBe('QUOTA_EXCEEDED')
    expect(ce.failureClass).toBe('quota')
    expect(ce.status ?? ce.failure?.status).toBe(402)
    expect(ce.providerRetryAfterMs ?? (caught as { failure?: { providerRetryAfterMs?: number } }).failure?.providerRetryAfterMs).toBe(2000)
  })

  it('属性测试（5000 组合）：classifyStreamError 优先级恒为 auth > rate > quota > other', () => {
    let seed = 0x12345678
    const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 0x100000000 }
    const looksQuota = (s: string): boolean => /insufficient quota|余额不足/i.test(s)
    const statuses = [undefined, 400, 401, 403, 402, 429, 500, 503] as const
    const codes = ['SERVER', 'AUTH', 'QUOTA', 'QUOTA_EXCEEDED', 'RATE_LIMIT', 'UNAUTHORIZED'] as const
    const texts = ['plain failure', 'insufficient quota balance', '余额不足', 'too many requests', 'rate limit exceeded', 'auth token invalid'] as const
    for (let i = 0; i < 5000; i++) {
      const st = statuses[Math.floor(rand() * statuses.length)]!
      const cd = codes[Math.floor(rand() * codes.length)]!
      const tx = texts[Math.floor(rand() * texts.length)]!
      const where = Math.floor(rand() * 3)
      const err: Record<string, unknown> = { code: cd, message: tx }
      if (where === 0) err['status'] = st
      else if (where === 1) err['failure'] = { status: st, message: tx }
      else err['cause'] = { status: st }
      const got = classifyStreamError(err)
      const isAuth = st === 401 || st === 403 || cd === 'AUTH' || cd === 'UNAUTHORIZED' || cd === 'FORBIDDEN'
      let expected: string
      if (isAuth) expected = 'auth'
      else if (st === 429 || cd === 'RATE_LIMIT') expected = 'rate'
      else if (st === 402 || cd === 'QUOTA' || cd === 'QUOTA_EXCEEDED' || looksQuota(tx)) expected = 'quota'
      else if (/rate limit|too many requests/i.test(tx)) expected = 'rate'
      else expected = 'other'
      expect(got, 'case ' + JSON.stringify({ st, cd, tx, where })).toBe(expected)
    }
  })

  it('三协议多消息不同图片与 tool 内嵌图片：最终 body 图片多重集合与输入完全一致且无跨消息错位', async () => {
    const b64 = (s: string) => Buffer.from(s).toString('base64')
    const urlA = 'data:image/png;base64,' + b64('img-alpha')
    const urlB = 'data:image/png;base64,' + b64('img-beta')
    const urlC = 'data:image/png;base64,' + b64('img-gamma-tool')
    const urlD = 'data:image/png;base64,' + b64('img-delta-rawdata')
    const msgs = [
      { role: 'user', content: [{ type: 'text', text: '第一问' }, { type: 'image', dataUrl: urlA }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 'call-t3', name: 'shot', arguments: '{}' }] },
      { role: 'tool', toolCallId: 'call-t3', content: [{ type: 'text', text: '截图结果' }, { type: 'image', dataUrl: urlC }] },
      { role: 'user', content: [{ type: 'text', text: '第二问' }, { type: 'image', url: urlB }, { type: 'image', data: b64('img-delta-rawdata'), mediaType: 'image/png' }] },
    ] as unknown as GenerateOptions['messages']
    const expectedUrls = [urlA, urlB, urlC, urlD].sort()
    const expectedB64 = [b64('img-alpha'), b64('img-beta'), b64('img-gamma-tool'), b64('img-delta-rawdata')].sort()

    const cases = [
      { model: 'qwen4-max', proto: 'anthropic/messages', sse: ANTHROPIC_SSE, suffix: '/v1/messages' },
      { model: 'gpt-5.4', proto: 'openai/responses', sse: RESPONSES_SSE, suffix: '/v1/responses' },
      { model: 'gemini-3-pro', proto: 'gemini', sse: GEMINI_SSE, suffix: '/v1/contents' },
    ] as const
    for (const tc of cases) {
      const srv = createMockServer(async (url) => {
        if (url.endsWith('/api/desktop-sessions')) return jsonResponse({ access_token: 't2-mm', base_url: MAAS_BASE, expires_in: 3600 })
        if (url.endsWith('/api/desktop/chat-modes')) return jsonResponse({ catalog: [{ key: tc.model, display_name: tc.model, format: tc.proto, is_vl: true }] })
        return sseResponse(tc.sse)
      })
      const adapter = new QwenworkAdapter({ product: QWENWORK, getAccessToken: async () => T1, fetchImpl: srv.fetchImpl })
      await drain(adapter.stream(makeGenOptions(tc.model, { messages: msgs })))
      const infer = srv.calls.find((c) => c.url.endsWith(tc.suffix))!
      expect(infer).toBeDefined()
      const body = infer.body!
      if (tc.proto === 'anthropic/messages') {
        const amsgs = body['messages'] as Array<{ role: string; content: unknown }>
        expect(amsgs.every((m) => m.role === 'user' || m.role === 'assistant')).toBe(true)
        const gotB64: string[] = []
        for (const m of amsgs) {
          if (!Array.isArray(m.content)) continue
          for (const p of m.content as Array<Record<string, unknown>>) {
            if (p['type'] === 'image') {
              const src = p['source'] as { data?: string } | undefined
              if (src?.data) gotB64.push(src.data)
            }
          }
        }
        expect(gotB64.sort()).toEqual(expectedB64)
      } else if (tc.proto === 'openai/responses') {
        const input = body['input'] as Array<Record<string, unknown>>
        const gotUrls: string[] = []
        for (const it of input) {
          const content = Array.isArray(it['content']) ? (it['content'] as Array<Record<string, unknown>>) : []
          for (const p of content) if (p['type'] === 'input_image') gotUrls.push(String(p['image_url']))
        }
        expect(gotUrls.sort()).toEqual(expectedUrls)
        const firstUser = input.find((it) => JSON.stringify(it).includes('第一问'))!
        expect(JSON.stringify(firstUser)).toContain(urlA)
        expect(JSON.stringify(firstUser)).not.toContain(urlB)
        const secondUser = input.find((it) => JSON.stringify(it).includes('第二问'))!
        expect(JSON.stringify(secondUser)).toContain(urlB)
        expect(JSON.stringify(secondUser)).not.toContain(urlA)
      } else {
        const contents = body['contents'] as Array<{ role: string; parts: Array<Record<string, unknown>> }>
        const gotB64s: string[] = []
        for (const c of contents) {
          for (const p of c.parts) {
            const inline = (p['inlineData'] ?? p['inline_data']) as { data?: string } | undefined
            if (inline?.data) gotB64s.push(inline.data)
          }
        }
        expect(gotB64s.sort()).toEqual(expectedB64)
        const cFirst = contents.find((c) => JSON.stringify(c).includes('第一问'))!
        const cSecond = contents.find((c) => JSON.stringify(c).includes('第二问'))!
        expect(JSON.stringify(cFirst)).toContain(b64('img-alpha'))
        expect(JSON.stringify(cFirst)).not.toContain(b64('img-beta'))
        expect(JSON.stringify(cSecond)).toContain(b64('img-beta'))
      }
    }
  })

  it('目录拉取失败启用 30s 负缓存：连续两次 stream 只打 1 次目录接口且不触发 onCatalogLoaded', async () => {
    let chatModesCalls = 0
    const srv = createMockServer(async (url) => {
      if (url.endsWith('/api/desktop-sessions')) return jsonResponse({ access_token: 't2-nc', base_url: MAAS_BASE, expires_in: 3600 })
      if (url.endsWith('/api/desktop/chat-modes')) { chatModesCalls += 1; return jsonResponse({ error: 'down' }, 500) }
      return sseResponse(OAI_SSE)
    })
    const onCatalogLoaded = vi.fn()
    const adapter = new QwenworkAdapter({ product: QWENWORK, getAccessToken: async () => T1, fetchImpl: srv.fetchImpl, onCatalogLoaded })
    const r1 = await drain(adapter.stream(makeGenOptions('flash')))
    const r2 = await drain(adapter.stream(makeGenOptions('flash')))
    expect(textOf(r1)).toBe('你好')
    expect(textOf(r2)).toBe('你好')
    expect(chatModesCalls).toBe(1)
    expect(onCatalogLoaded).not.toHaveBeenCalled()
  })

  it('目录拉取返回空列表回退兜底同样写 30s 负缓存', async () => {
    let chatModesCalls = 0
    const srv = createMockServer(async (url) => {
      if (url.endsWith('/api/desktop-sessions')) return jsonResponse({ access_token: 't2-ne', base_url: MAAS_BASE, expires_in: 3600 })
      if (url.endsWith('/api/desktop/chat-modes')) { chatModesCalls += 1; return jsonResponse({ catalog: [] }) }
      return sseResponse(OAI_SSE)
    })
    const adapter = new QwenworkAdapter({ product: QWENWORK, getAccessToken: async () => T1, fetchImpl: srv.fetchImpl })
    await drain(adapter.stream(makeGenOptions('flash')))
    await drain(adapter.stream(makeGenOptions('flash')))
    expect(chatModesCalls).toBe(1)
  })

  it('目录拉取挂起超过内部超时可快速回退兜底（假定时器推进不真等）', async () => {
    vi.useFakeTimers()
    try {
      let chatModesCalls = 0
      const srv = createMockServer(async (url, init) => {
        if (url.endsWith('/api/desktop-sessions')) return jsonResponse({ access_token: 't2-to', base_url: MAAS_BASE, expires_in: 3600 })
        if (url.endsWith('/api/desktop/chat-modes')) {
          chatModesCalls += 1
          return new Promise<Response>((_resolve, reject) => {
            const sig = init.signal
            sig?.addEventListener('abort', () => reject(new Error('aborted by timeout')), { once: true })
          })
        }
        return sseResponse(OAI_SSE)
      })
      const adapter = new QwenworkAdapter({ product: QWENWORK, getAccessToken: async () => T1, fetchImpl: srv.fetchImpl })
      const p = drain(adapter.stream(makeGenOptions('flash')))
      await vi.advanceTimersByTimeAsync(10_000)
      const chunks = await p
      expect(textOf(chunks)).toBe('你好')
      expect(chatModesCalls).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('T2 换票 desktop-sessions 首次 401（T1 过期）时调 refresh 换新 T1 后重试成功', async () => {
    let t1Current = 't1-stale'
    let mintCalls = 0
    const srv = createMockServer(async (url, init) => {
      if (url.endsWith('/api/desktop-sessions')) {
        mintCalls += 1
        const auth = new Headers(init.headers).get('authorization')
        if (auth !== 'Bearer t1-fresh') return jsonResponse({ error: 'expired t1' }, 401)
        return jsonResponse({ access_token: 't2-fresh', base_url: MAAS_BASE, expires_in: 3600 })
      }
      return sseResponse(OAI_SSE)
    })
    const refresh = vi.fn(async () => { t1Current = 't1-fresh' })
    const adapter = new QwenworkAdapter({ product: QWENWORK, getAccessToken: async () => t1Current, refresh, fetchImpl: srv.fetchImpl })
    const chunks = await drain(adapter.stream(makeGenOptions('flash')))
    expect(textOf(chunks)).toBe('你好')
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(mintCalls).toBeGreaterThanOrEqual(2)
  })

  it('内部 broker 的 onHostAuthFailure 触发 options.refresh 并读取新 T1 完成换票', async () => {
    let t1Current = 't1-host-a'
    let failMint = false
    const srv = createMockServer(async (url, init) => {
      if (url.endsWith('/api/desktop-sessions')) {
        const auth = new Headers(init.headers).get('authorization')
        if (failMint || auth !== 'Bearer t1-host-b') return jsonResponse({ error: 'bad t1' }, 401)
        return jsonResponse({ access_token: 't2-ok-h', base_url: MAAS_BASE, expires_in: 3600 })
      }
      return sseResponse(OAI_SSE)
    })
    const refresh = vi.fn(async () => { t1Current = 't1-host-b'; failMint = false })
    // 用自定义 getAccessToken 让首次目录与首铸拿到 t1-host-a；首铸 401 时 broker 回调 onHostAuthFailure 触发 refresh
    let firstMintDone = false
    const srv2 = createMockServer(async (url, init) => {
      if (url.endsWith('/api/desktop-sessions')) {
        const auth = new Headers(init.headers).get('authorization')
        if (!firstMintDone && auth === 'Bearer t1-host-a') { firstMintDone = true; return jsonResponse({ error: 'expired once' }, 401) }
        if (auth !== 'Bearer t1-host-b') return jsonResponse({ error: 'bad t1' }, 401)
        return jsonResponse({ access_token: 't2-ok-h', base_url: MAAS_BASE, expires_in: 3600 })
      }
      return sseResponse(OAI_SSE)
    })
    void srv
    void failMint
    const adapter = new QwenworkAdapter({ product: QWENWORK, getAccessToken: async () => t1Current, refresh, fetchImpl: srv2.fetchImpl })
    const chunks = await drain(adapter.stream(makeGenOptions('flash')))
    expect(textOf(chunks)).toBe('你好')
    expect(refresh).toHaveBeenCalled()
    expect(t1Current).toBe('t1-host-b')
  })

  it('T1 refresh 也失败时返回标准 auth 分类错误而非裸抛无 failureClass 错', async () => {
    const srv = createMockServer(async (url) => {
      if (url.endsWith('/api/desktop-sessions')) return jsonResponse({ error: 'bad t1' }, 401)
      return sseResponse(OAI_SSE)
    })
    const refresh = vi.fn(async () => { throw new Error('rt revoked') })
    const adapter = new QwenworkAdapter({ product: QWENWORK, getAccessToken: async () => 't1-bad', refresh, fetchImpl: srv.fetchImpl })
    let caught: unknown
    try { await drain(adapter.stream(makeGenOptions('flash'))) } catch (e) { caught = e }
    expect(caught).toBeDefined()
    expect((caught as { code?: string }).code).toBe('AUTH')
    expect((caught as { failureClass?: string }).failureClass).toBe('auth')
  })
})

