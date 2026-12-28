/**
 * TRAE 官方客户端对话主通道：`POST /api/agent/v3/create_agent_task` 桥接。
 *
 * 把 adapter 已序列化好的 OpenAI 风格请求转成官方客户端 agent 任务请求
 * （AES-256-GCM 加密体、官方 3.4.x 请求头、MCP 工具挂载与图片资源上传），并把上游返回的
 * agent 任务 SSE 实时翻译回 SOLO 事件（output / token_usage / done / error）字节流，
 * 包装成 HTTP 200 Response 交回 TraeAdapter.consumeSse —— 复用其全部思考抑制、DSML 归一化、
 * 死循环守卫、工具参数完整性检查、换号冷却与空响应策略。
 *
 * 协议参考：magpie-community/plugins（MIT，见 ./trae-agent-task-wire.js 头部许可声明）与
 * shuishuipingan/trae2api-hub（MIT，图片上传与当前轮图片选择流程，许可声明如下）：
 *
 * MIT License
 * 
 * Copyright (c) 2026 Trae2API-Hub contributors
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
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { LlmError } from './llm-error-compat.js'
import { sanitizeToolSchema } from './buddy-adapter.js'
import { readWithIdleTimeout } from './sse.js'
import type { TraeCredential } from './trae.js'
import { resolveSoloDeviceId, traeMaxModeFields, traeSOLOHeaders, TRAE_MAX_CONTEXT_TOKENS } from './trae.js'
import type { TraeProduct } from './trae-product.js'
import {
  offeredOf,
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

/**
 * 非 2xx 时需要透传给适配器的**对账头**（GitHub #329）。
 *
 * ⚠️ 火山链路（`x-dsa-*`）与阿里链路（`x-alicdn-*` / `Tengine`）给的集合不同，
 * 所以这里**两种都收**；缺失是正常情况，只拼存在的那些。
 */
const TRACE_HEADER_KEYS = [
  'x-tt-logid',
  'x-tt-trace-id',
  'x-dsa-trace-id',
  'x-dsa-origin-status',
  'x-alicdn-da-ups-status',
  'server-timing',
  'server',
] as const

const MAX_IMAGE_BYTES = 8 * 1024 * 1024
const MAX_TOTAL_IMAGE_BYTES = 20 * 1024 * 1024
const DEFAULT_IDLE_TIMEOUT_MS = 120_000
const IMAGE_UPLOAD_TIMEOUT_MS = 60_000
export const HISTORICAL_IMAGE_PLACEHOLDER = '[历史图片（早前轮次已发过，本轮未重新附上）]'
const TOOL_RESULT_IMAGE_TEXT = 'Attached image(s) from tool result:'

/** 图片参数/格式校验失败（属客户端输入问题，映射为 INVALID_REQUEST，不触发换号或冷却）。 */
class ImageValidationError extends Error {}

/** 图片上传链路的上游 HTTP/协议故障（保持原始状态码语义，交给外层 HTTP 分类与换号策略）。 */
export class ImageUploadHttpError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message)
    this.name = 'ImageUploadHttpError'
  }
}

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
 * 为 `create_agent_task` 生成一个新的 `session_id`（GitHub issue #298）。
 *
 * ## 为什么必须换（真机实测，2026-12-24）
 *
 * TRAE CN 把 `create_agent_task` 的调用按 `session_id` 归到一个 `[+] project` 行下，
 * 同一个 `session_id` **只接受 3 次无状态轮次**；第 4 次起上游返回流内
 * `event:error {code:4000105,message:"missing history count exceeded for session <id>"}`。
 * 请求体是自包含的（`history_id_list: []`，每轮历史全拍平进 `query` / `render_context`），
 * 不依赖服务端历史 ⇒ 换一个新 `session_id` 就能继续。
 *
 * 实测对照（本机 4 个 TRAE 账号，`kimi-k3.2-flash`，2026-12-24）：
 * - 同一 `session_id` 连续 4 轮：1-3 轮 200 出字，第 4 轮 `4000105`；
 * - 第 5 轮换新 `session_id`（`conversation_id` 保持不变）⇒ 立刻恢复 200；
 * - 只换 `conversation_id`、不换 `session_id` ⇒ 仍然 `4000105`。
 * ⇒ 上游的计数器只认 `session_id`。
 *
 * ## 为什么是随机而不是「会话 id + 代次」的哈希
 *
 * 进程内的轮换计数（{@link TraeAdapter} 里）会随重启清零。若新 id 由
 * `hash(dshSessionId, generation)` 确定性派生，重启后第一发会用回**旧的**第 0 代
 * （= DSH 会话 id 原值）—— 若该会话重启前已用过 ≥3 轮，它就又撞 `4000105`，
 * 而被重发的新 id 也可能早已用过 ⇒ 自愈失败。**随机一个新 id 一定没用过**，
 * 重启后照样一次恢复。（同 v3 请求体默认的 `randomBytes(12).toString('hex')` 同形。）
 */
