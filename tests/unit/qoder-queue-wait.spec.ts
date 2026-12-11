/**
 * **排队要真的等**（用户 2026-12-11 的原话：「排队不能马上失败，要等」）。
 *
 * ## 本文件锁住什么
 *
 * 上一轮（`612fd299`）的策略是「短等一轮 → 换号一次 → **立即失败** + 指引去
 * qodercn」。用户否掉了它，并给出真机截图：`qodercn`（CN 版 `queueType=p3`）
 * **同样会排队** ⇒ 「换渠道」不是出路，唯一出路是**等**。
 *
 * 同时修掉一个核心 bug：`QUEUE_MAX_DELAY_MS = 10_000` 把单次等待封顶 10 秒，
 * 于是上游说「等 60s」时被切成 **6 轮重发**，而每次重发都可能重新排到队尾。
 *
 * 8 条行为级用例（全部走真实 `QoderAdapter.stream()`；只 mock 网络与 `sleep`）：
 *
 * | # | 用例 | 变异能否让它红 |
 * |---|---|---|
 * | 1 | 按上游 `retryAfterSeconds` 等满（60s → 1 次 60s，不是 6 次 10s） | M1 |
 * | 2 | 等到了就成功（第 2 次 200 ⇒ 只等一个周期） | M1 |
 * | 3 | 换号后 B 也排队 ⇒ **继续等**，不是立即抛错 | M2 |
 * | 4 | 预算耗尽才失败（文案含已等时长与账号链） | M2 |
 * | 5 | `canRotate=false` ⇒ 只等不换号（`getAvailableAccount` 零调用） | M4 |
 * | 6 | 本地账号并发已满 ⇒ 立即拒绝、`sleep` 0 次 | — |
 * | 7 | 换号重试**不换模型**（`modelKey` 逐字相同） | — |
 * | 8 | 总预算默认 300 秒 | M3 |
 *
 * ⚠️ 所有等待都通过**注入的 `sleep`** 完成（假实现，不真等）⇒ 60 秒的用例
 * 毫秒级跑完，不依赖假计时器（`vi.useFakeTimers()` 与真实 WASM 签名同时使用会
 * 引入额外不确定因素）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  QoderAdapter,
  QODER_QUEUE_FALLBACK_DELAY_MS,
  resolveQueueTimeoutMs,
} from '../../src/qoder-adapter.js'
import { QODER } from '../../src/qoder-product.js'
import { QoderEncryptedInfer } from '../../src/qoder-wasm.js'
import { buildQoderCredential, parseQoderTokenPayload, type QoderCredential } from '../../src/qoder.js'

const credA: QoderCredential = buildQoderCredential(
  parseQoderTokenPayload({ token: 'tok-a', refresh_token: 'ref-a', user_id: 'uid-A' }),
  { machineId: 'm-A' })
const credB: QoderCredential = buildQoderCredential(
  parseQoderTokenPayload({ token: 'tok-b', refresh_token: 'ref-b', user_id: 'uid-B' }),
  { machineId: 'm-B' })

/** 上游真排队报文（国际版实测：`retryAfterSeconds` 恒为 30 / 60，不递减）。 */
function queuedBody(retryAfterSeconds: number) {
  return JSON.stringify({
    code: '10605',
    message: JSON.stringify({
      isQueued: true, modelKey: 'dfmodel', queueCount: 1,
      queueType: 'p4', retryAfterSeconds, serviceAvailable: false, waitTime: retryAfterSeconds,
    }),
  })
}

function queueResponse(retryAfterSeconds = 60): Response {
  return new Response(queuedBody(retryAfterSeconds), {
    status: 403,
    headers: { 'Content-Type': 'application/json' },
  })
}

function textFrame(text: string): string {
  return JSON.stringify({ choices: [{ delta: { content: text }, index: 0 }] })
}

const finishFrame = JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })

