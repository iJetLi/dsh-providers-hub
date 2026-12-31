import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  FreecodeAdapter,
  buildFreecodeMessagesBody,
  freecodeConversationId,
  freecodeHasImageContent,
  freecodeRelayErrorDetail,
} from '../../src/freecode-adapter.js'
import {
  FreecodeRelayUnavailableError,
  freecodeRelayConfigPath,
  isFreecodeLoopbackRelayUrl,
  parseFreecodeRelayConfig,
  readFreecodeRelayConfigSync,
  tryReadFreecodeRelayConfigSync,
  type FreecodeRelayConfig,
} from '../../src/freecode.js'
import { FREECODE, normalizeFreecodeModelId } from '../../src/freecode-product.js'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeConfig(overrides: Partial<FreecodeRelayConfig> = {}): FreecodeRelayConfig {
  return {
    baseURL: 'http://127.0.0.1:65465/v1',
    apiKey: 'relay-key-secret',
    configPath: 'test-opencode.json',
    defaultModel: 'free',
    models: [
      { id: 'free', name: 'DeepSeek 4.1 Flash 12-14', contextWindow: 200_000, maxTokens: 32_768, supportsImage: true },
      { id: 'muse-ember', name: 'Muse Ember 1.1' },
    ],
    ...overrides,
  }
}

const officialLikeConfig = {
  model: 'freecode/free',
  providers: {
    freecode: {
      name: 'freecode',
      canonical: 'anthropic',
      settings: { baseURL: 'http://127.0.0.1:65465/v1', apiKey: 'secret-key-must-not-leak' },
      models: {
        free: {
          name: 'DeepSeek 4.1 Flash 12-14',
          capabilities: { tools: true, input: ['text', 'image'], output: ['text'] },
          limit: { context: 200000, output: 32768 },
        },
        'muse-ember': { name: 'Muse Ember 1.1', capabilities: { input: ['text'] }, limit: { context: 131072 } },
      },
    },
  },
  plugins: [{ options: { relayKey: 'another-secret', account: { email: 'private@example.test' } } }],
}

