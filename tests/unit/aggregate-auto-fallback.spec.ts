import { describe, expect, it, vi } from 'vitest'
import { AggregateAdapter, AGGREGATE_PROVIDER } from '../../src/aggregate-adapter.js'
import { isInsideAggregateDispatch } from '../../src/aggregate-dispatch-context.js'
import {
  candidateStateOf,
  describeCandidateState,
} from '../../plugin-src/client/aggregate-panel-logic.js'

/**
 * 回归测试（2026-12-19）：`auto` 的**后备候选**，以及它与面板文案的对拍。
 *
 * 用户报障：常用渠道额度耗尽、且出现「探测说有余额、推理时额度不足」的漂移后，
 * 其他**未接入临期折算、默认不参与轮换**的渠道顶不上来，于是报「无供应商可用」，
 * 或只剩一个额度将尽的候选（如 baizhi）、它失败后 `dispatch` 无处可切、把
 * `QUOTA_EXCEEDED` 抛给整个 run。
 *
 * 修法：`auto` 建池时并行收集「未被用户显式拒绝」的候选作为 `backup`，
 * **只填常规候选没占满的剩余名额**（常规够用时一个都不进来）。
 *
 * 三家覆盖三种门控态：
 * - `buddy` / `baizhi`：在 `WIRED_EXPIRY_PROVIDERS` 里 ⇒ 默认 `allowed`（常规候选）。
 * - `cline` / `qiniu`：不在 `WIRED_EXPIRY_PROVIDERS` 里 ⇒ 默认 `default-rejected`（后备候选）。
 */

/** 一个渠道的目录（provider → 模型表）。 */
type Catalog = Record<string, Array<{ id: string; name?: string }>>

/** 默认目录：三家各一个模型（与既有用例一致）。 */
const DEFAULT_CATALOG: Catalog = {
  buddy: [{ id: 'deepseek-v4-pro' }],
  baizhi: [{ id: 'deepseek-v4-pro' }],
  cline: [{ id: 'deepseek-v4-pro' }],
}

const MESSAGES = [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]

type StreamHook = (options: { provider: string; model: string }) => AsyncIterable<unknown>

/**
 * 造一个最小 ctx + 可断言的 logger。
 *
 * `llm.stream` 默认**调用即抛**（绝大多数用例只走建池，不该发请求）；需要走
 * 派发的用例（`hasNextCandidate`）用 `stream` 注入。
 */
function makeWorld(catalogs: Catalog = DEFAULT_CATALOG, stream?: StreamHook) {
  const logger = { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }
  const ctx = {
    logger,
    llm: {
      listProviders: () => Object.keys(catalogs).map((id) => ({ id, name: id })),
      listModels: async (provider: string) => catalogs[provider] ?? [],
      resolveModelInfo: async (provider: string, id: string) => ({ provider, id }),
      stream: stream ?? (() => { throw new Error('本用例不应调用 stream') }),
    },
  } as never
  return { ctx, logger }
}

/** 只要 ctx 的旧签名（既有用例）。 */
function makeCtx(catalogs?: Catalog, stream?: StreamHook) {
  return makeWorld(catalogs, stream).ctx
}

/**
 * 造一个最小账号池：默认所有渠道都有账号；可按 provider 返回 null 模拟「无可用账号」。
 *
 * `calls` 传入数组时逐次记录 `getAvailableAccount` 的入参（F5 用它数查询次数）。
 */
function makePool(
  noAccountFor: ReadonlySet<string> = new Set(),
  calls?: Array<[string, string]>,
) {
  return {
    disabledModelsFor: () => new Set<string>(),
    getAvailableAccount: async (provider: string, modelId: string) => {
      calls?.push([provider, modelId])
      return noAccountFor.has(provider) ? null : { entry: { id: 'a1' }, credential: {} }
    },
  } as never
}

/** 暴露内部方法，供用例直接调 `candidatesFor('auto')`。 */
function internalOf(adapter: AggregateAdapter) {
  return adapter as unknown as {
    candidatesFor: (model: string) => Promise<Array<{ provider: string; realId: string; expiry: number }>>
  }
}

