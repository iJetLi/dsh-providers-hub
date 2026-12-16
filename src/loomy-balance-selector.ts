/**
 * Loomy 账号余额缓存 + 按余额优先的选号。
 *
 * ## 它解决什么（真实缺陷）
 *
 * **实测 2026-09-26**：Loomy 今日赠送额度（每天 5000）耗尽后，服务端
 * **继续扣永久积分且不报错** —— 「耗尽」是**静默降级**，不是错误。
 * 而插件既有的「限流 → 换号」只在服务端返回限流错误时触发，
 * 故对 Loomy **完全无效**：会一直烧同一个号（用户报障）。
 *
 * 本模块在**选号之前**查各账号余额并分档，从而把消耗平摊到
 * 「还有今日额度」的号上（见 `loomy-balance-rank.ts` 的策略说明）。
 *
 * ## 缓存（用户选择 60 秒 TTL）
 *
 * 每次选号都实时查所有账号会显著变慢（N 个账号 = N 次网络往返）。
 * 故加 60 秒 TTL：同一轮对话内的多次请求几乎不重复查。
 *
 * ⚠️ 缓存是**按账号 id** 存的，账号被删/新增时不会串味；
 * 但**停用/启用的变化不经缓存**（那由 `AccountPool` 的 `enabled` 过滤实时决定）。
 */

import type { LoomyCredential } from './loomy.js'
import type { LoomyProduct } from './loomy-product.js'
import { fetchLoomyCreditDetail } from './loomy-credits.js'
import {
  loomyBalanceTier,
  loomyTierUsable,
  rankLoomyAccountsByBalance,
  rankLoomyAccountsByManualOrder,
  type LoomyAccountBalance,
  type LoomyTierOptions,
} from './loomy-balance-rank.js'
import {
  preferLoomyAccountsByCatalog,
  type LoomyModelCatalogLookup,
} from './loomy-account-catalog.js'

/** 余额缓存 TTL（毫秒）。用户指定 60 秒。 */
export const LOOMY_BALANCE_CACHE_TTL_MS = 60_000

/**
 * **失败**结果的缓存 TTL（毫秒）—— 比成功短一个数量级。
 *
 * 失败（网络抖动、凭据正在续期）是瞬时状态，而成功读到的余额在 60 秒内
 * 确实不太会变。把失败也缓存满 60 秒，会让一次抖动伪装成"额度用尽"整整一分钟。
 */
export const LOOMY_BALANCE_ERROR_CACHE_TTL_MS = 5_000

/** 单个账号的余额（含查询失败标记）。 */
export interface LoomyAccountBalanceEntry extends LoomyAccountBalance {
  /** 查询是否成功；false 时两个余额字段均为 undefined。 */
  ok: boolean
  /** 查询失败原因（诊断用）。 */
  error?: string
}

/** 一条待选账号（调用方从账号池取出）。 */
export interface LoomyCandidateAccount {
  id: string
  credentialRef: string
}

/**
 * 锁定状态下「无可用账号」的原因。
 *
 * ⚠️ 这两者**必须分开报**（真实缺陷，用户报障 2026-09-29）：把它们混成一句
 * 「今日额度都已用尽」，用户就会去解锁、甚至白等到明天，而实际原因可能只是
 * 一次网络抖动 / 凭据正在续期 —— 号其实有钱。
 */
export type LoomyNoAccountReason =
  /** 所有候选都查到了余额，且今日额度确实都是 0。 */
  | { kind: 'exhausted' }
  /**
   * ⚠️ **全部**候选都查询失败（issue IKMCOO 缺陷 2，2026-10-16 新增）。
   *
   * ## 为什么必须与 `partial` 分开
   *
   * 原实现只有一档 `unknown`（判据：「有任一候选失败就是 unknown」）⇒
   * **全员失败与部分失败得到逐字相同的文案**，而两者要用户做的事**完全不同**：
   *
   * | 档位 | 事实 | 用户该做什么 |
   * |---|---|---|
   * | `all-unknown` | **一个**可用号都没查出来 | 多半是上游限流/风控/代理 ⇒ **稍后再试 / 换 provider / 临时解锁** |
   * | `partial` | 其余候选**确实**查到 0 了 | 至少有一个号**确实**没额度 ⇒ 点名是哪几个，可核对凭据 |
   *
   * ⚠️ 原文案在 `all-unknown` 下说「部分账号的余额查询失败」并让用户
   *   「去检查凭据是否失效」—— 而本机 2026-10-16 实测凭据**全部有效**
   *   （`/points/records` 返回 200），照着做完全无效。
   */
  | { kind: 'all-unknown'; errors: string[] }
  /** 部分候选查询失败，无法判定它们是否真的没额度（其余候选已确认）。 */
  | { kind: 'partial'; errors: string[] }

