/**
 * Today（`today` / `todayintl`）LLM 适配器。
 *
 * 将 DSH 的 `GenerateOptions` 转成 Today 私有轮询协议，并按 `StreamChunk` 流式输出。
 *
 * @module src/today-adapter.ts
 */

import { createHash, randomUUID } from 'node:crypto'
import { LlmError } from './llm-error-compat.js'
import type { Context } from '@deepseek-ai/cordis'
import {
  LlmAdapter,
  ToolCallId,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { AccountPool } from './account-pool.js'
import { getChannelFetcher } from './channel-http-client.js'
import { isAbortLike } from './aggregate-adapter.js'
import { buildDsmlSystemPrompt, DsmlContentExtractor, type DsmlToolSpec } from './dsml.js'
import { registerAdapterIdempotent } from './llm-register-compat.js'
import { createModelCatalog, type CatalogEntry, type ModelCatalog } from './model-catalog.js'
import { collectImages, serializeMessages } from './openai-compat.js'
import {
  createDsmlMarkerNormalizer,
  fixDsmlMarkers,
  hasUsableToolName,
  normalizeToolArguments,
  resolveEmptyResponseReason,
} from './sse.js'
import type { RpcModelListEntry } from './types.js'
import { reportLedgerAccount } from './token-ledger.js'
import {
  TODAY,
  TODAY_KNOWN_MODELS,
  resolveTodayModelEntry,
  type TodayModelEntry,
  type TodayProduct,
} from './today-product.js'
import {
  TodayUpstreamError,
  ensureTodayModelOption,
  fetchTodayModels,
  parseTodayCredential,
  pollTodayReply,
  registerTodayCacheCleaner,
  sendTodayMessage,
  todayCredentialFingerprint,
  type TodayCredential,
  type TodayPollResult,
  type TodaySentMessage,
} from './today.js'

const CATALOG_TTL_MS = 300_000
const WARM_THROTTLE_MS = 60_000
const THREAD_SESSION_TTL_MS = 30 * 60_000
const MAX_THREAD_CACHE_ENTRIES = 128

interface ThreadSessionEntry {
  readonly threadId: string
  readonly assistantIds: ReadonlySet<string>
  readonly updatedAtMs: number
}

const threadSessionCache = new Map<string, ThreadSessionEntry>()
registerTodayCacheCleaner(() => {
  threadSessionCache.clear()
})

/** 导出供单测显式清理多轮会话 `threadId` 缓存。 */
export function clearTodayThreadCache(): void {
  threadSessionCache.clear()
}

function pruneThreadSessionCache(now = Date.now()): void {
  for (const [k, v] of threadSessionCache) {
    if (now - v.updatedAtMs >= THREAD_SESSION_TTL_MS) {
      threadSessionCache.delete(k)
    }
  }
  while (threadSessionCache.size >= MAX_THREAD_CACHE_ENTRIES) {
    const oldestKey = threadSessionCache.keys().next().value
    if (oldestKey === undefined) break
    threadSessionCache.delete(oldestKey)
  }
}

/** 单槽（账号 id + 解析后的 Today 凭据）。 */
export interface TodaySlot {
  readonly accountId: string
  readonly credential: TodayCredential
}

/**
 * 生产接线与单测共享的 Today 选号过滤器：
 * 跳过已停用账号、跳过仍在 `modelId` 冷却期内的账号、并校验 Cookie 凭据与站点 `realm`。
 */
export async function selectUsableTodaySlots(
  entries: readonly {
    id: string
    enabled: boolean
    credentialRef: string
    modelRateLimits?: Record<string, number>
  }[],
  resolveRaw: (refName: string) => Promise<string | undefined>,
  product: TodayProduct,
  modelId?: string,
  nowMs = Date.now(),
): Promise<readonly TodaySlot[]> {
  const usable = await Promise.all(entries.map(async (entry): Promise<TodaySlot | undefined> => {
    if (!entry.enabled) return undefined
    if (modelId !== undefined && modelId.length > 0) {
      const resetAt = entry.modelRateLimits?.[modelId]
      if (typeof resetAt === 'number' && resetAt > nowMs) return undefined
    }
    const raw = await resolveRaw(entry.credentialRef)
    if (raw === undefined) return undefined
    const parsed = parseTodayCredential(raw, product.realm)
    if (parsed === undefined) return undefined
    return { accountId: entry.id, credential: parsed }
  }))
  return usable.filter((slot): slot is TodaySlot => slot !== undefined)
}

export interface TodayAdapterOptions {
  product?: TodayProduct
  slots: (modelId?: string) => Promise<readonly TodaySlot[]>
  accountPool?: AccountPool
  markLimited?: (accountId: string, modelId: string, resetAtMs: number) => Promise<void>
  warn?: (message: string) => void
  fetchImpl?: typeof fetch
  /** 按账号解析隔离代理/直连 fetcher（优先级：fetchImpl > fetchFor(accountId) > global fetch）。 */
  readonly fetchFor?: (accountId: string) => typeof fetch
}

interface CatalogCacheEntry {
  at: number
  accountId: string
  credentialKey: string
  entries: readonly TodayModelEntry[]
  failed: boolean
}

function toCatalogEntry(model: TodayModelEntry): CatalogEntry {
  return {
    id: model.id,
    name: model.creditsRate === undefined ? model.name : `${model.name} · x${model.creditsRate}`,
    bareName: model.name,
    ...(model.description === undefined ? {} : { description: model.description }),
    ...(model.badge === undefined ? {} : { badge: model.badge }),
    inputModalities: ['text'] as const,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
  }
}

function hasImages(messages: readonly { content: unknown }[]): boolean {
  const refs = new Map<string, unknown>()
  for (const message of messages) {
    if (Array.isArray(message.content)) collectImages(message.content, refs)
  }
  return refs.size > 0
}

function contentToPlainText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const raw of content) {
    if (typeof raw === 'string') {
      parts.push(raw)
      continue
    }
    if (typeof raw !== 'object' || raw === null) continue
    const block = raw as Record<string, unknown>
    const t = typeof block.type === 'string' ? block.type : ''
    if (t === '' || t === 'text' || t === 'input_text' || t === 'output_text') {
      if (typeof block.text === 'string' && block.text.length > 0) parts.push(block.text)
    }
  }
  return parts.join('\n')
}

