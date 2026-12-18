/**
 * 百智云（BaiZhiCloud）纯函数层：凭据归一化、请求头、模型目录解析、失败分类。
 *
 * **无副作用**：不发请求、不碰 cordis、不写盘。网络访问只在
 * `fetchBaizhiModels()` 里，且可注入 `fetchImpl` 便于单测。
 *
 * 协议事实（实测）：
 * - `POST https://ai-models.app.baizhi.cloud/api/anthropic/v1/messages`
 *   头 `x-api-key: sk-…` + `anthropic-version: 2023-06-01`，返回标准 Anthropic SSE；
 * - `GET …/api/anthropic/v1/models` ⇒ `{"data":[{"id":"deepseek-v4-pro","type":"model",
 *   "display_name":"…","created_at":"…"}]}`（实测 45 个 id）；
 * - 凭据是**长期静态 Key**（无 refresh 端点、无 `expires_at`）⇒ 与 `qiniu`/`modelscope` 同型。
 *
 * @module src/baizhi.ts
 */

import { isContextWindowExceededError } from '@deepseek-ai/dsh-llm'
import { LlmError } from './llm-error-compat.js'

import { nextUtc8DayStartMs } from './model-queue.js'
import { isTransportError } from './openai-compat.js'
import {
  BAIZHI,
  baizhiCapabilityOf,
  type BaizhiModelEntry,
  type BaizhiProduct,
} from './baizhi-product.js'

/**
 * 百智云凭据。
 *
 * `access_token` 是长期静态 API Key（实测形如 `sk-` + 64 位，共 67 字符）。
 * `expires_at` 是**毫秒字符串**，但百智云本身不下发过期时间 ⇒ 通常不存在。
 */
export interface BaizhiCredential {
  access_token: string
  nickname?: string
  /** 毫秒时间戳字符串（秒级旧数据在 `baizhiCredentialExpiresAtMs` 里乘 1000 归一化）。 */
  expires_at?: string
  /**
   * 百智云**控制台**的网页登录态（`sl-session` + `baizhi_session`，domain `baizhi.cloud`）。
   *
   * 与 `access_token` 是**两套凭据**：
   * - `access_token`（`sk-…`）只够调模型网关 `ai-models.app.baizhi.cloud`；
   * - 控制台接口（积分余额 `/api/v1/user/wallet/balance`、用量
   *   `/api/v1/user/wallet/app-credit-usage`、API Key 列表 `/api/v1/user/api-keys`）
   *   **只认 cookie**，用 `x-api-key` 一律 401。
   *
   * 所以「只有 sk- 的账号」能发消息但**查不到积分** —— 这与实测一致
   * （2026-11-02 用户截图：控制台钱包页有 235.05 积分，而网关侧没有任何余额接口）。
   */
  session_cookie?: string
  /** 控制台用户 id（`/api/v1/user/profile` 的 `data.id`，数字）。 */
  user_id?: string
}

/**
 * 把 `expires_at` 归一化成毫秒时间戳。
 *
 * 三段判定与 `qiniu.ts`/`monkeycode.ts` 完全一致（损失信息的地方只有一处，
 * 就是这里）：
 * 1. 非字符串 / 空串 ⇒ `undefined`；
 * 2. 非有限数 / ≤0 ⇒ `undefined`；
 * 3. `> 1e12` 视为已经是毫秒，否则视为秒并乘 1000。
 */
export function baizhiCredentialExpiresAtMs(credential: BaizhiCredential): number | undefined {
  const raw = credential.expires_at
  if (typeof raw !== 'string' || raw.length === 0) return undefined
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined
  return parsed > 1e12 ? parsed : parsed * 1000
}

/**
 * 是否已过期。
 *
 * ⚠️ **没有 `expires_at` 时恒为 `false`**：静态 Key 没有过期时间，
 * 谎报「已过期」会让上游把它当失效凭据摘掉（qiniu/modelscope 同规则）。
 */
export function isBaizhiExpired(credential: BaizhiCredential): boolean {
  const expiresAt = baizhiCredentialExpiresAtMs(credential)
  if (expiresAt === undefined) return false
  return expiresAt <= Date.now()
}

/**
 * 是否存在刷新端点。
 *
 * 百智云只有长期静态 Key，没有 refresh 端点 ⇒ 恒 `false`。
 * **不要**实现「按有效期假装可续期」的逻辑。
 */
export function isBaizhiRefreshable(_credential?: BaizhiCredential): false {
  return false
}

/**
 * 凭据身份（用于在账号池里按凭据反查账号）。
 *
 * 返回 `''` 而不是 `undefined`：`syncAccountExpiry` 的 `identityOf` 要 string，
 * 且 `findAccountIdByCredential` 对 `''` 直接返回 `''`（视为查不到）。
 */
