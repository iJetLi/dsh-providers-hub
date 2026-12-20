/**
 * PR #270 双审补齐（2026-12-20）：聚合面板手动刷新 / 单渠道目录同步 / 路由缓存。
 *
 * 每条都对应一处**无牙的注释承诺**或已实测缺陷（见交付的变异复核表）：
 * - B：`describeCatalog(true)` 后 choiceCache 不得再吐旧候选；
 * - M15：在途 `refreshCatalog` 不得覆盖并发的 `updateProviderCatalog`；
 * - A1：`aggregate.refreshForPanel()` 必须清路由缓存；
 * - A2：`updateProviderCatalog` 不得延长其它渠道的目录 TTL；
 * - A3：`resetRoutingAfterRefresh` 必须清网关目录缓存；
 * - A6：`updateProviderCatalog` 拒绝未知/不存活的 provider；
 * - A7：`refreshForPanel` 必须真的 force（TTL 内也重读）；
 * - E：别名 / 禁用开关在刷新后保留。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AggregateAdapter,
  AGGREGATE_CATALOG_TTL_MS,
  AGGREGATE_PROVIDER,
} from '../../src/aggregate-adapter.js'
import { AggregateAliases } from '../../src/aggregate-aliases.js'
import { buildVirtualModels } from '../../src/aggregate-catalog.js'
import { collectGatewayCatalogSnapshot } from '../../src/openai-gateway/models.js'

type Catalog = Record<string, Array<{ id: string; name?: string }>>

function makePool(disabled: Set<string> = new Set<string>()) {
  return {
    disabledModelsFor: () => disabled,
    getAvailableAccount: async () => ({ entry: { id: 'a1' }, credential: {} }),
  } as never
}

/** 可数的 ctx.llm：`catalogs` 可变（引用不变，内容可在用例中途改）。 */
function makeWorld(catalogs: Catalog) {
  const listModels = vi.fn(async (provider: string) => (catalogs[provider] ?? []).map(m => ({ ...m, provider })))
  const llm = {
    listProviders: () => Object.keys(catalogs).map(id => ({ id, name: id })),
    listModels,
    resolveModelInfo: async (provider: string, id: string) => ({ provider, id }),
    stream: () => { throw new Error('本用例不应调用 stream') },
  }
  return { llm, listModels }
}

type CandidatesFor = (model: string) => Promise<Array<{ provider: string; realId: string }>>
const internalOf = (adapter: AggregateAdapter) => adapter as unknown as { candidatesFor: CandidatesFor }

let home: string
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'jet-agg-refresh-')) })
afterEach(() => { rmSync(home, { recursive: true, force: true }); vi.useRealTimers() })

