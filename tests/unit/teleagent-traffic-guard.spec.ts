import { afterEach, describe, expect, it, vi } from 'vitest'
import { TeleagentAdapter, type TeleagentSlot } from '../../src/teleagent-adapter.js'
import { fetchTeleagentBalanceDetailed } from '../../src/teleagent-credits.js'
import {
  clearTeleagentConcurrencyCache,
  createTeleagentTrafficGuard,
  getTeleagentAccountConcurrency,
  isTeleagentAccountBanned40109,
  isTeleagentRiskControl40105,
  isTeleagentSlotBusy,
  recordTeleagentAccountConcurrency,
  resolveTeleagentMaxConcurrency,
  TELEAGENT_BUSY_WAIT_MS,
  TELEAGENT_DEFAULT_MAX_CONCURRENCY,
  TELEAGENT_MIN_REQUEST_GAP_MS,
  teleagentGuardKeyOf,
} from '../../src/teleagent-traffic-guard.js'
import type { TeleagentCredential } from '../../src/teleagent.js'

function makeToken(accountId = 'acc-1', suffix = 'sigA1234567890', expSeconds = 2_000_000_000): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(JSON.stringify({ exp: expSeconds, accountId })).toString('base64url')
  return `tenant:${header}.${payload}.${suffix}`
}

