/**
 * 千问办公（QwenWork）LLM 适配器：按模型 protocol 分发到 MaaS 四协议端点。
 * 支持池模式多账号轮换与单凭据模式内层 T2 401 自愈。
 * @module src/qwenwork-adapter.ts
 */

import type { Context } from '@deepseek-ai/cordis'
import type { CredentialRef } from '@deepseek-ai/dsh-credentials'
import { CONTEXT_WINDOW_EXCEEDED_CODE, isContextWindowExceededError, LlmAdapter, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { LlmError } from './llm-error-compat.js'
import type { AccountPool } from './account-pool.js'
import { registerAdapterIdempotent } from './llm-register-compat.js'
import { broadcastCatalogChanged } from './catalog-broadcast.js'
import { nextUtc8DayStartMs } from './model-queue.js'
import { QWENWORK, type QwenworkProduct, type QwenworkProtocol } from './qwenwork-product.js'
import { createModelCatalog, type CatalogEntry, type ModelCatalog } from './model-catalog.js'
import { fetchQwenworkCatalog, type QwenworkCatalogModel, type QwenworkCredential } from './qwenwork.js'
import { getChannelFetcher } from './channel-http-client.js'
import {
  QwenworkMaasSessionBroker,
  maasRequestHeaders,
  normalizeDesktopSessionUuid,
  type MaasSessionCredential,
} from './qwenwork-maas.js'
import {
  consumeOpenAiSse,
  contentToText,
  errorDetail,
  httpErrorCode,
  serializeMessages,
} from './openai-compat.js'
import { toAnthropicMessages, toAnthropicTools, consumeAnthropicSse } from './zcode-anthropic.js'
import { retryAfterMsFromResponse } from './retry-after.js'
import {
  buildQwenworkResponsesBody,
  consumeQwenworkResponsesSse,
  buildQwenworkGeminiBody,
  consumeQwenworkGeminiSse,
  geminiStreamPath,
} from './qwenwork-protocol.js'

const ANTHROPIC_VERSION = '2023-06-01'
const CATALOG_TTL_MS = 5 * 60 * 1000
const DEFAULT_ANTHROPIC_MAX_TOKENS = 8192
/** OpenAI Chat 未显式给 maxTokens 时的默认值（16384，防部分网关把缺省当极小上限截断）。 */
const DEFAULT_OPENAI_MAX_TOKENS = 16384
const OPENAI_TIMEOUT_MS = 120_000
const MAX_ACCOUNT_ROTATIONS = 8
const RATE_LIMIT_COOLDOWN_MS = 5 * 60_000
const CATALOG_FETCH_TIMEOUT_MS = 8_000
const CATALOG_NEGATIVE_CACHE_TTL_MS = 30_000

/** 默认推理档位（避免给空 efforts 导致宿主 UNSUPPORTED_REASONING_EFFORT）。 */
const DEFAULT_REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const
const EFFORT_NAMES: Record<string, string> = { low: '低', medium: '中', high: '高', xhigh: '极高' }

type CatalogEntryView = {
  id: string
  name: string
  protocol: QwenworkProtocol
  supportsImage: boolean
  supportsReasoning: boolean
  contextWindow?: number
}

type FailureClass = 'auth' | 'rate' | 'context_exceeded' | 'quota' | 'other'

class ClassifiedHttpError extends LlmError {
  readonly failureClass: FailureClass
  readonly status: number
  readonly providerRetryAfterMs?: number
  constructor(message: string, failureClass: FailureClass, status: number, code: string, extra?: { providerRetryAfterMs?: number; cause?: unknown }) {
    const retryAfterMs = extra?.providerRetryAfterMs !== undefined && Number.isFinite(extra.providerRetryAfterMs) && extra.providerRetryAfterMs > 0
      ? extra.providerRetryAfterMs
      : undefined
    // status 夹紧到 LlmError 合法区间（100–599 整数）避免构造器二次抛错；原始整数 status 同时挂到顶层属性。
    const safeStatus = Number.isInteger(status) && status >= 100 && status <= 599 ? status : 500
    super(message, code, { status: safeStatus, ...(retryAfterMs !== undefined ? { providerRetryAfterMs: retryAfterMs } : {}), ...(extra?.cause !== undefined ? { cause: extra.cause } : {}) })
    this.name = 'LlmError'
    this.failureClass = failureClass
    // 顶层 status 与 failure.status 保持一致（都夹紧到 LlmError 合法区间）。
    this.status = safeStatus
    if (retryAfterMs !== undefined) this.providerRetryAfterMs = retryAfterMs
  }
}

function validHttpStatus(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined
}

/** 依次从顶层 status、failure.status、cause.status（含 cause.failure.status）提取合法 HTTP 状态码。 */
function extractRawStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const rec = error as { status?: unknown; failure?: { status?: unknown }; cause?: { status?: unknown; failure?: { status?: unknown } } }
  return validHttpStatus(rec.status)
    ?? validHttpStatus(rec.failure?.status)
    ?? validHttpStatus(rec.cause?.status)
    ?? validHttpStatus(rec.cause?.failure?.status)
}

/** 提取原错误携带的 providerRetryAfterMs（顶层或 failure / cause.failure 上，>0 有限数）。 */
function extractRetryAfterMs(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const rec = error as {
    providerRetryAfterMs?: unknown
    failure?: { providerRetryAfterMs?: unknown }
    cause?: { providerRetryAfterMs?: unknown; failure?: { providerRetryAfterMs?: unknown } }
  }
  for (const cand of [rec.providerRetryAfterMs, rec.failure?.providerRetryAfterMs, rec.cause?.providerRetryAfterMs, rec.cause?.failure?.providerRetryAfterMs]) {
    if (typeof cand === 'number' && Number.isFinite(cand) && cand > 0) return cand
  }
  return undefined
}

function extractStatus(error: unknown, fallbackClass: FailureClass | 'context_exceeded' = 'other'): number {
  const found = extractRawStatus(error)
  if (found !== undefined) return found
  if (fallbackClass === 'auth') return 401
  if (fallbackClass === 'rate') return 429
  if (fallbackClass === 'quota') return 402
  if (fallbackClass === 'context_exceeded') return 400
  return 500
}

/** 额度耗尽关键字 / code 判据（覆盖上游 JSON code 与中英文文案）。 */
function looksLikeQuotaText(text: string): boolean {
  if (text.trim() === '') return false
  const lower = text.toLowerCase()
  return (
    lower.includes('insufficient_quota') ||
    lower.includes('insufficient quota') ||
    lower.includes('quota_exceeded') ||
    lower.includes('quota exceeded') ||
    lower.includes('insufficient balance') ||
    lower.includes('insufficient_balance') ||
    lower.includes('credits exhausted') ||
    lower.includes('credit exhausted') ||
    lower.includes('out of credit') ||
    text.includes('余额不足') ||
    text.includes('额度不足') ||
    text.includes('额度已用尽') ||
    text.includes('额度耗尽') ||
    text.includes('配额已用尽') ||
    text.includes('配额不足')
  )
}

/**
 * HTTP 非 2xx 归类。
 *
 * ⚠️ 顺序铁律（Spec T3.4）：**401/403 先判，恒归 auth**（不写冷却）；
 * **429 归 rate（5min）**，即使报文里带 `insufficient_quota` / 余额不足这类文案 ——
 * 429 说的是限流，按额度冻结一整天会把可用账号误锁；随后是 context_exceeded（上下文超限文案），
 * 之后才轮到额度文案（402 / 4xx 业务码等），最后 other。
 */