export function newAgentTaskSessionId(): string {
  return randomBytes(12).toString('hex')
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
    /**
     * 2026-12-26 起上游网关新增的**SDK 请求头校验**（GitHub #301）。
     *
     * 缺任一个 → `HTTP 403 {"code":4011,"message":"access_rejected [U002]"}`，
     * 在进入模型之前就被拒（不是凭证失效、刷新/重登都无效）。本机 4 个 CN 账号 A/B 实测：
     * 都不带 ⇒ 403；只带 `X-Helios` 或只带 `X-Medusa` ⇒ 403；**两个都带（非空）⇒ 200 SSE**。
     * 值为空串等同缺失（实测 `''` 仍 403），故这里必须给非空值。
     *
     * 取值：上游**只校验「存在且非空」**（本机实测任意值均可：`1:abc:def` / `mabc` / `12345` /
     * 随机 hex 都过；空串等同缺失）。形状 `1:<x>:<y>` / `m<x>` 来自
     * [magpie-community/plugins#2998](https://github.com/magpie-community/plugins/issues/2998) 的实测值，
     * **官方客户端真实取值未取到**（桌面端没有可搜索的字面量，可能由原生层注入）⇒ 这里按 trace 语义
     * 与 `X-Custom-Trace-Id` **同源**生成：`X-Helios` 复用同一 `trace`/`span`，`X-Medusa` 取 trace 前缀。
     * 这样若上游将来把 `X-Helios` 与 `Traceparent` 关联校验，天然对得上；若改成校验别的格式，只改这两行。
     */
    'X-Helios': `1:${trace}:${span}`,
    'X-Medusa': 'm' + trace.slice(0, 16),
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

function hasOnlyToolResultCarrierText(content: unknown): boolean {
  if (typeof content === 'string') return content.trim() === '' || content.trim() === TOOL_RESULT_IMAGE_TEXT
  if (!Array.isArray(content)) return content == null
  for (const p of content) {
    if (isImagePart(p)) continue
    const t = partTextOf(p).trim()
    if (t && t !== TOOL_RESULT_IMAGE_TEXT) return false
  }
  return true
}

/**
 * 当前是否处于「刚收到工具结果、等待模型继续作答」的轮次。
 * 只看末尾连续的工具结果段（含 serializeTraeMessages 为工具结果内嵌图追加的载体 user 消息），
 * 不会因为历史更早轮次曾调用过工具而在后续每个新用户提问里都追加续跑提示。
 */
export function hasCurrentToolResults(messages: unknown): boolean {
  if (!Array.isArray(messages) || !messages.length) return false
  let i = messages.length - 1
  if (i >= 1 && isRecord(messages[i]) && String(messages[i].role ?? '').toLowerCase() === 'user'
    && hasOnlyToolResultCarrierText(messages[i].content)
    && isRecord(messages[i - 1]) && ['tool', 'function'].includes(String(messages[i - 1].role ?? '').toLowerCase())) {
    i--
  }
  if (i < 0 || !isRecord(messages[i])) return false
  return ['tool', 'function'].includes(String(messages[i].role ?? '').toLowerCase())
}

/**
 * 支持图片占位的消息拍平。
 * 只收集并编号**当前活动轮**的图片为 [Image #N]：
 * - 普通用户轮：末尾连续 `role=user` 段；
 * - 同轮工具回灌：从末尾的 `role=tool`/`function`（含工具结果内嵌图载体 user 消息）向上回溯，
 *   穿过当前轮内带 `tool_calls` 的 `assistant` 与更早的工具结果，一直包含触发本轮的 `user` 消息；
 *   遇到无 `tool_calls` 的已完结 `assistant` 回复即止（确保上一轮已结束的历史图片不重附）。
 * 历史轮次与 assistant 消息里的图片一律替换为文字占位、不上传；
 * [Image #N] 编号与上传后写入 user_input.messages 的 image_id 顺序严格一一对应。
 */
export function flattenMessagesWithImages(messages: unknown): { prompt: string, system: string, imageUrls: string[] } | null {
  if (!Array.isArray(messages)) return null
  let turnStart = messages.length
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!isRecord(m)) break
    const role = String(m.role ?? 'user').toLowerCase()
    if (role === 'system' || role === 'developer') continue
    if (role === 'user' || role === 'tool' || role === 'function') {
      turnStart = i
      /**
       * ⚠️⚠️ **连续两条 user ⇒ 前一条属于已结束的上一轮**（GitHub #335 连带修正）。
       *
       * 序列化层现在会把「只有 reasoning 的半截 assistant」整条丢掉（上游对空
       * `content` 回 400），于是「上一轮只有 reasoning 被停止 → 用户再发一句纯文本」
       * 在 wire 上变成**两条相邻 user**。原来只按 `assistant` 找轮次边界，这里会
       * 一路回溯穿过两条 user，把**上一轮的历史图片**误判成当前轮：
       * 实测 `uploadUrlCalls` 从 0 变 1、prompt 里历史图从 `[历史图片]` 变成
       * `[Image #1]`（重复上传 + 把旧图当新图）。对抗审计抓到的最小复现即此。
       *
       * 判据只认「相邻 user 且**前一条不是工具结果载体**」：工具回灌场景下
       * `user` 后面常紧跟承载 tool-result 的 user，那不是新轮边界。
       */
      const next = isRecord(messages[i + 1]) ? String(messages[i + 1].role ?? '').toLowerCase() : ''
      const prev = i >= 1 && isRecord(messages[i - 1]) ? String(messages[i - 1].role ?? '').toLowerCase() : ''
      if (role === 'user' && (next === 'user' || next === '') && prev === 'user'
        && !hasOnlyToolResultCarrierText(messages[i - 1]?.content)) {
        break
      }
      continue
    }
    if (role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0 && turnStart < messages.length) {
      turnStart = i
      continue
    }
    break
  }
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
  const renderContent = (content: unknown, isCurrentTurn: boolean): string => {
    const arr: unknown[] = content == null ? [] : typeof content === 'string' ? [content] : Array.isArray(content) ? content : [content]
    const pieces: string[] = []
    for (const p of arr) {
      if (isImagePart(p)) {
        const url = imageUrlOf(p)
        if (!url) continue
        if (isCurrentTurn) {
          imageUrls.push(url)
          pieces.push('[Image #' + imageUrls.length + ']')
        } else {
          pieces.push(HISTORICAL_IMAGE_PLACEHOLDER)
        }
      } else {
        const t = partTextOf(p)
        if (t) pieces.push(t)
      }
    }
    return pieces.join('\n').trim()
  }
  for (let idx = 0; idx < messages.length; idx++) {
    const m = messages[idx]
    if (!isRecord(m)) continue
    const role = String(m.role ?? 'user').toLowerCase()
    if (role === 'system' || role === 'developer') {
      const t = renderContent(m.content, false)
      if (t) system.push(t)
      continue
    }
    if (role === 'user') {
      blocks.push('User: ' + renderContent(m.content, idx >= turnStart))
    } else if (role === 'assistant') {
      const t = renderContent(m.content, false)
      let out = t ? 'Assistant: ' + t : 'Assistant:'
      const calls = Array.isArray(m.tool_calls) ? m.tool_calls : []
      for (const c of calls) {
        if (!isRecord(c)) continue
        const fn = isRecord(c.function) ? c.function : {}
        const name = String(fn.name ?? c.name ?? '').trim()
        let args: unknown = fn.arguments
        if (args && typeof args === 'object') args = JSON.stringify(args)
        out += '\n[Assistant called tool ' + name + ' (call_id=' + String(c.id ?? '') + ') with arguments: ' + (args === undefined ? '' : String(args)) + ']'
      }
      blocks.push(out)
    } else if (role === 'tool' || role === 'function') {
      const id = String(m.tool_call_id ?? '')
      const name = String(m.name ?? names.get(id) ?? '').trim()
      blocks.push('Tool result (call_id=' + id + (name ? ', name=' + name : '') + '):\n' + renderContent(m.content, idx >= turnStart))
    } else {
      blocks.push(role + ': ' + renderContent(m.content, false))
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

function loadImageData(url: string, maxSingle: number): { buf: Buffer, mime: string, ext: string } {
  const m = /^data:([^;,]+);base64,([\s\S]*)$/i.exec(url)
  if (!m) {
    throw new ImageValidationError('仅支持内联 data:image/(png|jpeg|webp|gif);base64 图片（不接受远程 URL 拉取）')
  }
  const mime = m[1].trim().toLowerCase()
  const ext = MIME_EXT[mime]
  if (!ext) throw new ImageValidationError('不支持的图片格式：' + mime)
  const buf = Buffer.from(m[2], 'base64')
  if (!buf.length) throw new ImageValidationError('图片数据为空')
  if (buf.length > maxSingle) throw new ImageValidationError('单张图片超过大小上限（' + buf.length + ' > ' + maxSingle + '）')
  return { buf, mime, ext }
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

function imageCacheKey(uid: unknown, buf: Buffer): string {
  return String(uid) + ':' + createHash('sha256').update(buf).digest('hex')
}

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

function imageUploadTimeoutMs(): number {
  const raw = Number.parseInt(process.env.DSH_TRAE_IMAGE_UPLOAD_TIMEOUT_MS ?? '', 10)
  return Number.isFinite(raw) && raw > 0 ? raw : IMAGE_UPLOAD_TIMEOUT_MS
}

function withUploadTimeout(signal: AbortSignal | undefined): AbortSignal {
  const timeout = AbortSignal.timeout(imageUploadTimeoutMs())
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

function normalizeUploadError(error: unknown, signal: AbortSignal | undefined): unknown {
  if (signal?.aborted) return error
  if (error instanceof ImageUploadHttpError) return error
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
    return new ImageUploadHttpError(504, '图片上传请求超时：' + error.message)
  }
  if (error instanceof TypeError) {
    return new ImageUploadHttpError(502, '图片上传网络错误：' + error.message)
  }
  return new ImageUploadHttpError(502, '图片上传响应解析失败：' + (error instanceof Error ? error.message : String(error)))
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
  precomputedCacheKey?: string,
): Promise<{ imageId: string, fromCache: boolean }> {
  const cacheKey = precomputedCacheKey ?? imageCacheKey(credential.uid, buf)
  const cached = cacheGetImage(cacheKey)
  if (cached !== undefined) return { imageId: cached, fromCache: true }
  const uploadSignal = withUploadTimeout(signal)
  const base = agentHost.replace(/\/+$/, '')
  const filename = randomUUID() + '.' + ext
  try {
    const r1 = await fetchImpl(base + '/api/ide/v1/get_resource_upload_url', {
      method: 'POST',
      headers: plainApiHeaders(credential, product, machineIdGeneration),
      signal: uploadSignal,
      body: JSON.stringify({ targets: [filename], biz_type: 'image' }),
    })
    const t1 = await r1.text().catch(() => '')
    if (!r1.ok) throw new ImageUploadHttpError(r1.status, 'get_resource_upload_url HTTP ' + r1.status)
    let parsed1: unknown
    try { parsed1 = JSON.parse(t1) } catch { throw new ImageUploadHttpError(502, 'get_resource_upload_url 返回非 JSON') }
    const info = unwrapEnvelope(parsed1)
    const store = Array.isArray(info.store_infos) && isRecord(info.store_infos[0]) ? info.store_infos[0] as Dict : {}
    const storeUri = String(store.store_uri ?? store.storeUri ?? '').trim()
    const auth = String(store.auth ?? '').trim()
    const sessionKey = String(info.session_key ?? info.sessionKey ?? '').trim()
    let override = String(store.override_resource_id ?? store.overrideResourceId ?? findOverrideId(info) ?? '').trim()
    let host = firstUploadHost(info.upload_hosts ?? info.uploadHosts)
    if (!storeUri) throw new ImageUploadHttpError(502, 'get_resource_upload_url 未返回 store_uri')
    let putUrl = storeUri
    if (!/^https?:\/\//i.test(putUrl)) {
      if (!host) throw new ImageUploadHttpError(502, 'get_resource_upload_url 未返回 upload_hosts')
      if (!host.includes('://')) host = 'https://' + host
      putUrl = host.replace(/\/+$/, '') + '/' + storeUri.replace(/^\/+/, '')
    }
    const putRes = await fetchImpl(putUrl, {
      method: 'PUT',
      headers: { Authorization: auth, 'Content-CRC32': crc32Hex(buf), 'Content-Type': mime },
      body: new Uint8Array(buf),
      signal: uploadSignal,
    })
    if (!putRes.ok) throw new ImageUploadHttpError(putRes.status, '图片对象存储上传失败 HTTP ' + putRes.status)
    try {
      const r3 = await fetchImpl(base + '/api/ide/v1/commit_resource_upload_result', {
        method: 'POST',
        headers: plainApiHeaders(credential, product, machineIdGeneration),
        signal: uploadSignal,
        body: JSON.stringify({ oids: [storeUri], success_oids: [storeUri], session_key: sessionKey, biz_type: 'image' }),
      })
      if (r3.ok) override = findOverrideId(JSON.parse(await r3.text())) || override
    } catch (commitErr) {
      if (signal?.aborted) throw commitErr
      /* commit 回执失败不影响已上传成功的对象 */
    }
    const imageId = override || storeUri
    cachePutImage(cacheKey, imageId)
    return { imageId, fromCache: false }
  } catch (error) {
    throw normalizeUploadError(error, signal)
  }
}
/** 把 prompt 尾注（或图片 `image_id` 列表）同步写回 `query` / `user_input` / `render_context.variables` 四处。 */
function systemRuleContent(bodyObj: Dict): string | null {
  const rules = Array.isArray(bodyObj.raw_rules) ? bodyObj.raw_rules : []
  const texts = rules.map(r => (isRecord(r) && typeof r.content === 'string' ? r.content : '')).filter(t => t.length > 0)
  return texts.length ? texts.join('\n\n') : null
}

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
      vars.custom_agent_prompt = systemRuleContent(bodyObj)
      vars.agent_type = String(bodyObj.agent_type ?? 'solo_agent')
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
  channel?: string
  maxTokens?: number
  maxContextWindow?: number
  maxModeOutputTokens?: number
  temperature?: number
  stop?: readonly string[]
  sessionId?: string
  /**
   * 本次线上真正下发的 `session_id`（GitHub #298 的轮换值）。
   * 缺省 = `sessionId`；轮换后传新 id 时，`conversation_id` 仍从原 DSH `sessionId` 派生
   * （实测：只换 `session_id`、保持 `conversation_id` 不变即可恢复 200）。
   */
  taskSessionId?: string
  machineIdGeneration?: number
  signal?: AbortSignal
  maxImageBytes?: number
  maxTotalImageBytes?: number
}

/** 由目录通道映射 agent_type：目前仅 code_reviewer 支持同名 agent 类型，其余统一走 solo_agent（function 仍保留目录原值）。 */
function agentTypeForChannel(channel: string): string {
  return channel === 'code_reviewer' ? 'code_reviewer' : 'solo_agent'
}

function maxTokensBudgetNote(maxTokens: number | undefined): string {
  if (typeof maxTokens !== 'number' || !Number.isFinite(maxTokens) || maxTokens <= 0) return ''
  const budget = Math.max(1, Math.floor(maxTokens))
  return '[System] Keep your final answer concise (target output budget: ~' + budget + ' tokens) unless the user explicitly asks for more detail.'
}

/**
 * 构造并加密 create_agent_task 请求（含当前轮图片上传、工具声明、预算提示与工具结果续跑尾注）。
 * - 参数/图片格式不合法：抛 LlmError(..., 'INVALID_REQUEST', { status: 422 })（不换号、不写限流冷却）；
 * - 图片上传上游 HTTP/网络/超时故障：抛 ImageUploadHttpError（由 openAgentTaskStreamResponse 转成对应状态码响应交外层分类换号）；
 * - 其它未预期错误原样上抛。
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
  const followupNote = hasCurrentToolResults(messages) ? TOOL_RESULT_FOLLOWUP_NOTE : ''
  const budgetNote = maxTokensBudgetNote(opts.maxTokens)
  const tailNotes = [followupNote, budgetNote].filter(Boolean).join('\n\n')

  const normTools = normalizeAgentTools(opts.tools)
  const normChoice = normalizeAgentToolChoice(opts.toolChoice)
  const normEffort = normalizeAgentEffort(opts.reasoningEffort)
  const fnChannel = (typeof opts.channel === 'string' && opts.channel.trim()) ? opts.channel.trim() : 'solo_agent'
  if (fnChannel === 'git_ai' || fnChannel === 'multimodal') {
    throw new LlmError('trae: 模型 ' + baseModel + ' 属于专用通道 ' + fnChannel + '，官方 agent 协议不支持该通道对话（旧 llm_utils_chat 亦被上游端点拒绝），请改用其它对话模型', 'INVALID_REQUEST', { status: 422 })
  }
  const agentType = agentTypeForChannel(fnChannel)
  let bodyObj: Dict | null = null
  try {
    if (hasImages) {
      const flat = flattenMessagesWithImages(messages)
      if (!flat) throw new ImageValidationError('消息内容为空，无法构造 agent 任务')
      const maxSingle = opts.maxImageBytes ?? MAX_IMAGE_BYTES
      const maxTotal = opts.maxTotalImageBytes ?? MAX_TOTAL_IMAGE_BYTES
      // 两阶段原子校验与上传：先对本轮全部图片完成格式/单图上限与「未缓存唯一新上传字节」总上限预检，
      // 超限立刻拒绝且零网络请求、零缓存写入（防超限抛错后前几张已入缓存导致重发绕过总上限）。
      const prepared: Array<{ buf: Buffer, mime: string, ext: string, cacheKey: string, cachedId: string | undefined }> = []
      const plannedUploadKeys = new Set<string>()
      let plannedUploadBytes = 0
      for (const url of flat.imageUrls) {
        const { buf, mime, ext } = loadImageData(url, maxSingle)
        const cacheKey = imageCacheKey(credential.uid, buf)
        const cachedId = cacheGetImage(cacheKey)
        if (cachedId === undefined && !plannedUploadKeys.has(cacheKey)) {
          plannedUploadBytes += buf.length
          if (plannedUploadBytes > maxTotal) {
            throw new ImageValidationError('当前轮新上传图片总大小超过上限（' + plannedUploadBytes + ' > ' + maxTotal + '）')
          }
          plannedUploadKeys.add(cacheKey)
        }
        prepared.push({ buf, mime, ext, cacheKey, cachedId })
      }
      const imageIds: string[] = []
      for (const item of prepared) {
        if (item.cachedId !== undefined) {
          imageIds.push(item.cachedId)
          continue
        }
        const uploaded = await uploadImageBytes(
          fetchImpl, product.agentHost, credential, product, machineGen,
          item.buf, item.mime, item.ext, opts.signal, item.cacheKey,
        )
        imageIds.push(uploaded.imageId)
      }
      const tSpec = toolsOf({ tools: normTools, tool_choice: normChoice })
      const prompt = [flat.prompt, toolNote(tSpec.names.client)].filter(Boolean).join('\n\n')
      const built = v3Body({ messages: [{ role: 'user', content: prompt }], tools: normTools, tool_choice: normChoice }, account, baseModel, {
        conv,
        effort: normEffort,
      })
      if (!built) throw new ImageValidationError('带图消息构造 agent 任务请求体失败')
      bodyObj = built as Dict
      bodyObj.raw_rules = flat.system ? [{ file_path: 'SYSTEM_INSTRUCTIONS.md', content: flat.system, rule_type: 'always_apply' }] : []
      writePromptAndImages(bodyObj, prompt, imageIds, tailNotes)
    } else {
      bodyObj = v3Body({ messages, tools: normTools, tool_choice: normChoice }, account, baseModel, {
        conv,
        effort: normEffort,
      }) as Dict | null
      if (bodyObj && tailNotes) {
        writePromptAndImages(bodyObj, promptFromBody(bodyObj), [], tailNotes)
      }
    }
  } catch (error) {
    if (opts.signal?.aborted) throw error
    if (error instanceof ImageUploadHttpError) throw error
    if (error instanceof LlmError) throw error
    if (error instanceof ImageValidationError) {
      const msg = error instanceof Error ? error.message : String(error)
      throw new LlmError('trae: 图片或请求参数不合法：' + msg, 'INVALID_REQUEST', { status: 422 })
    }
    throw error
  }
  if (!bodyObj) throw new LlmError('trae: agent task 请求体构造失败（消息为空）', 'INVALID_REQUEST', { status: 422 })

  bodyObj.function = fnChannel
  bodyObj.agent_type = agentType
  // 采样参数边界（真机探针证实）：create_agent_task 服务端忽略顶层 temperature / stop / max_tokens 硬截断。
  // temperature 由上游 agent 配置决定，不写入伪造的 wire 字段；stop 在本地桥按已产出正文截断（见 pushWithStop）。
  if (opts.maxMode) {
    const maxFields = traeMaxModeFields(opts.maxContextWindow ?? TRAE_MAX_CONTEXT_TOKENS, opts.maxModeOutputTokens)
    if (typeof opts.maxTokens === 'number' && opts.maxTokens > Number(maxFields.max_tokens ?? 0)) {
      maxFields.max_tokens = Math.floor(opts.maxTokens)
    }
    Object.assign(bodyObj, maxFields)
  } else {
    // 非 Max 模式显式 mode_type=0，避免服务端按 __max 变体策略选模型而报 4001。
    bodyObj.mode_type = 0
    delete bodyObj.model_auto_selection
    delete bodyObj.model_selection_strategy
    if (typeof opts.maxTokens === 'number' && opts.maxTokens > 0) bodyObj.max_tokens = Math.floor(opts.maxTokens)
  }
  const rcFinal = isRecord(bodyObj.render_context) ? bodyObj.render_context : undefined
  if (rcFinal && typeof rcFinal.variables === 'string') {
    try {
      const vars = JSON.parse(rcFinal.variables) as Dict
      vars.agent_type = agentType
      vars.custom_agent_prompt = systemRuleContent(bodyObj)
      rcFinal.variables = JSON.stringify(vars)
    } catch { /* ignore */ }
  }
  const wireSessionId = opts.taskSessionId && opts.taskSessionId.trim() ? opts.taskSessionId : opts.sessionId
  if (wireSessionId && wireSessionId.trim()) bodyObj.session_id = wireSessionId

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