interface PreparedTurn {
  readonly roleKey: 'user' | 'assistant' | 'tool'
  readonly label: string
  readonly text: string
}

interface PreparedTodayConversation {
  readonly systems: readonly string[]
  readonly turns: readonly PreparedTurn[]
  readonly fullPrompt: string
  readonly lastAssistantIdx: number
  readonly prefixTurns: readonly PreparedTurn[]
  readonly incrementalPrompt: string
}

function computeThreadSessionKey(
  productId: string,
  accountId: string,
  systems: readonly string[],
  turns: readonly PreparedTurn[],
): string {
  return createHash('sha256')
    .update(JSON.stringify({ productId, accountId, systems, turns }), 'utf8')
    .digest('hex')
}

function lookupThreadSession(key: string): ThreadSessionEntry | undefined {
  const entry = threadSessionCache.get(key)
  if (entry === undefined) return undefined
  if (Date.now() - entry.updatedAtMs >= THREAD_SESSION_TTL_MS) {
    threadSessionCache.delete(key)
    return undefined
  }
  return entry
}

function rememberThreadSession(
  key: string,
  threadId: string,
  prevAssistantIds: ReadonlySet<string> | undefined,
  newAssistantId: string | undefined,
): void {
  const now = Date.now()
  pruneThreadSessionCache(now)
  const assistantIds = new Set<string>(prevAssistantIds ?? [])
  if (newAssistantId !== undefined && newAssistantId.length > 0) {
    assistantIds.add(newAssistantId)
  }
  threadSessionCache.set(key, { threadId, assistantIds, updatedAtMs: now })
}

function prepareTodayConversation(options: Pick<GenerateOptions, 'messages' | 'system' | 'tools'>): PreparedTodayConversation {
  const serialized = serializeMessages(
    options.messages as readonly { role: string; content: unknown }[],
  )
  const systems: string[] = []
  if (typeof options.system === 'string' && options.system.trim().length > 0) {
    systems.push(options.system.trim())
  }
  if (Array.isArray(options.tools) && options.tools.length > 0) {
    const dsmlTools: DsmlToolSpec[] = options.tools.map((tool) => ({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      },
    }))
    systems.push(buildDsmlSystemPrompt(dsmlTools))
  }

  const turns: PreparedTurn[] = []
  let lastAssistantIdx = -1
  for (const msg of serialized) {
    const role = typeof msg.role === 'string' ? msg.role.toLowerCase() : 'user'
    let text = contentToPlainText(msg.content)

    if (role === 'assistant' && Array.isArray((msg as { tool_calls?: unknown }).tool_calls)) {
      const toolCalls = (msg as { tool_calls: Array<{ function?: { name?: string; arguments?: string } }> }).tool_calls
      const callSummary = toolCalls
        .map((tc) => `[调用工具 ${tc.function?.name ?? 'unknown'}: ${tc.function?.arguments ?? '{}'}]`)
        .join('\n')
      text = [text, callSummary].filter((s) => s.length > 0).join('\n')
    }

    if (role === 'system' || role === 'developer') {
      if (text.trim().length > 0) systems.push(text.trim())
      continue
    }
    if (role === 'assistant') {
      if (text.trim().length > 0) {
        lastAssistantIdx = turns.length
        turns.push({ roleKey: 'assistant', label: '助手', text })
      }
      continue
    }
    if (role === 'tool') {
      if (text.trim().length > 0) turns.push({ roleKey: 'tool', label: '工具结果', text })
      continue
    }
    if (text.trim().length > 0) {
      turns.push({ roleKey: 'user', label: '用户', text })
    }
  }

  let fullPrompt: string
  if (turns.length === 0) {
    fullPrompt = systems.join('\n\n')
  } else {
    const chunks: string[] = []
    if (systems.length > 0) {
      chunks.push(`[系统指令]\n${systems.join('\n\n')}`)
    }
    if (turns.length > 1) {
      const historyLines = turns.slice(0, -1).map((t) => `${t.label}：${t.text}`).join('\n')
      chunks.push(`[历史对话]\n${historyLines}\n[当前消息]\n${turns[turns.length - 1]!.text}`)
    } else {
      chunks.push(turns[0]!.text)
    }
    fullPrompt = chunks.join('\n\n').trim()
  }

  const canContinue = lastAssistantIdx >= 0 && lastAssistantIdx < turns.length - 1
  const prefixTurns = canContinue ? turns.slice(0, lastAssistantIdx + 1) : []
  const deltaTurns = canContinue ? turns.slice(lastAssistantIdx + 1) : []
  const incrementalPrompt = deltaTurns.length === 1 && deltaTurns[0]!.roleKey === 'user'
    ? deltaTurns[0]!.text
    : deltaTurns.map((t) => `${t.label}：${t.text}`).join('\n').trim()

  return { systems, turns, fullPrompt, lastAssistantIdx, prefixTurns, incrementalPrompt }
}