describe('PR #270 双审：聚合手动刷新与路由缓存', () => {
  it('B：describeCatalog(true) 之后 candidatesFor 不再返回已消失的旧候选', async () => {
    const catalogs: Catalog = { trae: [{ id: 'qwen4-max' }], workbuddy: [{ id: 'qwen4-max' }] }
    const { llm } = makeWorld(catalogs)
    const adapter = new AggregateAdapter({ logger: {}, llm } as never, {
      accountPool: makePool(),
      expiryProbe: async () => Date.now() + 60_000,
    } as never)
    const providers = async () => (await internalOf(adapter).candidatesFor('qwen4-max')).map(t => t.provider)
    expect(await providers()).toEqual(['trae', 'workbuddy'])
    // 上游下架 trae 的该模型；目录真的变了，但 choiceCache 仍在 60s TTL 内。
    delete catalogs.trae
    await adapter.describeCatalog(true)
    // describeCatalog(true) 后必须立刻看到新候选（旧实现仍返回 [trae, workbuddy]）。
    expect(await providers()).toEqual(['workbuddy'])
  })

  it('A1：aggregate.refreshForPanel() 也必须清路由缓存（不只 describeCatalog）', async () => {
    const catalogs: Catalog = { trae: [{ id: 'qwen4-max' }], workbuddy: [{ id: 'qwen4-max' }] }
    const { llm } = makeWorld(catalogs)
    const adapter = new AggregateAdapter({ logger: {}, llm } as never, {
      accountPool: makePool(),
      expiryProbe: async () => Date.now() + 60_000,
    } as never)
    const providers = async () => (await internalOf(adapter).candidatesFor('qwen4-max')).map(t => t.provider)
    expect(await providers()).toEqual(['trae', 'workbuddy'])
    delete catalogs.trae
    await adapter.refreshForPanel()
    expect(await providers()).toEqual(['workbuddy'])
  })

  it('A7：aggregate.refreshForPanel() 真的 force（60s TTL 内也重读全部渠道）', async () => {
    const catalogs: Catalog = { trae: [{ id: 'qwen4-max' }] }
    const { llm, listModels } = makeWorld(catalogs)
    const adapter = new AggregateAdapter({ logger: {}, llm } as never, {
      accountPool: makePool(),
      expiryProbe: async () => Date.now() + 60_000,
    } as never)
    await adapter.refreshCatalog()
    const afterFirst = listModels.mock.calls.length
    expect(afterFirst).toBeGreaterThan(0)
    await adapter.refreshCatalog()
    expect(listModels.mock.calls.length, '前置：TTL 内普通读不重拉').toBe(afterFirst)
    await adapter.refreshForPanel()
    expect(listModels.mock.calls.length, 'refreshForPanel 必须 force（去掉 true 后这里不变）').toBeGreaterThan(afterFirst)
  })

  it('M15：在途 refreshCatalog 不得覆盖并发 updateProviderCatalog 写入的渠道快照', async () => {
    let releaseTrae!: (models: Array<{ id: string; name?: string }>) => void
    const traeGate = new Promise<Array<{ id: string; name?: string }>>((resolve) => { releaseTrae = resolve })
    const catalogs: Catalog = { workbuddy: [{ id: 'qwen4-max' }] }
    const listModels = vi.fn(async (provider: string) => {
      if (provider === 'trae') return await traeGate
      return (catalogs[provider] ?? []).map(m => ({ ...m, provider }))
    })
    const llm = {
      listProviders: () => [{ id: 'trae' }, { id: 'workbuddy' }],
      listModels,
      resolveModelInfo: async (provider: string, id: string) => ({ provider, id }),
      stream: () => { throw new Error('不应调用 stream') },
    }
    const adapter = new AggregateAdapter({ logger: {}, llm } as never, {
      accountPool: makePool(),
      expiryProbe: async () => Date.now() + 60_000,
    } as never)
    // ① 整表读取启动：卡在 trae（workbuddy 已读到）。
    const inflight = adapter.refreshCatalog(true)
    await vi.waitFor(() => expect(listModels.mock.calls.some(c => c[0] === 'trae')).toBe(true))
    // ② 期间手动刷新 trae 完成（写入新目录）。
    await adapter.updateProviderCatalog('trae', [{ id: 'qwen4-new' }])
    // ③ 迟到的旧整表读取返回旧目录。
    releaseTrae([{ id: 'qwen4-old' }])
    await inflight
    // ④ trae 必须仍是手动刷新的新目录（旧在途读不得把它改回去）。
    const ids = new Set<string>()
    for (const m of (await adapter.describeCatalog()).models) for (const c of m.candidates) ids.add(`${c.provider}:${c.realId}`)
    expect(ids.has('trae:qwen4-new'), '旧在途读取覆盖了手动刷新的渠道快照').toBe(true)
    expect(ids.has('trae:qwen4-old')).toBe(false)
  })

  it('A2：updateProviderCatalog 不得延长其它渠道的目录 TTL（catalogAt 保持原值）', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const T0 = 1_000_000
    vi.setSystemTime(T0)
    let clock = T0
    const catalogs: Catalog = { trae: [{ id: 'qwen4-max' }], workbuddy: [{ id: 'qwen4-max' }] }
    const { llm, listModels } = makeWorld(catalogs)
    const adapter = new AggregateAdapter({ logger: {}, llm } as never, {
      accountPool: makePool(),
      now: () => clock,
      expiryProbe: async () => clock + 60_000,
    } as never)
    await adapter.refreshCatalog()
    const afterFirst = listModels.mock.calls.length
    expect(afterFirst).toBeGreaterThan(0)
    // 10 秒后手动刷新单个渠道：真实时刻与注入时钟一并推进，让
    // `applyCatalog(this.catalogAt)` 与 `applyCatalog(Date.now())` 分得开。
    clock = T0 + 10_000
    vi.setSystemTime(clock)
    await adapter.updateProviderCatalog('trae', [{ id: 'qwen4-max' }])
    const afterUpdate = listModels.mock.calls.length
    expect(afterUpdate, 'updateProviderCatalog 只替换该渠道快照，不得重读其它渠道').toBe(afterFirst)
    // 只推进到「原 catalogAt 起算的 TTL 已过」：若 updateProviderCatalog 用新时刻
    // 重置了 catalogAt（applyCatalog(Date.now()) = T0+10s），这里仍会判新鲜、不会重读。
    clock = T0 + AGGREGATE_CATALOG_TTL_MS + 1
    vi.setSystemTime(clock)
    await adapter.refreshCatalog()
    expect(listModels.mock.calls.length, 'updateProviderCatalog 延长了其它渠道的 TTL').toBeGreaterThan(afterUpdate)
  })

  it('A3：updateProviderCatalog / resetRoutingAfterRefresh 必须清网关目录缓存', async () => {
    const catalogs: Catalog = { trae: [{ id: 'qwen4-max' }] }
    const { llm } = makeWorld(catalogs)
    const adapter = new AggregateAdapter({ logger: {}, llm } as never, {
      accountPool: makePool(),
      expiryProbe: async () => Date.now() + 60_000,
    } as never)
    await adapter.refreshCatalog()
    const first = await collectGatewayCatalogSnapshot(llm as never)
    expect(await collectGatewayCatalogSnapshot(llm as never), '前置：30s 内命中网关目录缓存').toBe(first)
    await adapter.updateProviderCatalog('trae', [{ id: 'qwen4-max' }])
    const second = await collectGatewayCatalogSnapshot(llm as never)
    expect(second, 'resetRoutingAfterRefresh 掉了 clearGatewayCatalogCache').not.toBe(first)
  })

  it('A6：updateProviderCatalog 对未知/不存活 provider 是 no-op（不清路由缓存）', async () => {
    const catalogs: Catalog = { buddy: [{ id: 'qwen4-max' }] }
    const { llm } = makeWorld(catalogs)
    const adapter = new AggregateAdapter({ logger: {}, llm } as never, {
      accountPool: makePool(),
      expiryProbe: async () => Date.now() + 60_000,
    } as never)
    await adapter.refreshCatalog()
    const clear = vi.spyOn(adapter, 'clearChoiceCache')
    await adapter.updateProviderCatalog('trae', [{ id: 'leak' }])      // 未存活
    await adapter.updateProviderCatalog('not-a-provider', [{ id: 'leak' }])
    expect(clear, '没有 providerIds() 守卫时未知 provider 也会清缓存并写快照').not.toHaveBeenCalled()
    const { models } = await adapter.describeCatalog()
    expect(models.flatMap(m => m.candidates.map(c => `${c.provider}:${c.realId}`)))
      .not.toContain('trae:leak')
  })

  it('E：自定义别名在 updateProviderCatalog 刷新后保留（分裂组仍在）', async () => {
    const catalogs: Catalog = { buddy: [{ id: 'qwen4-max' }], doubao: [{ id: 'person-qwen4-max' }] }
    const { llm } = makeWorld(catalogs)
    const store = new AggregateAliases(home, vi.fn())
    const row = { provider: 'doubao', realId: 'person-qwen4-max', target: 'separate' }
    store.update({ ...row, expected: null }, buildVirtualModels(catalogs))
    const adapter = new AggregateAdapter({ logger: {}, llm } as never, {
      aliases: store,
      accountPool: makePool(),
      expiryProbe: async () => Date.now() + 60_000,
    } as never)
    await adapter.refreshCatalog()
    expect((await adapter.describeCatalog()).models.map(m => m.canonicalId)).toContain('separate')
    // 单渠道刷新（重建 providerCatalogs / baseCatalog）后别名仍生效。
    await adapter.updateProviderCatalog('buddy', [{ id: 'qwen4-max' }])
    const after = await adapter.describeCatalog()
    expect(after.models.map(m => m.canonicalId), '刷新后别名丢失').toContain('separate')
    const split = after.models.find(m => m.canonicalId === 'separate')
    expect(split?.candidates.map(c => `${c.provider}:${c.realId}`)).toEqual(['doubao:person-qwen4-max'])
  })

  it('E：禁用开关在刷新后保留（listModels 继续隐藏已关闭的聚合模型）', async () => {
    const disabled = new Set<string>()
    const catalogs: Catalog = { trae: [{ id: 'qwen4-max' }] }
    const { llm } = makeWorld(catalogs)
    const adapter = new AggregateAdapter({ logger: {}, llm } as never, {
      accountPool: makePool(disabled),
      expiryProbe: async () => Date.now() + 60_000,
    } as never)
    await adapter.describeCatalog()
    expect((await adapter.listModels(AGGREGATE_PROVIDER)).map(m => m.id)).toContain('qwen4-max')
    disabled.add('qwen4-max')
    expect((await adapter.listModels(AGGREGATE_PROVIDER)).map(m => m.id)).not.toContain('qwen4-max')
    // 刷新（单渠道目录同步）后禁用位仍生效。
    await adapter.updateProviderCatalog('trae', [{ id: 'qwen4-max' }])
    expect((await adapter.listModels(AGGREGATE_PROVIDER)).map(m => m.id), '刷新把已禁用的模型重新放出来了')
      .not.toContain('qwen4-max')
  })
})
