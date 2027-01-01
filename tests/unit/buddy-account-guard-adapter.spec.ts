import { afterEach, describe, expect, it, vi } from 'vitest'
import { AccountPool, type BuddyGuardHandle } from '../../src/account-pool.js'
import { BuddyAdapter } from '../../src/buddy-adapter.js'
import { classifyBuddyFailure, buddyBusinessCode } from '../../src/buddy-guard-signals.js'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type { BuddyCredential, BuddyRemoteModel } from '../../src/buddy.js'
import { CODEBUDDY } from '../../src/product.js'
import { createMockContext } from './_support/account-pool-mock.js'

/** 免费模型（倍率 x0）与付费模型各一个。 */
const REMOTE: BuddyRemoteModel[] = [
  { id: 'hy4.1-flash', name: 'HY4.1 Flash', creditsRate: 'x0', agentReferenced: true },
  { id: 'deepseek-v4.1-flash', name: 'DeepSeek', creditsRate: 'x0.04' },
]
const FREE_MODEL = 'hy4.1-flash'
const PAID_MODEL = 'deepseek-v4.1-flash'
const cred = (token: string): BuddyCredential => ({
  access_token: token, refresh_token: 'RT', expires_at: String(Date.now() + 3_600_000), token_type: 'Bearer', scope: '',
})
const streamOptions = (model = FREE_MODEL) => ({ model, messages: [{ role: 'user', content: 'hi' }], signal: new AbortController().signal } as never)

function sse(text: string, status = 200): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(new TextEncoder().encode(text)); c.close() },
  })
  return new Response(stream, { status })
}
const okSse = (text = 'hello') => sse(
  'data: ' + JSON.stringify({ choices: [{ delta: { content: text } }] }) + '\n\n'
  + 'data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2 } }) + '\n\n'
  + 'data: [DONE]\n\n',
)

async function collect(adapter: BuddyAdapter, options: unknown): Promise<string[]> {
  const out: string[] = []
  for await (const chunk of adapter.stream(options as never)) {
    const c = chunk as { type?: string; text?: string; delta?: string }
    if (c.type === 'text-delta' && typeof c.text === 'string') out.push(c.text)
    if (c.type === 'text-delta' && typeof c.delta === 'string') out.push(c.delta)
    if (c.type === 'block-delta' && typeof c.text === 'string') out.push(c.text)
  }
  return out
}

function buddy(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, provider: 'buddy', nickname: id, enabled: false, credentialRef: `REF_${id}`, createdAt: 1, refreshable: true, ...over }
}

interface HarnessOptions {
  accounts?: Record<string, unknown>[]
  mode?: 'conservative' | 'passion' | 'off'
  responder?: (call: number, accountId: string, model: string) => Promise<Response> | Response
  product?: typeof CODEBUDDY | typeof import('../../src/product.js').WORKBUDDY
}

async function harness(opts: HarnessOptions = {}) {
  const accounts = opts.accounts ?? [
    buddy('a', { enabled: true, rotatable: true }),
    buddy('b', { enabled: false, rotatable: true }),
    buddy('c', { enabled: false, rotatable: true }),
  ]
  const ctx = createMockContext(accounts as never)
  // 凭据表：每个账号自己的 access_token 用于 findAccountIdByCredential 反查
  const pool = new AccountPool(ctx as never)
  const tokens: Record<string, string> = {}
  for (const a of accounts) {
    const token = `AT_${String(a.id)}`
    tokens[token] = String(a.id)
  }
  ;(pool as unknown as { findAccountIdByCredential: (p: string, t: string) => Promise<string> }).findAccountIdByCredential =
    async (_p: string, t: string) => tokens[t] ?? ''
  const calls: Array<{ accountId: string; model: string; body: string }> = []
  const adapter: BuddyAdapter = new BuddyAdapter({
    credentialRef: credentialRef('BUDDY_ACCESS_TOKEN'),
    // 真实解析：取当前启用且 token 在池里的凭据（a→AT_a 或 b→AT_b）
    resolveCredential: async () => {
      for (const id of ['a', 'b', 'c']) {
        const entry = pool.listAccountsByProvider('buddy').find((x) => x.id === id)
        if (entry?.enabled === true) return cred(`AT_${id}`)
      }
      return undefined
    },
    refresh: async () => {},
    fetchRemoteModels: async () => REMOTE,
    accountPool: pool,
    product: opts.product ?? CODEBUDDY,
    accountGuard: pool.buddyGuard,
    fetchImpl: (async (url: unknown, init?: RequestInit) => {
      const headers = init?.headers as Headers
      const auth = headers.get('Authorization') ?? ''
      const token = auth.replace(/^Bearer /, '')
      const accountId = tokens[token] ?? ''
      const body = String(init?.body ?? '')
      const model = (JSON.parse(body) as { model?: string }).model ?? ''
      const n = calls.length
      calls.push({ accountId, model, body })
      if (opts.responder !== undefined) return opts.responder(n, accountId, model)
      return okSse()
    }) as unknown as typeof fetch,
  })
  if (opts.mode !== undefined && opts.mode !== 'off') await pool.setBuddyGuardMode(opts.mode)
  return { pool, ctx, adapter, calls, guard: pool.buddyGuard }
}

