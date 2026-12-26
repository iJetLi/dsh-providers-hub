import { describe, expect, it, vi } from 'vitest'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { LlmError } from '@deepseek-ai/dsh-llm'
import {
  DOUBAO_PROVIDER,
  DOUBAO_RATE_LIMIT_CODE,
  DoubaoAdapter,
} from '../../src/doubao-adapter.js'
import { peekLedgerAccount, resetLedgerAccountsForTests } from '../../src/token-ledger.js'

const REF = credentialRef('DOUBAO_ACCOUNT')
const MODEL = 'person-deepseek-v4-1-flash-261017'

function makeSlot(accountId: string) {
  return {
    accountId,
    credential: {
      cookie: `sessionid=sess-${accountId}`,
      device_id: `dev-${accountId}`,
      web_id: `web-${accountId}`,
    },
  }
}

/** 限流帧：刻意把 msg 留空，只让业务码生效（避免文案兜底掩盖码值变异）。 */
function rateLimitStream(code = DOUBAO_RATE_LIMIT_CODE): Response {
  const body = `id: 1\nevent: CHUNK_DELTA\ndata: ${JSON.stringify({ code, msg: '' })}\n\n`
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function okStream(text: string): Response {
  const body = `id: 1\nevent: CHUNK_DELTA\ndata: ${JSON.stringify({ text })}\n\n`
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function briefList(): Response {
  return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 })
}