/** 候选的唯一键（与用例断言的书写形态一致：`provider|realId`）。 */
const keyOf = (target: { provider: string; realId: string }) => `${target.provider}|${target.realId}`

const keysOf = (targets: Array<{ provider: string; realId: string }>) => targets.map(keyOf)

describe('auto 后备候选（严格候选耗尽时顶上）', () => {
  it('★ 常规候选全被探针判 UNUSABLE 时，default-rejected 的渠道作为后备纳入 targets', async () => {
    // ⚠️ 探针对**所有**渠道返回 `UNUSABLE` ⇒ 常规候选（buddy/baizhi）被剔除，
    //    旧实现下 auto 的 targets 会为空（报「无供应商可用」）。
    const ctx = makeCtx()
    const adapter = new AggregateAdapter(ctx, {
      accountPool: makePool(),
      expiryProbe: async () => -1, // UNUSABLE
    })
    await adapter.refreshCatalog()

    const targets = await internalOf(adapter).candidatesFor('auto')

    expect(targets.length, '常规耗尽后必须有候选，否则本用例是同义反复').toBeGreaterThan(0)
    // cline 是 default-rejected（未接入临期折算），必须作为后备被纳入。
    expect(targets.map((t) => t.provider)).toContain('cline')
    // 常规候选（allowed）即便被探针判 UNUSABLE，仍保留在后备里（本修复不剔除它们）。
    expect(targets.map((t) => t.provider)).toContain('buddy')
  })

  it('★ 显式拒绝的渠道**永不**进入 auto 后备', async () => {
    const ctx = makeCtx()
    const adapter = new AggregateAdapter(ctx, {
      accountPool: makePool(),
      expiryProbe: async () => -1, // UNUSABLE，逼出兜底
      rejections: () => ({
        'deepseek-v4-pro': {
          cline: { 'deepseek-v4-pro': true }, // 用户显式拒绝 cline
        },
      }),
      allowed: () => ({}),
    })
    await adapter.refreshCatalog()

    const targets = await internalOf(adapter).candidatesFor('auto')
    expect(targets.map((t) => t.provider)).not.toContain('cline')
  })

  it('★ 无可用账号的渠道（getAvailableAccount 返回 null）不进后备', async () => {
    const ctx = makeCtx()
    const adapter = new AggregateAdapter(ctx, {
      accountPool: makePool(new Set(['cline'])), // cline 无可用账号
      expiryProbe: async () => -1,
    })
    await adapter.refreshCatalog()

    const targets = await internalOf(adapter).candidatesFor('auto')
    expect(targets.map((t) => t.provider)).not.toContain('cline')
  })

  it('★ 常规候选健康（探针 NEVER）时，后备仍排在其**之后**、且常规候选被优先消耗', async () => {
    // 探针对常规候选返回 NEVER（可用）⇒ 常规候选进入 ranked 且排在前。
    const ctx = makeCtx()
    const adapter = new AggregateAdapter(ctx, {
      accountPool: makePool(),
      expiryProbe: async () => Number.POSITIVE_INFINITY, // NEVER
    })
    await adapter.refreshCatalog()

    const targets = await internalOf(adapter).candidatesFor('auto')
    const providers = targets.map((t) => t.provider)

    // 常规候选（allowed）必须出现在候选序里。
    expect(providers).toContain('buddy')
    expect(providers).toContain('baizhi')
    // 后备候选只能出现在常规候选**之后**（首个常规候选的索引 < 任何后备的索引）。
    const firstRegular = Math.min(
      providers.indexOf('buddy'),
      providers.indexOf('baizhi'),
    )
    if (providers.includes('cline')) {
      expect(providers.indexOf('cline'), '后备必须排在常规候选之后').toBeGreaterThan(firstRegular)
    }
  })
})

