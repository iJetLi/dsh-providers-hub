/**
 * TRAE 官方客户端 agent 任务协议（`POST /api/agent/v3/create_agent_task`）的报文编解码与事件解析。
 *
 * 协议参考与报文编解码移植自 MIT 许可的 `magpie-community/plugins`
 * （`packages/trae/agentv3.mjs`，`@magpie-community/opencode-trae-auth`）：
 *
 * MIT License
 * 
 * Copyright (c) 2026 magpie-community contributors
 * 
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 * 
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 * 
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'

export const V3_PATH = '/api/agent/v3/create_agent_task'

/** 官方桌面客户端版本（3.4.x agent 协议来源版本）。 */
export const V3_CLIENT = { version: '3.4.38', code: '20261124' }

// 客户端 AES-256-GCM 基础密钥：前 8 字节与每次请求的随机 salt 逐字节异或得到本次会话密钥。
//
// ⚠️ 根密钥不以连续十六进制明文出现：逐字节掩码后 base64 存储，运行时还原（2026-12-24 用户要求）。
// 这只是防「随手 grep / 直接复制」，**不是安全边界** —— 客户端必须能解出同一把钥匙，读者也能还原。
const BASE_KEY_MASKED_B64 = 'aqWnNjsQ2faX20BFHGG9AYrIBU4IUnNrnFKlqksq2NM='
function revealBaseKey(): Buffer {
  const raw = Buffer.from(BASE_KEY_MASKED_B64, 'base64')
  for (let i = 0; i < raw.length; i++) raw[i] = raw[i]! ^ ((i * 37 + 11) & 0xff)
  return raw
}
const BASE_KEY = revealBaseKey()

/** 仅供单测「独立解密」校验取根密钥（不导出到包入口）。 */
export function __testBaseKey(): Buffer {
  return Buffer.from(BASE_KEY)
}
const OLD_IMAGE = '[历史图片]'

export interface SealedBody {
  body: string
  pin: string
  at: string
}

export interface AgentTaskAccount {
  token: string
  uid: string
  /** 15 位数字字符串（设备标识）。 */
  deviceId: string
}

export interface ToolSpec {
  name?: string
  description?: string
  parameters?: unknown
  function?: {
    name?: string
    description?: string
    parameters?: unknown
  }
  [key: string]: unknown
}

export interface AgentTaskRequestShape {
  messages?: unknown
  tools?: unknown
  tool_choice?: unknown
}

export interface OfferedTool {
  name: string
  description?: string
  parameters?: unknown
  [key: string]: unknown
}

export interface AgentTaskPart {
  reasoning?: string
  text?: string
  call?: { id: string, name: string, arguments: string }
  usage?: Record<string, unknown>
  finish?: string
  error?: string
  code?: unknown
  /** 未产出任何可见正文/工具调用的空回答或提前断流（供上层走同账号一次空响应重试）。 */
  empty?: boolean
}

export interface SealOptions {
  salt?: Buffer
  nonce?: Buffer
  at?: number
}

/** 加密请求体：base64(nonce ‖ ciphertext ‖ tag)，`pin` 为 16 位十六进制 salt，`at` 为秒级时间戳（AAD）。 */
export function seal(plain: string, options: SealOptions = {}): SealedBody {
  const { salt = randomBytes(8), nonce = randomBytes(12), at = Math.floor(Date.now() / 1000) } = options
  if (salt.length !== 8) throw new Error('trae agent task salt must be 8 bytes')
  if (nonce.length !== 12) throw new Error('trae agent task nonce must be 12 bytes')
  const key = Buffer.from(BASE_KEY)
  for (let i = 0; i < 8; i++) key[i] ^= salt[i]
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(Buffer.from(String(at), 'ascii'))
  const ct = Buffer.concat([cipher.update(Buffer.from(plain, 'utf8')), cipher.final()])
  return {
    body: Buffer.concat([nonce, ct, cipher.getAuthTag()]).toString('base64'),
    pin: Buffer.from(salt).toString('hex'),
    at: String(at),
  }
}