/** 加密端点风格信封 SSE（与真实线上形态一致）。 */
function envelopeResponse(frames: string[]): Response {
  const body = frames.map((inner) => `data:${JSON.stringify({
    headers: { 'Content-Type': ['application/json'] },
    body: inner,
    statusCodeValue: 200,
    statusCode: 'OK',
  })}\n\n`).join('')
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}

const MESSAGES = [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]

const ENV_KEYS = [
  'DSH_QODER_QUEUE_TIMEOUT_MS',
  'DSH_QODER_QUEUE_MAX_ATTEMPTS',
  'DSH_QODER_QUEUE_WAIT_MODE',
  'DSH_QODER_QUEUE_HEARTBEAT_MS',
  'DSH_QODER_TRAFFIC_GUARD',
] as const
const previousEnv = new Map<string, string | undefined>()
for (const key of ENV_KEYS) previousEnv.set(key, process.env[key])
afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = previousEnv.get(key)
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  vi.unstubAllEnvs()
})

function makeAdapter(overrides: Record<string, unknown> = {}): QoderAdapter {
  return new QoderAdapter({
    credentialRef: { name: 'QODER_ACCESS_TOKEN' } as never,
    resolveCredential: async () => credA,
    refresh: async () => {},
    product: QODER,
    trafficGuardEnabled: () => false,
    ...overrides,
  } as never)
}

async function collect(
  adapter: QoderAdapter,
  options: Record<string, unknown> = { model: 'dfmodel', messages: MESSAGES },
): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = []
  for await (const chunk of adapter.stream(options as never)) {
    out.push(chunk as unknown as Record<string, unknown>)
  }
  return out
}

/** 冻结墙上时间：让「预算 = 剩余余额」的算式不受真实耗时抖动影响。 */
function freezeClock(): () => void {
  const spy = vi.spyOn(Date, 'now').mockImplementation(() => 1_700_000_000_000)
  return () => spy.mockRestore()
}

async function failure(
  adapter: QoderAdapter,
): Promise<{ message: string; code?: string }> {
  try {
    await collect(adapter)
  } catch (error) {
    const e = error as { message?: string; code?: string }
    return { message: e.message ?? '', ...(e.code === undefined ? {} : { code: e.code }) }
  }
  throw new Error('本用例期望抛错，但请求成功了')
}

