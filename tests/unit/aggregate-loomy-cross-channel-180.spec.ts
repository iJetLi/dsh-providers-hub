/**
 * issue #180 守卫：**loomy 的 `deepseek-v4.1-flash-1017` 必须并进 `DeepSeek V4.1 Flash`**，
 * 从而「loomy 限流 ⇒ 回落到 buddy / workbuddy」这条**跨渠道回落**成立；
 * 且「候选都在限流中」与「本来就没有候选」两句报错文案必须能区分。
 *
 * ## 缺陷（用户报障）
 *
 * loomy 走 `id` 通道（不在 `canonical-models.ts` 的 `PRIMARY_CHANNEL` 里），
 * 而本仓库铁律是**日期快照后缀不剥离**（`-1017` 与无后缀是两段生命周期）
 * ⇒ `deepseek-v4.1-flash-1017` 自成一个**孤立虚拟模型**、候选只有 loomy 自己。
 * ⇒ `DeepSeek V4.1 Flash` 只剩 buddy + workbuddy 两家候选 ⇒ loomy 那条限流时
 * **没有任何备胎**，请求直接失败（用户报障「卡 24 分钟」）。
 *
 * ## 本文件锁的五件事
 *
 * 1. 两者归**同一个规范键**（`canonicalKeyFor` 层）；
 * 2. `buildVirtualModels` 真的把 loomy 并进 `DeepSeek V4.1 Flash` 的候选表；
 * 3. 跨渠道回落成立，且**必须还是同一个模型**（不许换成「任意可用模型」）；
 * 4. 其它渠道的带后缀模型行为**不变**（不推广成「剥 `-NNNN`」的通用规则）；
 * 5. 两句文案可区分（限流中 vs 未参与轮换），错误码仍是无改动的
 *    `MISSING_CREDENTIAL`。
 *
 * @module tests/unit/aggregate-loomy-cross-channel-180.spec.ts
 */

import { describe, expect, it } from 'vitest'
import { AGGREGATE_PROVIDER, AggregateAdapter } from '../../src/aggregate-adapter.js'
import { buildVirtualModels } from '../../src/aggregate-catalog.js'
import { canonicalKeyFor, normalizeModelKey } from '../../src/canonical-models.js'

