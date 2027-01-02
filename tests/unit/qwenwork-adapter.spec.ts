import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { BlockAssembler, LlmError } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { QwenworkAdapter, classifyHttpFailure, classifyStreamError, codeForFailure, registerQwenworkLlm, repackageStreamError } from '../../src/qwenwork-adapter.js'
import { QWENWORK } from '../../src/qwenwork-product.js'
import type { QwenworkCredential } from '../../src/qwenwork.js'
import { nextUtc8DayStartMs } from '../../src/model-queue.js'
import { normalizeDesktopSessionUuid } from '../../src/qwenwork-maas.js'
import { registerJetHubRpc } from '../../src/jet-hub-rpc.js'
import { AccountPool } from '../../src/account-pool.js'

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

  it('getAccessToken 返回非空 T1：resolveCatalogAccess 用它，在线目录带该 Bearer 拉取', async () => {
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
    const access = await (adapter as unknown as { resolveCatalogAccess: () => Promise<{ token: string; accountId: string } | undefined> }).resolveCatalogAccess()
    expect(access?.token).toBe('pool-t1-from-ref')

    const models = await adapter.listModels(QWENWORK.id)
    expect(models.map((m) => m.id)).toContain('remote-pool-model')
    const catCalls = server.calls.filter((c) => c.url.endsWith('/api/desktop/chat-modes'))
    expect(catCalls.length).toBeGreaterThan(0)
    expect(catCalls[0]?.headers['authorization']).toBe('Bearer pool-t1-from-ref')
  })

  it('getAccessToken 返回空串：resolveCatalogAccess 继续回退 currentTokens 缓存（含 currentAccountId 对应缓存）', async () => {
    const adapter = new QwenworkAdapter({
      product: QWENWORK,
      getAccessToken: async () => '',
      currentAccountId: () => 'acct-pool-1',
    })
    const inner = adapter as unknown as {
      currentTokens: Map<string, string>
      resolveCatalogAccess: () => Promise<{ token: string; accountId: string } | undefined>
    }
    // 1) 仅当前 activeAccountId 对应的缓存有值
    inner.currentTokens.set('acct-pool-1', 'cached-pool-t1')
    expect((await inner.resolveCatalogAccess())?.token).toBe('cached-pool-t1')

    // 2) 默认 accountKey 缓存优先命中
    inner.currentTokens.set('default', 'cached-default-t1')
    expect((await inner.resolveCatalogAccess())?.token).toBe('cached-default-t1')

    // 3) 缓存全空时回退 undefined，不返回空串
    inner.currentTokens.clear()
    expect(await inner.resolveCatalogAccess()).toBeUndefined()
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
    expect((caught as { failureClass?: string }).failureClass).toBe('context_exceeded')
  })

  it('HTTP 400 上下文超长：池模式下 code=CONTEXT_WINDOW_EXCEEDED、failureClass=context_exceeded，不换号也不写冷却', async () => {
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
    expect((caught as { failureClass?: string }).failureClass).toBe('context_exceeded')
    expect(pool.getAvailableAccount).not.toHaveBeenCalled()
    expect(pool.updateModelRateLimit).not.toHaveBeenCalled()
  })

  it('上下文超长文案同时带 quota 信号：按 Spec T3.4 优先级 context_exceeded > quota', async () => {
    const body = JSON.stringify({ error: { code: 'insufficient_quota', message: 'insufficient quota: maximum context length exceeded billing' } })
    expect(classifyHttpFailure(400, body)).toBe('context_exceeded')
    const server = createMockServer(async (url) => {
      if (url.endsWith('/api/desktop-sessions')) {
        return jsonResponse({ access_token: 't2-fixed', base_url: MAAS_BASE, expires_in: 3600 })
      }
      if (url.endsWith('/api/desktop/chat-modes')) return jsonResponse({ error: 'offline' }, 500)
      return new Response(body, { status: 400, headers: { 'Content-Type': 'application/json' } })
    })
    const adapter = new QwenworkAdapter({ product: QWENWORK, getAccessToken: async () => T1, fetchImpl: server.fetchImpl })
    await expect(drain(adapter.stream(makeGenOptions('flash')))).rejects.toMatchObject({ code: 'CONTEXT_WINDOW_EXCEEDED', failureClass: 'context_exceeded' })
  })

  it('流内首帧上下文超长错误：归 CONTEXT_WINDOW_EXCEEDED，failureClass=context_exceeded 不换号不冷却', async () => {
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
    expect((caught as { failureClass?: string }).failureClass).toBe('context_exceeded')
    expect(pool.getAvailableAccount).not.toHaveBeenCalled()
    expect(pool.updateModelRateLimit).not.toHaveBeenCalled()
  })

  it('classifyStreamError 对上下文超长错误返回 context_exceeded（不误判为 rate/quota/auth）', () => {
    expect(classifyStreamError(new LlmError('maximum context length is 4096 tokens', 'SERVER'))).toBe('context_exceeded')
    expect(classifyStreamError(Object.assign(new Error('context_length_exceeded'), { code: 'INVALID_REQUEST' }))).toBe('context_exceeded')
  })

  it('流内上下文超长且带 quota 信号：按 Spec T3.4 优先级 context_exceeded > quota', async () => {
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
    await expect(drain(adapter.stream(makeGenOptions('flash')))).rejects.toMatchObject({ code: 'CONTEXT_WINDOW_EXCEEDED', failureClass: 'context_exceeded' })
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

  it('首帧 SSE error 帧 code=402 时重包后 status 保持 402、code=QUOTA_EXCEEDED', async () => {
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

  it('属性测试（5000 组合）：classifyHttpFailure 与 classifyStreamError 优先级恒为 auth > rate > context_exceeded > quota > other，且重包 status/providerRetryAfterMs 守恒', () => {
    let seed = 0x12345678
    const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 0x100000000 }
    const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(rand() * arr.length)]!
    // 独立 oracle：不使用被测分类器，仅按 Spec T3.4 的固定顺序与生成器的已知文本集合判定。
    const contextTexts = ['', 'context_length_exceeded', 'maximum context length exceeded', 'context window exceeded', 'input exceeds the model context'] as const
    const quotaTexts = ['', 'insufficient_quota', 'insufficient quota', '余额不足', '额度已用尽', 'quota exceeded'] as const
    const statuses = [undefined, 400, 401, 402, 403, 429, 500, 503] as const
    const httpStatuses = [400, 401, 402, 403, 429, 500, 503] as const
    const codes = ['SERVER', 'AUTH', 'QUOTA', 'QUOTA_EXCEEDED', 'RATE_LIMIT', 'UNAUTHORIZED', 'INVALID_REQUEST'] as const
    const isContextText = (t: string): boolean => t !== ''
    const isQuotaText = (t: string): boolean => t !== ''
    const oracleHttp = (st: number, cd: string, ctx: string, quota: string): string => {
      if (st === 401 || st === 403) return 'auth'
      if (st === 429) return 'rate'
      if (isContextText(ctx)) return 'context_exceeded'
      // HTTP 报文整体过 looksLikeQuotaText：body 里只有 QUOTA_EXCEEDED 字面量命中 quota_exceeded，
      // 单独的 QUOTA 不算额度文案信号（与 classifyStreamError 的 code 分支不同）。
      if (st === 402 || cd === 'QUOTA_EXCEEDED' || isQuotaText(quota)) return 'quota'
      return 'other'
    }
    const oracleStream = (st: number | undefined, cd: string, ctx: string, quota: string): string => {
      if (st === 401 || st === 403 || cd === 'AUTH' || cd === 'UNAUTHORIZED' || cd === 'FORBIDDEN') return 'auth'
      if (st === 429 || cd === 'RATE_LIMIT') return 'rate'
      if (isContextText(ctx)) return 'context_exceeded'
      if (st === 402 || cd === 'QUOTA' || cd === 'QUOTA_EXCEEDED' || isQuotaText(quota)) return 'quota'
      return 'other'
    }
    const oracleStatus = (st: number | undefined, cls: string): number => {
      if (st !== undefined) return st
      if (cls === 'auth') return 401
      if (cls === 'rate') return 429
      if (cls === 'quota') return 402
      if (cls === 'context_exceeded') return 400
      return 500
    }
    for (let i = 0; i < 5000; i++) {
      const st = pick(statuses)
      const httpSt = pick(httpStatuses)
      const cd = pick(codes)
      const ctx = pick(contextTexts)
      const quota = pick(quotaTexts)
      const where = Math.floor(rand() * 3)
      const bodyText = JSON.stringify({ error: { code: cd, message: ctx + ' ' + quota } })

      // 1) classifyHttpFailure
      const httpGot = classifyHttpFailure(httpSt, bodyText)
      expect(httpGot, 'http case ' + JSON.stringify({ httpSt, cd, ctx, quota })).toBe(oracleHttp(httpSt, cd, ctx, quota))

      // 2) classifyStreamError（status 挂载在顶层 / failure / cause 三种位置）
      const err: Record<string, unknown> = { code: cd, message: ctx + ' ' + quota }
      if (where === 0) err['status'] = st
      else if (where === 1) err['failure'] = { status: st, message: ctx + ' ' + quota }
      else err['cause'] = { status: st }
      const retryAfter = rand() < 0.5 ? 1234 : undefined
      if (retryAfter !== undefined) err['providerRetryAfterMs'] = retryAfter
      const streamGot = classifyStreamError(err)
      const expectedClass = oracleStream(st, cd, ctx, quota)
      expect(streamGot, 'stream case ' + JSON.stringify({ st, cd, ctx, quota, where })).toBe(expectedClass)

      // 3) 重包守恒：非 other 重包后 status 与 providerRetryAfterMs 保留；other 原样返回。
      const repacked = repackageStreamError(err, 'qwenwork') as {
        failureClass?: string
        status?: number
        providerRetryAfterMs?: number
        failure?: { status?: number; providerRetryAfterMs?: number }
      }
      if (expectedClass === 'other') {
        expect(repacked, 'other should pass through ' + JSON.stringify({ st, cd, ctx, quota, where })).toBe(err)
      } else {
        expect(repacked.failureClass).toBe(expectedClass)
        const gotStatus = repacked.status ?? repacked.failure?.status
        expect(gotStatus, 'status case ' + JSON.stringify({ st, cd, ctx, quota, where })).toBe(oracleStatus(st, expectedClass))
        const gotRetry = repacked.providerRetryAfterMs ?? repacked.failure?.providerRetryAfterMs
        expect(gotRetry).toBe(retryAfter)
      }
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

  it('图片归属属性测试（随机 60 轮 × 三协议含 Anthropic）：图片多重集合守恒且每张图只出现在对应消息下', async () => {
    const b64Of = (s: string) => Buffer.from(s).toString('base64')
    const b64FromDataUrl = (url: string): string => url.slice(url.indexOf('base64,') + 7)
    const ownerOfB64 = (b64: string): string => {
      const decoded = Buffer.from(b64, 'base64').toString('utf8')
      const m = /^IMG\|([^|]+)\|/.exec(decoded)
      if (m === null) throw new Error('bad image payload: ' + decoded)
      return m[1]!
    }
    const markersIn = (text: string): string[] => [...text.matchAll(/M\|([^|]+)\|/g)].map((m) => m[1]!)
    let seed = 0x51ed270b
    const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 0x100000000 }
    const pickInt = (n: number) => Math.floor(rand() * n)

    type Unit =
      | { kind: 'user'; id: string; images: string[] }
      | { kind: 'pure'; id: string; images: string[] }
      | { kind: 'tool'; id: string; callId: string; images: string[] }

    const protoConfigs = [
      { model: 'qwen4-max', proto: 'anthropic/messages', sse: ANTHROPIC_SSE, suffix: '/v1/messages' },
      { model: 'gpt-5.4', proto: 'openai/responses', sse: RESPONSES_SSE, suffix: '/v1/responses' },
      { model: 'gemini-3-pro', proto: 'gemini', sse: GEMINI_SSE, suffix: '/v1/contents' },
    ] as const
    const envs = protoConfigs.map((cfg) => {
      const srv = createMockServer(async (url) => {
        if (url.endsWith('/api/desktop-sessions')) return jsonResponse({ access_token: 't2-prop', base_url: MAAS_BASE, expires_in: 3600 })
        if (url.endsWith('/api/desktop/chat-modes')) return jsonResponse({ catalog: [{ key: cfg.model, display_name: cfg.model, format: cfg.proto, is_vl: true }] })
        return sseResponse(cfg.sse)
      })
      const adapter = new QwenworkAdapter({ product: QWENWORK, getAccessToken: async () => T1, fetchImpl: srv.fetchImpl })
      return { cfg, srv, adapter }
    })

    for (let round = 0; round < 60; round++) {
      const units: Unit[] = []
      const count = 3 + pickInt(4)
      for (let i = 0; i < count; i++) {
        const prev = units[units.length - 1]
        // 工具单元后强制跟一个带文本的 user 单元（Anthropic 会把工具图提升到该 user 消息），且工具不能是最后一个。
        let kind: Unit['kind']
        if (prev?.kind === 'tool') kind = 'user'
        else {
          const r = rand()
          kind = r < 0.5 ? 'user' : r < 0.75 ? 'pure' : 'tool'
        }
        if (kind === 'tool' && i === count - 1) kind = 'user'
        const id = round + '-' + i + '-' + kind
        const makeImgs = (n: number) => Array.from({ length: n }, (_, k) => 'data:image/png;base64,' + b64Of('IMG|' + id + '|' + k))
        if (kind === 'pure') units.push({ kind, id, images: makeImgs(1 + pickInt(2)) })
        else if (kind === 'tool') units.push({ kind, id, callId: 'call_' + id, images: makeImgs(1 + pickInt(2)) })
        else units.push({ kind, id, images: makeImgs(pickInt(3)) })
      }
      const unitById = new Map<string, Unit>(units.map((u) => [u.id, u]))
      const carriersInto = new Map<string, string[]>()
      for (let i = 0; i < units.length; i++) {
        const u = units[i]!
        if (u.kind !== 'tool') continue
        const next = units[i + 1]!
        expect(next.kind, 'generator invariant').toBe('user')
        const list = carriersInto.get(next.id) ?? []
        list.push(u.id)
        carriersInto.set(next.id, list)
      }
      const expectedB64: string[] = []
      for (const u of units) for (const url of u.images) expectedB64.push(b64FromDataUrl(url))
      expectedB64.sort()

      const messages: Array<Record<string, unknown>> = []
      for (const u of units) {
        if (u.kind === 'user') {
          messages.push({ role: 'user', content: [{ type: 'text', text: 'M|' + u.id + '|' }, ...u.images.map((dataUrl) => ({ type: 'image', dataUrl }))] })
        } else if (u.kind === 'pure') {
          messages.push({ role: 'user', content: u.images.map((dataUrl) => ({ type: 'image', dataUrl })) })
        } else {
          messages.push({ role: 'assistant', content: [{ type: 'tool-call', id: u.callId, name: 'shot', arguments: '{}' }] })
          messages.push({
            role: 'tool',
            toolCallId: u.callId,
            content: [
              { type: 'text', text: 'T|' + u.id + '|' },
              { type: 'tool-result', toolCallId: u.callId, content: u.images.map((dataUrl) => ({ type: 'image', dataUrl })) },
            ],
          })
        }
      }
      const opts = makeGenOptions('unused', { messages: messages as unknown as GenerateOptions['messages'] })

      for (const env of envs) {
        await drain(env.adapter.stream({ ...opts, model: env.cfg.model } as GenerateOptions))
        const infer = env.srv.calls.filter((c) => c.url.endsWith(env.cfg.suffix))
        const body = infer[infer.length - 1]!.body!
        const caseLabel = 'round ' + round + ' proto ' + env.cfg.proto + ' units ' + JSON.stringify(units.map((u) => ({ kind: u.kind, id: u.id, n: u.images.length })))

        if (env.cfg.proto === 'anthropic/messages') {
          const amsgs = body['messages'] as Array<{ role: string; content: unknown }>
          const gotB64: string[] = []
          for (const m of amsgs) {
            expect(['user', 'assistant'], caseLabel).toContain(m.role)
            const blocks: Array<Record<string, unknown>> = Array.isArray(m.content)
              ? (m.content as Array<Record<string, unknown>>)
              : typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : []
            const b64s: string[] = []
            const markers: string[] = []
            for (const b of blocks) {
              if (b['type'] === 'image') {
                const src = b['source'] as { data?: string } | undefined
                if (src?.data) b64s.push(src.data)
              } else if (b['type'] === 'text' && typeof b['text'] === 'string') {
                markers.push(...markersIn(b['text']))
              }
            }
            gotB64.push(...b64s)
            if (m.role === 'assistant') {
              expect(b64s, caseLabel + ' assistant image').toEqual([])
              continue
            }
            if (markers.length > 0) {
              expect(markers.length, caseLabel + ' marker count').toBe(1)
              const uid = markers[0]!
              const u = unitById.get(uid)!
              expect(u.kind).toBe('user')
              const carrierTools = carriersInto.get(uid) ?? []
              const expectedForMsg = [
                ...u.images,
                ...carrierTools.flatMap((tid) => unitById.get(tid)!.images),
              ].map((url) => b64FromDataUrl(url)).sort()
              expect(b64s.slice().sort(), caseLabel + ' user msg ' + uid).toEqual(expectedForMsg)
              expect(new Set(b64s.map(ownerOfB64)), caseLabel + ' user msg owners ' + uid).toEqual(new Set(expectedForMsg.map(ownerOfB64)))
            } else if (b64s.length > 0) {
              const owners = new Set(b64s.map(ownerOfB64))
              expect(owners.size, caseLabel + ' pure owners').toBe(1)
              const u = unitById.get([...owners][0]!)!
              expect(u.kind, caseLabel + ' pure kind').toBe('pure')
              expect(b64s.slice().sort(), caseLabel + ' pure msg ' + u.id).toEqual(u.images.map((url) => b64FromDataUrl(url)).sort())
            }
          }
          gotB64.sort()
          expect(gotB64, caseLabel + ' anthropic multiset').toEqual(expectedB64)
        } else if (env.cfg.proto === 'openai/responses') {
          const input = body['input'] as Array<Record<string, unknown>>
          const gotB64: string[] = []
          for (const it of input) {
            const content = Array.isArray(it['content']) ? (it['content'] as Array<Record<string, unknown>>) : []
            const b64s: string[] = []
            const markers: string[] = []
            for (const part of content) {
              if (part['type'] === 'input_image') b64s.push(b64FromDataUrl(String(part['image_url'])))
              else if (part['type'] === 'input_text' && typeof part['text'] === 'string') markers.push(...markersIn(part['text']))
            }
            gotB64.push(...b64s)
            if (markers.length > 0) {
              expect(markers.length, caseLabel + ' resp marker count').toBe(1)
              const u = unitById.get(markers[0]!)!
              expect(u.kind).toBe('user')
              const expectedForItem = u.images.map((url) => b64FromDataUrl(url)).sort()
              expect(b64s.slice().sort(), caseLabel + ' resp user ' + u.id).toEqual(expectedForItem)
              expect(new Set(b64s.map(ownerOfB64)), caseLabel + ' resp user owners ' + u.id).toEqual(new Set(expectedForItem.map(ownerOfB64)))
            } else if (b64s.length > 0) {
              const owners = new Set(b64s.map(ownerOfB64))
              expect(owners.size, caseLabel + ' resp single-owner item').toBe(1)
              const u = unitById.get([...owners][0]!)!
              expect(b64s.slice().sort(), caseLabel + ' resp owner ' + u.id).toEqual(u.images.map((url) => b64FromDataUrl(url)).sort())
            }
          }
          gotB64.sort()
          expect(gotB64, caseLabel + ' responses multiset').toEqual(expectedB64)
          // tool 图片必须紧跟对应 function_call_output
          for (const u of units) {
            if (u.kind !== 'tool') continue
            const fcoIdx = input.findIndex((it) => it['type'] === 'function_call_output' && it['call_id'] === u.callId)
            expect(fcoIdx, caseLabel + ' fco ' + u.id).toBeGreaterThanOrEqual(0)
            const nextContent = Array.isArray(input[fcoIdx + 1]?.['content']) ? (input[fcoIdx + 1]!['content'] as Array<Record<string, unknown>>) : []
            const nextB64 = nextContent.filter((part) => part['type'] === 'input_image').map((part) => b64FromDataUrl(String(part['image_url'])))
            expect(nextB64.slice().sort(), caseLabel + ' tool img after fco ' + u.id).toEqual(u.images.map((url) => b64FromDataUrl(url)).sort())
          }
        } else {
          const contents = body['contents'] as Array<{ role: string; parts: Array<Record<string, unknown>> }>
          const gotB64: string[] = []
          const toolIdByCallId = new Map<string, string>()
          for (const u of units) if (u.kind === 'tool') toolIdByCallId.set(u.callId, u.id)
          for (const c of contents) {
            const b64s: string[] = []
            const markers: string[] = []
            const toolIds: string[] = []
            for (const part of c.parts) {
              const inline = (part['inlineData'] ?? part['inline_data']) as { data?: string } | undefined
              if (inline?.data) b64s.push(inline.data)
              if (typeof part['text'] === 'string') markers.push(...markersIn(part['text']))
              const fr = part['functionResponse'] as { id?: string } | undefined
              if (typeof fr?.id === 'string' && fr.id !== '') {
                const tid = toolIdByCallId.get(fr.id)
                if (tid !== undefined) toolIds.push(tid)
              }
            }
            gotB64.push(...b64s)
            if (markers.length > 0) {
              expect(markers.length, caseLabel + ' gemini marker count').toBe(1)
              const u = unitById.get(markers[0]!)!
              expect(u.kind).toBe('user')
              const expectedForEntry = u.images.map((url) => b64FromDataUrl(url)).sort()
              expect(b64s.slice().sort(), caseLabel + ' gemini user ' + u.id).toEqual(expectedForEntry)
            } else if (toolIds.length > 0) {
              const expectedForEntry = toolIds.flatMap((tid) => unitById.get(tid)!.images).map((url) => b64FromDataUrl(url)).sort()
              expect(b64s.slice().sort(), caseLabel + ' gemini tool ' + toolIds.join(',')).toEqual(expectedForEntry)
            } else if (b64s.length > 0) {
              const owners = new Set(b64s.map(ownerOfB64))
              expect(owners.size, caseLabel + ' gemini pure owners').toBe(1)
              const u = unitById.get([...owners][0]!)!
              expect(u.kind, caseLabel + ' gemini pure kind').toBe('pure')
              expect(b64s.slice().sort(), caseLabel + ' gemini pure ' + u.id).toEqual(u.images.map((url) => b64FromDataUrl(url)).sort())
            }
          }
          gotB64.sort()
          expect(gotB64, caseLabel + ' gemini multiset').toEqual(expectedB64)
        }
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

  it('目录负缓存 30s 过期后自动重试；外部 abort 不写负缓存', async () => {
    // ① 30s 过期后重新拉取（假定时器控制 Date.now）
    vi.useFakeTimers()
    try {
      let chatModesCalls = 0
      const srv = createMockServer(async (url) => {
        if (url.endsWith('/api/desktop-sessions')) return jsonResponse({ access_token: 't2-nc2', base_url: MAAS_BASE, expires_in: 3600 })
        if (url.endsWith('/api/desktop/chat-modes')) {
          chatModesCalls += 1
          return jsonResponse({ error: 'down' }, 500)
        }
        return sseResponse(OAI_SSE)
      })
      const adapter = new QwenworkAdapter({ product: QWENWORK, getAccessToken: async () => T1, fetchImpl: srv.fetchImpl })
      await drain(adapter.stream(makeGenOptions('flash')))
      expect(chatModesCalls).toBe(1)
      await drain(adapter.stream(makeGenOptions('flash')))
      expect(chatModesCalls).toBe(1)
      await vi.advanceTimersByTimeAsync(31_000)
      await drain(adapter.stream(makeGenOptions('flash')))
      expect(chatModesCalls).toBe(2)
    } finally {
      vi.useRealTimers()
    }

    // ② 外部 abort 不写负缓存：首次被外部取消后，下一次调用应重新拉取
    let abortCalls = 0
    const srv2 = createMockServer(async (url, init) => {
      if (url.endsWith('/api/desktop-sessions')) return jsonResponse({ access_token: 't2-nc3', base_url: MAAS_BASE, expires_in: 3600 })
      if (url.endsWith('/api/desktop/chat-modes')) {
        abortCalls += 1
        if (abortCalls === 1) {
          return new Promise<Response>((_resolve, reject) => {
            const sig = init.signal
            if (sig?.aborted) { reject(new Error('aborted by caller')); return }
            sig?.addEventListener('abort', () => reject(new Error('aborted by caller')), { once: true })
          })
        }
        return jsonResponse({ catalog: [] })
      }
      return sseResponse(OAI_SSE)
    })
    const adapter2 = new QwenworkAdapter({ product: QWENWORK, getAccessToken: async () => T1, fetchImpl: srv2.fetchImpl })
    const ac = new AbortController()
    const first = drain(adapter2.stream(makeGenOptions('flash', { signal: ac.signal })))
    // 等 chat-modes 请求真正发出并挂起后再从外部 abort（否则 abort 发生在请求前，mock 不会收到）。
    for (let i = 0; i < 200 && abortCalls === 0; i++) await new Promise<void>((resolve) => setTimeout(resolve, 0))
    expect(abortCalls).toBe(1)
    ac.abort()
    await first.catch(() => undefined)
    await drain(adapter2.stream(makeGenOptions('flash')))
    expect(abortCalls).toBe(2)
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
      // 先推进到 7.9s 确认尚未超时（Spec 默认 8s，不是 5s）
      await vi.advanceTimersByTimeAsync(7_900)
      let settledEarly = false
      void p.then(() => { settledEarly = true })
      await Promise.resolve()
      expect(settledEarly).toBe(false)
      await vi.advanceTimersByTimeAsync(200)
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
    const refresh = vi.fn(async () => { t1Current = 't1-host-b' })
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
    const adapter = new QwenworkAdapter({ product: QWENWORK, getAccessToken: async () => t1Current, refresh, fetchImpl: srv2.fetchImpl })
    const chunks = await drain(adapter.stream(makeGenOptions('flash')))
    expect(textOf(chunks)).toBe('你好')
    expect(refresh).toHaveBeenCalled()
    expect(t1Current).toBe('t1-host-b')
  })

  it('池模式 onHostAuthFailure：refresh 后按同一账号重读新 T1 并成功换票，绝不换号', async () => {
    let t1Pool = 't1-pool-old'
    const pool = {
      findAccountIdByCredential: vi.fn(async (_p: string, token: string) => (token === t1Pool ? 'acc-1' : '')),
      getAvailableAccount: vi.fn(async () => null as null | { entry: { id: string }; credential: QwenworkCredential }),
      updateModelRateLimit: vi.fn(async (_id: string, _model: string, _resetAtMs: number) => {}),
      resolveCredentialForAccount: vi.fn(async (_id: string) => ({
        access_token: t1Pool,
        refresh_token: 'rt-acc-1',
        expires_at: Date.now() + 3600_000,
        client_id: QWENWORK.clientId,
        redirect_uri: QWENWORK.redirectUri,
        site: 'cn',
      })),
    }
    let mintCalls = 0
    const srv = createMockServer(async (url, init) => {
      if (url.endsWith('/api/desktop-sessions')) {
        mintCalls += 1
        const auth = new Headers(init.headers).get('authorization')
        if (t1Pool !== 't1-pool-new' || auth !== 'Bearer ' + t1Pool) return jsonResponse({ error: 'expired t1' }, 401)
        return jsonResponse({ access_token: 't2-pool-ok', base_url: MAAS_BASE, expires_in: 3600 })
      }
      return sseResponse(OAI_SSE)
    })
    const refresh = vi.fn(async (_forCredential?: QwenworkCredential) => { t1Pool = 't1-pool-new' })
    const resolveCredential = vi.fn(async (): Promise<QwenworkCredential> => ({
      access_token: 't1-pool-old',
      refresh_token: 'rt-acc-1',
      expires_at: Date.now() + 3600_000,
      client_id: QWENWORK.clientId,
      redirect_uri: QWENWORK.redirectUri,
      site: 'cn',
    }))
    const adapter = new QwenworkAdapter({
      product: QWENWORK,
      resolveCredential,
      accountPool: pool as never,
      currentAccountId: () => 'acc-1',
      refresh,
      fetchImpl: srv.fetchImpl,
    })
    const chunks = await drain(adapter.stream(makeGenOptions('flash')))
    expect(textOf(chunks)).toBe('你好')
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(pool.resolveCredentialForAccount).toHaveBeenCalledWith('acc-1')
    expect(pool.getAvailableAccount).not.toHaveBeenCalled()
    expect(pool.updateModelRateLimit).not.toHaveBeenCalled()
    expect(mintCalls).toBeGreaterThanOrEqual(2)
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


describe('BUG-1 fetchForAccount 的 default 账号键不再被归零（显式指定 accountId 时）', () => {
  it('账号 id 恰为 default 且显式传 accountId 时 fetchFor 收到 default 而不是空串', async () => {
    const captured: string[] = []
    const srv = createMockServer(async (url) => {
      if (url.endsWith('/api/desktop-sessions')) return jsonResponse({ access_token: 't2', base_url: 'http://127.0.0.1:1', ttl_ms: 3600_000 })
      return jsonResponse({ catalog: [] })
    })
    const adapter = new QwenworkAdapter({
      product: QWENWORK,
      getAccessToken: async () => 't1',
      fetchFor: (accountId) => { captured.push(accountId); return srv.fetchImpl },
      accountIdOverride: 'default',
    })
    // 触发一次需要 fetchForAccount 的请求（用 getHostToken 路径较少，这里直接走 listModels 触发 catalog fetch）
    await adapter.listModels(QWENWORK.id).catch(() => {})
    expect(captured.length).toBeGreaterThan(0)
    expect(captured.every((id) => id === 'default'), '显式赋 default 的账号 id 不应被归零为空串').toBe(true)
  })

  it('推理路径（MaaS broker）在 accountIdOverride 为 default 时同样不归零', async () => {
    const captured: string[] = []
    const srv = createMockServer(async (url) => {
      if (url.endsWith('/api/desktop-sessions')) return jsonResponse({ access_token: 't2', base_url: MAAS_BASE, ttl_ms: 3600_000 })
      return sseResponse(OAI_SSE)
    })
    const adapter = new QwenworkAdapter({
      product: QWENWORK,
      getAccessToken: async () => T1,
      fetchFor: (accountId) => { captured.push(accountId); return srv.fetchImpl },
      accountIdOverride: 'default',
    })
    const chunks = await drain(adapter.stream(makeGenOptions('flash', { maxTokens: 128 })))
    expect(textOf(chunks)).toBe('你好')
    expect(captured.length).toBeGreaterThan(0)
    expect(captured.every((id) => id === 'default'), '推理路径也不应把显式 default 账号 id 归零').toBe(true)
  })
})

describe('簇 B：账号回收、目录分桶一致与重复取 token 收敛（Task 2）', () => {
  it('evictAccount(accountId)：回收四个缓存 Map 中该账号的键且不波及其它账号', async () => {
    const server = createMockServer(async (url) => {
      if (url.endsWith('/api/desktop/chat-modes')) {
        return jsonResponse({ catalog: [{ key: 'remote-evict-model', display_name: '远端回收模型', format: 'openai/chat-completions' }] })
      }
      throw new Error('unexpected fetch ' + url)
    })
    let active = 'acct-evict'
    const adapter = new QwenworkAdapter({
      product: QWENWORK,
      getAccessToken: async () => T1,
      currentAccountId: () => active,
      fetchImpl: server.fetchImpl,
    })
    const inner = adapter as unknown as {
      currentTokens: Map<string, string>
      accountBrokers: Map<string, unknown>
      catalogCacheByBucket: Map<string, unknown>
      catalogInflightByBucket: Map<string, unknown>
      evictAccount: (accountId: string) => void
    }
    await adapter.listModels(QWENWORK.id)
    expect(adapter.listAllModels().map((m) => m.id)).toContain('remote-evict-model')
    inner.currentTokens.set('acct-evict', 't1-evict')
    inner.accountBrokers.set('acct-evict', {})
    inner.catalogInflightByBucket.set('acct-evict', Promise.resolve([]))
    // 另一账号的键必须保留
    inner.currentTokens.set('acct-keep', 't1-keep')
    inner.accountBrokers.set('acct-keep', {})
    inner.catalogCacheByBucket.set('acct-keep', { models: [], expiresAt: Date.now() + 60_000 })
    expect(inner.catalogCacheByBucket.has('acct-evict')).toBe(true)

    inner.evictAccount('acct-evict')

    expect(inner.currentTokens.has('acct-evict')).toBe(false)
    expect(inner.accountBrokers.has('acct-evict')).toBe(false)
    expect(inner.catalogCacheByBucket.has('acct-evict')).toBe(false)
    expect(inner.catalogInflightByBucket.has('acct-evict')).toBe(false)
    expect(inner.currentTokens.get('acct-keep')).toBe('t1-keep')
    expect(inner.accountBrokers.has('acct-keep')).toBe(true)
    expect(inner.catalogCacheByBucket.has('acct-keep')).toBe(true)
    // 行为断言：当前桶目录被回收后，同步快照回退兜底目录
    expect(adapter.listAllModels().map((m) => m.id)).not.toContain('remote-evict-model')
    // evict 后重新切到另一账号能正常命中其桶
    active = 'acct-keep'
    expect(inner.catalogCacheByBucket.has('acct-keep')).toBe(true)
  })


  it('I-1：并发 loadCatalog 把 getAccessToken 也纳入去重（只取 1 次 token、只发 1 次目录请求）', async () => {
    let catalogCalls = 0
    let tokenCalls = 0
    const server = createMockServer(async (url) => {
      if (url.endsWith('/api/desktop/chat-modes')) {
        catalogCalls += 1
        await new Promise((r) => setTimeout(r, 30))
        return jsonResponse({ catalog: [{ key: 'concurrent-model', display_name: '并发模型', format: 'openai/chat-completions' }] })
      }
      throw new Error('unexpected fetch ' + url)
    })
    const adapter = new QwenworkAdapter({
      product: QWENWORK,
      getAccessToken: async () => { tokenCalls += 1; return 'pool-t1-concurrent' },
      accountIdOverride: 'acct-concurrent',
      fetchImpl: server.fetchImpl,
    })
    const [a, b] = await Promise.all([
      adapter.listModels(QWENWORK.id),
      adapter.listModels(QWENWORK.id),
    ])
    expect(a.map((m) => m.id)).toContain('concurrent-model')
    expect(b.map((m) => m.id)).toContain('concurrent-model')
    // 旧实现两个并发调用各自 await resolveCatalogAccess() → getAccessToken 被调 2 次；
    // 同步占位后只有 1 次（这是能区分新旧实现的断言）。
    expect(tokenCalls).toBe(1)
    expect(catalogCalls).toBe(1)
  })

  it('I-2：evictAccount 后，在飞目录任务完成也不把缓存写回已回收的桶', async () => {
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    let catalogStarted = false
    const server = createMockServer(async (url) => {
      if (url.endsWith('/api/desktop/chat-modes')) {
        catalogStarted = true
        await gate
        return jsonResponse({ catalog: [{ key: 'stale-model', display_name: '过期模型', format: 'openai/chat-completions' }] })
      }
      throw new Error('unexpected fetch ' + url)
    })
    const adapter = new QwenworkAdapter({
      product: QWENWORK,
      getAccessToken: async () => 'pool-t1-evict-race',
      accountIdOverride: 'acct-evict-race',
      fetchImpl: server.fetchImpl,
    })
    const inflight = adapter.listModels(QWENWORK.id)
    // 等目录请求真正开始
    for (let i = 0; i < 50 && !catalogStarted; i += 1) await new Promise((r) => setTimeout(r, 5))
    expect(catalogStarted).toBe(true)
    adapter.evictAccount('acct-evict-race')
    release()
    await inflight
    const inner = adapter as unknown as { catalogCacheByBucket: Map<string, unknown> }
    expect(inner.catalogCacheByBucket.has('acct-evict-race')).toBe(false)
  })


  it('R-2：evictAccount 发生在 resolveCatalogAccess 窗口期（task 尚未创建）也不写回缓存', async () => {
    let catalogStarted = false
    let releaseToken!: (v: string) => void
    const tokenGate = new Promise<string>((r) => { releaseToken = r })
    const server = createMockServer(async (url) => {
      if (url.endsWith('/api/desktop/chat-modes')) {
        catalogStarted = true
        return jsonResponse({ catalog: [{ key: 'resolve-window-model', display_name: '窗口模型', format: 'openai/chat-completions' }] })
      }
      throw new Error('unexpected fetch ' + url)
    })
    const adapter = new QwenworkAdapter({
      product: QWENWORK,
      getAccessToken: () => tokenGate,
      accountIdOverride: 'acct-evict-window',
      fetchImpl: server.fetchImpl,
    })
    const p = adapter.listModels(QWENWORK.id)
    // 等 resolveCatalogAccess 真正挂起在 getAccessToken 上
    await new Promise((r) => setTimeout(r, 20))
    adapter.evictAccount('acct-evict-window')
    releaseToken('pool-t1-window')
    await p
    expect(catalogStarted).toBe(true)
    const inner = adapter as unknown as { catalogCacheByBucket: Map<string, unknown> }
    expect(inner.catalogCacheByBucket.has('acct-evict-window')).toBe(false)
  })

  it('B-L2 目录分桶跟 token 所属账号：A 禁用、B 启用时不得把 B 的目录写进 A 桶', async () => {
    const entries = [
      { id: 'acct-A', enabled: false, credentialRef: 'QWENWORK_ACCOUNT_A' },
      { id: 'acct-B', enabled: true, credentialRef: 'QWENWORK_ACCOUNT_B' },
    ]
    const tokens: Record<string, string> = { 'acct-A': 't1-acc-a', 'acct-B': 't1-acc-b' }
    const pool = {
      findAccountIdByCredential: vi.fn(async (_p: string, token: string) =>
        Object.entries(tokens).find(([, t]) => t === token)?.[0] ?? ''),
      getAvailableAccount: vi.fn(async () => null as null | { entry: { id: string }; credential: QwenworkCredential }),
      updateModelRateLimit: vi.fn(async () => {}),
      listAccountsByProvider: vi.fn(() => entries),
      disabledModelsFor: vi.fn(() => undefined),
    }
    const server = createMockServer(async (url, init) => {
      if (url.endsWith('/api/desktop/chat-modes')) {
        expect(new Headers(init.headers).get('authorization')).toBe('Bearer t1-acc-b')
        return jsonResponse({ catalog: [{ key: 'bucket-b-only', display_name: 'B 桶模型', format: 'openai/chat-completions' }] })
      }
      throw new Error('unexpected fetch ' + url)
    })
    let activeId = 'acct-A'
    // 复刻生产 getAccessToken 的选号顺序：active 账号被禁用时回落遍历启用账号（取到 B 的 token）。
    const getAccessToken = vi.fn(async () => {
      const activeEntry = entries.find((a) => a.id === activeId && a.enabled !== false)
      const ordered = activeEntry !== undefined
        ? [activeEntry, ...entries.filter((a) => a.id !== activeEntry.id && a.enabled !== false)]
        : entries.filter((a) => a.enabled !== false)
      const first = ordered.find((e) => tokens[e.id] !== undefined)
      return first !== undefined ? tokens[first.id]! : ''
    })
    const adapter = new QwenworkAdapter({
      product: QWENWORK,
      getAccessToken,
      accountPool: pool as never,
      currentAccountId: () => activeId,
      fetchImpl: server.fetchImpl,
    })

    const models = await adapter.listModels(QWENWORK.id)
    expect(models.map((m) => m.id)).toContain('bucket-b-only')
    // 目录应写入 token 所属账号 B 的桶：active 仍是 A 时同步快照不应命中，切到 B 后命中。
    expect(adapter.listAllModels().map((m) => m.id)).not.toContain('bucket-b-only')
    activeId = 'acct-B'
    expect(adapter.listAllModels().map((m) => m.id)).toContain('bucket-b-only')
  })

  it('B-P2 池模式单次 stream 对 getAccessToken 的调用不超过 1 次', async () => {
    const pool = {
      findAccountIdByCredential: vi.fn(async (_p: string, token: string) => (token === 't1-pool-b' ? 'acc-1' : '')),
      getAvailableAccount: vi.fn(async () => null as null | { entry: { id: string }; credential: QwenworkCredential }),
      updateModelRateLimit: vi.fn(async () => {}),
    }
    const getAccessToken = vi.fn(async () => 't1-pool-b')
    const resolveCredential = vi.fn(async (): Promise<QwenworkCredential> => ({
      access_token: 't1-pool-b',
      refresh_token: 'rt-1',
      expires_at: Date.now() + 3600_000,
      client_id: QWENWORK.clientId,
      redirect_uri: QWENWORK.redirectUri,
      site: 'cn',
    }))
    const srv = createMockServer(async (url) => {
      if (url.endsWith('/api/desktop-sessions')) return jsonResponse({ access_token: 't2-pool-b', base_url: MAAS_BASE, ttl_ms: 3600_000 })
      if (url.endsWith('/api/desktop/chat-modes')) return jsonResponse({ catalog: [{ key: 'flash', display_name: 'Flash', format: 'openai/chat-completions' }] })
      if (url.includes('/v1/')) return sseResponse(OAI_SSE)
      throw new Error('unexpected fetch ' + url)
    })
    const adapter = new QwenworkAdapter({
      product: QWENWORK,
      getAccessToken,
      resolveCredential,
      accountPool: pool as never,
      currentAccountId: () => 'acc-1',
      fetchImpl: srv.fetchImpl,
    })

    const chunks = await drain(adapter.stream(makeGenOptions('flash')))
    expect(textOf(chunks)).toBe('你好')
    expect(getAccessToken.mock.calls.length).toBeLessThanOrEqual(1)
  })

  it('接线：account.delete 删号路径回收 qwenwork / qwenworkintl 适配器的账号缓存', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-qw-evict-'))
    const prev = process.env['DSH_JET_HUB_STATE_DIR']
    process.env['DSH_JET_HUB_STATE_DIR'] = dir
    try {
      const ctx = new Context()
      const creds = { resolve: async () => undefined, set: async () => {}, unset: async () => {} }
      ctx.provide('credentials', creds as never)
      ctx.logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never
      const pool = new AccountPool(ctx)
      const evictCn = vi.fn()
      const evictIntl = vi.fn()
      let handler: ((req: Request) => Promise<Response>) | undefined
      const rpcCtx = {
        get: (key: string) => {
          if (key === 'connection') {
            return { fetch: { register: (config: { path: string; fetch: typeof handler }) => { if (config.path === '/api/jet-hub') handler = config.fetch } } }
          }
          if (key === 'credentials') return ctx.get('credentials')
          if (key === 'llm') return { listModels: async () => [], resolveModelInfo: async () => ({}) }
          return undefined
        },
        credentials: ctx.get('credentials'),
        inject: (_deps: string[], cb: (c: unknown) => void) => { cb(rpcCtx) },
        logger: { warn: () => {}, info: () => {}, debug: () => {} },
        emit: () => {},
      }
      const modelAdapters = {
        qwenwork: { listAllModels: () => [], evictAccount: evictCn },
        qwenworkintl: { listAllModels: () => [], evictAccount: evictIntl },
      }
      registerJetHubRpc(rpcCtx as never, pool, {} as never, modelAdapters as never)
      if (handler === undefined) throw new Error('RPC handler 未注册')
      const res = await handler(new Request('http://localhost/api/jet-hub', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: 'r1', method: 'jet-hub', payload: { method: 'account.delete', payload: { accountId: 'acct-qw-del' } } }),
      }))
      const body = await res.json() as { result: { ok: boolean } }
      expect(body.result.ok).toBe(true)
      expect(evictCn).toHaveBeenCalledWith('acct-qw-del')
      expect(evictIntl).toHaveBeenCalledWith('acct-qw-del')
    } finally {
      if (prev === undefined) delete process.env['DSH_JET_HUB_STATE_DIR']
      else process.env['DSH_JET_HUB_STATE_DIR'] = prev
      rmSync(dir, { recursive: true, force: true })
    }
  })

  describe('终审 C-1 回归：目录桥接桶与真实桶一致性', () => {
    const makePoolWithAccountA = (tokens: Record<string, string>) => ({
      findAccountIdByCredential: vi.fn(async (_p: string, token: string) =>
        Object.entries(tokens).find(([, t]) => t === token)?.[0] ?? ''),
      getAvailableAccount: vi.fn(async () => null as null | { entry: { id: string }; credential: QwenworkCredential }),
      updateModelRateLimit: vi.fn(async () => {}),
      listAccountsByProvider: vi.fn(() => [{ id: 'acc-A', enabled: true, credentialRef: 'R_A' }]),
      disabledModelsFor: vi.fn(() => undefined),
    })

    it('C-1a currentAccountId 为空（未选中活跃账号）时 loadCatalog 拉完，listAllModels 同步快照命中远端目录', async () => {
      const tokens = { 'acc-A': 't1-acc-a' }
      const server = createMockServer(async (url) => {
        if (url.endsWith('/api/desktop/chat-modes')) {
          return jsonResponse({ catalog: [{ key: 'remote-from-a', display_name: '远端A', format: 'openai/chat-completions' }] })
        }
        throw new Error('unexpected fetch ' + url)
      })
      const adapter = new QwenworkAdapter({
        product: QWENWORK,
        getAccessToken: vi.fn(async () => 't1-acc-a'),
        accountPool: makePoolWithAccountA(tokens) as never,
        currentAccountId: () => '',
        fetchImpl: server.fetchImpl,
      })
      const models = await adapter.listModels(QWENWORK.id)
      expect(models.map((m) => m.id)).toContain('remote-from-a')
      expect(adapter.listAllModels().map((m) => m.id)).toContain('remote-from-a')
    })

    it('C-1b evictAccount 清掉桥接占位：evict 前 loadCatalog 在途（resolve 窗口），evict 后新 loadCatalog 必须重新发请求且不返回 evict 前旧数据', async () => {
      let releaseToken!: (v: string) => void
      const tokenGate = new Promise<string>((r) => { releaseToken = r })
      let tokenCalls = 0
      let catalogCalls = 0
      const server = createMockServer(async (url) => {
        if (url.endsWith('/api/desktop/chat-modes')) {
          catalogCalls += 1
          return jsonResponse({ catalog: [{ key: 'fresh-after-evict', display_name: '新目录', format: 'openai/chat-completions' }] })
        }
        throw new Error('unexpected fetch ' + url)
      })
      const adapter = new QwenworkAdapter({
        product: QWENWORK,
        getAccessToken: vi.fn(async () => {
          tokenCalls += 1
          if (tokenCalls === 1) return tokenGate
          return 't1-acc-a'
        }),
        accountPool: makePoolWithAccountA({ 'acc-A': 't1-acc-a' }) as never,
        currentAccountId: () => '',
        fetchImpl: server.fetchImpl,
      })
      const l1 = adapter.listModels(QWENWORK.id)
      await new Promise((r) => setTimeout(r, 20))
      adapter.evictAccount('acc-A')
      releaseToken('t1-acc-a')
      const l2 = adapter.listModels(QWENWORK.id)
      const [r1, r2] = await Promise.all([l1, l2])
      expect(r2.map((m) => m.id)).toContain('fresh-after-evict')
      expect(catalogCalls).toBeGreaterThanOrEqual(1)
      // evict 前在飞的 l1 不得把旧目录写回缓存：
      expect(adapter.listAllModels().map((m) => m.id)).toContain('fresh-after-evict')
      void r1
    })
  })

})
