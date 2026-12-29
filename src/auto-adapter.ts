/**
 * Jet Hub「自动」适配器 —— 一个模型名用整池，按临期优先。
 *
 * ## 它解决什么
 *
 * 对标 OmniRoute 的 `auto`：模型选择器里只挂一个 `jet-hub-auto/auto`，请求进来时现场
 * 从多个 provider 的账号池里挑「积分最快作废」的那个 provider 发出去。临期的先烧、
 * 长期的留着 —— 这正是用户要的「当天/临期过期的优先使用」。
 *
 * ## 为什么只选 provider、不选账号
 *
 * 每个 provider 的适配器**自己**就会按临期/限流在它的账号间轮转（buddy/loomy 走
 * `*-balance-selector`，其余走 `getAvailableAccount` + 429 换号）。auto 若再替它们
 * 选账号，等于把同一件事做两遍、还要往账号池里塞「强制账号」的旁路（易与手动顺序、
 * 永久积分锁定打架）。所以 auto 只做**跨 provider** 的那一层：谁最快作废用谁。
 *
 * ## 临期判据（每个 provider 折算成一个「最早失效时刻」，升序取最小）
 *
 * | provider | 有可用余额时的失效时刻 |
 * |---|---|
 * | codearts | **`Infinity`（长期）** —— 接口不下发到期时间，见下 |
 * | loomy | 有今日赠送 → 当日 24:00；只剩永久 → Infinity |
 * | zcode | 各桶 `expiresAt` 的最小值；无桶但有可领 → 当日 24:00 |
 * | buddy / workbuddy | 有效资源包 `deductionEndTime` 的最小值 |
 *
 * ⚠️⚠️ **codearts 一栏已从「当日额度，UTC+8 当日 24:00」改为「长期（Infinity）」**
 * （2026-10-07，用户报障）。旧口径是**臆造**：实测 `statistics/plugin` 对资源包的
 * `cycleStartTime` / `cycleEndTime` / `expiredTime` **三个字段全为空**
 *（`codearts-credits.ts` 的注释也写明「不下发……不臆造一个到期时间」），
 * 而官方文档说的是签到积分「自发放起 30 天内有效」—— 两者都不是「今天 24:00」。
 * 后果是 codearts 在排序里**永远排最前**，抢走真正临期的额度。
 * 详见 `aggregate-expiry.ts` 的 `codeArtsExpiry` 注释。
 *
 * 只有永久/长期积分的 provider 折算成 `Infinity`（排最后，但不剔除 —— 没有临期号时
 * 仍要用它）。查询失败 / 无启用账号的 provider 折算成 `-1`（**剔除**，不参与排序）。
 *
 * ## 缓存与失效
 *
 * 一次「选 provider」的结果缓存 {@link AUTO_CHOICE_TTL_MS}（默认 60 秒，与既有余额
 * 缓存同量级）：跨 provider 的余额探测有网络成本，每分钟一次足够。⚠️ 这不破坏
 * 「临期优先」的语义 —— 一分钟内积分不会凭空作废；而 provider **内部**换号不受本
 * 缓存影响（那是各适配器每次请求现做的）。
 *
 * @module src/auto-adapter.ts
 */

import type { Context } from '@deepseek-ai/cordis'
import { LlmError } from './llm-error-compat.js'
import { LlmAdapter, ReasoningEffortId, contentHasImage } from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { isPolicyBlockedAccount, type AccountPool } from './account-pool.js'
import { registerAdapterIdempotent } from './llm-register-compat.js'
import { translateReasoningEffort } from './reasoning-ladder.js'
// ⚠️ 选型口径的**唯一权威**是 `aggregate-core.ts`（哨兵语义 / 排序 / 倍率解析）；
// 本文件与 `aggregate-adapter.ts` 都只是它的调用方 —— 抽出原因（本仓库对「同一
// 语义两套实现」的红线）与全部真实缺陷记录见该文件模块头。**不要**在本文件另写一份。
import {
  NEVER,
  UNUSABLE,
  estimateAggregateInputTokens,
  pickSoonestProvider,
  priceFactorFromName,
} from './aggregate-core.js'
export { pickSoonestProvider, priceFactorFromName } from './aggregate-core.js'
// 「目标收下请求却零输出」的判据与目标级冷却（issue IKJW31 的 B 方案）。
// ⚠️ 判据的**唯一权威**在那个模块（纯函数、零 IO）；本文件只负责接线。
import {
  emptyZeroOutputProbe,
  isTargetCoolingDown,
  isZeroOutputWallHit,
  noteChunk,
  noteZeroOutputHit,
  zeroOutputKey,
  ZERO_OUTPUT_COOLDOWN_MS,
  type ZeroOutputCooldownMap,
} from './zero-output-guard.js'
// ⚠️ 临期折算的**唯一权威**是 `aggregate-expiry.ts`：本文件的 `expiryOf` 只是它的
// **薄委托**（只提供 auto 的取号方式）。四个 `*Expiry` 折算函数 Task 7 已**搬移**到
// 那里（不是复制）—— 两份同义实现必然漂移（AGENTS.md 首条判据的静默失效）。
import { createExpiryProbe } from './aggregate-expiry.js'

/** 注册到 ctx.llm 的 provider 路由，也是 providerInfo().id（DSH 校验二者相等）。 */
export const AUTO_PROVIDER = 'jet-hub-auto'

/** 对外的唯一模型名。 */
export const AUTO_MODEL = 'auto'

/** 一次跨 provider 选型的缓存时长（毫秒）。 */
export const AUTO_CHOICE_TTL_MS = 60_000

export const AUTO_FALLBACK_CONTEXT_WINDOW = 200_000

export const AUTO_CONTEXT_OVERFLOW_TTL_MS = 10 * 60_000

export const AUTO_CONTEXT_WINDOW_TTL_MS = AUTO_CHOICE_TTL_MS

export const AUTO_MIN_COMPACTION_SAFE_WINDOW = 78_020

export const AUTO_OVERFLOW_SAFE_WINDOW = 96_000

export const AUTO_OVERFLOW_SAFE_RATIO = 0.65

const AUTO_RESOLVE_CONCURRENCY = 8

interface ReportedWindowSummary {
  readonly cleanWidest: number | undefined
  readonly learnedFallback: number | undefined
  readonly window: number | undefined
}

interface PoolAccountLike {
  readonly id?: string
  readonly enabled?: boolean
  readonly policyBlockedAtMs?: number
  readonly modelRateLimits?: Record<string, { until?: number; blockedUntil?: number } | number>
}

function isAccountEntryAvailableFor(
  entry: PoolAccountLike,
  model: string,
  now: number,
): boolean {
  if (entry.enabled === false) return false
  if (isPolicyBlockedAccount(entry)) return false
  const raw = entry.modelRateLimits?.[model]
  if (raw !== undefined) {
    const until = typeof raw === 'number' ? raw : (raw?.until ?? raw?.blockedUntil ?? 0)
    if (typeof until === 'number' && until > now) return false
  }
  return true
}

function isPositiveWindow(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

function maxPositiveWindow(...values: ReadonlyArray<number | undefined>): number | undefined {
  let widest: number | undefined
  for (const value of values) {
    if (isPositiveWindow(value) && (widest === undefined || value > widest)) widest = value
  }
  return widest
}

function withSafeCompactionBudget(
  info: LlmResolvedModelInfo,
  contextWindow: number,
): LlmResolvedModelInfo {
  const copy: LlmResolvedModelInfo = { ...info }
  const declared = info.defaultMaxTokens
  if (typeof declared !== 'number' || !Number.isFinite(declared) || declared <= 0) return copy
  const maxSafeReserve = Math.floor(contextWindow - AUTO_MIN_COMPACTION_SAFE_WINDOW)
  if (maxSafeReserve <= 0) {
    delete copy.defaultMaxTokens
  } else if (declared > maxSafeReserve) {
    copy.defaultMaxTokens = maxSafeReserve
  }
  return copy
}

function mergeWindowSummaries(
  a: ReportedWindowSummary,
  b: ReportedWindowSummary,
): ReportedWindowSummary {
  const cleanWidest = maxPositiveWindow(a.cleanWidest, b.cleanWidest)
  const learnedFallback = maxPositiveWindow(a.learnedFallback, b.learnedFallback)
  return {
    cleanWidest,
    learnedFallback,
    window: cleanWidest ?? learnedFallback,
  }
}

function raceWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return promise
  signal.throwIfAborted()
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      if (signal.reason instanceof Error) {
        reject(signal.reason)
      } else {
        const error = new Error('The operation was aborted')
        error.name = 'AbortError'
        reject(error)
      }
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

function isAutoAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted === true) return true
  if (error === null || typeof error !== 'object') return false
  const candidate = error as { name?: unknown; code?: unknown; message?: unknown }
  if (candidate.name === 'AbortError' || candidate.code === 'ABORTED') return true
  const message = typeof candidate.message === 'string' ? candidate.message : ''
  return /aborted request|HTTP_?499/i.test(message)
}

function isMeaningfulVisibleChunk(chunk: StreamChunk): boolean {
  if (chunk.type === 'block-start' || chunk.type === 'usage' || chunk.type === 'finish') return false
  if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
    return typeof chunk.text === 'string' && chunk.text.length > 0
  }
  if (chunk.type === 'tool-call-delta') return true
  if (chunk.type === 'block-end') {
    const block = chunk.block as { type?: unknown; text?: unknown } | undefined
    if (block === undefined || block === null) return false
    if (block.type === 'text' || block.type === 'reasoning') {
      return typeof block.text === 'string' && block.text.length > 0
    }
    return true
  }
  return true
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = cursor
      cursor += 1
      if (index >= items.length) return
      results[index] = await fn(items[index]!)
    }
  })
  await Promise.all(workers)
  return results
}

/**
 * v1 接入的 provider（顺序即「并列最早失效时」的兜底优先级）。
 *
 * 其余 provider（qoder / trae / cline / …）结构上留好接口但不接入：它们没有跨账号
 * 的到期余额探测端点，接进来只能算成 Infinity 永远垫底，不如先不放。
 *
 * ⚠️ `marvis` 2026-11-10 集成审计 Minor 4 补入：它的钱包就是跨账号的到期余额
 * 探测端点（`aggregate-expiry.ts` 的 `marvisExpiry`），完全满足本表的纳入
 * 标准。不接入时它**永不**被 auto 选中，而日志里一个字都没有 —— 用户只会
 * 发现「auto 从来不用那个有 1000 万额度的号」。
 */
export const AUTO_PROVIDERS = [
  'codearts',
  'loomy',
  'zcode',
  'buddy',
  'workbuddy',
  'marvis',
] as const

/** 一次选型的结果：目标 provider + 目标模型 id。 */
interface AutoChoice {
  provider: string
  model: string
}

/**
 * 一次转发的目标：provider + 模型 + **该模型声明的思考档位 id**。
 *
 * ⚠️ `efforts` 必须在 `prepareCall` 阶段备好（那里才有 `resolveModelInfo` 的
 * 结果），因为 `stream` 闭包是**同步**的（见 `PreparedAdapterCall` 契约），
 * 拿不到 await 的机会。
 */
