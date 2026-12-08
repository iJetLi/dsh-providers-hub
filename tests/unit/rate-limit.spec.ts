import { afterEach, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import {
  computeWaitMs,
  effectiveRequestIntervalMs,
  rateLimitKeyOf,
  RequestRateLimiter,
  resetRequestIntervalRuntime,
  sanitizeRequestIntervals,
  setRequestIntervalConfigSource,
  setRequestRateLimiterForTest,
  withProviderRequestRateLimit,
  type RequestIntervalConfigMap,
} from '../../src/rate-limit.js'

/**
 * `src/rate-limit.ts` 的行为单测（GitHub issue #230）。
 *
 * ## 为什么用假时钟
 *
 * 这些用例要断言的是**等待毫秒数**，不是「真的等了一秒」。真等会让整套单测
 * 慢十几秒，还会在 CI 负载下抖动。`RequestRateLimiter` 的 `now` / `sleep`
 * 是显式依赖（见其 `RequestRateLimiterDeps`），假时钟把「算出来要等多久」
 * 变成可直接断言的数字。
 *
 * ⚠️ 用例之间必须 `resetRequestIntervalRuntime()`：配置来源与限速器都是
 * **模块级**的（生产上整个进程一份），不重置会让上一条的 lastSentAt 串台。
 */

interface Harness {
  readonly sleeps: number[]
  setConfig(config: RequestIntervalConfigMap): void
  advance(ms: number): void
}

/** 安装假时钟 + 把模块级配置来源指向同一条配置。 */
function install(initial: RequestIntervalConfigMap = {}): Harness {
  let config = initial
  let now = 1_000_000
  const sleeps: number[] = []
  setRequestIntervalConfigSource(() => config)
  const limiter = new RequestRateLimiter({
    config: () => config,
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms)
      now += ms
    },
  })
  setRequestRateLimiterForTest(limiter)
  return {
    sleeps,
    setConfig: (next) => { config = next },
    advance: (ms) => { now += ms },
  }
}

/** 最小假适配器：同时提供 `stream` 与 `prepareCall().stream` 两条路径。 */
function fakeAdapter(behaviour: 'ok' | 'fail' = 'ok') {
  const starts: unknown[] = []
  const open = (options: unknown): AsyncIterable<unknown> => (async function* () {
    starts.push(options)
    if (behaviour === 'fail') {
      // 模拟上游 429 / 4xx：请求已经发出，但开始时立刻失败。
      throw Object.assign(new Error('HTTP 429 Too Many Requests'), { status: 429 })
    }
    yield { type: 'text', text: 'ok' }
  })()
  const adapter = {
    marker: 'unchanged',
    stream(options: unknown): AsyncIterable<unknown> {
      return open(options)
    },
    async prepareCall(): Promise<{ modelInfo: object; stream: (options: unknown) => AsyncIterable<unknown> }> {
      return {
        modelInfo: { provider: 'raccoon', id: 'test-model' },
        stream: (options: unknown) => open(options),
      }
    },
  }
  return { adapter, starts }
}

async function collect(iterable: AsyncIterable<unknown>): Promise<unknown[]> {
  const chunks: unknown[] = []
  for await (const chunk of iterable) chunks.push(chunk)
  return chunks
}

afterEach(() => {
  resetRequestIntervalRuntime()
})