/** loomy 的目录条目（实测取自 `~/.dsh/jet-hub/cache/model-catalog/loomy.json`）。 */
const LOOMY_DS = { id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek V4.1 Flash 1017' }
/** buddy / workbuddy 的条目（无后缀那条）。 */
const BUDDY_DS = { id: 'deepseek-v4.1-flash', name: 'Deepseek-V4.1-Flash' }
/** 同目录里的**另一个**模型 —— 用来证明「回落不会换模型」。 */
const CODEARTS_GLM = { id: 'glm-5.3', name: 'GLM-5.3' }

/** 冻结的「当前时刻」（`options.now` 注入，让「约 N 分钟后」可断言）。 */
const FIXED_NOW = 1_800_000_000_000
/** 限流解禁时刻：+12 分钟。 */
const RESET_AT = FIXED_NOW + 12 * 60_000

type Catalog = Record<string, Array<{ id: string; name?: string }>>

/** 造一个最小 ctx：`llm.listModels` 播报给定目录，`stream` 把实际派发明细记下来。 */
function makeCtx(catalogs: Catalog, sent: string[], text = 'ok') {
  return {
    logger: { warn: () => {}, info: () => {}, error: () => {} },
    llm: {
      // ⚠️ `refreshCatalog` 先问 `listProviders()` 再逐个 `listModels` ⇒ 这个桩必须存在。
      listProviders: () => Object.keys(catalogs).map((id) => ({ id, name: id })),
      listModels: async (provider: string) => catalogs[provider] ?? [],
      resolveModelInfo: async (provider: string, id: string) => ({ provider, id }),
      stream: (options: { provider: string; model: string }) => {
        sent.push(`${options.provider}/${options.model}`)
        return (async function* () { yield { type: 'text', text } })()
      },
    },
  } as never
}

/**
 * 造账号池桩：`unavailable` 里的 provider 在**该候选自己的模型**上没有可用账号。
 *
 * ⚠️ `listAllAccounts` 只在**文案成因**那条路径被读（#180 ③），刻意也造出来 ——
 * 否则「限流中」那一格只能靠猜，而本文件要证明的是「能证明才报」。
 */
function makePool(input: {
  unavailable?: readonly string[]
  rateLimits?: ReadonlyArray<{ provider: string; realId: string; until: number; enabled?: boolean }>
}) {
  const unavailable = new Set(input.unavailable ?? [])
  const byProvider = new Map<string, Record<string, number>>()
  for (const entry of input.rateLimits ?? []) {
    const bucket = byProvider.get(entry.provider) ?? {}
    bucket[entry.realId] = entry.until
    byProvider.set(entry.provider, bucket)
  }
  return {
    disabledModelsFor: () => new Set<string>(),
    getAvailableAccount: async (provider: string) =>
      (unavailable.has(provider) ? null : { entry: { id: 'a1' }, credential: {} }),
    listAllAccounts: async () => [...byProvider.entries()].map(([provider, modelRateLimits]) => ({
      provider,
      enabled: true,
      modelRateLimits,
    })),
  } as never
}

/** 规范键（本文件的「同一个模型」判据）。 */
const DS_KEY = canonicalKeyFor('buddy', BUDDY_DS.id, BUDDY_DS.name)!.key

/** 把错误取出来（比 `rejects.toThrow` 更容易断言多条子串）。 */
async function captureError(work: Promise<unknown>): Promise<Error & { code?: string }> {
  try {
    await work
  } catch (error) {
    return error as Error & { code?: string }
  }
  throw new Error('期望抛错，但调用成功返回了')
}

/** `HH:MM`（与被测实现同一口径：**本机时区**，不是 UTC）。 */
function hhmm(ms: number): string {
  const at = new Date(ms)
  return `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`
}

describe('#180 ① loomy 的 -1017 与无后缀算出同一个规范键', () => {
  it('canonicalKeyFor：两者键相同，且 loomy 的来源是 patch', () => {
    const loomy = canonicalKeyFor('loomy', LOOMY_DS.id, LOOMY_DS.name)
    const buddy = canonicalKeyFor('buddy', BUDDY_DS.id, BUDDY_DS.name)
    expect(buddy, 'buddy 的无后缀条目必须能被归一').toBeDefined()
    expect(loomy, 'loomy 的 -1017 必须能被归一').toBeDefined()
    // ★ 核心断言：**同一个规范键**（M1 删掉 loomy 那条登记后这里变红）
    expect(loomy!.key).toBe(buddy!.key)
    expect(loomy!.via, 'loomy 必须走人工登记的补丁（面板据此标 ⚠️补丁）').toBe('patch')
    // ⚠️ 反向对照：没有补丁时 `-1017` 会得到**另一个**键（这就是缺陷的成因）
    expect(normalizeModelKey(LOOMY_DS.id)).not.toBe(DS_KEY)
  })

  it('codearts 的既有补丁不受影响（同一个键、仍是 patch）', () => {
    const codearts = canonicalKeyFor('codearts', 'deepseek-v4.1-flash-1017', 'Deepseek-V4.1-Flash')
    expect(codearts).toEqual({ key: DS_KEY, via: 'patch' })
  })
})

describe('#180 ② loomy 出现在 DeepSeek V4.1 Flash 的候选里', () => {
  it('buildVirtualModels：三家合成**一个**虚拟模型，候选 provider 含 loomy', () => {
    const models = buildVirtualModels({
      loomy: [LOOMY_DS],
      buddy: [BUDDY_DS],
      workbuddy: [BUDDY_DS],
    })
    // 修前：这里会是**两个**模型（loomy 自成孤例键、候选只有它自己）
    expect(models).toHaveLength(1)
    const model = models[0]!
    expect(model.key).toBe(DS_KEY)
    expect(model.name, '展示名必须是人类可读的官方名').toBe('DeepSeek V4.1 Flash')
    const providers = model.candidates.map((candidate) => candidate.provider).sort()
    expect(providers).toEqual(['buddy', 'loomy', 'workbuddy'])
    const loomy = model.candidates.find((candidate) => candidate.provider === 'loomy')!
    expect(loomy.realId, '候选必须保留**真实** id（转发时用它，不是规范键）').toBe(LOOMY_DS.id)
    expect(loomy.via).toBe('patch')
  })
})

describe('#180 ③ 跨渠道回落成立，且**必须还是同一个模型**', () => {
  it('loomy 限流 ⇒ 回落到 buddy，规范键不变；绝不换到 glm-5.3', async () => {
    const sent: string[] = []
    const catalogs = { loomy: [LOOMY_DS], buddy: [BUDDY_DS], codearts: [CODEARTS_GLM] }
    const adapter = new AggregateAdapter(makeCtx(catalogs, sent), {
      accountPool: makePool({ unavailable: ['loomy'] }),
      now: () => FIXED_NOW,
      // 临期折算：两家都给同一个值（排序只由「谁可用」决定，不让临期干扰判据）
      expiryProbe: async () => 500,
    })
    const call = await adapter.prepareCall(AGGREGATE_PROVIDER, DS_KEY)
    for await (const _chunk of call.stream({ messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] } as never)) {
      // 必须 drain，否则 stream 从未被调用、sent 会是空的
    }
    // ★ 回落发生了（loomy 被限流剔除 ⇒ 第一次尝试就是 buddy）
    expect(sent).toEqual(['buddy/deepseek-v4.1-flash'])
    // ★★ 「必须同模型」：实际派发的那条与 loomy 那条**算成同一个规范键**
    const [provider, realId] = sent[0]!.split('/') as [string, string]
    expect(canonicalKeyFor(provider, realId, BUDDY_DS.name)!.key).toBe(DS_KEY)
    // ★★ 反向锁定：绝不能顺手换到同目录里的另一个模型
    expect(sent.some((entry) => entry.startsWith('codearts/'))).toBe(false)
  })

  it('loomy + buddy 都不可用 ⇒ 如实报错，**不得**静默换模型（M2 变异点）', async () => {
    const sent: string[] = []
    const catalogs = { loomy: [LOOMY_DS], buddy: [BUDDY_DS], codearts: [CODEARTS_GLM] }
    const adapter = new AggregateAdapter(makeCtx(catalogs, sent), {
      accountPool: makePool({ unavailable: ['loomy', 'buddy'] }),
      now: () => FIXED_NOW,
      expiryProbe: async () => 500,
    })
    const error = await captureError(adapter.prepareCall(AGGREGATE_PROVIDER, DS_KEY))
    expect(error.message).toMatch(/没有任何可用候选/)
    // ★ 一个请求都没发出去：codearts/glm-5.3 明明可用，「换到任意可用模型」就会在这里露馅
    expect(sent).toEqual([])
  })
})

