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

type FailureClass = 'auth' | 'rate' | 'quota' | 'other'

class ClassifiedHttpError extends LlmError {
  readonly failureClass: FailureClass
  constructor(message: string, failureClass: FailureClass, status: number, code: string) {
    super(message, code, { status })
    this.name = 'LlmError'
    this.failureClass = failureClass
  }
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
 * ⚠️ 顺序铁律（AGENTS 5.1）：**401/403 先判，恒归 auth**（不写冷却）；
 * **429 归 rate（5min）**，即使报文里带 `insufficient_quota` / 余额不足这类文案 ——
 * 429 说的是限流，按额度冻结一整天会把可用账号误锁。之后才轮到额度文案（402 / 4xx 业务码等）。
 */
export function classifyHttpFailure(status: number, bodyText: string): FailureClass {
  if (status === 401 || status === 403) return 'auth'
  if (status === 429) return 'rate'
  if (status === 402) return 'quota'
  if (looksLikeQuotaText(bodyText)) return 'quota'
  if (status === 400 || (status >= 400 && status < 500)) return 'other'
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
  if (cls === 'quota') return 'QUOTA_EXCEEDED'
  if (cls === 'auth') return 'AUTH'
  if (cls === 'rate') return 'RATE_LIMIT'
  return httpErrorCode(status)
}

/** 从已解析的 Error / LlmError 归类首帧流内失败（供未 yield 前换号判定）。 */
export function classifyStreamError(error: unknown): FailureClass {
  const code = typeof (error as { code?: unknown })?.code === 'string' ? String((error as { code: string }).code).toUpperCase() : ''
  const msg = error instanceof Error ? error.message : String(error ?? '')
  // 宿主的 LlmError 把 status 放在 `failure.status`（0.2.x 起不再挂顶层）——两处都读，
  // 否则「非 2xx 预检抛出的 LlmError(status=401,message=余额不足)」会被当成 quota。
  const directStatus = (error as { status?: unknown } | null)?.status
  const failureStatus = (error as { failure?: { status?: unknown } } | null)?.failure?.status
  const status = typeof directStatus === 'number'
    ? directStatus
    : typeof failureStatus === 'number' ? failureStatus : undefined
  // 顺序与 classifyHttpFailure 同构：401/403 恒 auth（不写冷却），429 恒 rate（5min）。
  if (status === 401 || status === 403) return 'auth'
  if (code === 'AUTH' || code === 'UNAUTHORIZED' || code === 'FORBIDDEN') return 'auth'
  if (code === 'RATE_LIMIT') return 'rate'
  if (status === 429) return 'rate'
  if (code === 'QUOTA' || code === 'QUOTA_EXCEEDED' || looksLikeQuotaText(msg)) return 'quota'
  const msgLower = String(msg).toLowerCase()
  if (msgLower.includes('rate limit') || msgLower.includes('too many requests')) return 'rate'
  return 'other'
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
  /** 按账号解析隔离 fetcher；优先级 fetchImpl > fetchFor(accountId) > globalThis.fetch。 */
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
          const hit = this.catalogCacheByBucket.get(this.catalogBucket())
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
    const hit = this.catalogCacheByBucket.get(this.catalogBucket())
    if (hit !== undefined && hit.models.length > 0) {
      return hit.models.map((m) => ({ id: m.id, name: m.displayName }))
    }
    return (this.product.fallbackModels ?? []).map((m) => ({ id: m.id, name: m.name ?? m.id }))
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
    const key = poolMode ? accountKey : this.accountKey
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
    })
    this.accountBrokers.set(key, broker)
    return broker
  }

  /** 解析请求 fetcher：fetchImpl 优先，其次 fetchFor(accountId)，最后全局 fetch。 */
  private fetchForAccount(accountId: string): typeof fetch {
    if (this.fetchImpl !== undefined) return this.fetchImpl
    if (accountId !== '' && this.options.fetchFor !== undefined) {
      const custom = this.options.fetchFor(accountId)
      if (custom !== undefined) return custom
    }
    return globalThis.fetch.bind(globalThis)
  }

  /** 当前目录分桶键：账号 id 优先，否则 accountKey。 */
  private catalogBucket(): string {
    return this.options.accountIdOverride ?? this.options.currentAccountId?.() ?? this.accountKey
  }

  private async loadCatalog(signal?: AbortSignal): Promise<QwenworkCatalogModel[]> {
    const bucket = this.catalogBucket()
    const cached = this.catalogCacheByBucket.get(bucket)
    if (cached !== undefined && Date.now() < cached.expiresAt) {
      return Promise.resolve(cached.models)
    }
    const inflight = this.catalogInflightByBucket.get(bucket)
    if (inflight) return inflight

    const task = (async (): Promise<QwenworkCatalogModel[]> => {
      try {
        const token = await this.resolveCatalogT1(signal)
        if (token !== undefined && token !== '') {
          const credential: QwenworkCredential = {
            access_token: token,
            refresh_token: '',
            expires_at: Date.now() + CATALOG_TTL_MS,
            client_id: this.product.clientId,
            redirect_uri: this.product.redirectUri,
            site: this.product.site,
          }
          const fetcher = this.fetchForAccount(this.options.accountIdOverride ?? this.options.currentAccountId?.() ?? this.accountKey)
          const remote = await fetchQwenworkCatalog(this.product, credential, fetcher, signal)
          if (remote.length > 0) {
            this.catalogCacheByBucket.set(bucket, { models: remote, expiresAt: Date.now() + CATALOG_TTL_MS })
            try { this.options.onCatalogLoaded?.() } catch { /* 通知失败不影响目录 */ }
            return remote
          }
        }
      } catch {
        // 拉目录失败不阻断推理，落入离线兜底目录
      }
      return this.product.fallbackModels.map((model) => ({
        id: model.id,
        displayName: model.name,
        protocol: model.protocol,
        contextWindow: model.contextWindow ?? 200_000,
        inputModalities: model.supportsImage === true ? (['text', 'image'] as const) : (['text'] as const),
        supportsReasoning: model.supportsReasoning === true,
        ...(model.rateMultiplier !== undefined ? { rateMultiplier: model.rateMultiplier } : {}),
      }))
    })()

    this.catalogInflightByBucket.set(bucket, task)
    void task.finally(() => {
      if (this.catalogInflightByBucket.get(bucket) === task) this.catalogInflightByBucket.delete(bucket)
    }).catch(() => {})
    return task
  }

  private async resolveCatalogT1(_signal?: AbortSignal): Promise<string | undefined> {
    const t = await this.getAccessToken?.()
    if (t) return t
    // 池/resolveCredential 模式下不为了拉目录额外触发选号副作用，复用已缓存 T1 或回退离线目录。
    const cached = this.currentTokens.get(this.accountKey)
    if (cached !== undefined) return cached
    const overrideId = this.options.accountIdOverride ?? this.options.currentAccountId?.()
    if (overrideId !== undefined && this.currentTokens.has(overrideId)) return this.currentTokens.get(overrideId)
    return undefined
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

  async getModelProtocol(modelId: string): Promise<QwenworkProtocol> {
    const view = await this.resolveCatalogView(modelId)
    return view?.protocol ?? 'openai/chat-completions'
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
        if (attachmentId !== undefined) imageUrls.set(attachmentId, dataUrl)
        return { ...block, dataUrl, url: dataUrl }
      }

      if (existing !== undefined) {
        if (attachmentId !== undefined) imageUrls.set(attachmentId, existing)
        return { ...block, dataUrl: existing, url: existing }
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
   * Responses 后检查：按「第 k 个非 system 的 user 消息」一一对应补齐该消息自身的图片，
   * 绝不跨消息串图。若 builder 已产出对应 input_image / image_url 则不重复。
   */
  private ensureResponsesImagesPerMessage(
    body: Record<string, unknown>,
    messages: GenerateOptions['messages'],
  ): Record<string, unknown> {
    const nonSystemUserUrls = messages
      .filter((m) => m.role !== 'system' && m.role !== 'developer')
      .filter((m) => m.role === 'user')
      .map((m) => this.collectOwnImageUrls(m.content))

    const input = Array.isArray(body['input']) ? (body['input'] as Array<Record<string, unknown>>) : []
    // 只按 role === user 的条目顺序对齐（builder 对用户消息恒产出 role=user 条目；空内容被跳过的条目若前面有图会被补入，仍一一对应）。
    const userEntries = input.filter((it) => it['role'] === 'user')
    nonSystemUserUrls.forEach((urls, idx) => {
      if (urls.length === 0) return
      const target = userEntries[idx]
      if (target === undefined) return
      const content = Array.isArray(target['content']) ? (target['content'] as Array<Record<string, unknown>>) : []
      const existingUrls = new Set<string>()
      for (const part of content) {
        if (part['type'] === 'input_image' || part['type'] === 'image_url') {
          const raw = part['image_url']
          const u = typeof raw === 'string' ? raw : (raw as { url?: unknown } | undefined)?.url
          if (typeof u === 'string') existingUrls.add(u)
        }
      }
      for (const u of urls) {
        if (!existingUrls.has(u)) content.push({ type: 'input_image', image_url: u })
      }
      target['content'] = content
    })
    return body
  }

  /**
   * Gemini 后检查：按「非 system 消息序列中 user 条目的位置」补齐该消息自身的 inlineData。
   * 注意 Gemini builder 会合并相邻同 role 的 parts：这里用「匹配文本偏移」对齐到承载该消息的位置。
   */
  private ensureGeminiImagesPerMessage(
    body: Record<string, unknown>,
    messages: GenerateOptions['messages'],
  ): Record<string, unknown> {
    const nonSystem = messages.filter((m) => m.role !== 'system' && m.role !== 'developer')
    const contents = Array.isArray(body['contents']) ? (body['contents'] as Array<{ role?: string; parts?: Array<Record<string, unknown>> }>) : []
    const userEntries = contents.filter((c) => c.role === 'user')

    const ensureInEntry = (entry: { parts?: Array<Record<string, unknown>> } | undefined, urls: readonly string[]): void => {
      if (entry === undefined || urls.length === 0) return
      const parts = Array.isArray(entry.parts) ? entry.parts : (entry.parts = [])
      const existingB64 = new Set<string>()
      for (const p of parts) {
        const inline = (p['inlineData'] ?? p['inline_data']) as { data?: unknown } | undefined
        if (typeof inline?.data === 'string') existingB64.add(inline.data)
      }
      for (const dataUrl of urls) {
        const m = /^data:([^;]+);base64,(.*)$/s.exec(dataUrl)
        if (m === null) continue
        const mime = (m[1] ?? 'image/png') === 'image/*' ? 'image/jpeg' : (m[1] ?? 'image/png')
        const b64Data = m[2] ?? ''
        if (!existingB64.has(b64Data)) {
          parts.push({ inlineData: { mimeType: mime, data: b64Data } })
          existingB64.add(b64Data)
        }
      }
    }

    // 非合并场景（user 条目数与含 user 角色的非 tool 消息数一致）：严格按位置一一对应。
    const expectedUserEntriesCount = nonSystem.filter((m) => m.role === 'user').length
    if (userEntries.length === expectedUserEntriesCount) {
      let uIdx = 0
      for (const msg of nonSystem) {
        if (msg.role !== 'user') continue
        ensureInEntry(userEntries[uIdx], this.collectOwnImageUrls(msg.content))
        uIdx += 1
      }
      return body
    }

    // 相邻同 role 合并场景：把连续非 system 消息映射到对应合并后的 contents entry，
    // 对每条消息的图片若已存在于该 entry 则跳过；若 builder 尚未支持（0 张）则合并入对应连续 user 段所在 entry。
    let entryIdx = 0
    for (let mIdx = 0; mIdx < nonSystem.length; mIdx++) {
      const msg = nonSystem[mIdx]!
      const role = msg.role === 'assistant' ? 'model' : 'user'
      while (entryIdx < contents.length && contents[entryIdx]?.role !== role) entryIdx += 1
      if (entryIdx >= contents.length) break
      if (msg.role === 'user') {
        const urls = this.collectOwnImageUrls(msg.content)
        if (urls.length > 0) ensureInEntry(contents[entryIdx], urls)
      }
      // 检查下一条消息是否仍合并进同一 entry（若下一条同 role 且该 entry 已有文本/图片或连续同 role 文本相同则谨慎推进）
      const nextMsg = nonSystem[mIdx + 1]
      if (nextMsg === undefined) break
      const nextRole = nextMsg.role === 'assistant' ? 'model' : 'user'
      if (nextRole !== role) entryIdx += 1
    }
    return body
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
    // 再对转换后的 Anthropic messages 做 tool_result 内嵌图片/未识别 image_url 的后检查合并。
    const wire = serializeMessages(nonSystem as never, imageUrls)
    const anthroMessages = toAnthropicMessages(wire)

    // 检查原始非 system 消息里的 tool-result 内嵌图：若 serializeMessages 已将其 flush 为独立/合并 user 图，
    // toAnthropicMessages 已通过 image_url 分支转成 Anthropic image block；此处仅兜底 system 图片与多余未映射 image。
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
      case 'openai/responses': {
        const built = buildQwenworkResponsesBody(sub, modelId, { stream: true })
        const body = this.ensureResponsesImagesPerMessage(built, resolvedMessages)
        return { urlPath: '/v1/responses', body, anthropic: false }
      }
      case 'gemini': {
        const built = buildQwenworkGeminiBody(sub, modelId)
        const body = this.ensureGeminiImagesPerMessage(built, resolvedMessages)
        return { urlPath: geminiStreamPath(modelId), body, anthropic: false }
      }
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
    let session = await broker.resolve(sessionId, signal)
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
      // 上下文超限必须报 CONTEXT_WINDOW_EXCEEDED（宿主 context-overflow 才认得），
      // failureClass 保持 other：不换号、不写冷却。非 other（auth/rate/quota）不翻转。
      const code = failureClass === 'other' && isContextWindowExceededError(text)
        ? CONTEXT_WINDOW_EXCEEDED_CODE
        : codeForFailure(failureClass, response.status)
      throw new ClassifiedHttpError(`${this.product.id} MaaS 请求失败 (${response.status}): ${detail}`, failureClass, response.status, code)
    }

    // 若 content-type 不是 SSE 且非空 JSON 报错，提前按文本归类（避免消费器先抛通用错）。
    const contentType = response.headers.get('content-type') ?? ''
    if (!contentType.toLowerCase().includes('text/event-stream') && response.status === 200) {
      // 兼容不严格返回 SSE content-type 的网关：不强行拦截，交给 consume 消费并在首帧错误兜底。
    }

    const iterable = await this.consumeProtocol(params.protocol, response, params.options, params.modelId)
    const iterator = iterable[Symbol.asyncIterator]()
    let first: IteratorResult<StreamChunk>
    try {
      // 首块预拉：若首帧之前消费器就抛 AUTH/RATE_LIMIT/QUOTA，此时未向外 yield 任何 chunk，可安全换号。
      first = await iterator.next()
    } catch (error) {
      // 非 2xx 预检异常或流内首帧错误
      const failureClass = classifyStreamError(error)
      if (failureClass !== 'other') {
        const status = typeof (error as { status?: unknown }).status === 'number' ? (error as { status: number }).status : failureClass === 'auth' ? 401 : failureClass === 'rate' ? 429 : 429
        throw new ClassifiedHttpError(`${this.product.id}: ${error instanceof Error ? error.message : String(error)}`, failureClass, status, codeForFailure(failureClass, status))
      }
      const msg = error instanceof Error ? error.message : String(error)
      // SSE 消费器（openai-compat / qwenwork-protocol 等）常把流内错误帧抛成 code='SERVER'，
      // 这里统一把上下文超限重映射为宿主认识的 CONTEXT_WINDOW_EXCEEDED，failureClass 仍 other。
      if (isContextWindowExceededError(msg)) {
        const rawStatus = (error as { status?: unknown } | null)?.status ?? (error as { failure?: { status?: unknown } } | null)?.failure?.status
        const status = typeof rawStatus === 'number' ? rawStatus : 400
        throw new ClassifiedHttpError(`${this.product.id}: ${msg}`, 'other', status, CONTEXT_WINDOW_EXCEEDED_CODE)
      }
      throw error
    }
    return { iterator, first, session }
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const modelId = options.model
    const sessionUuid = normalizeDesktopSessionUuid(options.sessionId)

    // 拉目录确定协议与图片能力（失败回退兜底）。
    if (this.getAccessToken !== undefined && !this.currentTokens.has(this.accountKey)) {
      try { this.currentTokens.set(this.accountKey, await this.getAccessToken()) } catch { /* 目录失败回退 */ }
    }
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
        : this.getBroker(this.accountKey, false)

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
        if (failureClass === undefined || failureClass === 'other') throw error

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

export interface RegisterQwenworkLlmOptions extends QwenworkAdapterOptions {
  onCatalogLoaded?: () => void
}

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
