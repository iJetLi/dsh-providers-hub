/**
 * QuWork 上游协议、凭据解析与模型目录。
 *
 * ## 两条凭据、两个域（与 QuWork 桌面端一致）
 *
 * | 用途 | 字段 | 认证 |
 * |---|---|---|
 * | 模型推理（`llm.quwork.cn`） | `llm_token`（`sk-…`） | `Authorization: Bearer` |
 * | 积分查询（`llm.rrzu.com`） | `access_token`（JWT） | `Authorization: Bearer` |
 *
 * `llm_token` 只在网页登录响应里下发一次（之后没有换发端点），故它是长期材料；
 * `access_token` 约 2 小时过期，可在 `/api/user/refresh` 换新。
 *
 * @module src/qurwork.ts
 */

import { createHash } from 'node:crypto'
import {
  QURWORK,
  QURWORK_FALLBACK_MODELS,
  qurworkFallbackModelOf,
  type QurworkModelEntry,
  type QurworkProduct,
} from './qurwork-product.js'

/** 落盘在 DSH credentials store 中的 QuWork 账号凭据。 */
export interface QurworkCredential {
  /** 模型令牌（`sk-…`），推理请求的 Bearer。 */
  readonly llm_token: string
  /** 账号访问令牌（JWT），只用于积分查询；可经 refresh 换新。 */
  readonly access_token?: string
  /** access_token 的过期时刻（毫秒）。 */
  readonly access_expires_at?: number
  readonly user_id?: string
  readonly username?: string
  readonly nickname?: string
  readonly phone?: string
}

/** 带 HTTP 状态码的上游错误。 */
export class QurworkUpstreamError extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.name = 'QurworkUpstreamError'
    this.status = status
  }
}

/** 网页登录后从 `localStorage['quwork-chat-auth']` 读出的会话。 */
export interface QurworkChatSession {
  readonly accessToken?: string
  readonly expiresAt?: number
  readonly llmToken?: string
  readonly user?: Record<string, unknown>
}

/** 解析 localStorage 里的 `quwork-chat-auth`；结构不合法返回 `undefined`。 */
export function parseQurworkChatSession(raw: unknown): QurworkChatSession | undefined {
  if (typeof raw !== 'string' || raw.trim().length === 0) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const session = (parsed as { session?: unknown }).session
  if (typeof session !== 'object' || session === null) return undefined
  const record = session as Record<string, unknown>
  const accessToken = typeof record.accessToken === 'string' && record.accessToken.length > 0
    ? record.accessToken
    : undefined
  const llmToken = typeof record.llmToken === 'string' && record.llmToken.trim().length > 0
    ? record.llmToken.trim()
    : undefined
  const expiresAt = typeof record.expiresAt === 'number' && Number.isFinite(record.expiresAt)
    ? record.expiresAt
    : undefined
  const user = typeof record.user === 'object' && record.user !== null
    ? record.user as Record<string, unknown>
    : undefined
  return {
    ...accessToken === undefined ? {} : { accessToken },
    ...expiresAt === undefined ? {} : { expiresAt },
    ...llmToken === undefined ? {} : { llmToken },
    ...user === undefined ? {} : { user },
  }
}

/**
 * 会话 → 可持久化凭据；缺 `llmToken`（未激活账号）返回 `undefined`。
 *
 * ⚠️ **空白串必须与「缺失」同判**：`llm_token` 是推理请求的 Bearer，
 * 写进去一个空串等于把账号标成「已登录但永远 401」——`QurworkAuth` 的
 * 「未下发模型令牌」文案也会因此被绕过（真实缺陷：网页会话里该字段为 `''`）。
 */
export function buildQurworkCredential(session: QurworkChatSession): QurworkCredential | undefined {
  if (session.llmToken === undefined || session.llmToken.trim().length === 0) return undefined
  const user = session.user ?? {}
  const userId = typeof user.id === 'number' || typeof user.id === 'string'
    ? String(user.id)
    : undefined
  const username = typeof user.username === 'string' && user.username.length > 0
    ? user.username
    : undefined
  const displayName = typeof user.displayName === 'string' && user.displayName.trim().length > 0
    ? user.displayName.trim()
    : undefined
  const phone = typeof user.phone === 'string' && user.phone.trim().length > 0
    ? user.phone.trim()
    : undefined
  return {
    llm_token: session.llmToken.trim(),
    ...session.accessToken === undefined ? {} : { access_token: session.accessToken },
    ...session.expiresAt === undefined ? {} : { access_expires_at: session.expiresAt },
    ...userId === undefined ? {} : { user_id: userId },
    ...username === undefined ? {} : { username },
    ...displayName === undefined ? {} : { nickname: displayName },
    ...phone === undefined ? {} : { phone },
  }
}