describe('#180 ④ 不误伤：其它渠道的带后缀模型行为不变', () => {
  it('modelscope 的两条补丁仍在（同一键 / 同一条 Pro 键）', () => {
    expect(canonicalKeyFor('modelscope', 'deepseek-ai/DeepSeek-V4.1-Flash-1017', 'DeepSeek-V4.1-Flash'))
      .toEqual({ key: DS_KEY, via: 'patch' })
    expect(canonicalKeyFor('modelscope', 'deepseek-ai/DeepSeek-V4-Pro-0813', 'DeepSeek-V4-Pro'))
      .toEqual({ key: 'deepseek-v4-pro', via: 'patch' })
  })

  it('**没有**推广成「剥 -NNNN」：别的日期后缀仍是独立键', () => {
    // `-0731` 在 buddy 上不存在补丁 ⇒ 必须留着后缀（否则就是把不同 build 并了）
    const dash = canonicalKeyFor('buddy', 'deepseek-v4.1-flash-0731', 'Deepseek-V4.1-Flash')
    expect(dash!.key).toBe(normalizeModelKey('deepseek-v4.1-flash-0731'))
    expect(dash!.key).not.toBe(DS_KEY)
    // 展示名里的日期数字是**型号本体**（`Seed-2.1-Pro-0915`），更不该剥
    const trae = canonicalKeyFor('trae', 'Doubao-Seed-2.1-Pro', 'Seed-2.1-Pro-0915')
    expect(trae!.key).toBe(normalizeModelKey('Doubao-Seed-2.1-Pro'))
  })

  it('loomy 的其它模型本来就能对上（加补丁前后都一致）', () => {
    const loomyGlm = canonicalKeyFor('loomy', 'GLM-5.3-Flash', 'GLM 5.3 Flash')
    const buddyGlm = canonicalKeyFor('buddy', 'glm-5.3-flash', 'GLM-5.3-Flash')
    expect(loomyGlm!.key).toBe(buddyGlm!.key)
    const loomyQwen = canonicalKeyFor('loomy', 'qwen3.8-flash', 'Qwen 3.8 Flash')
    expect(loomyQwen!.key).toBe(canonicalKeyFor('buddy', 'qwen3.8-flash', 'Qwen 3.8 Flash')!.key)
    // `Hy4-Flash` 与 buddy 的 `hy4flash-free` / `hy4-preview` **未实测同源** ⇒ 不并
    expect(canonicalKeyFor('loomy', 'Hy4-Flash', 'Hy4 Flash')!.key).toBe('hy4-flash')
  })
})