describe('Freecode 本地中继配置', () => {
  it('解析官方 opencode.json：读取中继地址、模型元数据与默认模型，不复制账号/插件密钥', () => {
    const config = parseFreecodeRelayConfig(officialLikeConfig, 'C:/fixture/opencode.json')
    expect(config.baseURL).toBe('http://127.0.0.1:65465/v1')
    expect(config.apiKey).toBe('secret-key-must-not-leak')
    expect(config.defaultModel).toBe('free')
    expect(config.models).toEqual([
      { id: 'free', name: 'DeepSeek 4.1 Flash 12-14', contextWindow: 200_000, maxTokens: 32_768, supportsImage: true },
      { id: 'muse-ember', name: 'Muse Ember 1.1', contextWindow: 131_072 },
    ])
    expect(Object.keys(config).sort()).toEqual(['apiKey', 'baseURL', 'configPath', 'defaultModel', 'models'])
    expect(JSON.stringify(config)).not.toContain('private@example.test')
    expect(JSON.stringify(config)).not.toContain('another-secret')
  })

  it('默认模型缺失或不在目录中时回落到目录首项；空模型表使用内置兜底目录', () => {
    const fallbackDefault = parseFreecodeRelayConfig({
      model: 'freecode/not-exist',
      providers: { freecode: { settings: { baseURL: 'http://localhost:1234/v1/', apiKey: 'k' }, models: { a: { name: 'A' } } } },
    })
    expect(fallbackDefault.defaultModel).toBe('a')
    expect(fallbackDefault.baseURL).toBe('http://localhost:1234/v1')
    const fallbackModels = parseFreecodeRelayConfig({
      providers: { freecode: { settings: { baseURL: 'http://127.0.0.1:1/v1', apiKey: 'k' }, models: {} } },
    })
    expect(fallbackModels.models.map((m) => m.id)).toEqual(FREECODE.fallbackModels.map((m) => m.id))
  })

  it('relayKey 只允许发往本机回环 HTTP 中继', () => {
    expect(isFreecodeLoopbackRelayUrl('http://127.0.0.1:65465/v1')).toBe(true)
    expect(isFreecodeLoopbackRelayUrl('http://localhost:1234/v1')).toBe(true)
    expect(isFreecodeLoopbackRelayUrl('http://[::1]:1234/v1')).toBe(true)
    expect(isFreecodeLoopbackRelayUrl('https://127.0.0.1:65465/v1')).toBe(false)
    expect(isFreecodeLoopbackRelayUrl('http://10.0.0.2:65465/v1')).toBe(false)
    expect(isFreecodeLoopbackRelayUrl('http://127.0.0.1.evil.test/v1')).toBe(false)
    expect(isFreecodeLoopbackRelayUrl('http://user:pass@127.0.0.1:1/v1')).toBe(false)
    expect(isFreecodeLoopbackRelayUrl('http://127.0.0.1:1/v1?redirect=https://evil.test')).toBe(false)
    expect(() => parseFreecodeRelayConfig({
      providers: { freecode: { settings: { baseURL: 'https://evil.test/v1', apiKey: 'secret' }, models: {} } },
    })).toThrowError(FreecodeRelayUnavailableError)
    try {
      parseFreecodeRelayConfig({
        providers: { freecode: { settings: { baseURL: 'https://evil.test/v1', apiKey: 'super-secret' }, models: {} } },
      })
    } catch (error) {
      expect((error as FreecodeRelayUnavailableError).code).toBe('unsafe-origin')
      expect((error as Error).message).not.toContain('super-secret')
    }
  })

  it('缺字段/缺文件给出可读错误，且错误不包含 relayKey', () => {
    expect(() => parseFreecodeRelayConfig({ providers: {} })).toThrowError(/providers\.freecode/)
    expect(() => parseFreecodeRelayConfig({ providers: { freecode: { settings: { baseURL: 'http://127.0.0.1:1/v1', apiKey: '' }, models: {} } } })).toThrowError(/中继密钥/)
    expect(() => parseFreecodeRelayConfig({ providers: { freecode: { settings: { baseURL: 'http://127.0.0.1:1/v1', apiKey: 'must-not-appear' }, models: 'bad' } } })).not.toThrow()
    expect(() => readFreecodeRelayConfigSync({ configPath: 'Z:/definitely-missing-freecode/opencode.json' })).toThrowError(/未找到/)
  })

  it('支持 FREECODE_HOME 覆盖，默认定位到官方桌面端配置路径', () => {
    const home = 'C:/Users/fixture'
    expect(freecodeRelayConfigPath({}, home).replaceAll('\\', '/')).toBe('C:/Users/fixture/.freecode/native/desktop/config/opencode/opencode.json')
    expect(freecodeRelayConfigPath({ FREECODE_HOME: 'D:/fc-home' }, home).replaceAll('\\', '/')).toBe('D:/fc-home/config/opencode/opencode.json')
    const dir = mkdtempSync(join(tmpdir(), 'freecode-relay-'))
    tempDirs.push(dir)
    mkdirSync(join(dir, 'config', 'opencode'), { recursive: true })
    writeFileSync(join(dir, 'config', 'opencode', 'opencode.json'), JSON.stringify(officialLikeConfig))
    const config = readFreecodeRelayConfigSync({ env: { FREECODE_HOME: dir } })
    expect(config.models.map((m) => m.id)).toEqual(['free', 'muse-ember'])
    expect(tryReadFreecodeRelayConfigSync({ env: { FREECODE_HOME: join(dir, 'missing') } }).config).toBeUndefined()
  })
})