/** `seal` 的逆运算（用于行为级测试与自检）。 */
export function unseal(body: string, pin: string, at: string): string {
  const key = Buffer.from(BASE_KEY)
  const salt = Buffer.from(pin, 'hex')
  if (salt.length !== 8) throw new Error('invalid pin length')
  for (let i = 0; i < 8; i++) key[i] ^= salt[i]
  const b = Buffer.from(body, 'base64')
  const decipher = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12))
  decipher.setAAD(Buffer.from(String(at), 'ascii'))
  decipher.setAuthTag(b.subarray(b.length - 16))
  return Buffer.concat([decipher.update(b.subarray(12, b.length - 16)), decipher.final()]).toString('utf8')
}

type Dict = Record<string, unknown>

const isRecord = (v: unknown): v is Dict => v !== null && typeof v === 'object'
const isImage = (p: unknown): boolean =>
  isRecord(p) && (p.type === 'image_url' || p.type === 'image' || p.type === 'input_image' || p.image_url != null)

const textOf = (p: unknown): string => {
  if (typeof p === 'string') return p
  if (!isRecord(p)) return ''
  if (['text', 'input_text', 'output_text'].includes(String(p.type)) || (!p.type && 'text' in p)) {
    return String(p.text ?? p.content ?? '')
  }
  return ''
}

const partsOf = (c: unknown): unknown[] =>
  c == null ? [] : typeof c === 'string' ? [c] : Array.isArray(c) ? c : [c]

const said = (c: unknown): string =>
  partsOf(c).map(p => (isImage(p) ? OLD_IMAGE : textOf(p))).filter(Boolean).join('\n').trim()

/** 把多轮消息（含 assistant tool_calls 与 role:tool 结果）拍平为单段会话 prompt；system 单独抽出。 */
export function flatten(messages: unknown): { prompt: string, system: string } | null {
  if (!Array.isArray(messages)) return null
  const names = new Map<string, string>()
  for (const m of messages) {
    const calls = isRecord(m) && Array.isArray(m.tool_calls) ? m.tool_calls : []
    for (const c of calls) {
      if (isRecord(c) && c.id && isRecord(c.function) && c.function.name) {
        names.set(String(c.id), String(c.function.name))
      }
    }
  }
  const blocks: string[] = []
  const system: string[] = []
  for (const m of messages) {
    if (!isRecord(m)) continue
    const role = String(m.role ?? 'user').toLowerCase()
    if (role === 'system' || role === 'developer') {
      const t = said(m.content)
      if (t) system.push(t)
      continue
    }
    if (role === 'user') {
      blocks.push('User: ' + said(m.content))
    } else if (role === 'assistant') {
      const t = said(m.content)
      let out = t ? 'Assistant: ' + t : 'Assistant:'
      const calls = Array.isArray(m.tool_calls) ? m.tool_calls : []
      for (const c of calls) {
        if (!isRecord(c)) continue
        const fn = isRecord(c.function) ? c.function : {}
        const name = String(fn.name ?? c.name ?? '').trim()
        let args: unknown = fn.arguments
        if (args && typeof args === 'object') args = JSON.stringify(args)
        out += `\n[Assistant called tool ${name} (call_id=${String(c.id ?? '')}) with arguments: ${args === undefined ? '' : String(args)}]`
      }
      blocks.push(out)
    } else if (role === 'tool' || role === 'function') {
      const id = String(m.tool_call_id ?? '')
      const name = String(m.name ?? names.get(id) ?? '').trim()
      blocks.push(`Tool result (call_id=${id}${name ? ', name=' + name : ''}):\n` + said(m.content))
    } else {
      blocks.push(`${role}: ${said(m.content)}`)
    }
  }
  if (!blocks.length) return null
  return { prompt: blocks.join('\n\n'), system: system.join('\n\n') }
}