describe('纯函数：键 / 等待 / 配置归一', () => {
  it('rateLimitKeyOf：渠道级只按 provider，模型级追加模型', () => {
    expect(rateLimitKeyOf('raccoon')).toBe('raccoon')
    expect(rateLimitKeyOf('raccoon', '')).toBe('raccoon')
    expect(rateLimitKeyOf('raccoon', 'sn-deepseek-v4')).toBe('raccoon\u0000sn-deepseek-v4')
    // 换账号不可能改变键 —— 这就是「换号绕不过」的结构性原因。
    expect(rateLimitKeyOf('raccoon')).toBe(rateLimitKeyOf('raccoon'))
  })

  it('computeWaitMs：0 / 非法配置不等待，未到间隔按差值向上取整', () => {
    expect(computeWaitMs(undefined, 100, 1_000)).toBe(0)
    expect(computeWaitMs(0, 100, 0)).toBe(0)
    expect(computeWaitMs(0, 100, Number.NaN)).toBe(0)
    expect(computeWaitMs(1_000, 2_000, 1_000)).toBe(0)
    expect(computeWaitMs(1_000, 1_001, 1_000)).toBe(999)
    expect(computeWaitMs(1_000, 1_000.2, 1_000)).toBe(1_000)
  })

  it('sanitizeRequestIntervals：默认全关、0 删键、超界钳到上限', () => {
    expect(sanitizeRequestIntervals(undefined)).toEqual({})
    expect(sanitizeRequestIntervals({ raccoon: {} })).toEqual({})
    expect(sanitizeRequestIntervals({ raccoon: { channelMs: 0 } })).toEqual({})
    expect(sanitizeRequestIntervals({
      raccoon: { channelMs: 2_000, models: { m: 3_000, off: 0 } },
    })).toEqual({ raccoon: { channelMs: 2_000, models: { m: 3_000 } } })
    expect(sanitizeRequestIntervals({ raccoon: { channelMs: 1e308 } }))
      .toEqual({ raccoon: { channelMs: 600_000 } })
    // 原型污染键必须被拒绝。
    expect(sanitizeRequestIntervals({ __proto__: { channelMs: 1_000 } })).toEqual({})
  })

  it('effectiveRequestIntervalMs：渠道级与模型级同时配置取较大者', () => {
    const config: RequestIntervalConfigMap = {
      raccoon: { channelMs: 1_000, models: { fast: 500, slow: 3_000 } },
    }
    expect(effectiveRequestIntervalMs(config, 'raccoon')).toBe(1_000)
    expect(effectiveRequestIntervalMs(config, 'raccoon', 'fast')).toBe(1_000)
    expect(effectiveRequestIntervalMs(config, 'raccoon', 'slow')).toBe(3_000)
    expect(effectiveRequestIntervalMs(config, 'buddy')).toBe(0)
  })
})

describe('请求包装：默认关闭 / 渠道级 / 模型级 / 两者并存', () => {
  it('★ 默认关闭：未配置任何间隔时零等待（且不改变原有迭代器语义）', async () => {
    const harness = install()
    const { adapter, starts } = fakeAdapter()
    const wrapped = withProviderRequestRateLimit(['raccoon'], adapter)

    // 连发三次：没有配置 ⇒ 一次 sleep 都不该出现。
    await collect(wrapped.stream({ model: 'm', accountId: 'a' }))
    await collect(wrapped.stream({ model: 'm', accountId: 'b' }))
    await collect(wrapped.stream({ model: 'm', accountId: 'c' }))

    expect(harness.sleeps).toEqual([])
    expect(starts).toHaveLength(3)
    expect(wrapped.marker).toBe('unchanged')
  })

  it('★ 渠道级生效：同一 provider 的第二次请求必须等满间隔', async () => {
    const harness = install({ raccoon: { channelMs: 1_000 } })
    const { adapter } = fakeAdapter()
    const wrapped = withProviderRequestRateLimit(['raccoon'], adapter)

    await collect(wrapped.stream({ model: 'm' }))
    expect(harness.sleeps).toEqual([])
    await collect(wrapped.stream({ model: 'm' }))
    expect(harness.sleeps).toEqual([1_000])
  })

  it('★ 模型级生效：只对同一模型计时，其它模型不连坐', async () => {
    const harness = install({ raccoon: { models: { 'model-a': 800 } } })
    const { adapter } = fakeAdapter()
    const wrapped = withProviderRequestRateLimit(['raccoon'], adapter)

    await collect(wrapped.stream({ model: 'model-a' }))
    await collect(wrapped.stream({ model: 'model-b' }))
    expect(harness.sleeps).toEqual([])
    await collect(wrapped.stream({ model: 'model-a' }))
    expect(harness.sleeps).toEqual([800])
  })

  it('★ 两者并存取较大：渠道级 1s + 模型级 2s ⇒ 等 2s；换模型只受渠道级 1s', async () => {
    const harness = install({ raccoon: { channelMs: 1_000, models: { 'model-a': 2_000 } } })
    const { adapter } = fakeAdapter()
    const wrapped = withProviderRequestRateLimit(['raccoon'], adapter)

    await collect(wrapped.stream({ model: 'model-a' }))
    await collect(wrapped.stream({ model: 'model-a' }))
    expect(harness.sleeps).toEqual([2_000])

    await collect(wrapped.stream({ model: 'model-b' }))
    // 渠道级键在上一次已记到 t=2000，此刻仍在 1000ms 窗口内。
    expect(harness.sleeps).toEqual([2_000, 1_000])
  })

  it('★ 生产路径 prepareCall().stream 同样限速（不是只包顶层 stream）', async () => {
    const harness = install({ raccoon: { channelMs: 500 } })
    const { adapter } = fakeAdapter()
    const wrapped = withProviderRequestRateLimit(['raccoon'], adapter)

    const call = await wrapped.prepareCall('raccoon', 'm')
    await collect(call.stream({ model: 'm' }))
    await collect(call.stream({ model: 'm' }))
    expect(harness.sleeps).toEqual([500])
  })
})

