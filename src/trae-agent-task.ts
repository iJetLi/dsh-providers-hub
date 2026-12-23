/**
 * TRAE 官方客户端对话主通道：`POST /api/agent/v3/create_agent_task` 桥接。
 *
 * 把 adapter 已序列化好的 OpenAI 风格请求（`rawOpenaiBody`）转成官方客户端 agent 任务请求
 * （AES-256-GCM 加密体、官方 3.4.x 请求头、MCP 工具挂载与图片资源上传），并把上游返回的
 * agent 任务 SSE 实时翻译回 SOLO 事件（`output` / `token_usage` / `done` / `error`）字节流，
 * 包装成 HTTP 200 `Response` 交回 `TraeAdapter.consumeSse` —— 复用其全部思考抑制、DSML 归一化、
 * 死循环守卫、工具参数完整性检查、换号冷却与空响应策略。
 *
 * 协议参考：magpie-community/plugins（MIT）与 shuishuipingan/trae2api-hub（MIT，图片上传流程）。
 * 报文编解码见 `./trae-agent-task-wire.js`（含完整 MIT 许可声明）。
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { LlmError } from './llm-error-compat.js'
import { sanitizeToolSchema } from './buddy-adapter.js'
import { readWithIdleTimeout } from './sse.js'
import type { TraeCredential } from './trae.js'
import { resolveSoloDeviceId, traeSOLOHeaders } from './trae.js'
import type { TraeProduct } from './trae-product.js'
import {
  seal,
  toolNote,
  toolsOf,
  v3Body,
  v3Parts,
  V3_CLIENT,
  V3_PATH,
  type AgentTaskAccount,
  type AgentTaskPart,
  type ToolSpec,
} from './trae-agent-task-wire.js'

/** 官方 `llm_utils_chat` 端点路径（保留作 `DSH_TRAE_CHAT_TRANSPORT=legacy` 回退）。 */
export const LEGACY_CHAT_PATH = '/api/agent/v3/llm_utils_chat'

const MAX_IMAGE_BYTES = 8 * 1024 * 1024
const MAX_TOTAL_IMAGE_BYTES = 20 * 1024 * 1024
const DEFAULT_IDLE_TIMEOUT_MS = 120_000

/**
 * 历史含 `role: 'tool'` 结果时追加在 prompt **末尾**的续跑提示。
 * 实测（`flatten` 把工具结果放在文本中段时）模型会把刚完成的工具再调一遍；
 * 把「不要重复调同一个工具」放到最后一段后，模型既能直接作答，也能正确发起下一步不同工具。
 */
export const TOOL_RESULT_FOLLOWUP_NOTE =
  '[System] The tool result(s) above are the completed results of the tool calls made for this turn. '
  + 'Do NOT call the same tool with the same arguments again. '
  + 'If you now have enough information to answer the user, reply directly in plain text. '
  + 'Only call a tool if a DIFFERENT tool or new information is still required to complete the user\'s request.'

/**
 * 是否走 `create_agent_task` 主通道（默认开启）。
 * 设 `DSH_TRAE_CHAT_TRANSPORT=legacy`（兼容 `llm_utils_chat` / `off` / `0`）切回旧 `llm_utils_chat` 协议。
 */
export function isTraeAgentTaskChatEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const raw = String(env.DSH_TRAE_CHAT_TRANSPORT ?? '').trim().toLowerCase()
  return raw !== 'legacy' && raw !== 'llm_utils_chat' && raw !== 'off' && raw !== '0'
}