/** 按 `tool_choice` 计算本轮允许模型调用的工具（`none` 不开放任何工具，指定函数只开放该函数）。 */
export function offeredOf(req: AgentTaskRequestShape): OfferedTool[] {
  const choice = req.tool_choice
  if (choice === 'none' || !Array.isArray(req.tools)) return []
  const choiceRec: Record<string, unknown> | null = typeof choice === 'object' && choice !== null
    ? choice as Record<string, unknown>
    : null
  const choiceFn: Record<string, unknown> | null = choiceRec && isRecord(choiceRec.function)
    ? choiceRec.function as Record<string, unknown>
    : null
  const only = choiceRec
    ? String((choiceFn ? choiceFn.name : undefined) ?? choiceRec.name ?? '')
    : typeof choice === 'string' && !['auto', 'required', 'any', ''].includes(choice)
      ? choice
      : ''
  const out = new Map<string, OfferedTool>()
  for (const t of req.tools as unknown[]) {
    const rec = isRecord(t) ? t : {}
    const fn = isRecord(rec.function) ? rec.function : rec
    const name = String(fn.name ?? '').trim()
    if (!name || out.has(name) || (only && name !== only)) continue
    out.set(name, { ...fn, name })
  }
  return [...out.values()]
}

/** 把工具声明转成 `mcp_tool_list` 与 `mcp_tool_name`（后者必须是 map，数组会被上游 400 拒绝）。 */
export function toolsOf(req: AgentTaskRequestShape): {
  list: Array<{ server_name: string, defer_loading_server_name: string, tools: Array<{ name: string, full_label: string, description: string, input_schema: string }> }>,
  names: Record<string, string[]>,
} {
  const tools = offeredOf(req).map((fn) => {
    let schema: unknown = fn.parameters ?? { type: 'object', properties: {} }
    if (typeof schema !== 'string') schema = JSON.stringify(schema)
    return { name: fn.name, full_label: 'client_' + fn.name, description: String(fn.description ?? ''), input_schema: String(schema) }
  })
  if (!tools.length) return { list: [], names: {} }
  return {
    list: [{ server_name: 'client', defer_loading_server_name: 'client', tools }],
    names: { client: tools.map(t => t.name) },
  }
}

/**
 * 上游对 `available_tool_list` 的**准入门槛**（GitHub #329，报障者 `@li5387-lang` 单变量实测）。
 *
 * ⚠️⚠️ 这个字段原先**恒为 `[]`**，而 2026-12-27 07:47 起上游把它变成了准入判据的一部分：
 *
 * | `available_tool_list` | 结果 |
 * |---|---|
 * | `[]`（0~9 项，哪怕 prompt 只有 `'ping'`） | **403 `access_rejected [U002]`** |
 * | ≥10 项（实测补到 16） | **200 出字** |
 *
 * 同一秒、同一账号、同一套身份头、除该字段外**逐字段相同**的 A/B 已由报障者给出
 * （`x-tt-logid` 成对）；另一份独立实现 `dingminhua/dsh-connect-trae` v4.20.2 与
 * `NextAgentX/qoder-trae-workbuddy-switch` #379 也是同一结论（≥10 / 16 槽位）。
 *
 * 所以：**这里绝不能再发 `[]`**。真实业务工具用 `client_<name>`（与 `mcp_tool_list[*].tools[*].full_label`
 * 对应），不足 {@link TRAE_AVAILABLE_TOOL_SLOTS} 项时用占位名补齐 —— 模型看到的工具清单
 * 仍只来自 `mcp_tool_list` / `toolNote`，占位名在解析侧被丢弃（见 `parseTraeStream`）。
 */
export const TRAE_AVAILABLE_TOOL_SLOTS = 16

/** 占位槽位前缀（解析侧据此丢弃模型误点的槽位）。 */
export const TRAE_TOOL_SLOT_PREFIX = '__trae_client_tool_slot_'

/** 构造非空的 `available_tool_list`：真实 `client_*` 优先，个数不足则补占位到 16。 */
export function availableToolListForUpstream(clientNames: readonly string[] | undefined): string[] {
  const labels: string[] = []
  for (const raw of clientNames ?? []) {
    const name = String(raw ?? '').trim()
    if (name.length === 0) continue
    const label = 'client_' + name
    if (!labels.includes(label)) labels.push(label)
  }
  const size = Math.max(TRAE_AVAILABLE_TOOL_SLOTS, labels.length)
  return Array.from({ length: size }, (_, i) => labels[i] ?? TRAE_TOOL_SLOT_PREFIX + i)
}