function firstNonNeg(...vals: unknown[]): number {
  for (const v of vals) {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return Math.trunc(v)
  }
  return 0
}

/**
 * 归一化上游 token_usage（兼容别名 input_tokens/output_tokens/cached_tokens/prompt_cache_hit_tokens），
 * 保留 completion_tokens_details.reasoning_tokens 供 turnUsage 在多次模型调用间正确累加 reasoning。
 */
function normalizeTaskUsage(raw: unknown): Dict | null {
  if (!isRecord(raw)) return null
  const prompt = firstNonNeg(raw.prompt_tokens, raw.input_tokens)
  const completion = firstNonNeg(raw.completion_tokens, raw.output_tokens)
  const cacheRead = firstNonNeg(
    raw.cache_read_input_tokens,
    raw.cached_tokens,
    raw.prompt_cache_hit_tokens,
    isRecord(raw.prompt_tokens_details) ? raw.prompt_tokens_details.cached_tokens : undefined,
  )
  const cacheWrite = firstNonNeg(raw.cache_creation_input_tokens, raw.cache_write_input_tokens)
  const details = isRecord(raw.completion_tokens_details) ? raw.completion_tokens_details : {}
  const reasoning = firstNonNeg(details.reasoning_tokens, raw.reasoning_tokens)
  if (!prompt && !completion && !cacheRead && !cacheWrite && !raw.total_tokens) return null
  const { reasoning_tokens: _flatReasoning, ...rest } = raw
  void _flatReasoning
  return {
    ...rest,
    prompt_tokens: prompt,
    completion_tokens: completion,
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheWrite,
    completion_tokens_details: { ...details, reasoning_tokens: reasoning },
  }
}