export function baizhiIdentityOf(credential: Pick<BaizhiCredential, 'access_token'> | undefined): string {
  const token = credential?.access_token
  return typeof token === 'string' ? token : ''
}

/**
 * 掩码显示 API Key。
 *
 * 与 `maskQiniuKey` 同口径：形状不像 Key 的一律返回 `''`（宁可不显示，
 * 也不要把一段乱码当 Key 展示），合法 Key 显示 `sk-a…wxyz`。
 */
export function maskBaizhiKey(apiKey: string): string {
  if (typeof apiKey !== 'string') return ''
  const trimmed = apiKey.trim()
  if (!/^[A-Za-z0-9_.-]{16,}$/.test(trimmed)) return ''
  return `${trimmed.slice(0, 4)}…${trimmed.slice(-4)}`
}

/** Messages 端点 URL。 */
export function baizhiMessagesUrl(product: BaizhiProduct = BAIZHI): string {
  return `${product.baseUrl}${product.messagesPath}`
}

/** 模型目录端点 URL。 */
export function baizhiModelsUrl(product: BaizhiProduct = BAIZHI): string {
  return `${product.baseUrl}${product.modelsPath}`
}

/** `baizhiHeaders` 的选项。 */
export interface BaizhiHeaderOptions {
  /** 期望的响应类型。默认 `text/event-stream`（Messages 端点）。 */
  readonly accept?: 'application/json' | 'text/event-stream'
  readonly product?: BaizhiProduct
}

/**
 * Anthropic 协议请求头。
 *
 * 百智云的 Anthropic 端点只认 `x-api-key`（**不是** `Authorization: Bearer`，
 * Bearer 是它另一条 OpenAI 兼容路由的鉴权方式）；`anthropic-version` 必须带。
 */
export function baizhiHeaders(
  credential: Pick<BaizhiCredential, 'access_token'>,
  options: BaizhiHeaderOptions = {},
): Record<string, string> {
  const product = options.product ?? BAIZHI
  return {
    'content-type': 'application/json',
    accept: options.accept ?? 'text/event-stream',
    'anthropic-version': product.anthropicVersion,
    'x-api-key': credential.access_token,
  }
}

/** 模型 id 归一化：百智云的 id 大小写敏感，只去首尾空白，**不**改写大小写。 */
export function normalizeBaizhiModelId(raw: string): string {
  return raw.trim()
}

/**
 * 解析 `GET /api/anthropic/v1/models` 的响应体。
 *
 * 远端只提供 `id` / `display_name` / `created_at`，没有任何能力字段 ⇒
 * 能力（窗口、图片）只从本地已知表补；**未知就不写**，不编 `contextWindow`，
 * 也不把「未知」写成「不支持图片」。
 *
 * 容错：非对象、`data` 非数组、元素缺 `id` ⇒ 跳过该条；`display_name` 为空 ⇒ 用 id。
 */
export function parseBaizhiModelList(raw: unknown): readonly BaizhiModelEntry[] {
  if (typeof raw !== 'object' || raw === null) return []
  const data = (raw as { data?: unknown }).data
  if (!Array.isArray(data)) return []

  const models: BaizhiModelEntry[] = []
  const seen = new Set<string>()
  for (const item of data) {
    if (typeof item !== 'object' || item === null) continue
    const record = item as { id?: unknown; display_name?: unknown }
    if (typeof record.id !== 'string') continue
    const id = normalizeBaizhiModelId(record.id)
    if (id.length === 0 || seen.has(id)) continue
    seen.add(id)

    const displayName = typeof record.display_name === 'string' ? record.display_name.trim() : ''
    const capability = baizhiCapabilityOf(id)
    const contextWindow = capability?.contextWindow
    const supportsImage = capability?.supportsImage
    const maxTokens = capability?.maxTokens
    models.push({
      id,
      name: displayName.length > 0 ? displayName : id,
      ...contextWindow === undefined ? {} : { contextWindow },
      ...supportsImage === undefined ? {} : { supportsImage },
      ...maxTokens === undefined ? {} : { maxTokens },
    })
  }
  return models
}

/** `fetchBaizhiModels` 的选项。 */
export interface FetchBaizhiModelsOptions {
  readonly product?: BaizhiProduct
  readonly signal?: AbortSignal
  readonly fetchImpl?: typeof fetch
  /** 超时（毫秒）。默认取 `product.catalogTimeoutMs`（10s）。 */
  readonly timeoutMs?: number
}