/** 工具调用尾注（放在 prompt 末尾、工具结果回传提示之前，指导模型经 run_mcp 调用业务工具）。 */
export function toolNote(names: readonly string[] | undefined): string {
  if (!names?.length) return ''
  return `Available tools: ${names.join(', ')}.\nOnly these can be run in this conversation. Call one through run_mcp, with server_name "client" and tool_name exactly as written here. A call to any other name fails, even if an earlier turn made one.`
}

function dayOf(now: Date): { date: string, stamp: string } {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'long' })
  const p: Record<string, string> = {}
  for (const x of f.formatToParts(now)) p[x.type] = x.value
  return { date: `${p.year}-${p.month}-${p.day}`, stamp: `${p.year}${p.month}${p.day} 00:00:00, ${p.weekday}` }
}

function variablesOf(a: AgentTaskAccount, model: string, prompt: string, system: string, now: Date): Record<string, unknown> {
  const d = dayOf(now)
  return {
    agent_name: 'Agent', agent_type: 'solo_agent', is_solo_mode: true, is_in_chat_mode: false, is_in_plan_v2: true,
    finish_tool_name: 'finish', response_can_be_text: true, native_function_call: true, is_auto_mode: false,
    powered_by: model, date: d.date, current_time: d.stamp, user_timezone: 'Asia/Shanghai',
    workspace_folder: '', workspace_folders: '', workspace_rule: '', global_rule: '', left_turns: null,
    enable_multi_agent_reader: false, sub_agents: null, parent_agent_instruction: null, user_auto_run_prompt: null,
    custom_agent_prompt: system || null, system_type: 'Windows', locale: 'zh-cn', language_settings: 'zh-cn',
    environment_context: '', os_version: 'Windows 11 Pro', available_commands: null, actived_environments: '',
    supported_environments: '', init_env_enabled: 'true', has_terminal_info: true, max_terminals_count: 5,
    available_terminals_count: 0,
    available_terminals: '<available_terminal>\nNo available terminals. Running command will automatically create a new terminal.\n</available_terminal>',
    terminal_shell_type: 'powershell7+', memory_info: null, project_chat_memory_folder: '', chat_memory_folder: '',
    project_id_for_chat_memory: '', enable_chat_memory_with_history: false, enable_todo_list: true, empty_todo_list: true,
    current_filename: '', brand: 'Trae', hash_workspace: false, hash_code: 0, hash_file: 0, hash_folder: 0,
    is_command: false, identifier: '', is_inline_chat: false, badge_clickable: true, workspace_path: '', file_path: null,
    is_workspace_folder_changed: false, is_worktree: false, home_dir: '', unique_user_id: String(a.deviceId || a.uid || ''),
    workspace_id: '', user_data_dir: '', skills_dir: null, vm_session_base_dir: null, work_dir: null, upload_dir: null,
    design_libraries_dir: null, enable_terminal_tool: null, enable_plan_mode: null, language: '', raw_input: prompt,
    input: prompt, doc_type: '', sandbox_mode_enabled: 'true', sandbox_filesystem_config: '', sandbox_network_config: null,
    ralph_loop_context: null, is_scheduled_task: null,
  }
}

/**
 * 构造 `create_agent_task` 请求体对象（未加密）。
 * `model` 传基础模型名（调用方负责剥离变体后缀）；`conv` 为稳定会话 UUID。
 */