/** 解析已落盘的凭据 JSON；形状不合法返回 `undefined`。 */
export function parseQurworkCredential(raw: string | undefined | null): QurworkCredential | undefined {
  if (typeof raw !== 'string' || raw.trim().length === 0) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const record = parsed as Record<string, unknown>
  if (typeof record.llm_token !== 'string' || record.llm_token.trim().length === 0) return undefined
  return {
    llm_token: record.llm_token.trim(),
    ...typeof record.access_token === 'string' && record.access_token.length > 0
      ? { access_token: record.access_token }
      : {},
    ...typeof record.access_expires_at === 'number' && Number.isFinite(record.access_expires_at)
      ? { access_expires_at: record.access_expires_at }
      : {},
    ...typeof record.user_id === 'string' ? { user_id: record.user_id } : {},
    ...typeof record.username === 'string' ? { username: record.username } : {},
    ...typeof record.nickname === 'string' ? { nickname: record.nickname } : {},
    ...typeof record.phone === 'string' ? { phone: record.phone } : {},
  }
}

/** 账号身份（判重与池内对账用）；`llm_token` 每次登录都可能变，不能当身份。 */
export function qurworkIdentityOf(credential: Pick<QurworkCredential, 'user_id' | 'phone' | 'llm_token'>): string {
  return credential.user_id ?? credential.phone ?? credential.llm_token
}

/** 手机号打码（账号卡片展示用）。 */
export function maskQurworkPhone(phone: string): string {
  const trimmed = phone.trim()
  return /^1\d{10}$/u.test(trimmed) ? `${trimmed.slice(0, 3)}****${trimmed.slice(-4)}` : trimmed
}

/** 账号卡片昵称：平台昵称 → 用户名 → 打码手机号 → 短哈希。 */
export function qurworkDisplayName(credential: Pick<QurworkCredential, 'nickname' | 'username' | 'phone' | 'llm_token'>): string {
  if (credential.nickname !== undefined && credential.nickname.trim().length > 0) return credential.nickname.trim()
  if (credential.username !== undefined && credential.username.trim().length > 0) return credential.username.trim()
  if (credential.phone !== undefined && credential.phone.trim().length > 0) return maskQurworkPhone(credential.phone)
  return `QuWork-${createHash('sha256').update(credential.llm_token).digest('hex').slice(0, 8)}`
}

/**
 * 模型请求头（标准 Bearer，无厂商签名/自定义头）。
 *
 * ⚠️ 第二个参数是 **Accept**，不是 Content-Type：
 * 请求体永远是 JSON，`Content-Type` 必须恒为 `application/json`；
 * 只有 `Accept` 才用来声明「我要接收 SSE 事件流」。
 * 旧实现把 `'text/event-stream'` 写进了 `Content-Type`，上游按事件流
 * 解析不了 JSON，`model` 字段被读成空串，对话全链路 400
 * `Model name not specified`（2026-12-09 实测）。
 */
export function qurworkHeaders(
  llmToken: string,
  accept: 'application/json' | 'text/event-stream' = 'application/json',
): Record<string, string> {
  return {
    Authorization: `Bearer ${llmToken}`,
    'Content-Type': 'application/json',
    Accept: accept,
  }
}

/** `POST /v1/chat/completions` URL。 */
export function qurworkChatUrl(product: QurworkProduct = QURWORK): string {
  return `${product.apiBase}/chat/completions`
}

/** `GET /v1/models` URL。 */
export function qurworkModelsUrl(product: QurworkProduct = QURWORK): string {
  return `${product.apiBase}/models`
}

/** `GET /api/user/self` URL。 */
export function qurworkSelfUrl(product: QurworkProduct = QURWORK): string {
  return `${product.accountBase}/api/user/self`
}

/** `GET /api/user/refresh` URL。 */
export function qurworkRefreshUrl(product: QurworkProduct = QURWORK): string {
  return `${product.accountBase}/api/user/refresh`
}