/** 选号结果：选中，或「为什么没选中」。 */
export type LoomySelectionResult
  = { ok: true; account: LoomyCandidateAccount; balance: LoomyAccountBalanceEntry }
  | { ok: false; reason: LoomyNoAccountReason }

/** 选号依赖（便于单测注入）。 */
export interface LoomySelectionDeps {
  product: LoomyProduct
  /** 解析某账号的凭据；返回 undefined 表示不可用。 */
  resolveCredential: (credentialRef: string) => Promise<LoomyCredential | undefined>
  /** 注入的 fetch（测试用）。 */
  fetcher?: typeof fetch
  /** 当前时间（测试用）。 */
  now?: () => number
  /** TTL 覆盖（测试用）。 */
  ttlMs?: number
  /** **失败**结果的 TTL 覆盖（测试用）。 */
  errorTtlMs?: number
  /**
   * ★ **共享读数**（2026-10-16，issue IKMCOO 缺陷 1 + 用户要求）。
   *
   * ## 为什么需要它（消除「面板有余额、请求说查不到」）
   *
   * 本模块自带一份 60 秒 TTL 缓存，而 Jet Hub 面板走的是**另一条**路径
   * （`provider-credits.ts` → `fetchLoomyCreditBalance`）⇒ 同一个账号被查两遍，
   * 且两侧结论可以不一致：面板刚拿到成功结论的那 60 秒内，本模块可能因为一次
   * 新查询失败而判定「余额查询失败」。用户无从判断该信哪边。
   *
   * ⇒ 注入本字段后，本模块**吃面板已经查过的那份读数**（含陈旧兼顶），
   *   两侧看同一份数据。⚠️ 缺席时行为与升级前**逐字节相同**。
   *
   * @returns 读数；`undefined` ⇒ **没有可用的共享读数**，调用方照常自己取数
   *   （兼顶**不得**取代真实取数能力，否则未接线时该渠道会恒不可用）。
   */
  sharedReading?: (
    accountId: string,
    credentialRef: string,
  ) => Promise<{ daily?: number; permanent?: number; stale: boolean; at: number; error?: string } | undefined>
  /**
   * ★ **按账号目录「优先」**的数据源（issue #249，可选）。
   *
   * 返回 `undefined` / 抛错 / 目录覆盖不全 ⇒ **不做优先**，按原排序选号
   *（「未知」绝不能当成「目录不含」去降级账号）。命中时只把目录含所请求模型
   * 的账号排到前面，**其余账号仍兜底，不做严格过滤**。
   */
  accountCatalogLookup?: (modelId: string) => LoomyModelCatalogLookup | undefined
}

/**
 * `select()` 的选项：既有分档选项 + 本次请求的模型 id（供按目录优先）。
 */
export interface LoomySelectionOptions extends LoomyTierOptions {
  /**
   * 本次请求的模型 id。
   *
   * 提供且目录覆盖全部候选时，目录含该模型的账号排在前面（其余兜底）；
   * 缺省 / 空串 / 无目录数据 ⇒ 保持原排序。
   */
  modelId?: string
}

/** 一个账号的缓存条目。 */
interface CacheEntry {
  at: number
  value: LoomyAccountBalanceEntry
}

/**
 * 余额缓存 + 选号器。
 *
 * 生命周期与适配器实例一致（每个 LoomyAdapter 一个），
 * 故不需要全局状态、也不会跨 provider 串味。
 */
export class LoomyBalanceSelector {
  private readonly cache = new Map<string, CacheEntry>()

  constructor(private readonly deps: LoomySelectionDeps) {}

  /** 清空缓存（凭据变化、手动刷新余额后调用）。 */
  invalidate(accountId?: string): void {
    if (accountId === undefined) this.cache.clear()
    else this.cache.delete(accountId)
  }

