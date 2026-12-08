/**
 * QuWork LLM 适配器（标准 OpenAI Chat Completions）。
 *
 * ## 复用面
 *
 * | 复用点 | 来源 |
 * |---|---|
 * | 消息序列化（含 0.1.7 形状归一化、工具配对、图片 parts） | `openai-compat.ts` 的 `serializeMessages` |
 * | 图片引用收集 | `openai-compat.ts` 的 `collectImages` |
 * | SSE 消费（思考字段、工具增量、截断判定） | `openai-compat.ts` 的 `consumeOpenAiSse` |
 * | 请求体与工具包装 | `qiniu-messages.ts`（QuWork 与七牛云逐字节同形） |
 * | 幂等注册 / Token 记账 / 目录骨架 | `llm-register-compat.ts` / `token-ledger.ts` / `model-catalog.ts` |
 *
 * ## 轮换的「类别 → 动作」表
 *
 * | 类别 | 换号？ | 写限流标记？ | 抛什么 |
 * |---|---|---|---|
 * | `auth`（401/403） | 换 | **不写** | 全试完抛原文（`AUTH`） |
 * | `rate_limit`（429） | 换 | 写（优先 `retry-after`） | 全试完 `QUOTA_EXCEEDED` |
 * | `quota`（402） | 换 | 写（到次日 UTC+8 零点） | 同上 |
 * | `invalid_request`（400/422） | **不换** | 不写 | `BAD_REQUEST` |
 * | `context_window`（400 且报文是上下文超限） | **不换** | 不写 | `CONTEXT_WINDOW_EXCEEDED` |
 * | `server`（5xx） | 换 | 不写 | 全试完抛原文 |
 * | `transport` | 换 | 不写 | 全试完抛原文 |
 *
 * ⚠️ **认证类绝不写限流标记**：否则网关抖动一次就会把整池账号标记掉
 * （AGENTS.md §5.1 记录的 2026-10-06 事故形态）。
 *
 * @module src/qurwork-adapter.ts
 */

import {
  CONTEXT_WINDOW_EXCEEDED_CODE,
  LlmAdapter,
  ReasoningEffortId,
} from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { Context } from '@deepseek-ai/cordis'
import type { AccountPool } from './account-pool.js'
import { createModelCatalog, type CatalogEntry, type ModelCatalog } from './model-catalog.js'
import { isAbortLike } from './aggregate-adapter.js'
import { registerAdapterIdempotent } from './llm-register-compat.js'
import { nextUtc8DayStartMs } from './model-queue.js'
import { retryAfterMsFromResponse } from './retry-after.js'
import { reportLedgerAccount } from './token-ledger.js'
import { LlmError } from './llm-error-compat.js'
import { collectImages, consumeOpenAiSse, httpErrorCode, serializeMessages } from './openai-compat.js'
import { buildQurworkPayload } from './qurwork-messages.js'
import {
  QURWORK,
  QURWORK_FALLBACK_MODELS,
  qurworkFallbackModelOf,
  type QurworkModelEntry,
  type QurworkProduct,
} from './qurwork-product.js'
import {
  parseQurworkModels,
  qurworkChatUrl,
  qurworkHeaders,
  type QurworkCredential,
} from './qurwork.js'

/** 目录缓存 TTL（5 分钟，与 qiniu / opencode 同档）。 */
const DEFAULT_CATALOG_TTL_MS = 300_000

/** 按 `llm_token` 分桶的目录缓存（不同账号可见模型可能不同）。 */
const catalogCache = new Map<string, { at: number; entries: readonly QurworkModelEntry[] }>()

/** 清空目录缓存（单测隔离用）。 */
export function clearQurworkCatalogCache(): void {
  catalogCache.clear()
}

/** 远端目录拉取（注入以便单测离线）。 */
export type QurworkCatalogFetcher = (llmToken: string, signal?: AbortSignal) => Promise<Response>

/** 一个可发起请求的槽（账号）。 */
export interface QurworkSlot {
  readonly id: string
  readonly credential: QurworkCredential
}