/**
 * 拉远端模型目录。
 *
 * 失败（非 2xx / 空目录）一律**抛错**，让调用方决定回退到内置兜底表 ——
 * 这里不吞错，否则「远端挂了」和「远端就是这 0 个模型」会混为一谈。
 */
export async function fetchBaizhiModels(
  apiKey: string,
  options: FetchBaizhiModelsOptions = {},
): Promise<readonly BaizhiModelEntry[]> {
  const product = options.product ?? BAIZHI
  const fetchImpl = options.fetchImpl ?? fetch
  const signal = options.signal ?? AbortSignal.timeout(options.timeoutMs ?? product.catalogTimeoutMs)
  const response = await fetchImpl(baizhiModelsUrl(product), {
    method: 'GET',
    headers: baizhiHeaders({ access_token: apiKey }, { accept: 'application/json', product }),
    signal,
  })
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new Error(
      `baizhi: 模型目录请求失败（HTTP ${response.status}）${detail === '' ? '' : `：${detail.slice(0, 300)}`}`,
    )
  }
  const models = parseBaizhiModelList(await response.json())
  if (models.length === 0) throw new Error('baizhi: 模型目录为空')
  return models
}

/** 失败类别。命名与 `classifyModelscopeError`/`classifyMonkeycodeFailure` 对齐。 */
export type BaizhiFailureKind =
  | 'auth'
  | 'rate_limit'
  | 'quota'
  | 'invalid_request'
  | 'server'
  | 'transport'

/** 分类结果。`detail` 保留**原文前若干字符**，便于报错与排查。 */
export interface BaizhiFailureInfo {
  readonly kind: BaizhiFailureKind
  /** 上游 `Retry-After` 换算出的毫秒数（若有）。 */
  readonly retryAfterMs?: number
  readonly detail: string
}

const RATE_LIMIT_WORDING = ['rate limit', 'too many requests', 'ratelimit', 'throttl', '限流', '请求过于频繁']
const QUOTA_WORDING = ['quota', 'insufficient', '余额', '额度', '积分', '欠费', 'balance', 'arrears']
const AUTH_WORDING = ['invalid api key', 'invalid x-api-key', 'unauthorized', 'authentication', '鉴权', '未授权']

/**
 * 400/422 专属的**额度文案**判据（与 minimax / loomy 同口径，2026-12-17）。
 *
 * ## 为什么需要它（真实报障：`400 + {"message":"余额不足"}`）
 *
 * 原 `classifyBaizhiError` 对 400/422 **状态码优先**，直接归 `invalid_request`，
 * **从不进**文案通道 ⇒ 「余额不足」被报成 `BAD_REQUEST`（不可重试码）⇒ 宿主
 * `dsh-llm-retry` 与 powerdsh 重试器都据此收场，用户体感「被打断」。
 *
 * ## 判据必须窄（同 minimax/loomy 的教训）
 *
 * ⚠️ 不能直接拿 `QUOTA_WORDING` 里的裸 `insufficient` 去判 400：
 * 「上下文窗口 insufficient」这类**请求错**会误判成额度，把一次参数错误
 * 写成次日 0 点冷却（「全池被封」的形态）。故：
 * - `insufficient` 必须与「钱」义词（point / credit / balance / quota）共现才算额度；
 * - ⚠️ **`tokens?` 不算「钱」义词**（2026-12-18 复审实测）：
 *   `insufficient tokens for model x` / `insufficient tokens to complete the request`
 *   是**上下文/输入长度**的话术，曾被判成 quota ⇒ 换号 + 写次日 0 点冷却
 *   （全池该模型封到次日，AGENTS.md §5.1 的「全池被封」形态）。
 *   `max_tokens` / `input_tokens` 本来就只是参数字段名。
 * - 中文用「余额/额度/积分 + 不足/耗尽」的组合，不是裸「余额」。
 *
 * ⚠️ 上下文超限必须先判：`isBaizhiContextOverflow` 命中一律 `invalid_request`
 * （换号无用，要升级成 `CONTEXT_WINDOW_EXCEEDED`），绝不能在额度判据里被抢走。
 */