  /**
   * 查一个账号的余额（带 TTL 缓存）。
   *
   * ⚠️ **查询失败只缓存 5 秒，不缓存满 60 秒**（真实缺陷，用户报障 2026-09-29）：
   * 失败条目会归入 `none` 档，锁定时被判「不可用」—— 于是**一次网络抖动**
   * 就让整个账号池在 60 秒内**全部不可用**，用户看到「今日额度都已用尽」
   * 而实际每个号都还有 5000。实测当时的 4 个号：4965 / 5000 / 5000 / 0。
   * 失败是**瞬时状态**，不该被当成一个持续 60 秒的事实。
   * 留 5 秒只为防同一轮里重复打（`select` 内部已并发只查一次，故实际影响很小）。
   */
  async balanceOf(account: LoomyCandidateAccount): Promise<LoomyAccountBalanceEntry> {
    const now = this.deps.now?.() ?? Date.now()
    const cached = this.cache.get(account.id)
    if (cached !== undefined) {
      // 成功与失败用不同的 TTL —— 失败结论过期得快得多。
      const ttl = cached.value.ok
        ? (this.deps.ttlMs ?? LOOMY_BALANCE_CACHE_TTL_MS)
        : (this.deps.errorTtlMs ?? LOOMY_BALANCE_ERROR_CACHE_TTL_MS)
      if (now - cached.at < ttl) return cached.value
    }

    const value = await this.fetchBalance(account)
    this.cache.set(account.id, { at: now, value })
    return value
  }

  /**
   * 真正取一次余额。
   *
   * ★ 2026-10-16：**先吃共享读数**（面板刚查过的那份），命中即零网络请求。
   *
   * ⚠️ **共享读数缺席时照常自己取数**（`undefined` ⇒ 往下走原路径）：
   *   兼顶**不得**取代真实取数能力，否则「未接线」会变成「该渠道恒不可用」。
   * ⚠️ **兼顶读数（`stale: true`）按成功处理**，但把失败原因带在 `error` 里
   *   供诊断（`ok` 仍为 true —— 我们**确实**拿到了可用余额，标成失败会让
   *   「有今日额度的号」被踢出候选，那正是本 issue 的核心症状）。
   */
  private async fetchBalance(account: LoomyCandidateAccount): Promise<LoomyAccountBalanceEntry> {
    if (this.deps.sharedReading !== undefined) {
      const shared = await this.deps.sharedReading(account.id, account.credentialRef)
      if (shared !== undefined && (shared.daily !== undefined || shared.permanent !== undefined)) {
        return {
          id: account.id,
          ok: true,
          dailyBalance: shared.daily,
          permanentBalance: shared.permanent,
          // ⚠️ 兼顶读数带 `error`：那是**本次查询失败**的原因（UI 要显示
          //   「数据来自 HH:MM」），与「这个号不可用」是两件事。
          ...shared.error === undefined ? {} : { error: `余额为陈旧读数（${shared.error}）` },
        }
      }
    }
    let credential: LoomyCredential | undefined
    try {
      credential = await this.deps.resolveCredential(account.credentialRef)
    } catch (error) {
      return {
        id: account.id,
        ok: false,
        error: `读取凭据失败：${error instanceof Error ? error.message : String(error)}`,
      }
    }
    if (credential === undefined) {
      return { id: account.id, ok: false, error: '凭据未配置或已失效' }
    }

    const detail = await fetchLoomyCreditDetail(
      credential,
      this.deps.product,
      this.deps.fetcher ?? fetch,
    )
    if (detail === null) {
      return { id: account.id, ok: false, error: '余额查询失败（凭据失效或响应异常）' }
    }
    return {
      id: account.id,
      ok: true,
      dailyBalance: detail.daily,
      permanentBalance: detail.permanent,
    }
  }