/** 稳定 UUID（由会话 id 派生）：同一会话多轮共享 `conversation_id`，跨会话不串。 */
export function deriveAgentTaskConversationId(sessionId: string | undefined): string {
  if (sessionId === undefined || sessionId.trim() === '') return randomUUID()
  const h = createHash('sha256').update('trae-agent-task-conv\u0000' + sessionId, 'utf8').digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`
}

/**
 * 构造 `create_agent_task` 请求头。
 *
 * 设备号与机器指纹直接沿用 `traeSOLOHeaders`（内部已用 `resolveSoloDeviceId` 产出 uid 派生的
 * 15 位纯数字设备号并带齐账号标识头），仅覆盖 3.4.x 桌面客户端版本、平台与加密请求头。
 * 这样既不重复维护设备号判据，也保证两套协议对同一账号的设备身份完全一致。
 */
export function buildAgentTaskHeaders(
  credential: TraeCredential,
  product: TraeProduct,
  sealed: { pin: string, at: string },
  machineIdGeneration = 0,
): Record<string, string> {
  const headers: Record<string, string> = { ...traeSOLOHeaders(credential, product, true, machineIdGeneration) }
  const trace = randomBytes(16).toString('hex')
  const span = randomBytes(8).toString('hex')
  return {
    ...headers,
    'Content-Type': 'application/json',
    'Accept': '*/*',
    'User-Agent': 'TraeClient/TTNet',
    'App-Version': V3_CLIENT.version,
    'X-App-Version': V3_CLIENT.version,
    'X-Ide-Version': V3_CLIENT.version,
    'X-Ide-Version-Code': V3_CLIENT.code,
    'X-App-Version-Code': V3_CLIENT.code,
    'X-Ide-Version-Type': 'stable',
    'X-Plugin-Channel': 'stable_cn',
    'Package-Type': 'stable_cn',
    'X-Device-Type': 'windows',
    'X-Device-Cpu': 'Intel',
    'X-OS-Version': 'Windows 11 Pro',
    'X-Device-Brand': 'All%20Series',
    'Request-Traffic-Type': 'prod',
    'X-User-Region': 'CN',
    'X-Harness': '1',
    'X-Bridge-Transport': 'aha',
    'X-Agent-Host-Type': '0',
    'X-Lgw-Req-Sdk-Type': '3',
    'X-Custom-Trace-Id': trace,
    'Traceparent': `00-${trace}-${span}-01`,
    'X-Flow-Traceparent': `04-${trace}-${span}-01`,
    'X-Request-Id': 'req_' + randomUUID(),
    'X-Trae-Request-Id': randomUUID(),
    'X-Request-Pin': sealed.pin,
    'X-Requested-At': sealed.at,
    'X-Requested-At-Ms': String(Date.now()),
  }
}

/** 图片上传 / 提交等非流式 JSON 接口的请求头（复用同一套身份头，去掉一次性加密字段）。 */
function plainApiHeaders(
  credential: TraeCredential,
  product: TraeProduct,
  machineIdGeneration: number,
): Record<string, string> {
  const h = buildAgentTaskHeaders(credential, product, { pin: '', at: '' }, machineIdGeneration)
  delete h['X-Request-Pin']
  delete h['X-Requested-At']
  delete h['X-Requested-At-Ms']
  h.Accept = 'application/json'
  h['Content-Type'] = 'application/json'
  return h
}

type Dict = Record<string, unknown>
const isRecord = (v: unknown): v is Dict => v !== null && typeof v === 'object'

function isImagePart(part: unknown): boolean {
  return isRecord(part) && (part.type === 'image_url' || part.type === 'image' || part.type === 'input_image' || part.image_url != null)
}

function imageUrlOf(part: unknown): string {
  if (!isRecord(part)) return ''
  const raw = part.image_url ?? part.url
  if (typeof raw === 'string') return raw
  if (isRecord(raw) && typeof raw.url === 'string') return raw.url
  if (typeof part.image === 'string') return part.image
  return ''
}

function partTextOf(part: unknown): string {
  if (typeof part === 'string') return part
  if (!isRecord(part)) return ''
  if (['text', 'input_text', 'output_text'].includes(String(part.type)) || (!part.type && 'text' in part)) {
    return String(part.text ?? part.content ?? '')
  }
  return ''
}

/** 支持图片占位的消息拍平（`[Image #N]` 编号与上传后 `image_id` 顺序严格一一对应）。 */
export function flattenMessagesWithImages(messages: unknown): { prompt: string, system: string, imageUrls: string[] } | null {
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
  const imageUrls: string[] = []
  const renderContent = (content: unknown): string => {
    const arr: unknown[] = content == null ? [] : typeof content === 'string' ? [content] : Array.isArray(content) ? content : [content]
    const pieces: string[] = []
    for (const p of arr) {
      if (isImagePart(p)) {
        const url = imageUrlOf(p)
        if (url) {
          imageUrls.push(url)
          pieces.push(`[Image #${imageUrls.length}]`)
        }
      } else {
        const t = partTextOf(p)
        if (t) pieces.push(t)
      }
    }
    return pieces.join('\n').trim()
  }
  for (const m of messages) {
    if (!isRecord(m)) continue
    const role = String(m.role ?? 'user').toLowerCase()
    if (role === 'system' || role === 'developer') {
      const t = renderContent(m.content)
      if (t) system.push(t)
      continue
    }
    if (role === 'user') {
      blocks.push('User: ' + renderContent(m.content))
    } else if (role === 'assistant') {
      const t = renderContent(m.content)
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
      blocks.push(`Tool result (call_id=${id}${name ? ', name=' + name : ''}):\n` + renderContent(m.content))
    } else {
      blocks.push(`${role}: ${renderContent(m.content)}`)
    }
  }
  if (!blocks.length) return null
  return { prompt: blocks.join('\n\n'), system: system.join('\n\n'), imageUrls }
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

/** 标准 CRC-32（IEEE 802.3），用于上游对象存储 `Content-CRC32` 校验头。 */
export function crc32Hex(buf: Uint8Array): string {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return ((c ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0')
}

const MIME_EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' }

function parseDataUrl(url: string): { buf: Buffer, mime: string, ext: string } | null {
  const m = /^data:([^;,]+);base64,([\s\S]*)$/i.exec(url)
  if (!m) return null
  const mime = m[1].trim().toLowerCase()
  const buf = Buffer.from(m[2], 'base64')
  if (!buf.length) throw new Error('图片数据为空')
  return { buf, mime, ext: MIME_EXT[mime] ?? 'png' }
}

async function loadImageData(fetchImpl: typeof fetch, url: string, maxSingle: number): Promise<{ buf: Buffer, mime: string, ext: string }> {
  const inline = parseDataUrl(url)
  if (inline) {
    if (inline.buf.length > maxSingle) throw new Error(`单张图片超过大小上限（${inline.buf.length} > ${maxSingle}）`)
    return inline
  }
  if (/^https?:\/\//i.test(url)) {
    const res = await fetchImpl(url, { method: 'GET' })
    if (!res.ok) throw new Error(`拉取图片失败 HTTP ${res.status}`)
    const mime = (res.headers.get('content-type') ?? 'image/png').split(';')[0].trim().toLowerCase()
    const buf = Buffer.from(await res.arrayBuffer())
    if (!buf.length || buf.length > maxSingle) throw new Error(`远程图片大小不合法（${buf.length}）`)
    return { buf, mime, ext: MIME_EXT[mime] ?? 'png' }
  }
  throw new Error('不支持的图片 URL 格式（需 data:image/... 或 http(s) URL）')
}

function unwrapEnvelope(obj: unknown): Dict {
  if (!isRecord(obj)) return {}
  for (const k of ['Result', 'result', 'data', 'Data']) {
    const inner = obj[k]
    if (isRecord(inner) && (inner.store_infos || inner.upload_hosts || inner.override_resource_id)) return inner
  }
  return obj
}

function findOverrideId(obj: unknown, depth = 0): string {
  if (!isRecord(obj) || depth > 6) return ''
  for (const k of ['override_resource_id', 'overrideResourceId']) {
    const v = obj[k]
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  for (const v of Object.values(obj)) {
    const found = findOverrideId(v, depth + 1)
    if (found) return found
  }
  return ''
}

function firstUploadHost(hosts: unknown): string {
  if (typeof hosts === 'string') return hosts.trim()
  if (Array.isArray(hosts)) {
    for (const h of hosts) {
      if (typeof h === 'string' && h.trim()) return h.trim()
      if (isRecord(h)) {
        const v = h.host ?? h.url ?? h.upload_host ?? h.domain
        if (typeof v === 'string' && v.trim()) return v.trim()
      }
    }
  }
  return ''
}

/** (uid, sha256(image bytes)) → image_id，进程内有界 LRU 缓存（image_id 与上传账号绑定）。 */
const imageIdCache = new Map<string, string>()

function cacheGetImage(key: string): string | undefined {
  const hit = imageIdCache.get(key)
  if (hit !== undefined) {
    imageIdCache.delete(key)
    imageIdCache.set(key, hit)
  }
  return hit
}

function cachePutImage(key: string, imageId: string): void {
  imageIdCache.set(key, imageId)
  while (imageIdCache.size > 2048) {
    const oldest = imageIdCache.keys().next().value
    if (oldest === undefined) break
    imageIdCache.delete(oldest)
  }
}

async function uploadImageBytes(
  fetchImpl: typeof fetch,
  agentHost: string,
  credential: TraeCredential,
  product: TraeProduct,
  machineIdGeneration: number,
  buf: Buffer,
  mime: string,
  ext: string,
  signal?: AbortSignal,
): Promise<string> {
  const cacheKey = `${credential.uid}:${createHash('sha256').update(buf).digest('hex')}`
  const cached = cacheGetImage(cacheKey)
  if (cached !== undefined) return cached
  const base = agentHost.replace(/\/+$/, '')
  const filename = `${randomUUID()}.${ext}`
  const r1 = await fetchImpl(`${base}/api/ide/v1/get_resource_upload_url`, {
    method: 'POST',
    headers: plainApiHeaders(credential, product, machineIdGeneration),
    signal,
    body: JSON.stringify({ targets: [filename], biz_type: 'image' }),
  })
  const t1 = await r1.text().catch(() => '')
  if (!r1.ok) throw new Error(`get_resource_upload_url HTTP ${r1.status}: ${t1.slice(0, 160)}`)
  const info = unwrapEnvelope(JSON.parse(t1))
  const store = Array.isArray(info.store_infos) && isRecord(info.store_infos[0]) ? info.store_infos[0] as Dict : {}
  const storeUri = String(store.store_uri ?? store.storeUri ?? '').trim()
  const auth = String(store.auth ?? '').trim()
  const sessionKey = String(info.session_key ?? info.sessionKey ?? '').trim()
  let override = String(store.override_resource_id ?? store.overrideResourceId ?? findOverrideId(info) ?? '').trim()
  let host = firstUploadHost(info.upload_hosts ?? info.uploadHosts)
  if (!storeUri) throw new Error('get_resource_upload_url 未返回 store_uri')
  let putUrl = storeUri
  if (!/^https?:\/\//i.test(putUrl)) {
    if (!host) throw new Error('get_resource_upload_url 未返回 upload_hosts')
    if (!host.includes('://')) host = 'https://' + host
    putUrl = host.replace(/\/+$/, '') + '/' + storeUri.replace(/^\/+/, '')
  }
  const putRes = await fetchImpl(putUrl, {
    method: 'PUT',
    headers: { Authorization: auth, 'Content-CRC32': crc32Hex(buf), 'Content-Type': mime },
    body: new Uint8Array(buf),
    signal,
  })
  if (!putRes.ok) {
    const pt = await putRes.text().catch(() => '')
    throw new Error(`图片上传失败 HTTP ${putRes.status}: ${pt.slice(0, 160)}`)
  }
  try {
    const r3 = await fetchImpl(`${base}/api/ide/v1/commit_resource_upload_result`, {
      method: 'POST',
      headers: plainApiHeaders(credential, product, machineIdGeneration),
      signal,
      body: JSON.stringify({ oids: [storeUri], success_oids: [storeUri], session_key: sessionKey, biz_type: 'image' }),
    })
    if (r3.ok) override = findOverrideId(JSON.parse(await r3.text())) || override
  } catch { /* commit 回执失败不影响已上传成功的对象 */ }
  const imageId = override || storeUri
  cachePutImage(cacheKey, imageId)
  return imageId
}

/** 把 prompt 尾注（或图片 `image_id` 列表）同步写回 `query` / `user_input` / `render_context.variables` 四处。 */
function writePromptAndImages(bodyObj: Dict, prompt: string, imageIds: readonly string[], extraNote: string): void {
  const fullPrompt = extraNote ? `${prompt}\n\n${extraNote}` : prompt
  const finalText = fullPrompt.length > 0 ? fullPrompt : '(image)'
  const queryItems: Dict[] = [{ type: 'text', data: { content: finalText } }]
  const msgItems: Dict[] = [{ type: 'text', text_content: finalText }]
  for (const id of imageIds) {
    queryItems.push({ type: 'image', data: { image_id: id } })
    msgItems.push({ type: 'image', image_id: id })
  }
  const query = JSON.stringify(queryItems)
  bodyObj.query = query
  const userInput = isRecord(bodyObj.user_input) ? bodyObj.user_input : {}
  bodyObj.user_input = userInput
  userInput.query = query
  userInput.messages = msgItems
  const rc = isRecord(bodyObj.render_context) ? bodyObj.render_context : undefined
  if (rc && typeof rc.variables === 'string') {
    try {
      const vars = JSON.parse(rc.variables) as Dict
      vars.input = finalText
      vars.raw_input = finalText
      rc.variables = JSON.stringify(vars)
    } catch { /* variables 非 JSON 时保持原样 */ }
  }
}

function promptFromBody(bodyObj: Dict): string {
  try {
    const q = JSON.parse(String(bodyObj.user_input && isRecord(bodyObj.user_input) ? bodyObj.user_input.query ?? '' : bodyObj.query))
    if (Array.isArray(q) && isRecord(q[0]) && isRecord(q[0].data)) return String(q[0].data.content ?? '')
  } catch { /* ignore */ }
  return String(bodyObj.query ?? '')
}

function normalizeAgentEffort(effort: string | undefined): string {
  if (typeof effort !== 'string') return ''
  const e = effort.trim()
  if (!e || e.toLowerCase() === 'off' || e.toLowerCase() === 'none') return ''
  return e
}

/** 把工具参数 schema 归一为 `type: object` 的 JSON Schema 对象（复用既有 `sanitizeToolSchema`，避免上游 4027）。 */
function normalizeAgentTools(tools: readonly ToolSpec[] | undefined): ToolSpec[] | undefined {
  if (!Array.isArray(tools) || tools.length === 0) return undefined
  const out: ToolSpec[] = []
  for (const raw of tools) {
    if (!raw || typeof raw !== 'object') continue
    const inner = raw.function && typeof raw.function === 'object' ? raw.function : raw
    const name = String(inner.name ?? '').trim()
    if (!name) continue
    const rp = inner.parameters
    const schemaInput: Record<string, unknown> = rp && typeof rp === 'object' && !Array.isArray(rp)
      ? rp as Record<string, unknown>
      : { type: 'object', properties: {} }
    const cleaned = sanitizeToolSchema(schemaInput) as Record<string, unknown>
    const parameters = cleaned.type === 'object'
      ? (cleaned.properties === undefined ? { ...cleaned, properties: {} } : cleaned)
      : (cleaned.properties !== undefined || cleaned.required !== undefined
          ? { ...cleaned, type: 'object', ...(cleaned.properties === undefined ? { properties: {} } : {}) }
          : { type: 'object', properties: {} })
    out.push({ name, description: String(inner.description ?? ''), parameters })
  }
  return out.length > 0 ? out : undefined
}

/** 把 OpenAI `tool_choice` 归一为 `offeredOf` 认识的字符串（`none` / `auto` / `required` / 函数名）。 */
function normalizeAgentToolChoice(toolChoice: unknown): string | undefined {
  if (typeof toolChoice === 'string') return toolChoice
  if (toolChoice && typeof toolChoice === 'object' && !Array.isArray(toolChoice)) {
    const tc = toolChoice as Record<string, unknown>
    const typ = typeof tc.type === 'string' ? tc.type.toLowerCase().trim() : ''
    if (typ === 'none') return 'none'
    if (typ === 'auto' || typ === 'required') return typ
    if (typ === 'function') {
      const fn = tc.function as Record<string, unknown> | undefined
      const n = typeof fn?.name === 'string' && fn.name.trim() ? fn.name.trim() : typeof tc.name === 'string' ? tc.name.trim() : ''
      return n || 'auto'
    }
  }
  return undefined
}

export interface BuildAgentTaskBodyOptions {
  fetchImpl?: typeof fetch
  model: string
  messages: unknown
  tools?: readonly ToolSpec[]
  toolChoice?: unknown
  reasoningEffort?: string
  maxMode?: boolean
  sessionId?: string
  machineIdGeneration?: number
  signal?: AbortSignal
  maxImageBytes?: number
  maxTotalImageBytes?: number
}

/**
 * 构造并加密 `create_agent_task` 请求（含图片上传、工具声明与工具结果续跑尾注）。
 * 请求体或图片不合法时抛 `LlmError(..., 'INVALID_REQUEST')`，网络错误原样上抛给 `send` 统一归类。
 */
export async function buildAgentTaskRequest(
  credential: TraeCredential,
  product: TraeProduct,
  opts: BuildAgentTaskBodyOptions,
): Promise<{ url: string, headers: Record<string, string>, body: string }> {
  const fetchImpl = opts.fetchImpl ?? fetch
  const machineGen = opts.machineIdGeneration ?? 0
  const account: AgentTaskAccount = {
    token: credential.access_token,
    uid: String(credential.uid ?? ''),
    deviceId: resolveSoloDeviceId(credential),
  }
  const rawModel = String(opts.model ?? '')
  const baseModel = rawModel.includes('__') ? rawModel.split('__')[0] : rawModel
  const conv = deriveAgentTaskConversationId(opts.sessionId)
  const messages = Array.isArray(opts.messages) ? opts.messages : []
  const hasImages = messages.some(m => isRecord(m) && Array.isArray(m.content) && m.content.some(isImagePart))
  const hasToolResults = messages.some(m => isRecord(m) && (m.role === 'tool' || m.role === 'function'))
  const followupNote = hasToolResults ? TOOL_RESULT_FOLLOWUP_NOTE : ''

  const normTools = normalizeAgentTools(opts.tools)
  const normChoice = normalizeAgentToolChoice(opts.toolChoice)
  const normEffort = normalizeAgentEffort(opts.reasoningEffort)
  let bodyObj: Dict | null = null
  try {
    if (hasImages) {
      const flat = flattenMessagesWithImages(messages)
      if (!flat) throw new Error('消息内容为空，无法构造 agent 任务')
      const maxSingle = opts.maxImageBytes ?? MAX_IMAGE_BYTES
      const maxTotal = opts.maxTotalImageBytes ?? MAX_TOTAL_IMAGE_BYTES
      const imageIds: string[] = []
      let totalBytes = 0
      for (const url of flat.imageUrls) {
        const { buf, mime, ext } = await loadImageData(fetchImpl, url, maxSingle)
        totalBytes += buf.length
        if (totalBytes > maxTotal) throw new Error(`图片总大小超过上限（${totalBytes} > ${maxTotal}）`)
        imageIds.push(await uploadImageBytes(fetchImpl, product.agentHost, credential, product, machineGen, buf, mime, ext, opts.signal))
      }
      const tSpec = toolsOf({ tools: normTools, tool_choice: normChoice })
      const prompt = [flat.prompt, toolNote(tSpec.names.client)].filter(Boolean).join('\n\n')
      const built = v3Body({ messages: [{ role: 'user', content: prompt }], tools: normTools, tool_choice: normChoice }, account, baseModel, {
        conv,
        effort: normEffort,
      })
      if (!built) throw new Error('带图消息构造 agent 任务请求体失败')
      bodyObj = built
      bodyObj.raw_rules = flat.system ? [{ file_path: 'SYSTEM_INSTRUCTIONS.md', content: flat.system, rule_type: 'always_apply' }] : []
      writePromptAndImages(bodyObj, prompt, imageIds, followupNote)
    } else {
      bodyObj = v3Body({ messages, tools: normTools, tool_choice: normChoice }, account, baseModel, {
        conv,
        effort: normEffort,
      })
      if (bodyObj && followupNote) {
        writePromptAndImages(bodyObj, promptFromBody(bodyObj), [], followupNote)
      }
    }
  } catch (error) {
    if (opts.signal?.aborted) throw error
    const msg = error instanceof Error ? error.message : String(error)
    throw new LlmError(`trae: agent task 请求准备失败：${msg}`, 'INVALID_REQUEST')
  }
  if (!bodyObj) throw new LlmError('trae: agent task 请求体构造失败（消息为空）', 'INVALID_REQUEST')

  if (opts.maxMode) {
    bodyObj.model_selection_strategy = 'max'
    bodyObj.mode_type = 1
    bodyObj.model_auto_selection = { strategy: 'max', fallback_to_advance_model: null, entitlement_id: null }
  }
  if (opts.sessionId && opts.sessionId.trim()) bodyObj.session_id = opts.sessionId

  const sealed = seal(JSON.stringify(bodyObj))
  const headers = buildAgentTaskHeaders(credential, product, sealed, machineGen)
  return {
    url: product.agentHost.replace(/\/+$/, '') + V3_PATH,
    headers,
    body: sealed.body,
  }
}

function encodeSoloEvent(event: string, data: Dict): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

/** 把上游 `token_usage` 事件转成 SOLO 同名字段（保留平铺 `reasoning_tokens` 供 `traeUsageFromTokenUsage` 读取）。 */
function toSoloUsage(raw: unknown): Dict | null {
  if (!isRecord(raw)) return null
  const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : 0)
  const prompt = n(raw.prompt_tokens)
  const completion = n(raw.completion_tokens)
  const cacheRead = n(raw.cache_read_input_tokens)
  const cacheWrite = n(raw.cache_creation_input_tokens)
  const details = isRecord(raw.completion_tokens_details) ? raw.completion_tokens_details : undefined
  const reasoning = n(raw.reasoning_tokens) || n(details?.reasoning_tokens)
  if (!prompt && !completion && !raw.total_tokens) return null
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheWrite,
    ...(reasoning > 0 ? { reasoning_tokens: reasoning } : {}),
  }
}

function parseSseFrameBlock(block: string): { event: string, data: unknown } | null {
  let event = ''
  let data = ''
  for (const line of block.split(/\r?\n/)) {
    const t = line.trim()
    if (!t || t.startsWith(':')) continue
    if (t.startsWith('event:')) event = t.slice(6).trim()
    else if (t.startsWith('data:')) data += t.slice(5)
  }
  if (!event && !data) return null
  let parsed: unknown
  try { parsed = JSON.parse(data) } catch { parsed = data }
  const finalEvent = event || (isRecord(parsed) && typeof parsed.event === 'string' ? parsed.event : '')
  return { event: finalEvent, data: parsed }
}

function hasVisiblePart(p: AgentTaskPart): boolean {
  return Boolean((p.text && p.text.length > 0) || (p.reasoning && p.reasoning.trim().length > 0) || p.call)
}

function isStructuredErrorCode(code: unknown): number | null {
  const n = typeof code === 'number' ? code : typeof code === 'string' && /^\d+$/.test(code.trim()) ? Number(code.trim()) : NaN
  return Number.isInteger(n) && n > 0 ? n : null
}

export interface OpenAgentTaskStreamOptions extends BuildAgentTaskBodyOptions {
  /** 单次读上游 SSE 空闲超时（毫秒），默认 120s，与 `consumeSse` 默认一致；测试可注入短超时。 */
  readTimeoutMs?: number
}

/**
 * 发起 `create_agent_task` 并把上游 SSE 转成 SOLO 事件流 `Response`。
 *
 * - 上游非 2xx：原样透传 status / body，交给 `TraeAdapter.stream` 既有 HTTP 状态码路径处理；
 * - 首个可见产出（正文 / 非空白思考 / 工具调用）之前遇到错误：
 *   · 上游给了结构化数字 code（4011 / 4008 / 1005 / 4006 等）→ 发 SOLO `event: error`，
 *     交 `consumeSse` 既有 `isRotatableTraeStreamCode` / `streamErrorCode` 分类（换号或精确报错）；
 *   · 无结构化 code（提前断流、空回答）→ 直接抛 `SERVER` 的 `LlmError`，**绝不伪造 4011 去写 60s 冷却**；
 * - 已有可见产出之后遇到错误：若带结构化 code 则发 `event: error`（`consumeSse` 在 `gotAnyContent` 后不重放），
 *   否则直接 `controller.error` 抛 `SERVER`（同样不重放）。
 */
export async function openAgentTaskStreamResponse(
  credential: TraeCredential,
  product: TraeProduct,
  options: OpenAgentTaskStreamOptions,
): Promise<Response> {
  const fetchImpl = options.fetchImpl ?? fetch
  const req = await buildAgentTaskRequest(credential, product, options)
  const upstream = await fetchImpl(req.url, {
    method: 'POST',
    headers: new Headers(req.headers),
    body: req.body,
    signal: options.signal,
  })

  if (!upstream.ok || !upstream.body) {
    const text = await upstream.text().catch(() => '')
    return new Response(text, {
      status: upstream.status || 502,
      headers: { 'Content-Type': upstream.headers.get('content-type') ?? 'application/json' },
    })
  }

  const timeoutMs = options.readTimeoutMs ?? (Number.parseInt(process.env.DSH_TRAE_SSE_CHUNK_TIMEOUT_MS ?? '', 10) || DEFAULT_IDLE_TIMEOUT_MS)
  const signal = options.signal
  const decoder = new TextDecoder()
  const reader = upstream.body.getReader()

  async function* rawEvents(): AsyncGenerator<{ event: string, data: unknown }> {
    let buffer = ''
    let pending = ''
    try {
      for (;;) {
        const res = await readWithIdleTimeout(reader, timeoutMs, 'trae agent task', signal)
        if (res.done) break
        buffer += decoder.decode(res.value, { stream: true })
        // 按空行切分 SSE 帧（兼容 CRLF）
        buffer = pending + buffer
        pending = ''
        const parts = buffer.split(/\r?\n\r?\n/)
        buffer = parts.pop() ?? ''
        for (const block of parts) {
          const frame = parseSseFrameBlock(block)
          if (frame) yield frame
        }
      }
      buffer += decoder.decode()
      if (buffer.trim()) {
        const frame = parseSseFrameBlock(buffer)
        if (frame) yield frame
      }
    } finally {
      try { reader.releaseLock() } catch { /* already released */ }
    }
  }

  const tools = normalizeAgentTools(options.tools) ?? []
  const parts = v3Parts(rawEvents(), tools, {
    tokensOf: toSoloUsage,
    callId: () => 'call_' + randomUUID().replace(/-/g, '').slice(0, 20),
  })

  const buffered: AgentTaskPart[] = []
  let iterDone = false
  let earlyError: AgentTaskPart | null = null

  try {
    while (buffered.length < 256) {
      const next = await parts.next()
      if (next.done) { iterDone = true; break }
      const p = next.value
      if (p.error !== undefined) { earlyError = p; iterDone = true; break }
      buffered.push(p)
      if (hasVisiblePart(p)) break
    }
  } catch (error) {
    await reader.cancel().catch(() => {})
    throw error
  }

  if (earlyError) {
    void reader.cancel().catch(() => {})
    const msg = String(earlyError.error || '上游 agent 任务失败')
    const code = isStructuredErrorCode(earlyError.code)
    if (code === null) {
      throw new LlmError(`trae: agent task 未完成：${msg}`, 'SERVER')
    }
    return new Response(encodeSoloEvent('error', { code, message: msg }), {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
    })
  }

  async function* emitSoloEvents(): AsyncGenerator<string> {
    let callIndex = 0
    const pushPart = (p: AgentTaskPart): string[] => {
      const out: string[] = []
      if (p.reasoning) out.push(encodeSoloEvent('output', { reasoning_content: p.reasoning, response: '' }))
      if (p.text) out.push(encodeSoloEvent('output', { response: p.text }))
      if (p.call) {
        const idx = callIndex++
        out.push(encodeSoloEvent('output', {
          response: '',
          tool_calls: [{
            index: idx,
            id: p.call.id || `call_${idx}`,
            type: 'function',
            function: { name: p.call.name, arguments: p.call.arguments || '{}' },
          }],
        }))
      }
      if (p.usage) out.push(encodeSoloEvent('token_usage', p.usage))
      if (p.finish) out.push(encodeSoloEvent('done', { finish_reason: p.finish }))
      return out
    }

    try {
      for (const p of buffered) for (const s of pushPart(p)) yield s
      buffered.length = 0
      while (!iterDone) {
        const next = await parts.next()
        if (next.done) { iterDone = true; break }
        const p = next.value
        if (p.error !== undefined) {
          const msg = String(p.error || '上游 agent 任务错误')
          const code = isStructuredErrorCode(p.code)
          if (code !== null) {
            yield encodeSoloEvent('error', { code, message: msg })
            return
          }
          throw new LlmError(`trae: agent task 输出中断：${msg}`, 'SERVER')
        }
        for (const s of pushPart(p)) yield s
      }
    } finally {
      try { await parts.return(undefined) } catch { /* ignore */ }
    }
  }

  const encoder = new TextEncoder()
  const iter = emitSoloEvents()[Symbol.asyncIterator]()
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done } = await iter.next()
        if (done) controller.close()
        else controller.enqueue(encoder.encode(value))
      } catch (e) {
        controller.error(e)
      }
    },
    async cancel() {
      try { await iter.return(undefined) } catch { /* ignore */ }
      await upstream.body?.cancel().catch(() => {})
    },
  })

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
    },
  })
}
