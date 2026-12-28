/**
 * TRAE 官方客户端对话通道 create_agent_task（src/trae-agent-task*.ts + TraeAdapter 接线）行为测试。
 *
 * 背景（GitHub issue #292）：上游对旧 llm_utils_chat 明文接口返回 HTTP 403
 * {"code":4011,"message":"access_rejected [U002]"}，而官方桌面客户端使用的
 * POST /api/agent/v3/create_agent_task（AES-256-GCM 加密体 + 桌面 3.4.x 请求头）正常出字。
 *
 * 本文件全部使用注入 fetch 桩，不发真实网络请求；判据落在可观测行为与返回值上。
 */

import { createDecipheriv, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { TraeAdapter } from '../../src/trae-adapter.js'
import { TRAE } from '../../src/trae-product.js'
import { TRAE_MAX_CONTEXT_TOKENS, TRAE_MAX_OUTPUT_TOKENS, TRAE_MAX_PROMPT_TOKENS, traeSOLOHeaders } from '../../src/trae.js'
import type { TraeCredential } from '../../src/trae.js'
import { SESSION_TITLE_MIN_MAX_TOKENS } from '../../src/session-title.js'
import { REASONING_LOOP_CODE, TOOL_ARGS_INVALID_CODE } from '../../src/sse.js'
import {
  HISTORICAL_IMAGE_PLACEHOLDER,
  TOOL_RESULT_FOLLOWUP_NOTE,
  buildAgentTaskHeaders,
  buildAgentTaskRequest,
  crc32Hex,
  deriveAgentTaskConversationId,
  flattenMessagesWithImages,
  hasCurrentToolResults,
  isTraeAgentTaskChatEnabled,
  openAgentTaskStreamResponse,
} from '../../src/trae-agent-task.js'
import { V3_PATH, __testBaseKey, mergeArgs, offeredOf, seal, turnUsage, unseal, unwrapCall, v3Body, v3Parts } from '../../src/trae-agent-task-wire.js'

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
  remoteModels?: Array<Record<string, unknown> & { id: string, name: string }>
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

  it('★ 加密参数独立校验（M5/M6b）：同 salt 两次 nonce 不同；独立 crypto 按 BASE_KEY XOR salt + 秒级 AAD 解密，毫秒 AAD 解不开', () => {
    // M5：固定 salt 时两次 seal 密文仍必须不同（nonce 必须每次随机）
    const sameSaltA = seal('{"a":1}', { salt: FIXED_SALT, at: FIXED_AT })
    const sameSaltB = seal('{"a":1}', { salt: FIXED_SALT, at: FIXED_AT })
    expect(sameSaltA.pin).toBe(sameSaltB.pin)
    expect(sameSaltA.body).not.toBe(sameSaltB.body)
    expect(Buffer.from(sameSaltA.body, 'base64').subarray(0, 12).equals(Buffer.from(sameSaltB.body, 'base64').subarray(0, 12))).toBe(false)

    // M6b：不调用生产 unseal，直接用 node:crypto 按公开参数独立解出
    const plain = '{"marker":"独立校验","v":42}'
    const s = seal(plain, { salt: FIXED_SALT, nonce: FIXED_NONCE, at: FIXED_AT })
    const baseKey = __testBaseKey()
    const key = Buffer.from(baseKey)
    for (let i = 0; i < 8; i++) key[i] = key[i]! ^ FIXED_SALT[i]!
    const raw = Buffer.from(s.body, 'base64')
    expect(raw.subarray(0, 12).equals(FIXED_NONCE)).toBe(true)
    const openWithAad = (aad: string): string => {
      const d = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12))
      d.setAAD(Buffer.from(aad, 'ascii'))
      d.setAuthTag(raw.subarray(raw.length - 16))
      return Buffer.concat([d.update(raw.subarray(12, raw.length - 16)), d.final()]).toString('utf8')
    }
    expect(openWithAad(String(FIXED_AT))).toBe(plain)
    expect(() => openWithAad(String(FIXED_AT * 1000))).toThrow()
    expect(s.at).toBe(String(FIXED_AT))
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

  it('★ GitHub #301：出站头必须同时带非空的 X-Helios 与 X-Medusa（上游 2026-12-26 新增的 SDK 头校验）', async () => {
    const req = await buildAgentTaskRequest(makeCred(), TRAE, {
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'hi' }],
      sessionId: 'sess-301',
    })
    const lower: Dict = {}
    for (const [k, v] of Object.entries(req.headers)) lower[k.toLowerCase()] = v
    // 缺任一个都是 HTTP 403 4011 access_rejected [U002]（本机 4 账号 A/B 实测）
    expect(lower['x-helios']).toBeTruthy()
    expect(lower['x-medusa']).toBeTruthy()
    // 空串等同于缺失（实测 '' 仍 403）⇒ 值必须非空白
    expect(String(lower['x-helios']).trim()).not.toBe('')
    expect(String(lower['x-medusa']).trim()).not.toBe('')
    // 形状只是「像 trace」，上游当前只校验存在且非空；这里锁形状便于将来对齐真实格式
    expect(String(lower['x-helios'])).toMatch(/^1:[0-9a-f]+:[0-9a-f]+$/)
    expect(String(lower['x-medusa'])).toMatch(/^m[0-9a-f]+$/)
    // 每次请求重新生成（与 X-Custom-Trace-Id 同批），不是写死的常量
    const req2 = await buildAgentTaskRequest(makeCred(), TRAE, {
      model: 'kimi-k3.2-flash',
      messages: [{ role: 'user', content: 'hi' }],
      sessionId: 'sess-301',
    })
    const l2: Dict = {}
    for (const [k, v] of Object.entries(req2.headers)) l2[k.toLowerCase()] = v
    expect(l2['x-helios']).not.toBe(lower['x-helios'])
    expect(l2['x-medusa']).not.toBe(lower['x-medusa'])
    /**
     * 注入位置守卫（对抗审计 C7 实测无牙）：这两个头属于 **`create_agent_task` 网关**，
     * 不能下沉到 `traeSOLOHeaders`（旧 `llm_utils_chat` / 签到 / SOLO 端点共用它）。
     * 理由：legacy 端点即使带上两头仍 403（本机实测），带过去只是把无关头喂给别的端点。
     * 若将来有人「为省事」把它们放进 `traeSOLOHeaders` 靠 spread 继承，这条会红。
     */
    const solo = traeSOLOHeaders(makeCred(), TRAE, true)
    const soloLower = Object.keys(solo).map(k => k.toLowerCase())
    expect(soloLower).not.toContain('x-helios')
    expect(soloLower).not.toContain('x-medusa')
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
    expect(m.model_auto_selection).toEqual({ strategy: 'max', fallback_to_advance_model: null, entitlement_id: null })
    expect(m.context_window_size).toBe(TRAE_MAX_CONTEXT_TOKENS)
    expect(m.prompt_max_tokens).toBe(TRAE_MAX_PROMPT_TOKENS)
    expect(m.max_tokens).toBe(TRAE_MAX_OUTPUT_TOKENS)
  })

  it('★ M9a/X6 守卫：function 按 channelFor 通道下发、agent_type 按通道映射，maxMode 自定义上下文与输出上限生效', async () => {
    const decOf = async (opts: Record<string, unknown>) => {
      const r = await buildAgentTaskRequest(makeCred(), TRAE, { model: 'm1', messages: [{ role: 'user', content: 'hi' }], ...opts })
      return JSON.parse(unseal(r.body, r.headers['X-Request-Pin'], r.headers['X-Requested-At'])) as Dict
    }
    const c1 = await decOf({ channel: 'chat_v3' })
    expect(c1.function).toBe('chat_v3')
    expect(c1.agent_type).toBe('solo_agent')
    expect(c1.mode_type).toBe(0)
    const c2 = await decOf({ channel: 'code_reviewer' })
    expect(c2.function).toBe('code_reviewer')
    expect(c2.agent_type).toBe('code_reviewer')
    const c3 = await decOf({ channel: 'solo_coder', maxMode: true, maxContextWindow: 500_000, maxModeOutputTokens: 32_000 })
    expect(c3.function).toBe('solo_coder')
    expect(c3.mode_type).toBe(1)
    expect(c3.context_window_size).toBe(500_000)
    expect(c3.prompt_max_tokens).toBe(TRAE_MAX_PROMPT_TOKENS)
    expect(c3.max_tokens).toBe(32_000)
    expect(c3.model_auto_selection).toEqual({ strategy: 'max', fallback_to_advance_model: null, entitlement_id: null })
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
    /**
     * GitHub #301：两个非流式 JSON 端点（`get_resource_upload_url` / `commit_resource_upload_result`）
     * 都走 `plainApiHeaders`（= `buildAgentTaskHeaders` 删掉一次性加密字段）。上游的 SDK 请求形状校验
     * 不分端点 ⇒ 两头必须仍在。
     *
     * ⚠️ 断言放在 mock 内部会在失败时被 `uploadImageBytes` 的 catch 包成
     * `ImageUploadHttpError(502,'图片上传响应解析失败…')`，把方向指错。故这里只**收集** headers，
     * 真正的断言放到 `await r1.text()` 之后（见下）。
     */
    const jsonApiHeaders: Array<{ url: string, headers: Headers }> = []
    const mockFetch = vi.fn(async (input: any, init?: RequestInit) => {
      const url = String(input)
      calls.push({ url, init: init ?? {} })
      if (url.endsWith('/api/ide/v1/get_resource_upload_url')) {
        jsonApiHeaders.push({ url, headers: new Headers(init?.headers) })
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
        jsonApiHeaders.push({ url, headers: new Headers(init?.headers) })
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
    // GitHub #301：两个非流式 JSON 端点都必须带两个新网关头（且不带一次性加密字段）
    // 每张图一轮 upload-url → PUT → commit，两张图各一次；不锁顺序细节，只锁「两类端点都被覆盖」
    const kinds = jsonApiHeaders.map(x => x.url.endsWith('/commit_resource_upload_result') ? 'commit' : 'upload-url')
    expect(kinds.filter(k => k === 'upload-url')).toHaveLength(2)
    expect(kinds.filter(k => k === 'commit')).toHaveLength(2)
    for (const { url, headers } of jsonApiHeaders) {
      expect(headers.get('X-Helios'), `${url} 缺 X-Helios`).toBeTruthy()
      expect(headers.get('X-Medusa'), `${url} 缺 X-Medusa`).toBeTruthy()
      expect(headers.get('X-Request-Pin'), `${url} 不该带一次性加密字段`).toBeNull()
    }
    const agentCall = calls.find(c => isAgentTaskUrl(c.url))!
    const decoded = decodeLastAgentRequest(agentCall.init)
    const imgs = (decoded.body.user_input.messages as Dict[]).filter(m => m.type === 'image').map(m => m.image_id)
    expect(imgs).toEqual(['res-1', 'res-2'])
    expect(calls.filter(c => c.url.endsWith('/get_resource_upload_url')).length).toBe(2)
    expect(String(decoded.body.query)).toContain('哪张先？')
    // [Image #1] / [Image #2] 编号与 user_input.messages 里 image_id 顺序严格对应
    const qItems = JSON.parse(decoded.body.query) as Array<Dict>
    const qContent = String(qItems[0]!.data.content)
    expect(qContent.indexOf('[Image #1]')).toBeGreaterThanOrEqual(0)
    expect(qContent.indexOf('[Image #1]')).toBeLessThan(qContent.indexOf('[Image #2]'))
    const uiMsgs = decoded.body.user_input.messages as Dict[]
    const textBlock = String(uiMsgs.find(m => m.type === 'text')!.text_content)
    expect(textBlock.indexOf('[Image #1]')).toBeLessThan(textBlock.indexOf('[Image #2]'))
    expect(uiMsgs.filter(m => m.type === 'image').map(m => m.image_id)).toEqual(['res-1', 'res-2'])
    expect(qItems.filter(i => i.type === 'image').map(i => i.data.image_id)).toEqual(['res-1', 'res-2'])
    // 带图分支 custom_agent_prompt 与无图分支一致（系统提示写进 raw_rules 与 variables）
    expect(decoded.body.raw_rules).toEqual([])
    expect(JSON.parse(decoded.body.render_context.variables).custom_agent_prompt).toBeNull()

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

  it('★ 无可见产出的空回答 / 未收到 turn_completion 提前断流：同账号重试一次后仍空抛 TRANSPORT（upstream returned no events），不写冷却、不换号、不 refresh', async () => {
    const emptyStream = () => new Response('event: thought\ndata: {"thought":""}\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
    const hA = makeHarness({ withPool: true, responses: [emptyStream(), emptyStream()] })
    let errA: any
    try { await drain(hA.adapter) } catch (e) { errA = e }
    expect(errA).toBeTruthy()
    expect(String(errA.message)).toContain('upstream returned no events')
    expect(errA.code).not.toBe('QUOTA_EXCEEDED')
    expect(hA.fetcher).toHaveBeenCalledTimes(2)
    expect(hA.pool.updateModelRateLimit).not.toHaveBeenCalled()
    expect(hA.pool.getAvailableAccount).not.toHaveBeenCalled()
    expect(hA.refresh).not.toHaveBeenCalled()

    // 第一次空断流、第二次正常出字 ⇒ 自动恢复成功（对齐 legacy 空响应重试语义）
    const hRec = makeHarness({ withPool: true, responses: [emptyStream(), agentSse(textReplyEvents('恢复成功'))] })
    const recChunks = await drain(hRec.adapter)
    expect(joinedText(recChunks)).toBe('恢复成功')
    expect(hRec.fetcher).toHaveBeenCalledTimes(2)
    expect(hRec.pool.updateModelRateLimit).not.toHaveBeenCalled()
    expect(hRec.pool.getAvailableAccount).not.toHaveBeenCalled()

    // 上游显式发 event:error 且 code=null（非空断流标记）⇒ 直接 SERVER，不重试不换号不写冷却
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
    expect(err.code).toBe('SERVER')
    expect(String(err.message)).toContain('输出中断')
    expect(String(err.message)).not.toContain('4011')
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(pool.updateModelRateLimit).not.toHaveBeenCalled()
    expect(pool.getAvailableAccount).not.toHaveBeenCalled()
    expect(pool.updateModelRateLimit.mock.calls.flat().join(',')).not.toContain('4011')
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

/* ════════════════════════════════════════════════════════════════════════════
 * PR #294 审查（review-294）补充守卫：默认路径（不传 chatTransport，走新通道）行为覆盖
 * 与 15 项无牙变异 + 审查 B/C/D/E 项的行为级断言。
 * ════════════════════════════════════════════════════════════════════════════ */

const REVIEW_ENV_KEYS = [
  'DSH_TRAE_CHAT_TRANSPORT', 'DSH_TRAE_MAX_MODE', 'DSH_TRAE_MAX_MODELS',
  'DSH_TRAE_MAX_COMPLETION_TOKENS', 'DSH_TRAE_IMAGE_UPLOAD_TIMEOUT_MS', 'DSH_REASONING_LOOP_GUARD',
]
function cleanReviewEnv() {
  for (const k of REVIEW_ENV_KEYS) delete process.env[k]
}
afterEach(() => {
  cleanReviewEnv()
  vi.restoreAllMocks()
})

const TOOLS_WEATHER_DSH = [
  { name: 'get_weather', description: '查天气', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } },
] as const
const TOOLS_WEATHER = [
  { type: 'function', function: { name: 'get_weather', description: '查天气', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } },
] as const

function toolCallReply(callId: string, name: string, args: string): Array<[string, unknown]> {
  return [['tool_call', { toolcall_id: callId, tool_name: name, arguments: args }]]
}

function finishReasonOf(chunks: StreamChunk[]): Dict {
  const last = chunks[chunks.length - 1] as any
  expect(last && last.type).toBe('finish')
  return last.reason as Dict
}

function blocksOf(chunks: StreamChunk[], kind: string): any[] {
  return chunks
    .filter((c: any) => c.type === 'block-end' && c.block && c.block.type === kind)
    .map((c: any) => c.block)
}

describe('审查补守卫：加密与官方身份头（X1）', () => {
  it('X1 官方客户端头逐字段存在且不被 SOLO 默认头覆盖', () => {
    const h = buildAgentTaskHeaders(makeCred(), TRAE, { pin: '0123456789abcdef', at: '1790000000' })
    expect(h['User-Agent']).toBe('TraeClient/TTNet')
    expect(h['App-Version']).toBe('3.4.38')
    expect(h['X-App-Version']).toBe('3.4.38')
    expect(h['X-Ide-Version']).toBe('3.4.38')
    expect(h['X-Ide-Version-Code']).toBe('20261124')
    expect(h['X-App-Version-Code']).toBe('20261124')
    expect(h['X-Ide-Version-Type']).toBe('stable')
    expect(h['X-Device-Type']).toBe('windows')
    expect(h['X-Harness']).toBe('1')
    expect(h['X-Bridge-Transport']).toBe('aha')
    expect(h['X-Request-Pin']).toBe('0123456789abcdef')
    expect(h['X-Requested-At']).toBe('1790000000')
    expect(h['Authorization']).toBe('Cloud-IDE-JWT AT-0001')
  })

  it('X1 默认 adapter 发往 agent-task 的实际请求也带全套官方头（防 adapter 漏传/覆盖）', async () => {
    const { adapter, fetcher } = makeHarness({ responses: [agentSse(textReplyEvents('好'))] })
    await drain(adapter)
    const init = fetcher.mock.calls[0]![1] as RequestInit
    const hdrs: Dict = {}
    new Headers(init.headers).forEach((v, k) => { hdrs[k.toLowerCase()] = v })
    expect(hdrs['user-agent']).toBe('TraeClient/TTNet')
    expect(hdrs['x-ide-version-code']).toBe('20261124')
    expect(hdrs['x-ide-version']).toBe('3.4.38')
    expect(hdrs['x-device-type']).toBe('windows')
    expect(hdrs['x-harness']).toBe('1')
    expect(hdrs['x-bridge-transport']).toBe('aha')
    expect(hdrs['x-device-id']).toMatch(/^\d{15}$/)
    expect(String(fetcher.mock.calls[0]![0])).toContain(V3_PATH)
  })
})

describe('审查补守卫：通道映射 function / agent_type（M9a / C）', () => {
  it('M9a 默认 adapter 按目录 function 下发 function 字段（不按 solo_agent 一刀切）', async () => {
    const models = [
      { id: 'm-chat', name: 'm-chat', function: 'chat_v3' },
      { id: 'm-cr', name: 'm-cr', function: 'code_reviewer' },
      { id: 'm-sc', name: 'm-sc', function: 'solo_coder' },
    ]
    for (const [id, expectedFn, expectedAgent] of [
      ['m-chat', 'chat_v3', 'solo_agent'],
      ['m-cr', 'code_reviewer', 'code_reviewer'],
      ['m-sc', 'solo_coder', 'solo_agent'],
    ] as const) {
      const { adapter, fetcher } = makeHarness({
        responses: [agentSse(textReplyEvents('收到'))],
        remoteModels: models as any,
      })
      await drain(adapter, { model: id } as any)
      const { body } = decodeLastAgentRequest(fetcher.mock.calls[0]![1] as RequestInit)
      expect(body.function).toBe(expectedFn)
      expect(body.agent_type).toBe(expectedAgent)
      expect(body.mode_type).toBe(0)
      expect(body.model_auto_selection).toBeUndefined()
      expect(body.model_selection_strategy).toBeUndefined()
    }
  })

  it('非对话专用通道 git_ai / multimodal：本地明确报 INVALID_REQUEST，不发上游对话也不误写冷却', async () => {
    for (const ch of ['git_ai', 'multimodal']) {
      const { adapter, fetcher, pool } = makeHarness({
        responses: [],
        withPool: true,
        remoteModels: [{ id: 'm-special', name: 'm-special', function: ch }] as any,
      })
      let err: any
      try { await drain(adapter, { model: 'm-special' } as any) } catch (e) { err = e }
      expect(err).toBeTruthy()
      expect(err.code).toBe('INVALID_REQUEST')
      expect(String(err.message)).toContain('专用通道')
      expect(fetcher).toHaveBeenCalledTimes(0)
      expect(pool.updateModelRateLimit).not.toHaveBeenCalled()
      expect(pool.getAvailableAccount).not.toHaveBeenCalled()
    }
  })
})

describe('审查补守卫：maxMode / session-title / 采样参数边界（B / X6 / M10）', () => {
  it('X6 默认 adapter maxMode：body 携带 traeMaxModeFields 全部 6 字段', async () => {
    const { adapter, fetcher } = makeHarness({
      responses: [agentSse(textReplyEvents('max 正常'))],
      remoteModels: [{ id: 'm-max', name: 'm-max', function: 'solo_agent', maxMode: true, maxContextWindow: 1000000, maxModeOutputTokens: 88000 }],
    })
    const chunks = await drain(adapter, { model: 'm-max', maxTokens: 20000 } as any)
    expect(joinedText(chunks)).toBe('max 正常')
    const { body } = decodeLastAgentRequest(fetcher.mock.calls[0]![1] as RequestInit)
    expect(body.mode_type).toBe(1)
    expect(body.model_selection_strategy).toBe('max')
    expect(body.model_auto_selection).toEqual({ strategy: 'max', fallback_to_advance_model: null, entitlement_id: null })
    expect(body.context_window_size).toBe(1000000)
    expect(body.prompt_max_tokens).toBe(TRAE_MAX_PROMPT_TOKENS)
    expect(body.max_tokens).toBe(88000)
  })

  it('M10 tools 参数 schema 不被 transformToSOLOBody 原地改成字符串（agent-task 默认路径零转换污染）', async () => {
    const tools = [{ name: 'get_weather', description: 'w', parameters: { type: 'object', properties: { city: { type: 'string' } } } }]
    const { adapter, fetcher } = makeHarness({
      responses: [agentSse(textReplyEvents('ok')), agentSse(textReplyEvents('ok2'))],
      remoteModels: [{ id: 'deepseek-v4.1-flash-1214', name: 'DS', function: 'chat_v3' }],
    })
    await drain(adapter, { tools: tools as any })
    await drain(adapter, { tools: tools as any })
    for (const call of fetcher.mock.calls) {
      const { body } = decodeLastAgentRequest(call[1] as RequestInit)
      const mcp = body.mcp_tool_list[0].tools[0]
      const schema = typeof mcp.input_schema === 'string' ? JSON.parse(mcp.input_schema) : mcp.input_schema
      expect(schema.type).toBe('object')
      expect(schema.properties.city).toEqual({ type: 'string' })
    }
    expect(typeof tools[0]!.parameters).toBe('object')
  })

  it('legacy 分支发送含 tool_calls 的消息并触发空响应重试时，不原地改写共享 openaiBody.messages[].tool_calls[].function', async () => {
    const emptySse = new Response('', { status: 200, headers: { 'content-type': 'text/event-stream' } })
    const okSse = new Response('event:output\ndata:{"response":"legacy ok"}\n\nevent:done\ndata:{"finish_reason":"stop"}\n\n', {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })
    const { adapter, fetcher } = makeHarness({
      chatTransport: 'legacy',
      responses: [emptySse, okSse],
    })
    const chunks = await drain(adapter, {
      messages: [
        { role: 'user', content: [{ type: 'text', text: '杭州天气' }] },
        { role: 'assistant', content: [{ type: 'tool-call', id: 'tc-leg-1', name: 'get_weather', arguments: '{"city":"杭州"}' }] },
        { role: 'tool', toolCallId: 'tc-leg-1', content: [{ type: 'text', text: '22°C' }] },
      ],
      tools: TOOLS_WEATHER_DSH as any,
    } as any)
    expect(joinedText(chunks)).toBe('legacy ok')
    expect(fetcher).toHaveBeenCalledTimes(2)
    for (const call of fetcher.mock.calls) {
      const sent = JSON.parse(String((call[1] as RequestInit).body)) as Dict
      const asst = (sent.messages as Dict[]).find(m => m.role === 'assistant')!
      expect(asst.tool_calls[0].function_call.name).toBe('get_weather')
      expect(asst.tool_calls[0].function).toBeUndefined()
    }
  })

  it('B session-title 默认路径：预算抬到 512 不被 Max 小输出上限压回、降档 light 写入 reasoning_effort_level 与尾注', async () => {
    const { adapter, fetcher } = makeHarness({
      responses: [agentSse(textReplyEvents('历史上的今天'))],
      remoteModels: [{
        id: 'm-title', name: 'm-title', function: 'solo_agent', maxMode: true,
        maxContextWindow: 1000000, maxModeOutputTokens: 100,
        reasoningConfig: { options: ['light', 'high', 'extra_high'], defaultLevel: 'high', supportThinking: true },
      }],
    })
    const chunks = await drain(adapter, {
      model: 'm-title',
      purpose: 'session-title',
      maxTokens: 64,
      reasoningEffort: 'high',
      system: 'Create a concise title for an AI coding-assistant session.',
      messages: [{ role: 'user', content: '给我找一下历史上的今天发生了什么大事' }],
    } as any)
    expect(joinedText(chunks)).toBe('历史上的今天')
    const { body } = decodeLastAgentRequest(fetcher.mock.calls[0]![1] as RequestInit)
    expect(body.max_tokens).toBe(SESSION_TITLE_MIN_MAX_TOKENS)
    expect(body.reasoning_effort_level).toBe('light')
    expect(body.mode_type).toBe(1)
    const prompt = JSON.parse(String(body.user_input.query))[0].data.content
    expect(prompt).toContain(String(SESSION_TITLE_MIN_MAX_TOKENS))
    expect(JSON.stringify(body.raw_rules)).toContain('Create a concise title')
  })

  it('B 普通路径 temperature / stop / maxTokens：正常出流、stop 在本地截断、maxTokens 写 body 与软预算提示', async () => {
    const { adapter, fetcher } = makeHarness({
      responses: [agentSse([
        ['thought', { thought: '前一半' }],
        ['thought', { thought: 'STOP后一半' }],
      ])],
    })
    const chunks = await drain(adapter, { temperature: 0.2, stop: ['STOP'], maxTokens: 321 } as any)
    expect(joinedText(chunks)).toBe('前一半')
    expect(finishReasonOf(chunks).kind).toBe('stop')
    const { body } = decodeLastAgentRequest(fetcher.mock.calls[0]![1] as RequestInit)
    expect(body.max_tokens).toBe(321)
    expect(body.temperature).toBeUndefined()
    const vars = JSON.parse(String(body.render_context.variables))
    expect(String(vars.input)).toContain('321')
  })

  it('B clampTraeMaxTokens：默认路径 maxTokens 超 64000 安全上限时收敛到 64000', async () => {
    const { adapter, fetcher } = makeHarness({ responses: [agentSse(textReplyEvents('ok'))] })
    await drain(adapter, { maxTokens: 131072 } as any)
    const { body } = decodeLastAgentRequest(fetcher.mock.calls[0]![1] as RequestInit)
    expect(body.max_tokens).toBe(64000)
    expect(TRAE_MAX_OUTPUT_TOKENS).toBe(64000)
    expect(TRAE_MAX_CONTEXT_TOKENS).toBe(1000000)
  })
})

describe('审查补守卫：工具解包 / 参数合并 / 工具尾注 / 坏参分类（M12b / X3 / X4）', () => {
  it('M12b run_mcp 内层 tool_name 带 client_ 前缀剥成声明名；直接 client_<name> 同样剥前缀', async () => {
    const { adapter } = makeHarness({
      responses: [
        agentSse([
          ...toolCallReply('c1', 'run_mcp', JSON.stringify({ server_name: 'client', tool_name: 'client_get_weather', args: { city: '上海' } })),
          ['turn_completion', { finish_reason: 'tool_use' }],
        ], false),
        agentSse([
          ...toolCallReply('c2', 'client_get_weather', JSON.stringify({ city: '北京' })),
          ['turn_completion', { finish_reason: 'tool_use' }],
        ], false),
      ],
    })
    const c1 = await drain(adapter, { tools: TOOLS_WEATHER_DSH as any })
    const t1 = blocksOf(c1, 'tool-call')
    expect(t1).toHaveLength(1)
    expect(t1[0].name).toBe('get_weather')
    expect(JSON.parse(t1[0].arguments)).toEqual({ city: '上海' })
    expect(finishReasonOf(c1).kind).toBe('tool-calls')

    const c2 = await drain(adapter, { tools: TOOLS_WEATHER_DSH as any })
    const t2 = blocksOf(c2, 'tool-call')
    expect(t2).toHaveLength(1)
    expect(t2[0].name).toBe('get_weather')
    expect(JSON.parse(t2[0].arguments)).toEqual({ city: '北京' })
  })

  it('X3 tool_call 的 id 别名（id / toolCallId / tool_call_id / toolcall_id）均可聚合成同一调用', async () => {
    for (const key of ['id', 'toolCallId', 'tool_call_id', 'toolcall_id']) {
      const { adapter } = makeHarness({
        responses: [agentSse([
          ['tool_call', { [key]: 'id-xyz', tool_name: 'get_weather', arguments: '{"city":"' }],
          ['tool_call', { [key]: 'id-xyz', tool_name: 'get_weather', arguments: '杭州"}' }],
          ['turn_completion', { finish_reason: 'tool_use' }],
        ], false)],
      })
      const c = await drain(adapter, { tools: TOOLS_WEATHER_DSH as any })
      const t = blocksOf(c, 'tool-call')
      expect(t).toHaveLength(1)
      expect(t[0].id).toBe('id-xyz')
      expect(JSON.parse(t[0].arguments)).toEqual({ city: '杭州' })
    }
  })

  it('X4 mergeArgs 逐 key 累积片段（合并字符串值、非字符串覆盖）与整段拆字符合并', () => {
    const merged = mergeArgs([
      '{"command":"cd /tmp/a"}',
      '{"command":"cd /tmp/a && ls"}',
      '{"timeout":10}',
      '{"timeout":20}',
    ])
    expect(merged).toEqual({ command: 'cd /tmp/a && ls', timeout: 20 })
    expect(mergeArgs(['{"command":"cd /tmp"}', '{"command":" && ls"}'])).toEqual({ command: 'cd /tmp && ls' })
    expect(mergeArgs([{ command: 'hello ' }, { command: 'world' }])).toEqual({ command: 'hello world' })
    expect(mergeArgs([{ city: '杭' }, { city: '州' }])).toEqual({ city: '杭州' })
    expect(mergeArgs(['{"a":"x', 'y"}'])).toEqual({ a: 'xy' })
  })

  it('X4 v3Parts 端到端合并逐 key 累积片段', async () => {
    const events = (async function* () {
      yield { event: 'tool_call', data: { toolcall_id: 'k1', tool_name: 'get_weather', arguments: "{\"city\":\"杭" } }
      yield { event: 'tool_call', data: { toolcall_id: 'k1', tool_name: 'get_weather', arguments: "州\"}" } }
      yield { event: 'turn_completion', data: { finish_reason: 'tool_use' } }
    })()
    const out: any[] = []
    for await (const p of v3Parts(events, TOOLS_WEATHER as any, { tokensOf: (u: any) => u, callId: () => 'fallback' } as any)) out.push(p)
    const calls = out.filter(p => p.call).map(p => p.call)
    expect(calls).toHaveLength(1)
    expect(calls[0].name).toBe('get_weather')
    expect(JSON.parse(calls[0].arguments)).toEqual({ city: '杭州' })

    const events2 = (async function* () {
      yield { event: 'tool_call', data: { id: 'k2', tool_name: 'run_mcp', arguments: "{\"tool_name\":\"client_get_weather\",\"args\":\"{\\\"city\\\":\\\"杭" } }
      yield { event: 'tool_call', data: { id: 'k2', tool_name: 'run_mcp', arguments: "州\\\"}\"}" } }
      yield { event: 'turn_completion', data: { finish_reason: 'tool_use' } }
    })()
    const out2: any[] = []
    for await (const p of v3Parts(events2, TOOLS_WEATHER as any, { tokensOf: (u: any) => u, callId: () => 'fallback' } as any)) out2.push(p)
    const call2 = out2.find(p => p.call)?.call
    expect(call2?.name).toBe('get_weather')
    expect(JSON.parse(call2!.arguments)).toEqual({ city: '杭州' })
  })

  it('工具结果尾注只在「当前末尾是工具结果」追加，后续纯用户轮不重复追加', async () => {
    expect(hasCurrentToolResults([{ role: 'tool', tool_call_id: '1', content: '晴' }])).toBe(true)
    expect(hasCurrentToolResults([
      { role: 'tool', tool_call_id: '1', content: '晴' },
      { role: 'user', content: [{ type: 'text', text: 'Attached image(s) from tool result:' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,aGVsbG8=' } }] },
    ])).toBe(true)
    expect(hasCurrentToolResults([{ role: 'tool', tool_call_id: '1', content: '晴' }, { role: 'user', content: '接着问个别的' }])).toBe(false)

    const { adapter, fetcher } = makeHarness({
      responses: [agentSse(textReplyEvents('答一')), agentSse(textReplyEvents('答二'))],
    })
    await drain(adapter, {
      messages: [
        { role: 'user', content: [{ type: 'text', text: '北京天气' }] },
        { role: 'assistant', content: [{ type: 'tool-call', id: 't1', name: 'get_weather', arguments: '{"city":"北京"}' }] },
        { role: 'tool', toolCallId: 't1', content: [{ type: 'text', text: '晴 -3°C' }] },
      ],
      tools: TOOLS_WEATHER_DSH as any,
    } as any)
    await drain(adapter, {
      messages: [
        { role: 'user', content: [{ type: 'text', text: '换个话题，写首诗' }] },
      ],
      tools: TOOLS_WEATHER_DSH as any,
    } as any)
    const b1 = decodeLastAgentRequest(fetcher.mock.calls[0]![1] as RequestInit).body
    const b2 = decodeLastAgentRequest(fetcher.mock.calls[1]![1] as RequestInit).body
    expect(JSON.stringify(b1)).toContain(TOOL_RESULT_FOLLOWUP_NOTE.slice(0, 25))
    expect(JSON.stringify(b2)).not.toContain(TOOL_RESULT_FOLLOWUP_NOTE.slice(0, 25))
  })

  it('坏参分类默认路径与 legacy 判据一致（TOOL_ARGS_INVALID / 半截 JSON max-tokens / 好调用 tool-calls）', async () => {
    const realBad = '{"content": 【m00055】\\n- memory_procedure_list 查询 → 技能库无匹配（共 8 条）。\\n- 用 write 写出 文件.md…待用户决定。}'
    const run = async (evs: Array<[string, unknown]>) => {
      const { adapter } = makeHarness({ responses: [agentSse(evs, false)] })
      const c = await drain(adapter, { tools: [{ name: 'compress', parameters: { type: 'object', properties: { content: { type: 'string' } } } }] } as any)
      return finishReasonOf(c)
    }
    const bad = await run([...toolCallReply('b1', 'compress', realBad), ['turn_completion', { finish_reason: 'tool_use' }]])
    expect(bad.kind).toBe('error')
    expect(bad.failure.code).toBe(TOOL_ARGS_INVALID_CODE)
    const legal = await run([...toolCallReply('b2', 'compress', '{"content":"x"}'), ['turn_completion', { finish_reason: 'tool_use' }]])
    expect(legal.kind).toBe('tool-calls')
    const trunc = await run([...toolCallReply('b3', 'read', '{"file_path": "C:\\\\a\\\\'), ['turn_completion', { finish_reason: 'tool_use' }]])
    expect(trunc.kind).toBe('max-tokens')
  })
})

describe('审查补守卫：SSE 结束事件 / usage 合并与别名（X2 / M15 / X7）', () => {
  it('X2 done 与 chat_done 均可作为正常结束标记', async () => {
    for (const evName of ['done', 'chat_done']) {
      const { adapter } = makeHarness({
        responses: [agentSse([['thought', { thought: '结束标记测试' }], [evName, { finish_reason: 'stop' }]], false)],
      })
      const c = await drain(adapter)
      expect(joinedText(c)).toBe('结束标记测试')
      expect(finishReasonOf(c).kind).toBe('stop')
    }
  })

  it('M15/X7 多轮内部工具调用 usage 合并：completion 与 reasoning 累加（4+3=7 而非只留首轮），且平铺 reasoning_tokens 不遮蔽累加值', async () => {
    const { adapter } = makeHarness({
      responses: [
        agentSse([
          ['thought', { thought: '最终答案' }],
          ['token_usage', { prompt_tokens: 100, completion_tokens: 4, completion_tokens_details: { reasoning_tokens: 2 } }],
          ['token_usage', { prompt_tokens: 200, completion_tokens: 3, completion_tokens_details: { reasoning_tokens: 3 } }],
        ]),
        agentSse([
          ['thought', { thought: '带平铺字段的最终答案' }],
          ['token_usage', { prompt_tokens: 100, completion_tokens: 4, reasoning_tokens: 2, completion_tokens_details: { reasoning_tokens: 2 } }],
          ['token_usage', { prompt_tokens: 200, completion_tokens: 3, reasoning_tokens: 3, completion_tokens_details: { reasoning_tokens: 3 } }],
        ]),
      ],
    })
    for (const _round of [1, 2]) {
      void _round
      const c = await drain(adapter)
      const usages = c.filter((x: any) => x.type === 'usage').map((x: any) => x.usage)
      expect(usages.length).toBeGreaterThan(0)
      const u = usages[usages.length - 1]
      expect(u.outputTokens).toBe(7)
      expect(u.reasoningTokens).toBe(5)
    }
    // turnUsage 直接接收平铺 reasoning_tokens 时同样累加且不残留首轮旧平铺值
    const mergedFlat = turnUsage([
      { prompt_tokens: 100, completion_tokens: 4, reasoning_tokens: 2 },
      { prompt_tokens: 200, completion_tokens: 3, reasoning_tokens: 3 },
    ])!
    expect(mergedFlat.completion_tokens).toBe(7)
    expect(mergedFlat.reasoning_tokens).toBeUndefined()
    expect(mergedFlat.completion_tokens_details).toEqual({ reasoning_tokens: 5 })
  })

  it('usage 别名兼容：input_tokens / output_tokens / cached_tokens 被正确归一', async () => {
    const { adapter } = makeHarness({
      responses: [agentSse([
        ['thought', { thought: '别名测试' }],
        ['token_usage', { input_tokens: 150, output_tokens: 20, cached_tokens: 30 }],
      ])],
    })
    const c = await drain(adapter)
    const usages = c.filter((x: any) => x.type === 'usage').map((x: any) => x.usage)
    expect(usages.length).toBe(1)
    expect(usages[0].inputTokens).toBe(120)
    expect(usages[0].outputTokens).toBe(20)
    expect(usages[0].cacheReadTokens).toBe(30)
  })
})

describe('审查补守卫：图片当前轮 / 缓存 uid 隔离 / 上传失败语义（E / D / M14 / M23 / X5）', () => {
  const pngData = (text: string) => {
    const bytes = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(text, 'utf8')])
    return { url: 'data:image/png;base64,' + bytes.toString('base64'), bytes }
  }

  function uploadOk(storeUri: string, overrideId: string) {
    return [
      new Response(JSON.stringify({ store_infos: [{ store_uri: storeUri, override_resource_id: overrideId, auth: 'AUTH_' + storeUri }], upload_hosts: ['tos.example.com'], session_key: 'sk_' + storeUri }), { status: 200, headers: { 'content-type': 'application/json' } }),
      new Response('ok', { status: 200 }),
      new Response(JSON.stringify({}), { status: 200 }),
    ]
  }

  it('E flatten 只收集当前轮连续 user 图片，历史图片与 assistant 图一律文字占位不重复上传', () => {
    const u1 = pngData('old-user-img').url
    const u2 = pngData('asst-img').url
    const u3 = pngData('now-1').url
    const u4 = pngData('now-2').url
    const flat = flattenMessagesWithImages([
      { role: 'user', content: [{ type: 'text', text: '第一张' }, { type: 'image_url', image_url: { url: u1 } }] },
      { role: 'assistant', content: [{ type: 'text', text: '上一轮的图' }, { type: 'image_url', image_url: { url: u2 } }] },
      { role: 'user', content: [{ type: 'text', text: '现在对比' }, { type: 'image_url', image_url: { url: u3 } }, { type: 'image_url', image_url: { url: u4 } }] },
    ])!
    expect(flat.imageUrls).toEqual([u3, u4])
    expect(flat.prompt.split(HISTORICAL_IMAGE_PLACEHOLDER).length - 1).toBe(2)
    expect(flat.prompt.indexOf('[Image #1]')).toBeGreaterThanOrEqual(0)
    expect(flat.prompt.indexOf('[Image #1]')).toBeLessThan(flat.prompt.indexOf('[Image #2]'))

    const noTurn = flattenMessagesWithImages([
      { role: 'user', content: [{ type: 'image_url', image_url: { url: u1 } }] },
      { role: 'assistant', content: '回复' },
    ])!
    expect(noTurn.imageUrls).toEqual([])

    const trailingToolCallOnly = flattenMessagesWithImages([
      { role: 'user', content: [{ type: 'image_url', image_url: { url: u1 } }] },
      { role: 'assistant', content: null, tool_calls: [{ id: 'tc0', type: 'function', function: { name: 'get_weather', arguments: '{}' } }] },
    ])!
    expect(trailingToolCallOnly.imageUrls).toEqual([])
  })

  it('★ 同轮图片 + 工具回灌（新问题 1）：单步/多步工具循环与工具结果图载体均保留当前轮图片，更早已完结轮次图仍占位', async () => {
    const uOld = pngData('turn1-old-img').url
    const uCur = pngData('turn2-cur-img').url
    const uTool = pngData('turn2-tool-img').url

    // 1) 上一轮已完结的图占位，当前轮 user 图在工具回灌（单步/多步）中完整保留
    const flatToolLoop = flattenMessagesWithImages([
      { role: 'user', content: [{ type: 'text', text: '旧图' }, { type: 'image_url', image_url: { url: uOld } }] },
      { role: 'assistant', content: '上一轮已完成答复' },
      { role: 'user', content: [{ type: 'text', text: '看这张图再查天气' }, { type: 'image_url', image_url: { url: uCur } }] },
      { role: 'assistant', content: null, tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"杭州"}' } }] },
      { role: 'tool', tool_call_id: 'tc1', content: '杭州晴 22°C' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'tc2', type: 'function', function: { name: 'get_weather', arguments: '{"city":"上海"}' } }] },
      { role: 'tool', tool_call_id: 'tc2', content: '上海阴 19°C' },
    ])!
    expect(flatToolLoop.imageUrls).toEqual([uCur])
    expect(flatToolLoop.prompt).toContain(HISTORICAL_IMAGE_PLACEHOLDER)
    expect(flatToolLoop.prompt).toContain('[Image #1]')
    expect(flatToolLoop.prompt.split(HISTORICAL_IMAGE_PLACEHOLDER).length - 1).toBe(1)

    // 2) 同轮用户图 + 工具结果内嵌图载体 user 消息：两张都保留且编号与顺序严格一致
    const flatBoth = flattenMessagesWithImages([
      { role: 'user', content: [{ type: 'text', text: '结合我的图和工具截图' }, { type: 'image_url', image_url: { url: uCur } }] },
      { role: 'assistant', content: null, tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'read_image', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'tc1', content: 'Attached image(s) from tool result:' },
      { role: 'user', content: [{ type: 'text', text: 'Attached image(s) from tool result:' }, { type: 'image_url', image_url: { url: uTool } }] },
    ])!
    expect(flatBoth.imageUrls).toEqual([uCur, uTool])
    expect(flatBoth.prompt.indexOf('[Image #1]')).toBeGreaterThanOrEqual(0)
    expect(flatBoth.prompt.indexOf('[Image #1]')).toBeLessThan(flatBoth.prompt.indexOf('[Image #2]'))

    // 3) 工具轮最终回复完成后开启新纯文本轮：旧轮用户图与工具图全部退回占位
    const flatAfterFinish = flattenMessagesWithImages([
      { role: 'user', content: [{ type: 'image_url', image_url: { url: uCur } }] },
      { role: 'assistant', content: null, tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'read_image', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'tc1', content: 'ok' },
      { role: 'user', content: [{ type: 'text', text: 'Attached image(s) from tool result:' }, { type: 'image_url', image_url: { url: uTool } }] },
      { role: 'assistant', content: '两张图都已经分析完了。' },
      { role: 'user', content: '下一个纯文本问题' },
    ])!
    expect(flatAfterFinish.imageUrls).toEqual([])
    expect(flatAfterFinish.prompt.split(HISTORICAL_IMAGE_PLACEHOLDER).length - 1).toBe(2)

    // 4) 端到端 TraeAdapter.stream：第 1 步发图触发工具调用，第 2 步工具回灌命中缓存（零重传）且仍带 image_id 与尾注
    const tag = 'combo-' + Date.now() + '-' + Math.random()
    const comboImg = pngData('combo-turn-image-' + tag)
    const { adapter, fetcher } = makeHarness({
      responses: [
        ...uploadOk('store_combo_' + tag, 'res_combo_' + tag),
        agentSse([
          ...toolCallReply('tc-combo-1', 'get_weather', '{"city":"杭州"}'),
          ['turn_completion', { finish_reason: 'tool_use' }],
        ], false),
        agentSse(textReplyEvents('图是红色，杭州 22°C')),
      ],
      readImage: async () => ({ data: comboImg.bytes, mediaType: 'image/png' }),
      remoteModels: [{ id: 'deepseek-v4.1-flash-1214', name: 'DS', function: 'chat_v3', multimodal: true }] as any,
    })
    await adapter.listModels('trae')
    const step1 = await drain(adapter, {
      messages: [
        { role: 'user', content: [{ type: 'text', text: '看这张图并查杭州天气' }, { type: 'image', attachment: { attachmentId: 'att-combo-' + tag } }] },
      ],
      tools: TOOLS_WEATHER_DSH as any,
    } as any)
    const tc = blocksOf(step1, 'tool-call')
    expect(tc).toHaveLength(1)

    const step2 = await drain(adapter, {
      messages: [
        { role: 'user', content: [{ type: 'text', text: '看这张图并查杭州天气' }, { type: 'image', attachment: { attachmentId: 'att-combo-' + tag } }] },
        { role: 'assistant', content: [{ type: 'tool-call', id: tc[0].id, name: 'get_weather', arguments: tc[0].arguments }] },
        { role: 'tool', toolCallId: tc[0].id, content: [{ type: 'text', text: '杭州晴 22°C' }] },
      ],
      tools: TOOLS_WEATHER_DSH as any,
    } as any)
    expect(joinedText(step2)).toBe('图是红色，杭州 22°C')
    // 只上传了一次（第 2 步工具回灌直接命中缓存），且第 2 步请求体依然带 image_id 与工具尾注
    expect(fetcher.mock.calls.filter(c => String(c[0]).includes('get_resource_upload_url')).length).toBe(1)
    const chatCalls = fetcher.mock.calls.filter(c => String(c[0]).endsWith(V3_PATH))
    expect(chatCalls).toHaveLength(2)
    const step2Body = decodeLastAgentRequest(chatCalls[1]![1] as RequestInit).body
    expect(step2Body.user_input.messages.filter((m: any) => m.type === 'image').map((m: any) => m.image_id)).toEqual(['res_combo_' + tag])
    const step2Prompt = JSON.parse(String(step2Body.user_input.query))[0].data.content as string
    expect(step2Prompt).toContain('[Image #1]')
    expect(step2Prompt).not.toContain(HISTORICAL_IMAGE_PLACEHOLDER)
    expect(step2Prompt).toContain('杭州晴 22°C')
    expect(step2Prompt.endsWith(TOOL_RESULT_FOLLOWUP_NOTE)).toBe(true)
  })

  it('★ 20MiB 总上限原子预检（新问题 2）：超限时零上传零缓存，同 uid 原样重发仍被拒（不可绕过）；同请求重复图去重计大小', async () => {
    const tag = 'limit-' + Date.now() + '-' + Math.random()
    const mkChunk = (label: string, size: number) => {
      const b = Buffer.alloc(size, 0x41)
      b.write(label + '-' + tag, 0, 'utf8')
      return 'data:image/png;base64,' + b.toString('base64')
    }
    const imgA = mkChunk('A', 4000)
    const imgB = mkChunk('B', 4000)
    const imgC = mkChunk('C', 4000)
    const cred = makeCred('100000000000301')
    const fetcher = vi.fn(async () => {
      throw new Error('超限时不应发起任何上传或对话请求')
    })
    const overLimitOpts = {
      fetchImpl: fetcher as any,
      model: 'deepseek-v4.1-flash-1214',
      channel: 'chat_v3',
      maxImageBytes: 8000,
      maxTotalImageBytes: 10000,
      messages: [{
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: imgA } },
          { type: 'image_url', image_url: { url: imgB } },
          { type: 'image_url', image_url: { url: imgC } },
        ],
      }],
    }
    // 第一次超限拒绝，零网络、零缓存污染
    await expect(buildAgentTaskRequest(cred, TRAE, overLimitOpts)).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    expect(fetcher).toHaveBeenCalledTimes(0)
    // 同 uid 同 3 张图立刻重发：仍必须拒绝（若前两张已被缓存就会绕过）
    await expect(buildAgentTaskRequest(cred, TRAE, overLimitOpts)).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    expect(fetcher).toHaveBeenCalledTimes(0)

    // 同请求内两张完全相同的 6KB 图（总上限 10KB）：去重后只算 6KB 且只上传一次
    const imgDup = mkChunk('DUP', 6000)
    const dupResponses = [...uploadOk('store_dup_' + tag, 'res_dup_' + tag)]
    const dupFetcher = vi.fn(async (_url: string, _init?: RequestInit) => {
      const next = dupResponses.shift()
      if (!next) throw new Error('unexpected extra upload')
      return next
    })
    const dupReq = await buildAgentTaskRequest(cred, TRAE, {
      fetchImpl: dupFetcher as any,
      model: 'deepseek-v4.1-flash-1214',
      channel: 'chat_v3',
      maxImageBytes: 8000,
      maxTotalImageBytes: 10000,
      messages: [{
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: imgDup } },
          { type: 'image_url', image_url: { url: imgDup } },
        ],
      }],
    })
    expect(dupFetcher.mock.calls.filter(c => String(c[0]).includes('get_resource_upload_url')).length).toBe(1)
    const dupBody = JSON.parse(unseal(dupReq.body, dupReq.headers['X-Request-Pin']!, dupReq.headers['X-Requested-At']!)) as Dict
    expect(dupBody.user_input.messages.filter((m: any) => m.type === 'image').map((m: any) => m.image_id)).toEqual(['res_dup_' + tag, 'res_dup_' + tag])
  })

  it('E 端到端：历史轮图片不重传、只上传当前轮图片且 image_id 顺序对应', async () => {
    const oldImg = pngData('history-image-payload-unique-1')
    const curImg = pngData('current-turn-payload-unique-1')
    const responses = [
      ...uploadOk('store_cur_unique1', 'res_cur_u1'),
      agentSse(textReplyEvents('看到当前图')),
    ]
    const { adapter, fetcher } = makeHarness({
      responses,
      readImage: async (ref: any) => {
        if (ref === 'att_old_u1') return { data: oldImg.bytes, mediaType: 'image/png' }
        return { data: curImg.bytes, mediaType: 'image/png' }
      },
      remoteModels: [{ id: 'deepseek-v4.1-flash-1214', name: 'DS', function: 'chat_v3', multimodal: true }] as any,
    })
    await adapter.listModels('trae')
    await drain(adapter, {
      messages: [
        { role: 'user', content: [{ type: 'text', text: '历史图' }, { type: 'image', attachment: { attachmentId: 'att_old_u1' } }] },
        { role: 'assistant', content: '这是旧图' },
        { role: 'user', content: [{ type: 'text', text: '看这张' }, { type: 'image', attachment: { attachmentId: 'att_cur_u1' } }] },
      ],
    } as any)

    const genUrls = fetcher.mock.calls.map(c => String(c[0])).filter(u => u.includes('get_resource_upload_url'))
    expect(genUrls.length).toBe(1)
    const chatCalls = fetcher.mock.calls.filter(c => String(c[0]).endsWith(V3_PATH))
    expect(chatCalls.length).toBe(1)
    const b1 = decodeLastAgentRequest(chatCalls[0]![1] as RequestInit).body
    expect(b1.user_input.messages.filter((m: any) => m.type === 'image').map((m: any) => m.image_id)).toEqual(['res_cur_u1'])
    const prompt1 = JSON.parse(String(b1.user_input.query))[0].data.content
    expect(prompt1).toContain('[Image #1]')
    expect(prompt1).toContain(HISTORICAL_IMAGE_PLACEHOLDER)
  })

  /**
   * ⚠️⚠️ GitHub #335 连带回归（**对抗审计抓到的最小复现**）：
   *
   * 序列化层现在会把「只有 reasoning 的半截 assistant」整条丢掉（上游对空 `content`
   * 回 400）。于是「上一轮只流 reasoning 就被停止 → 用户再发一句纯文本/新图」在
   * wire 上变成**两条相邻 user**。`flattenMessagesWithImages` 原先只按 assistant
   * 找轮次边界，就会一路回溯穿过两条 user，把**上一轮的历史图片**当成本轮图：
   * 实测 `uploadUrlCalls` 从 0 变 1、prompt 里历史图从 `[历史图片]` 变成 `[Image #1]`
   * （重复上传 + 把旧图当新图）。
   *
   * 修法：`flattenMessagesWithImages` 里「相邻 user ⇒ 前一条属于已结束的上一轮」。
   */
  it('E2 端到端：上一轮只有 reasoning 被打断 ⇒ 历史图不得被当成本轮图重传', async () => {
    const oldImg = pngData('history-image-after-aborted-reasoning')
    const curImg = pngData('current-turn-image-after-aborted-reasoning')
    const responses = [
      ...uploadOk('store_e2_cur', 'res_e2_cur'),
      agentSse(textReplyEvents('看到当前图')),
    ]
    const { adapter, fetcher } = makeHarness({
      responses,
      readImage: async (ref: any) => {
        if (ref === 'att_e2_old') return { data: oldImg.bytes, mediaType: 'image/png' }
        return { data: curImg.bytes, mediaType: 'image/png' }
      },
      remoteModels: [{ id: 'deepseek-v4.1-flash-1214', name: 'DS', function: 'chat_v3', multimodal: true }] as any,
    })
    await adapter.listModels('trae')
    await drain(adapter, {
      messages: [
        { role: 'user', content: [{ type: 'text', text: '历史图' }, { type: 'image', attachment: { attachmentId: 'att_e2_old' } }] },
        // 这一轮只流出 reasoning 就被用户停止 —— 序列化后**整条消失**。
        { role: 'assistant', content: [{ type: 'reasoning', text: '我在想这张图…' }] },
        { role: 'user', content: [{ type: 'text', text: '看这张' }, { type: 'image', attachment: { attachmentId: 'att_e2_cur' } }] },
      ],
    } as any)

    const genUrls = fetcher.mock.calls.map(c => String(c[0])).filter(u => u.includes('get_resource_upload_url'))
    expect(genUrls.length, '只应上传**当前轮**那张图（历史图被丢 assistant 后不得复活）').toBe(1)
    const chatCalls = fetcher.mock.calls.filter(c => String(c[0]).endsWith(V3_PATH))
    expect(chatCalls.length).toBe(1)
    const b1 = decodeLastAgentRequest(chatCalls[0]![1] as RequestInit).body
    expect(b1.user_input.messages.filter((m: any) => m.type === 'image').map((m: any) => m.image_id))
      .toEqual(['res_e2_cur'])
    const prompt1 = JSON.parse(String(b1.user_input.query))[0].data.content
    expect(prompt1, '历史图必须是占位符').toContain(HISTORICAL_IMAGE_PLACEHOLDER)
    expect(prompt1, '当前图才编号').toContain('[Image #1]')
  })

  it('X5 缓存命中不再发上传请求；M14 缓存 key 按 uid 隔离（同图换账号不串用 image_id）', async () => {
    const tag = String(Date.now()) + Math.random()
    const img = pngData('cache-shared-image-payload-' + tag)
    const responses = [
      ...uploadOk('store_uidA_' + tag, 'res_uidA_' + tag),
      agentSse(textReplyEvents('A1')),
      agentSse(textReplyEvents('A2')),
      ...uploadOk('store_uidB_' + tag, 'res_uidB_' + tag),
      agentSse(textReplyEvents('B1')),
    ]
    const fetcher = vi.fn(async (_url: string, _init?: RequestInit) => {
      const next = responses.shift()
      if (!next) throw new Error('unexpected extra fetch')
      return next
    })
    let currentCred = makeCred('100000000000011')
    const adapter = new TraeAdapter({
      credentialRef: 'TRAE_ACCESS_TOKEN' as any,
      resolveCredential: async () => currentCred,
      refresh: async () => {},
      fetchImpl: fetcher as any,
      product: TRAE,
      fetchRemoteModels: async () => [{ id: 'deepseek-v4.1-flash-1214', name: 'DS', function: 'chat_v3', multimodal: true }] as any,
      readImage: async () => ({ data: img.bytes, mediaType: 'image/png' }),
    })
    await adapter.listModels('trae')
    const msgs = [{ role: 'user', content: [{ type: 'text', text: '图' }, { type: 'image', attachment: { attachmentId: 'att_cache_' + tag } }] }]

    await drain(adapter, { messages: msgs } as any)
    await drain(adapter, { messages: msgs } as any)
    currentCred = makeCred('100000000000099')
    await drain(adapter, { messages: msgs } as any)

    const genCount = fetcher.mock.calls.filter(c => String(c[0]).includes('get_resource_upload_url')).length
    expect(genCount).toBe(2)
    const chats = fetcher.mock.calls.filter(c => String(c[0]).endsWith(V3_PATH))
    const imgIds = chats.map(c => decodeLastAgentRequest(c[1] as RequestInit).body.user_input.messages.filter((m: any) => m.type === 'image').map((m: any) => m.image_id)[0])
    expect(imgIds).toEqual(['res_uidA_' + tag, 'res_uidA_' + tag, 'res_uidB_' + tag])
  })

  it('E 累计上限只统计新上传图片：缓存命中的大图不重复计入上限', async () => {
    const bigBytes = Buffer.alloc(7 * 1024 * 1024, 7)
    bigBytes[0] = 0x89
    const tag = String(Date.now()) + Math.random()
    bigBytes[1] = tag.length
    const url = 'data:image/png;base64,' + bigBytes.toString('base64')
    // 用 uid 哈希区分避免缓存残留：换不同 uid 测新上传，同 uid 测命中
    const cred = makeCred('100000000000088')
    const responses = [
      ...uploadOk('store_big_' + tag, 'res_big_' + tag),
      agentSse(textReplyEvents('1')),
      agentSse(textReplyEvents('2')),
      agentSse(textReplyEvents('3')),
    ]
    const fetcher = vi.fn(async (_url: string, _init?: RequestInit) => {
      const next = responses.shift()
      if (!next) throw new Error('unexpected extra fetch')
      return next
    })
    for (let i = 0; i < 3; i++) {
      const res = await openAgentTaskStreamResponse(cred, TRAE, {
        fetchImpl: fetcher as any,
        model: 'deepseek-v4.1-flash-1214',
        channel: 'chat_v3',
        maxImageBytes: 16 * 1024 * 1024,
        maxTotalImageBytes: 10 * 1024 * 1024,
        messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url } }] }],
      })
      expect(res.status).toBe(200)
      await res.text()
    }
    expect(fetcher.mock.calls.filter(c => String(c[0]).includes('get_resource_upload_url')).length).toBe(1)
  })

  it('M23 / D 图片校验类失败（远程 http URL / 空图 / 非图片格式 / 超限）：抛 INVALID_REQUEST，绝不上传或继续发对话', async () => {
    for (const badUrl of [
      'https://evil.example.com/a.png',
      'data:image/png;base64,',
      'data:text/plain;base64,aGVsbG8=',
    ]) {
      const fetcher = vi.fn()
      let err: any
      try {
        await buildAgentTaskRequest(makeCred(), TRAE, {
          model: 'deepseek-v4.1-flash-1214',
          channel: 'chat_v3',
          fetchImpl: fetcher as any,
          messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: badUrl } }] }],
        })
      } catch (e) { err = e }
      expect(err, badUrl).toBeTruthy()
      expect(err.code).toBe('INVALID_REQUEST')
      expect(fetcher).toHaveBeenCalledTimes(0)
    }
    let err2: any
    try {
      await buildAgentTaskRequest(makeCred(), TRAE, {
        model: 'deepseek-v4.1-flash-1214',
        channel: 'chat_v3',
        maxImageBytes: 4,
        messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,' + Buffer.from('0123456789').toString('base64') } }] }],
      })
    } catch (e) { err2 = e }
    expect(err2).toBeTruthy()
    expect(err2.code).toBe('INVALID_REQUEST')
  })

  it('D / M23 上传失败不吞掉继续发对话：get_url 500 无池报 SERVER；PUT 429 判 soft-rate 冷却并换号', async () => {
    const tag = String(Date.now()) + Math.random()
    const validPngBytes = Buffer.from('valid-png-payload-for-upload-fail-' + tag)
    {
      const calls: string[] = []
      const fetcher = async (url: string) => {
        calls.push(String(url))
        if (String(url).includes('get_resource_upload_url')) return new Response('internal error', { status: 500 })
        throw new Error('unexpected fetch: ' + url)
      }
      const resp = await openAgentTaskStreamResponse(makeCred('100000000000211'), TRAE, {
        fetchImpl: fetcher as any,
        model: 'deepseek-v4.1-flash-1214',
        channel: 'chat_v3',
        messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,' + validPngBytes.toString('base64') } }] }],
      })
      expect(resp.status).toBe(500)
      expect(String(await resp.text())).toContain('HTTP 500')
      expect(calls.some(u => u.includes(V3_PATH))).toBe(false)
    }
    {
      const uBytes = Buffer.concat([validPngBytes, Buffer.from('429')])
      const fetcher = vi.fn(async (url: string) => {
        const s = String(url)
        if (s.includes('get_resource_upload_url')) {
          return new Response(JSON.stringify({ store_infos: [{ store_uri: 'st_429_' + tag + '_' + Math.random(), auth: 'a' }], upload_hosts: ['tos.example.com'] }), { status: 200 })
        }
        if (s.includes('tos.example.com')) return new Response('too many', { status: 429 })
        return new Response('should not reach chat', { status: 500 })
      })
      const pool = {
        findAccountIdByCredential: vi.fn(async () => 'acc-1'),
        updateModelRateLimit: vi.fn(async () => {}),
        getAvailableAccount: vi.fn(async () => null),
        disabledModelsFor: () => new Set<string>(),
      }
      const adapter = new TraeAdapter({
        credentialRef: 'TRAE_ACCESS_TOKEN' as any,
        resolveCredential: async () => makeCred('100000000000212'),
        refresh: async () => {},
        fetchImpl: fetcher as any,
        product: TRAE,
        fetchRemoteModels: async () => [{ id: 'deepseek-v4.1-flash-1214', name: 'DS', function: 'chat_v3', multimodal: true }] as any,
        readImage: async () => ({ data: uBytes, mediaType: 'image/png' }),
        accountPool: pool as any,
      })
      await adapter.listModels('trae')
      let err: any
      try {
        for await (const _ch of adapter.stream({ model: 'deepseek-v4.1-flash-1214', messages: [{ role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'att_429_' + tag } }] }] } as any)) { void _ch }
      } catch (e) { err = e }
      expect(err).toBeTruthy()
      expect(err.code).not.toBe('INVALID_REQUEST')
      expect(pool.updateModelRateLimit).toHaveBeenCalled()
      expect(fetcher.mock.calls.every(c => !String(c[0]).endsWith(V3_PATH))).toBe(true)
    }
  })

  it('D 上传超时（TimeoutError/AbortError）映射为 504 可重试语义，非 INVALID_REQUEST', async () => {
    const prev = process.env.DSH_TRAE_IMAGE_UPLOAD_TIMEOUT_MS
    process.env.DSH_TRAE_IMAGE_UPLOAD_TIMEOUT_MS = '20'
    try {
      const imgUrl = 'data:image/png;base64,' + Buffer.from('timeout-img-' + Date.now() + Math.random()).toString('base64')
      const fetcher = vi.fn(async (url: string, _init?: RequestInit) => {
        if (String(url).includes('get_resource_upload_url')) {
          const e = new Error('The operation timed out')
          e.name = 'TimeoutError'
          throw e
        }
        throw new Error('unexpected: ' + url)
      })
      const resp = await openAgentTaskStreamResponse(makeCred('100000000000077'), TRAE, {
        fetchImpl: fetcher as any,
        model: 'deepseek-v4.1-flash-1214',
        channel: 'chat_v3',
        messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: imgUrl } }] }],
      })
      expect(resp.status).toBe(504)
      expect(await resp.text()).toContain('HTTP 504')
    } finally {
      if (prev === undefined) delete process.env.DSH_TRAE_IMAGE_UPLOAD_TIMEOUT_MS
      else process.env.DSH_TRAE_IMAGE_UPLOAD_TIMEOUT_MS = prev
    }
  })
})

