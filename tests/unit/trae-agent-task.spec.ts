/**
 * TRAE 官方客户端对话通道 create_agent_task（src/trae-agent-task*.ts + TraeAdapter 接线）行为测试。
 *
 * 背景（GitHub issue #292）：上游对旧 llm_utils_chat 明文接口返回 HTTP 403
 * {"code":4011,"message":"access_rejected [U002]"}，而官方桌面客户端使用的
 * POST /api/agent/v3/create_agent_task（AES-256-GCM 加密体 + 桌面 3.4.x 请求头）正常出字。
 *
 * 本文件全部使用注入 fetch 桩，不发真实网络请求；判据落在可观测行为与返回值上。
 */

import { describe, expect, it, vi } from 'vitest'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { TraeAdapter } from '../../src/trae-adapter.js'
import { TRAE } from '../../src/trae-product.js'
import type { TraeCredential } from '../../src/trae.js'
import {
  TOOL_RESULT_FOLLOWUP_NOTE,
  buildAgentTaskHeaders,
  buildAgentTaskRequest,
  crc32Hex,
  deriveAgentTaskConversationId,
  isTraeAgentTaskChatEnabled,
  openAgentTaskStreamResponse,
} from '../../src/trae-agent-task.js'
import { V3_PATH, offeredOf, seal, unseal, v3Body } from '../../src/trae-agent-task-wire.js'

type Dict = Record<string, any>

const FIXED_SALT = Buffer.from('0102030405060708', 'hex')
const FIXED_NONCE = Buffer.from('0a0b0c0d0e0f101112131415', 'hex')
const FIXED_AT = 1790000000

function makeCred(uid = '100000000000001'): TraeCredential {
  return {
    access_token: 'AT-' + uid.slice(-4),
    refresh_token: 'RT',
    expires_at: String(Date.now() + 7_200_000),
    uid,
    nickname: '测试账号',
    machine_id: 'a'.repeat(32),
    device_id: 'c'.repeat(32),
  } as TraeCredential
}