/**
 * 将 DSH 会话消息与可选工具定义拼装成 Today 单轮文本提示词。
 *
 * Today 上游 `/v1/messages` 无 system role 与原生 tool role，需按分段标签线性拼接；
 * 当请求携带 `tools` 时，将工具 schema 通过 DSML system 提示注入给模型。
 */
export function buildTodayPrompt(options: Pick<GenerateOptions, 'messages' | 'system' | 'tools'>): string {
  return prepareTodayConversation(options).fullPrompt
}

type FailureKind = 'auth' | 'rate_limit' | 'quota' | 'server' | 'transport' | 'invalid_request' | 'timeout'

function classifyTodayError(error: unknown): { kind: FailureKind; retryAfterMs?: number; status?: number } {
  if (error instanceof TodayUpstreamError) {
    const s = error.status
    const retry = error.retryAfterMs
    if (s === 401 || s === 403) return { kind: 'auth', status: s }
    if (s === 429) return { kind: 'rate_limit', status: s, ...(retry !== undefined ? { retryAfterMs: retry } : {}) }
    if (s === 402) return { kind: 'quota', status: s, ...(retry !== undefined ? { retryAfterMs: retry } : {}) }
    if (s === 408 || s === 504) return { kind: 'timeout', status: s }
    if (s === 400 || s === 404 || s === 422) return { kind: 'invalid_request', status: s }
    if (s >= 500) return { kind: 'server', status: s }
    return { kind: 'transport', status: s }
  }
  if (error instanceof Error && error.name === 'TimeoutError') {
    return { kind: 'timeout' }
  }
  return { kind: 'transport' }
}

/** Today LLM 适配器。 */
export class TodayAdapter extends LlmAdapter {
  private readonly product: TodayProduct
  private readonly skeletonCatalog: ModelCatalog
  private lastCatalog: CatalogCacheEntry[] = []
  private warming?: Promise<void>
  private lastWarmAt = 0
  private lastCatalogFailAt = 0

  constructor(private readonly options: TodayAdapterOptions) {
    super()
    this.product = options.product ?? TODAY
    this.skeletonCatalog = createModelCatalog(
      this.options.accountPool === undefined ? {} : { accountPool: this.options.accountPool },
      {
        product: this.product,
        loadCatalog: () => this.catalog(),
        syncCatalog: () => this.syncCatalogEntries(),
        unknownModelInputModalities: () => ['text'] as const,
      },
    )
  }

  providerInfo(provider: string): LlmProviderInfo {
    const id = typeof provider === 'string' && provider.length > 0 ? provider : this.product.id
    return { id, name: this.product.displayName }
  }