export function classifyHttpFailure(status: number, bodyText: string): FailureClass {
  if (status === 401 || status === 403) return 'auth'
  if (status === 429) return 'rate'
  if (isContextWindowExceededError(bodyText)) return 'context_exceeded'
  if (status === 402) return 'quota'
  if (looksLikeQuotaText(bodyText)) return 'quota'
  return 'other'
}

/**
 * 失败类别 → 宿主 LlmError code。
 *
 * ⚠️ quota 必须报 **`QUOTA_EXCEEDED`** 而不是 `QUOTA`：宿主 `QUOTA` 会让客户端
 * 丢掉适配器写的 message（换成通用文案），`dead-model-store` 的 `IGNORED_CODES`
 * 也只收 `QUOTA_EXCEEDED`（否则「模型不存在」的 message 会被误当死模型）。
 */
export function codeForFailure(cls: FailureClass, status: number): string {
  if (cls === 'context_exceeded') return CONTEXT_WINDOW_EXCEEDED_CODE
  if (cls === 'quota') return 'QUOTA_EXCEEDED'
  if (cls === 'auth') return 'AUTH'
  if (cls === 'rate') return 'RATE_LIMIT'
  return httpErrorCode(status)
}

/** 从已解析的 Error / LlmError 归类首帧流内失败（供未 yield 前换号判定）。 */
export function classifyStreamError(error: unknown): FailureClass {
  const code = typeof (error as { code?: unknown })?.code === 'string' ? String((error as { code: string }).code).toUpperCase() : ''
  const failureCode = typeof (error as { failure?: { code?: unknown } } | null)?.failure?.code === 'string'
    ? String((error as { failure: { code: string } }).failure.code).toUpperCase()
    : ''
  const effectiveCode = code !== '' ? code : failureCode
  const msg = error instanceof Error
    ? error.message
    : typeof (error as { message?: unknown } | null)?.message === 'string'
      ? String((error as { message: string }).message)
      : typeof (error as { failure?: { message?: unknown } } | null)?.failure?.message === 'string'
        ? String((error as { failure: { message: string } }).failure.message)
        : typeof (error as { cause?: { message?: unknown } } | null)?.cause?.message === 'string'
          ? String((error as { cause: { message: string } }).cause.message)
          : String(error ?? '')
  const status = extractRawStatus(error)
  // 统一优先级（Spec T3.4）：401/403 或明确 auth code 恒 auth > 429/RATE_LIMIT 恒 rate
  // > 上下文超限判据（context_exceeded）> 402/QUOTA 恒 quota > other。
  if (status === 401 || status === 403) return 'auth'
  if (effectiveCode === 'AUTH' || effectiveCode === 'UNAUTHORIZED' || effectiveCode === 'FORBIDDEN') return 'auth'
  if (status === 429) return 'rate'
  if (effectiveCode === 'RATE_LIMIT') return 'rate'
  if (isContextWindowExceededError(`${effectiveCode} ${msg}`)) return 'context_exceeded'
  if (status === 402) return 'quota'
  if (effectiveCode === 'QUOTA' || effectiveCode === 'QUOTA_EXCEEDED' || looksLikeQuotaText(msg)) return 'quota'
  // Spec T3.4 只把「status 429（或明确 RATE_LIMIT 码）」算 rate；
  // 仅凭文案（rate limit / too many requests）不能升级为 rate（否则 400/500 文案会误触发换号与冷却）。
  return 'other'
}

/**
 * 把流内/预检抛出的错误按统一分类器重包为分类错误（供首帧预拉与属性测试共用）。
 * other 类原样返回（保留其原始 status / providerRetryAfterMs）。
 */