describe('qoder 排队：真的等（用户 2026-12-11 指示）', () => {
  it('① 按上游 retryAfterSeconds 等满：60s ⇒ 单次 60000ms，只重发 1 次', async () => {
    let call = 0
    const fetchImpl = vi.fn(async () => {
      call += 1
      return call === 1 ? queueResponse(60) : envelopeResponse([textFrame('排到了'), finishFrame])
    }) as unknown as typeof fetch
    const sleeps: number[] = []

    const chunks = await collect(makeAdapter({
      fetchImpl, sleep: async (ms: number) => { sleeps.push(ms) },
    }))

    // 旧实现（`QUEUE_MAX_DELAY_MS`）会得到 6 × 10000ms / 7 次请求。
    expect(sleeps, '单次等待必须 ≥ 上游要求的 60 秒').toEqual([60_000])
    expect(fetchImpl, '一个 60s 周期只允许重发 1 次').toHaveBeenCalledTimes(2)
    expect(chunks).toContainEqual(expect.objectContaining({ type: 'text-delta', text: '排到了' }))
  })

  it('② 等到了就成功：第 2 次上游 200 ⇒ 整轮成功，只等一个周期', async () => {
    let call = 0
    const fetchImpl = vi.fn(async () => {
      call += 1
      return call === 1 ? queueResponse(30) : envelopeResponse([textFrame('成功'), finishFrame])
    }) as unknown as typeof fetch
    const sleeps: number[] = []

    await collect(makeAdapter({ fetchImpl, sleep: async (ms: number) => { sleeps.push(ms) } }))

    expect(sleeps).toEqual([30_000])
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('★★★ 换号后 B 也排队 ⇒ **继续等**（不是立即抛错）', async () => {
    // A 排 2 次（第 2 次触发换号）→ B 排 2 次 → B 第 3 次 200。
    let call = 0
    const fetchImpl = vi.fn(async () => {
      call += 1
      return call <= 4 ? queueResponse(30) : envelopeResponse([textFrame('B 终于放行'), finishFrame])
    }) as unknown as typeof fetch
    const sleeps: number[] = []
    const warns: string[] = []
    const getAvailableAccount = vi.fn(async () => ({ entry: { id: 'acct-B' }, credential: credB }))

    const chunks = await collect(makeAdapter({
      fetchImpl,
      warn: (message: string) => { warns.push(message) },
      sleep: async (ms: number) => { sleeps.push(ms) },
      currentAccountId: () => 'acct-A',
      accountPool: { getAvailableAccount, updateModelRateLimit: vi.fn(async () => {}) },
    }))

    /**
     * 轨迹：A#1 排队（等 30s）→ A#2 排队（换号 B）→ B#1 排队（等 30s）→
     * B#2 排队（等 30s）→ B#3 成功。
     *
     * ⚠️⚠️ 旧策略在 B#1 处就 `throw`（sleeps 只有 1 条、fetch 只有 3 次）——
     * 这条断言就是用户要求的直接判据。
     */
    expect(sleeps, '换号后必须继续等（B 上又等了 2 轮）').toEqual([30_000, 30_000, 30_000])
    expect(fetchImpl).toHaveBeenCalledTimes(5)
    expect(chunks).toContainEqual(expect.objectContaining({ type: 'text-delta', text: 'B 终于放行' }))
    expect(getAvailableAccount, '只换一次号').toHaveBeenCalledTimes(1)
    const rotationWait = warns.find((text) => text.includes('继续等'))
    expect(rotationWait, '换号后仍排队必须有「已换号 A→B，继续等」的 warn').toContain('acct-A → acct-B')
  })

  it('③ 预算耗尽才失败：200ms ⇒ 等满预算再抛错，文案含已等时长与账号链', async () => {
    vi.stubEnv('DSH_QODER_QUEUE_TIMEOUT_MS', '200')
    const restoreClock = freezeClock()
    const fetchImpl = vi.fn(async () => queueResponse(60)) as unknown as typeof fetch
    const sleeps: number[] = []
    const getAvailableAccount = vi.fn(async () => ({ entry: { id: 'acct-B' }, credential: credB }))

    let message = ''
    let code: string | undefined
    try {
      const result = await failure(makeAdapter({
        fetchImpl,
        sleep: async (ms: number) => { sleeps.push(ms) },
        currentAccountId: () => 'acct-A',
        accountPool: { getAvailableAccount, updateModelRateLimit: vi.fn(async () => {}) },
      }))
      message = result.message
      code = result.code
    } finally {
      restoreClock()
    }

    expect(code, '排队终态必须是 QUEUE（宿主不白重试）').toBe('QUEUE')
    // 每个账号把 200ms 预算等完（不是 0 次、也不是只等一轮）。
    expect(sleeps).toEqual([200, 200])
    expect(message, '文案必须写明已等多久').toContain('已等 400 毫秒')
    expect(message, '文案必须写明预算').toContain('排队超过 200 毫秒')
    expect(message, '文案必须写明试过哪些账号').toContain('acct-A → acct-B')
    expect(message, '文案必须带上游周期').toContain('上游每次建议等 60s')
    expect(message, '文案必须带 queueType').toContain('queueType=p4')
    expect(message, '文案必须带 queueCount').toContain('queueCount=1')
  })

  it('④ canRotate=false（探测适配器：无 currentAccountId）⇒ 只等不换号', async () => {
    vi.stubEnv('DSH_QODER_QUEUE_TIMEOUT_MS', '100')
    const restoreClock = freezeClock()
    const fetchImpl = vi.fn(async () => queueResponse(60)) as unknown as typeof fetch
    const sleeps: number[] = []
    const getAvailableAccount = vi.fn(async () => ({ entry: { id: 'acct-B' }, credential: credB }))

    // ⚠️ 有池、但**没有** `currentAccountId`：拿不到身份就无法把当前账号记进
    // `tried`，池可能把同一个号再给回来 ⇒ 判据必须落到「没有退路」。
    let message = ''
    try {
      message = (await failure(makeAdapter({
        fetchImpl,
        sleep: async (ms: number) => { sleeps.push(ms) },
        accountPool: { getAvailableAccount, updateModelRateLimit: vi.fn(async () => {}) },
      }))).message
    } finally {
      restoreClock()
    }

    expect(getAvailableAccount, 'canRotate=false ⇒ 一次都不许向池要号').not.toHaveBeenCalled()
    expect(sleeps, '仍然必须等到预算耗尽').toEqual([100])
    expect(message).toContain('排队超过 100 毫秒')
    expect(message, '没换过号就不该写账号链').not.toContain('已换号')
  })

  it('⑤ 本地账号并发已满 ⇒ 立即拒绝，不进入排队（sleep 0 次）', async () => {
    // 第一条请求占着本地名额（上游流一直不结束）。
    const first = envelopeResponse([textFrame('开始')])
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(new Uint8Array(await first.arrayBuffer()))
      },
    })
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => new Response(body))
    const sleeps: number[] = []
    const adapter = makeAdapter({
      fetchImpl,
      sleep: async (ms: number) => { sleeps.push(ms) },
      trafficGuardEnabled: undefined, // 用真实的本地并发闸门
    })

    const iterator = adapter.stream({ model: 'dfmodel', messages: MESSAGES } as never)[Symbol.asyncIterator]()
    try {
      expect((await iterator.next()).done).toBe(false)
      await expect(collect(adapter)).rejects.toMatchObject({
        code: 'QUEUE',
        message: expect.stringContaining('本地账号并发已满'),
      })
      expect(fetchImpl, '被本地闸门拒绝 ⇒ 不发上游请求').toHaveBeenCalledTimes(1)
      expect(sleeps, '本地并发已满 ⇒ 不排队等待').toEqual([])
    } finally {
      await iterator.return?.()
    }
  })

  it('⑥ 换号重试**不换模型**：两次请求的 modelKey 逐字相同', async () => {
    const spy = vi.spyOn(QoderEncryptedInfer.prototype, 'prepareInfer')
    try {
      let call = 0
      const fetchImpl = vi.fn(async () => {
        call += 1
        return call <= 2 ? queueResponse(30) : envelopeResponse([textFrame('B 成功'), finishFrame])
      }) as unknown as typeof fetch

      await collect(makeAdapter({
        fetchImpl,
        sleep: async () => {},
        currentAccountId: () => 'acct-A',
        accountPool: {
          getAvailableAccount: vi.fn(async () => ({ entry: { id: 'acct-B' }, credential: credB })),
          updateModelRateLimit: vi.fn(async () => {}),
        },
      }))

      const requestedModels = spy.mock.calls.map(
        ([request]) => (request as { modelKey?: string }).modelKey,
      )
      expect(requestedModels, '必须真的发过换号后的请求（否则无判别力）').toHaveLength(3)
      expect(new Set(requestedModels), '用户硬约束：换号可以，换模型不行').toEqual(new Set(['dfmodel']))
    } finally {
      spy.mockRestore()
    }
  })

  it('⑦ 总预算默认 300 秒（能容纳 5 个 60s 上游周期）', () => {
    delete process.env.DSH_QODER_QUEUE_TIMEOUT_MS
    expect(resolveQueueTimeoutMs(), '默认预算必须是 300 秒').toBe(300_000)
    expect(300_000 / 60_000, '至少容纳 5 个 60s 周期').toBeGreaterThanOrEqual(5)
    // 上游什么都没给时的兜底：10 秒（不是 1 秒，也不是 0——后者是忙重试风暴）。
    expect(QODER_QUEUE_FALLBACK_DELAY_MS).toBe(10_000)
  })
})