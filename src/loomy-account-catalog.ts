/**
 * Loomy **账号级**模型目录 + 选号的「按目录优先」规则（issue #249）。
 *
 * ## 为什么需要它
 *
 * Loomy 的上游 `GET /api/v1/models` 是**按账号下发**的（每个账号的 token
 * 只看到自己的目录）。模型选择器此前用「多账号目录取并集」让所有模型**可选**，
 * 但选号时并不知道**哪个账号的目录里有这个模型**：#207 的实验只看 HTTP 200，
 * 以为「互调 200 OK ⇒ 目录 ≠ 可用性」；#249 带响应 `model` 的取证显示，目录外
 * 请求会被**静默改写**成该账号目录里的第一个 chat 模型 ⇒ 「目录即可用性」
 * 很可能成立。
 *
 * ## 只做「优先」，不做严格过滤
 *
 * 目录不是充分条件（#207 实测过「目录里有但 TimeoutError」），且历史上认为
 * 目录不全的账号也可能真能调。故这里只重排候选：目录含所请求模型的账号排前，
 * **其余账号仍排在后面兜底**，绝不删候选。仓库目前也没有任何「严格按目录选号」
 * 的开关（不要加）。
 *
 * ## 数据从哪来
 *
 * 接线层（`src/index.ts` 的 loomy `fetchRemoteModels`）逐账号拉目录时，把每个
 * 账号成功拿到的模型 id 列表写进 {@link LoomyAccountCatalogStore}。
 *
 * ⚠️ **拉取失败的账号不要写入空数组**：那会让「目录未知」被当成「目录不含」，
 * 把一次网络抖动变成对该账号的降级。{@link preferLoomyAccountsByCatalog} 还要求
 * 目录覆盖**全部**候选账号才生效 —— 覆盖不全就整轮退回原排序。
 */

/** 一轮多账号目录拉取里，某个账号**成功**拿到的目录。 */
export interface LoomyAccountCatalogUpdate {
  readonly accountId: string
  /** 该账号 `/models` 返回的 chat 模型 id（已由 `parseLoomyRemoteModels` 过滤）。 */
  readonly modelIds: readonly string[]
}

/** 一次「目录含模型」查询的结果。 */
export interface LoomyModelCatalogLookup {
  /** 本轮确实拿到目录的账号 id（含目录里不含该模型的账号）。 */
  readonly known: ReadonlySet<string>
  /** 目录里确实含所请求模型的账号 id。 */
  readonly containing: ReadonlySet<string>
}

/**
 * 按账号记的模型目录（内存缓存，随插件实例存活）。
 *
 * 生命周期与模型目录刷新一致：每次 `fetchRemoteModels` 逐账号拉到目录后整表替换。
 * 重启后、首次目录刷新前没有数据 ⇒ 选号退回原排序（见 lookup 的契约）。
 */
export class LoomyAccountCatalogStore {
  private readonly byAccount = new Map<string, ReadonlySet<string>>()

  /**
   * 用一轮成功拿到的目录替换整表。
   *
   * ⚠️ **只传成功拿到的账号**（见模块头）：拉取失败的账号不要出现在这里，
   * 否则会被误判成「目录不含该模型」。
   */
  replace(updates: readonly LoomyAccountCatalogUpdate[]): void {
    this.byAccount.clear()
    for (const { accountId, modelIds } of updates) {
      if (accountId.length === 0) continue
      this.byAccount.set(accountId, new Set(modelIds))
    }
  }

  /** 清空（诊断与单测用）。 */
  clear(): void {
    this.byAccount.clear()
  }

  /** 当前有目录的账号数（诊断与单测用）。 */
  size(): number {
    return this.byAccount.size
  }

  /**
   * 查「目录里含 modelId 的账号」。
   *
   * ⚠️ 一个账号的目录都没有 ⇒ 返回 `undefined`（调用方按原排序，不做偏好）。
   * 调用方若抛错应先自行兜住（选号器会吞掉异常并退回原排序）。
   */
  lookup(modelId: string): LoomyModelCatalogLookup | undefined {
    if (this.byAccount.size === 0) return undefined
    const known = new Set<string>()
    const containing = new Set<string>()
    for (const [accountId, modelIds] of this.byAccount) {
      known.add(accountId)
      if (modelIds.has(modelId)) containing.add(accountId)
    }
    return { known, containing }
  }
}

/**
 * 在**既有排序**之上叠加「目录含该模型」优先 —— 只重排，不增删候选。
 *
 * 规则：
 * - `lookup` 为 `undefined` / 目录覆盖不到全部候选账号 / 都没命中 ⇒ **原样返回**
 *   （「未知」不等于「不含」，不能拿一次拉取失败去降级某个账号）；
 * - 否则：命中者在前、其余在后，**两个组内部都保持传入顺序**（传入顺序就是
 *   既有排序 —— 余额分档与用户手动顺序都已包含在内，不被本次重排打乱）。
 *
 * @param ranked - 已经按既有规则排好序的候选（原顺序 = 既有优先级）。
 * @param lookup - 目录查询结果；缺省/失效即不做「优先」。
 * @returns 新数组（不修改入参）。
 */
export function preferLoomyAccountsByCatalog<T extends { id: string }>(
  ranked: readonly T[],
  lookup: LoomyModelCatalogLookup | undefined,
): T[] {
  const original = [...ranked]
  if (lookup === undefined || original.length === 0) return original
  // 只要有一个候选账号的目录未知，整轮退回原排序：未知不是「不含」。
  if (!original.every((account) => lookup.known.has(account.id))) return original
  const preferred = original.filter((account) => lookup.containing.has(account.id))
  if (preferred.length === 0) return original
  const fallback = original.filter((account) => !lookup.containing.has(account.id))
  return [...preferred, ...fallback]
}