describe('审查补守卫：M21a 出字后中断不重放不伪造 4011 / 默认路径镜像守卫', () => {
  it('M21a 已产出正文后流在 turn_completion 前 EOF：code 仍 SERVER、不含 4011、不换号不写冷却（无池与带池一致）', async () => {
    for (const withPool of [false, true]) {
      const { adapter, fetcher, pool } = makeHarness({
        withPool,
        responses: [agentSse([['thought', { thought: '正文一半' }]], false)],
      })
      const c: StreamChunk[] = []
      let err: any
      try {
        for await (const ch of adapter.stream({ model: 'deepseek-v4.1-flash-1214', messages: [{ role: 'user', content: 'hi' }] } as any)) c.push(ch)
      } catch (e) { err = e }
      expect(joinedText(c)).toBe('正文一半')
      expect(err).toBeTruthy()
      expect(err.code).toBe('SERVER')
      expect(String(err.message)).not.toContain('4011')
      expect(fetcher).toHaveBeenCalledTimes(1)
      expect(pool.updateModelRateLimit).not.toHaveBeenCalled()
      expect(pool.getAvailableAccount).not.toHaveBeenCalled()
    }
  })

  it('已产出正文后收到无 code 显式 event:error：同样抛 SERVER（非 empty 分支，绝不重放）', async () => {
    const { adapter, fetcher, pool } = makeHarness({
      withPool: true,
      responses: [agentSse([
        ['thought', { thought: '前半段' }],
        ['error', { message: 'network glitch upstream' }],
      ], false)],
    })
    let err: any
    try { await drain(adapter) } catch (e) { err = e }
    expect(err).toBeTruthy()
    expect(err.code).toBe('SERVER')
    expect(String(err.message)).not.toContain('4011')
    expect(pool.updateModelRateLimit).not.toHaveBeenCalled()
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('预缓冲阶段收到流内 4011 数字 code：仍走原有 soft-rate 冷却并换号恢复（不误伤真流内限流）', async () => {
    const { adapter, fetcher, pool } = makeHarness({
      withPool: true,
      responses: [
        agentSse([['error', { code: 4011, message: "We're sorry, your requests have exceeded the rate limit." }]], false),
        agentSse(textReplyEvents('换号成功')),
      ],
    })
    const c = await drain(adapter)
    expect(joinedText(c)).toBe('换号成功')
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(pool.updateModelRateLimit).toHaveBeenCalled()
  })

  it('默认路径镜像 blank-reasoning：纯空白思考 + 正文共存时正文完整且无 reasoning 块', async () => {
    const { adapter } = makeHarness({
      responses: [agentSse([
        ['thought', { thought: '', reasoning_content: '   ' }],
        ['thought', { thought: '正文内容' }],
      ])],
    })
    const c = await drain(adapter)
    expect(joinedText(c)).toBe('正文内容')
    expect(blocksOf(c, 'reasoning')).toEqual([])
    expect(blocksOf(c, 'text').map(b => b.text)).toEqual(['正文内容'])
  })

  it('默认路径镜像 blank-reasoning：只有空白思考 + end_turn 得到 EMPTY_RESPONSE（与 legacy 判据一致）', async () => {
    const { adapter } = makeHarness({
      responses: [agentSse([['thought', { thought: '', reasoning_content: '   ' }]])],
    })
    const c = await drain(adapter)
    const r = finishReasonOf(c)
    expect(r.kind).toBe('error')
    expect(r.failure.code).toBe('EMPTY_RESPONSE')
  })

  it('默认路径镜像正常思考：非空白 reasoning 原样保留在一个 reasoning 块内（前导空白保留）', async () => {
    const { adapter } = makeHarness({
      responses: [agentSse([
        ['thought', { reasoning_content: ' ' }],
        ['thought', { reasoning_content: '我需要确认契约。' }],
        ['thought', { thought: '好的' }],
      ])],
    })
    const c = await drain(adapter)
    const rb = blocksOf(c, 'reasoning')
    expect(rb).toHaveLength(1)
    expect(rb[0].text).toBe(' 我需要确认契约。')
    expect(joinedText(c)).toBe('好的')
  })

  it('默认路径 reasoning-loop 止损：纯思考病态重复触发 REASONING_LOOP 且提前停止读取上游流', async () => {
    const totalFrames = 400
    let producedFrames = 0
    const enc = new TextEncoder()
    const upstreamStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (producedFrames >= totalFrames) { controller.close(); return }
        producedFrames++
        const data = { thought: '', reasoning_content: '重复行 abcdefghijklmnopqrstuvwxyz abcdefghijklmnop\n' }
        controller.enqueue(enc.encode('event: thought\ndata: ' + JSON.stringify(data) + '\n\n'))
      },
    })
    const fetcher = vi.fn(async () => new Response(upstreamStream, { status: 200, headers: { 'content-type': 'text/event-stream' } }))
    const adapter = new TraeAdapter({
      credentialRef: 'TRAE_ACCESS_TOKEN' as any,
      resolveCredential: async () => makeCred(),
      refresh: async () => {},
      fetchImpl: fetcher as any,
      product: TRAE,
      fetchRemoteModels: async () => [{ id: 'deepseek-v4.1-flash-1214', name: 'DS' }] as any,
    })
    await adapter.listModels('trae')
    const c = await drain(adapter)
    const r = finishReasonOf(c)
    expect(r.kind).toBe('error')
    expect(r.failure.code).toBe(REASONING_LOOP_CODE)
    expect(String(r.failure.message)).toContain('不是')
    expect(String(r.failure.message)).toContain('token 上限')
    expect(producedFrames).toBeLessThan(totalFrames)
  })
})