export interface QurworkAdapterOptions {
  credentialRef?: unknown
  /** 取当前可用槽序列；`modelId` 用于过滤处于限流窗口的账号。 */
  slots: (modelId?: string) => Promise<readonly QurworkSlot[]>
  accountPool?: AccountPool
  markLimited?: (slotId: string, modelId: string, resetAtMs: number) => Promise<void>
  warn?: (message: string) => void
  readImage?: (ref: unknown) => Promise<{ data: Uint8Array; mediaType: string } | undefined>
  fetchRemoteCatalog?: QurworkCatalogFetcher
  product?: QurworkProduct
}

/** 拉远端目录并回退兜底表（永不抛）。 */
export async function loadQurworkCatalog(
  fetchCatalog: QurworkCatalogFetcher | undefined,
  llmToken: string,
  ttlMs: number = DEFAULT_CATALOG_TTL_MS,
  signal?: AbortSignal,
): Promise<readonly QurworkModelEntry[]> {
  const cached = catalogCache.get(llmToken)
  if (cached !== undefined && ttlMs > 0 && Date.now() - cached.at < ttlMs) return cached.entries
  let entries: readonly QurworkModelEntry[]
  if (fetchCatalog === undefined) {
    entries = QURWORK_FALLBACK_MODELS
  } else {
    try {
      const response = await fetchCatalog(llmToken, signal)
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const parsed = (await response.json()) as unknown
      const fromRemote = parseQurworkModels(parsed)
      entries = fromRemote.length > 0 ? fromRemote : QURWORK_FALLBACK_MODELS
    } catch {
      entries = QURWORK_FALLBACK_MODELS
    }
  }
  catalogCache.set(llmToken, { at: Date.now(), entries })
  return entries
}

/** 错误语义分类。 */
export type QurworkErrorKind =
  | 'auth'
  | 'rate_limit'
  | 'quota'
  | 'invalid_request'
  | 'context_window'
  | 'server'
  | 'transport'

export interface QurworkErrorInfo {
  readonly kind: QurworkErrorKind
  readonly detail: string
  readonly retryAfterMs?: number
}

/** 从响应报文/状态码做语义分类。 */
export function classifyQurworkResponse(
  status: number,
  text = '',
  retryAfterMs?: number,
): QurworkErrorInfo {
  const detail = text.slice(0, 300)
  if (status === 401 || status === 403) return { kind: 'auth', detail }
  if (status === 402) return { kind: 'quota', detail }
  if (status === 429) {
    return { kind: 'rate_limit', detail, ...retryAfterMs === undefined ? {} : { retryAfterMs } }
  }
  if (status === 400 || status === 422) {
    const contextLike = /context[^\n]{0,40}(window|length|limit|too long)|maximum context|上下文[^\n]{0,10}(超|长)/iu
    return { kind: contextLike.test(text) ? 'context_window' : 'invalid_request', detail }
  }
  if (status >= 500) return { kind: 'server', detail }
  if (status === 0) return { kind: 'transport', detail }
  return { kind: 'invalid_request', detail }
}

/** 从抛出物还原语义分类（优先读 `failure`）。 */
export function classifyQurworkFailure(error: unknown): QurworkErrorInfo {
  const failure = (typeof error === 'object' && error !== null ? error : {}) as {
    failure?: { status?: unknown, providerRetryAfterMs?: unknown }
  }
  const status = typeof failure.failure?.status === 'number' ? failure.failure.status : 0
  const providerRetryAfterMs = typeof failure.failure?.providerRetryAfterMs === 'number'
    && Number.isFinite(failure.failure.providerRetryAfterMs)
    ? failure.failure.providerRetryAfterMs
    : undefined
  const message = error instanceof Error ? error.message : String(error)
  const info = classifyQurworkResponse(status, message)
  return providerRetryAfterMs === undefined
    ? info
    : { ...info, retryAfterMs: info.retryAfterMs ?? providerRetryAfterMs }
}

/** 限流冷却上限：单次最多阻塞 30 分钟。 */
const RETRY_AFTER_CAP_MS = 30 * 60_000
const RATE_LIMIT_BASE_MS = 60_000

