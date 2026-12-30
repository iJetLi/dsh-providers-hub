import { LlmError } from './llm-error-compat.js'

// 本地保护阈值。仅改写待发送的消息副本。
export const HISTORY_IMAGE = Symbol('buddy-history-image')
export const TOOL_IMAGE = Symbol('buddy-tool-image')
// 仅标记可让位的上传。标记留在序列化副本，不进入 JSON，也不依赖附件 ID。
export const OPTIONAL_UPLOAD = Symbol('buddy-optional-upload')
type InputMessage = {role:string, content?:unknown, source?:unknown}

export function humanInput(message: InputMessage): boolean {
  const kind = (message.source as {kind?:unknown} | undefined)?.kind
  return message.role === 'user' && (kind === undefined || kind === 'user') &&
    (!Array.isArray(message.content) || message.content.some(p => p?.type !== 'tool-result'))
}

// DSH 投影没有统一的 turn id。最近人类输入之前的完整回答划分历史，
// 连续输入、工具调用和尾随的运行时注入不结束本轮。
export function uploadBoundary(messages: readonly InputMessage[]): number {
  const last = messages.findLastIndex(humanInput)
  for (let i = last - 1; i >= 0; --i) {
    const {role, content} = messages[i]
    if (role !== 'assistant') continue
    if (typeof content === 'string' && content.trim()) return i + 1
    if (Array.isArray(content) && !content.some(p => p?.type === 'tool-call') &&
        content.some(p => p?.type === 'text' && typeof p.text === 'string' && p.text.trim())) return i + 1
  }
  return 0
}

const marker = { type: 'text', text: '[历史图片因请求大小限制省略，原图保存在会话中]' }

// 按含图工具结果分组。每积满一整批才移动边界，仍受整包字节上限约束。
// 先在附件读取前处理，重复引用同一附件的不同位置互不影响。用户上传的图不参与分批。
export function batchToolImages(messages: readonly {role: string, content: unknown}[]) {
  const groups: object[][] = []
  function scan(parts: unknown[], group?: object[]) {
    for (const item of parts) {
      if (!item || typeof item !== 'object') continue
      const part = item as Record<string, unknown>
      if (part.type === 'tool-result' && Array.isArray(part.content)) {
        const nested: object[] = []
        scan(part.content, nested)
        if (nested.length) groups.push(nested)
      } else if (group && part.type === 'image' && !part.offloaded && part.attachment) group.push(item)
    }
  }
  for (const m of messages) {
    if (!Array.isArray(m.content)) continue
    const group: object[] = []
    scan(m.content, m.role === 'tool' ? group : undefined)
    if (group.length) groups.push(group)
  }
  // 每六组才更新裁剪边界，减少逐轮修改前缀造成的缓存失效。
  const batch = 6
  const cutoff = Math.max(0, Math.floor(groups.length / batch) - 1) * batch
  if (!cutoff) return messages
  let remaining = groups.slice(0, cutoff).reduce((n, g) => n + g.length, 0)
  function project(parts: unknown[], tool: boolean): unknown[] {
    return parts.map(item => {
      if (!remaining || !item || typeof item !== 'object') return item
      const part = item as Record<string, unknown>
      if (part.type === 'tool-result' && Array.isArray(part.content)) return {...part, content: project(part.content, true)}
      if (!tool || part.type !== 'image' || part.offloaded || !part.attachment) return item
      remaining--
      return {...part, [HISTORY_IMAGE]: true}
    })
  }
  return messages.map(m => remaining && Array.isArray(m.content)
    ? {...m, content: project(m.content, m.role === 'tool')} : m)
}

// 本地 CodeBuddy 防线，和上游网关实际限额无关。
export const BUDDY_BODY_LIMIT = 8 * 1024 * 1024
type ImageSlot = {parts: unknown[], index: number, part: unknown, delta: number}

