import { afterEach, describe, expect, it, vi } from 'vitest'
import { TeleagentAdapter, type TeleagentSlot } from '../../src/teleagent-adapter.js'
import { fetchTeleagentBalanceDetailed } from '../../src/teleagent-credits.js'
import {
  clearTeleagentConcurrencyCache,
  createTeleagentTrafficGuard,
  getTeleagentAccountConcurrency,
  isTeleagentAccountBanned,
  isTeleagentAccountBanned40109,
  isTeleagentAccountCooldown,
  isTeleagentRiskControl40105,
  isTeleagentSlotBusy,
  recordTeleagentAccountConcurrency,
  resolveTeleagentMaxConcurrency,
  TELEAGENT_DEFAULT_MAX_CONCURRENCY,
  TELEAGENT_MIN_REQUEST_GAP_MS,
  TELEAGENT_RISK_40105_COOLDOWN_MS,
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

describe('TeleAgent 官方并发规则解析与错误分类', () => {
  it('按 max_concurrent_tasks 优先解析正整数与纯十进制数字字符串，并拦截非法格式', () => {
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

  it('缺少有效数值时按套餐名映射官方上限，非法数值可回退套餐名', () => {
    expect(resolveTeleagentMaxConcurrency({ plan_display_name: '个人高级版' })).toBe(10)
    expect(resolveTeleagentMaxConcurrency({ plan_display_name: '个人标准版' })).toBe(7)
    expect(resolveTeleagentMaxConcurrency({ plan_display_name: '个人基础版' })).toBe(5)
    expect(resolveTeleagentMaxConcurrency({ plan_display_name: '个人体验版' })).toBe(3)
    expect(resolveTeleagentMaxConcurrency({ planDisplayName: '免费版' })).toBe(3)
    expect(resolveTeleagentMaxConcurrency({ max_concurrent_tasks: '0x5', plan_display_name: '个人标准版' })).toBe(7)
    expect(resolveTeleagentMaxConcurrency({ plan_display_name: '未知计划' })).toBeUndefined()
    expect(resolveTeleagentMaxConcurrency({})).toBeUndefined()
  })

  it('识别 40105 与 40109 风控响应特征', () => {
    expect(isTeleagentRiskControl40105('{"code":40105,"msg":"请求异常"}')).toBe(true)
    expect(isTeleagentRiskControl40105('{"code":"40105"}')).toBe(true)
    expect(isTeleagentRiskControl40105('系统提示疑似攻击行为')).toBe(true)
    expect(isTeleagentRiskControl40105('{"code":40101}')).toBe(false)
    expect(isTeleagentAccountBanned40109('{"code":40109,"msg":"banned"}')).toBe(true)
    expect(isTeleagentAccountBanned40109('{"code":"40109"}')).toBe(true)
    expect(isTeleagentAccountBanned40109('Current user is banned')).toBe(true)
    expect(isTeleagentAccountBanned40109('{"code":40105}')).toBe(false)
  })
})

describe('TeleAgent 余额联动与缓存边界', () => {
  it('fetchTeleagentBalanceDetailed 返回 maxConcurrentTasks 并写入缓存', async () => {
    const cred = makeCred('acc-balance-5')
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      code: 200,
      data: {
        current_points_balance: '6693',
        plan_display_name: '个人基础版',
        max_concurrent_tasks: 5,
      },
    })))
    const res = await fetchTeleagentBalanceDetailed(cred)
    expect(res.maxConcurrentTasks).toBe(5)
    expect(getTeleagentAccountConcurrency(cred)).toBe(5)
  })

  it('缺并发与套餐字段时不返回 maxConcurrentTasks 也不污染缓存', async () => {
    const cred = makeCred('acc-balance-empty')
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({
      code: 200,
      data: {
        current_points_balance: '100',
      },
    })))
    const res = await fetchTeleagentBalanceDetailed(cred)
    expect(res.maxConcurrentTasks).toBeUndefined()
    expect(getTeleagentAccountConcurrency(cred)).toBeUndefined()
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

  it('getSnapshot 对未知 key 只读返回零值，不写入内部状态表', () => {
    const guard = createTeleagentTrafficGuard({ now: () => 1000 })
    const snap = guard.getSnapshot('unknown-account')
    expect(snap).toEqual({
      active: 0,
      cooldownUntilMs: 0,
      halfOpenProbeInFlight: false,
      banned: false,
      nextDispatchAtMs: 0,
    })
    const states = (guard as unknown as { states: Map<string, unknown> }).states
    expect(states.has('unknown-account')).toBe(false)
  })
})