  /**
    * 从候选账号中按余额优先选一个。
   *
   * 排序规则见 `rankLoomyAccountsByBalance`：
   * 有今日额度 → 只剩永久 → 无余额/查不到。**档内保持传入顺序**。
   *
   * ⚠️ 返回的是**第一个**候选（而不是随机），因为档内顺序 = 用户手动顺序。
   *
   * ⚠️ **锁定永久积分时（`allowPermanent: false`）**：只剩永久积分的账号
   * 落入 `none` 档（不可用）。若**全部候选都不可用**，返回 `ok: false` 并带上
   * 原因 —— 调用方据此报明确错误（用户要求），而不是硬着头皮用永久积分。
   *
   * ★ **「按目录优先」**（issue #249）：`options.modelId` 给出时，在既有排序之后
   * 再按「目录是否含该模型」做**顶层**分组 —— 命中组在前、其余组在后，两组内部
   * 都保持既有顺序（余额分档与手动顺序不被组内重排打乱）。它**不是过滤**：
   * 目录不含该模型的账号仍留在候选里兜底。
   *
   * @param candidates - 已按 `enabled` 与模型限流过滤过的候选（顺序即手动优先级）。
   * @param options - `allowPermanent` 为 false 时禁止消耗永久积分；
   *   `modelId` 供按目录优先（缺省/无数据 ⇒ 原排序）。
   */
  async select(
    candidates: readonly LoomyCandidateAccount[],
    options: LoomySelectionOptions = {},
  ): Promise<LoomySelectionResult> {
    if (candidates.length === 0) {
      return { ok: false, reason: { kind: 'exhausted' } }
    }

    // 并发查余额：账号数通常个位数，并发比串行快得多。
    const balances = await Promise.all(candidates.map((c) => this.balanceOf(c)))
    const byId = new Map(candidates.map((c, i) => [c.id, { account: c, balance: balances[i]! }]))

    // ⚠️ 严格手动顺序时改用 `rankLoomyAccountsByManualOrder`：先后完全按用户的
    //    拖拽序，档位退化为「可用 / 不可用」判据（= 与 buddy 那份同一条纪律）。
    const ranked = (options.strictManualOrder === true
      ? rankLoomyAccountsByManualOrder
      : rankLoomyAccountsByBalance)(
      balances.map((b) => ({ ...b, id: b.id })),
      options,
    )
    // ★ 按目录「优先」：在既有排序之后叠加，只重排不删候选。
    // 目录查询失败/无数据/覆盖不全 ⇒ 原排序（绝不能让一次目录查询失败影响选号）。
    const ordered = preferLoomyAccountsByCatalog(ranked, this.catalogLookupFor(options.modelId))
    // ⚠️ 排序只保证「可用的在前」，**不保证第一个可用**。
    //
    // 仅在**锁定永久积分**时才把「全部不可用」判成无可用账号：解锁时
    // 「所有号的余额都是 0」仍返回第一个候选 —— 那是**既有行为**（让上游
    // 去报余额不足，错误信息更准确），不能因为本次改动而变化。
    //
    // ⚠️ 锁定时「目录优先」**只能在可用候选之间重排**：不能让一个只剩永久
    // 积分（= `none` 档不可用）的命中账号越过一个有今日额度的未命中账号 ——
    // 那会让本来有可用账号可选的请求直接报「没有可用账号」，破坏锁定语义。
    const first = options.allowPermanent === false
      ? ordered.find((account) => loomyTierUsable(loomyBalanceTier(account, options)))
      : ordered[0]
    if (first === undefined) {
      return { ok: false, reason: this.noAccountReason(balances) }
    }

    const picked = byId.get(first.id)
    if (picked === undefined) return { ok: false, reason: { kind: 'exhausted' } }
    return { ok: true, account: picked.account, balance: picked.balance }
  }

  /**
   * 安全地查一次按账号目录的偏好。
   *
   * 目录只是「优先」的增强，不是可用性判据：未注入 / 无 modelId / 抛错 ⇒
   * 一律返回 `undefined`（调用方退回原排序），绝不把选号打成异常。
   */
  private catalogLookupFor(modelId: string | undefined): LoomyModelCatalogLookup | undefined {
    if (modelId === undefined || modelId.length === 0) return undefined
    const lookup = this.deps.accountCatalogLookup
    if (lookup === undefined) return undefined
    try {
      return lookup(modelId)
    } catch {
      // 目录查询失败只意味着「不知道谁含该模型」，不是「谁都不含」。
      return undefined
    }
  }

  /**
   * 判定「为什么没有可用账号」：**三分档**（issue IKMCOO 缺陷 2）。
   *
   * - 全员查询失败 ⇒ `all-unknown`（上游整体不可用，**不是**凭据问题）
   * - 部分查询失败 ⇒ `partial`（其余候选**确实**查到 0 了）
   * - 无人失败 ⇒ `exhausted`（**唯一**有事实依据说「用尽」的一档）
   *
   * ⚠️ 分档判据是「**失败的占比**」，不是「有没有失败」—— 后者会把
   * 「3 个号全查不到」说成「部分账号」（实测症状逐字相同）。
   */
  private noAccountReason(balances: readonly LoomyAccountBalanceEntry[]): LoomyNoAccountReason {
    const failed = balances.filter(b => !b.ok)
    const errors = failed.map(b => b.error ?? '未知原因')
    if (failed.length === 0) return { kind: 'exhausted' }
    // ⚠️ `balances.length === 0` 不可能走到这里（`select` 开头就挡了），
    //   但仍写全称比较以免将来改了 `select` 就静默退化成 `partial`。
    if (failed.length === balances.length) return { kind: 'all-unknown', errors }
    return { kind: 'partial', errors }
  }
}