/**
 * ⚠️⚠️ F1 的判据：**兜底只填「剩余名额」**，不是「常规刚好 = limit」。
 *
 * 这一组用例锁死的是「兜底不能挤掉常规候选」：
 * 初版把兜底先 concat 进待排序数组再一起 `pickDiversified` ⇒ 兜底在**第一轮**就按
 * provider 配额占位，而常规的「第 3+ 名」要等补齐轮 ⇒ 实测 `limit=5/7/12` 都会挤掉
 * 常规候选（`limit=12` 时 ranked 长度正好 == limit 仍被挤 6 条）。
 */
describe('★★ F1：兜底只填剩余名额（常规够用时逐字不变）', () => {
  /** 三家已接入（buddy/workbuddy/loomy）× 三个模型，价格单调（决定排序与身份）。 */
  const wiredThreeByThree = (): Catalog => ({
    buddy: [
      { id: 'm1', name: 'M1 · x0.10' },
      { id: 'm2', name: 'M2 · x0.20' },
      { id: 'm3', name: 'M3 · x0.30' },
    ],
    workbuddy: [
      { id: 'm1', name: 'M1 · x0.45' },
      { id: 'm2', name: 'M2 · x0.55' },
      { id: 'm3', name: 'M3 · x0.65' },
    ],
    loomy: [
      { id: 'm1', name: 'M1 · x0.75' },
      { id: 'm2', name: 'M2 · x0.85' },
      { id: 'm3', name: 'M3 · x0.95' },
    ],
  })

  it('★★ 常规 ≥ limit ⇒ targets 与改前**逐字相同**，兜底一个都不进来', async () => {
    // 形态刻意做成「常规第一轮装不满」：2 家已接入 × 3 模型 = 6 个常规候选，
    // 另有 4 家兜底 × 3 模型 ⇒ 每个虚拟模型 6 个候选 ⇒ `limit = 6`。
    // `pickDiversified` 的配额是 `min(2, limit-1) = 2` ⇒ 第一轮只取 2×2 = 4 个，
    // 剩下 2 个常规候选进「补齐轮」。
    // ⚠️ 这正是判据的试金石：把兜底先 concat 进待排序数组再一起 `pickDiversified`
    //    （本 PR 初版的写法）时，第一轮的 4 个之后**接下来轮到的是兜底**（它们每个
    //    渠道的配额都还没用）⇒ 两个补齐轮的常规候选被挤掉 2 条。改后兜底一个都不进来。
    const catalogs: Catalog = {
      buddy: [
        { id: 'm1', name: 'M1 · x0.10' },
        { id: 'm2', name: 'M2 · x0.20' },
        { id: 'm3', name: 'M3 · x0.30' },
      ],
      workbuddy: [
        { id: 'm1', name: 'M1 · x0.45' },
        { id: 'm2', name: 'M2 · x0.55' },
        { id: 'm3', name: 'M3 · x0.65' },
      ],
      cline: [
        { id: 'm1', name: 'M1 · x0.01' },
        { id: 'm2', name: 'M2 · x0.02' },
        { id: 'm3', name: 'M3 · x0.03' },
      ],
      qiniu: [
        { id: 'm1', name: 'M1 · x0.04' },
        { id: 'm2', name: 'M2 · x0.05' },
        { id: 'm3', name: 'M3 · x0.06' },
      ],
      opencode: [
        { id: 'm1', name: 'M1 · x0.07' },
        { id: 'm2', name: 'M2 · x0.08' },
        { id: 'm3', name: 'M3 · x0.09' },
      ],
      gemini: [
        { id: 'm1', name: 'M1 · x0.11' },
        { id: 'm2', name: 'M2 · x0.12' },
        { id: 'm3', name: 'M3 · x0.13' },
      ],
    }
    const { ctx } = makeWorld(catalogs)
    const adapter = new AggregateAdapter(ctx, {
      accountPool: makePool(),
      expiryProbe: async () => Number.POSITIVE_INFINITY, // 全部 NEVER ⇒ 只按倍率排
    })
    await adapter.refreshCatalog()

    const targets = await internalOf(adapter).candidatesFor('auto')

    // 改前的算法 = `pickDiversified(ranked, limit)`：全部 NEVER ⇒ 按倍率升序
    // `buddy/m1(0.10) → buddy/m2(0.20) → buddy/m3(0.30) → workbuddy/m1(0.45) → …
    //  → workbuddy/m3(0.65)`；limit = 6、配额 = 2 ⇒ 第一轮 4 个、补齐轮再补 2 个。
    expect(keysOf(targets), '常规够用时 targets 必须与改前逐字相同').toEqual([
      'buddy|m1',
      'buddy|m2',
      'workbuddy|m1',
      'workbuddy|m2',
      'buddy|m3',
      'workbuddy|m3',
    ])
    // 兜底一个都不许出现 —— 常规已经填满 limit，故连「补位」都轮不到。
    for (const fallback of ['cline', 'qiniu', 'opencode', 'gemini']) {
      expect(targets.map((t) => t.provider), `兜底 ${fallback} 不得挤进 targets`).not.toContain(fallback)
    }
  })

  it('★★ 常规 < limit ⇒ 兜底**只填空位**，且整体排在常规之后', async () => {
    // m1/m2 各有 4 家候选（buddy/workbuddy + cline/qiniu）⇒ `limit = 4`。
    // workbuddy 无可用账号 ⇒ 常规只剩 buddy 的 3 个 ⇒ primary = 3 < limit = 4
    // ⇒ 兜底只能补 **1** 个（不是把所有兜底都塞进来）。
    const catalogs: Catalog = {
      buddy: [
        { id: 'm1', name: 'M1 · x0.10' },
        { id: 'm2', name: 'M2 · x0.20' },
        { id: 'm3', name: 'M3 · x0.30' },
      ],
      workbuddy: [
        { id: 'm1', name: 'M1 · x0.45' },
        { id: 'm2', name: 'M2 · x0.55' },
        { id: 'm3', name: 'M3 · x0.65' },
      ],
      cline: [
        { id: 'm1', name: 'M1 · x0.01' },
        { id: 'm2', name: 'M2 · x0.02' },
      ],
      qiniu: [
        { id: 'm1', name: 'M1 · x0.04' },
        { id: 'm2', name: 'M2 · x0.05' },
      ],
    }
    const { ctx } = makeWorld(catalogs)
    const adapter = new AggregateAdapter(ctx, {
      accountPool: makePool(new Set(['workbuddy'])),
      expiryProbe: async () => Number.POSITIVE_INFINITY,
    })
    await adapter.refreshCatalog()

    const targets = await internalOf(adapter).candidatesFor('auto')

    expect(targets.length, '必须补齐到 limit').toBe(4)
    // 前 3 个是常规候选（buddy，按倍率升序）。
    expect(keysOf(targets).slice(0, 3), '常规候选先进、且保持原序').toEqual([
      'buddy|m1',
      'buddy|m2',
      'buddy|m3',
    ])
    // 第 4 个才是兜底，且**只有一个**（补 1 个空位）。
    const fallback = targets.slice(3)
    expect(fallback.length, '兜底只填剩余名额（4 - 3 = 1）').toBe(1)
    expect(['cline', 'qiniu'], '兜底必须是未接入临期折算的渠道').toContain(fallback[0]!.provider)
  })

  it('★★ 同渠道多模型（每家 3 模型 × 3 家 + 兜底 2 家）⇒ targets 里**没有重复** provider|realId', async () => {
    // 3 家已接入 × 3 模型 + 2 家兜底 × 3 模型 ⇒ 每个虚拟模型 5 个候选 ⇒ limit = 5。
    // 只让 buddy 有账号 ⇒ primary = 3（< 5），兜底补 2 个。
    // ⚠️ 若去掉「已在常规候选序里的不重复追加」（`seenKeys` 的种子），兜底会把
    //    buddy 的 3 个候选再追加一次 ⇒ 前两个空位就是 buddy/m1、buddy/m2 ⇒ 重复。
    const catalogs: Catalog = {
      ...wiredThreeByThree(),
      cline: [
        { id: 'm1', name: 'M1 · x0.01' },
        { id: 'm2', name: 'M2 · x0.02' },
        { id: 'm3', name: 'M3 · x0.03' },
      ],
      qiniu: [
        { id: 'm1', name: 'M1 · x0.04' },
        { id: 'm2', name: 'M2 · x0.05' },
        { id: 'm3', name: 'M3 · x0.06' },
      ],
    }
    const { ctx } = makeWorld(catalogs)
    const adapter = new AggregateAdapter(ctx, {
      accountPool: makePool(new Set(['workbuddy', 'loomy'])),
      expiryProbe: async () => Number.POSITIVE_INFINITY,
    })
    await adapter.refreshCatalog()

    const targets = await internalOf(adapter).candidatesFor('auto')
    const keys = keysOf(targets)

    expect(keys, '必须补齐到 limit').toHaveLength(5)
    expect(new Set(keys).size, '★★ targets 里不得有重复的 provider|realId').toBe(keys.length)
    // 常规 3 个 + 兜底 2 个（来自 fallback 两家，不是常规候选的重复）。
    expect(keys.slice(0, 3)).toEqual(['buddy|m1', 'buddy|m2', 'buddy|m3'])
    expect(targets.slice(3).every((t) => t.provider === 'cline' || t.provider === 'qiniu'),
      '补位必须来自兜底池').toBe(true)
  })
})

