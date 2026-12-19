import { describe, expect, it, vi } from 'vitest'
import { AggregateAdapter } from '../../src/aggregate-adapter.js'

/**
 * 回归测试（2026-12-19）：`auto` 的**后备候选**。
 *
 * 用户报障：常用渠道额度耗尽、且出现「探测说有余额、推理时额度不足」的漂移后，
 * 其他**未接入临期折算、默认不参与轮换**的渠道顶不上来，于是报「无供应商可用」，
 * 或只剩一个额度将尽的候选（如 baizhi）、它失败后 `dispatch` 无处可切、把
 * `QUOTA_EXCEEDED` 抛给整个 run。
 *
 * 修法：`auto` 建池时并行收集「未被用户显式拒绝」的候选作为后备，**排在常规候选之后**
 * —— 常规候选被 `limit` 截断/优先消耗；常规不够或全不可用时，后备才被选中，dispatch
 * 得以切换。
 *
 * 三家覆盖三种门控态：
 * - `buddy` / `baizhi`：在 `WIRED_EXPIRY_PROVIDERS` 里 ⇒ 默认 `allowed`（常规候选）。
 * - `cline`：不在 `WIRED_EXPIRY_PROVIDERS` 里 ⇒ 默认 `default-rejected`（后备候选）。
 */

/** 造一个最小账号池：默认所有渠道都有账号；可按 provider 返回 null 模拟「无可用账号」。 */
function makePool(noAccountFor: ReadonlySet<string> = new Set()) {
  return {
    disabledModelsFor: () => new Set<string>(),
    getAvailableAccount: async (provider: string) => (
      noAccountFor.has(provider) ? null : { entry: { id: 'a1' }, credential: {} }
    ),
  } as never
}

/** 造一个最小 ctx：三家的目录各给一个模型。 */
function makeCtx() {
  const catalogs: Record<string, Array<{ id: string; name?: string }>> = {
    buddy: [{ id: 'deepseek-v4-pro' }],
    baizhi: [{ id: 'deepseek-v4-pro' }],
    cline: [{ id: 'deepseek-v4-pro' }],
  }
  return {
    logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
    llm: {
      listProviders: () => Object.keys(catalogs).map((id) => ({ id, name: id })),
      listModels: async (provider: string) => catalogs[provider] ?? [],
      resolveModelInfo: async (provider: string, id: string) => ({ provider, id }),
      stream: () => { throw new Error('本用例不应调用 stream') },
    },
  } as never
}

/** 暴露内部方法，供用例直接调 `candidatesFor('auto')`。 */
function internalOf(adapter: AggregateAdapter) {
  return adapter as unknown as {
    candidatesFor: (model: string) => Promise<Array<{ provider: string; realId: string }>>
  }
}

const byProvider = (targets: Array<{ provider: string }>) =>
  targets.map((t) => t.provider).sort()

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