export function fitBuddyBody(
  obj: object,
  messages: Record<string, unknown>[],
  limit: number,
  retryFrom?: number,
): string {
  const tools: ImageSlot[] = []
  const history: ImageSlot[] = []
  const removed: ImageSlot[] = []
  const markerBytes = Buffer.byteLength(JSON.stringify(marker))
  for (const msg of messages) {
    const parts = msg.content
    if (!Array.isArray(parts)) continue
    for (const [index, part] of parts.entries()) {
      if (part?.type === HISTORY_IMAGE) {
        removed.push({ parts, index, part, delta: 0 })
        parts[index] = marker
      } else if (part?.type === 'image_url' && (part[TOOL_IMAGE] || part[OPTIONAL_UPLOAD])) {
        const delta = Buffer.byteLength(JSON.stringify(part)) - markerBytes
        if (delta > 0) (part[TOOL_IMAGE] ? tools : history).push({parts, index, part, delta})
      }
    }
  }
  // 按从低到高的优先级排列。只有硬上限容不下时才舍弃最后一张工具图。
  const latest = tools.pop()
  const optional = [...tools, ...history]
  if (latest && retryFrom === undefined) optional.push(latest)
  for (const {parts, index} of optional) parts[index] = marker
  const mandatoryBytes = Buffer.byteLength(JSON.stringify(obj))
  // 旧截图始终按软上限分配，提前为后续文本留出 200 KiB。
  // 整张图片不可分割，实际余量可能更大。上传和最新工具图仍可用满硬上限。
  const reserve = retryFrom === undefined ? 200 * 1024 : 0
  if (retryFrom !== undefined) {
    // 半量只是目标。大文本或最新图占过半时，仍允许只去掉旧截图。
    limit = Math.min(retryFrom - 1, Math.max(limit, mandatoryBytes))
  }
  if (mandatoryBytes > limit) {
    for (const {parts, index, part} of [...optional, ...removed]) parts[index] = part
    if (retryFrom !== undefined) return ''
    throw new LlmError('buddy: 文本、工具定义或必保图片超出 8 MiB 请求预算。请压缩会话或缩小图片。', 'INVALID_REQUEST')
  }
  let bytes = mandatoryBytes
  for (let i = optional.length - 1; i >= 0; i--) {
    const {parts, index, part, delta} = optional[i]
    const budget = i < tools.length ? limit - reserve : limit
    if (bytes + delta > budget) break
    parts[index] = part
    bytes += delta
  }
  const body = JSON.stringify(obj)
  if (Buffer.byteLength(body) > limit) throw new LlmError('buddy: 请求体超出字节上限', 'INVALID_REQUEST')
  return body
}

// 裸 ERR_HTTP2_STREAM_ERROR 没有说明重置原因。仅在确实可缩小时尝试，
// 如果因果链给出了其他 HTTP/2 错误码，则保留宿主的传输错误处理。
export function buddyResetKind(error: unknown): 'enhance' | 'unknown' | undefined {
  const seen = new Set<unknown>()
  let generic = false
  let enhance = false
  while (typeof error === 'object' && error !== null && !seen.has(error)) {
    seen.add(error)
    const e = error as {name?:string, code?: string, message?: string, cause?: unknown}
    if (e.name === 'AbortError' || e.code === 'ABORT_ERR') return
    if (e.code === 'ERR_HTTP2_STREAM_ERROR') generic = true
    const reason = String(e.message ?? '').match(/\bNGHTTP2_[A-Z_]+\b/)?.[0] ?? String(e.code ?? '').match(/^NGHTTP2_[A-Z_]+$/)?.[0]
    if (reason && reason !== 'NGHTTP2_ENHANCE_YOUR_CALM') return
    if (reason) enhance = true
    error = e.cause
  }
  return enhance ? 'enhance' : generic ? 'unknown' : undefined
}

function sizeMessage(text: string) {
  if (/quota|balance|积分|额度|余额/i.test(text)) return false
  return !text.trim() ||
    /(?:request(?: (?:entity|body|content|size))?|payload|content) (?:is )?too large|payload_too_large|request_(?:body_)?too_large/i.test(text) ||
    /(?:request size|body).{0,40}(?:exceed|limit)|(?:exceeds?|larger than) (?:the )?maximum allowed size/i.test(text) ||
    /(?:请求(?:参数|内容|体)|上传大小).{0,12}(?:过大|超限)/.test(text)
}

// 413 只读一次，后续错误处理复用有界副本，避免 clone 分支或 response.text() 再次卡住。
// 未完整读完时不能排除后文的额度提示，不自动重发。
export async function inspectBuddy413(response: Response, signal?: AbortSignal): Promise<{response:Response, retry:boolean}> {
  signal?.throwIfAborted()
  const reader = response.body?.getReader()
  const decoder = new TextDecoder()
  const cap = 64 * 1024
  let text = ''
  let bytes = 0
  let complete = !reader
  if (reader) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 2000)
    const cancel = () => { void reader.cancel().catch(() => {}) }
    controller.signal.addEventListener('abort', cancel)
    signal?.addEventListener('abort', cancel)
    try {
      while (bytes <= cap) {
        const {done, value} = await reader.read()
        if (done) {
          complete = !controller.signal.aborted
          break
        }
        text += decoder.decode(value.subarray(0, cap - bytes), {stream:true})
        bytes += value.byteLength
      }
      text += decoder.decode()
    } catch {
      complete = false
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', cancel)
      if (!complete) cancel()
    }
  }
  signal?.throwIfAborted()
  return {
    response: new Response(text, {status:413, headers:response.headers, statusText:response.statusText}),
    retry: complete && !response.headers.has('retry-after') && sizeMessage(text),
  }
}