/** 把合并后的 usage 转成 SOLO 平铺字段（traeUsageFromTokenUsage 读平铺 reasoning_tokens）。 */
function toSoloUsage(raw: unknown): Dict | null {
  const norm = normalizeTaskUsage(raw)
  if (!norm) return null
  const details = isRecord(norm.completion_tokens_details) ? norm.completion_tokens_details : undefined
  const reasoning = firstNonNeg(details?.reasoning_tokens, norm.reasoning_tokens)
  return {
    prompt_tokens: firstNonNeg(norm.prompt_tokens),
    completion_tokens: firstNonNeg(norm.completion_tokens),
    cache_read_input_tokens: firstNonNeg(norm.cache_read_input_tokens),
    cache_creation_input_tokens: firstNonNeg(norm.cache_creation_input_tokens),
    ...(reasoning > 0 ? { reasoning_tokens: reasoning } : {}),
  }
}
function parseSseFrameBlock(block: string): { event: string, data: unknown } | null {
  let event = ''
  const dataLines: string[] = []
  for (const line of block.split(/\r?\n/)) {
    const t = line.trim()
    if (!t || t.startsWith(':')) continue
    if (t.startsWith('event:')) event = t.slice(6).trim()
    else if (t.startsWith('data:')) {
      const rest = t.slice(5)
      dataLines.push(rest.startsWith(' ') ? rest.slice(1) : rest)
    }
  }
  const data = dataLines.join('\n')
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
 *   · 无结构化 code 且属于空回答 / 未收到 turn_completion 提前断流 → 返回空 SSE 流，交 consumeSse 触发同账号一次空响应重试；
 *   · 无结构化 code 的其它错误（如上游显式 error 无 code）→ 抛 SERVER 的 LlmError，不重放、不写冷却；
 * - 已有可见产出之后遇到错误：若带结构化 code 则发 `event: error`（`consumeSse` 在 `gotAnyContent` 后不重放），
 *   否则直接 `controller.error` 抛 `SERVER`（同样不重放）。
 */
export async function openAgentTaskStreamResponse(
  credential: TraeCredential,
  product: TraeProduct,
  options: OpenAgentTaskStreamOptions,
): Promise<Response> {
  const fetchImpl = options.fetchImpl ?? fetch
  let req: { url: string, headers: Record<string, string>, body: string }
  try {
    req = await buildAgentTaskRequest(credential, product, options)
  } catch (error) {
    if (options.signal?.aborted) throw error
    if (error instanceof ImageUploadHttpError) {
      // 保持上传失败的真实 HTTP 语义（5xx/429/超时等），body 不带原始上游文本以免误触错误码关键词。
      const status = error.status >= 400 && error.status <= 599 ? error.status : 502
      return new Response(JSON.stringify({ message: 'trae: image upload upstream failed (HTTP ' + status + ')' }), {
        status,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    throw error
  }
  const upstream = await fetchImpl(req.url, {
    method: 'POST',
    headers: new Headers(req.headers),
    body: req.body,
    signal: options.signal,
  })

  if (!upstream.ok || !upstream.body) {
    const text = await upstream.text().catch(() => '')
    /**
     * ⚠️⚠️ **非 2xx 必须把上游那几个能对账的响应头透出**（GitHub #329）。
     *
     * 这里原来只复制 `Content-Type`，于是适配器侧拿到的是**重装过的** Response，
     * `x-tt-logid` / `x-dsa-trace-id` / `x-dsa-origin-status` 全部丢失 ——
     * 而报障者明确说：我们发的 `X-Request-Id` 上游**不回显**，能跟上游对账的只有这三个。
     * 少了它们，`403 4011 access_rejected` 这类拒绝只能拿到一句 message 去问上游。
     */
    const headers: Record<string, string> = {
      'Content-Type': upstream.headers.get('content-type') ?? 'application/json',
    }
    /**
     * ⚠️⚠️ **两条 CDN 链路的可对账头集合不同**（GitHub #329 报障者第三次实测）：
     * 火山链路给 `x-dsa-trace-id` / `x-dsa-origin-status`，阿里链路（`server: Tengine`）
     * **一个 `x-dsa-*` 都没有**，只有 `x-tt-logid` / `x-tt-trace-id` /
     * `x-alicdn-da-ups-status: endOs,0,403` / `server-timing: …origin;dur=43`。
     * ⇒ 白名单必须**两种都收**，且**缺失任何一个都算正常**（不是异常分支）。
     * 源站 43ms 就拒 = 策略性快速失败，`server-timing` 是这条结论的唯一证据。
     */
    for (const key of TRACE_HEADER_KEYS) {
      const value = upstream.headers.get(key)
      if (value !== null && value.length > 0) headers[key] = value
    }
    return new Response(text, { status: upstream.status || 502, headers })
  }

  const stopMarkers = Array.isArray(options.stop) ? options.stop.filter(x => typeof x === "string" && x.length > 0) : []
  const timeoutMs = options.readTimeoutMs ?? (Number.parseInt(process.env.DSH_TRAE_SSE_CHUNK_TIMEOUT_MS ?? '', 10) || DEFAULT_IDLE_TIMEOUT_MS)
  const signal = options.signal
  const decoder = new TextDecoder()
  const reader = upstream.body.getReader()

  async function* rawEvents(): AsyncGenerator<{ event: string, data: unknown }> {
    let buffer = ''
    try {
      for (;;) {
        const res = await readWithIdleTimeout(reader, timeoutMs, 'trae agent task', signal)
        if (res.done) break
        buffer += decoder.decode(res.value, { stream: true })
        // 按空行切分 SSE 帧（兼容 CRLF）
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
      // 提前 return（如死循环守卫止损、命中 stop 标记）时主动 cancel 底层连接，
      // 避免只 releaseLock 让剩余上游 token 继续产生。
      try { void reader.cancel().catch(() => {}) } catch { /* ignore */ }
      try { reader.releaseLock() } catch { /* already released */ }
    }
  }

  const tools = normalizeAgentTools(options.tools) ?? []
  const normChoice = normalizeAgentToolChoice(options.toolChoice)
  const parts = v3Parts(rawEvents(), tools, {
    tokensOf: normalizeTaskUsage,
    callId: () => 'call_' + randomUUID().replace(/-/g, '').slice(0, 20),
    offered: offeredOf({ tools, tool_choice: normChoice }),
  })

  const buffered: AgentTaskPart[] = []
  let iterDone = false
  let earlyError: AgentTaskPart | null = null

  let pulls = 0
  try {
    while (pulls++ < 2000) {
      const next = await parts.next()
      if (next.done) { iterDone = true; break }
      const p = next.value
      if (p.error !== undefined) { earlyError = p; iterDone = true; break }
      // 非可见片段（空白思考、纯 usage 帧等）不耗尽预缓冲上限：
      // 上游开头连发几十帧空白 reasoning 时，若按 buffered.length 截断会过早放行
      // 后续错误/空回答，导致把预缓冲阶段的错误当成已产出后的中断抛 SERVER。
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
      if (earlyError.empty === true) {
        // 空回答 / 未收到 turn_completion 提前断流：返回 0 字节空 SSE，让 consumeSse 抛
        // upstream returned no events 并触发 stream() 既有的同账号空响应只重试一次策略（不换号、不写冷却）。
        return new Response(new ReadableStream<Uint8Array>({ start(c) { c.close() } }), {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
        })
      }
      // 上游明确报错但无数字 code：抛 SERVER，不重放、不写 60s soft-rate 冷却。
      throw new LlmError('trae: agent task 未完成：' + msg, 'SERVER')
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
      if (p.usage) {
        const su = toSoloUsage(p.usage)
        if (su) out.push(encodeSoloEvent('token_usage', su))
      }
      if (p.finish) out.push(encodeSoloEvent('done', { finish_reason: p.finish }))
      return out
    }

    try {
      let emittedProse = ""
      let stoppedByMarker = false
      const pushWithStop = (p: AgentTaskPart): string[] => {
        if (stoppedByMarker) return []
        if (p.text && stopMarkers.length > 0) {
          const combined = emittedProse + p.text
          let cut = -1
          for (const m of stopMarkers) {
            const idx = combined.indexOf(m)
            if (idx !== -1 && (cut === -1 || idx < cut)) cut = idx
          }
          if (cut !== -1) {
            stoppedByMarker = true
            const keep = combined.slice(0, cut)
            // 之前已发出的 emittedProse 前缀不能重复下发，只发本次增量中落在截断点之前的部分。
            const fresh = combined.slice(emittedProse.length, cut)
            emittedProse = keep
            return fresh
              ? [encodeSoloEvent("output", { response: fresh }), encodeSoloEvent("done", { finish_reason: "stop" })]
              : [encodeSoloEvent("done", { finish_reason: "stop" })]
          }
          emittedProse = combined
        }
        return pushPart(p)
      }
      for (const p of buffered) {
        for (const s of pushWithStop(p)) yield s
        if (stoppedByMarker) return
      }
      buffered.length = 0
      while (!iterDone && !stoppedByMarker) {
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
        for (const s of pushWithStop(p)) yield s
      }
    } finally {
      try { await parts.return(undefined) } catch { /* ignore */ }
      try { await reader.cancel() } catch { /* ignore */ }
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