export function v3Body(
  req: AgentTaskRequestShape,
  a: AgentTaskAccount,
  model: string,
  options: { conv?: string, effort?: string, now?: Date } = {},
): Record<string, unknown> | null {
  const { conv = '', effort = '', now = new Date() } = options
  const flat = flatten(req.messages)
  if (!flat) return null
  const tools = toolsOf(req)
  const prompt = [flat.prompt, toolNote(tools.names.client)].filter(Boolean).join('\n\n')
  const query = JSON.stringify([{ type: 'text', data: { content: prompt } }])
  const body: Record<string, unknown> = {
    agent_id: null, tunnel_id: null, is_custom_model: false, provider: '',
    conversation_id: conv || randomUUID(),
    session_id: randomBytes(12).toString('hex'),
    user_id: String(a.uid ?? ''), device_id: String(a.deviceId ?? ''),
    ide_version: V3_CLIENT.version, plugin_channel: 'stable_cn',
    agent_type: 'solo_agent', function: 'solo_agent', config_name: model, model_name: model, config_source: 1,
    agent_version: 'v3', mode_type: 2, is_solo_mode: true, session_type: 'side_chat', permission_profile_id: 'auto_approval',
    extra: { auth_token: a.token, user_scope: 'marscode' },
    query,
    user_input: { id: randomBytes(12).toString('hex'), messages: [{ type: 'text', text_content: prompt }], query },
    history_id_list: [], missing_history: null,
    // ⚠️ 不能是 `[]`：上游在 2026-12-27 之后把「≥10 项」做成了准入门槛（见 `availableToolListForUpstream`）。
    available_tool_list: availableToolListForUpstream(tools.names.client),
    mcp_tool_list: tools.list, mcp_tool_name: tools.names,
    render_context: { variables: JSON.stringify(variablesOf(a, model, prompt, flat.system, now)), references: {} },
    request_seq: 1, queue_id: null, custom_agent_list: [], custom_subagent_info: {},
    extra_config: {
      disable_parallel_agent: true, enable_todo_list: true, enable_core_memory: false,
      enable_ask_user_question_tool_user_config: true, enable_init_command_user_config: false,
      enable_chat_memory_user_config: false, enable_cloud_memory_client_config: false,
      disable_exit_plan_mode_tool: true, visible_session_ids: null, hooks_configured: false,
    },
    skill_list: [], skill_list_changed: false, access_type: 0, is_remote_req: false, mcp_folder_base_path: '',
    enable_decouple_model_extra_config: true, history_message_limit: 600,
    raw_rules: flat.system ? [{ file_path: 'SYSTEM_INSTRUCTIONS.md', content: flat.system, rule_type: 'always_apply' }] : [],
  }
  if (effort) body.reasoning_effort_level = String(effort)
  return body
}

/**
 * 合并上游流式工具参数片段。
 * 两种真实形态都必须支持：
 * 1. 原始 JSON 字节流按任意位置切分（如 `{"server_name":"client",` + `"tool_name":...}`）：先尝试整段拼接解析；
 * 2. Trae 同一 key 的累积片段（如 `{"cmd":"cd C:\\de"}` + `{"cmd":"anc"}`）：整段拼接非合法 JSON 时按 key 合并字符串值。
 */
export function mergeArgs(pieces: readonly unknown[]): Dict {
  const joined = pieces.map(p => (typeof p === 'string' ? p : JSON.stringify(p) ?? '')).join('').trim()
  if (joined) {
    try {
      const whole = JSON.parse(joined) as unknown
      if (isRecord(whole) && !Array.isArray(whole)) return whole
    } catch { /* 非整段 JSON，走按 key 片段合并 */ }
  }
  const keys = new Map<string, { s: string, raw: unknown, str: boolean }>()
  for (const p of pieces) {
    let o: unknown = p
    if (typeof o === 'string') {
      try { o = JSON.parse(o) } catch { continue }
    }
    if (!isRecord(o) || Array.isArray(o)) continue
    for (const [k, v] of Object.entries(o)) {
      const s = keys.get(k) ?? { s: '', raw: undefined as unknown, str: false }
      keys.set(k, s)
      if (typeof v === 'string') {
        if (!v) continue
        s.str = true
        s.s = s.s && v.startsWith(s.s) ? v : s.s + v
      } else {
        s.raw = v
      }
    }
  }
  const out: Dict = {}
  for (const [k, s] of keys) {
    if (s.str) out[k] = s.s
    else if (s.raw !== undefined) out[k] = s.raw
  }
  return out
}

