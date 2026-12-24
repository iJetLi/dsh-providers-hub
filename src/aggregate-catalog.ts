/**
 * 从各渠道目录**推导**虚拟模型表：`虚拟模型(规范键) → 候选条目[]`。
 *
 * ## 输入从哪来
 *
 * 装配层把每个 provider 的 `ctx.llm.listModels(provider)` 结果传进来。⚠️ 该结果
 * **已被各适配器按用户黑名单过滤**（每个 `listModels` 内部都套了
 * `disabledModelsFor`）⇒ 被用户关闭的模型**天然不会**成为候选，无需在本层再筛。
 *
 * ## 两条不变的输出约定
 *
 * 1. **候选条目保留真实 id 与真实展示名**：面板子列表要逐行显示「哪个渠道的哪个
 *    modelId」，用户据此核查合并是否正确并逐条拒绝（设计文档 §7.1）；
 * 2. **虚拟模型按候选数降序、候选按渠道名升序**：降序让冗余度高的模型在前
 *    （渠道多 = 更不容易挂）；升序让面板与日志的顺序可比对。
 *
 * @module src/aggregate-catalog.ts
 */

import { canonicalDisplayName, canonicalKeyFor } from './canonical-models.js'
import { sourceKey, type ModelAlias } from './aggregate-aliases.js'
import { priceFactorFromName } from './aggregate-core.js'

/** 一条候选：某个渠道下承载该虚拟模型的那个真实模型。 */
export interface CandidateEntry {
  /** 渠道 id。 */
  provider: string
  /** 该渠道的**真实** modelId（转发时用它，不是规范键）。 */
  realId: string
  /** 该渠道的展示名（含倍率等运行时信息，原样保留）。 */
  realName: string
  /** 倍率（`priceFactorFromName` 的结果，`Infinity` = 无标注）。 */
  price: number
  /** 自定义映射前的规范键，供面板展示。 */
  defaultKey?: string
  /** 归属来源：`patch` 的条目应在面板上标 `⚠️补丁` 供人工核查。 */
  via: 'id' | 'name' | 'patch'
}

/** 一个虚拟模型：对外暴露的规范条目 + 它的候选表。 */
export interface VirtualModel {
  /** 规范键（= 对外 modelId）。 */
  key: string
  /** 规范展示名。 */
  name: string
  /** 候选表（按渠道名升序）。 */
  candidates: CandidateEntry[]
}

/** 目录条目形状（与 `LlmModelInfo` 的最小交集）。 */
export interface CatalogModel {
  id: string
  name?: string
  /** 目录下发的免费标记（可选；与 id 字面免费标识取并集，用于免费/付费分池）。 */
  isFree?: boolean
}

/**
 * 构建虚拟模型表。
 *
 * @param catalogs - `provider → 该渠道的目录`（应已按用户黑名单过滤）。
 * @returns 虚拟模型数组：候选数降序，同数按 key 升序（结果稳定、可断言）。
 */
export function buildVirtualModels(
  catalogs: Readonly<Record<string, readonly CatalogModel[]>>,
): VirtualModel[] {
  const byKey = new Map<string, CandidateEntry[]>()
  for (const [provider, models] of Object.entries(catalogs)) {
    for (const model of models) {
      // ⚠️ 必须用 `trim()` 判空，不能只判 `length === 0`（评审实测）：
      // `{ id: ' ' }` 归一后得到 `key === ''`、`name === ''` 的退化虚拟模型，
      // 而 DSH 的 `listModels` 校验要求 `name` 非空 —— **整个聚合目录会因此
      // 抛 INVALID_CATALOG 而不可用**（`canonical-models.ts` 的模块注释里也
      // 警告过这个失效形态）。真实目录给空白的概率极低，但代价是全局的。
      if (typeof model?.id !== 'string' || model.id.trim().length === 0) continue
      const realName = typeof model.name === 'string' && model.name.length > 0 ? model.name : model.id
      const mapped = canonicalKeyFor(
        provider,
        model.id,
        realName,
        model.isFree === true ? { isFree: true } : undefined,
      )
      if (mapped === undefined) continue
      const entry: CandidateEntry = {
        provider,
        realId: model.id,
        realName,
        price: priceFactorFromName(realName),
        via: mapped.via,
      }
      const list = byKey.get(mapped.key)
      if (list === undefined) byKey.set(mapped.key, [entry])
      else list.push(entry)
    }
  }

  return sortedModels(byKey)
}

/** 只对已入选的真实候选应用一次覆盖，目标键不会再次作为来源重定向。 */
export function applyModelAliases(
  base: VirtualModel[], aliases?: ReadonlyMap<string, ModelAlias>,
  names?: ReadonlyMap<string, string>,
): VirtualModel[] {
  if (!aliases?.size && !names?.size) return base
  const byKey = new Map<string, CandidateEntry[]>()
  for (const { key, candidates } of base) {
    for (const c of candidates) {
      const rule = aliases?.get(sourceKey(c))
      const target = rule?.target ?? key
      const list = byKey.get(target) ?? []
      // ⚠️ `defaultKey` **只对覆盖过的候选**存在：普通候选推的是**原对象**（不加键）。
      //    ⇒ 下游（`describeCatalog` 的 RPC 投影）必须保持同一口径，**不要**写成
      //    `{ defaultKey: candidate.defaultKey }` —— 那会给每条普通候选留下一个
      //    「存在但 undefined」的自有键，`JSON.stringify` 又把它丢掉 ⇒ 宿主内存里的
      //    目录与面板拿到的目录在 `toEqual` / `hasOwnProperty` 两类判据上分叉。
      list.push(rule ? { ...c, defaultKey: key } : c)
      byKey.set(target, list)
    }
  }
  return sortedModels(byKey, names)
}

function sortedModels(byKey: Map<string, CandidateEntry[]>, names?: ReadonlyMap<string, string>): VirtualModel[] {
  const models: VirtualModel[] = []
  for (const [key, candidates] of byKey.entries()) {
    // 同一虚拟模型下**同一个渠道**理论上可能有两条候选 —— 都保留，让用户在
    // 子列表里逐条看到并决定。
    //
    // ⚠️ 这个分支**当前真实数据里未观察到**，是防御性的：要发生它，需要某个
    // 渠道同时满足「走 `name` 通道（只有 qoder / qodercn）」且「两条不同 realId
    // 归一后的展示名相同」。探针实测该机制真实存在
    // （`canonicalKeyFor('qoder','gfmodel','GLM-5.3-Flash')` 与
    // `('qoder','gfmodel_x','GLM-5.3-Flash')` 同键），只是尚未在真实目录里见到。
    //
    // ⚠️ **不要**照抄本注释初版里的「buddy 的 `hy3` / `hy3-x` 都归一成 `hy3`」——
    // 那是**错的**：buddy 走 `id` 通道，实测 `hy3` 与 `hy3-x` 是两个不同的规范键
    //（`CANONICAL_NAMES` 也把它们登记为两个独立条目）。该错误示例源自计划初稿，
    // 评审实测后订正。
    candidates.sort((a, b) => (a.provider !== b.provider
      ? a.provider.localeCompare(b.provider)
      : a.realId.localeCompare(b.realId)))
    models.push({ key, name: names?.get(key) ?? canonicalDisplayName(key), candidates })
  }
  // 候选数降序；同数按 key 升序（稳定结果，便于断言与面板顺序稳定）。
  models.sort((a, b) => (b.candidates.length !== a.candidates.length
    ? b.candidates.length - a.candidates.length
    : a.key.localeCompare(b.key)))
  return models
}