describe('TeleAgent 单账号并发上限与流生命周期', () => {
  it('默认 3 并发：第 4 条抛 QUEUE + isTeleagentSlotBusy 且不发 fetch', async () => {
    let now = 10_000
    const guard = createTeleagentTrafficGuard({
      now: () => now,
      sleep: async () => {},
      minRequestGapMs: 0,
    })
    expect(TELEAGENT_DEFAULT_MAX_CONCURRENCY).toBe(3)
    const gates = [deferred<Response>(), deferred<Response>(), deferred<Response>()]
    let callIdx = 0
    const fetchImpl = vi.fn(async () => {
      const idx = callIdx
      callIdx += 1
      return await gates[idx].promise
    })
    const cred = makeCred('acc-limit')
    const adapter = new TeleagentAdapter({
      slots: async () => [{ id: 'slot-1', credential: cred }],
      fetchImpl: fetchImpl as unknown as typeof fetch,
      guard,
    })
    const opts = { provider: 'teleagent', model: 'chat-pro', messages: [{ role: 'user', content: 'hi' }] } as never
    const p1 = drain(adapter.stream(opts) as never)
    const p2 = drain(adapter.stream(opts) as never)
    const p3 = drain(adapter.stream(opts) as never)
    await Promise.resolve()
    await Promise.resolve()
    expect(guard.getSnapshot('slot-1').active).toBe(3)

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
    expect(guard.getSnapshot('slot-1').active).toBe(0)
  })

  it('消费者早停 break 立即释放槽位，后续请求可正常进入', async () => {
    const guard = createTeleagentTrafficGuard({ now: () => 1_000, sleep: async () => {}, minRequestGapMs: 0 })
    const s1 = controlledSseResponse()
    let calls = 0
    const fetchImpl = vi.fn(async () => {
      calls += 1
      return calls === 1 ? s1.response : sseResponse(['second'])
    })
    const adapter = new TeleagentAdapter({
      slots: async () => [{ id: 'slot-break', credential: makeCred('acc-break'), maxConcurrency: 1 }],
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
    expect(guard.getSnapshot('slot-break').active).toBe(0)
    s1.close()

    const out = await drain(adapter.stream({ provider: 'teleagent', model: 'chat-pro', messages: [] } as never) as never)
    expect(out).toBe('second')
    expect(guard.getSnapshot('slot-break').active).toBe(0)
  })

  it('多号池中账号 A 占满时自动切换到账号 B', async () => {
    const guard = createTeleagentTrafficGuard({ now: () => 1_000, sleep: async () => {}, minRequestGapMs: 0 })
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
      { id: 'slot-a', credential: credA, maxConcurrency: 1 },
      { id: 'slot-b', credential: credB, maxConcurrency: 1 },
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
    gateA.resolve(sseResponse(['from-A']))
    expect(await pA).toBe('from-A')
    expect(usedTokens).toEqual([credA.access_token, credB.access_token])
  })
})

describe('TeleAgent 预约制最小请求间隔与时间戳签名', () => {
  it('并发 3 条分别预约 0 / 500 / 1000 延迟，且等待期 abort 立即释放槽位', async () => {
    const now = 5_000
    const delays: number[] = []
    const guard = createTeleagentTrafficGuard({
      now: () => now,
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
    expect(guard.getSnapshot('slot-gap').active).toBe(3)
    expect(guard.getSnapshot('slot-gap').nextDispatchAtMs).toBe(5_000 + 1_500)
    l1.release()
    l2.release()
    l3.release()
    expect(guard.getSnapshot('slot-gap').active).toBe(0)

    const abortGuard = createTeleagentTrafficGuard({
      now: () => 10_000,
      sleep: async (_ms: number, signal?: AbortSignal) => await waitOnSignal(signal),
      minRequestGapMs: 500,
      defaultMaxConcurrency: 2,
    })
    const first = await abortGuard.acquire({ accountId: 'slot-abort', credential: cred })
    const controller = new AbortController()
    const secondPromise = abortGuard.acquire({ accountId: 'slot-abort', credential: cred, signal: controller.signal })
    expect(abortGuard.getSnapshot('slot-abort').active).toBe(2)
    controller.abort(abortError())
    await expect(secondPromise).rejects.toMatchObject({ name: 'AbortError' })
    expect(abortGuard.getSnapshot('slot-abort').active).toBe(1)
    first.release()
    expect(abortGuard.getSnapshot('slot-abort').active).toBe(0)
  })

  it('Adapter 在 acquire 等待最小间隔结束后再构造签名，时间戳反映发包时刻', async () => {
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
  })

  it('等待最小间隔期间另一并发请求触发 40105 或 40109，醒来复核直接短路不发 fetch', async () => {
    const now = 10_000
    const sleepGate40105 = deferred<void>()
    let sleepCalls = 0
    const guard40105 = createTeleagentTrafficGuard({
      now: () => now,
      sleep: async () => {
        sleepCalls += 1
        await sleepGate40105.promise
      },
      minRequestGapMs: 500,
      defaultMaxConcurrency: 2,
    })
    const cred = makeCred('acc-race-105')
    const l1 = await guard40105.acquire({ accountId: 'slot-race-105', credential: cred })
    const p2 = guard40105.acquire({ accountId: 'slot-race-105', credential: cred })
    expect(sleepCalls).toBe(1)
    guard40105.recordRiskControl40105('slot-race-105')
    sleepGate40105.resolve()
    let err105: unknown
    try {
      await p2
    } catch (error) {
      err105 = error
    }
    expect(err105).toMatchObject({ code: 'RATE_LIMIT' })
    expect(isTeleagentAccountCooldown(err105)).toBe(true)
    expect(guard40105.getSnapshot('slot-race-105').active).toBe(1)
    l1.release()
    expect(guard40105.getSnapshot('slot-race-105').active).toBe(0)

    const sleepGate40109 = deferred<void>()
    const guard40109 = createTeleagentTrafficGuard({
      now: () => now,
      sleep: async () => {
        await sleepGate40109.promise
      },
      minRequestGapMs: 500,
      defaultMaxConcurrency: 2,
    })
    const fetchImpl = vi.fn(async () => sseResponse(['should-not-run']))
    const adapter = new TeleagentAdapter({
      slots: async () => [{ id: 'slot-race-109', credential: cred }],
      fetchImpl: fetchImpl as unknown as typeof fetch,
      guard: guard40109,
    })
    const a1 = await guard40109.acquire({ accountId: 'slot-race-109', credential: cred })
    const a2 = drain(adapter.stream({ provider: 'teleagent', model: 'chat-pro', messages: [] } as never) as never)
    await Promise.resolve()
    guard40109.recordAccountBanned40109('slot-race-109', cred.access_token)
    sleepGate40109.resolve()
    let err109: unknown
    try {
      await a2
    } catch (error) {
      err109 = error
    }
    expect(err109).toMatchObject({ code: 'PERMISSION_DENIED' })
    expect(isTeleagentAccountBanned(err109)).toBe(true)
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(guard40109.getSnapshot('slot-race-109').active).toBe(1)
    a1.release()
    expect(guard40109.getSnapshot('slot-race-109').active).toBe(0)
  })
})

describe('TeleAgent 40105 冷却与半开单请求试探', () => {
  it('冷却内短路 0 fetch；到期半开只放行 1 条；成功闭合恢复并发', async () => {
    let now = 100_000
    const guard = createTeleagentTrafficGuard({
      now: () => now,
      sleep: async () => {},
      minRequestGapMs: 0,
      defaultMaxConcurrency: 3,
      cooldown40105Ms: TELEAGENT_RISK_40105_COOLDOWN_MS,
    })
    const probeGate = deferred<Response>()
    let mode: '40105' | 'probe' | 'ok' = '40105'
    const fetchImpl = vi.fn(async () => {
      if (mode === '40105') return jsonResponse({ code: 40105, message: '疑似攻击' }, 401)
      if (mode === 'probe') return await probeGate.promise
      return sseResponse(['ok'])
    })
    const adapter = new TeleagentAdapter({
      slots: async () => [{ id: 'slot-cool', credential: makeCred('acc-cool') }],
      fetchImpl: fetchImpl as unknown as typeof fetch,
      guard,
    })
    const opts = { provider: 'teleagent', model: 'chat-pro', messages: [] } as never

    let firstErr: unknown
    try {
      await drain(adapter.stream(opts) as never)
    } catch (error) {
      firstErr = error
    }
    expect(firstErr).toMatchObject({ code: 'RATE_LIMIT' })
    expect(isTeleagentAccountCooldown(firstErr)).toBe(true)
    expect(fetchImpl).toHaveBeenCalledTimes(1)

    now += TELEAGENT_RISK_40105_COOLDOWN_MS - 1
    let coolingErr: unknown
    try {
      await drain(adapter.stream(opts) as never)
    } catch (error) {
      coolingErr = error
    }
    expect(coolingErr).toMatchObject({ code: 'RATE_LIMIT' })
    expect(isTeleagentAccountCooldown(coolingErr)).toBe(true)
    expect(fetchImpl).toHaveBeenCalledTimes(1)

    now += 1
    mode = 'probe'
    const probePromise = drain(adapter.stream(opts) as never)
    await Promise.resolve()
    expect(guard.getSnapshot('slot-cool').halfOpenProbeInFlight).toBe(true)

    let secondProbeErr: unknown
    try {
      await drain(adapter.stream(opts) as never)
    } catch (error) {
      secondProbeErr = error
    }
    expect(secondProbeErr).toMatchObject({ code: 'RATE_LIMIT' })
    expect(isTeleagentAccountCooldown(secondProbeErr)).toBe(true)
    expect(fetchImpl).toHaveBeenCalledTimes(2)

    probeGate.resolve(sseResponse(['recovered']))
    expect(await probePromise).toBe('recovered')
    expect(guard.getSnapshot('slot-cool').cooldownUntilMs).toBe(0)
    expect(guard.getSnapshot('slot-cool').halfOpenProbeInFlight).toBe(false)

    mode = 'ok'
    const [r1, r2, r3] = await Promise.all([
      drain(adapter.stream(opts) as never),
      drain(adapter.stream(opts) as never),
      drain(adapter.stream(opts) as never),
    ])
    expect([r1, r2, r3]).toEqual(['ok', 'ok', 'ok'])
  })

  it('半开试探再遇 40105 重新打开冷却；传输异常或取消释放 halfOpenProbeInFlight 不锁死', async () => {
    let now = 200_000
    const guard = createTeleagentTrafficGuard({
      now: () => now,
      sleep: async () => {},
      minRequestGapMs: 0,
      cooldown40105Ms: 60_000,
    })
    let mode: '40105' | 'neterr' | 'ok' = '40105'
    const fetchImpl = vi.fn(async () => {
      if (mode === '40105') return jsonResponse({ code: 40105, message: '疑似攻击' }, 401)
      if (mode === 'neterr') throw new Error('network down')
      return sseResponse(['alive'])
    })
    const adapter = new TeleagentAdapter({
      slots: async () => [{ id: 'slot-reopen', credential: makeCred('acc-reopen') }],
      fetchImpl: fetchImpl as unknown as typeof fetch,
      guard,
    })
    const opts = { provider: 'teleagent', model: 'chat-pro', messages: [] } as never

    await expect(drain(adapter.stream(opts) as never)).rejects.toMatchObject({ code: 'RATE_LIMIT' })
    expect(guard.getSnapshot('slot-reopen').cooldownUntilMs).toBe(260_000)

    now = 260_000
    await expect(drain(adapter.stream(opts) as never)).rejects.toMatchObject({ code: 'RATE_LIMIT' })
    expect(guard.getSnapshot('slot-reopen').cooldownUntilMs).toBe(320_000)
    expect(guard.getSnapshot('slot-reopen').halfOpenProbeInFlight).toBe(false)

    now = 320_000
    mode = 'neterr'
    await expect(drain(adapter.stream(opts) as never)).rejects.toMatchObject({ code: 'TRANSPORT' })
    expect(guard.getSnapshot('slot-reopen').halfOpenProbeInFlight).toBe(false)
    expect(guard.getSnapshot('slot-reopen').active).toBe(0)

    mode = 'ok'
    expect(await drain(adapter.stream(opts) as never)).toBe('alive')
    expect(guard.getSnapshot('slot-reopen').cooldownUntilMs).toBe(0)
  })
})

describe('TeleAgent 40109 账号封禁与换新 token 恢复', () => {
  it('命中 40109 抛 PERMISSION_DENIED + isTeleagentAccountBanned，调用 markAccountPolicyBlocked，同 token 持续短路且换新 token 自动解封', async () => {
    let now = 500_000
    const guard = createTeleagentTrafficGuard({
      now: () => now,
      sleep: async () => {},
      minRequestGapMs: 0,
    })
    const markAccountPolicyBlocked = vi.fn(async () => {
      throw new Error('pool write failed')
    })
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

    let liveErr: unknown
    try {
      await drain(adapter.stream(opts) as never)
    } catch (error) {
      liveErr = error
    }
    expect(liveErr).toMatchObject({ code: 'PERMISSION_DENIED' })
    expect(isTeleagentAccountBanned(liveErr)).toBe(true)
    expect(markAccountPolicyBlocked).toHaveBeenCalledTimes(1)
    expect(markAccountPolicyBlocked.mock.calls[0]?.[0]).toBe('slot-ban')
    expect(fetchImpl).toHaveBeenCalledTimes(1)

    now += 86_400_000
    let cachedErr: unknown
    try {
      await drain(adapter.stream(opts) as never)
    } catch (error) {
      cachedErr = error
    }
    expect(cachedErr).toMatchObject({ code: 'PERMISSION_DENIED' })
    expect(isTeleagentAccountBanned(cachedErr)).toBe(true)
    expect(fetchImpl).toHaveBeenCalledTimes(1)

    cred = makeCred('acc-ban', 'sigNEW0000000002')
    shouldBan = false
    expect(await drain(adapter.stream(opts) as never)).toBe('unbanned')
    expect(guard.getSnapshot('slot-ban').banned).toBe(false)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })
})

describe('TeleAgent 前置校验顺序', () => {
  it('图片输入与过期凭据在 acquire 之前拦截，不占槽、不触发 sleep、不消耗半开试探机会', async () => {
    const sleepSpy = vi.fn(async () => {})
    const guard = createTeleagentTrafficGuard({
      now: () => 1_000,
      sleep: sleepSpy,
      minRequestGapMs: 500,
      cooldown40105Ms: 1000,
    })
    guard.recordRiskControl40105('slot-order')
    const guardAtExpired = createTeleagentTrafficGuard({
      now: () => 2_000,
      sleep: sleepSpy,
      minRequestGapMs: 500,
    })
    const fetchImpl = vi.fn(async () => sseResponse(['probe-ok']))

    const validCred = makeCred('acc-order', 'sigOK1234567890')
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
    expect(guard.getSnapshot('slot-order').halfOpenProbeInFlight).toBe(false)
    expect(guard.getSnapshot('slot-order').active).toBe(0)
    expect(sleepSpy).not.toHaveBeenCalled()
    expect(fetchImpl).not.toHaveBeenCalled()

    const expiredCred = makeCred('acc-exp', 'sigEXP1234567890', 1_000)
    const adapterExpired = new TeleagentAdapter({
      slots: async () => [{ id: 'slot-exp', credential: expiredCred }],
      fetchImpl: fetchImpl as unknown as typeof fetch,
      guard: guardAtExpired,
    })
    await expect(drain(adapterExpired.stream({
      provider: 'teleagent',
      model: 'chat-pro',
      messages: [{ role: 'user', content: 'hi' }],
    } as never) as never)).rejects.toMatchObject({ code: 'AUTH' })
    expect(guardAtExpired.getSnapshot('slot-exp').active).toBe(0)
    expect(guardAtExpired.getSnapshot('slot-exp').nextDispatchAtMs).toBe(0)
    expect(sleepSpy).not.toHaveBeenCalled()
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})