interface DispatchTarget extends AutoChoice {
  /** 目标模型声明的档位 id（空 = 该模型不声明任何思考档位）。 */
  efforts: readonly string[]
  /**
   * **该目标自己**的临期失效时刻（`Infinity` = 只有长期积分）。
   *
   * ⚠️⚠️ 必须是「目标自己的」，不能借用主胜者的 `lastExpiryAt`——真实缺陷
   * （PR !84 复审实测，用户可见）：带图改道时主胜者（如 buddy）与实际发往的目标
   * （如 codearts）**不是同一个渠道**，两者临期时刻互不相干。徽标把渠道显示成
   * 改道后的 codearts，却把倒计时显示成 buddy 的到期时间 —— 张冠李戴。
   * 实测：codearts 真实 `900`，徽标却显示主胜者 buddy 的 `100`。
   *
   * 语义上它就是「这个 provider 的这条候选额度何时作废」，与聚合的候选序同一口径
   * （都来自 `expiryOf`）。
   */
  expiryAt?: number
  contextWindow?: number
  imageCapable?: boolean
}

interface CatalogCandidateModel {
  readonly id: string
  readonly price: number
  readonly imageCapable: boolean
  readonly contextWindow?: number
}

/** auto 适配器对外只挂一个模型；真实能力在选型后从目标 provider 借用。 */
const AUTO_MODEL_INFO: LlmModelInfo = {
  provider: AUTO_PROVIDER,
  id: AUTO_MODEL,
  name: 'Auto（临期优先 · 整池）',
  description: '自动选择积分最快作废的 provider，把临期额度先用掉。',
  inputModalities: ['text', 'image'],
}

export interface AutoAdapterOptions {
  accountPool: AccountPool
  /** 注入的当前时刻（测试用）。 */
  now?: () => number
  /** 选型缓存时长（测试用）。 */
  ttlMs?: number
  /**
   * 临期折算的缓存时长（测试用）。
   *
   * ⚠️ 既有单测依赖「每次调用都真探」的语义（它们断言 `getAvailableAccount` 的
   * 调用次数），故那里传 `0` 关掉缓存。**生产不传** ⇒ 用默认
   * `EXPIRY_CACHE_TTL_MS`（60 秒）。
   */
  expiryTtlMs?: number
  /**
   * **共享**的临期探针（装配层建一个，aggregate 与 auto 共用）。
   *
   * ## ⚠️ 为什么需要它（真实缺陷，对抗审计实测证伪）
   *
   * 初版 `AutoAdapter` 内部**自己建一个** probe，而 `index.ts` 又为 aggregate
   * 建了**另一个** ⇒ 两份独立缓存：① 同一渠道被折算两次（白打两次上游）；
   * ② 缓存失效要清两次，漏一次就让「刚登录的账号最长 60 秒对路由不可见」。
   *
   * ⚠️ 不传时仍自建（保持既有单测/独立使用可用）。
   */
  expiryProbe?: ReturnType<typeof createExpiryProbe>
}

/** Jet Hub 自动适配器。 */
export class AutoAdapter extends LlmAdapter {
  /** 缓存的一次选型结果（含计算时刻）。 */
  private cached: { at: number; choice: AutoChoice } | undefined
  /** 缓存的「auto 借用目标能力」的元数据（与 choice 同生命周期）。 */
  private cachedInfo: LlmResolvedModelInfo | undefined
  /**
   * 惰性建的临期探针（**复用同一实例** ⇒ 折算缓存跨调用生效）。
   *
   * ⚠️ 旧实现在 `expiryOf` 里每次新建 ⇒ 缓存永不命中 ⇒ 每次请求都重打上游。
   */
  private expiryProbeInstance: ReturnType<typeof createExpiryProbe> | undefined

  /**
   * 「目标收下请求却零输出」的目标级冷却表（issue IKJW31 的 B 方案）。
   *
   * ⚠️ **纯内存、进程内、不落盘**：它优化的是「本次运行内别再三连撞同一堵墙」，
   * 重启后重新试探是**正确**行为 —— 用户可能已升级插件、上游可能已扩容，
   * 落盘只会让一次误判跨重启生效。
   * ⚠️ 语义与账号池的 `modelRateLimits` **不同**：那些记在**账号**上，本表记在
   * **目标**（provider + model）上 —— 越墙换账号无用（账号无关），换目标才有用。
   */
  private zeroOutputCooldowns: ZeroOutputCooldownMap = new Map()
  private readonly contextOverflowByCandidate = new Map<string, { tokens: number; at: number }>()
  private readonly knownExpiryByProvider = new Map<string, { expiry: number; at: number }>()
  private readonly lastEnabledAccountsByProvider = new Map<string, string>()
  private cacheEpoch = 0
  private readonly eventDisposers: Array<() => void> = []
  private probedCandidatesCache: {
    at: number
    epoch: number
    candidates: ReadonlyArray<{
      provider: string
      model: string
      contextWindow?: number
    }>
  } | undefined
  private rankedTargetsCache: {
    at: number
    epoch: number
    mainKey: string
    signature: string
    targets: readonly DispatchTarget[]
  } | undefined
  private rankedTargetsInFlight: {
    epoch: number
    mainKey: string
    signature: string
    promise: Promise<readonly DispatchTarget[]>
  } | undefined
  private readonly modelCapabilityCache = new Map<string, {
    at: number
    efforts: readonly string[]
    contextWindow?: number
    imageCapable: boolean
  }>()
  private readonly modelCapabilityInFlight = new Map<string, Promise<{
    efforts: readonly string[]
    contextWindow?: number
    imageCapable: boolean
  }>>()

  constructor(private readonly ctx: Context, private readonly options: AutoAdapterOptions) {
    super()
    const emitter = ctx as unknown as { on?: (event: string, listener: () => void) => unknown }
    if (typeof emitter.on === 'function') {
      const invalidate = (): void => {
        this.invalidateAllCaches()
      }
      const stopAdapters = emitter.on('llm/adapters-updated', invalidate)
      if (typeof stopAdapters === 'function') this.eventDisposers.push(stopAdapters as () => void)
      const stopModels = emitter.on('llm/models-updated', invalidate)
      if (typeof stopModels === 'function') this.eventDisposers.push(stopModels as () => void)
    }
  }

  dispose(): void {
    while (this.eventDisposers.length > 0) {
      const stop = this.eventDisposers.pop()
      try { stop?.() } catch {}
    }
  }

  private invalidateAllCaches(): void {
    this.cacheEpoch += 1
    this.cached = undefined
    this.cachedInfo = undefined
    this.knownExpiryByProvider.clear()
    this.probedCandidatesCache = undefined
    this.rankedTargetsCache = undefined
    this.rankedTargetsInFlight = undefined
    this.modelCapabilityCache.clear()
    this.modelCapabilityInFlight.clear()
    if (this.options.expiryProbe === undefined) {
      this.expiryProbeInstance = undefined
    }
  }

  providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: 'Jet Hub 自动（临期优先）' }
  }

  /**
   * 最近一次**实际发出**的目标（含带图改道）；未发过任何请求时为 `undefined`。
   *
   * ⚠️ 上游 `ba10f4f` 重写 aggregate 时把本字段与 {@link lastExpiryAt} 一并删掉了，
   * 于是 `usage.badge` 对 `jet-hub-auto` 的改写逻辑（宿主端）失去数据来源、
   * 整块被删 ⇒ **旧 auto 的用量徽标彻底消失**（用户报障 2026-10-08：「也没胶囊了？」）。
   * 这里补回来。消费方是 `jet-hub-rpc.ts` 的 `usage.badge`（经 `autoAdapter` 注入）。
   */
  private lastDispatch: {
    provider: string
    model: string
    at: number
    viaImageFallback: boolean
    expiryAt?: number
  } | undefined

  /** 最近一次选型胜者的失效时刻（毫秒）—— 徽标的临期倒计时用。 */
  private lastExpiryAt: number | undefined

  /**
   * 「渠道 + 模型 → 倍率」的临时表 —— 由 {@link firstModelOf} 在**已经算过**倍率的
   * 那一轮目录循环里顺带写入（零额外请求）。
   *
   * ## ⚠️ 为什么要有它（用户报障 2026-10-08「没倍率显示？」）
   *
   * auto 是**跨渠道**的单一模型名，它自己没有倍率：倍率取决于**本次选中谁**。
   * 而模型选择器显示的是 `listModels` 的**静态**名字（对所有请求都一样），
   * 往那里写死一个倍率就是**编造**（`buddy.ts:494` 的既有判据：编造倍率比不显示更糟）。
   * ⇒ 倍率只能显示在**胶囊**里（那里显示的正是「这次实际用了谁」），
   *   而胶囊的数据来自 `lastDispatch`，故倍率必须在分发时可得。
   *
   * ## 为什么用表而不是在分发时重查目录
   *
   * `firstModelOf` 已经为了「挑最便宜的模型」把整个目录读了一遍并算出了倍率
   *（`priceFactorFromName`）；重查一次等于**再打一轮上游目录接口**，纯粹浪费。
   *
   * ⚠️ 只做缓存用途，**不参与任何选型判据**（选型只看 `price` 的排序结果，
   *   见 `firstModelOf` 的 `best`）。表项无上限问题：键是「渠道 + 模型」，
   *   而渠道数与模型数都是目录级的小常量。
   */
  private readonly priceByModel = new Map<string, number>()

  /** 记下某渠道某模型的倍率（键含渠道，避免同名模型跨渠道串价）。 */
  private rememberPrice(provider: string, model: string, price: number): void {
    this.priceByModel.set(`${provider}\u0000${model}`, price)
  }

  /**
   * 查已记下的倍率；查不到回 `undefined`（**不猜、不重查**）。
   *
   * ⚠️ 查不到是**正常**情形：宿主刚重启、还没走过选型时表是空的。
   *    调用方（`usage.badge`）必须能接受「没有倍率」而不是显示一个编造的值。
   */
  priceOf(provider: string, model: string): number | undefined {
    return this.priceByModel.get(`${provider}\u0000${model}`)
  }

  /**
   * 交给 RPC 层的**自包含状态入口**（`usage.badge` 对 `jet-hub-auto` 的改写用）。
   *
   * ## ⚠️ 为什么是一个聚合方法，而不是把三个成员直接暴露出去
   *
   * `jet-hub-rpc.ts` 只需经 `modelAdapters['jet-hub-auto']` 拿到一个**结构化**接口
   * （它不该 import 具体适配器类，见 `ModelCatalogSource` 的注释）。这里把
   * 「真实历史 / 预测 / 倍率」三件事收成一个方法，好处是：
   *
   * 1. **位置参数不动**：`registerJetHubRpc` 是位置传参且有一条派生式不变量
   *    （「客户端 `PROVIDERS` 条数 + 1 == 形参个数」）—— 加第 17 个位置参数会打破它
   *    （实测 10 条接线断言同时变红）。走 `modelAdapters` 表则只加一个键。
   * 2. **不会误用新建实例**：`selectProvider` 是**绑定在 this 上**的箭头闭包，
   *    调用方拿不到「new 一个适配器」的机会 —— 而那正是本仓库记录过的真实缺陷
   *    （两份探针缓存 ⇒ 同一渠道被折算两次）。
   *
   * ⚠️ `selectProvider` 刻意**不接受参数**：`modelOf` 必须固定为 `firstModelOf`
   *   （那才是「该 provider 能否实际被调用」的判据，见 `selectProvider` 的注释），
   *   暴露给调用方只会让它传错。
   */
  autoState(): {
    lastDecision: { provider: string; model: string; viaImageFallback: boolean; expiryAt?: number } | null
    readonly lastWinnerExpiryAt?: number
    selectProvider(): Promise<{ provider: string; model: string } | undefined>
    priceOf(provider: string, model: string): number | undefined
  } {
    /** ⚠️ getter 必须闭包捕获**适配器实例**（见下面 `lastWinnerExpiryAt` 的注释）。 */
    const self = this
    return {
      lastDecision: this.lastDecision ?? null,
      /**
       * ⚠️⚠️ **必须是 getter（活值），不能是取值那一刻的拷贝**（真实缺陷，PR !84
       * 复审实测端到端复现）：
       *
       * 消费方 `resolveAutoBadgeRewrite` 的调用序是「**先** `await
       * autoState.selectProvider()`，**再**读 `lastWinnerExpiryAt`」—— 而
       * `lastExpiryAt` 正是 `selectProvider` 在内部顺带写入的。
       * 写成 `lastWinnerExpiryAt: this.lastWinnerExpiryAt`（值拷贝）时，快照在
       * `selectProvider` **之前**就已求值 ⇒ 字段永远冻在 `undefined`。
       *
       * 实测（真实类 + 真实纯函数，复刻 `jet-hub-rpc.ts` 的调用序）：
       * ```
       * 快照时 lastWinnerExpiryAt      = undefined
       * selectProvider 返回            = codearts/m1
       * 适配器真实 lastWinnerExpiryAt  = 100
       * ★ 但快照里的值仍是             = undefined
       * ⇒ rewrite.autoExpiryAt 缺席（预期 100）
       * ```
       * 症状：**插件重启后首轮（无真实历史）的胶囊永远没有临期倒计时**，发过消息
       * 后（走 `lastDecision.expiryAt`）才出现 —— 极易被当成正常。
       *
       * ⚠️ 用 getter 而非「让 `selectProvider` 回传临期」：后者要改 `AutoBadgeState`
       * 的公开契约与全部桩，而 getter 在结构化类型下仍是同形属性，**零调用方改动**。
       * ⚠️ getter 里**不能写 `this`** —— 对象字面量的方法/访问器里 `this` 指向**返回
       * 的那个对象**（它没有 `lastExpiryAt`），必须闭包捕获适配器实例。
       */
      get lastWinnerExpiryAt() { return self.lastWinnerExpiryAt },
      selectProvider: () => this.selectProvider(undefined, p => this.firstModelOf(p)),
      priceOf: (provider, model) => this.priceOf(provider, model),
    }
  }

  /** 最近一次真实发出的目标（未发过任何请求时为 `undefined`）。 */
  get lastDecision(): {
    provider: string
    model: string
    at: number
    viaImageFallback: boolean
    expiryAt?: number
  } | undefined {
    return this.lastDispatch
  }

  /** 最近一次选型胜者的失效时刻（徽标倒计时用；未选过型时为 `undefined`）。 */
  get lastWinnerExpiryAt(): number | undefined {
    return this.lastExpiryAt
  }

  /** 目录里永远只有一个 auto（真实模型由选型决定，不在此暴露）。 */
  async listModels(): Promise<readonly LlmModelInfo[]> {
    return [AUTO_MODEL_INFO]
  }

  /**
   * **不套黑名单**的全量目录 —— 与其余适配器的同名方法同约定。
   *
   * ⚠️ auto 只有**一个**模型且它不参与用户黑名单（黑名单针对的是各渠道的真实
   * 模型，auto 的目标由选型决定），故两个方法的返回值**相同**。
   * 存在的理由是**契约**：`jet-hub-rpc.ts` 的 `ModelCatalogSource` 要求本方法，
   * 而 auto 现在要经 `modelAdapters` 表把 `autoState()` 交给 RPC 层
   * （见 `ModelCatalogSource.autoState` 的注释：不能加位置参数）。
   */
  listAllModels(): readonly { id: string; name: string }[] {
    return [{ id: AUTO_MODEL_INFO.id, name: AUTO_MODEL_INFO.name }]
  }

  /**
   * 解析 `auto` 的能力元数据。
   *
   * 尽量借用「当前选型目标」的真实 context / 档位（让 harness 的请求校验贴近实际），
   * 但**身份必须改回 auto**：DSH 的 `normalizeModelInfo` 会拒掉 provider/id 与请求
   * 路由不符的元数据。选型不可用时退回到一份保守的通用元数据（不声明档位，任何
   * reasoningEffort 都会被 harness 判为不支持 —— 故这里连 reasoning 字段都不带）。
   *
   * ## ⚠️ 已知代价（**产品取舍，不是缺陷修复**，本轮刻意不改行为）
   *
   * ### 代价 #1：选择器首次不显示档位与积分倒计时
   *
   * 冷缓存时本方法只回保守元数据，而真实 context / 档位要等 `prepareCall` 把缓存
   * 写好后才有 —— 那是用**实测 70 秒**的目录加载换来的两个小号信息，用户明确
   * 选择放弃（报障「模型选择列表加载了 1 分多钟」）。
   *
   * ### ⚠️⚠️ 代价 #2：OpenAI 网关冷缓存**首轮**会静默丢弃 `reasoning_effort`
   *
   * 链路（逐跳已核实，**不改** `messages.ts` 也不改网关行为 —— 那超出本次范围）：
   *
   * 1. `src/openai-gateway/server.ts:372`（`/v1/chat/completions`）与 `:411`
   *    （`/v1/responses`）先 `resolveModelInfo` → `adapter.resolveModel()`；
   * 2. 冷缓存 ⇒ 走本方法下面的**降级元数据**，它**不带 `reasoning`**；
   * 3. `src/openai-gateway/messages.ts:221`：`if (declared.length === 0) return null`
   *    ⇒ **明确不下发**该字段；
   * 4. 于是 `withTranslatedEffort`（见本文件约 `:745`）拿到 `requested === undefined`
   *    ⇒ 原样返回 ⇒ **档位彻底丢失**。
   *
   * 触发面：进程启动后 **第一个** `jet-hub-auto` 网关请求（之后 `prepareCall` 已写好
   * 缓存，后续请求带真实档位）。**无报错、无日志** —— 这正是「静默降级」那一类，
   * 故在此**如实登记**：用户若发现网关首轮档位不生效，先看这里。
   *
   * ## 为什么是**零参**签名
   *
   * 基类 `LlmAdapter.resolveModel(provider, model, signal?)`（`llm-adapter.ts:1127`）
   * 与其余适配器都是三参，宿主也**实际按三参调用**；本类**刻意**把它们全忽略 ——
   * auto 只有一个对外模型 `auto`，真实目标由内部选型决定，入参里的 provider/model
   * 恒是 `jet-hub-auto` / `auto`，没有任何可用的信息。TS 允许覆写时少声明参数
   * （函数形参「少了可以、多了不行」），所以这既是事实（方法体一个参数都不用），
   * 也让**调用方**多传参数变成编译错误。⚠️ 单测必须按零参调用 —— 传 3 参是
   * `TS2554: Expected 0 arguments, but got 3`。
   */
  async resolveModel(): Promise<LlmResolvedModelInfo> {
    const now = this.now()
    this.syncEnabledAccountsState()
    const resolved = this.cachedChoiceFresh()
    const poolSummary = this.snapshotReportedWindow(now)
    if (resolved?.info !== undefined) {
      const cachedCandidate = this.isProviderKnownUnusable(resolved.choice.provider, now)
        ? []
        : [{
            provider: resolved.choice.provider,
            model: resolved.choice.model,
            ...(isPositiveWindow(resolved.info.context?.contextWindow)
              ? { contextWindow: resolved.info.context.contextWindow }
              : {}),
          }]
      const cachedSummary = this.aggregateReportedWindow(cachedCandidate, now)
      const merged = mergeWindowSummaries(poolSummary, cachedSummary)
      const effectiveWindow = merged.window ?? AUTO_FALLBACK_CONTEXT_WINDOW
      return withSafeCompactionBudget({
        ...resolved.info,
        provider: AUTO_PROVIDER,
        id: AUTO_MODEL,
        inputModalities: ['text', 'image'],
        context: { contextWindow: effectiveWindow },
      }, effectiveWindow)
    }
    return {
      provider: AUTO_PROVIDER,
      id: AUTO_MODEL,
      name: AUTO_MODEL_INFO.name,
      ...(AUTO_MODEL_INFO.description === undefined ? {} : { description: AUTO_MODEL_INFO.description }),
      inputModalities: ['text', 'image'],
      context: { contextWindow: poolSummary.window ?? AUTO_FALLBACK_CONTEXT_WINDOW },
    }
  }

  async prepareCall(
    _provider: string,
    _model: string,
    signal?: AbortSignal,
  ): Promise<{ model: LlmResolvedModelInfo; stream: (options: GenerateOptions) => AsyncIterable<StreamChunk> }> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const epoch = this.cacheEpoch
      this.syncEnabledAccountsState()
      const resolved = await this.ensureChoice(signal)
      if (resolved === undefined) {
        if (this.cacheEpoch !== epoch && attempt === 0) continue
        throw new LlmError(
          'jet-hub-auto: 没有任何已登录且可用的 provider 账号。请先在 Jet Hub 面板登录至少一个（codearts / loomy / zcode / CodeBuddy / WorkBuddy）。',
          'MISSING_CREDENTIAL',
        )
      }
      const { choice, info } = resolved
      const mainTarget = await this.dispatchTargetOf(choice, signal)
      const rankedTargets = await this.buildRankedTargets(mainTarget, signal)
      if (this.cacheEpoch !== epoch && attempt === 0) continue
      const mainImageCapable = mainTarget.imageCapable === true || info?.inputModalities?.includes('image') === true
      if (!mainImageCapable) {
        this.ctx.logger?.warn?.(
          `[jet-hub-auto] 临期胜者 ${choice.provider}（${choice.model}）可能不支持图片；`
          + '带图请求将自动改道到支持图片的 provider',
        )
      }

      const now = this.now()
      const rankedSummary = this.aggregateReportedWindow(rankedTargets, now)
      const baseModelInfo = info === undefined ? await this.resolveModel() : info
      const baseSummary = this.aggregateReportedWindow([{
        provider: choice.provider,
        model: choice.model,
        ...(isPositiveWindow(baseModelInfo.context?.contextWindow)
          ? { contextWindow: baseModelInfo.context.contextWindow }
          : {}),
      }], now)
      const merged = mergeWindowSummaries(rankedSummary, baseSummary)
      const effectiveWindow = merged.window ?? AUTO_FALLBACK_CONTEXT_WINDOW

      return {
        model: withSafeCompactionBudget({
          ...baseModelInfo,
          provider: AUTO_PROVIDER,
          id: AUTO_MODEL,
          name: `Auto（临期优先）· ${choice.provider}`,
          description: `自动选择积分最快作废的 provider；本次选中 ${choice.provider}（模型 ${choice.model}）。`,
          inputModalities: ['text', 'image'],
          context: { contextWindow: effectiveWindow },
        }, effectiveWindow),
        stream: (options: GenerateOptions) => {
          const estimatedTokens = estimateAggregateInputTokens(options)
          const hasImage = options.messages.some((message) => contentHasImage(message.content))
          const streamNow = this.now()
          const liveTargets = rankedTargets.filter((target) => (
            this.providerModelAvailableSync(target.provider, target.model, streamNow)
            && !this.options.accountPool.disabledModelsFor(target.provider).has(target.model)
          ))
          let candidates: readonly DispatchTarget[] = liveTargets
          let viaImageFallback = false
          if (hasImage) {
            const imageCandidates = liveTargets.filter((target) => target.imageCapable === true)
            if (imageCandidates.length === 0) {
              throw new LlmError(
                'jet-hub-auto: 本次请求带图片，但池内所有已登录 provider 都不支持图片输入。'
                + '请换一个支持图片的模型，或去掉图片后重试。',
                'INVALID_REQUEST',
              )
            }
            candidates = imageCandidates
            viaImageFallback = !mainImageCapable
          }
          const activeTargets = this.filterByContextWindow(candidates, estimatedTokens)
          const [firstTarget, ...restTargets] = activeTargets
          if (firstTarget === undefined) {
            throw new LlmError(
              'jet-hub-auto: 没有任何可用的候选模型，请检查账号登录状态与模型启用配置。',
              'MISSING_CREDENTIAL',
            )
          }
          if (viaImageFallback) {
            this.ctx.logger?.warn?.(
              `[jet-hub-auto] 带图请求：临期胜者 ${choice.provider}（${choice.model}）不支持图片，已改道到 ${firstTarget.provider}（${firstTarget.model}）`,
            )
          }
          return this.dispatch(firstTarget, options, viaImageFallback, estimatedTokens, hasImage, restTargets)
        },
      }
    }
    throw new LlmError(
      'jet-hub-auto: 没有任何已登录且可用的 provider 账号。请先在 Jet Hub 面板登录至少一个（codearts / loomy / zcode / CodeBuddy / WorkBuddy）。',
      'MISSING_CREDENTIAL',
    )
  }

  private providerModelAvailableSync(provider: string, model: string, now: number): boolean {
    const pool = this.options.accountPool as unknown as {
      listAccountsByProvider?: (provider: string) => ReadonlyArray<PoolAccountLike>
    }
    if (typeof pool.listAccountsByProvider !== 'function') return true
    const accounts = pool.listAccountsByProvider(provider)
    return accounts.some((entry) => isAccountEntryAvailableFor(entry, model, now))
  }

  private syncEnabledAccountsState(): void {
    const pool = this.options.accountPool as unknown as {
      listAccountsByProvider?: (provider: string) => ReadonlyArray<{ id?: string; enabled?: boolean }>
    }
    if (typeof pool.listAccountsByProvider !== 'function') return
    let changed = false
    for (const provider of AUTO_PROVIDERS) {
      const enabledKey = pool.listAccountsByProvider(provider)
        .map((entry, idx) => (entry.enabled === false ? '' : (entry.id ?? String(idx))))
        .filter((item) => item.length > 0)
        .join(',')
      const prev = this.lastEnabledAccountsByProvider.get(provider)
      if (prev !== undefined && prev !== enabledKey) {
        this.knownExpiryByProvider.delete(provider)
        changed = true
      }
      this.lastEnabledAccountsByProvider.set(provider, enabledKey)
    }
    if (changed && this.options.expiryProbe === undefined) {
      this.expiryProbeInstance = undefined
    }
  }

  private rememberProviderExpiry(provider: string, expiry: number): void {
    this.knownExpiryByProvider.set(provider, { expiry, at: this.now() })
  }

  private isProviderKnownUnusable(provider: string, now: number): boolean {
    const remembered = this.knownExpiryByProvider.get(provider)
    if (remembered === undefined) return false
    const ttl = this.options.ttlMs ?? AUTO_CHOICE_TTL_MS
    if (ttl > 0 && now - remembered.at >= ttl) {
      this.knownExpiryByProvider.delete(provider)
      return false
    }
    return remembered.expiry === UNUSABLE
  }

  private async resolveModelCapability(
    provider: string,
    model: string,
    catalogModel: CatalogCandidateModel | undefined,
    signal?: AbortSignal,
  ): Promise<{ efforts: readonly string[]; contextWindow?: number; imageCapable: boolean }> {
    signal?.throwIfAborted()
    const now = this.now()
    const ttl = this.options.ttlMs ?? AUTO_CHOICE_TTL_MS
    const epoch = this.cacheEpoch
    const key = zeroOutputKey(provider, model)
    if (ttl > 0) {
      const cached = this.modelCapabilityCache.get(key)
      if (cached !== undefined && now - cached.at < ttl) {
        return {
          efforts: cached.efforts,
          ...(cached.contextWindow === undefined ? {} : { contextWindow: cached.contextWindow }),
          imageCapable: cached.imageCapable,
        }
      }
    }
    const existing = this.modelCapabilityInFlight.get(key)
    if (existing !== undefined) return await raceWithSignal(existing, signal)
    const holder: { task?: Promise<{
      efforts: readonly string[]
      contextWindow?: number
      imageCapable: boolean
    }> } = {}
    const task = (async () => {
      try {
        try {
          const info = await this.ctx.llm.resolveModelInfo(provider, model)
          const efforts = (info.reasoning?.efforts ?? [])
            .map((effort) => String(effort.id))
            .filter((id) => id.length > 0)
          const contextWindow = isPositiveWindow(info.context?.contextWindow)
            ? info.context.contextWindow
            : catalogModel?.contextWindow
          const imageCapable = info.inputModalities !== undefined
            ? info.inputModalities.includes('image')
            : catalogModel?.imageCapable === true
          const result = {
            efforts,
            ...(contextWindow === undefined ? {} : { contextWindow }),
            imageCapable,
          }
          if (ttl > 0 && this.cacheEpoch === epoch) {
            this.modelCapabilityCache.set(key, { at: this.now(), ...result })
          }
          return result
        } catch (error) {
          if (isAutoAbortError(error)) throw error
          return {
            efforts: [] as readonly string[],
            ...(catalogModel?.contextWindow === undefined ? {} : { contextWindow: catalogModel.contextWindow }),
            imageCapable: catalogModel?.imageCapable === true,
          }
        }
      } finally {
        if (this.modelCapabilityInFlight.get(key) === holder.task) this.modelCapabilityInFlight.delete(key)
      }
    })()
    holder.task = task
    this.modelCapabilityInFlight.set(key, task)
    return await raceWithSignal(task, signal)
  }

  private async buildRankedTargets(
    mainTarget: DispatchTarget,
    signal?: AbortSignal,
  ): Promise<readonly DispatchTarget[]> {
    signal?.throwIfAborted()
    const now = this.now()
    const epoch = this.cacheEpoch
    const mainKey = zeroOutputKey(mainTarget.provider, mainTarget.model)
    const signature = this.poolWindowSignature(now)
    const ttl = this.options.ttlMs ?? AUTO_CHOICE_TTL_MS
    if (ttl > 0
      && this.rankedTargetsCache !== undefined
      && this.rankedTargetsCache.epoch === epoch
      && this.rankedTargetsCache.mainKey === mainKey
      && this.rankedTargetsCache.signature === signature
      && now - this.rankedTargetsCache.at < ttl) {
      return this.rankedTargetsCache.targets
    }
    const existing = this.rankedTargetsInFlight
    if (existing !== undefined
      && existing.epoch === epoch
      && existing.mainKey === mainKey
      && existing.signature === signature) {
      return await raceWithSignal(existing.promise, signal)
    }
    const promise = this.computeRankedTargets(mainTarget, epoch, mainKey)
    const holder = { epoch, mainKey, signature, promise }
    this.rankedTargetsInFlight = holder
    const clear = (): void => {
      if (this.rankedTargetsInFlight === holder) this.rankedTargetsInFlight = undefined
    }
    void promise.then(clear, clear)
    return await raceWithSignal(promise, signal)
  }

  private async computeRankedTargets(
    mainTarget: DispatchTarget,
    epoch: number,
    mainKey: string,
  ): Promise<readonly DispatchTarget[]> {
    const now = this.now()
    const providerExpiries: Array<{ provider: string; expiry: number; order: number }> = []
    for (let index = 0; index < AUTO_PROVIDERS.length; index += 1) {
      const provider = AUTO_PROVIDERS[index]!
      let expiry: number
      if (provider === mainTarget.provider && mainTarget.expiryAt !== undefined) {
        expiry = mainTarget.expiryAt
      } else {
        try {
          expiry = await this.expiryOf(provider)
        } catch (error) {
          if (isAutoAbortError(error)) throw error
          expiry = UNUSABLE
        }
      }
      if (this.cacheEpoch === epoch) this.rememberProviderExpiry(provider, expiry)
      if (expiry === UNUSABLE && provider !== mainTarget.provider) continue
      providerExpiries.push({ provider, expiry: expiry === UNUSABLE ? NEVER : expiry, order: index })
    }
    providerExpiries.sort((a, b) => (a.expiry !== b.expiry ? a.expiry - b.expiry : a.order - b.order))

    const catalogPerProvider = await mapWithConcurrency(
      providerExpiries,
      AUTO_RESOLVE_CONCURRENCY,
      async ({ provider, expiry }) => ({
        provider,
        usableExpiry: Number.isFinite(expiry) && expiry !== UNUSABLE ? expiry : undefined,
        models: await this.candidateModelsOf(provider),
      }),
    )

    const seenKeys = new Set<string>([mainKey])
    const candidateTasks: Array<{
      provider: string
      usableExpiry: number | undefined
      candidate: CatalogCandidateModel
    }> = []
    for (const entry of catalogPerProvider) {
      for (const candidate of entry.models) {
        const key = zeroOutputKey(entry.provider, candidate.id)
        if (seenKeys.has(key)) continue
        if (isTargetCoolingDown(this.zeroOutputCooldowns, entry.provider, candidate.id, now)) continue
        seenKeys.add(key)
        candidateTasks.push({
          provider: entry.provider,
          usableExpiry: entry.usableExpiry,
          candidate,
        })
      }
    }

    const resolvedCandidates = await mapWithConcurrency(
      candidateTasks,
      AUTO_RESOLVE_CONCURRENCY,
      async ({ provider, usableExpiry, candidate }) => {
        if (!await this.hasUsableAccountFor(provider, candidate.id)) return undefined
        return await this.resolveDispatchTarget(
          { provider, model: candidate.id },
          usableExpiry,
          candidate,
        )
      },
    )

    const out: DispatchTarget[] = [mainTarget]
    for (const target of resolvedCandidates) {
      if (target !== undefined) out.push(target)
    }

    if (this.cacheEpoch === epoch) {
      const doneAt = this.now()
      this.probedCandidatesCache = {
        at: doneAt,
        epoch,
        candidates: out.map((target) => ({
          provider: target.provider,
          model: target.model,
          ...(isPositiveWindow(target.contextWindow) ? { contextWindow: target.contextWindow } : {}),
        })),
      }
      const ttl = this.options.ttlMs ?? AUTO_CHOICE_TTL_MS
      if (ttl > 0) {
        this.rankedTargetsCache = {
          at: doneAt,
          epoch,
          mainKey,
          signature: this.poolWindowSignature(doneAt),
          targets: out,
        }
      }
    }

    return out
  }

  private async resolveDispatchTarget(
    choice: AutoChoice,
    usableExpiry: number | undefined,
    catalogModel: CatalogCandidateModel | undefined,
    signal?: AbortSignal,
  ): Promise<DispatchTarget> {
    const withExpiry = usableExpiry === undefined ? {} : { expiryAt: usableExpiry }
    const cap = await this.resolveModelCapability(choice.provider, choice.model, catalogModel, signal)
    return {
      ...choice,
      efforts: cap.efforts,
      ...withExpiry,
      ...(cap.contextWindow === undefined ? {} : { contextWindow: cap.contextWindow }),
      imageCapable: cap.imageCapable,
    }
  }

  private async dispatchTargetOf(choice: AutoChoice, signal?: AbortSignal): Promise<DispatchTarget> {
    const epoch = this.cacheEpoch
    let expiryAt: number | undefined
    try {
      expiryAt = await this.expiryOf(choice.provider, signal)
    } catch (error) {
      signal?.throwIfAborted()
      if (isAutoAbortError(error, signal)) throw error
      expiryAt = undefined
    }
    if (expiryAt !== undefined && this.cacheEpoch === epoch) this.rememberProviderExpiry(choice.provider, expiryAt)
    const usableExpiry = typeof expiryAt === 'number' && Number.isFinite(expiryAt) && expiryAt !== UNUSABLE
      ? expiryAt
      : undefined
    const models = await this.candidateModelsOf(choice.provider)
    const catalogModel = models.find((model) => model.id === choice.model)
    return await this.resolveDispatchTarget(choice, usableExpiry, catalogModel, signal)
  }

  private rememberContextOverflow(provider: string, model: string, estimatedTokens: number): void {
    if (estimatedTokens <= 0) return
    const now = this.now()
    const key = zeroOutputKey(provider, model)
    const prev = this.contextOverflowByCandidate.get(key)
    const tokens = prev !== undefined && now - prev.at < AUTO_CONTEXT_OVERFLOW_TTL_MS
      ? Math.min(prev.tokens, estimatedTokens)
      : estimatedTokens
    this.contextOverflowByCandidate.set(key, { tokens, at: now })
  }

  private runtimeOverflowTokens(provider: string, model: string, now: number): number | undefined {
    const key = zeroOutputKey(provider, model)
    const overflow = this.contextOverflowByCandidate.get(key)
    if (overflow === undefined) return undefined
    if (now - overflow.at < AUTO_CONTEXT_OVERFLOW_TTL_MS) return overflow.tokens
    this.contextOverflowByCandidate.delete(key)
    return undefined
  }

  private poolWindowSignature(now: number): string {
    const pool = this.options.accountPool as unknown as {
      listAccountsByProvider?: (provider: string) => ReadonlyArray<PoolAccountLike>
      disabledModelsFor?: (provider: string) => ReadonlySet<string>
    }
    const parts: string[] = []
    for (const provider of AUTO_PROVIDERS) {
      const unusable = this.isProviderKnownUnusable(provider, now) ? '1' : '0'
      let accounts = '*'
      let rateLimits = ''
      if (typeof pool.listAccountsByProvider === 'function') {
        const list = pool.listAccountsByProvider(provider)
        accounts = list
          .map((entry, idx) => {
            if (entry.enabled === false) return ''
            const id = entry.id ?? String(idx)
            return isPolicyBlockedAccount(entry) ? `${id}!B` : id
          })
          .filter((item) => item.length > 0)
          .join(',')
        const activeLimits: string[] = []
        for (let idx = 0; idx < list.length; idx += 1) {
          const entry = list[idx]!
          if (entry.enabled === false || entry.modelRateLimits === undefined) continue
          const accountKey = entry.id ?? String(idx)
          for (const [modelId, raw] of Object.entries(entry.modelRateLimits)) {
            const until = typeof raw === 'number' ? raw : (raw?.until ?? raw?.blockedUntil ?? 0)
            if (typeof until === 'number' && until > now) {
              activeLimits.push(`${accountKey}/${modelId}`)
            }
          }
        }
        activeLimits.sort()
        rateLimits = activeLimits.join(',')
      }
      const disabled = typeof pool.disabledModelsFor === 'function'
        ? Array.from(pool.disabledModelsFor(provider)).sort().join(',')
        : ''
      parts.push(`${provider}:${unusable}:${accounts}:${disabled}:${rateLimits}`)
    }
    const cooldowns: string[] = []
    for (const [key, until] of this.zeroOutputCooldowns.entries()) {
      if (until > now) cooldowns.push(key)
    }
    cooldowns.sort()
    const overflows: string[] = []
    for (const [key, entry] of this.contextOverflowByCandidate.entries()) {
      if (now - entry.at < AUTO_CONTEXT_OVERFLOW_TTL_MS) overflows.push(`${key}=${entry.tokens}`)
    }
    overflows.sort()
    return `${parts.join('|')}#${cooldowns.join(',')}#${overflows.join(',')}`
  }

  private snapshotReportedWindow(now: number): ReportedWindowSummary {
    const snapshot = this.probedCandidatesCache
    if (snapshot === undefined) {
      return { cleanWidest: undefined, learnedFallback: undefined, window: undefined }
    }
    const ttl = this.options.ttlMs !== undefined && this.options.ttlMs > 0
      ? this.options.ttlMs
      : AUTO_CONTEXT_WINDOW_TTL_MS
    if (snapshot.epoch !== this.cacheEpoch || now - snapshot.at >= ttl) {
      this.probedCandidatesCache = undefined
      return { cleanWidest: undefined, learnedFallback: undefined, window: undefined }
    }
    const filtered = snapshot.candidates.filter((candidate) => (
      this.providerModelAvailableSync(candidate.provider, candidate.model, now)
      && !this.isProviderKnownUnusable(candidate.provider, now)
      && !this.options.accountPool.disabledModelsFor(candidate.provider).has(candidate.model)
      && !isTargetCoolingDown(this.zeroOutputCooldowns, candidate.provider, candidate.model, now)
    ))
    return this.aggregateReportedWindow(filtered, now)
  }

  private aggregateReportedWindow(
    candidates: ReadonlyArray<{ provider: string; model: string; contextWindow?: number }>,
    now: number,
  ): ReportedWindowSummary {
    let cleanWidest: number | undefined
    let learnedFallback: number | undefined
    for (const candidate of candidates) {
      const overflowTokens = this.runtimeOverflowTokens(candidate.provider, candidate.model, now)
      if (overflowTokens === undefined) {
        cleanWidest = maxPositiveWindow(cleanWidest, candidate.contextWindow)
      } else {
        const scaled = Math.max(1, Math.floor(overflowTokens * AUTO_OVERFLOW_SAFE_RATIO))
        const safeCap = Math.min(AUTO_OVERFLOW_SAFE_WINDOW, scaled)
        const capped = isPositiveWindow(candidate.contextWindow)
          ? Math.min(candidate.contextWindow, safeCap)
          : safeCap
        if (learnedFallback === undefined || capped > learnedFallback) {
          learnedFallback = capped
        }
      }
    }
    return {
      cleanWidest,
      learnedFallback,
      window: cleanWidest ?? learnedFallback,
    }
  }

  private exceedsStaticWindow(target: DispatchTarget, estimatedTokens: number): boolean {
    if (estimatedTokens <= 0) return false
    return isPositiveWindow(target.contextWindow) && estimatedTokens > target.contextWindow
  }

  private exceedsRuntimeOverflow(target: DispatchTarget, estimatedTokens: number, now: number): boolean {
    if (estimatedTokens <= 0) return false
    const overflowTokens = this.runtimeOverflowTokens(target.provider, target.model, now)
    return overflowTokens !== undefined && estimatedTokens >= overflowTokens
  }

  private filterByContextWindow(
    targets: readonly DispatchTarget[],
    estimatedTokens: number,
  ): readonly DispatchTarget[] {
    if (estimatedTokens <= 0 || targets.length === 0) return targets
    const now = this.now()
    const fitting: DispatchTarget[] = []
    const staticOverflow: DispatchTarget[] = []
    const runtimeOverflow: DispatchTarget[] = []
    for (const target of targets) {
      if (this.exceedsRuntimeOverflow(target, estimatedTokens, now)) {
        runtimeOverflow.push(target)
      } else if (this.exceedsStaticWindow(target, estimatedTokens)) {
        staticOverflow.push(target)
      } else {
        fitting.push(target)
      }
    }
    if (fitting.length === 0) {
      this.ctx.logger?.warn?.(
        `[jet-hub-auto] 长上下文请求（约 ${Math.round(estimatedTokens / 1000)}k token）：`
        + `全部 ${targets.length} 个候选的上下文窗口都偏小，仍按优先级尝试（可能被上游拒绝）`,
      )
      return [...staticOverflow, ...runtimeOverflow]
    }
    if (fitting.length === targets.length) return targets
    this.ctx.logger?.warn?.(
      `[jet-hub-auto] 长上下文请求（约 ${Math.round(estimatedTokens / 1000)}k token）：跳过 `
      + `${targets.length - fitting.length} 个上下文窗口不足的候选，`
      + `改用 ${fitting.length} 个匹配候选（首个为 ${fitting[0]!.provider}（${fitting[0]!.model}））`,
    )
    return [...fitting, ...staticOverflow, ...runtimeOverflow]
  }

  private nextOverflowFallbackTargets(
    remaining: readonly DispatchTarget[],
    exclude: ReadonlySet<string>,
    estimatedTokens: number,
  ): readonly DispatchTarget[] {
    const now = this.now()
    const available = remaining.filter(
      (candidate) => !exclude.has(zeroOutputKey(candidate.provider, candidate.model))
        && !isTargetCoolingDown(this.zeroOutputCooldowns, candidate.provider, candidate.model, now),
    )
    const fitting: DispatchTarget[] = []
    const staticOverflow: DispatchTarget[] = []
    const runtimeOverflow: DispatchTarget[] = []
    for (const candidate of available) {
      if (this.exceedsRuntimeOverflow(candidate, estimatedTokens, now)) {
        runtimeOverflow.push(candidate)
      } else if (this.exceedsStaticWindow(candidate, estimatedTokens)) {
        staticOverflow.push(candidate)
      } else {
        fitting.push(candidate)
      }
    }
    return [...fitting, ...staticOverflow, ...runtimeOverflow]
  }

  private async *dispatch(
    target: DispatchTarget,
    options: GenerateOptions,
    viaImageFallback: boolean,
    estimatedTokens: number,
    requireImage: boolean,
    remaining: readonly DispatchTarget[] = [],
    exclude: ReadonlySet<string> = new Set(),
  ): AsyncIterable<StreamChunk> {
    this.lastDispatch = {
      provider: target.provider,
      model: target.model,
      at: this.now(),
      viaImageFallback,
      ...(target.expiryAt === undefined ? { expiryAt: this.lastExpiryAt } : { expiryAt: target.expiryAt }),
    }
    const nextExclude = new Set(exclude)
    nextExclude.add(zeroOutputKey(target.provider, target.model))
    const requested = options.reasoningEffort
    const base = { ...options, provider: target.provider, model: target.model }
    const forwarded = this.withTranslatedEffort(target, base, requested)
    let probe = emptyZeroOutputProbe()
    let hasVisibleOutput = false
    const pendingHeadChunks: StreamChunk[] = []
    try {
      for await (const chunk of this.ctx.llm.stream(forwarded)) {
        probe = noteChunk(probe, chunk)
        if (chunk.type === 'finish' && chunk.reason.kind === 'error') {
          const failureCode = chunk.reason.failure?.code
          if (failureCode === 'CONTEXT_WINDOW_EXCEEDED' && estimatedTokens > 0) {
            this.rememberContextOverflow(target.provider, target.model, estimatedTokens)
            if (!hasVisibleOutput) {
              const nextRemaining = this.nextOverflowFallbackTargets(remaining, nextExclude, estimatedTokens)
              if (nextRemaining.length > 0) {
                const next = nextRemaining[0]!
                this.ctx.logger?.warn?.(
                  `[jet-hub-auto] ${target.provider}（${target.model}）触发上下文窗口超限（约 ${Math.round(estimatedTokens / 1000)}k token），`
                  + `已避让并改道到 ${next.provider}（${next.model}）重发`,
                )
                yield* this.dispatch(
                  next,
                  options,
                  viaImageFallback,
                  estimatedTokens,
                  requireImage,
                  nextRemaining.slice(1),
                  nextExclude,
                )
                return
              }
            }
          }
          for (const head of pendingHeadChunks) yield head
          pendingHeadChunks.length = 0
          yield chunk
          return
        }
        if (chunk.type === 'finish' && isZeroOutputWallHit(probe)) {
          this.zeroOutputCooldowns = noteZeroOutputHit(
            this.zeroOutputCooldowns, target.provider, target.model, this.now(),
          )
          const now = this.now()
          const nextRemaining = remaining.filter(
            (candidate) => !nextExclude.has(zeroOutputKey(candidate.provider, candidate.model))
              && !isTargetCoolingDown(this.zeroOutputCooldowns, candidate.provider, candidate.model, now),
          )
          const fallbackTarget = nextRemaining.length > 0
            ? nextRemaining[0]
            : await this.replaceAfterZeroOutput(target, options, nextExclude, requireImage)
          if (fallbackTarget !== undefined) {
            this.ctx.logger?.warn?.(
              `[jet-hub-auto] ${target.provider}（${target.model}）收下请求却零输出`
              + `（疑似声明窗口虚高，如 loomy 的 spark-x 曾虚报 1M），`
              + `已改道到 ${fallbackTarget.provider}（${fallbackTarget.model}）重发；`
              + `该目标在 ${Math.round(ZERO_OUTPUT_COOLDOWN_MS / 60_000)} 分钟内不再被选`,
            )
            yield* this.dispatch(
              fallbackTarget,
              options,
              false,
              estimatedTokens,
              requireImage,
              nextRemaining.slice(1),
              nextExclude,
            )
            return
          }
          this.ctx.logger?.warn?.(
            `[jet-hub-auto] ${target.provider}（${target.model}）收下请求却零输出，`
            + `但池内已无其他候选可改道；如实上报该失败`,
          )
        }
        if (!hasVisibleOutput) {
          if (isMeaningfulVisibleChunk(chunk)) {
            hasVisibleOutput = true
            for (const head of pendingHeadChunks) yield head
            pendingHeadChunks.length = 0
            yield chunk
          } else if (chunk.type === 'finish') {
            for (const head of pendingHeadChunks) yield head
            pendingHeadChunks.length = 0
            yield chunk
          } else {
            pendingHeadChunks.push(chunk)
          }
          continue
        }
        yield chunk
      }
      for (const head of pendingHeadChunks) yield head
    } catch (error) {
      if (error instanceof LlmError
        && error.code === 'CONTEXT_WINDOW_EXCEEDED'
        && estimatedTokens > 0) {
        this.rememberContextOverflow(target.provider, target.model, estimatedTokens)
        if (!hasVisibleOutput) {
          const nextRemaining = this.nextOverflowFallbackTargets(remaining, nextExclude, estimatedTokens)
          if (nextRemaining.length > 0) {
            const next = nextRemaining[0]!
            this.ctx.logger?.warn?.(
              `[jet-hub-auto] ${target.provider}（${target.model}）触发上下文窗口超限（约 ${Math.round(estimatedTokens / 1000)}k token），`
              + `已避让并改道到 ${next.provider}（${next.model}）重发`,
            )
            yield* this.dispatch(
              next,
              options,
              viaImageFallback,
              estimatedTokens,
              requireImage,
              nextRemaining.slice(1),
              nextExclude,
            )
            return
          }
        }
      }
      for (const head of pendingHeadChunks) yield head
      pendingHeadChunks.length = 0
      throw error
    }
  }

  private async replaceAfterZeroOutput(
    current: DispatchTarget,
    options: GenerateOptions,
    exclude: ReadonlySet<string>,
    requireImage = false,
  ): Promise<DispatchTarget | undefined> {
    const nextExclude = new Set(exclude)
    nextExclude.add(zeroOutputKey(current.provider, current.model))
    const picked = await this.selectProvider(
      options.signal,
      p => this.firstModelOf(p),
      nextExclude,
    )
    if (picked === undefined) return undefined
    if (picked.provider === current.provider && picked.model === current.model) return undefined
    const candidate = await this.dispatchTargetOf(picked, options.signal)
    if (requireImage && candidate.imageCapable !== true) return undefined
    return candidate
  }

  /**
   * 按目标档位表翻译 `reasoningEffort`，返回可交给 `ctx.llm.stream` 的选项。
   *
   * ⚠️ 抽成独立方法是为了让 `dispatch` 的观测/改道逻辑与档位翻译**分开**：
   * 后者是纯函数式的选项改写（既有行为，逐字节不变），前者是新增的失败恢复。
   */
  private withTranslatedEffort(
    target: DispatchTarget,
    base: GenerateOptions,
    requested: GenerateOptions['reasoningEffort'],
  ): GenerateOptions {
    if (requested === undefined) return base
    const requestedEffort = String(requested)
    const declared = target.efforts
    if (declared.length === 0) {
      // 目标不声明任何档位：不下发（否则 DSH 会报 UNSUPPORTED_REASONING_EFFORT）。
      this.ctx.logger?.warn?.(
        `[jet-hub-auto] ${target.provider}（${target.model}）未声明思考档位，已忽略请求的「${requestedEffort}」`,
      )
      return { ...base, reasoningEffort: undefined }
    }
    const mapped = translateReasoningEffort(requestedEffort, declared, target.provider)
    if (mapped.kind === 'exact') return base
    if (mapped.kind === 'mapped') {
      this.ctx.logger?.warn?.(
        `[jet-hub-auto] ${target.provider}（${target.model}）没有档位「${requestedEffort}」，已就近改为「${mapped.effort}」`,
      )
      return {
        ...base,
        reasoningEffort: ReasoningEffortId(mapped.effort) as GenerateOptions['reasoningEffort'],
      }
    }
    // unexpressible / unknown：不下发该字段，让上游走自己的默认。
    this.ctx.logger?.warn?.(
      `[jet-hub-auto] ${target.provider}（${target.model}）无法表达档位「${requestedEffort}」（${mapped.kind}），本次按上游默认发送`,
    )
    return { ...base, reasoningEffort: undefined }
  }

  /** 注入的当前时刻（与选型缓存共用同一时钟，便于单测控制冷却边界）。 */
  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  /** auto 从不直接被 stream（总是先经 prepareCall）；兜底抛错而非静默。 */
  async *stream(): AsyncIterable<StreamChunk> {
    throw new LlmError('jet-hub-auto: 请通过模型选择器使用 auto', 'INVALID_REQUEST')
  }

  /**
   * 同步读「新鲜的选型缓存」，**绝不触发任何网络**。
   *
   * ## 与 `ensureChoice` 的差别是决定性的
   *
   * `ensureChoice` 在缓存未命中时会**同步探测全池**（实测 70 秒：每个渠道一次
   * 余额查询），而本方法在未命中时一律返回 `undefined` —— 让调用方走
   * 「保守元数据」，把选型留给真正需要它的 `prepareCall`。
   *
   * ## ⚠️ 冷却中的缓存项视为过期（复用同款判据）
   *
   * 判据与 `ensureChoice` 的缓存分支**逐格同构**：「缓存时长」+「目标是否在冷却中」
   * 两个条件，任一条不满足即视为过期。缓存时长是 `AUTO_CHOICE_TTL_MS`（默认 60 秒；
   * **数字随常量变化，改常量时同改本注释**），而目标级冷却 10 分钟 —— 不复核则冷却
   * 形同虚设（`resolveModel` 会把一个**已确认撞墙**的目标当成正常目标播报给宿主）。
   *
   * ⚠️⚠️ **改本处的 TTL 语义必须同步改 `ensureChoice` 的缓存分支**（以及本注释），
   *    两处是「同一份新鲜度判据」的**两份实现**：只改一处 ⇒ `resolveModel` 与
   *    `prepareCall` 对「同一份缓存是否新鲜」给出相反结论（选择器播报目标 A、
   *    实际派发 B）。单测第 5 条（TTL 半零守卫）守的正是这条同步要求。
   *
   * ⚠️ 判据复用 `isTargetCoolingDown`（**唯一权威**在 `zero-output-guard.ts`），
   *    不在这里另写一份时刻比较（本仓库红线：同一语义不得两套实现）。
   *
   * ⚠️ 时刻取 `this.options.now?.()`（与 `ensureChoice` / `dispatch` 同一注入时钟），
   *    否则单测无法精确控制 TTL 与冷却的边界。
   */
  private cachedChoiceFresh(): { choice: AutoChoice; info?: LlmResolvedModelInfo } | undefined {
    const cached = this.cached
    if (cached === undefined) return undefined
    const now = this.options.now?.() ?? Date.now()
    if (!this.providerModelAvailableSync(cached.choice.provider, cached.choice.model, now)) return undefined
    if (this.options.accountPool.disabledModelsFor(cached.choice.provider).has(cached.choice.model)) return undefined
    if (isTargetCoolingDown(
      this.zeroOutputCooldowns, cached.choice.provider, cached.choice.model, now,
    )) return undefined
    if (now - cached.at >= (this.options.ttlMs ?? AUTO_CHOICE_TTL_MS)) return undefined
    return { choice: cached.choice, info: this.cachedInfo }
  }

  /**
   * 取选型（命中缓存直接回；否则重新探测全池）。
   *
   * 与 {@link resolveModel} / {@link prepareCall} 共用同一份缓存，保证「本轮能力」与
   * 「本轮实际发往的 provider」出自同一次决策 —— 分裂会让 harness 用 A 的能力校验、
   * 却发往 B。
   */
  private async ensureChoice(
    signal?: AbortSignal,
  ): Promise<{ choice: AutoChoice; info?: LlmResolvedModelInfo } | undefined> {
    const now = this.options.now?.() ?? Date.now()
    // ⚠️ abort 必须**立刻**以 AbortError 结束，绝不能被降级（PR !69 审计实测）。
    // 初版把 `expiryOf` 里的 `signal?.aborted` 折算成 `UNUSABLE`，于是所有 provider
    // 都被剔除 ⇒ 返回 undefined ⇒ 抛 MISSING_CREDENTIAL ⇒ 用户取消请求后看到的
    // 是「请先在 Jet Hub 面板登录至少一个」。而缓存命中分支根本不查 signal，
    // 同一个取消事件在 60 秒窗口的不同位置会产出两种完全不同的错误，极难复现。
    signal?.throwIfAborted()
    /**
     * ⚠️⚠️ 缓存命中前必须复核「该目标是否已进零输出冷却」（issue IKJW31 的 B 方案）。
     *
     * 不查的后果是**冷却形同虚设**：选型缓存 60 秒（`AUTO_CHOICE_TTL_MS`，**数字随
     * 常量变化，改常量时同改本注释**），而冷却 10 分钟 ⇒ 每个请求都会
     * 先按缓存**撞一次同一堵墙**（撞完才在 `dispatch` 里改道）。报障实测的
     * t14/t15/t16 三连撞正是这个形态 —— 而「别再撞同一堵墙」正是本方案的**全部
     * 价值**。⇒ 冷却中的缓存项**视为过期**，落到下面重新选型。
     *
     * ⚠️⚠️ **改本处的 TTL 语义必须同步改 `cachedChoiceFresh`**（以及本注释）：
     *    两处是「同一份新鲜度判据」的**两份实现**（本处与之逐格同构）。
     *    `cachedChoiceFresh` 是 `resolveModel`（目录加载路径）用的**同步**版本，
     *    不能 await 选型；只改一处 ⇒ 「选择器播报的能力元数据」与「`prepareCall`
     *    实际派发的目标」对**同一份缓存**得出相反结论（选择器显示 A、实际发往 B），
     *    而且**没有任何报错**。单测第 5 条（TTL 半零守卫）锁的就是这条同步要求。
     *
     * ⚠️ 判据复用 `isTargetCoolingDown`（**唯一权威**在 `zero-output-guard.ts`），
     *    不在这里另写一份时刻比较。
     */
    const epoch = this.cacheEpoch
    const cachedChoice = this.cached
    const cachedCooling = cachedChoice !== undefined
      && isTargetCoolingDown(
        this.zeroOutputCooldowns, cachedChoice.choice.provider, cachedChoice.choice.model, now,
      )
    const cachedEnabled = cachedChoice !== undefined
      && this.providerModelAvailableSync(cachedChoice.choice.provider, cachedChoice.choice.model, now)
      && !this.options.accountPool.disabledModelsFor(cachedChoice.choice.provider).has(cachedChoice.choice.model)
    if (cachedChoice !== undefined && cachedEnabled && !cachedCooling
      && now - cachedChoice.at < (this.options.ttlMs ?? AUTO_CHOICE_TTL_MS)) {
      return { choice: cachedChoice.choice, info: this.cachedInfo }
    }
    const picked = await this.selectProvider(signal, choice => this.firstModelOf(choice))
    if (picked?.model === undefined) {
      if (this.cacheEpoch === epoch) {
        this.cached = undefined
        this.cachedInfo = undefined
      }
      return undefined
    }
    const choice: AutoChoice = { provider: picked.provider, model: picked.model }
    // 借用目标真实能力；失败不致命（resolveModel 会退回保守元数据）。
    let info: LlmResolvedModelInfo | undefined
    try {
      info = await this.ctx.llm.resolveModelInfo(choice.provider, choice.model, signal)
    } catch (error) {
      if (isAutoAbortError(error, signal)) throw error
      info = undefined
    }
    if (this.cacheEpoch === epoch) {
      this.cached = { at: now, choice }
      this.cachedInfo = info
    }
    return { choice, info }
  }

  /**
   * 探测各 provider 的最早失效时刻并选出胜者。
   *
   * ⚠️ `modelOf` 是「该 provider 能否**实际被调用**」的判据（PR !69 审计实测）：
   * 一个 provider 余额充足、但目录为空或模型被用户全关时，仍**不能**当选 ——
   * 初版会让它拿到请求再发出一个必然 404 的模型 id。故排序时就把这类 provider
   * 当作 `UNUSABLE` 剔除，顺位让给下一个候选（而不是整体放弃 auto）。
   *
   * ## ⚠️⚠️ 还必须按 `modelOf` 返回的**真实模型**复核账号可用性（真实缺陷，2026-10-07）
   *
   * 「额度耗尽」在账号池里是**按 modelId 记账**的
   *（`entry.modelRateLimits[modelId]`；codearts 的 benefit 免费额度耗尽就写在那里，
   * `llm-adapter.ts`），而折算取号用的模型键**未必等于**这里要派发的模型：
   *
   * | 消费者 | 折算取号用的键 | 实际派发 |
   * |---|---|---|
   * | `AutoAdapter` 自建探针（单测/未注入时） | `firstModelOf`（按倍率挑最便宜） | 同一个 ✓ |
   * | **生产装配**（`index.ts` 注入 `sharedExpiryProbe`） | **`models[0]?.id`** | **`firstModelOf`** ✗ |
   *
   * ⚠️ 生产装配下两者**不同**：共享探针的 `firstModelIdOf` 是「取目录第一个」
   *（见 `index.ts` 那段「共享带来的语义松弛」注释），而 `firstModelOf` 是
   * 「按倍率挑最便宜」。实测（探针，2026-10-07）：目录为
   * `[glm-5.3-flash, Deepseek-V4.1-Flash · x0.1]`、账号在 `deepseek-v4.1-flash`
   * 上额度已尽时，auto 仍选中 `codearts/deepseek-v4.1-flash` —— 因为折算问的是
   * `glm-5.3-flash`（未被标记），按 modelId 的过滤**整体失效**。
   *
   * ⚠️ 这**推翻**了 `index.ts` 那句「共享的松弛已核实无害」：该注释
   * 假设「`probeModel` 不参与折算结果、故与派发无关」，但它**参与账号池的
   * 限流过滤** —— 而那正是「这个模型还能不能用」的判据。故这里必须显式复核。
   */
  async selectProvider(
    signal?: AbortSignal,
    modelOf?: (provider: string) => Promise<string | undefined>,
    /**
     * 已尝试过、本次请求内**不得再选**的目标（`` `${provider}\u0000${model}` ``）。
     *
     * ⚠️ B 方案的改道（`stream` 闭包里的零输出重试）用它顺位换下一个 provider。
     * 默认空集 ⇒ 既有调用方行为**逐字节不变**。
     */
    exclude?: ReadonlySet<string>,
  ): Promise<AutoChoice | undefined> {
    const now = this.options.now?.() ?? Date.now()
    const epoch = this.cacheEpoch
    const entries: Array<readonly [string, number]> = []
    for (const provider of AUTO_PROVIDERS) {
      let expiry = await this.expiryOf(provider, signal)
      if (this.cacheEpoch === epoch) this.rememberProviderExpiry(provider, expiry)
      if (expiry !== UNUSABLE && modelOf !== undefined) {
        // 目录空/全关 ⇒ 退出候选（不可调用），与「不可用」同等对待。
        const model = await modelOf(provider)
        if (model === undefined) {
          expiry = UNUSABLE
        } else if (!await this.hasUsableAccountFor(provider, model, signal)) {
          // ⚠️ 该 provider 在**将要派发的那个模型**上没有可用账号（额度已尽/限流中）
          //    ⇒ 剔除，顺位让给下一个候选。否则请求发出去必然失败。
          expiry = UNUSABLE
        } else if (exclude?.has(zeroOutputKey(provider, model)) === true) {
          // 本次请求内已经撞过它的墙 ⇒ 顺位换下一个（B 方案）。
          expiry = UNUSABLE
        } else if (isTargetCoolingDown(this.zeroOutputCooldowns, provider, model, now)) {
          // ⚠️ **跨请求**的目标级冷却（issue IKJW31 的 B 方案）：该目标近期
          //    「收下请求却零输出」，在一段时间内别再选它 —— 否则 `AUTO_CHOICE_TTL_MS`
          //    的 60 秒选型缓存会让**后续每个请求**都重新撞同一堵墙（报障实测
          //    t14/t15/t16 三连撞正是这个形态）。
          //
          // ⚠️ 用既有 `UNUSABLE` 哨兵剔除（**不新造「冷却」概念**）：排序/兜底
          //    规则因此完全复用，不必在 `pickSoonestProvider` 里加分支。
          // ⚠️ 到期即自动解除（判据取 `until > now`）⇒ 无需清理任务，也不会
          //    把一次误判永久固化（这是本仓库在 `refreshable` 单向门上踩过的坑）。
          this.ctx.logger?.warn?.(
            `[jet-hub-auto] ${provider}（${model}）近期出现过「收下请求却零输出」`
            + `（疑似声明窗口虚高），本次暂时跳过；到期自动恢复`,
          )
          expiry = UNUSABLE
        }
      }
      entries.push([provider, expiry])
    }
    const winner = pickSoonestProvider(entries)
    if (winner === undefined) return undefined
    // 胜者的失效时刻是本次选型**顺带算出的**（零额外请求）—— 留给徽标显示临期倒计时。
    // ⚠️ 必须在 `return undefined` 之后、返回 choice 之前写：提前写会让「无可用候选」
    //    时留下上一次的陈旧时刻，徽标就会显示一个早已失效的倒计时。
    this.lastExpiryAt = entries.find(([p]) => p === winner)?.[1]
    const model = modelOf !== undefined ? await modelOf(winner) : undefined
    if (modelOf !== undefined && model === undefined) return undefined
    return { provider: winner, model: model ?? '' }
  }

  /**
   * 该 provider 在**指定模型**上是否还有可用账号（额度未耗尽 / 未在限流中）。
   *
   * ⚠️ 判据交给账号池（`getAvailableAccount` 按 `modelRateLimits[modelId]` 过滤）
   * —— 不在这里另写一份「额度是否耗尽」的判据（那会是同一语义两套实现，
   * 本仓库对此有明确红线）。
   *
   * ⚠️ 三条边界（与 `aggregate-adapter.ts` 的 `filterByModelAvailability` **逐格同构**）：
   * - 池未实现该方法 ⇒ **视为可用**（跳过过滤）：大量既有单测桩只实现
   *   `disabledModelsFor`，判成不可用会让所有桩用例「零候选」。宁可少筛一层，
   *   不可把整池误剔除。
   * - 查询抛错 ⇒ **视为可用**：一次池查询异常不该让渠道整体消失。
   * - ⚠️ **中止必须原样逃逸**：判据取**四条**（与 `aggregate-adapter.ts` 的
   *   `isAbortLike` 同构）—— `signal.aborted` / `name === 'AbortError'` /
   *   `code === 'ABORTED'` / 🔴 `message` 含 `aborted request|HTTP_?499`（上游
   *   网关 499 口径，2026-10-11 与 aggregate 侧同步补——同族判据必须逐格同构）。
   *
   *   ⚠️⚠️ **不要只判 `name`**（我上一版正是这么写的，注释还声称「同口径」，
   *   被对抗审计实测证伪）：`aggregate-adapter.ts` 的 `abortError()` 会**同时**
   *   设 `name` 与 `code`，但别的调用方可能只设 `code` —— 那时只判 `name` 会把
   *   中止**吞成「视为可用」并继续发请求**，正是本仓库反复记录的那类缺陷。
   *   （当前生产装配下该形态不可达，但「同族判据必须逐格同构」是硬要求。）
   */
  private async hasUsableAccountFor(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const pool = this.options.accountPool as unknown as {
      getAvailableAccount?: (provider: string, modelId: string) => Promise<unknown>
    }
    if (typeof pool.getAvailableAccount !== 'function') return true
    signal?.throwIfAborted()
    try {
      const available = await pool.getAvailableAccount(provider, model)
      return available !== null && available !== undefined
    } catch (error) {
      signal?.throwIfAborted()
      // ⚠️ 四条判据，与 `aggregate-adapter.ts` 的 `isAbortLike` 逐字同构
      //    （第四条 = 上游网关 499 口径，2026-10-11 同步补，见该处注释）。
      if (error !== null && typeof error === 'object') {
        const candidate = error as { name?: unknown; code?: unknown; message?: unknown }
        if (candidate.name === 'AbortError' || candidate.code === 'ABORTED') throw error
        const message = typeof candidate.message === 'string' ? candidate.message : ''
        if (/aborted request|HTTP_?499/i.test(message)) throw error
      }
      return true
    }
  }

  /**
   * 某 provider「一个代表账号」的最早失效时刻（毫秒）。
   *
   * ⚠️ 本方法现在**委托** `createExpiryProbe`（`aggregate-expiry.ts`）—— 折算口径
   * 的**唯一权威**在那里，本处只提供 auto 的取号方式（`firstModelOf`）。
   * 早期这里是独立实现，与聚合层的探针构成两份同义逻辑；Task 7 已合并。
   *
   * 取一个启用账号做代表：它同时确认了「这个 provider 现在有没有可用账号」
   * （取不到即 UNUSABLE）。⚠️ 探测的是代表账号的余额，provider 内部换号由各适配器
   * 每次请求现做，不依赖这里。
   *
   * ⚠️⚠️ **必须带真实 modelId 取号，不能传空串**（真实缺陷，PR !69 审计实测）：
   * `getAvailableAccount` 对空 modelId 直接 `return true` 跳过限流过滤
   * （`account-pool.ts`），而候选顺序就是**用户的手动顺序**
   * （手动序即候选数组的返回序）⇒ 空串取回的是「手动序第一个启用账号」，**哪怕它此刻正在限流**。
   * 本仓库在 `index.ts` 已为同一坑留下过成文警告，这里是同一个缺陷的第二实例。
   *
   * 后果是多账号池的真实场景：手动序第一个号额度已烧完（折算 `NEVER`）、第二个号还有
   * 9 天后作废的额度 ⇒ auto 只看到第一个号 ⇒ 该 provider 被判成「无临期」而排到最后，
   * **临期额度被完全忽略**，与「临期优先」的价值主张相反。
   *
   * ⇒ 委托时把 `firstModelOf` 传进去（它内部先从目录拿一个真实 modelId），
   * 让限流过滤真正生效。
   */
  async expiryOf(provider: string, signal?: AbortSignal): Promise<number> {
    // ⚠️⚠️ **必须复用同一个 probe 实例**（用户要求「排序读缓存，不每次打服务器」）。
    //
    // 旧写法 `return createExpiryProbe(pool, …)(provider, signal)` —— **每次调用都
    // 新建一个 probe** ⇒ 折算结果缓存（`EXPIRY_CACHE_TTL_MS`）**永远不会命中**，
    // 于是每次请求都对每个候选渠道重打上游余额接口。
    //
    // ⚠️ 惰性建一次（`??=`）而不是在构造器里建：构造期 `this.firstModelOf` 可能
    // 还没就绪（它是实例方法，绑定没问题，但构造期建会让「未使用 auto」的场景也
    // 持有缓存）。惰性建的语义与构造期建**等价**（同一个实例、同一份缓存），
    // 且与 `choiceCache` 的既有惰性风格一致。
    this.expiryProbeInstance ??= this.options.expiryProbe ?? createExpiryProbe(
      this.options.accountPool,
      p => this.firstModelOf(p),
      // ⚠️ 单测可用 `ttlMs: 0` 关掉缓存（既有用例依赖「每次真探」的语义）。
      this.options.expiryTtlMs === undefined ? {} : { ttlMs: this.options.expiryTtlMs },
    )
    return this.expiryProbeInstance(provider, signal)
  }

  /**
   * 目标 provider 里选一个**未被彻底关闭**的模型 —— **同 provider 内按倍率升序**
   * （限时折扣 / 免费优先），倍率解析自目录展示名（`Space-Bunny · x0.03` 这类，
   * 各 provider 的目录名都带；带「免费」按 0 算）。没有倍率标注的模型视为
   * `Infinity`，排在任何有标注的之后。
   *
   * ## 返回 `undefined` 的含义（真实缺陷修复，PR !69 审计实测）
   *
   * `undefined` = **该 provider 目录里没有可调用的模型**（目录为空 / 读取失败 /
   * 用户把模型全关了）。调用方必须把该 provider **退出候选**，绝不能发请求。
   *
   * ⚠️ 初版在这里回落到硬编码 `AUTO_FALLBACK_MODELS[provider]`，而触发回落的前提
   * 恰恰是「目录为空或**全被关闭**」—— 此时那个 id 正是用户明确关掉的模型。
   * 实测（真实链路探针）：用户关掉 zcode 全部模型后，auto 仍选中 zcode 并发出
   * **`zcode/auto`**（字符串 `'auto'` 被当成 zcode 的模型名）⇒ 必然 404，且请求
   * 打到了一个用户已禁用的 provider。这违反本文件自己的注释「关闭即不可调用」。
   *
   * ## 为什么按倍率选（真实缺陷，用户报障 2026-10-05）
   *
   * 原实现取目录第一个 —— CodeBuddy 目录首个是 `hy4-preview`（x0.29），而同池的
   * `Space-Bunny` 正在限时折扣（x0.03）。大任务跑了前者，等于同样的活多花约十倍
   * 积分。auto 既然定位是「省钱烧临期」，同 provider 内当然该挑最便宜的。
   *
   * ⚠️ 必须跳过被关闭的模型（`disabledModelsFor`）—— 关闭即「不可调用」，
   * auto 不能把请求路由过去。
   */
  private async candidateModelsOf(provider: string): Promise<readonly CatalogCandidateModel[]> {
    const disabled = this.options.accountPool.disabledModelsFor(provider)
    let skipped = 0
    const out: CatalogCandidateModel[] = []
    try {
      const models = await this.ctx.llm.listModels(provider)
      for (const model of models) {
        if (typeof model.id !== 'string' || model.id.length === 0) continue
        if (disabled.has(model.id)) { skipped++; continue }
        const price = priceFactorFromName(model.name ?? model.id)
        const rawWindow = (model as { contextWindow?: unknown }).contextWindow
        const contextWindow = isPositiveWindow(rawWindow) ? rawWindow : undefined
        const imageCapable = model.inputModalities?.includes('image') === true
        out.push({
          id: model.id,
          price,
          imageCapable,
          ...(contextWindow === undefined ? {} : { contextWindow }),
        })
      }
      out.sort((a, b) => a.price - b.price)
      if (out.length > 0) {
        if (skipped > 0) {
          this.ctx.logger?.warn?.(
            `[jet-hub-auto] ${provider} 目录中的 ${skipped} 个模型已被关闭，已跳过`,
          )
        }
        const best = out[0]!
        this.rememberPrice(provider, best.id, best.price)
        for (let index = 1; index < out.length; index += 1) {
          const item = out[index]!
          this.rememberPrice(provider, item.id, item.price)
        }
        return out
      }
    } catch (error) {
      this.ctx.logger?.warn?.(`[jet-hub-auto] ${provider} 读取模型目录失败：${String(error)}`)
      return []
    }
    if (skipped > 0) {
      this.ctx.logger?.warn?.(
        `[jet-hub-auto] ${provider} 的 ${skipped} 个模型全部被关闭，已退出候选`,
      )
    }
    return []
  }

  async firstModelOf(provider: string): Promise<string | undefined> {
    const models = await this.candidateModelsOf(provider)
    return models[0]?.id
  }
}