/** 远端 `/v1/models` 的原始条目（只列本仓读到的字段）。 */
interface RawQurworkModel {
  id?: unknown
  name?: unknown
  ability_tags?: unknown
  context_length?: unknown
  context_window?: unknown
  max_tokens?: unknown
  modalities?: { input?: unknown }
}

/** 非对话模型 id 的排除词（网关的 `ability_tags` 并不总是齐全）。 */
const NON_CHAT_ID_PATTERNS = [
  'embedding', 'tts', 'image', 'seedream', 'seedance', 'wan', 'happyhorse', 'viduq',
]

/**
 * 判断一条远端模型是否**对话可用**。
 *
 * 规则（宁可少列，也不把出图/视频/向量模型混进模型选择器）：
 * - `ability_tags` 含 `image` / `video` / `audio` / `embedding` ⇒ 排除；
 *   ⚠️ `视觉` 是**输入**能力，不排除。
 * - id 命中非对话关键词 ⇒ 排除。
 */
export function isQurworkChatModel(record: RawQurworkModel): boolean {
  const id = typeof record.id === 'string' ? record.id.trim() : ''
  if (id.length === 0) return false
  const tags = Array.isArray(record.ability_tags)
    ? record.ability_tags.filter((tag): tag is string => typeof tag === 'string').map((tag) => tag.toLowerCase())
    : []
  if (tags.some((tag) => tag === 'image' || tag === 'video' || tag === 'audio' || tag === 'embedding')) {
    return false
  }
  const lowerId = id.toLowerCase()
  return !NON_CHAT_ID_PATTERNS.some((needle) => lowerId.includes(needle))
}

function readPositiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

/**
 * 解析 `GET /v1/models` 的响应体。
 *
 * ⚠️ 网关**不下发** `context_length` / `max_tokens`（2026-12-08 实测只有 `id` /
 * `ability_tags` / `name`），故窗口与输出上限一律从兜底表按 id 查；查不到就**留空**，
 * 绝不编造数字（`contextWindow` 是自动压缩阈值的输入，编大了会让压缩在 99 万 token
 * 才触发）。
 *
 * ⚠️⚠️ **「留空」在宿主侧是硬失败，不是降级**（GitHub issue #240）：DSH 的
 * `compaction-basic` 在模型切换预检里 `if (info.context === undefined) throw
 * TargetPressureConfigError('… no context capacity …')` ⇒ 远端目录里出现、而
 * 兜底表没收录的模型**一选就切不过去**。所以：
 * - 远端若**真的**下发了 `context_length` / `context_window`（另一套网关版本可能有），
 *   一律**优先采用远端值**（下面的 `remoteContext`），避免本地表过期压过权威值；
 * - 远端没下发时，唯一把握来源是 `QURWORK_FALLBACK_MODELS`（= 官方
 *   `qurvis-desktop-model-config` 的投影，见 `qurwork-product.ts` 的版本常量）。
 *   **上游上新模型必须同步那张表**，否则同类失败必然复发。
 */
export function parseQurworkModels(body: unknown): QurworkModelEntry[] {
  const data = (body as { data?: unknown } | null)?.data
  if (!Array.isArray(data)) return []
  const out: QurworkModelEntry[] = []
  const seen = new Set<string>()
  for (const raw of data) {
    if (typeof raw !== 'object' || raw === null) continue
    const record = raw as RawQurworkModel
    if (!isQurworkChatModel(record)) continue
    const id = (record.id as string).trim()
    if (seen.has(id)) continue
    seen.add(id)
    const fallback = qurworkFallbackModelOf(id)
    const name = typeof record.name === 'string' && record.name.trim().length > 0
      ? record.name.trim()
      : fallback?.name ?? id
    const remoteContext = readPositiveInt(record.context_length)
      ?? readPositiveInt(record.context_window)
    const contextWindow = remoteContext ?? fallback?.contextWindow
    const maxTokens = readPositiveInt(record.max_tokens) ?? fallback?.maxTokens
    const remoteModalities = Array.isArray(record.modalities?.input)
      ? record.modalities.input.filter((v): v is string => typeof v === 'string')
      : undefined
    const supportsImage = remoteModalities === undefined
      ? fallback?.supportsImage ?? false
      : remoteModalities.includes('image')
    out.push({
      id,
      name,
      ...contextWindow === undefined ? {} : { contextWindow },
      ...maxTokens === undefined ? {} : { maxTokens },
      supportsImage,
      ...fallback?.efforts === undefined ? {} : { efforts: fallback.efforts },
    })
  }
  return out
}