describe('#180 ⑤ 文案区分：候选都在限流中 vs 本来就没有候选', () => {
  it('候选都在限流中 ⇒ 报「最近解禁 HH:MM（约 N 分钟后）」，错误码不变', async () => {
    const sent: string[] = []
    const adapter = new AggregateAdapter(makeCtx({ loomy: [LOOMY_DS], buddy: [BUDDY_DS] }, sent), {
      accountPool: makePool({
        unavailable: ['loomy', 'buddy'],
        // 只有 loomy 那条带着未来解禁时刻 ⇒ 文案里的渠道名也只能是 loomy
        rateLimits: [{ provider: 'loomy', realId: LOOMY_DS.id, until: RESET_AT }],
      }),
      now: () => FIXED_NOW,
      expiryProbe: async () => 500,
    })
    const error = await captureError(adapter.prepareCall(AGGREGATE_PROVIDER, DS_KEY))
    expect(error.message).toContain('都在限流中')
    expect(error.message).toContain(`（loomy）`)
    // ⚠️ 时刻必须是**本机时区**的墙上钟（不是 UTC），分钟数必须算对
    expect(error.message).toContain(`最近解禁 ${hhmm(RESET_AT)}（约 12 分钟后）`)
    // 两种成因**必须互斥**：限流中不该再叫用户去面板/重登录
    expect(error.message).not.toContain('没有任何可用候选')
    // ⚠️ 错误码逐字不变（改码会翻转宿主的重试分类，属于路由改动，不在本 issue 范围）
    expect(error.code).toBe('MISSING_CREDENTIAL')
  })

  it('候选本来就没有（被用户拒绝）⇒ 保持原文案，不提「限流」', async () => {
    const sent: string[] = []
    const adapter = new AggregateAdapter(makeCtx({ loomy: [LOOMY_DS] }, sent), {
      accountPool: makePool({}),
      now: () => FIXED_NOW,
      // 用户把这条候选关掉 ⇒ 建池阶段就被剔除 ⇒ 成因是「本来就没有候选」
      rejections: () => ({ [DS_KEY]: { loomy: { [LOOMY_DS.id]: true } } }),
    })
    const error = await captureError(adapter.prepareCall(AGGREGATE_PROVIDER, DS_KEY))
    expect(error.message).toContain('没有任何可用候选')
    expect(error.message).toContain('未参与轮换')
    expect(error.message).not.toContain('限流中')
    expect(error.message).not.toContain('最近解禁')
    expect(error.code).toBe('MISSING_CREDENTIAL')
  })

  it('池里有账号且**没有**限流标记 ⇒ 不得编造「最近解禁」（宁可少区分）', async () => {
    const sent: string[] = []
    const adapter = new AggregateAdapter(makeCtx({ loomy: [LOOMY_DS], buddy: [BUDDY_DS] }, sent), {
      // 两家都「没有可用账号」，但账号池里没有任何未来解禁时刻
      accountPool: makePool({ unavailable: ['loomy', 'buddy'] }),
      now: () => FIXED_NOW,
      expiryProbe: async () => 500,
    })
    const error = await captureError(adapter.prepareCall(AGGREGATE_PROVIDER, DS_KEY))
    expect(error.message).toContain('没有任何可用候选')
    expect(error.message).not.toContain('最近解禁')
  })
})