/** 在 ctx.llm 上注册 auto 路由（幂等，见 `llm-register-compat.ts`）。 */
export function registerAutoLlm(ctx: Context, options: AutoAdapterOptions): AutoAdapter {
  const adapter = new AutoAdapter(ctx, options)
  registerAdapterIdempotent(ctx.llm, [AUTO_PROVIDER], adapter, message => ctx.logger?.warn?.(message))
  return adapter
}

/** 「auto 现在会选谁」的预测结果（供用量徽标在**尚无真实历史**时兜底显示）。 */
export interface CurrentAutoWinner {
  provider: string
  model: string
  /** 胜者额度的失效时刻（`Infinity` = 只有长期积分）。 */
  expiryAt: number
}

/**
 * 「auto 现在会选谁」——按临期判据算出当前胜者（供用量徽标等外部消费）。
 *
 * ⚠️ 与 {@link AutoAdapter.selectProvider} 是**同一套判据**（每个 provider 用
 * `getAvailableAccount` 确认可用性 + 各家余额端点折算最早失效时刻），但走的是
 * **独立实例**：徽标轮询不该与选型缓存互相踩（选型有 60 秒缓存且随请求刷新，
 * 徽标是 60 秒轮询、隐藏页跳过 —— 两者的节奏本来就该解耦）。
 *
 * ## ⚠️ 用途：**只在「还没有真实历史」时**兜底
 *
 * 本函数是**预测**语义，且**有自己的网络成本**（会对每个候选渠道打一次余额接口）。
 * ⇒ `usage.badge` 的调用序必须是：**先**读 `AutoAdapter.lastDecision`（真实历史，
 * 零成本、零误差），只有它 `undefined`（插件刚重启、还没发过任何请求）时才回退到这里。
 *
 * ⚠️ 绝不可以在有历史时也用它：预测的胜者可能因上游失败/带图改道而被换掉，
 * 于是「预测的渠道」与「实际用的渠道」不同 —— 徽标是止损工具，显示错人比
 * 不显示更危险（用户原话「以为在用 A，实际在烧 B」）。
 *
 * ## ⚠️⚠️ 聚合 provider 的用量徽标**不用本函数**（2026-10-07 定，规格 §6.5）
 *
 * 聚合徽标取的是**真实历史** —— `AggregateAdapter` 在**实际转发成功时**记下的
 * 渠道（`activeProvider()`，纯内存读）。若要给聚合徽标接线，用
 * `aggregate.activeProvider`，**不要**改成调本函数。
 */
export async function pickCurrentAutoProvider(
  ctx: Context,
  options: AutoAdapterOptions,
): Promise<CurrentAutoWinner | undefined> {
  const probe = new AutoAdapter(ctx, options)
  // ⚠️ 必须带 `modelOf`：**模型全被关闭的 provider 不能算进徽标**（PR !69 审计实测），
  // 否则徽标会显示一个 auto 实际根本不会选中的 provider。
  const picked = await probe.selectProvider(undefined, p => probe.firstModelOf(p))
  if (picked === undefined) return undefined
  // ⚠️ `lastWinnerExpiryAt` 由 `selectProvider` 顺带写入（零额外请求）——
  //    不能在这里再算一次（那是重复的上游余额查询）。
  return { provider: picked.provider, model: picked.model, expiryAt: probe.lastWinnerExpiryAt ?? NEVER }
}