describe('★★ F5：兜底过滤复用常规的可用性结果（不重查）', () => {
  it('同一候选的 getAvailableAccount 只被查一次', async () => {
    // 3 家已接入 × 3 模型 + 2 家兜底 × 3 模型：常规池 9 个唯一候选、兜底池 15 个
    // （常规 9 个是它的超集）。
    // - 修后：常规 9 次 + 兜底里**常规没有的** 6 次 = 15 次；
    // - 修前：常规 9 次 + 兜底整池 15 次 = 24 次（常规那 9 个被查两遍）。
    const catalogs: Catalog = {
      buddy: [{ id: 'm1' }, { id: 'm2' }, { id: 'm3' }],
      workbuddy: [{ id: 'm1' }, { id: 'm2' }, { id: 'm3' }],
      loomy: [{ id: 'm1' }, { id: 'm2' }, { id: 'm3' }],
      cline: [{ id: 'm1' }, { id: 'm2' }, { id: 'm3' }],
      qiniu: [{ id: 'm1' }, { id: 'm2' }, { id: 'm3' }],
    }
    const calls: Array<[string, string]> = []
    const { ctx } = makeWorld(catalogs)
    const adapter = new AggregateAdapter(ctx, {
      accountPool: makePool(new Set(), calls),
      expiryProbe: async () => Number.POSITIVE_INFINITY,
    })
    await adapter.refreshCatalog()

    await internalOf(adapter).candidatesFor('auto')

    const keys = calls.map(([provider, modelId]) => `${provider}|${modelId}`)
    expect(calls.length, '常规 9 + 兜底新增 6（不是 9 + 15）').toBe(15)
    expect(new Set(keys).size, '每个 provider|realId 只查一次').toBe(keys.length)
  })
})