/** 该槽该模型的受限时长。 */
export function qurworkRetryAfterMs(
  kind: QurworkErrorKind,
  retryAfterMs: number | undefined,
  attempt: number,
  nowMs: number = Date.now(),
): number {
  if (retryAfterMs !== undefined) return Math.max(0, Math.min(retryAfterMs, RETRY_AFTER_CAP_MS))
  // QuWork 的积分没有公布重置时刻；按次日 UTC+8 零点冷却，避免 23:50 撞额度后白等一天。
  if (kind === 'quota') return Math.max(0, nextUtc8DayStartMs(nowMs) - nowMs)
  return Math.min(RATE_LIMIT_BASE_MS * 2 ** Math.max(0, attempt - 1), RETRY_AFTER_CAP_MS)
}

export class QurworkAdapter extends LlmAdapter {
  private readonly product: QurworkProduct
  private lastCatalog?: readonly QurworkModelEntry[]
  private readonly skeletonCatalog: ModelCatalog

  constructor(private readonly options: QurworkAdapterOptions) {
    super()
    this.product = options.product ?? QURWORK
    this.skeletonCatalog = createModelCatalog(
      options.accountPool === undefined ? {} : { accountPool: options.accountPool },
      {
        product: this.product,
        loadCatalog: () => this.loadCatalogEntries(),
        syncCatalog: () => this.syncCatalogEntries(),
        // 未知模型保守报「仅文本」：声明支持就必须真支持。
        unknownModelInputModalities: () => ['text'] as const,
      },
    )
  }

  private async loadCatalogEntries(): Promise<readonly CatalogEntry[]> {
    const slots = await this.options.slots()
    if (slots.length === 0) return []
    return (await this.catalog()).map((model) => this.toCatalogEntry(model))
  }

  private syncCatalogEntries(): readonly CatalogEntry[] {
    const remote = this.snapshotCatalog()
    if (remote !== undefined) return remote.map((model) => this.toCatalogEntry(model))
    void this.warmCatalog()
    return QURWORK_FALLBACK_MODELS.map((model) => this.toCatalogEntry(model))
  }

  private toCatalogEntry(model: QurworkModelEntry): CatalogEntry {
    return {
      id: model.id,
      name: model.name,
      inputModalities: model.supportsImage === true
        ? (['text', 'image'] as const)
        : (['text'] as const),
      ...(model.contextWindow ?? 0) > 0 ? { contextWindow: model.contextWindow } : {},
      ...(() => {
        const efforts = model.efforts ?? []
        if (efforts.length === 0) return {}
        return {
          reasoning: {
            efforts: efforts.map((effort) => ({
              id: ReasoningEffortId(effort),
              name: effort === 'none' || effort === 'off' ? '关闭' : effort,
            })),
          },
        }
      })(),
    }
  }

  providerInfo(provider: string): LlmProviderInfo {
    const id = typeof provider === 'string' && provider.length > 0 ? provider : this.product.id
    return { id, name: this.product.displayName }
  }

  /** 同步全量目录（模型黑名单 UI 用）。 */
  listAllModels(): readonly { id: string, name: string }[] {
    const remote = this.snapshotCatalog()
    if (remote !== undefined) return remote.map((model) => ({ id: model.id, name: model.name }))
    void this.warmCatalog()
    return QURWORK_FALLBACK_MODELS.map((model) => ({ id: model.id, name: model.name }))
  }

  private snapshotCatalog(): readonly QurworkModelEntry[] | undefined {
    const cached = this.lastCatalog
    return cached === undefined || cached.length === 0 ? undefined : cached
  }

  private async warmCatalog(): Promise<void> {
    try {
      await this.catalog()
    } catch {
      // 兜底表已保证 UI 可用。
    }
  }

  private async catalog(): Promise<readonly QurworkModelEntry[]> {
    const slots = await this.options.slots()
    const slot = slots[0]
    if (this.options.fetchRemoteCatalog === undefined || slot === undefined) {
      return QURWORK_FALLBACK_MODELS
    }
    const entries = await loadQurworkCatalog(
      this.options.fetchRemoteCatalog,
      slot.credential.llm_token,
      DEFAULT_CATALOG_TTL_MS,
    )
    this.lastCatalog = entries
    return entries
  }