describe('铁律：失败也计时 / 换号绕不过', () => {
  it('★ 失败请求也计入间隔：4xx 之后下一次请求仍要等待', async () => {
    const harness = install({ raccoon: { channelMs: 1_000 } })
    const { adapter } = fakeAdapter('fail')
    const wrapped = withProviderRequestRateLimit(['raccoon'], adapter)

    await expect(collect(wrapped.stream({ model: 'm' }))).rejects.toThrow('HTTP 429')
    // 若实现只在「流成功结束」时记账，这里会是 []（这正是要锁死的变异）。
    expect(harness.sleeps).toEqual([])
    await expect(collect(wrapped.stream({ model: 'm' }))).rejects.toThrow('HTTP 429')
    expect(harness.sleeps).toEqual([1_000])
  })

  it('★★ 换号不能绕过：同 providerId 不同账号共享同一个渠道级计时器', async () => {
    const harness = install({ raccoon: { channelMs: 1_000 } })
    const { adapter } = fakeAdapter()
    const wrapped = withProviderRequestRateLimit(['raccoon'], adapter)

    // `accountId` 是生产路径里适配器内部解析的账号；本层拿不到它，
    // 这里显式传两个不同值，模拟「换号重试」。
    await collect(wrapped.stream({ model: 'm', accountId: 'account-1' }))
    await collect(wrapped.stream({ model: 'm', accountId: 'account-2' }))
    expect(harness.sleeps).toEqual([1_000])

    // 两个独立包装实例（模拟聚合路由派发到同渠道的两个候选）也共享计时。
    const second = fakeAdapter()
    const wrappedSecond = withProviderRequestRateLimit(['raccoon'], second.adapter)
    await collect(wrappedSecond.stream({ model: 'm', accountId: 'account-3' }))
    expect(harness.sleeps).toEqual([1_000, 1_000])
  })

  it('★ 聚合路由派发到候选渠道：子渠道包装层按自己的 provider 计时', async () => {
    const harness = install({ raccoon: { channelMs: 300 } })
    const { adapter } = fakeAdapter()
    const wrapped = withProviderRequestRateLimit(['raccoon'], adapter)
    // 聚合层用 `ctx.llm.stream({provider:'raccoon', ...})` 派发，最终命中这里。
    await collect(wrapped.stream({ provider: 'raccoon', model: 'm' }))
    await collect(wrapped.stream({ provider: 'raccoon', model: 'm' }))
    // 断言走的是 raccoon 的配置，而不是 aggregate 的（aggregate 没有配置）。
    expect(harness.sleeps).toEqual([300])
    expect(wrapped.marker).toBe('unchanged')
  })
})

describe('铁律：绝不把间隔状态写进 state.json', () => {
  it('★ 核心模块没有任何文件/存储写入依赖，配置对象也不会被塞入运行状态', async () => {
    /**
     * “不写 state.json” 最可靠的断言是：**本模块根本没有写入能力**。
     *
     * 若把 lastSentAt 做成持久化，必然要 import `node:fs` 或某个 store
     *（本仓库的 state 写入路径都走 `jet-hub-store.ts` / `account-pool.ts`）。
     * 这里直接锁死 import 面 —— 比值不值得跑一次写盘探测更稳。
     */
    const source = readFileSync(new URL('../../src/rate-limit.ts', import.meta.url), 'utf8')
    expect(source).not.toMatch(/from ['"]node:fs['"]/)
    expect(source).not.toMatch(/from ['"]\.\/jet-hub-store\.js['"]/)
    expect(source).not.toMatch(/from ['"]\.\/account-pool\.js['"]/)

    // 跑两次限速：配置对象必须逐字节不变（运行时计时只在内部 Map 里）。
    const config: RequestIntervalConfigMap = { raccoon: { channelMs: 100 } }
    const before = JSON.stringify(config)
    install(config)
    const { adapter } = fakeAdapter()
    const wrapped = withProviderRequestRateLimit(['raccoon'], adapter)
    await collect(wrapped.stream({ model: 'm' }))
    await collect(wrapped.stream({ model: 'm' }))
    expect(JSON.stringify(config)).toBe(before)
  })

  it('★ 唯一的持久化形状是用户配置（sanitize 后只有毫秒数），没有 lastSentAt 字段', () => {
    const persisted = sanitizeRequestIntervals({
      raccoon: {
        channelMs: 2_000,
        models: { m: 3_000 },
        // 即使有人把运行状态塞进来，也会被归一化丢弃。
        lastSentAt: 123,
      },
    })
    expect(persisted).toEqual({ raccoon: { channelMs: 2_000, models: { m: 3_000 } } })
    expect(JSON.stringify(persisted)).not.toContain('lastSentAt')
  })
})