/** 兜底目录（远端失败时用）。 */
export function qurworkFallbackCatalog(): QurworkModelEntry[] {
  return QURWORK_FALLBACK_MODELS.map((model) => ({ ...model }))
}

/**
 * 拉取并解析远端模型目录；失败抛 `QurworkUpstreamError`，由调用方回落兜底表。
 */
export async function fetchQurworkModels(
  llmToken: string,
  options: { fetcher?: typeof fetch; signal?: AbortSignal; product?: QurworkProduct } = {},
): Promise<QurworkModelEntry[]> {
  const product = options.product ?? QURWORK
  const fetcher = options.fetcher ?? globalThis.fetch
  const response = await fetcher(qurworkModelsUrl(product), {
    headers: { Authorization: `Bearer ${llmToken}` },
    ...options.signal === undefined ? {} : { signal: options.signal },
  })
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw new QurworkUpstreamError(`qurwork: models HTTP ${response.status} ${text.slice(0, 200)}`, response.status)
  }
  const entries = parseQurworkModels(await response.json())
  if (entries.length === 0) throw new QurworkUpstreamError('qurwork: 模型目录为空', 502)
  return entries
}

/** 解析 `/api/user/self` 的 `data`（积分/身份）。 */
export interface QurworkSelfInfo {
  readonly userId?: string
  readonly nickname?: string
  readonly phone?: string
  readonly activated?: boolean
  readonly totalPoints?: number
  readonly limitedPoints?: number
  readonly permanentPoints?: number
  readonly subscription?: {
    readonly planName?: string
    readonly totalPoints?: number
    readonly usedPoints?: number
    readonly remainingPoints?: number
    readonly expiresAt?: string
  }
}

function readNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value.trim())
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

/** 解析 `GET /api/user/self` 响应体里的 `data`。 */
export function parseQurworkSelf(body: unknown): QurworkSelfInfo | undefined {
  const data = (body as { data?: unknown } | null)?.data
  if (typeof data !== 'object' || data === null) return undefined
  const record = data as Record<string, unknown>
  const entitlement = typeof record.points_entitlement === 'object' && record.points_entitlement !== null
    ? record.points_entitlement as Record<string, unknown>
    : undefined
  const rawSubscription = entitlement !== undefined
    && typeof entitlement.active_subscription === 'object'
    && entitlement.active_subscription !== null
    ? entitlement.active_subscription as Record<string, unknown>
    : undefined
  const totalPoints = readNumber(entitlement?.total_points)
  const limitedPoints = readNumber(entitlement?.limited_points)
  const permanentPoints = readNumber(entitlement?.permanent_points)
  const subscription = rawSubscription === undefined
    ? undefined
    : {
        ...typeof rawSubscription.plan_name === 'string' ? { planName: rawSubscription.plan_name } : {},
        ...readNumber(rawSubscription.total_points) === undefined
          ? {}
          : { totalPoints: readNumber(rawSubscription.total_points) as number },
        ...readNumber(rawSubscription.used_points) === undefined
          ? {}
          : { usedPoints: readNumber(rawSubscription.used_points) as number },
        ...readNumber(rawSubscription.remaining_points) === undefined
          ? {}
          : { remainingPoints: readNumber(rawSubscription.remaining_points) as number },
        ...typeof rawSubscription.expires_at === 'string' ? { expiresAt: rawSubscription.expires_at } : {},
      }
  const activated = record.activated === true || record.activated === 1 || record.activated === '1'
    ? true
    : record.activated === false || record.activated === 0 || record.activated === '0'
      ? false
      : undefined
  return {
    ...typeof record.id === 'number' || typeof record.id === 'string' ? { userId: String(record.id) } : {},
    ...typeof record.display_name === 'string' && record.display_name.trim().length > 0
      ? { nickname: record.display_name.trim() }
      : {},
    ...typeof record.phone === 'string' && record.phone.trim().length > 0
      ? { phone: record.phone.trim() }
      : {},
    ...activated === undefined ? {} : { activated },
    ...totalPoints === undefined ? {} : { totalPoints },
    ...limitedPoints === undefined ? {} : { limitedPoints },
    ...permanentPoints === undefined ? {} : { permanentPoints },
    ...subscription === undefined ? {} : { subscription },
  }
}