describe('GitHub #298：同一 session_id 无状态轮次上限（4000105）⇒ 每 3 轮换新 + 收到即换一次', () => {
  const SESSION = 'dsh-session-298'
  // GenerateOptions.sessionId 是品牌类型 SessionId；用例里按测试惯例断言成它。
  const asSession = (v: string) => v as unknown as GenerateOptions['sessionId']
  const S4000105 = () => agentSse([['error', { code: 4000105, message: 'missing history count exceeded for session ' + SESSION }]], false)

  it('同一 DSH sessionId 连续 4 轮：前 3 轮 body.session_id 仍是原值（旧行为不变），第 4 轮换成新的 24 位 hex；conversation_id 仍稳定派生', async () => {
    const { adapter, fetcher } = makeHarness({ responses: [textReplyEvents('a'), textReplyEvents('b'), textReplyEvents('c'), textReplyEvents('d')].map(e => agentSse(e)) })
    for (let i = 1; i <= 4; i++) await drain(adapter, { sessionId: asSession(SESSION) })
    expect(fetcher).toHaveBeenCalledTimes(4)
    const bodies = [0, 1, 2, 3].map(i => decodeLastAgentRequest(fetcher.mock.calls[i]![1] as RequestInit).body)
    expect(bodies[0]!.session_id).toBe(SESSION)
    expect(bodies[1]!.session_id).toBe(SESSION)
    expect(bodies[2]!.session_id).toBe(SESSION)
    expect(bodies[3]!.session_id).not.toBe(SESSION)
    expect(bodies[3]!.session_id).toMatch(/^[0-9a-f]{24}$/)
    // conversation_id 仍从原 DSH 会话 id 派生、四轮一致（上游计数器只认 session_id）
    for (const b of bodies) expect(b.conversation_id).toBe(deriveAgentTaskConversationId(SESSION))
  })

  it('第 4 轮起自动换新后不再撞 4000105：第 4 轮拿到新 session_id', async () => {
    const { adapter, fetcher } = makeHarness({ responses: [textReplyEvents('a'), textReplyEvents('b'), textReplyEvents('c'), textReplyEvents('d'), textReplyEvents('e'), textReplyEvents('f'), textReplyEvents('g')].map(e => agentSse(e)) })
    for (let i = 1; i <= 7; i++) await drain(adapter, { sessionId: asSession(SESSION) })
    const ids = [0, 1, 2, 3, 4, 5, 6].map(i => decodeLastAgentRequest(fetcher.mock.calls[i]![1] as RequestInit).body.session_id)
    expect(ids[3]).toBe(ids[4]); expect(ids[4]).toBe(ids[5])
    expect(ids[6]).not.toBe(ids[3])
    expect(new Set([ids[0], ids[3], ids[6]]).size).toBe(3)
  })

  it('★ 上游回 4000105（零产出）：同账号、换新 session_id 重发一次即成功 —— 不写冷却、不换号、不 refresh', async () => {
    const { adapter, fetcher, pool, refresh } = makeHarness({
      withPool: true,
      responses: [S4000105(), agentSse(textReplyEvents('重发成功'))],
    })
    const chunks = await drain(adapter, { sessionId: asSession(SESSION) })
    expect(joinedText(chunks)).toBe('重发成功')
    expect(fetcher).toHaveBeenCalledTimes(2)
    const b1 = decodeLastAgentRequest(fetcher.mock.calls[0]![1] as RequestInit).body
    const b2 = decodeLastAgentRequest(fetcher.mock.calls[1]![1] as RequestInit).body
    expect(b1.session_id).toBe(SESSION)
    expect(b2.session_id).not.toBe(SESSION)
    expect(b2.conversation_id).toBe(b1.conversation_id)
    expect(pool.updateModelRateLimit).not.toHaveBeenCalled()
    expect(pool.getAvailableAccount).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('★ 换新后仍 4000105 ⇒ 抛 INVALID_REQUEST（不再兜底 SERVER），只重发一次', async () => {
    const { adapter, fetcher, pool } = makeHarness({ withPool: true, responses: [S4000105(), S4000105()] })
    let err: any
    try { await drain(adapter, { sessionId: asSession(SESSION) }) } catch (e) { err = e }
    expect(err).toBeTruthy()
    expect(err.code).toBe('INVALID_REQUEST')
    expect(String(err.message)).toContain('4000105')
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(pool.updateModelRateLimit).not.toHaveBeenCalled()
    expect(pool.getAvailableAccount).not.toHaveBeenCalled()
  })

  it('已产出正文后才遇 4000105：不重放（防重复计费），直接 INVALID_REQUEST', async () => {
    const raw = [
      'event: thought\ndata: {"thought":"已产出前半句"}\n\n',
      'event: error\ndata: {"code":4000105,"message":"missing history count exceeded for session ' + SESSION + '"}\n\n',
    ].join('')
    const { adapter, fetcher } = makeHarness({ responses: [new Response(raw, { status: 200, headers: { 'content-type': 'text/event-stream' } })] })
    const seen: StreamChunk[] = []
    let err: any
    try {
      for await (const ch of adapter.stream({ model: 'deepseek-v4.1-flash-1214', messages: [{ role: 'user', content: 'hi' }], sessionId: asSession(SESSION) } as unknown as GenerateOptions)) seen.push(ch)
    } catch (e) { err = e }
    expect(joinedText(seen)).toBe('已产出前半句')
    expect(err?.code).toBe('INVALID_REQUEST')
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('DSH 没传 sessionId ⇒ 不轮换（body.session_id 仍是每次随机的 24 位 hex，逐次不同）', async () => {
    const { adapter, fetcher } = makeHarness({ responses: [agentSse(textReplyEvents('a')), agentSse(textReplyEvents('b'))] })
    await drain(adapter); await drain(adapter)
    const b1 = decodeLastAgentRequest(fetcher.mock.calls[0]![1] as RequestInit).body
    const b2 = decodeLastAgentRequest(fetcher.mock.calls[1]![1] as RequestInit).body
    expect(b1.session_id).toMatch(/^[0-9a-f]{24}$/)
    expect(b2.session_id).toMatch(/^[0-9a-f]{24}$/)
    expect(b1.session_id).not.toBe(b2.session_id)
  })

  it('两个不同 DSH 会话各自独立计数：A 用 3 轮后 A 换新，不影响 B 的第 1 轮仍用 B 原值', async () => {
    const { adapter, fetcher } = makeHarness({ responses: [textReplyEvents('1'), textReplyEvents('2'), textReplyEvents('3'), textReplyEvents('4'), textReplyEvents('5')].map(e => agentSse(e)) })
    for (let i = 0; i < 3; i++) await drain(adapter, { sessionId: asSession('sess-A') })
    await drain(adapter, { sessionId: asSession('sess-A') })
    await drain(adapter, { sessionId: asSession('sess-B') })
    const ids = [0, 1, 2, 3, 4].map(i => decodeLastAgentRequest(fetcher.mock.calls[i]![1] as RequestInit).body.session_id)
    expect(ids[0]).toBe('sess-A'); expect(ids[1]).toBe('sess-A'); expect(ids[2]).toBe('sess-A')
    expect(ids[3]).not.toBe('sess-A')
    expect(ids[4]).toBe('sess-B')
  })
})

describe('GitHub #298 补守卫：per-stream 只重发一次 / forceNext 重置 uses / 256 上限淘汰', () => {
  const SESSION = 'dsh-session-298b'
  const S = (s: string) => s as unknown as GenerateOptions['sessionId']
  const E4000105 = () => agentSse([['error', { code: 4000105, message: 'missing history count exceeded for session ' + SESSION }]], false)

  it('同一 adapter 同一 sessionId 的第二个 stream 遇 4000105 仍能重发一次并成功（M10：sessionExhaustedRetried 必须是 per-stream，不能变成实例字段）', async () => {
    const { adapter, fetcher } = makeHarness({
      responses: [E4000105(), E4000105(), E4000105(), agentSse(textReplyEvents('第二个 stream 恢复'))],
    })
    // 第一个 stream：orig → 4000105 → 换新 → 又 4000105 → 抛 INVALID_REQUEST（共 2 fetch）
    let e1: any
    try { await drain(adapter, { sessionId: S(SESSION) }) } catch (e) { e1 = e }
    expect(e1?.code).toBe('INVALID_REQUEST')
    expect(fetcher).toHaveBeenCalledTimes(2)
    // 第二个 stream（同 adapter、同 sessionId）必须还能再换新重发一次并成功（fetch 3、4）
    const chunks = await drain(adapter, { sessionId: S(SESSION) })
    expect(joinedText(chunks)).toBe('第二个 stream 恢复')
    expect(fetcher).toHaveBeenCalledTimes(4)
  })

  it('forceNext 之后 uses 从 0 重新计：新 session_id 能再用满 3 次（序列 orig → 新×3 → 再新）', async () => {
    const { adapter, fetcher } = makeHarness({
      responses: [E4000105(), ...Array.from({ length: 5 }, () => agentSse(textReplyEvents('ok')))],
    })
    // 第 1 次：orig 立即 4000105 → forceNext 换 A → 同 stream 重发成功（A 用 1 次）
    await drain(adapter, { sessionId: S(SESSION) })
    // 再 4 次：A 还有 2 次（第 2、3 次），第 4 次起换 B
    for (let i = 0; i < 4; i++) await drain(adapter, { sessionId: S(SESSION) })
    const ids = Array.from({ length: 6 }, (_, i) => decodeLastAgentRequest(fetcher.mock.calls[i]![1] as RequestInit).body.session_id)
    expect(ids[0]).toBe(SESSION)
    const A = ids[1]
    expect(A).not.toBe(SESSION)
    expect(ids[2]).toBe(A); expect(ids[3]).toBe(A)   // A 共 3 次（重发那次算 1）
    expect(ids[4]).not.toBe(A)
    expect(ids[4]).toBe(ids[5])
  })

  it('agentTaskSessions 上限 256：插入第 257 个会话时淘汰最旧的一条（Map 插入序 FIFO），forceNext 对未知键同样受上限约束', async () => {
    const { adapter, fetcher } = makeHarness({
      responses: Array.from({ length: 300 }, () => agentSse(textReplyEvents('ok'))),
    })
    for (let i = 0; i < 256; i++) await drain(adapter, { sessionId: S('s-298-' + i) })
    const map = (adapter as any).agentTaskSessions as Map<string, unknown>
    expect(map.size).toBe(256)
    expect(map.has('s-298-0')).toBe(true)
    await drain(adapter, { sessionId: S('s-298-256') })
    expect(map.size).toBe(256)
    expect(map.has('s-298-0')).toBe(false)
    expect(map.has('s-298-256')).toBe(true)
    // forceNext 对未知键：也走上限淘汰，不越界
    ;(adapter as any).forceNextAgentTaskSession('s-298-256')
    expect(map.size).toBe(256)
    expect(fetcher.mock.calls.length).toBeGreaterThanOrEqual(257)
  })
})