describe('★★ F4：后备条数的日志用 info、且同 N 不重复打', () => {
  it('两次建池（TTL=0）只为同一个 N 打一条 info；且不再用 warn', async () => {
    const catalogs: Catalog = {
      buddy: [{ id: 'm1', name: 'M1 · x0.10' }],
      cline: [{ id: 'm1', name: 'M1 · x0.20' }],
    }
    const { ctx, logger } = makeWorld(catalogs)
    const blocked = new Set<string>()
    const pool = {
      disabledModelsFor: () => new Set<string>(),
      getAvailableAccount: async (provider: string) => (
        blocked.has(provider) ? null : { entry: { id: 'a1' }, credential: {} }
      ),
    } as never
    const adapter = new AggregateAdapter(ctx, {
      accountPool: pool,
      expiryProbe: async () => Number.POSITIVE_INFINITY,
      ttlMs: 0, // 每次调用都重建候选序（否则命缓存、根本不会打日志）
    })
    await adapter.refreshCatalog()

    await internalOf(adapter).candidatesFor('auto')
    await internalOf(adapter).candidatesFor('auto')
    expect(logger.info, '同一 N 只打一次').toHaveBeenCalledTimes(1)
    expect(String(logger.info.mock.calls[0]?.[0])).toContain('auto 追加 1 个后备候选')

    // 后备消失（cline 无账号）⇒ 不打日志；恢复后同样 N=1 ⇒ **也不再打**
    // （`lastFallbackCount` 只记非零那次，见字段注释的取舍）。
    blocked.add('cline')
    await internalOf(adapter).candidatesFor('auto')
    blocked.delete('cline')
    await internalOf(adapter).candidatesFor('auto')
    expect(logger.info, 'N 未变化（即使中间归零过）都不重复打').toHaveBeenCalledTimes(1)

    // ⚠️ 这条日志**不得**走 warn（健康路径每 60 秒一条，会淹没真正的问题）。
    const warned = logger.warn.mock.calls.map((call) => String(call[0]))
    expect(warned.some((line) => line.includes('后备候选')), '不得用 warn 写常态日志').toBe(false)
  })
})