async function drain(stream: AsyncIterable<{ type: string; text?: string }>): Promise<string> {
  let out = ''
  for await (const chunk of stream) {
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') out += chunk.text
  }
  return out
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

describe('对抗探针 P1–P5（PR #325 豆包流内限流）', () => {
  it('P1 真并发：A 限流换号与 B 的正常账号互不串扰；冷却按账号×模型隔离', async () => {
    const called: string[] = []
    let arrived = 0
    let releaseBarrier!: () => void
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve
    })

    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes('brief_list')) return briefList()
      const cookie = new Headers(init?.headers).get('Cookie') ?? ''
      const acc = cookie.replace('sessionid=sess-', '')
      const body = String(init?.body ?? '')
      const tag = body.includes('PROBE-A') ? 'A' : 'B'
      called.push(`${tag}:${acc}`)
      arrived += 1
      if (arrived === 2) releaseBarrier()
      await barrier
      // A 的 acc-1 命中限流；B 任何号都正常（同一模型 m-a，不同请求）
      if (tag === 'A' && acc === 'acc-1') return rateLimitStream()
      return okStream(`ok-${acc}`)
    })

    const adapter = new DoubaoAdapter({
      credentialRef: REF,
      slots: async () => [makeSlot('acc-1'), makeSlot('acc-2')],
      fetchImpl: fetchImpl as unknown as typeof fetch,
      rateLimitCooldownMs: 60_000,
      rateLimitRetryDelayMs: 0,
    })

    const askA = drain(adapter.stream({
      model: MODEL,
      messages: [{ role: 'user', content: 'PROBE-A' }],
    } as never))
    const askB = drain(adapter.stream({
      model: MODEL,
      messages: [{ role: 'user', content: 'PROBE-B' }],
    } as never))

    const [a, b] = await Promise.all([askA, askB])
    expect(a).toBe('ok-acc-2')
    expect(b).toBe('ok-acc-1')
    // 两个请求都先打 acc-1（真并发），A 换号后才出现第二个 acc-2
    expect(called.filter((x) => x === 'A:acc-1')).toHaveLength(1)
    expect(called.filter((x) => x === 'A:acc-2')).toHaveLength(1)
    expect(called.filter((x) => x === 'B:acc-1')).toHaveLength(1)
    expect(called.filter((x) => x === 'B:acc-2')).toHaveLength(0)

    // 第三个请求：acc-1 已在冷却 ⇒ 只允许打 acc-2（B 的成功不得把 A 的冷却清掉）
    const third = await drain(adapter.stream({
      model: MODEL,
      messages: [{ role: 'user', content: 'PROBE-A' }],
    } as never))
    expect(third).toBe('ok-acc-2')
    expect(called.slice(3)).toEqual(['A:acc-2'])
  })

  it('P2 取消：进入 1.5s 退避后 abort，必须立即结束且不残留 timer', async () => {
    let chatCalls = 0
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes('brief_list')) return briefList()
      chatCalls += 1
      return rateLimitStream()
    })

    // 直接观测「退避的 1500ms 定时器是否被 clearTimeout」：包装全局定时器，
    // 只跟踪 ms === 1500 的那一个（sleepAbortable 的默认退避）。
    const realSetTimeout = globalThis.setTimeout
    const realClearTimeout = globalThis.clearTimeout
    const backoffTimers = new Map<unknown, boolean>()
    globalThis.setTimeout = ((fn: () => void, ms?: number, ...args: unknown[]) => {
      const id = realSetTimeout(fn, ms, ...args)
      if (ms === 1500) backoffTimers.set(id, false)
      return id
    }) as typeof setTimeout
    globalThis.clearTimeout = ((id: unknown) => {
      if (backoffTimers.has(id)) backoffTimers.set(id, true)
      return realClearTimeout(id as never)
    }) as typeof clearTimeout

    const adapter = new DoubaoAdapter({
      credentialRef: REF,
      slots: async () => [makeSlot('acc-1')],
      fetchImpl: fetchImpl as unknown as typeof fetch,
      // 刻意用默认 1500ms 退避
    })

    const ctrl = new AbortController()
    const pending = (async () => {
      for await (const _chunk of adapter.stream({
        model: MODEL,
        messages: [{ role: 'user', content: 'cancel-me' }],
        signal: ctrl.signal,
      } as never)) { /* drain */ }
    })()

    // 等到第一次 chat 已返回（限流），退避理应开始
    for (let i = 0; i < 100 && chatCalls === 0; i += 1) await sleep(10)
    expect(chatCalls).toBe(1)
    await sleep(80)
    const created = backoffTimers.size

    const abortAt = Date.now()
    ctrl.abort()
    let caught: unknown
    try {
      await pending
    } catch (error) {
      caught = error
    }
    const elapsed = Date.now() - abortAt
    try {
      const cleared = [...backoffTimers.values()].filter(Boolean).length

      const report = `cancel elapsed=${elapsed}ms backoffTimers created=${created} cleared=${cleared} chatCalls=${chatCalls}`
      console.log(`[P2] ${report}`)

      expect(caught).toBeTruthy()
      // ① 立即结束，不是等满 1500ms
      expect(elapsed).toBeLessThan(500)
      // ② 退避期间没有发出第二次上游请求
      expect(chatCalls).toBe(1)
      // ③ 退避定时器确实被创建过，且已被 clearTimeout（不残留）
      expect(created).toBeGreaterThanOrEqual(1)
      expect(cleared).toBe(created)
    } finally {
      globalThis.setTimeout = realSetTimeout
      globalThis.clearTimeout = realClearTimeout
    }
  })

  it('P3 同号不自噬：单账号确实先退避再重试，成功后冷却自愈清除', async () => {
    const chatAt: number[] = []
    let attempt = 0
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes('brief_list')) return briefList()
      attempt += 1
      chatAt.push(Date.now())
      if (attempt === 1) return rateLimitStream()
      return okStream('recovered')
    })

    const adapter = new DoubaoAdapter({
      credentialRef: REF,
      slots: async () => [makeSlot('acc-only')],
      fetchImpl: fetchImpl as unknown as typeof fetch,
      rateLimitRetryDelayMs: 120,
    })

    const out = await drain(adapter.stream({
      model: MODEL,
      messages: [{ role: 'user', content: 'hi' }],
    } as never))
    expect(out).toBe('recovered')
    expect(attempt).toBe(2)
    const gap = chatAt[1]! - chatAt[0]!
    console.log(`[P3] retry gap=${gap}ms (must be >= ~120ms, pacing proven)`)
    // 关键：两次上游请求之间必须真的隔了退避时间（M5 的洞）
    expect(gap).toBeGreaterThanOrEqual(100)

    // 成功后冷却应被清除：下一个请求直接成功，不得报「限流冷却中」
    const again = await drain(adapter.stream({
      model: MODEL,
      messages: [{ role: 'user', content: 'again' }],
    } as never))
    expect(again).toBe('recovered')
    expect(attempt).toBe(3)
  })

  it('P4 不写盘：限流全路径对 accountPool 零访问（不碰持久化 modelRateLimits）', async () => {
    const touched: string[] = []
    const accountPool = new Proxy({}, {
      get(_target, prop) {
        // 返回可调用桩：真实 pool 有该方法，这里记录访问后返回 undefined
        return (..._args: unknown[]) => {
          touched.push(String(prop))
          return undefined
        }
      },
      has(_target, prop) {
        touched.push(`has:${String(prop)}`)
        return false
      },
    })

    let attempt = 0
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes('brief_list')) return briefList()
      attempt += 1
      return attempt <= 2 ? rateLimitStream() : okStream('fine')
    })

    const adapter = new DoubaoAdapter({
      credentialRef: REF,
      slots: async () => [makeSlot('acc-1')],
      accountPool: accountPool as never,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      rateLimitCooldownMs: 60_000,
      rateLimitRetryDelayMs: 0,
    })

    // 一次失败（重试仍限流）+ 一次成功
    await expect(drain(adapter.stream({ model: MODEL, messages: [{ role: 'user', content: 'x' }] } as never)))
      .rejects.toBeInstanceOf(LlmError)
    // 换一个模型，避开 (acc-1, MODEL) 的冷却，确保成功路径也走到
    const ok = await drain(adapter.stream({ model: 'person-qwen3-8-flash', messages: [{ role: 'user', content: 'y' }] } as never))
    expect(ok).toBe('fine')

    console.log(`[P4] accountPool touched props = ${JSON.stringify(touched)}`)
    expect(touched).toEqual([])
  })

  it('P5 账本：成功记实际服务账号，失败请求也记最后一次尝试的账号', async () => {
    resetLedgerAccountsForTests()

    // 场景 1：换号成功 ⇒ 记新账号
    let phase = 0
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes('brief_list')) return briefList()
      const cookie = new Headers(init?.headers).get('Cookie') ?? ''
      if (phase === 0) return cookie.includes('acc-1') ? rateLimitStream() : okStream('served-by-acc-2')
      return rateLimitStream()
    })
    const adapter = new DoubaoAdapter({
      credentialRef: REF,
      slots: async () => [makeSlot('acc-1'), makeSlot('acc-2')],
      fetchImpl: fetchImpl as unknown as typeof fetch,
      rateLimitCooldownMs: 60_000,
      rateLimitRetryDelayMs: 0,
    })

    const text = await drain(adapter.stream({ model: MODEL, messages: [{ role: 'user', content: 'a' }] } as never))
    expect(text).toBe('served-by-acc-2')
    expect(peekLedgerAccount(DOUBAO_PROVIDER)).toBe('acc-2')
    console.log(`[P5] after failover ledger account = ${peekLedgerAccount(DOUBAO_PROVIDER)}`)

    // 场景 2：全失败（退避重试后仍限流）⇒ 失败请求也记了账号
    resetLedgerAccountsForTests()
    phase = 1
    const failAdapter = new DoubaoAdapter({
      credentialRef: REF,
      slots: async () => [makeSlot('acc-fail')],
      fetchImpl: fetchImpl as unknown as typeof fetch,
      rateLimitRetryDelayMs: 0,
    })
    await expect(drain(failAdapter.stream({ model: MODEL, messages: [{ role: 'user', content: 'b' }] } as never)))
      .rejects.toMatchObject({ code: 'RATE_LIMIT' })
    const failLedger = peekLedgerAccount(DOUBAO_PROVIDER)
    console.log(`[P5] after total failure ledger account = ${failLedger}`)
    expect(failLedger).toBe('acc-fail')
  })
})