/** 解包 `run_mcp {server_name, tool_name, args}` 为业务工具名与参数。 */
export function unwrapCall(name: string, args: unknown, declared: ReadonlySet<string>): { name: string, args: Dict } {
  // 模型直接以 mcp_tool_list 里的 full_label（client_<name>）作为工具名发起调用时同样剥掉前缀
  if (name !== 'run_mcp') {
    const rawArgs = isRecord(args) && !Array.isArray(args) ? args : {}
    if (!declared.has(name) && name.startsWith('client_') && declared.has(name.slice(7))) {
      return { name: name.slice(7), args: rawArgs }
    }
    return { name, args: rawArgs }
  }
  if (!isRecord(args)) return { name, args: {} }
  let inner = String(args.tool_name ?? args.name ?? '').trim()
  if (!inner) return { name, args }
  if (!declared.has(inner) && inner.startsWith('client_') && declared.has(inner.slice(7))) inner = inner.slice(7)
  let a: unknown = args.args ?? args.arguments
  if (typeof a === 'string') {
    try { a = JSON.parse(a) } catch { a = { arguments: a } }
  }
  return { name: inner, args: isRecord(a) && !Array.isArray(a) ? a : {} }
}

const plain = (name: string): string => String(name).toLowerCase().replace(/[\s_.-]+/g, '')

function shapeOf(fn: OfferedTool): { props: Record<string, any>, required: string[] } {
  let p: unknown = fn.parameters
  if (typeof p === 'string') {
    try { p = JSON.parse(p) } catch { p = null }
  }
  const rec = isRecord(p) ? p : {}
  return {
    props: isRecord(rec.properties) ? (rec.properties as Record<string, any>) : {},
    required: Array.isArray(rec.required) ? (rec.required as string[]) : [],
  }
}

function takes(p: Record<string, unknown> | undefined, v: unknown): boolean {
  const type = v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v
  const rawType = p?.type
  const types = rawType == null ? [] : Array.isArray(rawType) ? rawType.map(String) : [String(rawType)]
  if (types.length && !types.includes(type) && !(type === 'number' && Number.isInteger(v) && types.includes('integer'))) return false
  return !Array.isArray(p?.enum) || (p!.enum as unknown[]).includes(v)
}

const fits = (args: Dict, shape: { props: Record<string, any>, required: string[] }): boolean =>
  shape.required.every(k => args[k] !== undefined)
  && Object.entries(args).every(([k, v]) => Object.hasOwn(shape.props, k) && takes(shape.props[k], v))