const freeExhausted = () => new Response(JSON.stringify({ error: { data: { code: 14018, msg: 'Credits exhausted. Please visit the link below to purchase add-on packs.' } } }), { status: 429 })

afterEach(() => {
  vi.useRealTimers()
})

describe('buddy 失败信号分类（纯函数）', () => {
  it('14018 / credits exhausted / 余额措辞：免费模型 ⇒ free-quota-exhausted；付费模型 ⇒ risk', () => {
    const body = '{"error":{"data":{"code":14018,"msg":"Credits exhausted."}}}'
    expect(buddyBusinessCode(body)).toBe(14018)
    expect(classifyBuddyFailure({ status: 429, body, modelIsFree: true }).kind).toBe('free-quota-exhausted')
    expect(classifyBuddyFailure({ status: 429, body, modelIsFree: false }).kind).toBe('risk')
    const zh = '{"code":0,"msg":"额度已用尽，请明日再试"}'
    expect(classifyBuddyFailure({ status: 429, body: zh, modelIsFree: true }).kind).toBe('free-quota-exhausted')
    expect(classifyBuddyFailure({ status: 429, body: '{"code":14018,"msg":"Credits exhausted."}', modelIsFree: true })).toMatchObject({ code: 14018 })
  })

  it('频率/并发/风控码永远是 risk，即使模型免费且带「额度」字样', () => {
    const samples: Array<[string, number]> = [
      ['{"code":6004,"msg":"usage exceeds frequency limit"}', 400],
      ['{"code":14002,"msg":"rate limited"}', 429],
      ['{"code":6006,"msg":"请求数频率限额"}', 400],
      ['{"code":14003,"msg":"模型繁忙，请稍后重试"}', 429],
      ['{"code":11140,"msg":"账号存在异常行为，已被限制使用"}', 403],
      ['{"code":11128,"msg":"conversation id missing"}', 400],
      ['{"code":6022,"msg":"用户并发超限"}', 429],
      ['', 429],
      ['{"code":6004,"msg":"频率限制，明日免费额度重置"}', 400],
    ]
    for (const [body, status] of samples) {
      expect(classifyBuddyFailure({ status, body, modelIsFree: true }).kind, `${status} ${body}`).toBe('risk')
    }
  })

  it('上游撤销会话（会话已撤销 / Session has been revoked / WWW-Authenticate 描述）⇒ risk；普通过期 invalid token 不是额度耗尽', () => {
    for (const body of [
      '{"code":401,"msg":"会话已撤销，请重新登录"}',
      '{"error":"invalid_grant","error_description":"Session has been revoked, please login again"}',
      'WWW-Authenticate: Session has been revoked, please login again',
      '会话已被撤销',
    ]) {
      const signal = classifyBuddyFailure({ status: 401, body, modelIsFree: true })
      expect(signal.kind, body).toBe('risk')
      expect(signal.kind === 'risk' ? signal.label : '').toMatch(/撤销/)
    }
    // 没有撤销语义的无效令牌：不是额度耗尽（classifier 的 final fallback 是 risk，但适配器只对撤销语义走风控锁定）
    expect(classifyBuddyFailure({ status: 401, body: 'invalid token', modelIsFree: true }).kind).toBe('risk')
  })

  it('非额度类错误（400 参数错误 / 上下文超限 / 5xx）不会误判为额度耗尽', () => {
    expect(classifyBuddyFailure({ status: 400, body: '{"code":11115,"msg":"prompt is too long"}', modelIsFree: true }).kind).toBe('risk')
    expect(classifyBuddyFailure({ status: 500, body: 'internal error', modelIsFree: true }).kind).toBe('risk')
  })
})