describe('Freecode Anthropic Messages 请求体', () => {
  const model = makeConfig().models[0]!

  it('system/developer 提升为顶层 system，工具声明转 input_schema，路由模型带 freecode/ 前缀', () => {
    const body = buildFreecodeMessagesBody({
      provider: 'freecode',
      model: 'free',
      system: '总系统提示',
      maxTokens: 2048,
      temperature: 0.2,
      stop: ['END'],
      messages: [
        { role: 'developer', content: '开发者约束' },
        { role: 'system', content: [{ type: 'text', text: '消息内系统提示' }] },
        { role: 'user', content: '你好' },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: '我查一下' },
            { type: 'tool-call', id: 'call_1', name: 'read_file', arguments: '{"path":"a.ts"}' },
          ],
        },
        { role: 'tool', content: 'file body', toolCallId: 'call_1' },
      ],
      tools: [{ name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }],
    } as never, model)
    expect(body['model']).toBe('freecode/free')
    expect(body['max_tokens']).toBe(2048)
    expect(body['stream']).toBe(true)
    expect(body['temperature']).toBe(0.2)
    expect(body['stop_sequences']).toEqual(['END'])
    expect(body['system']).toBe('总系统提示\n\n开发者约束\n\n消息内系统提示')
    expect(body['tools']).toEqual([{
      name: 'read_file',
      description: 'Read a file',
      input_schema: { type: 'object', properties: { path: { type: 'string' } } },
    }])
    const messages = body['messages'] as Array<{ role: string; content: unknown }>
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user'])
    expect(messages[1]!.content).toEqual([
      { type: 'text', text: '我查一下' },
      { type: 'tool_use', id: 'call_1', name: 'read_file', input: { path: 'a.ts' } },
    ])
    expect(messages[2]!.content).toEqual([
      { type: 'tool_result', tool_use_id: 'call_1', content: 'file body' },
    ])
  })

  it('未传 maxTokens 时用目录模型的输出上限，再缺省 8192', () => {
    expect(buildFreecodeMessagesBody({ provider: 'freecode', model: 'free', messages: [] } as never, model)['max_tokens']).toBe(32_768)
    expect(buildFreecodeMessagesBody({ provider: 'freecode', model: 'muse-ember', messages: [] } as never, { id: 'muse-ember', name: 'Muse' })['max_tokens']).toBe(8192)
  })

  it('模型前缀归一化与图片检测覆盖内联/附件/工具结果', () => {
    expect(normalizeFreecodeModelId('freecode/free')).toBe('free')
    expect(normalizeFreecodeModelId('free')).toBe('free')
    expect(freecodeHasImageContent([{ role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'a' } }] }])).toBe(true)
    expect(freecodeHasImageContent([{ role: 'user', content: [{ type: 'tool-result', content: [{ type: 'input_image', image_url: 'data:image/png;base64,AA' }] }] }])).toBe(true)
    expect(freecodeHasImageContent([{ role: 'user', content: '普通文字 image 不是块类型' }])).toBe(false)
  })

  it('会话 id 合法时复用，超长或缺失时稳定哈希派生', () => {
    expect(freecodeConversationId({ sessionId: 'session-123', messages: [] } as never)).toBe('session-123')
    const long = 'x'.repeat(130)
    const hashed = freecodeConversationId({ sessionId: long, messages: [] } as never)
    expect(hashed).toMatch(/^ses_[a-f0-9]{40}$/)
    expect(hashed).toBe(freecodeConversationId({ sessionId: long, messages: [] } as never))
    const derived = freecodeConversationId({ messages: [{ role: 'user', content: 'hello' }] } as never)
    expect(derived).toMatch(/^ses_[a-f0-9]{40}$/)
    expect(derived).toBe(freecodeConversationId({ messages: [{ role: 'user', content: 'hello' }] } as never))
  })
})

