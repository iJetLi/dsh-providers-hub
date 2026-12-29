import { LlmError } from '@deepseek-ai/dsh-llm'

// 本地保护阈值。仅改写待发送的消息副本。
export const HISTORY_IMAGE = Symbol('buddy-history-image')
const marker = { type: 'text', text: '[历史图片因请求大小限制省略，原图保存在会话中]' }

// 按含图工具结果分组。每积满一整批才移动边界，追加纯文本不会改变已发送的图片。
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

export const BUDDY_BODY_LIMIT = 8 * 1024 * 1024
export function fitBuddyBody(obj: object, messages: Record<string, unknown>[], limit: number, optional = false): string {
  const images: {parts: unknown[], index: number, part: unknown}[] = []
  let skipped = 0
  for (const msg of messages) {
    const parts = msg.content
    if (!Array.isArray(parts)) continue
    for (const [index, part] of parts.entries()) {
      if (part?.type === HISTORY_IMAGE) {
        parts[index] = marker
        skipped++
        continue
      }
      if (part?.type === 'image_url' && typeof part.image_url?.url === 'string' && part.image_url.url.startsWith('data:')) {
        images.push({parts, index, part})
      }
    }
  }
  // 先计量不含图片的 JSON，再逐张补回，避免创建完整历史的 Base64 副本。

  const markerBytes = Buffer.byteLength(JSON.stringify(marker))
  for (const {parts,index} of images) parts[index] = marker
  let bytes = Buffer.byteLength(JSON.stringify(obj))
  let kept = 0
  for (let i = images.length - 1; i >= 0; i--) {
    const {parts,index,part} = images[i]
    const delta = Buffer.byteLength(JSON.stringify(part)) - markerBytes
    if (bytes + delta > limit) break
    parts[index] = part
    bytes += delta
    kept++
  }
  if (bytes > limit || (images.length && !kept)) {
    for (const {parts,index,part} of images) parts[index] = part
    if (optional) return ''
    throw new LlmError('buddy: 文本、工具定义或最新图片已超出请求体预算，请压缩上下文或缩小最新图片。', 'INVALID_REQUEST')
  }
  const body = JSON.stringify(obj)
  if (Buffer.byteLength(body) > limit) throw new LlmError('buddy: 请求体超出字节上限', 'INVALID_REQUEST')
  if (skipped || kept < images.length) console.warn('[buddy] bodyBytes=%d imagesKept=%d imagesOmitted=%d', bytes, kept, skipped + images.length - kept)
  return body
}