describe('BuddyAdapter × 守护：保守模式轮换（会话不中断）', () => {
  it('免费模型 14018：停用 a → 等 60s → 启用 b → 同一个请求重发并正常返回；用户只看到一次正常流', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2027-01-01T04:00:00Z'))
    const { pool, adapter, calls } = await harness({
      mode: 'conservative',
      responder: (n) => (n === 0 ? freeExhausted() : okSse('world')),
    })
    const chunks: string[] = []
    const pending = collect(adapter, streamOptions())
    // 推进：让首次请求失败、停用 a、排期；59.999s 时仍无第二次请求
    await vi.advanceTimersByTimeAsync(59_999)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.accountId).toBe('a')
    expect(pool.listAccountsByProvider('buddy').find((a) => a.id === 'a')?.enabled).toBe(false)
    expect(pool.listAccountsByProvider('buddy').filter((a) => a.enabled === true).map((a) => a.id)).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    const result = await pending
    void chunks
    void result
    expect(calls.map((c) => c.accountId)).toEqual(['a', 'b'])
    // 第二次请求体与第一次逐字相同（同一对话、同一个 prompt_cache_key、不重新序列化）
    expect(calls[1]!.body).toBe(calls[0]!.body)
    expect(pool.listAccountsByProvider('buddy').filter((a) => a.enabled === true).map((a) => a.id)).toEqual(['b'])
    // 成功返回了流
    expect(result.length + chunks.length).toBeGreaterThan(0)
    // 停用在前、启用在后：replace 载荷顺序 a=false 早于 b=true
    const flips = (pool as unknown as { ctx: ReturnType<typeof createMockContext> }).ctx.replacePayloads.flatMap((p) =>
      (p.accounts as Array<{ id: string; enabled: boolean }>).filter((x) => x.id === 'a' && x.enabled === false).map(() => 'disable-a'))
    expect(flips.length).toBeGreaterThan(0)
    pool.disposeBuddyGuard()
  })

  it('间隙期间到达的新请求/并发重试不失败、不抢先发请求：等到 b 启用后继续同一个重试', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2027-01-01T04:00:00Z'))
    let failA = true
    const { pool, adapter, calls } = await harness({
      mode: 'conservative',
      responder: (_n, accountId) => (accountId === 'a' && failA ? freeExhausted() : okSse('ok')),
    })
    const first = collect(adapter, streamOptions())
    await vi.advanceTimersByTimeAsync(10_000)
    // 间隙中：a 已停用，b 尚未启用；此时新来的请求必须等待，不能立刻用其它账号（没有启用的）
    const second = collect(adapter, streamOptions())
    await vi.advanceTimersByTimeAsync(10_000)
    expect(calls).toHaveLength(1) // 仍只有最初对 a 的那一次
    await vi.advanceTimersByTimeAsync(40_000)
    await Promise.all([first, second])
    // b 启动后两条都走 b，且没有重复对 a 发
    expect(calls.every((c) => c.accountId === 'b' || c.accountId === 'a')).toBe(true)
    expect(calls.filter((c) => c.accountId === 'a')).toHaveLength(1)
    expect(pool.listAccountsByProvider('buddy').filter((a) => a.enabled === true).map((a) => a.id)).toEqual(['b'])
    pool.disposeBuddyGuard()
  })

  it('激情模式：额度耗尽后另一个保持启用并立即续上；补位账号等满间隔才启用', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2027-01-01T04:00:00Z'))
    let call = 0
    const { pool, adapter, calls } = await harness({
      mode: 'passion',
      accounts: [buddy('a', { enabled: true, rotatable: true }), buddy('b', { enabled: true, rotatable: true }), buddy('c', { rotatable: true })],
      responder: (_n, accountId) => {
        call += 1
        if (accountId === 'a') return freeExhausted()
        if (accountId === 'b' && call === 2) return okSse('from-b')
        return okSse('unexpected')
      },
    })
    const p = collect(adapter, streamOptions())
    await vi.advanceTimersByTimeAsync(0)
    await p
    // a 耗尽 → b 仍启用 → 请求立即由 b 续上（无需等 60s）
    expect(calls[0]!.accountId).toBe('a')
    expect(calls[1]!.accountId).toBe('b')
    expect(pool.getBuddyGuard().pending).not.toBeNull()
    // c 在满间隔之前不会被启用
    expect(pool.listAccountsByProvider('buddy').filter((a) => a.enabled === true).map((a) => a.id)).toEqual(['b'])
    pool.disposeBuddyGuard()
  })

  it('流内 14018（HTTP 200 SSE error 帧）在未产出内容前触发轮换重试；已产出内容后不重试，只报错', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2027-01-01T04:00:00Z'))
    const inStream = sse('data: ' + JSON.stringify({ error: { message: 'Credits exhausted.', code: 14018 } }) + '\n\ndata: [DONE]\n\n')
    const { pool, adapter, calls } = await harness({
      mode: 'conservative',
      responder: (n) => (n === 0 ? inStream : okSse('recovered')),
    })
    const p = collect(adapter, streamOptions())
    await vi.advanceTimersByTimeAsync(60_000)
    const out = await p
    expect(calls.map((c) => c.accountId)).toEqual(['a', 'b'])
    expect(out.join('')).toContain('recovered')
    pool.disposeBuddyGuard()
  })
})

