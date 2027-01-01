import { LlmError } from './llm-error-compat.js'

// 本地保护阈值。仅改写待发送的消息副本。
export const HISTORY_IMAGE = Symbol('buddy-history-image')
export const TOOL_IMAGE = Symbol('buddy-tool-image')
// 仅标记可让位的上传。标记留在序列化副本，不进入 JSON，也不依赖附件 ID。
export const OPTIONAL_UPLOAD = Symbol('buddy-optional-upload')
type InputMessage = {role:string, content?:unknown, source?:unknown, id?:unknown}

function humanInput(message: InputMessage): boolean {
  // 旧版真实上传也可能没有 source，不能凭缺失字段判定为注入并静默裁掉。
  const kind = (message.source as {kind?:unknown} | undefined)?.kind
  return message.role === 'user' && (kind === undefined || kind === 'user') &&
    (!Array.isArray(message.content) || message.content.some(p => p?.type !== 'tool-result'))
}

function humanUpload(message: InputMessage): boolean {
  return humanInput(message) && Array.isArray(message.content) &&
    message.content.some(p => p?.type === 'image' && p.attachment && !p.offloaded)
}

type TurnEvent = {type:string, data?:InputMessage}
type SessionLog = {
  id: string
  seq: number
  readEvents?(from:number, to:number): Promise<readonly TurnEvent[]>
  snapshotEvents?(from:number, to:number): readonly TurnEvent[]
}

// 仅有上传时查询当前轮次。0.3 优先使用异步接口，0.2 的同步接口只读取指定区间。
export async function currentTurnIds(messages: readonly InputMessage[], sessionId?: string,
  resolveSession?: (id:string)=>unknown, signal?: AbortSignal): Promise<ReadonlySet<string> | undefined> {
  if (!sessionId || !resolveSession || !messages.some(humanUpload)) return
  const last = messages.findLast(humanInput)?.id
  if (typeof last !== 'string' || !last || messages.some(m => humanUpload(m) && (typeof m.id !== 'string' || !m.id))) return
  signal?.throwIfAborted()
  // 最多 8192 个事件，所有页共享等待预算。卡住的异步读取不应拖住模型请求。
  let stop!: () => void
  const stopped = new Promise<undefined>(resolve => { stop = () => resolve(undefined) })
  const deadline = performance.now() + 250
  const timer = setTimeout(stop, 250)
  signal?.addEventListener('abort', stop, {once:true})
  try {
    const session = resolveSession(sessionId) as SessionLog | undefined
    if (session?.id !== sessionId) return
    let end = session.seq
    if (!Number.isSafeInteger(end)) return
    const ids = new Set<string>()
    // 投影可能丢失 source。只接受同一消息 ID 的会话事件作证，不靠正文猜测来源。
    const unknown = new Set(messages.filter(m => humanInput(m) && !(m.source as {kind?:string})?.kind).map(m=>m.id))
    const injected = new Set<string>()
    let restarted = false
    let to = end
    for (let page = 0; to > 0 && page < 64; ++page) {
      const from = Math.max(0, to - 128)
      const events = typeof session.readEvents === 'function'
        ? await Promise.race([session.readEvents(from, to), stopped])
        : session.snapshotEvents?.(from, to)
      signal?.throwIfAborted()
      if ((!events && typeof session.readEvents === 'function') || performance.now() >= deadline) {
        console.warn('[buddy] 读取轮次超过 250 ms，改按最近连续输入保护上传')
        return
      }
      if (!events || events.length !== to - from) return
      if (session.seq !== end) {
        // 标题等并发写入会增长 seq。只允许在同一读取预算内重新取一次完整快照。
        if (restarted || !Number.isSafeInteger(session.seq) || session.seq < end) return
        restarted = true
        ids.clear()
        injected.clear()
        to = end = session.seq
        continue
      }
      for (let i = events.length - 1; i >= 0; --i) {
        const {type, data} = events[i]
        if (type === 'turn/end') return
        if (type === 'turn/start') {
          const anchor = injected.size
            ? messages.findLast(m => humanInput(m) && !injected.has(String(m.id)))?.id
            : last
          return typeof anchor === 'string' && ids.has(anchor) ? ids : undefined
        }
        if (type === 'user/message') {
          if (typeof data?.id !== 'string' || !data.id) return
          const kind = (data.source as {kind?:unknown} | undefined)?.kind
          if (unknown.has(data.id) && typeof kind === 'string' && kind && kind !== 'user') injected.add(data.id)
          else ids.add(data.id)
        }
      }
      to = from
    }
    if (to > 0) console.warn('[buddy] 读取轮次达到 8192 个事件的扫描上限，改按最近连续输入保护上传')
  } catch {
    signal?.throwIfAborted()
    // 会话不可用时保护最近连续输入中的所有上传。
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', stop)
  }
}

export function protectedUploads(messages: readonly InputMessage[], ids?: ReadonlySet<string>) {
  if (ids) return (message: InputMessage) =>
    humanInput(message) && typeof message.id === 'string' && ids.has(message.id)
  // 无可靠轮次时只保最近一次上传所在的连续输入组。尾随工具调用或纯文本
  // steer 不会移除该组，向前遇到任何 assistant（包括工具调用）则停止。
  const keep = new Set<InputMessage>()
  for (let i = messages.findLastIndex(humanUpload); i >= 0; --i) {
    const message = messages[i]
    if (message.role === 'assistant') break
    if (humanUpload(message)) keep.add(message)
  }
  return (message: InputMessage) => keep.has(message)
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
  // 仅在确实超限、已经要裁图时预留追加文本空间。能装下的整图不提前丢弃。
  const fullBytes = optional.reduce((n, slot) => n + slot.delta, mandatoryBytes)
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
  if (/quota|balance|积分|额度|余额|配额/i.test(text)) return false
  return !text.trim() ||
    /(?:request(?: (?:entity|body|content|size))?|payload|content|body) (?:is )?too large|payload_too_large|request_(?:body_)?too_large/i.test(text) ||
    /(?:request size|body).{0,40}(?:exceed|limit)|(?:exceeds?|larger than) (?:the )?maximum allowed size/i.test(text) ||
    /(?:请求|上传|图片|内容).{0,12}(?:过大|超限|过长|超长|超[过出]限制)/.test(text)
}

// 413 只读一次，后续错误处理复用有界副本，避免 clone 分支或 response.text() 再次卡住。
// 未完整读完时不能排除后文的额度提示，不自动重发。
export async function inspectBuddy413(response: Response, signal?: AbortSignal, retried = false): Promise<{response:Response, retry:boolean}> {
  signal?.throwIfAborted()
  // 不可重发时只取已到达的诊断片段，下一次计时器调度就停止等待。
  const diagnosticOnly = retried || response.headers.has('retry-after')
  const reader = response.body?.getReader()
  const decoder = new TextDecoder()
  const cap = diagnosticOnly ? 4096 : 64 * 1024
  let text = ''
  let bytes = 0
  let complete = !reader
  if (reader) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), diagnosticOnly ? 0 : 2000)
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
      // 到达截断点时不补半个多字节字符，避免替换字符把诊断撑过上限。
      if (complete) text += decoder.decode()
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
    response: new Response(text || (diagnosticOnly ? 'HTTP 413' : ''), {status:413, headers:response.headers, statusText:response.statusText}),
    retry: !diagnosticOnly && complete && sizeMessage(text),
  }
}