describe('★★ F2：面板三态与真实轮换的候选集对拍（candidatesFor × describeCatalog）', () => {
  /**
   * 不变式（规格 §5.1 的「面板与真实轮换的候选集必须一致」）：
   * - `state === 'default-rejected'` 的候选**确实**出现在 auto targets 里，且在**后备段**
   *   （排在全部 `allowed` 之后）—— 这正是 F2 改文案的依据；
   * - `state === 'rejected'`（用户显式拒绝）的候选**必不在** targets 里（连后备都不进）。
   */
  it('default-rejected 必在后备段、rejected 必不在', async () => {
    const catalogs: Catalog = {
      buddy: [{ id: 'm1', name: 'M1 · x0.10' }],
      cline: [{ id: 'm1', name: 'M1 · x0.20' }],
    }

    /** 造一个世界并返回「面板态」与「真实 targets」。 */
    const probeWorld = async (rejections: Record<string, unknown> = {}) => {
      const { ctx } = makeWorld(catalogs)
      const adapter = new AggregateAdapter(ctx, {
        accountPool: makePool(),
        expiryProbe: async () => Number.POSITIVE_INFINITY,
        rejections: () => rejections,
        allowed: () => ({}),
      })
      await adapter.refreshCatalog()
      const catalog = await adapter.describeCatalog()
      const model = catalog.models[0]!
      const panelStates = new Map(
        model.candidates.map((candidate) => [
          `${candidate.provider}|${candidate.realId}`,
          // ⚠️ 走**客户端**判据（面板读宿主下发的 `state`），不是测试自己另写一套。
          candidateStateOf(model.canonicalId, candidate, {}),
        ]),
      )
      const targets = await internalOf(adapter).candidatesFor('auto')
      return { model, panelStates, targets, keys: keysOf(targets) }
    }

    const first = await probeWorld()
    expect(first.panelStates.get('buddy|m1')).toBe('allowed')
    expect(first.panelStates.get('cline|m1')).toBe('default-rejected')
    // ① default-rejected 的候选**确实在** targets 里（否则「仅后备」是假话）。
    expect(first.keys).toContain('cline|m1')
    // ② 它必须排在**后备段**：全部 allowed 之后。
    expect(first.keys.indexOf('cline|m1')).toBeGreaterThan(first.keys.indexOf('buddy|m1'))
    // ③ 面板 label 与真实行为一致（面板说的是「仅后备」，这里它确实是最后一个）。
    const clineRow = first.model.candidates.find((c) => c.provider === 'cline')!
    const state = describeCandidateState({
      state: clineRow.state,
      expiryWired: clineRow.expiryWired,
    })
    expect(state.label).toBe('无临期积分 · 仅后备')
    expect(first.keys.at(-1), '后备就是「末位」').toBe('cline|m1')

    // ④ 用户**显式拒绝**它就真的不进 targets（`rejected` 必不在，连后备都被排除）。
    const rejected = await probeWorld({
      m1: { cline: { m1: true } },
    })
    expect(rejected.panelStates.get('cline|m1')).toBe('rejected')
    expect(rejected.keys, '显式拒绝的候选不得出现在 targets（含后备段）').not.toContain('cline|m1')
    expect(rejected.keys).toContain('buddy|m1')
  })
})