function baizhiQuotaText(lower: string): boolean {
  // ① `insufficient` 与钱义词共现（point/credit/balance/quota 用子串）。
  //    ⚠️ 特意**不含** `tokens?`：见上方注释（会误伤上下文超限的话术）。
  if (lower.includes('insufficient')) {
    const moneyWords = ['point', 'credit', 'balance', 'quota']
    if (moneyWords.some((word) => lower.includes(word))) return true
  }
  // ② 明确额度短语（不含 insufficient）。
  if (lower.includes('credits exhausted')
    || lower.includes('balance is too low')
    || lower.includes('balance not enough')
    || lower.includes('not enough balance')
    || lower.includes('not enough credit')
    || lower.includes('out of credits')) return true
  // ③ 中文「钱义词 + 不足/耗尽」组合。
  for (const word of ['积分', '额度', '余额']) {
    if (lower.includes(word) && (lower.includes('不足') || lower.includes('耗尽'))) return true
  }
  // ④ quota exceeded / exhausted。
  if (lower.includes('quota')
    && (lower.includes('exceeded') || lower.includes('exhausted'))) return true
  return false
}

/**
 * 按 HTTP 状态（附文案兜底）给失败分类。
 *
 * 判定顺序与仓库其它 provider 一致：**状态码优先**，状态码表达不出语义时
 * （200 带回 JSON 错误体、404、状态 0）再看文案。
 *
 * | 状态 | 类别 | 换号 | 写限流标记 |
 * | --- | --- | --- | --- |
 * | 401/403 | auth | ✓ | ✗ |
 * | 402 | quota | ✓ | ✓ |
 * | 429 | rate_limit | ✓ | ✓ |
 * | 400/422 | quota（额度文案命中）/ invalid_request（其余） | quota ✓、invalid ✗ | quota ✓、invalid ✗ |
 * | ≥500 | server | ✓ | ✗ |
 * | 0（fetch 抛错） | transport | ✓ | ✗ |
 */
export function classifyBaizhiError(
  status: number,
  body: string,
  retryAfterMs?: number,
): BaizhiFailureInfo {
  const detail = body.trim()
  const withRetry = retryAfterMs === undefined ? {} : { retryAfterMs }

  if (status === 401 || status === 403) return { kind: 'auth', detail, ...withRetry }
  if (status === 402) return { kind: 'quota', detail, ...withRetry }
  if (status === 429) return { kind: 'rate_limit', detail, ...withRetry }
  if (status === 400 || status === 422) {
    // ⚠️ **400/422 先走文案通道，再归 invalid_request**（2026-12-17，真实报障）。
    //
    // 百智云把「余额不足」回成 **HTTP 400 + 文案**（`{"type":"error","error":{
    // "type":"invalid_request_error","message":"余额不足"}}`）。原实现状态码优先，
    // 一律归 `invalid_request` ⇒ 报 `BAD_REQUEST`（**不在**宿主
    // `DEFAULT_RETRYABLE_CODES`）⇒ 宿主 `dsh-llm-retry` 与 powerdsh 重试器都
    // 据此收场，用户体感「JetHub 打断了其他插件的自动重试」。
    //
    // 判据与 minimax / loomy 同口径：**额度文案命中 ⇒ quota**（`QUOTA_EXCEEDED`，
    // 可换号 + 写次日 0 点冷却，宿主/重试器至少能接手），否则按上下文超限/坏请求。
    // 顺序不可颠倒：上下文超限要先判（它要升级成 `CONTEXT_WINDOW_EXCEEDED`，
    // 不能被额度判据抢走）。
    // ⚠️ **上下文超限必须先判**（2026-12-18 复审实测：注释承诺了、实现里没调）：
    //    命中一律 invalid_request（换号无用；`baizhiErrorCode` 会按
    //    `isBaizhiContextOverflow` 升级成 `CONTEXT_WINDOW_EXCEEDED`）—— 否则
    //    「maximum context length … insufficient tokens …」会被下面的额度判据抢走。
    if (isBaizhiContextOverflow(detail)) return { kind: 'invalid_request', detail, ...withRetry }
    const lower = detail.toLowerCase()
    if (baizhiQuotaText(lower)) return { kind: 'quota', detail, ...withRetry }
    // 其余归 invalid_request；`baizhiErrorCode` 会按 `isBaizhiContextOverflow`
    // 把它升级成 `CONTEXT_WINDOW_EXCEEDED`。
    return { kind: 'invalid_request', detail, ...withRetry }
  }
  if (status >= 500) return { kind: 'server', detail, ...withRetry }
  if (status === 0) return { kind: 'transport', detail, ...withRetry }

  // 状态码 2xx/3xx/404 等：看文案（Anthropic 协议偶尔把错误塞进 200 的 JSON 体）
  const wording = classifyBaizhiWording(detail, retryAfterMs)
  if (wording !== undefined) return wording
  // 404/405 等：换号也没用，直接当不可重试的坏请求
  return { kind: 'invalid_request', detail, ...withRetry }
}