describe('Freecode 适配器', () => {
  it('目录来自注入配置；配置不可用时返回空目录且不抛错', async () => {
    const adapter = new FreecodeAdapter({ readConfig: () => makeConfig() })
    expect(adapter.providerInfo('')).toEqual({ id: 'freecode', name: 'Freecode' })
    expect(adapter.listAllModels()).toEqual([
      { id: 'free', name: 'DeepSeek 4.1 Flash 12-14', isFree: true },
      { id: 'muse-ember', name: 'Muse Ember 1.1', isFree: true },
    ])
    expect(await adapter.listModels('freecode')).toEqual([
      { provider: 'freecode', id: 'free', name: 'DeepSeek 4.1 Flash 12-14', inputModalities: ['text'], contextWindow: 200_000 },
      { provider: 'freecode', id: 'muse-ember', name: 'Muse Ember 1.1', inputModalities: ['text'] },
    ])
    const resolved = await adapter.resolveModel('freecode', 'free')
    // `createModelCatalog` 的契约：窗口走 `context.contextWindow`，输出上限走 `defaultMaxTokens`。
    expect(resolved.context).toEqual({ contextWindow: 200_000 })
    expect(resolved.defaultMaxTokens).toBe(32_768)
    const unknown = await adapter.resolveModel('freecode', 'custom-unknown')
    expect(unknown.inputModalities).toEqual(['text'])
    const offline = new FreecodeAdapter({ readConfig: () => { throw new FreecodeRelayUnavailableError('未找到官方桌面端', 'not-found') } })
    expect(offline.listAllModels()).toEqual([])
    expect(await offline.listModels('freecode')).toEqual([])
  })

  it('未运行时 stream 抛 MISSING_CREDENTIAL；图片抛 UNSUPPORTED_CONTENT；未知模型抛 INVALID_REQUEST', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
    const offline = new FreecodeAdapter({ readConfig: () => { throw new FreecodeRelayUnavailableError('请启动官方桌面端', 'not-found') }, fetchImpl })
    await expect(async () => {
      for await (const _chunk of offline.stream({ provider: 'freecode', model: 'free', messages: [] } as never)) { /* consume */ }
    }).rejects.toMatchObject({ code: 'MISSING_CREDENTIAL', message: expect.stringContaining('请启动官方桌面端') })
    const online = new FreecodeAdapter({ readConfig: () => makeConfig(), fetchImpl })
    // 目录声明支持图片（supportsImage: true）但本接入未接图片字节桥 ⇒ 文案要指向「升级」而不是「换文本」。
    await expect(async () => {
      for await (const _chunk of online.stream({ provider: 'freecode', model: 'free', messages: [{ role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'a' } }] }] } as never)) { /* consume */ }
    }).rejects.toMatchObject({ code: 'UNSUPPORTED_CONTENT', message: expect.stringContaining('首版只实现文本与工具调用') })
    // 上游未声明 image 能力 ⇒ 文案必须说「该模型不支持」。
    await expect(async () => {
      for await (const _chunk of online.stream({ provider: 'freecode', model: 'muse-ember', messages: [{ role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,AA' }] }] } as never)) { /* consume */ }
    }).rejects.toMatchObject({ code: 'UNSUPPORTED_CONTENT', message: expect.stringContaining('不支持图片输入') })
    await expect(async () => {
      for await (const _chunk of online.stream({ provider: 'freecode', model: 'unknown-model', messages: [] } as never)) { /* consume */ }
    }).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('走官方本机中继：Bearer relayKey、会话头、Anthropic 流式文本与 usage 完整透传', async () => {
    const config = makeConfig()
    const calls: Array<{ url: string; init: RequestInit }> = []
    const sse = [
      'event: message_start',
      'data: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"free","content":[],"usage":{"input_tokens":12,"cache_read_input_tokens":3,"output_tokens":0}}}',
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
    const fetchImpl: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), init: init ?? {} })
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    const adapter = new FreecodeAdapter({ readConfig: () => config, fetchImpl })
    const chunks = []
    for await (const chunk of adapter.stream({
      provider: 'freecode',
      model: 'free',
      system: 'sys',
      sessionId: 'session-abc',
      maxTokens: 128,
      messages: [{ role: 'user', content: '只回复你好' }],
    } as never)) chunks.push(chunk)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe('http://127.0.0.1:65465/v1/messages')
    const headers = new Headers(calls[0]!.init.headers)
    expect(headers.get('authorization')).toBe('Bearer relay-key-secret')
    expect(headers.get('x-freecode-conversation')).toBe('session-abc')
    expect(headers.get('x-freecode-engine-session')).toBe('session-abc')
    expect(headers.get('x-freecode-account-turn')).toMatch(/^[0-9a-f-]{36}$/)
    expect(headers.get('anthropic-version')).toBe('2023-06-01')
    const sent = JSON.parse(String(calls[0]!.init.body)) as Record<string, unknown>
    expect(sent).toMatchObject({ model: 'freecode/free', max_tokens: 128, stream: true, system: 'sys' })
    expect(chunks.some((c) => c.type === 'text-delta' && (c as { text: string }).text === '你好')).toBe(true)
    expect(chunks.some((c) => c.type === 'block-end' && (c as { block: { type: string } }).block.type === 'text')).toBe(true)
    expect(chunks.some((c) => c.type === 'usage' && (c as { usage: { inputTokens: number } }).usage.inputTokens === 12)).toBe(true)
  })

  it('工具调用流产生 tool-call-delta（id/name 保留）与最终 tool-call block', async () => {
    const sse = [
      'event: message_start', 'data: {"type":"message_start","message":{"id":"msg_2","usage":{"input_tokens":8}}}', '',
      'event: content_block_start', 'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"read_file","input":{}}}', '',
      'event: content_block_delta', 'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":"}}', '',
      'event: content_block_delta', 'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"\\"a.ts\\"}"}}', '',
      'event: content_block_stop', 'data: {"type":"content_block_stop","index":0}', '',
      'event: message_delta', 'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":5}}', '',
      'event: message_stop', 'data: {"type":"message_stop"}', '', '',
    ].join('\n')
    const adapter = new FreecodeAdapter({
      readConfig: () => makeConfig(),
      fetchImpl: async () => new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    })
    const chunks = []
    for await (const chunk of adapter.stream({ provider: 'freecode', model: 'free', messages: [{ role: 'user', content: '读文件' }] } as never)) chunks.push(chunk)
    const deltas = chunks.filter((c) => c.type === 'tool-call-delta') as Array<{ id: string; name: string; argumentsDelta: string }>
    expect(deltas.map((d) => d.argumentsDelta).join('')).toBe('{"path":"a.ts"}')
    expect(deltas.every((d) => d.id === 'toolu_1' && d.name === 'read_file')).toBe(true)
    const end = chunks.find((c) => c.type === 'block-end' && (c as { block: { type: string } }).block.type === 'tool-call') as { block: { id: string; name: string; arguments: string } } | undefined
    expect(end?.block).toMatchObject({ id: 'toolu_1', name: 'read_file', arguments: '{"path":"a.ts"}' })
  })

  it('401 时重读配置，只有端口/密钥确实轮换才重试一次', async () => {
    let config = makeConfig()
    const calls: Array<{ url: string; auth: string | null }> = []
    const fetchImpl: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), auth: new Headers(init?.headers).get('authorization') })
      if (calls.length === 1) config = makeConfig({ baseURL: 'http://127.0.0.1:65466/v1', apiKey: 'rotated-key' })
      return calls.length === 1
        ? new Response('{"error":{"message":"stale relay key"}}', { status: 401, headers: { 'content-type': 'application/json' } })
        : new Response('event: message_start\ndata: {"type":"message_start","message":{"id":"m","usage":{"input_tokens":1}}}\n\nevent: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"OK"}}\n\nevent: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    const adapter = new FreecodeAdapter({
      readConfig: () => config,
      fetchImpl,
    })
    for await (const _chunk of adapter.stream({ provider: 'freecode', model: 'free', messages: [{ role: 'user', content: 'ping' }] } as never)) { /* consume */ }
    expect(calls).toEqual([
      { url: 'http://127.0.0.1:65465/v1/messages', auth: 'Bearer relay-key-secret' },
      { url: 'http://127.0.0.1:65466/v1/messages', auth: 'Bearer rotated-key' },
    ])
  })

  it('403/429 映射为可读错误且不泄露 relayKey；上游错误体解析优先 message/code', async () => {
    const adapter = new FreecodeAdapter({
      readConfig: () => makeConfig(),
      fetchImpl: async () => new Response('{"type":"error","error":{"type":"invalid_request_error","message":"Free Code hit an unexpected error.","code":"desktop_client_required"}}', { status: 403, headers: { 'content-type': 'application/json' } }),
    })
    try {
      for await (const _chunk of adapter.stream({ provider: 'freecode', model: 'free', messages: [{ role: 'user', content: 'hi' }] } as never)) { /* consume */ }
      throw new Error('expected stream to throw')
    } catch (error) {
      expect(error).toMatchObject({ code: 'AUTH', failure: { status: 403 } })
      const message = (error as Error).message
      expect(message).toContain('HTTP 403')
      expect(message).toContain('desktop_client_required')
      expect(message).toContain('不会绕过官方校验')
      expect(message).not.toContain('relay-key-secret')
    }
    expect(freecodeRelayErrorDetail('{"type":"error","error":{"message":"busy","code":"rate_limited"}}')).toBe('busy [rate_limited]')
    expect(freecodeRelayErrorDetail('plain failure')).toBe('plain failure')
    expect(freecodeRelayErrorDetail('')).toBe('')
  })

  it('网络失败归为 TRANSPORT；取消信号透传不伪装成网络错误', async () => {
    const adapter = new FreecodeAdapter({ readConfig: () => makeConfig(), fetchImpl: async () => { throw new TypeError('fetch failed') } })
    await expect(async () => {
      for await (const _chunk of adapter.stream({ provider: 'freecode', model: 'free', messages: [] } as never)) { /* consume */ }
    }).rejects.toMatchObject({ code: 'TRANSPORT', message: expect.stringContaining('Freecode 桌面端正在运行') })
    const controller = new AbortController()
    controller.abort()
    const abortError = Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })
    const aborted = new FreecodeAdapter({ readConfig: () => makeConfig(), fetchImpl: async () => { throw abortError } })
    await expect(async () => {
      for await (const _chunk of aborted.stream({ provider: 'freecode', model: 'free', messages: [], signal: controller.signal } as never)) { /* consume */ }
    }).rejects.toBe(abortError)
  })
})