  async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return await this.skeletonCatalog.listModels(provider)
  }

  private catalogRevision = 0

  /**
   * 手动刷新独立于后台刷新器，不改变普通读取的缓存周期。
   *
   * 返回值只在这一轮**至少一个账号真的拿到了上游目录**时为 `true`；
   * 全部失败 / 没有账号时为 `false` —— 调用方据此决定是否用这次读数覆盖聚合快照
   * （失败时旧目录仍保留在 `lastCatalog` / `listModels` 里）。
   */
  async refreshForPanel(): Promise<boolean> {
    return (await this.readCatalog(true)).ok
  }

  /** 管理面板保留全部官方模型。路由只使用 listModels 的可选子集。 */
  listAllModels() {
    const all = new Map<string, TodayModelEntry>()
    for (const { entries } of this.lastCatalog) {
      for (const model of entries) {
        // ⚠️ **同 id 命中时可选条目优先**：受限账号排在前面时，若直接「先到先得」，
        // 面板与聚合会拿受限账号的倍率/名称去展示一个**别的账号可选**的模型。
        // 已选到可选条目后不再被受限条目覆盖（反方向仍允许升级）。
        if (!all.has(model.id) || (all.get(model.id)?.restriction && !model.restriction)) all.set(model.id, model)
      }
    }
    if (!this.lastCatalog.some((entry) => !entry.failed)) void this.warmCatalog()
    return Array.from(all.values(), (model) => {
      const { id, name, description } = toCatalogEntry(model)
      const accountRestrictions: NonNullable<RpcModelListEntry['accountRestrictions']>[number][] = []
      for (const { accountId, entries, failed } of this.lastCatalog) {
        const entry = entries.find((item) => item.id === id)
        if (entry && !entry.restriction) continue
        // ⚠️ 「目录读取失败」不能与「目录里本来没有 / 官方禁用」写成同一个原因：
        // 前者对**每个**模型都产一条限制，面板若显示成「没有该模型」会把 Cookie 401
        // 与网关 5xx 误报成权限问题（2026-12-19 三审 M6）。
        accountRestrictions.push({
          accountId, reason: failed ? 'catalog-failed' : (entry?.restriction ?? 'unavailable'),
          ...(entry?.resetAt ? { resetAt: entry.resetAt } : {}),
        })
      }
      return {
        id, name,
        ...(description ? { description } : {}),
        ...(accountRestrictions.length ? { accountRestrictions } : {}),
      }
    })
  }

  async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const entries = await this.catalog()
    const matched = entries.find((item) => item.id === model)
    const known = TODAY_KNOWN_MODELS.find((m) => m.id === model || m.optionId === model || `model.${m.id}` === model)
    const contextWindow = matched?.contextWindow ?? known?.contextWindow
    const maxTokens = matched?.maxTokens ?? known?.maxTokens
    return {
      provider,
      id: model,
      name: matched?.bareName ?? matched?.name ?? known?.name ?? model,
      inputModalities: ['text'] as const,
      ...(typeof contextWindow === 'number' && contextWindow > 0 ? { context: { contextWindow } } : {}),
      ...(typeof maxTokens === 'number' && maxTokens > 0 ? { defaultMaxTokens: maxTokens } : {}),
    }
  }

  async prepareCall(provider: string, model: string): Promise<{
    model: LlmResolvedModelInfo
    stream: (options: GenerateOptions) => AsyncIterable<StreamChunk>
  }> {
    return { model: await this.resolveModel(provider, model), stream: (o) => this.stream(o) }
  }

  async refreshCatalog(): Promise<readonly CatalogEntry[]> {
    return await this.catalog()
  }

  private syncCatalogEntries(): readonly CatalogEntry[] {
    const seen = new Set<string>()
    const merged: CatalogEntry[] = []
    for (const cached of this.lastCatalog) {
      // ⚠️ `failed` 只表示「**这一次**刷新没读到」（见 catalog 的 catch 分支）：
      //    上一份成功的 entries 会在失败时**保留**（不能把上游 500 当成模型消失），
      //    故这里不能再按 `failed` 跳过整条 —— 否则旧模型仍会被清空。
      for (const entry of cached.entries) {
        if (entry.restriction || seen.has(entry.id)) continue
        seen.add(entry.id)
        merged.push(toCatalogEntry(entry))
      }
    }
    return merged
  }

  private async warmCatalog(): Promise<void> {
    if (this.warming !== undefined) return
    const lastAttemptAt = Math.max(this.lastWarmAt, this.lastCatalogFailAt)
    if (Date.now() - lastAttemptAt < WARM_THROTTLE_MS) return
    this.lastWarmAt = Date.now()
    this.warming = (async () => {
      try {
        await this.catalog()
      } catch {
        // 预热失败静默
      } finally {
        this.warming = undefined
      }
    })()
    await this.warming
  }

  private fetcherForAccount(accountId = ''): typeof fetch {
    return this.options.fetchImpl ?? this.options.fetchFor?.(accountId) ?? getChannelFetcher(this.product.id, accountId)
  }

  private async catalog(force = false): Promise<readonly CatalogEntry[]> {
    return (await this.readCatalog(force)).entries
  }

  private async readCatalog(force: boolean): Promise<{ entries: readonly CatalogEntry[]; ok: boolean }> {
    const revision = force ? ++this.catalogRevision : this.catalogRevision
    const slots = await this.options.slots()
    /**
     * ⚠️ **没有账号时不得清空 `lastCatalog`**（2026-12-19 三审 S4）。
     *
     * `lastCatalog` 现在是 `listAllModels()` 里 `accountRestrictions` 的**唯一**
     * 数据源。清空它，「额度耗尽 / 需会员 / 目录读取失败」这些原因会连带消失，
     * 面板上受限的模型退化成「从未见过」。槽位为空只说明「此刻没有账号可读」，
     * 不构成「账号目录里没有这个模型」的证据（未知 ≠ 否定）。
     */
    if (slots.length === 0) return { entries: [], ok: false }
    const now = Date.now()
    const nextCache: CatalogCacheEntry[] = []
    let anyFailed = false
    let anySuccess = false

    for (const slot of slots) {
      const credentialKey = todayCredentialFingerprint(slot.credential.cookie_raw)
      const cached = this.lastCatalog.find((item) => item.accountId === slot.accountId
        && item.credentialKey === credentialKey)
      if (!force && cached !== undefined && now - cached.at < (cached.failed ? WARM_THROTTLE_MS : CATALOG_TTL_MS)
        && !cached.entries.some((entry) => entry.resetAt !== undefined && entry.resetAt <= now)) {
        nextCache.push(cached)
        if (cached.failed) anyFailed = true
        continue
      }

      try {
        const models = await fetchTodayModels(slot.credential, this.product, {
          fetcher: this.fetcherForAccount(slot.accountId),
          onIgnored: (ignored) => {
            /**
             * ⚠️ **按账号聚合一条**，不逐条刷屏（2026-12-19 双审 M2）：
             * 目录里的 `mode.*` / `custom.*` / 大写 id 本来就会被丢弃，一次目录里
             * 可能有几十条。静默丢弃 + 两站都没有兜底目录（作者设计）= 用户只看到「暂无可用模型」，
             * 库里零字（本次双审的原始问题）。示例只取第一条，够定位形状即可。
             */
            this.options.warn?.(
              `${this.product.id}: 账号 ${slot.accountId} 有 ${ignored.length} 个条目因 ID 形状不符被忽略（示例：${ignored[0]}）`,
            )
          },
        })
        nextCache.push({ at: Date.now(), accountId: slot.accountId, credentialKey, entries: models, failed: false })
        anySuccess = true
      } catch (error) {
        /**
         * ⚠️ **目录读取失败必须留痕**（2026-12-19 双审 M2）。
         *
         * 本条原本是空 `catch`：两站都没有降级目录（作者明确设计），失败 ⇒
         * 选择器「暂无可用模型」，而日志里**一个字都没有** —— 用户与维护者都
         * 无法区分「账号里真没模型」与「这一次读挂了」。
         */
        const status = error instanceof TodayUpstreamError ? error.status : undefined
        this.options.warn?.(
          `${this.product.id}: 账号 ${slot.accountId} 模型目录读取失败（${status === undefined ? '请求失败' : `HTTP ${status}`}），本轮跳过`,
        )
        /**
         * ⚠️ **失败不得把上一份成功目录清空**（2026-12-20 双审 C）：
         * 上游 500 只说明「这一次没读到」，不是「这些模型消失了」。
         * 同一账号 + 同一凭据的旧 entries 原样保留，只把 `failed` 与 `at` 记上
         * ⇒ 60s（`WARM_THROTTLE_MS`）后重试；旧条目照常出现在 `listModels` 里。
         * 冷启动（没有旧条目）才落空失败条目，行为与原来一致。
         */
        if (cached !== undefined && cached.entries.length > 0) {
          nextCache.push({ ...cached, at: Date.now(), failed: true })
        } else {
          nextCache.push({ at: Date.now(), accountId: slot.accountId, credentialKey, entries: [], failed: true })
        }
        anyFailed = true
      }
    }

    // 手动刷新之前开始的慢请求不能覆盖新权限。
    if (revision !== this.catalogRevision) return { entries: this.syncCatalogEntries(), ok: false }
    this.lastCatalog = nextCache
    if (anyFailed) this.lastCatalogFailAt = now
    return { entries: this.syncCatalogEntries(), ok: anySuccess }
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const slots = await this.options.slots(options.model)
    if (slots.length === 0) {
      throw new LlmError(
        `${this.product.id}: 没有可用账号。请在 Jet Hub 的「${this.product.displayName}」面板粘贴浏览器 Cookie 登录。`,
        'MISSING_CREDENTIAL',
      )
    }

    if (hasImages(options.messages)) {
      throw new LlmError(
        `${this.product.id}: 模型 "${options.model}" 不支持图片输入（Today 上游仅接受文本）`,
        'UNSUPPORTED_CONTENT',
      )
    }

    const modelEntry = resolveTodayModelEntry(options.model)
    if (modelEntry === undefined) {
      throw new LlmError(`${this.product.id}: 无效的模型 id "${options.model}"`, 'BAD_REQUEST')
    }

    const prepared = prepareTodayConversation(options)
    if (prepared.fullPrompt.length === 0) {
      throw new LlmError(`${this.product.id}: 请求消息内容为空`, 'BAD_REQUEST')
    }

    /**
     * ⚠️ **本条判据依赖「是否预热过目录」，冷热进程不对称**（2026-12-19 双审 S3）。
     *
     * 冷进程里目录为空 ⇒ **所有账号都 eligible**，同一个固定模型 id 在冷进程
     * 能发、在热进程可能被判 `BAD_REQUEST`。这与作者的「两站都不静默兜底」是同一件事
     * 的两面：结构**不改**（去掉判据等于让两站都随便发），改为让报错**带上目录规模**
     * （「本账号目录 N 项 / 其中可选 M 项」），用户与维护者至少能分辨
     * 「目录里没有」与「目录读挂了」（后者已由 `cached.failed` 的 fail-open 放行，
     * 真正的否定只来自**读成功**的目录）。
     */
    // 聚合可能复用旧候选。已加载过目录时，不能让过期、查询失败的账号绕过权限检查。
    //
    // ⚠️ **新账号窗口**（2026-12-19 三审 M5）：`lastCatalog` 是**按账号**的快照。
    // 新登录 / 换了 Cookie 的账号在里面根本没有条目 ⇒ 下面的判据会把它当成
    // 「目录里没有该模型」直接拒掉，而它其实**一次都没被读过**。故前置重读条件里
    // 必须补一条「有账号（或其凭据指纹）不在快照里」。
    // 性能：`lastCatalog` 是全账号条目，先建 Set 再比，避免 O(slots × entries)。
    const now = Date.now()
    const knownSlots = new Set(this.lastCatalog.map((entry) => `${entry.accountId}\u0000${entry.credentialKey}`))
    const needsRefresh = this.lastCatalog.some((entry) => now - entry.at >= (entry.failed ? WARM_THROTTLE_MS : CATALOG_TTL_MS)
      || entry.entries.some((model) => model.resetAt !== undefined && model.resetAt <= now))
      // 冷进程（`lastCatalog` 为空）**不**在这里拉目录：那本来就走 fail-open，多打一次
      // 全账号目录只是为了得到「未知」，白白多一次请求与一条告警。
      || (this.lastCatalog.length > 0
        && slots.some((slot) => !knownSlots.has(`${slot.accountId}\u0000${todayCredentialFingerprint(slot.credential.cookie_raw)}`)))
    if (needsRefresh) {
      await this.catalog()
    }
    let catalogTotal = 0
    let catalogSelectable = 0
    const eligible = slots.filter((slot) => {
      const cached = this.lastCatalog.find((entry) => entry.accountId === slot.accountId
        && entry.credentialKey === todayCredentialFingerprint(slot.credential.cookie_raw))
      /**
       * ⚠️ **目录读取失败必须 fail-open**（2026-12-19 三审 F1，AGENTS 三态铁律）。
       *
       * 「这个账号的目录里没有该模型」是**否定**，只有真读到一份成功目录才配得上；
       * 而 `cached.failed`（Cookie 401、网关 5xx/429、网络抖动）是**未知**。
       * 把它当否定的后果不是少一次重试：失败条目按 `WARM_THROTTLE_MS` 缓存 60s，
       * 这 60s 内 `catalog()` 不重试、前置重读也不触发 ⇒ 用户看到的是
       * 「没有该模型（目录 0 项）」，而推理端点当时可能完全正常。
       */
      const usable = cached === undefined || cached.failed
        || cached.entries.some((entry) => entry.id === modelEntry.id && !entry.restriction)
      if (cached && !usable) {
        // 两份规模要**出自同一份读数**（分别取 max 会把 A 的总数与 B 的可选数混在一起）。
        if (cached.entries.length > catalogTotal) {
          catalogTotal = cached.entries.length
          catalogSelectable = cached.entries.filter((m) => !m.restriction).length
        }
      }
      return usable
    })
    if (eligible.length === 0) {
      throw new LlmError(
        `${this.product.id}: 当前账号的可用目录中没有该模型「${modelEntry.id}」`
          + `（本账号目录 ${catalogTotal} 项 / 其中可选 ${catalogSelectable} 项）`,
        'BAD_REQUEST',
      )
    }
    const tried = new Set<string>()
    const limited: string[] = []
    for (;;) {
      const slot = eligible.find((s) => !tried.has(s.accountId))
      if (slot === undefined) {
        throw new LlmError(
          `${this.product.id}: 所有账号均受限${limited.length > 0 ? `（${limited.join('、')}）` : ''}`,
          'QUOTA_EXCEEDED',
        )
      }
      tried.add(slot.accountId)
      reportLedgerAccount(this.product.id, slot.accountId)

      let delivered = false
      try {
        for await (const chunk of this.streamVia(slot, modelEntry, prepared, options.signal)) {
          delivered = true
          yield chunk
        }
        return
      } catch (error) {
        if (delivered) throw error
        if (isAbortLike(error, options.signal)) throw error

        const classified = classifyTodayError(error)
        const wrapped = this.toLlmError(error, classified.kind, classified.status, classified.retryAfterMs)

        if (classified.kind === 'invalid_request' || classified.kind === 'timeout') {
          throw wrapped
        }
        if (classified.kind === 'auth') {
          if (tried.size >= eligible.length) throw wrapped
          limited.push(`${slot.accountId}(认证失败)`)
          continue
        }
        if (classified.kind === 'server' || classified.kind === 'transport') {
          this.options.warn?.(`${this.product.id}: 账号 ${slot.accountId} ${classified.kind}，换下一个`)
          if (tried.size >= eligible.length) throw wrapped
          continue
        }

        // rate_limit / quota：写入冷却并换下一个账号
        const defaultCooldown = classified.kind === 'quota' ? 5 * 60_000 : 60_000
        const resetAtMs = classified.retryAfterMs !== undefined
          ? Date.now() + Math.max(0, Math.min(classified.retryAfterMs, 30 * 60_000))
          : Date.now() + defaultCooldown
        await this.options.markLimited?.(slot.accountId, options.model, resetAtMs)
        limited.push(`${slot.accountId}(${classified.kind})`)
        if (tried.size >= eligible.length) throw wrapped
      }
    }
  }

  private toLlmError(error: unknown, kind: FailureKind, status?: number, retryAfterMs?: number): LlmError {
    if (error instanceof LlmError) return error
    const msg = error instanceof Error ? error.message : String(error)
    const code = kind === 'auth'
      ? 'AUTH'
      : kind === 'rate_limit'
        ? 'RATE_LIMIT'
        : kind === 'quota'
          ? 'QUOTA_EXCEEDED'
          : kind === 'timeout'
            ? 'TIMEOUT'
            : kind === 'invalid_request'
              ? 'BAD_REQUEST'
              : 'SERVER'
    const suffix = kind === 'auth'
      ? `（Cookie 可能已过期，请在「${this.product.displayName}」面板更新 Cookie）`
      : ''
    return new LlmError(`${this.product.id}: ${msg}${suffix}`, code, {
      ...(status !== undefined ? { status } : {}),
      ...(retryAfterMs !== undefined && retryAfterMs > 0 ? { providerRetryAfterMs: retryAfterMs } : {}),
    })
  }

  private async *streamVia(
    slot: TodaySlot,
    modelEntry: TodayModelEntry,
    prepared: PreparedTodayConversation,
    signal?: AbortSignal,
  ): AsyncIterable<StreamChunk> {
    const fetcher = this.fetcherForAccount(slot.accountId)
    const reqOpts = { fetcher, ...(signal ? { signal } : {}) }

    await ensureTodayModelOption(slot.credential, this.product, modelEntry.optionId, reqOpts)

    const prefixKey = prepared.prefixTurns.length > 0 && prepared.incrementalPrompt.length > 0
      ? computeThreadSessionKey(this.product.id, slot.accountId, prepared.systems, prepared.prefixTurns)
      : undefined
    let cachedSession = prefixKey !== undefined ? lookupThreadSession(prefixKey) : undefined
    let sent: TodaySentMessage
    if (cachedSession !== undefined) {
      try {
        sent = await sendTodayMessage(slot.credential, this.product, prepared.incrementalPrompt, {
          ...reqOpts,
          threadId: cachedSession.threadId,
        })
      } catch (err) {
        if (err instanceof TodayUpstreamError && err.status === 404) {
          if (prefixKey !== undefined) threadSessionCache.delete(prefixKey)
          cachedSession = undefined
          sent = await sendTodayMessage(slot.credential, this.product, prepared.fullPrompt, reqOpts)
        } else {
          throw err
        }
      }
    } else {
      sent = await sendTodayMessage(slot.credential, this.product, prepared.fullPrompt, reqOpts)
    }

    // 通过异步队列在轮询过程中实时吐出增量分片
    const queue: string[] = []
    let notify: (() => void) | undefined
    let finished = false
    let pollError: unknown
    let pollResult: TodayPollResult | undefined

    const wake = () => {
      if (notify !== undefined) {
        const fn = notify
        notify = undefined
        fn()
      }
    }

    const pollTask = pollTodayReply(slot.credential, this.product, sent.threadId, {
      ...reqOpts,
      ...(sent.messageId !== undefined ? { userMessageId: sent.messageId } : {}),
      clientMessageId: sent.clientMessageId,
      ...(cachedSession !== undefined ? { excludeAssistantIds: cachedSession.assistantIds } : {}),
      onDelta: (delta) => {
        if (delta.length > 0) {
          queue.push(delta)
          wake()
        }
      },
    }).then(
      (res) => {
        pollResult = res
        finished = true
        wake()
      },
      (err) => {
        pollError = err
        finished = true
        wake()
      },
    )

    // DSML 提取器：把模型按注入提示词输出的 `<invoke>` 块解析成结构化 tool-call，
    // 让 harness 真正执行它们（接入前整段 DSML 都只当正文吐出，模型「停住不动」）。
    //
    // Today 上游是纯文本轮询、无独立 reasoning 通道，模型把思考写在 `<thought>` 里；
    // 提取器把两种内容**分别**交回（`reasoning` / `text`）⇒ 本适配器也**分别**建块：
    //   - `<thought>` 内容 → 独立 `reasoning` 块（`reasoning-delta`，UI 的 Think 区）
    //   - 其余正文        → `text` 块
    // ⚠️ **绝不能把两者拼成 `reasoning + text` 一起发 `text-delta`**（PR #253 双审
    //    B2 实测）：`正文甲<thought>内部推理</thought>正文乙` 会被重排成
    //    「内部推理正文甲正文乙」—— 推理跑到正文前面，用户看到的回答顺序错乱。
    //    两路分块后 text 恰好是「正文甲正文乙」、reasoning 恰好是「内部推理」。
    const dsmlExtractor = new DsmlContentExtractor()
    // ⚠️ 第二道防线：`createDsmlMarkerNormalizer`（流式安全版 `fixDsmlMarkers`）。
    //
    // 提取器内部已对**整段累积缓冲**跑过 `normalizeDsmlText`（协议级归一），所以这
    // 一层在正常路径上是**幂等的**（规范形再过一遍逐字节不变）；它真正的价值是兜住
    // 「坏标记被上游切成多帧」这一类 —— `push()` 会把可能构成模式前缀的尾部**扣住**
    // 不发，等拼齐再判，逐帧出口自己做不到这件事（见 `createDsmlMarkerNormalizer`
    // 的注释）。同时本文件是正文出口之一，`dsml-normalizer-coverage.spec.ts` 的
    // ②③ 两条守卫按标识符判据要求每个出口都调用 `dsmlFix` 与 `dsmlFix.flush()`。
    const dsmlFix = createDsmlMarkerNormalizer()
    let nextIndex = 0
    let textStarted = false
    let textIndex = -1
    let textBody = ''
    let reasoningStarted = false
    let reasoningIndex = -1
    let reasoningBody = ''
    const toolBlocks: Array<{ index: number; id: string; name: string; arguments: string }> = []
    /** 解析到了但被 `hasUsableToolName` 过滤掉的调用数（见下方 finish 判据）。 */
    let droppedUnnamed = 0

    for (;;) {
      while (queue.length > 0) {
        const delta = queue.shift()!
        const extracted = dsmlExtractor.feed(delta)
        // 推理出口：独立的 `reasoning` 块（与 `llm-adapter.ts` 的 reasoning 出口同形）。
        // 提取器已对缓冲做过协议级归一，推理侧不再串 `dsmlFix`（那是正文出口的防线，
        // 两个流共用同一个实例会让各自的待定缓冲互相污染）。
        if (extracted.reasoning.length > 0) {
          if (!reasoningStarted) {
            reasoningStarted = true
            reasoningIndex = nextIndex++
            yield { type: 'block-start', index: reasoningIndex, blockType: 'reasoning' }
          }
          reasoningBody += extracted.reasoning
          yield { type: 'reasoning-delta', index: reasoningIndex, text: extracted.reasoning }
        }
        // 正文出口：先过第二道防线。`push()` 返回的才是「可安全下发」的部分 ——
        // 它可能为空串（尾部被扣住等下一帧），此时**不能**建块也不能发 delta。
        if (extracted.text.length > 0) {
          const visible = dsmlFix.push(extracted.text)
          if (visible.length > 0) {
            if (!textStarted) {
              textStarted = true
              textIndex = nextIndex++
              yield { type: 'block-start', index: textIndex, blockType: 'text' }
            }
            textBody += visible
            yield { type: 'text-delta', index: textIndex, text: visible }
          }
        }
        for (const call of extracted.toolCalls) {
          // 名字不可用的调用**一个 chunk 都不发**（否则 `BlockAssembler` 会组装出
          // `name:''` 的块污染会话，上游 400 code 11133 会拒绝之后每一次请求），
          // 但**必须计数**：若整轮别无可用的调用，finish 判据要靠它（见流尾）。
          if (!hasUsableToolName(call.name)) {
            droppedUnnamed += 1
            continue
          }
          const index = nextIndex++
          // DSML 语法没有 provider 签发的 call id，必须自己生成**唯一** id：
          // harness 的 tool/call ↔ tool/result 配对与 web UI 的工具行渲染都以
          // callId 为 key。早期实现用 `dsml_${index}`（index 每轮从 0 起）⇒ 跨轮
          // 重复，`resolveToolPairing` 的 `allResultIds` 是**整批 messages 的全局
          // Set**，上一轮悬空 call 会被本轮同名结果「认领」（PR #253 双审 C5）。
          // 沿用 `llm-adapter.ts` 的 `dsml-${randomUUID()}` 先例。
          const id = `dsml-${randomUUID()}`
          toolBlocks.push({ index, id, name: call.name, arguments: call.arguments })
          yield { type: 'block-start', index, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index, id: ToolCallId(id), name: call.name, argumentsDelta: call.arguments }
        }
      }
      if (finished) break
      await new Promise<void>((resolve) => { notify = resolve })
    }

    await pollTask
    if (pollError !== undefined) throw pollError

    const result = pollResult ?? { text: '', rewritten: false }
    let authoritativeText: string | undefined
    if (!result.rewritten) {
      const flushed = dsmlExtractor.flush()
      // 推理残余同样走 reasoning 块（`<thought>` 恰好被流尾截断时）。
      if (flushed.reasoning.length > 0) {
        if (!reasoningStarted) {
          reasoningStarted = true
          reasoningIndex = nextIndex++
          yield { type: 'block-start', index: reasoningIndex, blockType: 'reasoning' }
        }
        reasoningBody += flushed.reasoning
        yield { type: 'reasoning-delta', index: reasoningIndex, text: flushed.reasoning }
      }
      // 正文残余：`push()` 交出归一化后的文本，再 `flush()` 把归一化器**自己**扣住的
      // 尾部一并放行 —— 少了 `flush()`，恰好以 `<`、`<｜`、`DSML｜` 结尾的正文
      // 会永久卡在待定缓冲里（守卫 ③ 锁的就是这件事）。
      const tail = dsmlFix.push(flushed.text) + dsmlFix.flush()
      if (tail.length > 0) {
        if (!textStarted) {
          textStarted = true
          textIndex = nextIndex++
          yield { type: 'block-start', index: textIndex, blockType: 'text' }
        }
        textBody += tail
        yield { type: 'text-delta', index: textIndex, text: tail }
      }
    } else {
      // 上游发生了非前缀改写：丢弃旧缓冲、绝不再切片追加错串；以终态权威全文收尾。
      // 工具块基于流式 delta 已发出，无法撤回，维持原样；正文以权威全文覆盖。
      //
      // ⚠️ 本分支的正文**刻意不走提取器**：`result.text` 是上游的**终态权威全文**，
      //    与提取器手里那份流式增量无关（再喂一遍会重复解析、并可能吐出半个块）。
      //    `fixDsmlMarkers` 已在下面整串归一化，故正文侧不需要流式归一化器参与。
      //    但归一化器**仍须 flush**（守卫 ③、以及「任何出口都不许丢尾部」的契约）：
      //    它扣住的待定缓冲来自**已作废的旧增量**，权威全文会整体覆盖正文，
      //    故这些字符直接丢弃、不再并入正文（并入会与权威全文重复）。
      dsmlExtractor.flush()
      dsmlFix.flush()
      authoritativeText = fixDsmlMarkers(result.text)
      if (!textStarted && authoritativeText.length > 0) {
        textStarted = true
        textIndex = nextIndex++
        yield { type: 'block-start', index: textIndex, blockType: 'text' }
        yield { type: 'text-delta', index: textIndex, text: authoritativeText }
      }
    }

    if (reasoningStarted) {
      yield { type: 'block-end', index: reasoningIndex, block: { type: 'reasoning', text: reasoningBody } }
    }
    if (textStarted) {
      yield { type: 'block-end', index: textIndex, block: { type: 'text', text: authoritativeText ?? textBody } }
    }
    for (const tb of toolBlocks) {
      yield {
        type: 'block-end',
        index: tb.index,
        block: { type: 'tool-call', id: ToolCallId(tb.id), name: tb.name, arguments: normalizeToolArguments(tb.arguments) },
      }
    }

    if (result.text.length > 0) {
      const nextTurns: PreparedTurn[] = [
        ...prepared.turns,
        { roleKey: 'assistant', label: '助手', text: result.text },
      ]
      const nextKey = computeThreadSessionKey(this.product.id, slot.accountId, prepared.systems, nextTurns)
      rememberThreadSession(nextKey, sent.threadId, cachedSession?.assistantIds, result.messageId)
    }

    const blockCount = (textStarted ? 1 : 0) + (reasoningStarted ? 1 : 0) + toolBlocks.length
    // ⚠️ **空名调用不得静默消失**（PR #253 双审 B3 / M6）。
    //
    // 名字不可用的调用一个 chunk 都不发（理由见流内过滤处），但这带来一个坑：
    // 若整轮**只有**这种调用，harness 收到的是「有正文 + finish=stop」⇒ 以为模型
    // 正常答完了、本轮结束（无正文时更会落到 `error/EMPTY_RESPONSE`）—— 模型本意
    // 明明是调工具，用户看到的却是「无报错中断」或「整块内容凭空消失」。这违反
    // `dsml.ts` 的元规则「宁可漏判不可误伤」。
    //
    // 修法照 `llm-adapter.ts` 的 `droppedUnnamedCalls` 先例：报 `max-tokens`
    // （可重试），harness 会重试本轮而不是把它当成终态。
    // ⚠️ 必须在 `resolveEmptyResponseReason` **之前**判定 —— 那个 helper 只在
    //    `kind === 'stop'` 时改写，先算 stop 会让它把这条判据吃掉。
    if (droppedUnnamed > 0 && toolBlocks.length === 0) {
      this.options.warn?.(
        `${this.product.id}: 模型输出了 ${droppedUnnamed} 个无工具名的调用，已丢弃并改报 max-tokens 以便重试`,
      )
    }
    const reason = toolBlocks.length > 0
      ? { kind: 'tool-calls' as const }
      : droppedUnnamed > 0
        ? { kind: 'max-tokens' as const }
        : resolveEmptyResponseReason({ kind: 'stop' as const }, blockCount)
    yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 0 } }
    yield { type: 'finish', reason }
  }
}

/** 在 `ctx.llm` 上注册 Today 路由（幂等）。 */
export function registerTodayLlm(ctx: Context, options: TodayAdapterOptions): TodayAdapter {
  const adapter = new TodayAdapter(options)
  registerAdapterIdempotent(ctx.llm, [(options.product ?? TODAY).id], adapter)
  return adapter
}