describe('providerRetryAfterMs 与文案判据（对抗审计 P0-1 / 正向审计建议 1）', () => {
  const failureOf = (err: unknown): { code?: string, status?: number, providerRetryAfterMs?: number } =>
    (err as { failure?: { code?: string, status?: number, providerRetryAfterMs?: number } }).failure ?? {}

  it('★★ 流内限流全失败：RATE_LIMIT + 429 + providerRetryAfterMs=冷却时长', async () => {
    /**
     * 这个字段是**「不被宿主白重试 5 次」的唯一机制**（宿主 `recover()`：
     * `providerRetryAfterMs > maxDelayMs(10s)` 时**不重试**直接上报）。
     * 此前全仓 doubao spec 对它**零断言** —— 删掉三处也不会红。
     */
    const adapter = new DoubaoAdapter({
      credentialRef: REF,
      slots: async () => [makeSlot('acc-1')],
      fetchImpl: (async (url: string | URL | Request) =>
        (String(url).includes('brief_list') ? briefList() : rateLimitStream())) as unknown as typeof fetch,
      rateLimitCooldownMs: 60_000,
      rateLimitRetryDelayMs: 0,
    })
    const err = await drain(adapter.stream({
      model: MODEL, messages: [{ role: 'user', content: 'hi' }],
    } as never)).catch((e: unknown) => e)
    expect(failureOf(err).code).toBe('RATE_LIMIT')
    expect(failureOf(err).status).toBe(429)
    expect(failureOf(err).providerRetryAfterMs).toBe(60_000)
  })

  it('★★ 冷却期内快速失败：providerRetryAfterMs 必须是**剩余**冷却（不是整段）', async () => {
    let now = 2_000_000
    const adapter = new DoubaoAdapter({
      credentialRef: REF,
      slots: async () => [makeSlot('acc-1')],
      fetchImpl: (async (url: string | URL | Request) =>
        (String(url).includes('brief_list') ? briefList() : rateLimitStream())) as unknown as typeof fetch,
      now: () => now,
      rateLimitCooldownMs: 60_000,
      rateLimitRetryDelayMs: 0,
    })
    await drain(adapter.stream({ model: MODEL, messages: [{ role: 'user', content: 'a' }] } as never)).catch(() => undefined)
    now += 15_000
    const err = await drain(adapter.stream({ model: MODEL, messages: [{ role: 'user', content: 'b' }] } as never))
      .catch((e: unknown) => e)
    expect(failureOf(err).code).toBe('RATE_LIMIT')
    expect(failureOf(err).providerRetryAfterMs, '剩余冷却 ≈ 45s').toBeGreaterThan(40_000)
    expect(failureOf(err).providerRetryAfterMs!).toBeLessThanOrEqual(45_000)
  })

  it('★★ HTTP 429（非流内）：同样带 providerRetryAfterMs 并标记冷却', async () => {
    let calls = 0
    const adapter = new DoubaoAdapter({
      credentialRef: REF,
      slots: async () => [makeSlot('acc-1')],
      fetchImpl: (async (url: string | URL | Request) => {
        if (String(url).includes('brief_list')) return briefList()
        calls += 1
        return new Response('{}', { status: 429 })
      }) as unknown as typeof fetch,
      rateLimitCooldownMs: 60_000,
      rateLimitRetryDelayMs: 0,
    })
    const err = await drain(adapter.stream({ model: MODEL, messages: [{ role: 'user', content: 'hi' }] } as never))
      .catch((e: unknown) => e)
    expect(failureOf(err).code).toBe('RATE_LIMIT')
    expect(failureOf(err).providerRetryAfterMs).toBe(60_000)
    expect(calls).toBe(2) // 首轮 + 退避后重试一次，之后不再白打
  })

  it('★★ 文案判据复用 `RATE_TEXT`：无业务码但文案是「当前模型限流中」也必须归 RATE_LIMIT', async () => {
    /**
     * 正向审计建议 1：适配器原来自己写了一条更窄的正则，缺 `限流|受限|throttl|…`
     * ⇒ 同一句话「当前模型限流中」在适配器判 `SERVER`、在宿主判 `rate`（§5.1 同型复发）。
     * 现已复用 `rate-limit-resume.ts` 的 `RATE_TEXT`。
     */
    const body = `id: 1\nevent: CHUNK_DELTA\ndata: ${JSON.stringify({ code: 1, msg: '当前模型限流中，请稍后再试' })}\n\n`
    const adapter = new DoubaoAdapter({
      credentialRef: REF,
      slots: async () => [makeSlot('acc-1')],
      fetchImpl: (async (url: string | URL | Request) => {
        if (String(url).includes('brief_list')) return briefList()
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }) as unknown as typeof fetch,
      rateLimitCooldownMs: 60_000,
      rateLimitRetryDelayMs: 0,
    })
    const err = await drain(adapter.stream({ model: MODEL, messages: [{ role: 'user', content: 'hi' }] } as never))
      .catch((e: unknown) => e)
    expect(failureOf(err).code, '「限流」二字必须命中（旧正则会漏）').toBe('RATE_LIMIT')
  })
})