function makeCred(accountId = 'acc-1', suffix = 'sigA1234567890', expSeconds = 2_000_000_000): TeleagentCredential {
  return {
    access_token: makeToken(accountId, suffix, expSeconds),
    account_id: accountId,
    install_id: 'install-1',
    device_id: 'device-1',
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function sseResponse(texts: readonly string[] = ['hi']): Response {
  const lines: string[] = []
  for (const text of texts) {
    lines.push(
      `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}`,
      '',
    )
  }
  lines.push(
    `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}`,
    '',
    'data: [DONE]',
    '',
  )
  return new Response(lines.join('\n'), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  })
}

function controlledSseResponse(): {
  response: Response
  push: (text: string) => void
  close: () => void
} {
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller
    },
  })
  return {
    response: new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    }),
    push(text: string) {
      const line = `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}\n\n`
      controllerRef?.enqueue(encoder.encode(line))
    },
    close() {
      controllerRef?.enqueue(encoder.encode(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`))
      controllerRef?.close()
    },
  }
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (err: unknown) => void } {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function abortError(): Error {
  const err = new Error('aborted')
  err.name = 'AbortError'
  return err
}

function waitOnSignal(signal?: AbortSignal): Promise<void> {
  if (signal === undefined) return deferred<void>().promise
  if (signal.aborted) return Promise.reject(signal.reason ?? abortError())
  return new Promise<void>((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason ?? abortError()), { once: true })
  })
}

async function drain(iter: AsyncIterable<{ type: string; text?: string }>): Promise<string> {
  let text = ''
  for await (const chunk of iter) {
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
  }
  return text
}

afterEach(() => {
  clearTeleagentConcurrencyCache()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('TeleAgent 官方并发规则解析与风控码边界', () => {
  it('按 max_concurrent_tasks 优先解析十进制正整数并拦截非法格式', () => {
    expect(resolveTeleagentMaxConcurrency({ max_concurrent_tasks: 5 })).toBe(5)
    expect(resolveTeleagentMaxConcurrency({ max_concurrent_tasks: '3' })).toBe(3)
    expect(resolveTeleagentMaxConcurrency({ max_concurrent_tasks: ' 7 ' })).toBe(7)
    expect(resolveTeleagentMaxConcurrency({ maxConcurrentTasks: 10 })).toBe(10)
    expect(resolveTeleagentMaxConcurrency({ max_concurrent_tasks: '0x5' })).toBeUndefined()
    expect(resolveTeleagentMaxConcurrency({ max_concurrent_tasks: '5e0' })).toBeUndefined()
    expect(resolveTeleagentMaxConcurrency({ max_concurrent_tasks: '2.5' })).toBeUndefined()
    expect(resolveTeleagentMaxConcurrency({ max_concurrent_tasks: 2.5 })).toBeUndefined()
    expect(resolveTeleagentMaxConcurrency({ max_concurrent_tasks: 0 })).toBeUndefined()
    expect(resolveTeleagentMaxConcurrency({ max_concurrent_tasks: -3 })).toBeUndefined()
    expect(resolveTeleagentMaxConcurrency({ max_concurrent_tasks: 101 })).toBeUndefined()
    expect(resolveTeleagentMaxConcurrency({ max_concurrent_tasks: 1000 })).toBeUndefined()
  })

  it('缺少有效数值时按套餐名映射官方上限', () => {
    expect(resolveTeleagentMaxConcurrency({ plan_display_name: '个人高级版' })).toBe(10)
    expect(resolveTeleagentMaxConcurrency({ plan_display_name: '个人标准版' })).toBe(7)
    expect(resolveTeleagentMaxConcurrency({ plan_display_name: '个人基础版' })).toBe(5)
    expect(resolveTeleagentMaxConcurrency({ plan_display_name: '个人体验版' })).toBe(3)
    expect(resolveTeleagentMaxConcurrency({ planDisplayName: '免费版' })).toBe(3)
    expect(resolveTeleagentMaxConcurrency({ max_concurrent_tasks: '0x5', plan_display_name: '个人标准版' })).toBe(7)
    expect(resolveTeleagentMaxConcurrency({ plan_display_name: '未知计划' })).toBeUndefined()
    expect(resolveTeleagentMaxConcurrency({})).toBeUndefined()
  })

  it('结构化 JSON 与右边界正则准确区分 40105/40109，不误判 401050/401090 且识别 subCode/errCode', () => {
    expect(isTeleagentRiskControl40105('{"code":40105,"msg":"请求异常"}')).toBe(true)
    expect(isTeleagentRiskControl40105('{"code":"40105"}')).toBe(true)
    expect(isTeleagentRiskControl40105('{"subCode":40105}')).toBe(true)
    expect(isTeleagentRiskControl40105('{"error":{"code":40105}}')).toBe(true)
    expect(isTeleagentRiskControl40105('code=40105')).toBe(true)
    expect(isTeleagentRiskControl40105('系统提示疑似攻击行为')).toBe(true)
    expect(isTeleagentRiskControl40105('{"code":401050}')).toBe(false)
    expect(isTeleagentRiskControl40105('code=401050')).toBe(false)
    expect(isTeleagentRiskControl40105('{"code":40101}')).toBe(false)

    expect(isTeleagentAccountBanned40109('{"code":40109,"msg":"banned"}')).toBe(true)
    expect(isTeleagentAccountBanned40109('{"errCode":"40109"}')).toBe(true)
    expect(isTeleagentAccountBanned40109('{"data":{"sub_code":40109}}')).toBe(true)
    expect(isTeleagentAccountBanned40109('code=40109')).toBe(true)
    expect(isTeleagentAccountBanned40109('Current user is banned')).toBe(true)
    expect(isTeleagentAccountBanned40109('{"code":401090}')).toBe(false)
    expect(isTeleagentAccountBanned40109('code=401090')).toBe(false)
    expect(isTeleagentAccountBanned40109('{"code":40105}')).toBe(false)
  })
})

describe('TeleAgent 余额联动、缓存上限与键空间统一', () => {
  it('fetchTeleagentBalanceDetailed 返回 maxConcurrentTasks 并写入缓存，缺字段不污染缓存', async () => {
    const cred5 = makeCred('acc-balance-5')
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      code: 200,
      data: {
        current_points_balance: '6693',
        plan_display_name: '个人基础版',
        max_concurrent_tasks: 5,
      },
    })))
    const res = await fetchTeleagentBalanceDetailed(cred5)
    expect(res.maxConcurrentTasks).toBe(5)
    expect(getTeleagentAccountConcurrency(cred5)).toBe(5)

    const credEmpty = makeCred('acc-balance-empty')
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      code: 200,
      data: { current_points_balance: '100' },
    })))
    const emptyRes = await fetchTeleagentBalanceDetailed(credEmpty)
    expect(emptyRes.maxConcurrentTasks).toBeUndefined()
    expect(getTeleagentAccountConcurrency(credEmpty)).toBeUndefined()
  })

  it('并发缓存上限 256 条，超出后淘汰最早插入的键', () => {
    for (let i = 0; i < 260; i += 1) {
      recordTeleagentAccountConcurrency(makeCred(`acc-evict-${i}`), 5)
    }
    for (let i = 0; i < 4; i += 1) {
      expect(getTeleagentAccountConcurrency(makeCred(`acc-evict-${i}`))).toBeUndefined()
    }
    expect(getTeleagentAccountConcurrency(makeCred('acc-evict-4'))).toBe(5)
    expect(getTeleagentAccountConcurrency(makeCred('acc-evict-259'))).toBe(5)
  })

  it('键空间统一优先 account_id：同一账号两条池条目共享并发上限', async () => {
    const cred = makeCred('same-account-id')
    expect(teleagentGuardKeyOf('slot-1', cred)).toBe('same-account-id')
    expect(teleagentGuardKeyOf('slot-2', cred)).toBe('same-account-id')
    const guard = createTeleagentTrafficGuard({
      now: () => 1_000,
      sleep: async () => {},
      minRequestGapMs: 0,
      defaultMaxConcurrency: 1,
    })
    const lease1 = await guard.acquire({ accountId: 'slot-1', credential: cred })
    let err: unknown
    try {
      await guard.acquire({ accountId: 'slot-2', credential: cred })
    } catch (e) {
      err = e
    }
    expect(err).toMatchObject({ code: 'QUEUE' })
    expect(isTeleagentSlotBusy(err)).toBe(true)
    lease1.release()
    const lease2 = await guard.acquire({ accountId: 'slot-2', credential: cred })
    lease2.release()
  })
})

describe('TeleAgent 并发互斥、release 幂等(M8)、早停与多号零等切换', () => {
  it('默认 3 并发：第 4 条抛 QUEUE + isTeleagentSlotBusy；maxBusyWaitMs=0 时不发多余 fetch', async () => {
    const guard = createTeleagentTrafficGuard({
      now: () => 10_000,
      sleep: async () => {},
      minRequestGapMs: 0,
      maxBusyWaitMs: 0,
    })
    expect(TELEAGENT_DEFAULT_MAX_CONCURRENCY).toBe(3)
    const gates = [deferred<Response>(), deferred<Response>(), deferred<Response>()]
    let callIdx = 0
    const fetchImpl = vi.fn(async () => {
      const idx = callIdx
      callIdx += 1
      return await gates[idx].promise
    })
    const adapter = new TeleagentAdapter({
      slots: async () => [{ id: 'slot-1', credential: makeCred('acc-limit') }],
      fetchImpl: fetchImpl as unknown as typeof fetch,
      guard,
    })
    const opts = { provider: 'teleagent', model: 'chat-pro', messages: [{ role: 'user', content: 'hi' }] } as never
    const p1 = drain(adapter.stream(opts) as never)
    const p2 = drain(adapter.stream(opts) as never)
    const p3 = drain(adapter.stream(opts) as never)
    await Promise.resolve()
    await Promise.resolve()

    let busyError: unknown
    try {
      await drain(adapter.stream(opts) as never)
    } catch (error) {
      busyError = error
    }
    expect(busyError).toMatchObject({ code: 'QUEUE' })
    expect(isTeleagentSlotBusy(busyError)).toBe(true)
    expect(fetchImpl).toHaveBeenCalledTimes(3)

    for (const g of gates) g.resolve(sseResponse(['ok']))
    await Promise.all([p1, p2, p3])
  })

  it('M8：同一 lease 双次 release 绝不放掉并发中的另一槽', async () => {
    const guard = createTeleagentTrafficGuard({
      now: () => 1_000,
      sleep: async () => {},
      minRequestGapMs: 0,
      defaultMaxConcurrency: 2,
    })
    const cred = makeCred('acc-m8')
    const lease1 = await guard.acquire({ accountId: 'slot-m8', credential: cred })
    const lease2 = await guard.acquire({ accountId: 'slot-m8', credential: cred })
    lease1.release()
    lease1.release()
    const lease3 = await guard.acquire({ accountId: 'slot-m8', credential: cred })
    let busyErr: unknown
    try {
      await guard.acquire({ accountId: 'slot-m8', credential: cred })
    } catch (e) {
      busyErr = e
    }
    expect(busyErr).toMatchObject({ code: 'QUEUE' })
    expect(isTeleagentSlotBusy(busyErr)).toBe(true)
    lease2.release()
    lease3.release()
  })

  it('消费者早停 break 立即释放槽位，后续请求可正常进入', async () => {
    const guard = createTeleagentTrafficGuard({
      now: () => 1_000,
      sleep: async () => {},
      minRequestGapMs: 0,
      defaultMaxConcurrency: 1,
    })
    const s1 = controlledSseResponse()
    let calls = 0
    const fetchImpl = vi.fn(async () => {
      calls += 1
      return calls === 1 ? s1.response : sseResponse(['second'])
    })
    const adapter = new TeleagentAdapter({
      slots: async () => [{ id: 'slot-break', credential: makeCred('acc-break') }],
      fetchImpl: fetchImpl as unknown as typeof fetch,
      guard,
    })
    const iter = adapter.stream({ provider: 'teleagent', model: 'chat-pro', messages: [] } as never)
    s1.push('first')
    let gotFirst = false
    for await (const chunk of iter as AsyncIterable<{ type: string; text?: string }>) {
      if (chunk.type === 'text-delta' && chunk.text === 'first') {
        gotFirst = true
        break
      }
    }
    expect(gotFirst).toBe(true)
    s1.close()

    const out = await drain(adapter.stream({ provider: 'teleagent', model: 'chat-pro', messages: [] } as never) as never)
    expect(out).toBe('second')
  })

  it('多号池账号 A 满时零等待切到账号 B，不调用 waitForAnyRelease', async () => {
    const guard = createTeleagentTrafficGuard({
      now: () => 1_000,
      sleep: async () => {},
      minRequestGapMs: 0,
      defaultMaxConcurrency: 1,
    })
    const waitSpy = vi.spyOn(guard, 'waitForAnyRelease')
    const gateA = deferred<Response>()
    const usedTokens: string[] = []
    const credA = makeCred('acc-a', 'sigA1111111111')
    const credB = makeCred('acc-b', 'sigB2222222222')
    const fetchImpl = vi.fn(async (_input: unknown, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>
      usedTokens.push(headers['X-Token'])
      if (headers['X-Token'] === credA.access_token) return await gateA.promise
      return sseResponse(['from-B'])
    })
    const slots: TeleagentSlot[] = [
      { id: 'slot-a', credential: credA },
      { id: 'slot-b', credential: credB },
    ]
    const adapter = new TeleagentAdapter({
      slots: async () => slots,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      guard,
      warn: () => {},
    })
    const pA = drain(adapter.stream({ provider: 'teleagent', model: 'chat-pro', messages: [] } as never) as never)
    await Promise.resolve()
    const outB = await drain(adapter.stream({ provider: 'teleagent', model: 'chat-pro', messages: [] } as never) as never)
    expect(outB).toBe('from-B')
    expect(waitSpy).not.toHaveBeenCalled()
    gateA.resolve(sseResponse(['from-A']))
    expect(await pA).toBe('from-A')
    expect(usedTokens).toEqual([credA.access_token, credB.access_token])
  })
})

describe('TeleAgent 全槽忙有界短等', () => {
  it('单号占满时短等挂起，原请求释放槽位后立即唤醒成功；超时抛 QUEUE；abort 立即退出', async () => {
    expect(TELEAGENT_BUSY_WAIT_MS).toBe(2_000)
    const timerGate = deferred<void>()
    const guardWake = createTeleagentTrafficGuard({
      now: () => 1_000,
      sleep: async (_ms, signal) => await new Promise<void>((resolve, reject) => {
        const onAbort = () => reject(signal?.reason ?? abortError())
        signal?.addEventListener('abort', onAbort, { once: true })
        timerGate.promise.then(() => {
          signal?.removeEventListener('abort', onAbort)
          resolve()
        })
      }),
      minRequestGapMs: 0,
      defaultMaxConcurrency: 1,
      maxBusyWaitMs: 2_000,
    })
    const gate1 = deferred<Response>()
    let reqCount = 0
    const fetchImpl = vi.fn(async () => {
      reqCount += 1
      return reqCount === 1 ? await gate1.promise : sseResponse(['woken'])
    })
    const adapterWake = new TeleagentAdapter({
      slots: async () => [{ id: 'slot-wake', credential: makeCred('acc-wake') }],
      fetchImpl: fetchImpl as unknown as typeof fetch,
      guard: guardWake,
      warn: () => {},
    })
    const opts = { provider: 'teleagent', model: 'chat-pro', messages: [] } as never
    const p1 = drain(adapterWake.stream(opts) as never)
    const p2 = drain(adapterWake.stream(opts) as never)
    await Promise.resolve()
    await Promise.resolve()
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    gate1.resolve(sseResponse(['first']))
    expect(await p1).toBe('first')
    expect(await p2).toBe('woken')
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    timerGate.resolve()

    const guardTimeout = createTeleagentTrafficGuard({
      now: () => 1_000,
      sleep: async () => {},
      minRequestGapMs: 0,
      defaultMaxConcurrency: 1,
      maxBusyWaitMs: 2_000,
    })
    const busyCred = makeCred('acc-timeout')
    const hold = await guardTimeout.acquire({ accountId: 'slot-to', credential: busyCred })
    const adapterTimeout = new TeleagentAdapter({
      slots: async () => [{ id: 'slot-to', credential: busyCred }],
      fetchImpl: vi.fn(async () => sseResponse(['never'])) as unknown as typeof fetch,
      guard: guardTimeout,
      warn: () => {},
    })
    await expect(drain(adapterTimeout.stream(opts) as never)).rejects.toMatchObject({ code: 'QUEUE' })
    hold.release()

    const guardAbort = createTeleagentTrafficGuard({
      now: () => 1_000,
      sleep: async (_ms, signal) => await waitOnSignal(signal),
      minRequestGapMs: 0,
      defaultMaxConcurrency: 1,
      maxBusyWaitMs: 2_000,
    })
    const holdAbort = await guardAbort.acquire({ accountId: 'slot-ab', credential: busyCred })
    const controller = new AbortController()
    const waitPromise = guardAbort.waitForAnyRelease([teleagentGuardKeyOf('slot-ab', busyCred)], controller.signal)
    controller.abort(abortError())
    await expect(waitPromise).rejects.toMatchObject({ name: 'AbortError' })
    holdAbort.release()
  })
})

describe('TeleAgent 预约制最小请求间隔、真计时器错峰、abort 回滚与签名时间戳', () => {
  it('并发 3 条预约 0/500/1000 延迟；连续 20 次 abort 回滚不堆 10s 空等', async () => {
    const delays: number[] = []
    const guard = createTeleagentTrafficGuard({
      now: () => 5_000,
      sleep: async (ms: number) => {
        delays.push(ms)
      },
      minRequestGapMs: TELEAGENT_MIN_REQUEST_GAP_MS,
      defaultMaxConcurrency: 3,
    })
    const cred = makeCred('acc-gap')
    const [l1, l2, l3] = await Promise.all([
      guard.acquire({ accountId: 'slot-gap', credential: cred }),
      guard.acquire({ accountId: 'slot-gap', credential: cred }),
      guard.acquire({ accountId: 'slot-gap', credential: cred }),
    ])
    expect(delays).toEqual([500, 1000])
    l1.release()
    l2.release()
    l3.release()

    const abortDelays: number[] = []
    const abortGuard = createTeleagentTrafficGuard({
      now: () => 10_000,
      sleep: async (ms: number, signal?: AbortSignal) => {
        abortDelays.push(ms)
        await waitOnSignal(signal)
      },
      minRequestGapMs: 500,
      defaultMaxConcurrency: 2,
    })
    const held = await abortGuard.acquire({ accountId: 'slot-rb', credential: cred })
    for (let i = 0; i < 20; i += 1) {
      const ac = new AbortController()
      const p = abortGuard.acquire({ accountId: 'slot-rb', credential: cred, signal: ac.signal })
      ac.abort(abortError())
      await expect(p).rejects.toMatchObject({ name: 'AbortError' })
    }
    expect(abortDelays).toHaveLength(20)
    expect(abortDelays.every((d) => d === 500)).toBe(true)
    const afterAc = new AbortController()
    const afterPromise = abortGuard.acquire({
      accountId: 'slot-rb',
      credential: cred,
      signal: afterAc.signal,
    })
    afterAc.abort(abortError())
    await expect(afterPromise).rejects.toMatchObject({ name: 'AbortError' })
    expect(abortDelays).toHaveLength(21)
    expect(abortDelays[20]).toBe(500)
    held.release()
  })

  it('真计时器：默认 performance.now() 与 setTimeout 下并发 2 条错峰 >= 450ms', async () => {
    const guard = createTeleagentTrafficGuard({
      minRequestGapMs: 500,
      defaultMaxConcurrency: 2,
    })
    const cred = makeCred('acc-real-timer')
    const tStart = performance.now()
    const l1 = await guard.acquire({ accountId: 'slot-real', credential: cred })
    const t1 = performance.now() - tStart
    const l2 = await guard.acquire({ accountId: 'slot-real', credential: cred })
    const t2 = performance.now() - tStart
    expect(t2 - t1).toBeGreaterThanOrEqual(450)
    l1.release()
    l2.release()
  })

  it('Adapter 在 acquire 等待结束后签名，时间戳反映发包时刻；等待期触发风控醒来短路', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-31T00:00:00.000Z'))
    const timestamps: string[] = []
    const guard = createTeleagentTrafficGuard({
      now: () => Date.now(),
      sleep: async (ms: number) => {
        vi.setSystemTime(Date.now() + ms)
      },
      minRequestGapMs: 2_000,
      defaultMaxConcurrency: 2,
    })
    const fetchImpl = vi.fn(async (_input: unknown, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>
      timestamps.push(headers['X-Superagent-Timestamp'])
      return sseResponse(['ok'])
    })
    const adapter = new TeleagentAdapter({
      slots: async () => [{ id: 'slot-ts', credential: makeCred('acc-ts') }],
      fetchImpl: fetchImpl as unknown as typeof fetch,
      guard,
    })
    const t0 = Math.floor(Date.now() / 1000)
    await drain(adapter.stream({ provider: 'teleagent', model: 'chat-pro', messages: [] } as never) as never)
    await drain(adapter.stream({ provider: 'teleagent', model: 'chat-pro', messages: [] } as never) as never)
    expect(timestamps).toEqual([String(t0), String(t0 + 2)])
    vi.useRealTimers()

    const sleepGate = deferred<void>()
    const raceGuard = createTeleagentTrafficGuard({
      now: () => 10_000,
      sleep: async () => await sleepGate.promise,
      minRequestGapMs: 500,
      defaultMaxConcurrency: 2,
    })
    const raceCred = makeCred('acc-race-105')
    const l1 = await raceGuard.acquire({ accountId: 'slot-r', credential: raceCred })
    const p2 = raceGuard.acquire({ accountId: 'slot-r', credential: raceCred })
    raceGuard.recordRiskControl40105(teleagentGuardKeyOf('slot-r', raceCred))
    sleepGate.resolve()
    await expect(p2).rejects.toMatchObject({ code: 'RATE_LIMIT' })
    l1.release()
  })
})

describe('TeleAgent 40105 冷却(M14 字面量 600_000)、并发旧请求不冲冷却与 HTTP 200 信封', () => {
  it('M14：40105 精确冷却 600_000ms，半开只放 1 条，成功闭合，再遇重开，异常不锁死', async () => {
    let now = 100_000
    const guard = createTeleagentTrafficGuard({
      now: () => now,
      sleep: async () => {},
      minRequestGapMs: 0,
      defaultMaxConcurrency: 3,
    })
    const probeGate = deferred<Response>()
    let mode: '40105' | 'probe' | 'neterr' | 'ok' = '40105'
    const fetchImpl = vi.fn(async () => {
      if (mode === '40105') return jsonResponse({ code: 40105, message: '疑似攻击' }, 401)
      if (mode === 'probe') return await probeGate.promise
      if (mode === 'neterr') throw new Error('network down')
      return sseResponse(['ok'])
    })
    const adapter = new TeleagentAdapter({
      slots: async () => [{ id: 'slot-cool', credential: makeCred('acc-cool') }],
      fetchImpl: fetchImpl as unknown as typeof fetch,
      guard,
    })
    const opts = { provider: 'teleagent', model: 'chat-pro', messages: [] } as never

    await expect(drain(adapter.stream(opts) as never)).rejects.toMatchObject({ code: 'RATE_LIMIT' })
    expect(fetchImpl).toHaveBeenCalledTimes(1)

    now += 599_999
    await expect(drain(adapter.stream(opts) as never)).rejects.toMatchObject({ code: 'RATE_LIMIT' })
    expect(fetchImpl).toHaveBeenCalledTimes(1)

    now += 1
    mode = 'probe'
    const probePromise = drain(adapter.stream(opts) as never)
    await Promise.resolve()
    await expect(drain(adapter.stream(opts) as never)).rejects.toMatchObject({ code: 'RATE_LIMIT' })
    expect(fetchImpl).toHaveBeenCalledTimes(2)

    probeGate.resolve(sseResponse(['recovered']))
    expect(await probePromise).toBe('recovered')

    mode = '40105'
    await expect(drain(adapter.stream(opts) as never)).rejects.toMatchObject({ code: 'RATE_LIMIT' })
    now += 600_000
    await expect(drain(adapter.stream(opts) as never)).rejects.toMatchObject({ code: 'RATE_LIMIT' })
    now += 599_999
    await expect(drain(adapter.stream(opts) as never)).rejects.toMatchObject({ code: 'RATE_LIMIT' })
    now += 1
    mode = 'neterr'
    await expect(drain(adapter.stream(opts) as never)).rejects.toMatchObject({ code: 'TRANSPORT' })
    mode = 'ok'
    expect(await drain(adapter.stream(opts) as never)).toBe('ok')
  })

  it('并发在飞的旧请求成功返回不会冲掉另一条刚触发的 40105 冷却', async () => {
    let now = 10_000
    const guard = createTeleagentTrafficGuard({
      now: () => now,
      sleep: async () => {},
      minRequestGapMs: 0,
      defaultMaxConcurrency: 2,
    })
    const gateB = deferred<Response>()
    let call = 0
    const fetchImpl = vi.fn(async () => {
      call += 1
      if (call === 1) return jsonResponse({ code: 40105, message: '疑似攻击' }, 401)
      if (call === 2) return await gateB.promise
      return sseResponse(['should-not-hit'])
    })
    const adapter = new TeleagentAdapter({
      slots: async () => [{ id: 'slot-inflight', credential: makeCred('acc-inflight') }],
      fetchImpl: fetchImpl as unknown as typeof fetch,
      guard,
    })
    const opts = { provider: 'teleagent', model: 'chat-pro', messages: [] } as never
    const pA = drain(adapter.stream(opts) as never).catch((e) => e)
    const pB = drain(adapter.stream(opts) as never)
    expect(await pA).toMatchObject({ code: 'RATE_LIMIT' })
    gateB.resolve(sseResponse(['old-success']))
    expect(await pB).toBe('old-success')

    now += 1_000
    await expect(drain(adapter.stream(opts) as never)).rejects.toMatchObject({ code: 'RATE_LIMIT' })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('HTTP 200 非 SSE JSON 信封返回 40105 或 40109 时同样触发熔断', async () => {
    const guard = createTeleagentTrafficGuard({
      now: () => 50_000,
      sleep: async () => {},
      minRequestGapMs: 0,
    })
    const fetch105 = vi.fn(async () => jsonResponse({ code: 40105, msg: '风控' }, 200))
    const adapter105 = new TeleagentAdapter({
      slots: async () => [{ id: 'slot-200-105', credential: makeCred('acc-200-105') }],
      fetchImpl: fetch105 as unknown as typeof fetch,
      guard,
    })
    const opts = { provider: 'teleagent', model: 'chat-pro', messages: [] } as never
    await expect(drain(adapter105.stream(opts) as never)).rejects.toMatchObject({ code: 'RATE_LIMIT' })
    await expect(drain(adapter105.stream(opts) as never)).rejects.toMatchObject({ code: 'RATE_LIMIT' })
    expect(fetch105).toHaveBeenCalledTimes(1)

    const fetch109 = vi.fn(async () => jsonResponse({ code: 40109, msg: 'current user is banned' }, 200))
    const adapter109 = new TeleagentAdapter({
      slots: async () => [{ id: 'slot-200-109', credential: makeCred('acc-200-109') }],
      fetchImpl: fetch109 as unknown as typeof fetch,
      guard,
    })
    await expect(drain(adapter109.stream(opts) as never)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    await expect(drain(adapter109.stream(opts) as never)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    expect(fetch109).toHaveBeenCalledTimes(1)
  })
})

describe('TeleAgent 40109 仅内存指纹熔断与前置校验顺序', () => {
  it('命中 40109 绝不调用 markAccountPolicyBlocked，同 token 短路且换新 token 自动恢复', async () => {
    let now = 500_000
    const guard = createTeleagentTrafficGuard({
      now: () => now,
      sleep: async () => {},
      minRequestGapMs: 0,
    })
    const markAccountPolicyBlocked = vi.fn(async () => {})
    let cred = makeCred('acc-ban', 'sigOLD0000000001')
    let shouldBan = true
    const fetchImpl = vi.fn(async () => {
      if (shouldBan) return jsonResponse({ code: 40109, message: 'current user is banned' }, 403)
      return sseResponse(['unbanned'])
    })
    const adapter = new TeleagentAdapter({
      slots: async () => [{ id: 'slot-ban', credential: cred }],
      accountPool: {
        hasLoggedInAccount: async () => true,
        disabledModelsFor: () => new Set(),
        providerClosedFor: () => false,
        markAccountPolicyBlocked,
      } as never,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      guard,
    })
    const opts = { provider: 'teleagent', model: 'chat-pro', messages: [] } as never

    await expect(drain(adapter.stream(opts) as never)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    expect(markAccountPolicyBlocked).not.toHaveBeenCalled()
    expect(fetchImpl).toHaveBeenCalledTimes(1)

    now += 86_400_000
    await expect(drain(adapter.stream(opts) as never)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    expect(markAccountPolicyBlocked).not.toHaveBeenCalled()
    expect(fetchImpl).toHaveBeenCalledTimes(1)

    cred = makeCred('acc-ban', 'sigNEW0000000002')
    shouldBan = false
    expect(await drain(adapter.stream(opts) as never)).toBe('unbanned')
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('图片输入与过期凭据在 acquire 之前拦截，不占槽、不 sleep、不耗半开机会', async () => {
    const sleepSpy = vi.fn(async () => {})
    let now = 1_000
    const guard = createTeleagentTrafficGuard({
      now: () => now,
      sleep: sleepSpy,
      minRequestGapMs: 500,
      cooldown40105Ms: 1_000,
    })
    const validCred = makeCred('acc-order', 'sigOK1234567890')
    guard.recordRiskControl40105(teleagentGuardKeyOf('slot-order', validCred))
    now = 2_000
    const fetchImpl = vi.fn(async () => sseResponse(['probe-ok']))

    const adapterValid = new TeleagentAdapter({
      slots: async () => [{ id: 'slot-order', credential: validCred }],
      fetchImpl: fetchImpl as unknown as typeof fetch,
      guard,
    })
    await expect(drain(adapterValid.stream({
      provider: 'teleagent',
      model: 'chat-pro',
      messages: [{ role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'a1' } }] }],
    } as never) as never)).rejects.toMatchObject({ code: 'UNSUPPORTED_CONTENT' })
    await expect(drain(adapterValid.stream({
      provider: 'teleagent',
      model: 'chat-pro',
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }] }],
    } as never) as never)).rejects.toMatchObject({ code: 'UNSUPPORTED_CONTENT' })
    expect(sleepSpy).not.toHaveBeenCalled()
    expect(fetchImpl).not.toHaveBeenCalled()

    expect(await drain(adapterValid.stream({
      provider: 'teleagent',
      model: 'chat-pro',
      messages: [{ role: 'user', content: 'hi' }],
    } as never) as never)).toBe('probe-ok')

    const expiredCred = makeCred('acc-exp', 'sigEXP1234567890', 1_000)
    const adapterExpired = new TeleagentAdapter({
      slots: async () => [{ id: 'slot-exp', credential: expiredCred }],
      fetchImpl: fetchImpl as unknown as typeof fetch,
      guard,
    })
    await expect(drain(adapterExpired.stream({
      provider: 'teleagent',
      model: 'chat-pro',
      messages: [{ role: 'user', content: 'hi' }],
    } as never) as never)).rejects.toMatchObject({ code: 'AUTH' })
    expect(sleepSpy).not.toHaveBeenCalled()
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })
})