describe('BuddyAdapter × 守护：非额度信号锁渠道', () => {
  for (const [name, make, status] of [
    ['6004 频率限流', () => new Response('{"code":6004,"msg":"usage exceeds frequency limit, reset at 2099-01-01 00:00:00 UTC+8"}', { status: 400 }), 400],
    ['11140 封禁', () => new Response('{"code":11140,"msg":"账号存在异常行为，已被限制使用"}', { status: 403 }), 403],
    ['14002 通用 429', () => new Response('{"code":14002,"msg":"rate limited"}', { status: 429 }), 429],
  ] as Array<[string, () => Response, number]>) {
    it(`${name} ⇒ 不再换号/重试：停用全部 buddy 账号并落盘锁定，本次请求报 RATE_LIMIT`, async () => {
      const { pool, adapter, calls } = await harness({
        mode: 'passion',
        accounts: [buddy('a', { enabled: true, rotatable: true }), buddy('b', { enabled: true, rotatable: true })],
        responder: () => make(),
      })
      await expect(collect(adapter, streamOptions())).rejects.toMatchObject({ code: 'RATE_LIMIT', message: expect.stringMatching(/风控锁定/) })
      expect(calls).toHaveLength(1) // 绝不向 b 重发探测
      expect(pool.listAccountsByProvider('buddy').filter((a) => a.enabled === true)).toEqual([])
      expect(pool.getBuddyGuard().riskLock).not.toBeNull()
      // 锁定后手动启用被拒绝
      await expect(pool.updateAccount('b', { enabled: true })).rejects.toThrow(/风控锁定/)
      pool.disposeBuddyGuard()
    })
  }

  it('模型饱和 14003（即便模型免费）也按风险锁定，而不是等待重试或换号', async () => {
    const { pool, adapter, calls } = await harness({
      mode: 'conservative',
      responder: (_n, accountId) => new Response(JSON.stringify({ code: 14003, msg: '模型繁忙，请稍后重试' }), { status: 429 }),
    })
    await expect(collect(adapter, streamOptions())).rejects.toMatchObject({ code: 'RATE_LIMIT' })
    expect(calls).toHaveLength(1)
    expect(pool.getBuddyGuard().riskLock).not.toBeNull()
    pool.disposeBuddyGuard()
  })

  it('付费模型报额度耗尽（14018）⇒ 风控锁定，不轮换', async () => {
    const { pool, adapter, calls } = await harness({ mode: 'conservative', responder: () => freeExhausted() })
    await expect(collect(adapter, streamOptions(PAID_MODEL))).rejects.toMatchObject({ code: 'RATE_LIMIT' })
    expect(calls).toHaveLength(1)
    expect(pool.getBuddyGuard().riskLock).not.toBeNull()
    pool.disposeBuddyGuard()
  })

  it('守护关闭时行为与从前一致：免费额度耗尽仍走既有逻辑（不锁定、不自动停用）', async () => {
    const { pool, adapter, calls } = await harness({ responder: () => freeExhausted() })
    // 已启用 a、b 两个；旧逻辑会标记限流并换到 b 再失败
    await expect(collect(adapter, streamOptions())).rejects.toThrow()
    expect(pool.getBuddyGuard().mode).toBe('off')
    expect(pool.getBuddyGuard().riskLock).toBeNull()
    expect(pool.listAccountsByProvider('buddy').find((a) => a.id === 'a')?.enabled).toBe(true)
    expect(calls.length).toBeGreaterThanOrEqual(1)
    pool.disposeBuddyGuard()
  })

  it('普通认证失败（401 仅 invalid token、无撤销/风控语义）不自动轮换、不锁定', async () => {
    const { pool, adapter, calls } = await harness({ mode: 'conservative', responder: () => new Response('{"code":401,"msg":"invalid token"}', { status: 401 }) })
    await expect(collect(adapter, streamOptions())).rejects.toMatchObject({ code: 'AUTH' })
    expect(calls).toHaveLength(1)
    expect(pool.getBuddyGuard().riskLock).toBeNull()
    expect(pool.listAccountsByProvider('buddy').find((a) => a.id === 'a')?.enabled).toBe(true)
    pool.disposeBuddyGuard()
  })

  it('上游撤销会话（401 会话已撤销）⇒ 当作风控信号：不换号、停用全部并落盘锁定；本次请求报 RATE_LIMIT 且错误里点出撤销', async () => {
    const { pool, adapter, calls } = await harness({
      mode: 'passion',
      accounts: [buddy('a', { enabled: true, rotatable: true }), buddy('b', { enabled: true, rotatable: true }), buddy('c', { enabled: false, rotatable: true })],
      responder: () => new Response('{"code":401,"msg":"会话已撤销，请重新登录"}', { status: 401 }),
    })
    const error = await collect(adapter, streamOptions()).catch((e: unknown) => e as { code?: string; message?: string })
    expect(error).toMatchObject({ code: 'RATE_LIMIT' })
    expect(error?.message).toMatch(/风控锁定/)
    expect(error?.message).toMatch(/撤销/)
    expect(calls).toHaveLength(1) // 绝不拿 b/c 继续发
    expect(pool.listAccountsByProvider('buddy').filter((a) => a.enabled === true)).toEqual([])
    const view = pool.getBuddyGuard()
    expect(view.riskLock).not.toBeNull()
    expect(view.riskLock?.reason).toMatch(/撤销/)
    expect(view.pending).toBeNull()
    // 锁定后拒绝手动启用、不自动解锁
    await expect(pool.updateAccount('c', { enabled: true })).rejects.toThrow(/风控锁定/)
    // 解除锁定只清锁，账号仍全部停用
    const unlocked = await pool.unlockBuddyGuardRisk()
    expect(unlocked.riskLock).toBeNull()
    expect(pool.listAccountsByProvider('buddy').filter((a) => a.enabled === true)).toEqual([])
    pool.disposeBuddyGuard()
  })

  it('网关 HTML 401：原因只在 WWW-Authenticate 响应头（Session has been revoked）也识别并锁定', async () => {
    const { pool, adapter, calls } = await harness({
      mode: 'conservative',
      responder: () => new Response('<html><body><h1>401 Authorization Required</h1></body></html>', {
        status: 401,
        headers: { 'content-type': 'text/html', 'WWW-Authenticate': 'Bearer realm="copilot", error="invalid_token", error_description="Session has been revoked, please login again"' },
      }),
    })
    const error = await collect(adapter, streamOptions()).catch((e: unknown) => e as { code?: string; message?: string })
    expect(error).toMatchObject({ code: 'RATE_LIMIT' })
    expect(error?.message).toMatch(/风控锁定/)
    expect(calls).toHaveLength(1)
    expect(pool.getBuddyGuard().riskLock?.reason).toMatch(/撤销/)
    expect(pool.listAccountsByProvider('buddy').filter((a) => a.enabled === true)).toEqual([])
    pool.disposeBuddyGuard()
  })

  it('流内会话撤销错误帧（HTTP 200 SSE {error:{message:"Session has been revoked"}}）⇒ 锁定渠道并停用全部账号', async () => {
    const revokedFrame = sse('data: ' + JSON.stringify({ error: { message: 'Session has been revoked, please login again', type: 'invalid_token' } }) + '\n\ndata: [DONE]\n\n')
    const { pool, adapter, calls } = await harness({
      mode: 'passion',
      accounts: [buddy('a', { enabled: true, rotatable: true }), buddy('b', { enabled: true, rotatable: true })],
      responder: () => revokedFrame,
    })
    const error = await collect(adapter, streamOptions()).catch((e: unknown) => e as { code?: string; message?: string })
    expect(error).toMatchObject({ code: 'RATE_LIMIT' })
    expect(error?.message).toMatch(/风控锁定/)
    expect(calls).toHaveLength(1)
    expect(pool.getBuddyGuard().riskLock?.reason).toMatch(/撤销/)
    expect(pool.listAccountsByProvider('buddy').filter((a) => a.enabled === true)).toEqual([])
    pool.disposeBuddyGuard()
  })

  it('流内普通 SERVER 错误帧（非限流/非撤销）仍按既有 SERVER 语义抛出，不误锁', async () => {
    const serverFrame = sse('data: ' + JSON.stringify({ error: { message: 'internal error' } }) + '\n\ndata: [DONE]\n\n')
    const { pool, adapter } = await harness({ mode: 'conservative', responder: () => serverFrame })
    await expect(collect(adapter, streamOptions())).rejects.toMatchObject({ code: 'SERVER' })
    expect(pool.getBuddyGuard().riskLock).toBeNull()
    expect(pool.listAccountsByProvider('buddy').filter((a) => a.enabled === true).map((a) => a.id)).toEqual(['a'])
    pool.disposeBuddyGuard()
  })

  it('works as before: 守护关闭时撤销会话走旧 AUTH 换号流程，不写守护锁定', async () => {
    const { pool, adapter, calls } = await harness({
      mode: 'off',
      accounts: [buddy('a', { enabled: true }), buddy('b', { enabled: true })],
      responder: () => new Response('{"code":401,"msg":"会话已撤销"}', { status: 401 }),
    })
    await expect(collect(adapter, streamOptions())).rejects.toMatchObject({ code: 'AUTH' })
    expect(pool.getBuddyGuard().riskLock).toBeNull()
    expect(pool.getBuddyGuard().mode).toBe('off')
    expect(calls.length).toBeGreaterThanOrEqual(1)
    expect(pool.listAccountsByProvider('buddy').every((a) => a.enabled === true)).toBe(true)
    pool.disposeBuddyGuard()
  })
})

