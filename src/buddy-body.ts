import { LlmError } from './llm-error-compat.js'

// 本地保护阈值。仅改写待发送的消息副本。
export const HISTORY_IMAGE = Symbol('buddy-history-image')
export const TOOL_IMAGE = Symbol('buddy-tool-image')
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
  // 工具截图会搭载在合成 user 消息中，不能把它误当成本轮用户上传。
  const current = messages.findLast(msg => msg.role === 'user' &&
    (!Array.isArray(msg.content) || msg.content.some(p => p !== marker && p?.type !== HISTORY_IMAGE && !p?.[TOOL_IMAGE])))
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
      } else if (part?.type === 'image_url' && (part[TOOL_IMAGE] || msg !== current)) {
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
  const fullBytes = optional.reduce((n, slot) => n + slot.delta, mandatoryBytes)
  // 仅在已经需要按字节裁剪时为追加文本留 200 KiB，不为余量牺牲用户图或最新截图。
  const reserve = retryFrom === undefined && fullBytes > limit ? 200 * 1024 : 0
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

/** undici 的通用 stream reset 也可尝试一次有界重发，但不等同于对端明确限流。 */
export function isBuddyStreamReset(error: unknown): boolean {
  const seen = new Set<unknown>()
  while (typeof error === 'object' && error !== null && !seen.has(error)) {
    seen.add(error)
    const e = error as {code?: string, message?: string, cause?: unknown}
    if (e.code === 'ERR_HTTP2_STREAM_ERROR' || e.code === 'NGHTTP2_ENHANCE_YOUR_CALM' ||
        /\bNGHTTP2_ENHANCE_YOUR_CALM\b/.test(e.message ?? '')) return true
    error = e.cause
  }
  return false
}

export async function isBuddySizeRejection(response: Response): Promise<boolean> {
  if (response.status !== 413 || response.headers.has('retry-after')) return false
  // 只查看前 4 KiB。取消副本时不能等待原响应分支消费完。
  const reader = response.clone().body?.getReader()
  if (!reader) return true
  const decoder = new TextDecoder()
  let prefix = ''
  let bytes = 0
  try {
    while (bytes < 4096) {
      const {done, value} = await reader.read()
      if (done) break
      prefix += decoder.decode(value.subarray(0, 4096 - bytes), {stream: true})
      bytes += value.byteLength
    }
    prefix += decoder.decode()
  } catch {
    return false
  } finally {
    void reader.cancel().catch(() => {})
  }
  if (/quota|balance|积分|额度/i.test(prefix)) return false
  if (!prefix.trim() || /request (?:is )?too large|(?:exceeds?|larger than) (?:the )?maximum allowed size|请求参数过大/i.test(prefix)) return true
  return /(?:request (?:entity|body|content)|payload|content) (?:is )?too large|payload_too_large|request_(?:body_)?too_large|body.{0,40}(?:exceed|limit)|请求体.{0,12}(?:过大|超限)/i.test(prefix)
}