  async listModels(_provider: string): Promise<readonly LlmModelInfo[]> {
    return await this.skeletonCatalog.listModels(_provider)
  }

  async resolveModel(
    provider: string,
    model: string,
    _signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfo> {
    const id = model.trim()
    const all = await this.catalog()
    const entry = all.find((candidate) => candidate.id === id)
    const resolved: LlmResolvedModelInfo = {
      provider,
      id,
      name: entry?.name ?? id,
      inputModalities: entry?.supportsImage === true
        ? (['text', 'image'] as const)
        : (['text'] as const),
    }
    const contextWindow = entry?.contextWindow ?? 0
    if (contextWindow > 0) resolved.context = { contextWindow }
    const efforts = entry?.efforts ?? []
    if (efforts.length > 0) {
      resolved.reasoning = {
        efforts: efforts.map((effort) => ({
          id: ReasoningEffortId(effort),
          name: effort === 'none' || effort === 'off' ? '关闭' : effort,
        })),
      }
    }
    return resolved
  }

  async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<{
    model: LlmResolvedModelInfo
    stream: (options: GenerateOptions) => AsyncIterable<StreamChunk>
  }> {
    return { model: await this.resolveModel(provider, model, signal), stream: (options) => this.stream(options) }
  }

  private async resolveImageUrls(
    model: string,
    messages: readonly { content: unknown }[],
  ): Promise<ReadonlyMap<string, string> | undefined> {
    const refs = new Map<string, unknown>()
    for (const message of messages) {
      if (Array.isArray(message.content)) collectImages(message.content, refs)
    }
    if (refs.size === 0) return undefined
    const all = await this.catalog()
    const entry = all.find((candidate) => candidate.id === model.trim())
    if (entry?.supportsImage !== true) {
      throw new LlmError(
        `qurwork: 模型 "${model}" 不支持图片输入（能力以远端目录/兜底表为准）`,
        'UNSUPPORTED_CONTENT',
      )
    }
    if (this.options.readImage === undefined) {
      throw new LlmError('qurwork: 图片输入需要附件服务', 'UNSUPPORTED_CONTENT')
    }
    const readImage = this.options.readImage
    const out = new Map<string, string>()
    for (const [id, ref] of refs) {
      const image = await readImage(ref)
      if (image === undefined) continue
      out.set(id, `data:${image.mediaType};base64,${Buffer.from(image.data).toString('base64')}`)
    }
    return out
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const slots = await this.options.slots(options.model)
    if (slots.length === 0) {
      throw new LlmError(
        'qurwork: 没有可用账号。请在 Jet Hub 的 QuWork 面板点击「+ 新建账号」完成网页登录。',
        'MISSING_CREDENTIAL',
      )
    }
    const tried = new Set<string>()
    const limited: string[] = []
    for (;;) {
      const slot = slots.find((candidate) => !tried.has(candidate.id))
      if (slot === undefined) {
        throw new LlmError(
          `qurwork: 所有账号对该模型均受限${limited.length > 0 ? `（${limited.join('、')}）` : ''}`,
          'QUOTA_EXCEEDED',
        )
      }
      tried.add(slot.id)
      reportLedgerAccount(this.product.id, slot.id)
      let delivered = false
      try {
        for await (const chunk of this.streamVia(slot, options)) {
          delivered = true
          yield chunk
        }
        return
      } catch (error) {
        if (delivered) throw error
        // ⚠️ 上游 402 在 `streamVia` 里也映射成 `QUOTA_EXCEEDED`：必须继续走到下面的
        // `quota` 分支换号并写冷却。这里若按 code 提前抛出，402 会**永不换号**、
        // 也**不写冷却**（逐格用例锁死）。
        if (isAbortLike(error, options.signal)) throw error
        const info = classifyQurworkFailure(error)
        if (info.kind === 'invalid_request') {
          throw new LlmError(`qurwork: 请求被上游拒绝（${info.detail}）`, 'BAD_REQUEST')
        }
        if (info.kind === 'context_window') {
          throw new LlmError(`qurwork: 上下文超出模型窗口（${info.detail}）`, CONTEXT_WINDOW_EXCEEDED_CODE)
        }
        if (info.kind === 'auth') {
          if (tried.size >= slots.length) throw error
          limited.push(`${slot.id}(认证失败)`)
          continue
        }
        if (info.kind === 'server' || info.kind === 'transport') {
          this.options.warn?.(`qurwork: 账号 ${slot.id} ${info.kind}，换下一个：${info.detail}`)
          if (tried.size >= slots.length) throw error
          continue
        }
        const resetAtMs = Date.now() + qurworkRetryAfterMs(info.kind, info.retryAfterMs, tried.size)
        await this.options.markLimited?.(slot.id, options.model, resetAtMs)
        limited.push(`${slot.id}(${info.kind})`)
      }
    }
  }

  protected async *streamVia(slot: QurworkSlot, options: GenerateOptions): AsyncIterable<StreamChunk> {
    const model = options.model.trim()
    const imageUrls = await this.resolveImageUrls(model, options.messages)
    const messages = serializeMessages(
      options.messages as readonly { role: string, content: unknown }[],
      imageUrls,
    )
    const fallback = qurworkFallbackModelOf(model)
    const maxTokens = options.maxTokens !== undefined
      && fallback?.maxTokens !== undefined
      && options.maxTokens > fallback.maxTokens
      ? fallback.maxTokens
      : options.maxTokens
    const payload = buildQurworkPayload({
      model,
      messages,
      ...options.system !== undefined && options.system.length > 0 ? { system: options.system } : {},
      ...options.tools !== undefined ? { tools: options.tools } : {},
      ...options.temperature !== undefined ? { temperature: options.temperature } : {},
      ...maxTokens !== undefined ? { maxTokens } : {},
      ...options.reasoningEffort !== undefined
        ? { reasoningEffort: String(options.reasoningEffort) }
        : {},
    })
    const response = await fetch(qurworkChatUrl(this.product), {
      method: 'POST',
      headers: qurworkHeaders(slot.credential.llm_token, 'text/event-stream'),
      body: JSON.stringify(payload),
      ...options.signal === undefined ? {} : { signal: options.signal },
    })
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      const retryAfterMs = retryAfterMsFromResponse(response.headers)
      const info = classifyQurworkResponse(response.status, text, retryAfterMs)
      const code = info.kind === 'quota'
        ? 'QUOTA_EXCEEDED'
        : info.kind === 'rate_limit'
          ? 'RATE_LIMIT'
          : info.kind === 'context_window'
            ? CONTEXT_WINDOW_EXCEEDED_CODE
            : info.kind === 'auth'
              ? 'AUTH'
              : httpErrorCode(response.status)
      throw new LlmError(
        `qurwork: HTTP ${response.status} — ${text.slice(0, 300)}`,
        code,
        {
          status: response.status,
          ...retryAfterMs === undefined ? {} : { providerRetryAfterMs: retryAfterMs },
        },
      )
    }
    const contentType = response.headers.get('content-type') ?? ''
    if (!contentType.includes('text/event-stream')) {
      const peek = await response.text().catch(() => '')
      throw new LlmError(
        `qurwork: 上游未返回事件流（content-type: ${contentType || '(空)'}）——`
        + `常见原因是登录失效或网关拦截。${peek === '' ? '' : ` 服务端原文：${peek.slice(0, 200)}`}`,
        'SERVER',
        { status: response.status },
      )
    }
    yield* consumeOpenAiSse(
      response,
      options.signal !== undefined ? { signal: options.signal } : {},
      {
        label: 'qurwork',
        firstTokenTimeoutMs: this.product.chatHeaderTimeoutMs,
        chunkTimeoutMs: this.product.chunkTimeoutMs,
        ...options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {},
      },
    )
  }
}

/** 在 `ctx.llm` 上注册 qurwork 路由。 */
export function registerQurworkLlm(
  ctx: Context,
  options: QurworkAdapterOptions,
): QurworkAdapter {
  const product = options.product ?? QURWORK
  const adapter = new QurworkAdapter(options)
  registerAdapterIdempotent(ctx.llm, [product.id], adapter)
  return adapter
}
