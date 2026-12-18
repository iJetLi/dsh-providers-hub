/**
 * ★★ **豆包会话复用**（2026-11-29，GitHub issue #194）。
 *
 * ## 报障
 *
 * > `buildDoubaoChatBody()` 把 `conversation_id` 恒设为空串、`need_create_conversation`
 * > 恒为 `true`，且从不解析 `SSE_ACK` 里回传的 `conversation_id`。结果每轮请求都在
 * > 豆包侧新建一个会话。
 *
 * 影响两条：① **上下文反复压缩**（网页端有长度限制，不复用会话就只能每轮把历史重塞进一条
 * user 消息，超限即压缩/截断）；② **会话列表被灌满**（每轮一个孤立会话）。
 *
 * ## 关键协议事实（报障者实测）
 *
 * `need_create_conversation` 是**硬开关**，不是提示位 —— 传了 `conversation_id`
 * 但这一位是 `true` 时，服务端会**无视它另建新会话**：
 *
 * ```
 * needCreate=true,  conv=''                → conv=38000000000000003
 * needCreate=true,  conv=38000000000000003 → conv=38000000000000002   ← 另建，上下文丢失
 * needCreate=false, conv=38000000000000002 → 沿用
 * ```
 *
 * ## 本模块的职责（只做缓存，不做判定）
 *
 * 按「账号 + `options.sessionId`」记住 `conversation_id` 与**已成功发送的 user 消息条数**：
 *
 * - 角色边界靠 `conversation_id` 是否命中来决定（见 `doubao-adapter.ts` 的
 *   `need_create_conversation`）；
 * - `sentUserCount` 用于「命中会话时只发增量」——**只复用会话但每轮仍压全量，
 *   会让同一份历史进上下文两次**（报障者实测模型会重复列出同一条 user 消息）。
 *
 * ⚠️ **两条必须一起改**：只加复用 ⇒ 历史重复；只发增量 ⇒ 丢上下文。
 *
 * ## 为什么带 TTL 与上限
 *
 * 会话会在豆包侧过期/被删。缓存无限增长既浪费内存，也会让我们对着一个已失效的
 * `conversation_id` 反复撞 `error_code === 718013001`。命中过期项就当「未命中」重新建会话。
 */

/** 缓存时长：豆包网页端的会话不会无限久，30 分钟足够覆盖一次连续对话。 */
export const DOUBAO_CONVERSATION_TTL_MS = 30 * 60 * 1000

/** 上限：防止长跑进程里键无限累积（每键很小，但仍要有一条硬界）。 */
export const DOUBAO_CONVERSATION_MAX_ENTRIES = 200

export interface DoubaoConversationEntry {
  readonly conversationId: string
  /** 上一次**成功应答**之后累计发出去的 user 消息条数（用于算增量）。 */
  readonly sentUserCount: number
  /**
   * 上一轮实际让豆包会话记住的**工具契约签名**（2026-12-17 优化）。
   *
   * 同一会话后续轮次若签名相同就不再重发整段工具清单（首轮/工具变化时才发）；
   * `undefined` = 升级前建立的旧缓存条目 / 未发过契约，保守当「需要补发」。
   */
  readonly toolContractSignature?: string
  readonly updatedAt: number
}

const cache = new Map<string, DoubaoConversationEntry>()

/** 缓存键：账号 + 会话。`sessionId` 缺失时退化成「该账号的单槽」，仍然比每轮新建好。 */
export function doubaoConversationKeyOf(accountId: string, sessionId: string | undefined): string {
  const account = typeof accountId === 'string' ? accountId : ''
  const session = typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : '-'
  return `${account}\u0000${session}`
}

export function getDoubaoConversation(key: string, now: number = Date.now()): DoubaoConversationEntry | undefined {
  const entry = cache.get(key)
  if (entry === undefined) return undefined
  if (now - entry.updatedAt > DOUBAO_CONVERSATION_TTL_MS) {
    // 过期就当未命中：让它走「新建会话」路径，避免对着失效 id 反复撞 718013001。
    cache.delete(key)
    return undefined
  }
  return entry
}

/** 写入/更新。超上限时按 `updatedAt` 淘汰最旧的一条（不做 LRU 精细记账，够用即可）。 */
export function setDoubaoConversation(
  key: string,
  value: { conversationId: string; sentUserCount: number; toolContractSignature?: string },
  now: number = Date.now(),
): void {
  if (cache.size >= DOUBAO_CONVERSATION_MAX_ENTRIES && !cache.has(key)) {
    let oldestKey: string | undefined
    let oldestAt = Number.POSITIVE_INFINITY
    for (const [candidate, entry] of cache) {
      if (entry.updatedAt < oldestAt) { oldestAt = entry.updatedAt; oldestKey = candidate }
    }
    if (oldestKey !== undefined) cache.delete(oldestKey)
  }
  cache.set(key, {
    conversationId: value.conversationId,
    sentUserCount: value.sentUserCount,
    ...(value.toolContractSignature === undefined ? {} : { toolContractSignature: value.toolContractSignature }),
    updatedAt: now,
  })
}

/** 会话失效（`error_code === 718013001`）时删掉，下一轮自动新建。 */
export function deleteDoubaoConversation(key: string): void {
  cache.delete(key)
}

/** 测试用：清空。 */
export function resetDoubaoConversationCacheForTest(): void {
  cache.clear()
}