/** 只按响应原文判断类别；判断不出返回 `undefined`。 */
function classifyBaizhiWording(detail: string, retryAfterMs?: number): BaizhiFailureInfo | undefined {
  const lower = detail.toLowerCase()
  const withRetry = retryAfterMs === undefined ? {} : { retryAfterMs }
  if (RATE_LIMIT_WORDING.some((word) => lower.includes(word))) return { kind: 'rate_limit', detail, ...withRetry }
  if (QUOTA_WORDING.some((word) => lower.includes(word))) return { kind: 'quota', detail, ...withRetry }
  if (AUTH_WORDING.some((word) => lower.includes(word))) return { kind: 'auth', detail, ...withRetry }
  if (isBaizhiContextOverflow(detail)) return { kind: 'invalid_request', detail, ...withRetry }
  return undefined
}

/**
 * 把抛出来的错误（`LlmError` 带 `failure.status`，或裸 fetch 异常）归类。
 *
 * `LlmError` 的 `failure` 里带 `status` / `providerRetryAfterMs`；
 * 裸 `TypeError('fetch failed')` 之类没有 status ⇒ 落到 transport。
 */
export function classifyBaizhiFailure(error: unknown): BaizhiFailureInfo {
  const failure = (error as { failure?: { status?: unknown; providerRetryAfterMs?: unknown } } | undefined)
    ?.failure
  const status = typeof failure?.status === 'number' ? failure.status : undefined
  const retryAfterMs = typeof failure?.providerRetryAfterMs === 'number' ? failure.providerRetryAfterMs : undefined
  const detail = error instanceof Error ? error.message : String(error)
  if (status !== undefined) return classifyBaizhiError(status, detail, retryAfterMs)

  // 没有状态码：先看文案（流内 error 帧就是这样，比如 Anthropic 的
  // `event: error` 里塞一个额度用尽），再看是不是网络层错误。
  const wording = classifyBaizhiWording(detail, retryAfterMs)
  if (wording !== undefined) return wording
  const withRetry = retryAfterMs === undefined ? {} : { retryAfterMs }
  return { kind: isTransportError(error) ? 'transport' : 'server', detail, ...withRetry }
}

/**
 * 是否应该换下一个账号。
 *
 * `invalid_request`（400/422）是**请求本身**有问题，换号只会 4 次都失败并
 * 拖慢用户 —— 直接抛给 harness。
 */
export function shouldRotateBaizhiAccount(kind: BaizhiFailureKind): boolean {
  return kind !== 'invalid_request'
}

/**
 * 是否应该往账号池写限流标记（`modelRateLimits[model] = resetAtMs`）。
 *
 * 只写 quota / rate_limit：auth 失败**不写**，否则用户改好 Key 后仍要等冷却
 * 才能用（qiniu/monkeycode 同规则）。
 */
export function recordsBaizhiRateLimit(kind: BaizhiFailureKind): boolean {
  return kind === 'quota' || kind === 'rate_limit'
}

/** 冷却上限：30 分钟（避免上游 `Retry-After` 写个一天把账号锁死）。 */
export const BAIZHI_MAX_COOLDOWN_MS = 30 * 60_000

/**
 * 换号前应该把该账号-模型冷却多久。
 *
 * 1. 上游给了 `Retry-After` ⇒ 照它，但夹在 `[0, 30min]`；
 * 2. 额度耗尽 ⇒ 到 **UTC+8 次日 0 点**（与 `modelscope`/`account-pool` 同口径；
 *    百智云按量计费，余额补上后次日自然重试，不必永久拉黑）；
 * 3. 其它（限流）：1min × 2^(attempt-1)，上限 30min。
 */
export function baizhiRetryAfterMs(
  kind: BaizhiFailureKind,
  retryAfterMs: number | undefined,
  attempt: number,
  nowMs: number = Date.now(),
): number {
  if (retryAfterMs !== undefined) return Math.max(0, Math.min(retryAfterMs, BAIZHI_MAX_COOLDOWN_MS))
  if (kind === 'quota') return Math.max(0, nextUtc8DayStartMs(nowMs) - nowMs)
  const exponent = Math.max(0, attempt - 1)
  return Math.min(60_000 * 2 ** exponent, BAIZHI_MAX_COOLDOWN_MS)
}

/**
 * 是否是「上下文超长」错误。
 *
 * 实测原文：`This model's maximum context length is 1048576 tokens`。
 * 这类错误换号没用（账号级上限是同一个数），必须原样抛给 harness，
 * 让它把错误码升级成 `CONTEXT_WINDOW_EXCEEDED`。
 */
export function isBaizhiContextOverflow(detail: string): boolean {
  if (isContextWindowExceededError(detail)) return true
  return /context (?:length|window)|maximum context|上下文(?:长度|窗口|超长)/i.test(detail)
}