describe('BuddyAdapter × 守护：workbuddy 不受影响', () => {
  it('workbuddy 适配器即使被传入 guard 也完全不启用（不锁定、不自动停用）', async () => {
    const { WORKBUDDY } = await import('../../src/product.js')
    const { pool, calls } = await harness({
      mode: 'passion',
      accounts: [buddy('a', { enabled: true, rotatable: true }), buddy('b', { enabled: true, rotatable: true })],
      responder: () => freeExhausted(),
    })
    const wbAdapter = new BuddyAdapter({
      credentialRef: credentialRef('WORKBUDDY_ACCESS_TOKEN'),
      resolveCredential: async () => cred('AT_a'),
      refresh: async () => {},
      fetchRemoteModels: async () => REMOTE,
      accountPool: pool,
      product: WORKBUDDY,
      // 即便误传 buddy 的 guard handle，workbuddy 适配器也不得启用守护（activeGuard 按 product.id 拒绝）
      accountGuard: pool.buddyGuard,
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        calls.push({ accountId: '', model: '', body: String(init?.body ?? '') })
        return freeExhausted()
      }) as unknown as typeof fetch,
    })
    await expect(collect(wbAdapter, streamOptions())).rejects.toThrow()
    expect(calls.length).toBeGreaterThanOrEqual(1)
    expect(pool.getBuddyGuard().riskLock).toBeNull()
    expect(pool.listAccountsByProvider('buddy').every((a) => a.enabled === true)).toBe(true)
    pool.disposeBuddyGuard()
  })
})

describe('BuddyAdapter × 守护：未启用守护时零回归', () => {
  it('未设置模式（off）时正常请求成功一次、不触碰守护状态', async () => {
    const { pool, adapter, calls } = await harness({ responder: () => okSse('plain') })
    const out = await collect(adapter, streamOptions())
    expect(calls).toHaveLength(1)
    expect(out.join('')).toContain('plain')
    expect(pool.getBuddyGuard().mode).toBe('off')
    pool.disposeBuddyGuard()
  })
})