const STARTS_AGENT = /(?:^|__)(?:task|(?:(?:spawn|run|start|launch)[_-]?)?(?:sub[_-]?)?agent)$/i
const CARRIES = /(?<!\b(?:not|never|without) |n't )(?:\bfork|\binherit|\balready sees)/i

function startsFresh(fn: OfferedTool): boolean {
  const { props } = shapeOf(fn)
  const prompt = props.prompt
  if (!STARTS_AGENT.test(fn.name) || !prompt || !takes({ type: prompt.type }, '') || Object.keys(props).some(k => /fork/i.test(k))) return false
  const about = String(fn.description ?? '')
  return !CARRIES.test(about.split(/[.\n]/, 1)[0]) && !CARRIES.test(String(prompt.description ?? '')) && !/\bomit[^.\n]*\bfork/i.test(about)
}

const TRAE_AGENTS = new Set(['search', 'generalpurposetask', 'linuxoperationexpert'])
const AGENT_TYPE = ['subagent_type', 'agent_type', 'agent_preset', 'agent']

function freshAgent(args: Dict, offered: readonly OfferedTool[]): { name: string, args: Dict } | null {
  const tools = offered.filter(startsFresh)
  if (tools.length !== 1 || tools[0].name.includes('__')) return null
  const shape = shapeOf(tools[0])
  const { query, prompt, subagent_type: kind, response_language: language, ...rest } = args
  const work = [...new Set([query, prompt].filter(v => v != null && v !== ''))]
  if (work.length !== 1 || typeof work[0] !== 'string' || !work[0].trim()) return null
  const out: Dict = Object.fromEntries(Object.entries(rest).filter(([, v]) => v != null && v !== ''))
  out.prompt = work[0]
  if (language && shape.props.response_language) out.response_language = language
  const field = AGENT_TYPE.find(k => Object.hasOwn(shape.props, k))
  if (kind && field && !(field in out)) {
    const allowed = shape.props[field]?.enum
    if (Array.isArray(allowed) ? allowed.includes(kind) : field === 'subagent_type' && !TRAE_AGENTS.has(plain(String(kind)))) out[field] = kind
  }
  return fits(out, shape) ? { name: tools[0].name, args: out } : null
}

/** 把未声明的工具名纠偏为同名（忽略大小写/标点）的已声明工具，或把官方 Task 映射为 subagent。 */
export function declaredCall(call: { name: string, args: Dict }, declared: ReadonlySet<string>, offered: readonly OfferedTool[]): { name: string, args: Dict } {
  if (declared.has(call.name)) return call
  const name = plain(call.name)
  const same = offered.filter(fn => plain(fn.name) === name)
  if (same.length === 1 && fits(call.args, shapeOf(same[0]))) return { name: same[0].name, args: call.args }
  return (name === 'task' && freshAgent(call.args, offered)) || call
}

function isKeyByKeyPieces(pieces: unknown[]): boolean {
  if (pieces.length < 2) return false
  // 若后续某个片段重新以 "{" 开头，说明这是逐 key 重发的对象片段（非整段 JSON 被切断）。
  const startsNewObj = pieces.slice(1).some((p) => {
    if (isRecord(p)) return true
    return typeof p === 'string' && p.trimStart().startsWith('{')
  })
  if (startsNewObj) return true
  return pieces.every((p) => {
    if (isRecord(p)) return true
    if (typeof p !== 'string') return false
    try {
      return isRecord(JSON.parse(p))
    } catch {
      return false
    }
  })
}

const FINISH: Record<string, string> = { end_turn: 'stop', tool_use: 'tool_calls', max_tokens: 'length', stop: 'stop', tool_calls: 'tool_calls', length: 'length', content_filter: 'content_filter' }

/** 合并多轮模型调用的 token_usage（prompt 取首轮，completion / reasoning 累加）。 */
export function turnUsage(calls: readonly Record<string, any>[]): Record<string, any> | null {
  const each = calls.filter((u, i) => u.prompt_tokens !== calls[i + 1]?.prompt_tokens)
  if (each.length < 2) return each[0] ?? null
  const sum = (of: (u: Record<string, any>) => unknown): number => each.reduce((n, u) => n + (Number(of(u)) || 0), 0)
  const { completion_tokens_details: _ignored, reasoning_tokens: _ignoredReasoning, ...first } = each[0]
  void _ignored
  void _ignoredReasoning
  const written = sum(u => u.completion_tokens)
  const thought = sum(u => u.completion_tokens_details?.reasoning_tokens ?? u.reasoning_tokens)
  return {
    ...first,
    completion_tokens: written,
    total_tokens: Number(first.prompt_tokens ?? 0) + written,
    ...(thought ? { completion_tokens_details: { reasoning_tokens: thought } } : {}),
  }
}

/**
 * 把 `create_agent_task` 上游事件 `{event, data}` 流解析为统一片段流。
 * 事件语义：正文增量在 `thought` 事件的 `thought` 字段、`output`/`message` 的 `response`/`content` 字段；
 * 思考增量在 `reasoning_content`；`tool_call` 片段按 id 聚合到轮末统一解包；
 * `turn_completion`/`done`/`chat_done` 为正常结束标记；提前断流或零正文零工具输出会产出 `{error, code}`。
 */
export async function* v3Parts(
  events: AsyncIterable<{ event: string, data: unknown }>,
  tools: readonly ToolSpec[],
  options: {
    tokensOf: (raw: unknown) => Record<string, unknown> | null,
    callId: () => string,
    offered?: readonly OfferedTool[],
  },
): AsyncGenerator<AgentTaskPart> {
  const toolList = Array.isArray(tools) ? tools : []
  const offered = options.offered ?? offeredOf({ tools: toolList })
  const declared = new Set(toolList.map(t => String(t?.function?.name ?? t?.name ?? '')).filter(Boolean))
  const calls = new Map<string, { id: string, name: string, pieces: unknown[] }>()
  const counts: Array<Record<string, any>> = []
  let finish = ''
  let done = false
  let text = false

  for await (const { event, data } of events) {
    const d: Dict = isRecord(data) ? data : {}
    if (event === 'error' || (!event && (d.code != null || d.error != null) && !d.thought && !d.content)) {
      const e: Dict = isRecord(d.error) ? d.error : {}
      yield {
        error: String(d.message ?? d.msg ?? e.message ?? (typeof data === 'string' ? data : '')) || '上游 agent 任务返回错误',
        code: d.code ?? e.code ?? null,
      }
      return
    }
    if (event === 'thought' || event === 'output' || event === 'message') {
      const r = d.reasoning_content
      if (typeof r === 'string' && r) yield { reasoning: r }
      const t = event === 'thought' ? d.thought : (d.response ?? d.content)
      if (typeof t === 'string' && t) {
        text = true
        yield { text: t }
      }
      continue
    }
    if (event === 'tool_call') {
      const id = String(d.toolcall_id ?? d.tool_call_id ?? d.toolCallId ?? d.id ?? '').trim()
      const name = String(d.tool_name ?? d.name ?? '').trim()
      if (!id && !name) continue
      // 占位槽位只为过准入，模型若误点必须丢弃（不进工具调用、不触发幽灵调用）。
      if (name.startsWith(TRAE_TOOL_SLOT_PREFIX)) continue
      const key = id || 'name:' + name
      const c = calls.get(key) ?? { id: id || options.callId(), name, pieces: [] as unknown[] }
      calls.set(key, c)
      if (name) c.name = name
      const args = d.arguments ?? d.args
      if (args != null && args !== '') c.pieces.push(args)
      continue
    }
    if (event === 'token_usage') {
      const u = options.tokensOf(isRecord(d.usage) ? d.usage : d)
      if (u) counts.push(u)
      continue
    }
    if (event === 'turn_completion' || event === 'done' || event === 'chat_done') {
      done = true
      const f = FINISH[String(d.finish_reason ?? d.stop_reason ?? '').trim().toLowerCase()]
      if (f) finish = f
      continue
    }
  }

  if (!done) {
    yield { error: '上游 agent 任务在 turn 完成前结束（未收到 turn_completion）', code: null, empty: true }
    return
  }
  const out: Array<{ id: string, name: string, arguments: string }> = []
  for (const c of calls.values()) {
    const whole = c.pieces.map(p => typeof p === 'string' ? p : JSON.stringify(p)).join('').trim()
    let wholeObj: Dict | null = null
    try {
      const parsed: unknown = whole ? JSON.parse(whole) : null
      if (isRecord(parsed)) wholeObj = parsed
    } catch { /* 半截 JSON 或闭合但非法的 JSON */ }
    if (wholeObj === null && whole && !isKeyByKeyPieces(c.pieces)) {
      // 原始文本流里的半截/非法 JSON 必须原样透传给上层参数校验，不能被 mergeArgs 吞成空对象 "{}"。
      if (c.name) out.push({ id: c.id, name: c.name, arguments: c.pieces.map(p => typeof p === 'string' ? p : JSON.stringify(p)).join('') })
      continue
    }
    const u = declaredCall(unwrapCall(c.name, wholeObj ?? mergeArgs(c.pieces), declared), declared, offered)
    if (u.name) out.push({ id: c.id, name: u.name, arguments: JSON.stringify(u.args) })
  }
  // 已收到正常结束标记（turn_completion / done / chat_done）但零正文零工具调用：
  // 不在这里伪造 error，照常发出 finish，交给上层 consumeSse 既有的空白思考抑制与
  // resolveEmptyResponseReason（stop + 0 块 → EMPTY_RESPONSE）处理，与 legacy 完全同判据。
  for (const c of out) yield { call: c }
  const usage = turnUsage(counts)
  if (usage) yield { usage: usage as Record<string, unknown> }
  yield { finish: out.length && finish !== 'length' ? 'tool_calls' : finish || 'stop' }
}