describe('★★ F6：hasNextCandidate 因后备而变宽（最后一个常规候选也有退路）', () => {
  it('最后一个常规候选挂聚合标记（排队可快速切换），最后一个后备不挂（排队照旧等待）', async () => {
    // 虚拟模型 m1 只有 buddy（常规）+ cline（后备）两个候选 ⇒ limit = 2。
    // 常规只剩 buddy ⇒ primary = 1 < limit ⇒ 后备 cline 补位 ⇒ targets =
    // [buddy/m1, cline/m1]。于是 buddy 这个「最后一个常规候选」的
    // `index + 1 < targets.length` 现在为 **true**（改前是 false）。
    const catalogs: Catalog = {
      buddy: [{ id: 'm1', name: 'M1 · x0.10' }],
      cline: [{ id: 'm1', name: 'M1 · x0.20' }],
    }
    const markers: Record<string, boolean> = {}
    const sent: string[] = []
    const stream: StreamHook = (options) => (async function* () {
      sent.push(options.provider)
      markers[options.provider] = isInsideAggregateDispatch()
      await new Promise((resolve) => { setTimeout(resolve, 0) })
      if (options.provider === 'buddy') {
        // 常规候选失败 ⇒ dispatch 切到后备。
        throw new Error('常规候选失败')
      }
      yield { type: 'text-delta', index: 0, text: 'ok' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })()

    const { ctx } = makeWorld(catalogs, stream)
    const adapter = new AggregateAdapter(ctx, {
      accountPool: makePool(),
      expiryProbe: async () => Number.POSITIVE_INFINITY,
    })

    const call = await adapter.prepareCall(AGGREGATE_PROVIDER, 'auto')
    let text = ''
    for await (const chunk of call.stream({ messages: MESSAGES } as never)) {
      const value = chunk as { type: string; text?: string }
      if (value.type === 'text-delta' && typeof value.text === 'string') text += value.text
    }

    expect(sent, '常规失败后必须真的切到后备').toEqual(['buddy', 'cline'])
    expect(text).toBe('ok')
    expect(markers.buddy,
      '★ 最后一个常规候选后面还有后备 ⇒ 挂聚合标记（qoder 排队改判为可快速切换）').toBe(true)
    expect(markers.cline,
      '★ 最后一个候选（后备）没有退路 ⇒ 不挂标记（排队照旧等待，不是让排队失效）').toBe(false)
  })
})

it('手动刷新单个渠道即时更新聚合候选，不重新请求其它渠道', async () => {
  const ctx = makeCtx({ trae: [{ id: 'qwen4-max' }], workbuddy: [{ id: 'qwen4-max' }] })
  const adapter = new AggregateAdapter(ctx, { accountPool: makePool(), expiryProbe: async () => Date.now() + 60000 })
  const listed = vi.spyOn((ctx as {llm: {listModels(provider: string): Promise<unknown>}}).llm, 'listModels')
  const providers = async () => (await adapter.refreshCatalog()).find(m => m.key === 'qwen4-max')?.candidates.map(c => c.provider)
  expect(await providers()).toEqual(['trae', 'workbuddy'])
  const clear = vi.spyOn(adapter, 'clearChoiceCache')
  await adapter.updateProviderCatalog('trae', [])
  expect(await providers()).toEqual(['workbuddy'])
  await adapter.updateProviderCatalog('trae', [{ id: 'qwen4-max' }])
  expect(await providers()).toEqual(['trae', 'workbuddy'])
  expect(listed).toHaveBeenCalledTimes(2)
  expect(clear).toHaveBeenCalledTimes(2)
})