export function repackageStreamError(error: unknown, productId: string): unknown {
  const failureClass = classifyStreamError(error)
  if (failureClass === 'other') return error
  const retryAfterMs = extractRetryAfterMs(error)
  const status = extractStatus(error, failureClass)
  return new ClassifiedHttpError(
    `${productId}: ${error instanceof Error ? error.message : String(error)}`,
    failureClass,
    status,
    codeForFailure(failureClass, status),
    { cause: error, ...(retryAfterMs !== undefined ? { providerRetryAfterMs: retryAfterMs } : {}) },
  )
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function synthesizeImageId(imageUrls: ReadonlyMap<string, string>): string {
  let n = imageUrls.size + 1
  while (imageUrls.has(`__inline_${n}`)) n += 1
  return `__inline_${n}`
}

function extractInlineDataUrl(block: Record<string, unknown>): string | undefined {
  if (block.offloaded === true) return undefined
  const raw = typeof block.dataUrl === 'string' && block.dataUrl !== ''
    ? block.dataUrl
    : typeof block.url === 'string' && block.url !== ''
      ? block.url
      : undefined
  if (raw !== undefined) {
    if (raw.startsWith('data:')) return raw
    if (raw.startsWith('http://') || raw.startsWith('https://')) return raw
    const mime = typeof block.mediaType === 'string' && block.mediaType !== '' ? block.mediaType : 'image/png'
    return `data:${mime};base64,${raw}`
  }
  if (typeof block.data === 'string' && block.data !== '') {
    const mime = typeof block.mediaType === 'string' && block.mediaType !== '' ? block.mediaType : 'image/png'
    return `data:${mime};base64,${block.data}`
  }
  return undefined
}

function toAnthropicImageBlock(dataUrl: string): Record<string, unknown> | undefined {
  const match = /^data:([^;]+);base64,(.*)$/s.exec(dataUrl)
  if (match === null) return undefined
  const rawMime = match[1] ?? 'image/png'
  const mime = rawMime === 'image/*' ? 'image/jpeg' : rawMime
  return { type: 'image', source: { type: 'base64', media_type: mime, data: match[2] ?? '' } }
}

export interface QwenworkAdapterOptions {
  /** 产品配置，默认国内站 {@link QWENWORK}。 */
  product?: QwenworkProduct
  /** 单凭据模式：返回当前账号有效 T1 access token。与 resolveCredential 至少提供一个。 */
  getAccessToken?: () => Promise<string>
  /** 池/探测模式凭据解析器（签名对齐 createCredentialResolver 前两参）。 */
  resolveCredential?: (modelId?: string, sessionId?: string) => Promise<QwenworkCredential | undefined>
  credentialRef?: CredentialRef
  accountPool?: AccountPool
  /** 刷新指定凭据（首次 401 重铸 T2 失败后可尝试一次再重读）。 */
  refresh?: (forCredential?: QwenworkCredential) => Promise<void>
  /** 按账号解析隔离 fetcher；优先级 fetchImpl > fetchFor(accountId) > getChannelFetcher。 */
  fetchFor?: (accountId: string) => typeof fetch | undefined
  currentAccountId?: () => string
  accountIdOverride?: string
  /** 可选外部共享 MaaS 会话 broker；仅在单凭据模式使用，池模式按账号隔离自建。 */
  broker?: QwenworkMaasSessionBroker
  fetchImpl?: typeof fetch
  /** 传给 broker.getHostToken 的账号标识（默认 'default'）。 */
  accountKey?: string
  /** 传给 broker.getHostToken 的网关端点（默认 product.gatewayBaseUrl）。 */
  endpoint?: string
  /** 可选附件读取器：把宿主图片 attachment 读成字节。 */
  readImage?: (ref: unknown) => Promise<{ data: Uint8Array; mediaType: string } | undefined>
  /** 在线目录首次/后续成功拉取后的回调（Task 9 传 broadcastCatalogChanged）。 */
  onCatalogLoaded?: () => void
}

export class QwenworkAdapter extends LlmAdapter {
  private readonly options: QwenworkAdapterOptions
  private readonly skeletonCatalog: ModelCatalog
  private readonly product: QwenworkProduct
  private readonly getAccessToken?: () => Promise<string>
  private readonly externalBroker: QwenworkAdapterOptions['broker']
  private readonly fetchImpl?: typeof fetch
  private readonly accountKey: string
  private readonly endpoint: string
  private readonly readImage?: QwenworkAdapterOptions['readImage']

  /** 池模式下每个 accountId 各自独立的 token 表，防止并发换号/重试串号。 */
  private readonly currentTokens = new Map<string, string>()
  /** 池模式按 accountId 缓存的 broker（getHostToken 从 currentTokens 动态读）。 */
  private readonly accountBrokers = new Map<string, QwenworkMaasSessionBroker>()

  /** 目录缓存按账号分桶（key = 当前账号 id / accountKey），防止多号切换时串目录。 */
  private readonly catalogCacheByBucket = new Map<string, { models: QwenworkCatalogModel[]; expiresAt: number }>()
  private readonly catalogInflightByBucket = new Map<string, Promise<QwenworkCatalogModel[]>>()

  constructor(options: QwenworkAdapterOptions) {
    super()
    if (typeof options.getAccessToken !== 'function' && typeof options.resolveCredential !== 'function') {
      throw new Error('QwenworkAdapter: 必须提供 getAccessToken 或 resolveCredential 至少一个')
    }
    this.options = options
    this.product = options.product ?? QWENWORK
    this.getAccessToken = options.getAccessToken
    this.externalBroker = options.broker
    this.fetchImpl = options.fetchImpl
    this.accountKey = options.accountKey ?? 'default'
    this.endpoint = options.endpoint ?? this.product.gatewayBaseUrl
    this.readImage = options.readImage
    this.skeletonCatalog = createModelCatalog(
      { accountPool: options.accountPool },
      {
        product: this.product,
        loadCatalog: async () => (await this.loadCatalog()).map((m) => this.toSharedCatalogEntry(m)),
        syncCatalog: () => {
          const hit = this.catalogCacheByBucket.get(this.catalogReadBucket())
          return hit !== undefined && hit.models.length > 0
            ? hit.models.map((m) => this.toSharedCatalogEntry(m))
            : (this.product.fallbackModels ?? []).map((m) => ({
              id: m.id,
              name: m.name ?? m.id,
              bareName: m.name ?? m.id,
              inputModalities: m.supportsImage ? ['text', 'image'] : ['text'],
              ...(m.supportsReasoning ? { reasoning: { efforts: DEFAULT_REASONING_EFFORTS.map((id) => ({ id: ReasoningEffortId(id), name: EFFORT_NAMES[id] ?? id })), defaultEffort: ReasoningEffortId('high') } } : {}),
            } as CatalogEntry))
        },
        unknownModelInputModalities: () => ['text'],
      },
    )
  }

  private toSharedCatalogEntry(m: QwenworkCatalogModel): CatalogEntry {
    return {
      id: m.id,
      name: m.displayName || m.id,
      bareName: m.displayName || m.id,
      inputModalities: [...m.inputModalities],
      contextWindow: m.contextWindow,
      ...(m.supportsReasoning ? { reasoning: { efforts: DEFAULT_REASONING_EFFORTS.map((id) => ({ id: ReasoningEffortId(id), name: EFFORT_NAMES[id] ?? id })), defaultEffort: ReasoningEffortId('high') } } : {}),
    }
  }

  override providerInfo(_provider: string): LlmProviderInfo {
    return { id: this.product.id, name: this.product.displayName }
  }
  /** 面板与 modelAdapters 用的同步全量目录快照（不套用户黑名单，不发网络请求）。 */
  listAllModels(): Array<{ id: string; name: string; description?: string }> {
    const hit = this.catalogCacheByBucket.get(this.catalogReadBucket())
    if (hit !== undefined && hit.models.length > 0) {
      return hit.models.map((m) => ({ id: m.id, name: m.displayName }))
    }
    return (this.product.fallbackModels ?? []).map((m) => ({ id: m.id, name: m.name ?? m.id }))
  }

  /**
   * 删号回收：清掉该账号在适配器四个缓存 Map 中的条目，防止已删账号的 token/broker/目录长期滞留。
   * 幂等；不存在的键直接忽略。
   */
  evictAccount(accountId: string): void {
    if (accountId === '') return
    this.currentTokens.delete(accountId)
    this.accountBrokers.delete(accountId)
    this.catalogCacheByBucket.delete(accountId)
    this.catalogInflightByBucket.delete(accountId)
    // 清理指向该账号目录桶的桥接占位（activeBucket ≠ bucket 时桥接占位挂在 activeBucket 键下），
    // 否则 evict 后的新 loadCatalog 会命中残留桥接占位而复用 evict 前的旧在飞结果。
    for (const [bridgeKey, targetBucket] of [...this.catalogBridgeByActive.entries()]) {
      if (bridgeKey === accountId || targetBucket === accountId) {
        this.catalogInflightByBucket.delete(bridgeKey)
        this.catalogBridgeByActive.delete(bridgeKey)
      }
    }
    if (this.lastLoadedCatalogBucket === accountId) this.lastLoadedCatalogBucket = undefined
    this.markBucketEvicted(accountId)
  }

  /** 桥接映射：activeBucket（如 currentAccountId 为空时的 'default' 桶）→ token 所属真实账号桶。 */
  private readonly catalogBridgeByActive = new Map<string, string>()
  /** 桥接占位 Promise 创建时的 evict 全局序号：若之后发生过 evict，则新调用不得复用该跨窗口占位。 */
  private readonly catalogPlaceholderSeq = new WeakMap<Promise<QwenworkCatalogModel[]>, number>()
  private lastLoadedCatalogBucket: string | undefined

  /**
   * 同步目录读取（listAllModels / syncCatalog）使用的桶：
   * - 当前有显式活跃账号（catalogBucket() ≠ accountKey）或本桶已有缓存时读当前桶，绝不跨账号串目录（B-L2 语义）；
   * - 无显式活跃账号（回落 accountKey='default'）且本桶无缓存时，跟随桥接/最近一次加载的真实账号桶，
   *   避免 loadCatalog 写进 'acc-A' 而同步快照读 'default' 拿不到刚拉到的模型。
   */
  private catalogReadBucket(): string {
    const current = this.catalogBucket()
    if (current !== this.accountKey || this.catalogCacheByBucket.has(current)) return current
    const bridged = this.catalogBridgeByActive.get(current)
    if (bridged !== undefined && this.catalogCacheByBucket.has(bridged)) return bridged
    if (this.lastLoadedCatalogBucket !== undefined && this.catalogCacheByBucket.has(this.lastLoadedCatalogBucket)) {
      return this.lastLoadedCatalogBucket
    }
    return current
  }

  /** 记录一次目录桶回收（递增全局序号并落该桶的最近序号）。 */
  private markBucketEvicted(accountId: string): void {
    this.catalogEvictSeq += 1
    this.catalogEvictedSeqByBucket.set(accountId, this.catalogEvictSeq)
  }

  /** 单凭据 broker 的 host token 读取器：优先当前已写入的 T1，其次 getAccessToken。 */
  private async singleHostToken(): Promise<{ token: string; accountKey: string; endpoint: string }> {
    if (this.getAccessToken !== undefined) {
      const token = await this.getAccessToken()
      this.currentTokens.set(this.accountKey, token)
      return { token, accountKey: this.accountKey, endpoint: this.endpoint }
    }
    const cached = this.currentTokens.get(this.accountKey)
    if (cached !== undefined) return { token: cached, accountKey: this.accountKey, endpoint: this.endpoint }
    throw new LlmError(`${this.product.id}: 缺少可用 T1 access token`, 'AUTH')
  }

  private getBroker(accountKey: string, poolMode: boolean, tokenProvider?: () => Promise<string>): QwenworkMaasSessionBroker {
    if (!poolMode && this.externalBroker !== undefined) return this.externalBroker
    const key = poolMode ? accountKey : (this.options.accountIdOverride || this.accountKey)
    const existing = this.accountBrokers.get(key)
    if (existing !== undefined) return existing
    const fetcher = this.fetchForAccount(key)
    const broker = new QwenworkMaasSessionBroker({
      product: this.product,
      fetchImpl: fetcher,
      getHostToken: async () => {
        if (poolMode) {
          const token = tokenProvider !== undefined ? await tokenProvider() : this.currentTokens.get(key)
          if (token === undefined || token === '') {
            throw new LlmError(`${this.product.id}: 账号 ${key} 缺少 T1 access token`, 'AUTH')
          }
          this.currentTokens.set(key, token)
          return { token, accountKey: key, endpoint: this.endpoint }
        }
        return this.singleHostToken()
      },
      ...(this.options.refresh !== undefined
        ? {
            onHostAuthFailure: async (failedHost: { token: string; accountKey: string; endpoint: string }): Promise<boolean> => {
              try {
                await this.options.refresh!({ access_token: failedHost.token, refresh_token: '' } as QwenworkCredential)
                let nextToken: string | undefined
                if (poolMode) {
                  // 池模式：refresh 已按 failedHost.token 精确刷新对应账号，但 stream 的 tokenProvider
                  // 只读 currentTokens（未重新解析）；必须按**同一账号 id** 重读新 T1 并写回，
                  // 绝不调全局 resolveCredential 取别的账号 token。
                  const pool = this.options.accountPool
                  const reader = pool !== undefined && typeof (pool as { resolveCredentialForAccount?: unknown }).resolveCredentialForAccount === 'function'
                    ? (pool as unknown as { resolveCredentialForAccount: (id: string) => Promise<{ access_token?: unknown } | undefined> }).resolveCredentialForAccount
                    : undefined
                  if (reader !== undefined) {
                    try {
                      const refreshed = await reader.call(pool, key)
                      if (typeof refreshed?.access_token === 'string' && refreshed.access_token !== '') {
                        nextToken = refreshed.access_token
                        this.currentTokens.set(key, nextToken)
                      }
                    } catch { /* 读取失败按旧 token 处理 */ }
                  }
                  if (nextToken === undefined) {
                    nextToken = tokenProvider !== undefined ? await tokenProvider() : this.currentTokens.get(key)
                  }
                } else if (this.getAccessToken !== undefined) {
                  nextToken = await this.getAccessToken()
                  if (nextToken !== undefined && nextToken !== '') this.currentTokens.set(this.accountKey, nextToken)
                } else {
                  nextToken = this.currentTokens.get(key)
                }
                return typeof nextToken === 'string' && nextToken !== '' && nextToken !== failedHost.token
              } catch {
                return false
              }
            },
          }
        : {}),
    })
    this.accountBrokers.set(key, broker)
    return broker
  }

  /** 解析请求 fetcher：fetchImpl 优先，其次 fetchFor(accountId)，最后渠道隔离连接池。 */
  private fetchForAccount(accountId: string): typeof fetch {
    if (this.fetchImpl !== undefined) return this.fetchImpl
    // 显式指定了 accountIdOverride 时，accountId 就是该账号的 id（哪怕恰好叫 default），
    // 不可按「值等于默认 accountKey」推断归零成渠道级；仅当未显式指定目标账号、
    // 且 accountId 只是默认 accountKey 时才归零为渠道共享池。
    const explicit = this.options.accountIdOverride !== undefined
    const effectiveAccountId = !explicit && accountId === this.accountKey && this.options.accountKey === undefined ? '' : accountId
    if (this.options.fetchFor !== undefined) {
      const custom = this.options.fetchFor(effectiveAccountId)
      if (custom !== undefined) return custom
    }
    return getChannelFetcher(this.product.id, effectiveAccountId)
  }

  /** 当前目录分桶键：账号 id 优先，否则 accountKey。 */
  private catalogBucket(): string {
    const candidate = this.options.accountIdOverride ?? this.options.currentAccountId?.() ?? this.accountKey
    // 空 activeAccountId 不混用空桶，回落到实例 accountKey（匿名/默认分桶隔离）。
    return candidate !== '' ? candidate : this.accountKey
  }

  private fallbackCatalogModels(): QwenworkCatalogModel[] {
    return this.product.fallbackModels.map((model) => ({
      id: model.id,
      displayName: model.name,
      protocol: model.protocol,
      contextWindow: model.contextWindow ?? 200_000,
      inputModalities: model.supportsImage === true ? (['text', 'image'] as const) : (['text'] as const),
      supportsReasoning: model.supportsReasoning === true,
      ...(model.rateMultiplier !== undefined ? { rateMultiplier: model.rateMultiplier } : {}),
    }))
  }

  /** 全局 evict 序号：每次 evictAccount 递增；目录任务在同步入口记录起点，写回前比对序号。 */
  private catalogEvictSeq = 0
  /** 每个被 evict 的目录桶最近一次 evict 的序号（按 accountId 一条，账号数有限，不会无界增长）。 */
  private readonly catalogEvictedSeqByBucket = new Map<string, number>()

  private async loadCatalog(signal?: AbortSignal): Promise<QwenworkCatalogModel[]> {
    // 1) 先看读取桶是否已有新鲜缓存（无显式活跃账号时读桶与桥接/最近真实桶对齐，不触发 getAccessToken）。
    const activeBucket = this.catalogBucket()
    const readBucket = this.catalogReadBucket()
    const activeCached = this.catalogCacheByBucket.get(readBucket)
    if (activeCached !== undefined && Date.now() < activeCached.expiresAt) {
      return Promise.resolve(activeCached.models)
    }

    // 2) 以 activeBucket 同步占位去重：resolveCatalogAccess() 是异步的（含 await），
    //    在它之前若没有 inflight 占位，并发首调会各自建 task 并重复发目录请求。
    const placeholder = this.catalogInflightByBucket.get(activeBucket)
    // 复用桥接占位的前提：占位创建后全局没有发生过 evictAccount（否则占位可能属于刚被回收的账号）。
    if (placeholder !== undefined && (this.catalogPlaceholderSeq.get(placeholder) ?? this.catalogEvictSeq) === this.catalogEvictSeq) {
      return placeholder
    }
    // 同步入口记录 evict 序号起点：覆盖 resolveCatalogAccess 窗口内的 evict（否则快照晚于 evict 会漏判）。
    const seqAtStart = this.catalogEvictSeq

    let ownPlaceholder!: Promise<QwenworkCatalogModel[]>
    ownPlaceholder = (async (): Promise<QwenworkCatalogModel[]> => {
      // 先确定 token 及其所属账号，再以该账号作为目录桶键：A 账号禁用而 getAccessToken 回落到
      // 启用账号 B 时，B 的目录绝不能写进 A 的桶（否则多账号切换串目录）。
      let access: { token: string; accountId: string } | undefined
      try {
        access = await this.resolveCatalogAccess()
      } catch {
        access = undefined
      }
      const bucket = access !== undefined ? access.accountId : this.catalogBucket()
      // 同步登记桥接关系并记录最近真实加载桶；在飞占位统一交给 runCatalogLoad 管理清理。
      if (bucket !== activeBucket) {
        this.catalogBridgeByActive.set(activeBucket, bucket)
      }
      this.lastLoadedCatalogBucket = bucket
      // 并发第二调若已在 bucket 上建了真实 task，复用之（但起点之后被 evict 过的旧任务不复用）。
      return this.runCatalogLoad(bucket, access, signal, ownPlaceholder, seqAtStart, activeBucket)
    })()

    this.catalogPlaceholderSeq.set(ownPlaceholder, seqAtStart)
    this.catalogInflightByBucket.set(activeBucket, ownPlaceholder)
    void ownPlaceholder.finally(() => {
      if (this.catalogInflightByBucket.get(activeBucket) === ownPlaceholder) this.catalogInflightByBucket.delete(activeBucket)
    }).catch(() => {})
    return ownPlaceholder
  }

  private async runCatalogLoad(
    bucket: string,
    access: { token: string; accountId: string } | undefined,
    signal: AbortSignal | undefined,
    ownPlaceholder: Promise<QwenworkCatalogModel[]>,
    seqAtStart: number,
    activeBucket: string,
  ): Promise<QwenworkCatalogModel[]> {
    // 起点之后被 evict 过的旧任务：不复用旧缓存/旧 inflight、且绝不把结果写回缓存（写回始终比对原始 seqAtStart），
    // 避免 evict 前在飞的 l1 污染 evict 后的缓存；新发起的 l2（seqAtStart >= evict 序号）正常读写。
    const evictedBeforeStart = this.catalogBucketEvictedSince(bucket, seqAtStart)
    const cached = this.catalogCacheByBucket.get(bucket)
    if (!evictedBeforeStart && cached !== undefined && Date.now() < cached.expiresAt) return cached.models

    // 排除自己刚登记的占位 Promise（bucket === activeBucket 时会在本 Map 里看到自己，
    // 若错把它当既有 inflight 返回就会自我等待死锁）。
    const existing = this.catalogInflightByBucket.get(bucket)
    if (!evictedBeforeStart && existing !== undefined && existing !== ownPlaceholder
        && (this.catalogPlaceholderSeq.get(existing) ?? this.catalogEvictSeq) === this.catalogEvictSeq) {
      return existing
    }

    const task = (async (): Promise<QwenworkCatalogModel[]> => {
      let externallyAborted = false
      try {
        const token = access?.token
        if (token !== undefined && token !== '') {
          const credential: QwenworkCredential = {
            access_token: token,
            refresh_token: '',
            expires_at: Date.now() + CATALOG_TTL_MS,
            client_id: this.product.clientId,
            redirect_uri: this.product.redirectUri,
            site: this.product.site,
          }
          // 目录抓取同样归属 token 的实际账号（与 bucket 同源）。
          const fetcher = this.fetchForAccount(access !== undefined ? access.accountId : bucket)
          // 目录拉取独立超时保护（默认 8s，按 Spec T3.1），防止网关挂起阻塞首 token；外部 signal 一并尊重。
          // 用显式 setTimeout（而非 AbortSignal.timeout）以便测试假定时器可推进、且超时后必定清理。
          const timeoutController = new AbortController()
          const timeoutTimer = setTimeout(() => timeoutController.abort(new Error('catalog fetch timeout')), CATALOG_FETCH_TIMEOUT_MS)
          const combinedSignal = signal !== undefined ? AbortSignal.any([signal, timeoutController.signal]) : timeoutController.signal
          let remote: QwenworkCatalogModel[]
          try {
            remote = await fetchQwenworkCatalog(this.product, credential, fetcher, combinedSignal)
          } finally {
            clearTimeout(timeoutTimer)
          }
          if (remote.length > 0) {
            if (evictedBeforeStart || this.catalogBucketEvictedSince(bucket, seqAtStart)) return remote
            this.catalogCacheByBucket.set(bucket, { models: remote, expiresAt: Date.now() + CATALOG_TTL_MS })
            try { this.options.onCatalogLoaded?.() } catch { /* 通知失败不影响目录 */ }
            return remote
          }
        }
      } catch {
        externallyAborted = signal?.aborted === true
        // 拉目录失败不阻断推理，落入离线兜底目录
      }
      const fallback = this.fallbackCatalogModels()
      // 失败/空列表写 30s 短负缓存（外部主动取消不写），且不广播 onCatalogLoaded 避免前端误刷离线兜底。
      if (!evictedBeforeStart && !externallyAborted && !this.catalogBucketEvictedSince(bucket, seqAtStart)) {
        this.catalogCacheByBucket.set(bucket, { models: fallback, expiresAt: Date.now() + CATALOG_NEGATIVE_CACHE_TTL_MS })
      }
      return fallback
    })()

    this.catalogPlaceholderSeq.set(task, seqAtStart)
    this.catalogInflightByBucket.set(bucket, task)
    void task.finally(() => {
      if (this.catalogInflightByBucket.get(bucket) === task) this.catalogInflightByBucket.delete(bucket)
    }).catch(() => {})
    return task.finally(() => {
      // 同步清理桥接键上仍指向本次调用的占位（ownPlaceholder 的清理在 loadCatalog 侧也有，双保险幂等）。
      if (activeBucket !== bucket && this.catalogInflightByBucket.get(activeBucket) === ownPlaceholder) {
        this.catalogInflightByBucket.delete(activeBucket)
      }
    })
  }

  /** 该桶在序号 seqAtStart 之后是否被 evictAccount 回收过（只阻止被回收那次在飞任务写回，不永久禁用桶）。 */
  private catalogBucketEvictedSince(accountId: string, seqAtStart: number): boolean {
    return (this.catalogEvictedSeqByBucket.get(accountId) ?? 0) > seqAtStart
  }

  /** 解析目录 T1 及其所属账号：用于决定目录桶与隔离 fetcher，避免「bucket=active、token=另一账号」错配。 */
  private async resolveCatalogAccess(): Promise<{ token: string; accountId: string } | undefined> {
    const t = await this.getAccessToken?.()
    if (t) {
      return { token: t, accountId: await this.resolveTokenAccountId(t) }
    }
    // 池/resolveCredential 模式下不为了拉目录额外触发选号副作用，复用已缓存 T1 或回退离线目录。
    const cached = this.currentTokens.get(this.accountKey)
    if (cached !== undefined) return { token: cached, accountId: this.accountKey }
    const overrideId = this.options.accountIdOverride ?? this.options.currentAccountId?.()
    if (overrideId !== undefined && this.currentTokens.has(overrideId)) {
      return { token: this.currentTokens.get(overrideId) as string, accountId: overrideId }
    }
    return undefined
  }

  /** 反查给定 T1 所属的账号 id；反查不可用或失败时回退当前目录桶。 */
  private async resolveTokenAccountId(token: string): Promise<string> {
    const override = this.options.accountIdOverride
    if (override !== undefined && override !== '') return override
    const pool = this.options.accountPool
    if (pool !== undefined && typeof pool.findAccountIdByCredential === 'function') {
      try {
        const found = await pool.findAccountIdByCredential(this.product.id, token)
        if (typeof found === 'string' && found !== '') return found
      } catch { /* 反查失败回退既有桶推导 */ }
    }
    return this.catalogBucket()
  }

  private toCatalogEntryView(model: QwenworkCatalogModel): CatalogEntryView {
    return {
      id: model.id,
      name: model.displayName,
      protocol: model.protocol,
      supportsImage: model.inputModalities.includes('image'),
      supportsReasoning: model.supportsReasoning,
      contextWindow: model.contextWindow,
    }
  }

  private fallbackView(modelId: string): CatalogEntryView | undefined {
    const model = this.product.fallbackModels.find((m) => m.id === modelId)
    if (!model) return undefined
    return {
      id: model.id,
      name: model.name,
      protocol: model.protocol,
      supportsImage: model.supportsImage === true,
      supportsReasoning: model.supportsReasoning === true,
      contextWindow: model.contextWindow,
    }
  }

  private async resolveCatalogView(modelId: string, signal?: AbortSignal): Promise<CatalogEntryView | undefined> {
    const catalog = await this.loadCatalog(signal)
    const found = catalog.find((m) => m.id === modelId)
    if (found) return this.toCatalogEntryView(found)
    return this.fallbackView(modelId)
  }

  override async listModels(_provider: string): Promise<readonly LlmModelInfo[]> {
    return await this.skeletonCatalog.listModels(_provider)
  }

  override async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    if (signal === undefined || !signal.aborted) {
      await this.loadCatalog(signal).catch(() => undefined)
    }
    return this.skeletonCatalog.resolveModel(provider, model)
  }

  /**
   * 递归把消息里的 attachment 图片块解析为带 dataUrl 的内联块，并收集 attachmentId → dataUrl 映射
   * （供 serializeMessages 把工具结果内图片 flush 到后续 user 消息）。
   */
  private async resolveImageBlocks(
    options: GenerateOptions,
    imageUrls: Map<string, string>,
  ): Promise<GenerateOptions['messages']> {
    const resolveBlock = async (raw: unknown): Promise<unknown> => {
      if (typeof raw !== 'object' || raw === null) return raw
      const block = raw as Record<string, unknown>
      if (block['type'] === 'tool-result' && Array.isArray(block['content'])) {
        return { ...block, content: await Promise.all(block['content'].map(resolveBlock)) }
      }
      if (block['type'] !== 'image') return raw
      if (block['offloaded'] === true) return raw

      const existing = extractInlineDataUrl(block)
      const attachmentId = typeof (block['attachment'] as { attachmentId?: unknown } | undefined)?.attachmentId === 'string'
        ? String((block['attachment'] as { attachmentId: unknown }).attachmentId)
        : undefined

      if (attachmentId !== undefined && imageUrls.has(attachmentId)) {
        const cached = imageUrls.get(attachmentId) as string
        return { ...block, dataUrl: cached, url: cached }
      }

      if (block['attachment'] !== undefined && existing === undefined) {
        if (!this.readImage) throw new LlmError(`${this.product.id}: 图片输入需要附件服务（未提供 readImage）`, 'UNSUPPORTED_CONTENT')
        let stored: { data: Uint8Array; mediaType: string } | undefined
        try {
          stored = await this.readImage(block['attachment'])
        } catch (error) {
          throw new LlmError(`${this.product.id}: 图片附件读取失败`, 'UNSUPPORTED_CONTENT', { cause: error })
        }
        if (stored === undefined || stored.data.byteLength === 0) {
          throw new LlmError(`${this.product.id}: 图片附件读取不到内容`, 'UNSUPPORTED_CONTENT')
        }
        const dataUrl = `data:${stored.mediaType};base64,${Buffer.from(stored.data).toString('base64')}`
        const id = attachmentId ?? synthesizeImageId(imageUrls)
        imageUrls.set(id, dataUrl)
        const attachment = isPlainRecord(block['attachment'])
          ? { ...block['attachment'], attachmentId: id }
          : { attachmentId: id }
        return { ...block, dataUrl, url: dataUrl, attachment }
      }

      if (existing !== undefined) {
        // serializeMessages/userContentParts 只认 attachment.attachmentId 查 imageUrls；
        // 直接内联 dataUrl/url/data 的图片块没有 attachmentId 时补一个合成 id，保证后续协议序列化不丢图。
        const id = attachmentId ?? synthesizeImageId(imageUrls)
        imageUrls.set(id, existing)
        const attachment = isPlainRecord(block['attachment'])
          ? { ...block['attachment'], attachmentId: id }
          : { attachmentId: id }
        return { ...block, dataUrl: existing, url: existing, attachment }
      }
      return raw
    }

    return Promise.all(options.messages.map(async (message) => ({
      ...message,
      content: Array.isArray(message.content)
        ? await Promise.all(message.content.map(resolveBlock))
        : typeof message.content === 'string'
          ? message.content
          : message.content,
    }))) as Promise<GenerateOptions['messages']>
  }

  /** 收集一条消息自身的所有内联图片 dataUrl（递归 tool-result 内图片，过滤 offloaded 占位图）。 */
  private collectOwnImageUrls(content: unknown, into: string[] = []): string[] {
    if (!Array.isArray(content)) return into
    for (const raw of content) {
      if (typeof raw !== 'object' || raw === null) continue
      const block = raw as Record<string, unknown>
      if (block['type'] === 'image') {
        const url = extractInlineDataUrl(block)
        if (url !== undefined && !into.includes(url)) into.push(url)
      } else if (block['type'] === 'tool-result' && Array.isArray(block['content'])) {
        this.collectOwnImageUrls(block['content'], into)
      }
    }
    return into
  }

  /**
   * Anthropic body：system + developer 全提为顶层 system（含 options.system）；
   * system 里的图片块转为 Anthropic image block 并入首条 user 消息，绝不静默丢弃。
   */
  private buildAnthropicBody(
    options: GenerateOptions,
    modelId: string,
    resolvedMessages: GenerateOptions['messages'],
    imageUrls: Map<string, string>,
  ): Record<string, unknown> {
    const systemTexts: string[] = []
    if (typeof options.system === 'string' && options.system.trim() !== '') systemTexts.push(options.system)
    else if (Array.isArray(options.system)) {
      const t = contentToText(options.system)
      if (t !== '') systemTexts.push(t)
    }
    const nonSystem: GenerateOptions['messages'] = []
    const systemImages: Array<Record<string, unknown>> = []

    for (const m of resolvedMessages) {
      if (m.role === 'system' || m.role === 'developer') {
        const t = Array.isArray(m.content) ? contentToText(m.content as never) : String(m.content ?? '')
        if (t !== '') systemTexts.push(t)
        if (Array.isArray(m.content)) {
          for (const u of this.collectOwnImageUrls(m.content)) {
            const img = toAnthropicImageBlock(u)
            if (img !== undefined) systemImages.push(img)
          }
        }
      } else {
        nonSystem.push(m)
      }
    }

    // serializeMessages 借助 imageUrls 把 tool-result 内嵌图片 flush 到后续 user 消息；
    // toAnthropicMessages 再把 image_url 分支转成 Anthropic image block。
    const wire = serializeMessages(nonSystem as never, imageUrls)
    const anthroMessages = toAnthropicMessages(wire)

    // 仅处理 system/developer 消息里收集到的图片：并入首条 user（无 user 时新起一条），不静默丢弃。
    if (systemImages.length > 0) {
      const firstUserIdx = anthroMessages.findIndex((m) => m.role === 'user')
      if (firstUserIdx === -1) {
        anthroMessages.unshift({ role: 'user', content: systemImages as never })
      } else {
        const target = anthroMessages[firstUserIdx]!
        const parts: Array<Record<string, unknown>> = typeof target.content === 'string'
          ? (target.content.length > 0 ? [{ type: 'text', text: target.content }] : [])
          : (target.content as unknown as Array<Record<string, unknown>>)
        target.content = [...parts, ...systemImages] as never
      }
    }

    const body: Record<string, unknown> = {
      model: modelId,
      max_tokens: options.maxTokens ?? DEFAULT_ANTHROPIC_MAX_TOKENS,
      messages: anthroMessages,
      stream: true,
    }
    if (systemTexts.length > 0) body['system'] = systemTexts.join('\n\n')
    if (Array.isArray(options.tools) && options.tools.length > 0) {
      const tools = toAnthropicTools(options.tools)
      if (tools.length > 0) body['tools'] = tools
    }
    if (options.temperature !== undefined) body['temperature'] = options.temperature
    if (Array.isArray(options.stop) && options.stop.length > 0) body['stop_sequences'] = options.stop
    return body
  }

  private async buildProtocolRequest(
    protocol: QwenworkProtocol,
    options: GenerateOptions,
    resolvedMessages: GenerateOptions['messages'],
    imageUrls: Map<string, string>,
  ): Promise<{ urlPath: string; body: Record<string, unknown>; anthropic: boolean }> {
    const modelId = options.model
    const sub = { ...options, messages: resolvedMessages } as GenerateOptions
    switch (protocol) {
      case 'anthropic/messages':
        return { urlPath: '/v1/messages', body: this.buildAnthropicBody(options, modelId, resolvedMessages, imageUrls), anthropic: true }
      case 'openai/responses':
        return { urlPath: '/v1/responses', body: buildQwenworkResponsesBody(sub, modelId, { stream: true }), anthropic: false }
      case 'gemini':
        return { urlPath: geminiStreamPath(), body: buildQwenworkGeminiBody(sub, modelId), anthropic: false }
      case 'openai/chat-completions':
      default: {
        const body: Record<string, unknown> = {
          model: modelId,
          messages: serializeMessages((typeof options.system === 'string' && options.system !== '' ? [{ role: 'system', content: [{ type: 'text', text: options.system }] }] : []).concat(resolvedMessages as never[]) as never, imageUrls),
          stream: true,
          max_tokens: options.maxTokens ?? DEFAULT_OPENAI_MAX_TOKENS,
        }
        if (options.temperature !== undefined) body['temperature'] = options.temperature
        if (Array.isArray(options.stop) && options.stop.length > 0) body['stop'] = options.stop
        if (options.reasoningEffort !== undefined) body['reasoning_effort'] = options.reasoningEffort
        if (Array.isArray(options.tools) && options.tools.length > 0) {
          body['tools'] = options.tools.map((tool) => ({
            type: 'function',
            function: { name: tool.name, description: tool.description, parameters: tool.parameters },
          }))
        }
        return { urlPath: '/v1/chat/completions', body, anthropic: false }
      }
    }
  }

  private async consumeProtocol(
    protocol: QwenworkProtocol,
    response: Response,
    options: GenerateOptions,
    modelId: string,
  ): Promise<AsyncIterable<StreamChunk>> {
    const label = this.product.id
    if (protocol === 'anthropic/messages') {
      if (response.body === null) {
        throw new LlmError(`${label}: Anthropic 响应缺少响应体`, 'EMPTY_RESPONSE')
      }
      return consumeAnthropicSse(response.body, { label, model: modelId, signal: options.signal, idleTimeoutMs: OPENAI_TIMEOUT_MS })
    }
    if (protocol === 'openai/responses') {
      return consumeQwenworkResponsesSse(response, { signal: options.signal, label, idleTimeoutMs: OPENAI_TIMEOUT_MS })
    }
    if (protocol === 'gemini') {
      return consumeQwenworkGeminiSse(response, { signal: options.signal, label, idleTimeoutMs: OPENAI_TIMEOUT_MS })
    }
    return consumeOpenAiSse(response, { signal: options.signal }, { label, firstTokenTimeoutMs: OPENAI_TIMEOUT_MS, chunkTimeoutMs: OPENAI_TIMEOUT_MS })
  }

  /**
   * 单次尝试（不向外 yield，只在内部先拉首块以判断首帧是否抛错）。
   * 返回已成功拿到首块迭代结果的可继续迭代器；或抛出分类错误。
   */
  private async attemptOnce(params: {
    protocol: QwenworkProtocol
    modelId: string
    sessionId: string | undefined
    options: GenerateOptions
    body: Record<string, unknown>
    urlPath: string
    anthropic: boolean
    broker: QwenworkMaasSessionBroker
    fetcher: typeof fetch
    poolMode: boolean
    activeAccountId: string
    allowRefresh: boolean
  }): Promise<{ iterator: AsyncIterator<StreamChunk>; first: IteratorResult<StreamChunk>; session: MaasSessionCredential }> {
    const { broker, sessionId, fetcher } = params
    const signal = params.options.signal
    let session: MaasSessionCredential
    try {
      session = await broker.resolve(sessionId, signal)
    } catch (error) {
      // T1 刷新/换票在进入首帧前就失败：归类为 auth 供池模式轮换，或直接抛标准 AUTH 错误（单凭据）。
      if (classifyStreamError(error) === 'auth') {
        const msg = error instanceof Error ? error.message : String(error)
        throw new ClassifiedHttpError(`${this.product.id}: ${msg}`, 'auth', extractStatus(error, 'auth'), 'AUTH', { cause: error })
      }
      throw error
    }
    let t2Used = session.accessToken

    const doFetch = (): Promise<Response> => fetcher(`${session.baseUrl}${params.urlPath}`, {
      method: 'POST',
      headers: maasRequestHeaders({
        token: t2Used,
        sessionId: session.sessionId,
        userAgent: this.product.userAgent,
        ...(params.anthropic ? { anthropicVersion: ANTHROPIC_VERSION } : {}),
      }),
      body: JSON.stringify(params.body),
      signal: params.options.signal,
    })

    let response = await doFetch()

    // 内层单账号 401 自愈：同账号 invalidate 重铸 T2 一次（可附带一次 refresh），不跨号。
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel().catch(() => {})
      broker.invalidate(sessionId, t2Used)
      if (params.allowRefresh && this.options.refresh !== undefined && !params.poolMode) {
        try {
          const cred = this.options.resolveCredential !== undefined
            ? await this.options.resolveCredential(params.modelId, sessionId)
            : undefined
          await this.options.refresh(cred)
          if (!params.poolMode) this.currentTokens.delete(this.accountKey)
        } catch { /* refresh 失败继续重 resolve */ }
      }
      try {
        session = await broker.resolve(sessionId, signal)
      } catch (error) {
        if (this.options.refresh !== undefined) {
          try {
            if (params.poolMode) throw new Error('pool-mode T2 re-mint failed')
            const cred = this.options.resolveCredential !== undefined ? await this.options.resolveCredential(params.modelId, sessionId) : undefined
            await this.options.refresh(cred)
            const accountKey = params.poolMode && params.activeAccountId !== '' ? params.activeAccountId : this.accountKey
            this.currentTokens.delete(accountKey)
            session = await broker.resolve(sessionId, signal)
          } catch (retryErr) {
            throw new ClassifiedHttpError(`${this.product.id}: T2 会话重铸失败 (${retryErr instanceof Error ? retryErr.message : String(retryErr)})`, 'auth', 401, 'AUTH')
          }
        } else {
          throw new ClassifiedHttpError(`${this.product.id}: T2 会话重铸失败 (${error instanceof Error ? error.message : String(error)})`, 'auth', 401, 'AUTH')
        }
      }
      t2Used = session.accessToken
      response = await doFetch()
    }

    if (!response.ok) {
      const text = await response.text().catch(() => '')
      const failureClass = classifyHttpFailure(response.status, text)
      const detail = errorDetail(text) || text.slice(0, 300) || response.statusText || '请求失败'
      // 统一走分类器：context_exceeded 由 codeForFailure 映射为 CONTEXT_WINDOW_EXCEEDED，
      // 其余（auth/rate/quota/other）按类别映射。
      const code = codeForFailure(failureClass, response.status)
      const retryAfterMs = retryAfterMsFromResponse(response.headers)
      throw new ClassifiedHttpError(`${this.product.id} MaaS 请求失败 (${response.status}): ${detail}`, failureClass, response.status, code, {
        ...(retryAfterMs !== undefined ? { providerRetryAfterMs: retryAfterMs } : {}),
      })
    }

    const iterable = await this.consumeProtocol(params.protocol, response, params.options, params.modelId)
    const iterator = iterable[Symbol.asyncIterator]()
    let first: IteratorResult<StreamChunk>
    try {
      // 首块预拉：若首帧之前消费器就抛 AUTH/RATE_LIMIT/QUOTA，此时未向外 yield 任何 chunk，可安全换号。
      first = await iterator.next()
    } catch (error) {
      // 非 2xx 预检异常或流内首帧错误：统一走分类器重包（context_exceeded 也由分类器给出）。
      throw repackageStreamError(error, this.product.id)
    }
    return { iterator, first, session }
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const modelId = options.model
    const sessionUuid = normalizeDesktopSessionUuid(options.sessionId)

    // 拉目录确定协议与图片能力（失败回退兜底）。目录 token 由 loadCatalog 内部按需解析，
    // 不再在每流开头无条件多调一次 getAccessToken（并写入错误的 accountKey 键）。
    const view = await this.resolveCatalogView(modelId, options.signal)
    const protocol = view?.protocol ?? 'openai/chat-completions'

    // 预扫是否有图片块（attachment / dataUrl / url / data / tool-result 内嵌图）。
    const hasImageBlocks = (content: unknown): boolean => {
      if (!Array.isArray(content)) return false
      for (const raw of content) {
        if (typeof raw !== 'object' || raw === null) continue
        const b = raw as Record<string, unknown>
        if (b['type'] === 'image' && b['offloaded'] !== true) return true
        if (b['type'] === 'tool-result' && hasImageBlocks(b['content'])) return true
      }
      return false
    }
    const hasImages = options.messages.some((m) => hasImageBlocks(m.content))
    const supportsImage = view?.supportsImage ?? false
    if (hasImages && !supportsImage) {
      throw new LlmError(`${this.product.id}: 模型 ${modelId} 不支持图片输入`, 'UNSUPPORTED_CONTENT')
    }

    // 图片预处理只在 supportsImage 模型执行，解析失败直接抛 UNSUPPORTED_CONTENT（不发请求）。
    const imageUrls = new Map<string, string>()
    const resolvedMessages = hasImages
      ? await this.resolveImageBlocks(options, imageUrls)
      : options.messages

    const { urlPath, body, anthropic } = await this.buildProtocolRequest(protocol, options, resolvedMessages, imageUrls)

    // 池轮换条件：同时配置 accountPool 与 resolveCredential，且非固定探测凭据（accountIdOverride 非空字符串视为固定探测锁号）。
    const accountPool = this.options.accountPool
    const canRotate = accountPool !== undefined
      && this.options.resolveCredential !== undefined
      && !(typeof this.options.accountIdOverride === 'string' && this.options.accountIdOverride !== '')

    const tried = new Set<string>()
    let activeAccountId = this.options.accountIdOverride ?? this.accountKey
    let currentCred: QwenworkCredential | undefined
    if (this.options.resolveCredential !== undefined) {
      currentCred = await this.options.resolveCredential(modelId, options.sessionId)
    }
    if (currentCred !== undefined) {
      if (canRotate && accountPool !== undefined && typeof accountPool.findAccountIdByCredential === 'function') {
        try {
          const found = await accountPool.findAccountIdByCredential(this.product.id, currentCred.access_token)
          if (typeof found === 'string' && found !== '') activeAccountId = found
        } catch { /* 反查失败保持默认 */ }
      }
      const tokenKey = canRotate ? activeAccountId : this.accountKey
      this.currentTokens.set(tokenKey, currentCred.access_token)
    }

    const accountKeyForBroker = activeAccountId !== '' ? activeAccountId : this.accountKey
    let currentAccountIdLocal = accountKeyForBroker
    let lastError: unknown

    for (let attemptNo = 0; attemptNo <= (canRotate ? MAX_ACCOUNT_ROTATIONS : 0); attemptNo++) {
      const accountKeyForAttempt = currentAccountIdLocal !== '' ? currentAccountIdLocal : this.accountKey
      if (currentCred !== undefined) {
        this.currentTokens.set(accountKeyForAttempt, currentCred.access_token)
      }
      activeAccountId = accountKeyForAttempt

      const attemptBroker = canRotate
        ? this.getBroker(accountKeyForAttempt, true, async () => {
          // 铁律：本 broker 属于 accountKeyForAttempt，绝不调全局 resolveCredential 取别的账号 T1 写进本键
          return this.currentTokens.get(accountKeyForAttempt) ?? ''
        })
        : this.getBroker(accountKeyForAttempt, false)

      try {
        const attempt = await this.attemptOnce({
          protocol,
          modelId,
          sessionId: sessionUuid,
          options,
          body,
          urlPath,
          anthropic,
          broker: attemptBroker,
          fetcher: this.fetchForAccount(accountKeyForAttempt),
          poolMode: canRotate,
          activeAccountId: currentAccountIdLocal,
          allowRefresh: !canRotate && attemptNo === 0,
        })

        // 预拉首块成功：开始向外 yield。此后绝不再换号/重发，避免重复输出。
        if (!attempt.first.done) yield attempt.first.value
        while (true) {
          const next = await attempt.iterator.next()
          if (next.done) break
          yield next.value
        }
        return
      } catch (error) {
        lastError = error
        if (options.signal?.aborted) throw error

        const failureClass: FailureClass | undefined = error instanceof ClassifiedHttpError ? error.failureClass : undefined
        // other 与 context_exceeded 均不换号、不写冷却：直接抛给调用方。
        if (failureClass === undefined || failureClass === 'other' || failureClass === 'context_exceeded') throw error

        // 非池模式（单凭据或探测模式）：不换号、不写 modelRateLimits。
        if (!canRotate || accountPool === undefined) throw error

        const currentId = currentAccountIdLocal
        if (currentId !== '') tried.add(currentId)

        // 冷却记账铁律：只有 quota（到 UTC+8 次日零点）与 rate（5 分钟）写 updateModelRateLimit，auth 绝不写。
        if (currentId !== '' && failureClass === 'rate') {
          await accountPool.updateModelRateLimit(currentId, modelId, Date.now() + RATE_LIMIT_COOLDOWN_MS)
        } else if (currentId !== '' && failureClass === 'quota') {
          await accountPool.updateModelRateLimit(currentId, modelId, nextUtc8DayStartMs(Date.now()))
        }

        if (attemptNo >= MAX_ACCOUNT_ROTATIONS) break
        const nextEntry = await accountPool.getAvailableAccount<QwenworkCredential>(
          this.product.id,
          modelId,
          tried,
        )
        if (nextEntry === null || nextEntry === undefined) break

        currentCred = nextEntry.credential
        currentAccountIdLocal = nextEntry.entry.id
        tried.add(nextEntry.entry.id)
        this.currentTokens.set(currentAccountIdLocal, currentCred.access_token)
      }
    }

    throw lastError
  }
}

export type RegisterQwenworkLlmOptions = QwenworkAdapterOptions

/**
 * 在 `ctx.llm` 上注册千问办公 provider 路由与适配器（供 Task 9 index.ts 接线）。
 */
export function registerQwenworkLlm(ctx: Context, options: RegisterQwenworkLlmOptions): QwenworkAdapter {
  const product = options.product ?? QWENWORK
  const adapter = new QwenworkAdapter({
    ...options,
    onCatalogLoaded: () => {
      options.onCatalogLoaded?.()
      broadcastCatalogChanged(ctx)
    },
  })
  registerAdapterIdempotent(ctx.llm, [product.id], adapter)
  return adapter
}