/** 把上游 agent 事件序列编码为 SSE Response（默认末尾补 turn_completion）。 */
function agentSse(events: Array<[string, unknown]>, withCompletion = true): Response {
  const list = [...events]
  if (withCompletion) list.push(['turn_completion', { finish_reason: 'end_turn', task_completion: true }])
  const body = list.map(([name, data]) => 'event: ' + name + '\ndata: ' + JSON.stringify(data) + '\n\n').join('')
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

/** 典型一问一答上游事件流（注意 thought 事件里正文放在 thought 字段）。 */
function textReplyEvents(text: string): Array<[string, unknown]> {
  return [
    ['thought', { thought: text, reasoning_content: '想一下' }],
    ['token_usage', { prompt_tokens: 120, completion_tokens: 12, cache_read_input_tokens: 40, completion_tokens_details: { reasoning_tokens: 5 } }],
  ]
}

function decodeLastAgentRequest(init: RequestInit): { headers: Dict, body: Dict } {
  const headers: Dict = {}
  new Headers(init.headers).forEach((v, k) => { headers[k.toLowerCase()] = v })
  const pin = headers['x-request-pin'] as string
  const at = headers['x-requested-at'] as string
  const plain = unseal(String(init.body), pin, at)
  return { headers, body: JSON.parse(plain) as Dict }
}

function isAgentTaskUrl(url: string): boolean {
  return url.endsWith(V3_PATH)
}

interface HarnessOpts {
  responses: Array<Response | (() => Response | Promise<Response>)>
  chatTransport?: 'agent-task' | 'legacy'
  withPool?: boolean
  credential?: TraeCredential
  remoteModels?: Array<{ id: string, name: string, multimodal?: boolean, maxMode?: boolean }>
  readImage?: (ref: unknown) => Promise<{ data: Uint8Array, mediaType: string } | undefined>
}

function makeHarness(opts: HarnessOpts) {
  const queue = [...opts.responses]
  const fetcher = vi.fn(async (_url: string, _init?: RequestInit) => {
    const next = queue.shift()
    if (next === undefined) throw new Error('unexpected extra fetch call: ' + String(_url))
    return typeof next === 'function' ? await next() : next
  })
  const refresh = vi.fn(async () => {})
  const cred = opts.credential ?? makeCred()
  const pool = {
    findAccountIdByCredential: vi.fn(async (_provider: string, token: string) => (token === cred.access_token ? 'acc-1' : 'acc-2')),
    updateModelRateLimit: vi.fn(async () => {}),
    getAvailableAccount: vi.fn(async () => ({
      entry: { id: 'acc-2', credentialRef: 'TRAE_ACCOUNT_2' },
      credential: makeCred('100000000000002'),
    })),
    disabledModelsFor: () => new Set<string>(),
  }
  const adapter = new TraeAdapter({
    ...(opts.chatTransport !== undefined ? { chatTransport: opts.chatTransport } : {}),
    credentialRef: 'TRAE_ACCESS_TOKEN' as never,
    resolveCredential: async () => cred,
    refresh,
    fetchImpl: fetcher as unknown as typeof fetch,
    product: TRAE,
    fetchRemoteModels: async () => opts.remoteModels ?? [{ id: 'deepseek-v4.1-flash-1214', name: 'DS' }] as any,
    ...(opts.withPool ? { accountPool: pool as never } : {}),
    ...(opts.readImage ? { readImage: opts.readImage } : {}),
  })
  return { adapter, fetcher, refresh, pool }
}

async function drain(adapter: TraeAdapter, options?: Partial<GenerateOptions>): Promise<StreamChunk[]> {
  const out: StreamChunk[] = []
  const o = {
    model: 'deepseek-v4.1-flash-1214',
    messages: [{ role: 'user', content: '你好' }],
    ...options,
  } as unknown as GenerateOptions
  for await (const ch of adapter.stream(o)) out.push(ch)
  return out
}

function joinedText(chunks: StreamChunk[]): string {
  return chunks
    .filter((c): c is Extract<StreamChunk, { type: 'text-delta' }> => c.type === 'text-delta')
    .map(c => c.text)
    .join('')
}

describe('wire 协议：AES-256-GCM 加解密与 v3Body 形态', () => {
  it('seal/unseal 往返一致，pin 是 8 字节盐 hex，at 是 unix 秒字符串', () => {
    const plain = JSON.stringify({ hello: '中文测试', n: 1 })
    const s = seal(plain, { salt: FIXED_SALT, nonce: FIXED_NONCE, at: FIXED_AT })
    expect(s.pin).toBe('0102030405060708')
    expect(s.at).toBe(String(FIXED_AT))
    expect(s.body).not.toContain('中文')
    expect(unseal(s.body, s.pin, s.at)).toBe(plain)
    const r1 = seal(plain)
    const r2 = seal(plain)
    expect(r1.body).not.toBe(r2.body)
    expect(unseal(r1.body, r1.pin, r1.at)).toBe(plain)
    expect(() => unseal(s.body, 'ffffffffffffffff', s.at)).toThrow()
    expect(() => unseal(s.body, s.pin, String(FIXED_AT + 1))).toThrow()
  })

  it('v3Body：system 进 raw_rules、mcp_tool_name 是 map、工具 input_schema 为 JSON 字符串', () => {
    const body = v3Body({
      messages: [{ role: 'system', content: 'SYS_PROMPT' }, { role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'get_weather', description: '天气', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }],
    }, { token: 'TK', uid: '123456', deviceId: '123456789012345' }, 'deepseek-v4.1-flash-1214', { conv: '11111111-2222-3333-4444-555555555555' })!
    expect(body).not.toBeNull()
    expect(body['agent_type']).toBe('solo_agent')
    expect(body['mode_type']).toBe(2)
    expect(body['model_name']).toBe('deepseek-v4.1-flash-1214')
    expect(body['conversation_id']).toBe('11111111-2222-3333-4444-555555555555')
    expect(body['raw_rules']).toEqual([{ file_path: 'SYSTEM_INSTRUCTIONS.md', content: 'SYS_PROMPT', rule_type: 'always_apply' }])
    expect(Array.isArray(body['mcp_tool_name'])).toBe(false)
    expect(body['mcp_tool_name']).toEqual({ client: ['get_weather'] })
    const mcpList = body['mcp_tool_list'] as Array<Dict>
    expect(mcpList[0]!.server_name).toBe('client')
    expect(mcpList[0]!.tools[0].name).toBe('get_weather')
    expect(JSON.parse(mcpList[0]!.tools[0].input_schema)).toMatchObject({ type: 'object' })
    expect(String(body['query'])).toContain('run_mcp')
    expect(String(body['query'])).not.toContain('SYS_PROMPT')
  })

  it('offeredOf：tool_choice none 清空工具，指定函数只开放该函数', () => {
    const tools = [{ type: 'function', function: { name: 'a' } }, { type: 'function', function: { name: 'b' } }]
    expect(offeredOf({ tools, tool_choice: 'none' })).toEqual([])
    expect(offeredOf({ tools, tool_choice: { type: 'function', function: { name: 'b' } } }).map(t => t.name)).toEqual(['b'])
    expect(offeredOf({ tools, tool_choice: 'auto' }).map(t => t.name)).toEqual(['a', 'b'])
  })
})

describe('buildAgentTaskRequest：出站头、模型名归一、工具 schema、尾注与图片', () => {
  it('请求打到 create_agent_task，头为官方客户端 UA/版本 + 15 位派生设备号，体可用 pin 解开', async () => {
    const req = await buildAgentTaskRequest(makeCred(), TRAE, {
      model: 'foo-model__dev',
      messages: [{ role: 'user', content: '你好' }],
      reasoningEffort: 'high',
      sessionId: 'sess-1',
    })
    expect(req.url).toBe(TRAE.agentHost + V3_PATH)
    const lower: Dict = {}
    for (const [k, v] of Object.entries(req.headers)) lower[k.toLowerCase()] = v
    expect(lower['user-agent']).toBe('TraeClient/TTNet')
    expect(lower['app-version']).toBe('3.4.38')
    expect(lower['x-app-version']).toBe('3.4.38')
    expect(lower['x-request-pin']).toMatch(/^[0-9a-f]{16}$/)
    expect(lower['x-requested-at']).toMatch(/^\d{10}$/)
    const devKey = Object.keys(lower).find(k => k === ['x', 'device', 'id'].join('-'))!
    expect(lower[devKey]).toMatch(/^\d{15}$/)
    expect(lower['x-machine-id']).toBeTruthy()

    const plain = unseal(req.body, lower['x-request-pin'], lower['x-requested-at'])
    const body = JSON.parse(plain) as Dict
    expect(body.model_name).toBe('foo-model')
    expect(body.config_name).toBe('foo-model')
    expect(body.reasoning_effort_level).toBe('high')
    expect(body.session_id).toBe('sess-1')
    expect(body.conversation_id).toBe(deriveAgentTaskConversationId('sess-1'))
  })

  it('会话 conversation_id 对同一 sessionId 稳定、不同 sessionId 不同；maxMode 写 mode_type=1', async () => {
    const mk = async (sessionId: string | undefined, maxMode?: boolean) => buildAgentTaskRequest(makeCred(), TRAE, {
      model: 'm1', messages: [{ role: 'user', content: 'hi' }], sessionId, maxMode,
    })
    const a1 = await mk('s-a')
    const a2 = await mk('s-a')
    const b = await mk('s-b')
    const dec = (r: { headers: Record<string, string>, body: string }) => JSON.parse(unseal(r.body, r.headers['X-Request-Pin'], r.headers['X-Requested-At'])) as Dict
    expect(dec(a1).conversation_id).toBe(dec(a2).conversation_id)
    expect(dec(a1).conversation_id).not.toBe(dec(b).conversation_id)
    const m = dec(await mk('s-a', true))
    expect(m.mode_type).toBe(1)
    expect(m.model_selection_strategy).toBe('max')
  })

  it('非 object 根级 parameters 被归一为合法 object schema，且不污染调用方 tools 对象', async () => {
    const tools = [
      { type: 'function', function: { name: 'no_params' } },
      { type: 'function', function: { name: 'arr_params', parameters: { type: 'array', items: { type: 'string' } } } },
      { type: 'function', function: { name: 'missing_type', parameters: { properties: { x: { type: 'number' } } } } },
    ]
    const snapshot = JSON.stringify(tools)
    const req = await buildAgentTaskRequest(makeCred(), TRAE, { model: 'm1', messages: [{ role: 'user', content: 'hi' }], tools })
    expect(JSON.stringify(tools)).toBe(snapshot)
    const body = JSON.parse(unseal(req.body, req.headers['X-Request-Pin'], req.headers['X-Requested-At'])) as Dict
    const mcpTools = body.mcp_tool_list[0].tools as Array<Dict>
    expect(mcpTools.map(t => t.name)).toEqual(['no_params', 'arr_params', 'missing_type'])
    for (const t of mcpTools) {
      const sch = JSON.parse(t.input_schema)
      expect(sch.type).toBe('object')
      expect(sch.properties).toBeTruthy()
    }
    expect(JSON.parse(mcpTools[2]!.input_schema).properties.x).toEqual({ type: 'number' })
  })

  it('存在工具结果时尾注位于 toolNote 之后，且 query/user_input/render_context.variables 四处同步', async () => {
    const req = await buildAgentTaskRequest(makeCred(), TRAE, {
      model: 'm1',
      tools: [{ name: 'get_weather', parameters: { type: 'object', properties: {} } }],
      messages: [
        { role: 'user', content: '北京天气' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"北京"}' } }] },
        { role: 'tool', tool_call_id: 'call_1', content: '-3°C 晴' },
      ],
    })
    const body = JSON.parse(unseal(req.body, req.headers['X-Request-Pin'], req.headers['X-Requested-At'])) as Dict
    const vars = JSON.parse(body.render_context.variables)
    for (const text of [
      JSON.parse(body.query)[0].data.content,
      body.user_input.messages[0].text_content,
      JSON.parse(body.user_input.query)[0].data.content,
      vars.input,
      vars.raw_input,
    ]) {
      expect(text).toContain('Tool result (call_id=call_1')
      expect(text).toContain('-3°C 晴')
      expect(text.endsWith(TOOL_RESULT_FOLLOWUP_NOTE)).toBe(true)
      expect(text.indexOf('run_mcp')).toBeLessThan(text.indexOf(TOOL_RESULT_FOLLOWUP_NOTE))
    }
  })

  it('图片经 get_resource_upload_url → PUT(CRC32) → commit 上传，image_id 进 user_input.messages，超限时快速失败', async () => {
    const png1 = Buffer.from('fake-png-bytes-1')
    const png2 = Buffer.from('fake-png-bytes-2')
    const u1 = 'data:image/png;base64,' + png1.toString('base64')
    const u2 = 'data:image/png;base64,' + png2.toString('base64')
    const calls: Array<{ url: string, init: RequestInit }> = []
    const mockFetch = vi.fn(async (input: any, init?: RequestInit) => {
      const url = String(input)
      calls.push({ url, init: init ?? {} })
      if (url.endsWith('/api/ide/v1/get_resource_upload_url')) {
        const n = calls.filter(c => c.url.endsWith('/get_resource_upload_url')).length
        return new Response(JSON.stringify({
          Result: {
            store_infos: [{ store_uri: 'oid/' + n, auth: 'auth-' + n, override_resource_id: 'res-' + n }],
            upload_hosts: ['https://up.example'],
            session_key: 'sk-' + n,
          },
        }), { status: 200 })
      }
      if (url.startsWith('https://up.example/')) {
        const h = new Headers(init?.headers)
        const expectedPng = url.endsWith('/1') ? png1 : png2
        expect(h.get('Authorization')).toBe('auth-' + (url.endsWith('/1') ? '1' : '2'))
        expect(h.get('Content-CRC32')).toBe(crc32Hex(expectedPng))
        expect(Buffer.from(init?.body as Uint8Array).equals(expectedPng)).toBe(true)
        return new Response('', { status: 200 })
      }
      if (url.endsWith('/api/ide/v1/commit_resource_upload_result')) {
        return new Response(JSON.stringify({ Result: {} }), { status: 200 })
      }
      if (isAgentTaskUrl(url)) {
        return agentSse(textReplyEvents('看到了'))
      }
      throw new Error('unexpected url ' + url)
    })
    const cred = makeCred()
    const opts = {
      fetchImpl: mockFetch as unknown as typeof fetch,
      model: 'm1',
      messages: [{ role: 'user', content: [{ type: 'text', text: '哪张先？' }, { type: 'image_url', image_url: { url: u1 } }, { type: 'image_url', image_url: { url: u2 } }] }],
    }
    const r1 = await openAgentTaskStreamResponse(cred, TRAE, opts)
    await r1.text()
    const agentCall = calls.find(c => isAgentTaskUrl(c.url))!
    const decoded = decodeLastAgentRequest(agentCall.init)
    const imgs = (decoded.body.user_input.messages as Dict[]).filter(m => m.type === 'image').map(m => m.image_id)
    expect(imgs).toEqual(['res-1', 'res-2'])
    expect(calls.filter(c => c.url.endsWith('/get_resource_upload_url')).length).toBe(2)
    expect(String(decoded.body.query)).toContain('哪张先？')

    const before = mockFetch.mock.calls.length
    await expect(buildAgentTaskRequest(cred, TRAE, { ...opts, maxImageBytes: 4 })).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    expect(mockFetch.mock.calls.length).toBe(before)
    expect(crc32Hex(Buffer.from('123456789'))).toBe('cbf43926')
  })

  it('开关矩阵：默认 agent-task；legacy / llm_utils_chat / off / 0（忽略大小写空格）回退旧通道', () => {
    expect(isTraeAgentTaskChatEnabled({})).toBe(true)
    for (const v of ['legacy', ' LEGACY ', 'llm_utils_chat', 'off', '0']) {
      expect(isTraeAgentTaskChatEnabled({ DSH_TRAE_CHAT_TRANSPORT: v })).toBe(false)
    }
    expect(isTraeAgentTaskChatEnabled({ DSH_TRAE_CHAT_TRANSPORT: 'agent-task' })).toBe(true)
  })
})

describe('TraeAdapter 经 create_agent_task 端到端（mock 上游 SSE → StreamChunk）', () => {
  it('默认走 create_agent_task；thought 事件正文取 d.thought、reasoning_content 取思考，usage 字段齐全', async () => {
    const { adapter, fetcher, refresh } = makeHarness({ responses: [agentSse(textReplyEvents('一切正常'))] })
    const chunks = await drain(adapter)
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(String(fetcher.mock.calls[0]![0])).toContain(V3_PATH)
    expect(joinedText(chunks)).toBe('一切正常')
    const reasoning = chunks.filter(c => c.type === 'reasoning-delta').map(c => (c as any).text).join('')
    expect(reasoning).toContain('想一下')
    const usage = chunks.find(c => c.type === 'usage') as any
    expect(usage.usage.outputTokens).toBe(12)
    expect(usage.usage.cacheReadTokens).toBe(40)
    expect(usage.usage.inputTokens).toBe(80)
    expect(usage.usage.reasoningTokens).toBe(5)
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } })
    expect(refresh).not.toHaveBeenCalled()
    const dec = decodeLastAgentRequest(fetcher.mock.calls[0]![1] as RequestInit)
    expect(String(dec.body.query)).toContain('你好')
  })

  it('chatTransport: legacy、env DSH_TRAE_CHAT_TRANSPORT=legacy、以及显式 agent-task 覆盖 env 的路由正确', async () => {
    const prev = process.env.DSH_TRAE_CHAT_TRANSPORT
    try {
      const h1 = makeHarness({ chatTransport: 'legacy', responses: [new Response('event:done\ndata:{"finish_reason":"stop"}\n\n', { status: 200 })] })
      await drain(h1.adapter)
      expect(String(h1.fetcher.mock.calls[0]![0])).toContain('llm_utils_chat')

      process.env.DSH_TRAE_CHAT_TRANSPORT = 'legacy'
      const h2 = makeHarness({ responses: [new Response('event:done\ndata:{"finish_reason":"stop"}\n\n', { status: 200 })] })
      await drain(h2.adapter)
      expect(String(h2.fetcher.mock.calls[0]![0])).toContain('llm_utils_chat')

      const h3 = makeHarness({ chatTransport: 'agent-task', responses: [agentSse(textReplyEvents('ok'))] })
      await drain(h3.adapter)
      expect(String(h3.fetcher.mock.calls[0]![0])).toContain(V3_PATH)

      const h4 = makeHarness({ chatTransport: 'agent-task', responses: [agentSse(textReplyEvents('prep'))] })
      const prepared = await h4.adapter.prepareCall('trae', 'deepseek-v4.1-flash-1214')
      const out: StreamChunk[] = []
      for await (const ch of prepared.stream({ model: 'deepseek-v4.1-flash-1214', messages: [{ role: 'user', content: 'hi' }] } as unknown as GenerateOptions)) out.push(ch)
      expect(String(h4.fetcher.mock.calls[0]![0])).toContain(V3_PATH)
      expect(joinedText(out)).toBe('prep')
    } finally {
      if (prev === undefined) delete process.env.DSH_TRAE_CHAT_TRANSPORT
      else process.env.DSH_TRAE_CHAT_TRANSPORT = prev
    }
  })

  it('工具调用：run_mcp 参数分片聚合 + 解包回业务工具名与参数，finish=tool_calls', async () => {
    const events: Array<[string, unknown]> = [
      ['tool_call', { toolcall_id: 'tc-1', tool_name: 'run_mcp', arguments: '{"server_name":"client",' }],
      ['tool_call', { toolcall_id: 'tc-1', tool_name: 'run_mcp', arguments: '"tool_name":"get_weather","args":{"city":"北京"}}' }],
      ['token_usage', { prompt_tokens: 200, completion_tokens: 30 }],
      ['turn_completion', { finish_reason: 'tool_use', task_completion: false }],
    ]
    const { adapter, fetcher } = makeHarness({ responses: [agentSse(events, false)] })
    const chunks = await drain(adapter, {
      tools: [{ name: 'get_weather', description: '查天气', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }],
    } as Partial<GenerateOptions>)
    const blockEnd = chunks.find(c => c.type === 'block-end' && (c as any).block?.type === 'tool-call') as any
    expect(blockEnd).toBeTruthy()
    expect(blockEnd.block.name).toBe('get_weather')
    expect(JSON.parse(blockEnd.block.arguments)).toEqual({ city: '北京' })
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'tool-calls' } })
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('adapter.stream 传给桥接的 tools schema 不被 transformToSOLOBody 原地序列化成字符串', async () => {
    const { adapter, fetcher } = makeHarness({ responses: [agentSse(textReplyEvents('好的'))] })
    await drain(adapter, {
      tools: [{ name: 'get_weather', description: '查天气', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }],
    } as Partial<GenerateOptions>)
    expect(fetcher).toHaveBeenCalledTimes(1)
    const dec = decodeLastAgentRequest(fetcher.mock.calls[0]![1] as RequestInit)
    const mcpTools = dec.body.mcp_tool_list[0].tools as Array<Dict>
    const sch = JSON.parse(mcpTools[0].input_schema)
    expect(sch.type).toBe('object')
    expect(sch.properties.city).toEqual({ type: 'string' })
    expect(sch.required).toEqual(['city'])
  })

  it('工具名纠偏：直接喊 client_get_weather 时映射回已声明工具名', async () => {
    const events: Array<[string, unknown]> = [
      ['tool_call', { toolcall_id: 'tc-9', tool_name: 'client_get_weather', arguments: '{"city":"上海"}' }],
    ]
    const { adapter } = makeHarness({ responses: [agentSse(events)] })
    const chunks = await drain(adapter, {
      tools: [{ name: 'get_weather', description: '查天气', parameters: { type: 'object', properties: { city: { type: 'string' } } } }],
    } as Partial<GenerateOptions>)
    const blockEnd = chunks.find(c => c.type === 'block-end' && (c as any).block?.type === 'tool-call') as any
    expect(blockEnd?.block?.name).toBe('get_weather')
  })

  it('max_tokens 结束原因映射为宿主 length / max-tokens', async () => {
    const events: Array<[string, unknown]> = [['thought', { thought: '半截话' }], ['turn_completion', { finish_reason: 'max_tokens' }]]
    const { adapter } = makeHarness({ responses: [agentSse(events, false)] })
    const chunks = await drain(adapter)
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'max-tokens' } })
  })

  it('★ 流内结构化 4011（预缓冲、零产出）：写 soft-rate 冷却并换到第 2 个号成功', async () => {
    const { adapter, fetcher, pool } = makeHarness({
      withPool: true,
      responses: [
        agentSse([['error', { code: 4011, message: 'soft limit' }]], false),
        agentSse(textReplyEvents('二号成功')),
      ],
    })
    const chunks = await drain(adapter)
    expect(joinedText(chunks)).toBe('二号成功')
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(pool.updateModelRateLimit).toHaveBeenCalledTimes(1)
    expect(pool.getAvailableAccount).toHaveBeenCalledTimes(1)
  })

  it('★ 无结构化 code 的提前断流 / 空回答 / null code：抛 SERVER，绝不伪造 4011、不写冷却、不换号、不 refresh', async () => {
    const hA = makeHarness({
      withPool: true,
      responses: [new Response('event: thought\ndata: {"thought":""}\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })],
    })
    await expect(drain(hA.adapter)).rejects.toMatchObject({ code: 'SERVER' })
    expect(hA.fetcher).toHaveBeenCalledTimes(1)
    expect(hA.pool.updateModelRateLimit).not.toHaveBeenCalled()
    expect(hA.pool.getAvailableAccount).not.toHaveBeenCalled()
    expect(hA.refresh).not.toHaveBeenCalled()

    const hB = makeHarness({
      withPool: true,
      responses: [agentSse([['error', { code: null, message: 'upstream worker closed connection' }]], false)],
    })
    await expect(drain(hB.adapter)).rejects.toMatchObject({ code: 'SERVER' })
    expect(hB.fetcher).toHaveBeenCalledTimes(1)
    expect(hB.pool.updateModelRateLimit).not.toHaveBeenCalled()
    expect(hB.pool.getAvailableAccount).not.toHaveBeenCalled()
  })

  it('★ 已产出正文后流中断（无 code）：原样抛错绝不重放/换号（防重复计费与幽灵输出）', async () => {
    const raw = [
      'event: thought\ndata: {"thought":"已产出前半句"}\n\n',
      'event: error\ndata: {"code":null,"message":"connection reset mid-stream"}\n\n',
    ].join('')
    const { adapter, fetcher, pool } = makeHarness({
      withPool: true,
      responses: [new Response(raw, { status: 200, headers: { 'content-type': 'text/event-stream' } })],
    })
    const seen: StreamChunk[] = []
    let err: any
    try {
      for await (const ch of adapter.stream({ model: 'deepseek-v4.1-flash-1214', messages: [{ role: 'user', content: 'hi' }] } as unknown as GenerateOptions)) seen.push(ch)
    } catch (e) { err = e }
    expect(joinedText(seen)).toBe('已产出前半句')
    expect(err).toBeTruthy()
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(pool.updateModelRateLimit).not.toHaveBeenCalled()
    expect(pool.getAvailableAccount).not.toHaveBeenCalled()
  })

  it('agent-task 上游 HTTP 非 2xx 原样透传 status/body 给外层统一处理（HTTP 400 code=4027 映射 INVALID_REQUEST 且带原文）', async () => {
    const { adapter, fetcher, refresh } = makeHarness({
      withPool: false,
      responses: [new Response('{"code":4027,"message":"invalid argument"}', { status: 400, headers: { 'content-type': 'application/json' } })],
    })
    let err: any
    try { await drain(adapter) } catch (e) { err = e }
    expect(err).toBeTruthy()
    expect(err.code).toBe('INVALID_REQUEST')
    expect(String(err.message)).toContain('4027')
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(refresh).not.toHaveBeenCalled()
  })

  it('工具结果回传经完整 serializeTraeMessages 链路进入加密体（role:tool 由 harness tool-result 块展开）', async () => {
    const { adapter, fetcher } = makeHarness({ responses: [agentSse(textReplyEvents('北京现在 -3°C 晴。'))] })
    const chunks = await drain(adapter, {
      messages: [
        { role: 'user', content: [{ type: 'text', text: '北京天气？' }] },
        { role: 'assistant', content: [{ type: 'tool-call', id: 'call_w1', name: 'get_weather', arguments: '{"city":"北京"}' }] },
        { role: 'user', content: [{ type: 'tool-result', toolCallId: 'call_w1', content: [{ type: 'text', text: '-3°C 晴' }] }] },
      ] as unknown as GenerateOptions['messages'],
      tools: [{ name: 'get_weather', description: '查天气', parameters: { type: 'object', properties: { city: { type: 'string' } } } }],
    })
    expect(joinedText(chunks)).toBe('北京现在 -3°C 晴。')
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } })
    const dec = decodeLastAgentRequest(fetcher.mock.calls[0]![1] as RequestInit)
    const queryText = JSON.parse(dec.body.query)[0].data.content as string
    expect(queryText).toContain('-3°C 晴')
    expect(queryText).toContain('call_w1')
    expect(queryText.endsWith(TOOL_RESULT_FOLLOWUP_NOTE)).toBe(true)
  })

  it('多模态模型带图输入经 TraeAdapter.stream 走完整上传链路（inputModalitiesFor 预热）', async () => {
    const png = Buffer.from('tiny-image-bytes')
    const calls: string[] = []
    const fetcher = vi.fn(async (input: any, init?: RequestInit) => {
      const url = String(input)
      calls.push(url)
      if (url.endsWith('/get_resource_upload_url')) {
        return new Response(JSON.stringify({ store_infos: [{ store_uri: 'oid/img_' + Math.random(), auth: 'a1' }], upload_hosts: ['up.example'], session_key: 'sk' }), { status: 200 })
      }
      if (url.startsWith('https://up.example/')) {
        const h = new Headers(init?.headers)
        expect(h.get('Content-CRC32')).toBe(crc32Hex(png))
        return new Response('ok', { status: 200 })
      }
      if (url.endsWith('/commit_resource_upload_result')) return new Response('{}', { status: 200 })
      if (isAgentTaskUrl(url)) return agentSse(textReplyEvents('这是红色'))
      throw new Error('unexpected url ' + url)
    })
    const adapter = new TraeAdapter({
      chatTransport: 'agent-task',
      credentialRef: 'TRAE_ACCESS_TOKEN' as never,
      resolveCredential: async () => makeCred(),
      refresh: async () => {},
      fetchImpl: fetcher as unknown as typeof fetch,
      product: TRAE,
      fetchRemoteModels: async () => [{ id: 'deepseek-v4.1-flash-1214', name: 'DS', multimodal: true } as any],
      readImage: async () => ({ data: new Uint8Array(png), mediaType: 'image/png' }),
    })
    await adapter.listModels('trae')
    const chunks: StreamChunk[] = []
    for await (const ch of adapter.stream({
      model: 'deepseek-v4.1-flash-1214',
      messages: [{ role: 'user', content: [{ type: 'text', text: '什么颜色' }, { type: 'image', attachment: { attachmentId: 'att-1' } }] }],
    } as unknown as GenerateOptions)) chunks.push(ch)
    expect(joinedText(chunks)).toBe('这是红色')
    expect(calls.some(u => u.endsWith(V3_PATH))).toBe(true)
  })
})

describe('buildAgentTaskHeaders 设备代次', () => {
  it('machineIdGeneration > 0 时 machine_id 与第 0 代不同，缺省保持一致', () => {
    const cred = makeCred()
    const h0 = buildAgentTaskHeaders(cred, TRAE, { pin: 'p', at: '1' })
    const h0b = buildAgentTaskHeaders(cred, TRAE, { pin: 'p', at: '1' }, 0)
    const h1 = buildAgentTaskHeaders(cred, TRAE, { pin: 'p', at: '1' }, 1)
    const midKey = Object.keys(h0).find(k => k.toLowerCase() === 'x-machine-id')!
    expect(h0[midKey]).toBe(h0b[midKey])
    expect(h1[midKey]).not.toBe(h0[midKey])
    expect(h0['X-Request-Pin']).toBe('p')
  })
})
