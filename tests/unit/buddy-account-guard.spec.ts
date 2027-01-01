import { afterEach, describe, expect, it, vi } from 'vitest'
import { AccountPool } from '../../src/account-pool.js'
import { BuddyAccountGuard, BUDDY_GUARD_DEFAULT_GAP_MS, sanitizeBuddyGuardState } from '../../src/buddy-account-guard.js'
import { createMockContext } from './_support/account-pool-mock.js'

function buddy(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id, provider: 'buddy', nickname: id, enabled: false, credentialRef: `REF_${id}`, createdAt: 1, refreshable: true, ...over,
  }
}

type Ctx = ReturnType<typeof createMockContext>

async function setup(initial: Record<string, unknown>[], guard?: Record<string, unknown>) {
  const ctx = createMockContext(initial as never)
  if (guard !== undefined) (ctx as unknown as { overwriteStored(value: Record<string, unknown>): void }).overwriteStored({ accounts: initial, buddyGuard: guard })
  const pool = new AccountPool(ctx as never)
  return { ctx, pool, guard: pool.buddyGuard }
}

function storedAccounts(ctx: Ctx): Array<Record<string, unknown>> {
  const payload = ctx.replacePayloads[ctx.replacePayloads.length - 1]
  return (payload?.accounts ?? ctx.diskAccounts()) as Array<Record<string, unknown>>
}

function enabledIds(ctx: Ctx): string[] {
  return storedAccounts(ctx).filter((a) => a.enabled !== false).map((a) => String(a.id))
}

function storedGuard(ctx: Ctx): Record<string, unknown> {
  const payload = ctx.replacePayloads[ctx.replacePayloads.length - 1]
  return (payload?.buddyGuard ?? {}) as Record<string, unknown>
}

async function flush(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve()
}

afterEach(() => {
  vi.useRealTimers()
})

describe('buddy 账号守护：持久化与模式', () => {
  it('默认状态 = 关闭、60s、无可轮换；未知脏值读侧退回安全默认', () => {
    expect(sanitizeBuddyGuardState(undefined)).toEqual({ mode: 'off', gapMs: BUDDY_GUARD_DEFAULT_GAP_MS, manualHold: {} })
    expect(sanitizeBuddyGuardState('junk')).toMatchObject({ mode: 'off', gapMs: 60_000 })
    expect(sanitizeBuddyGuardState({ mode: 'turbo', gapMs: -5, rotatable: { a: true }, manualHold: { b: true, c: false } }))
      .toEqual({ mode: 'off', gapMs: 60_000, manualHold: { b: true } })
    expect(sanitizeBuddyGuardState({ mode: 'passion', gapMs: 30_000, riskLock: { atMs: 'x' } })).toMatchObject({ mode: 'passion', gapMs: 30_000 })
  })

  it('模式/间隔落盘且在其它写入（账号可见性变更）后仍保留', async () => {
    const { ctx, pool, guard } = await setup([buddy('a', { enabled: true }), buddy('b', { rotatable: true })])
    await guard.setMode('passion')
    expect(storedGuard(ctx)).toMatchObject({ mode: 'passion', gapMs: 60_000 })
    await pool.updateAccount('a', { nickname: 'renamed' })
    expect(storedGuard(ctx).mode).toBe('passion')
  })

  it('全部账号停用 / 关闭守护不会自动把模式改回 off；只有显式设置才变', async () => {
    const { ctx, pool, guard } = await setup([buddy('a', { enabled: true }), buddy('b')])
    await guard.setMode('conservative')
    await pool.updateAccount('a', { enabled: false })
    expect(pool.getBuddyGuard().mode).toBe('conservative')
    await pool.setAccountsEnabled('buddy', false)
    expect(storedGuard(ctx).mode).toBe('conservative')
    expect(pool.getBuddyGuard().pending).toBeNull()
    await guard.setMode('off')
    expect(storedGuard(ctx).mode).toBe('off')
  })

  it('间隔写入严格校验；合法值落盘并影响待执行补位的时刻', async () => {
    const { ctx, pool, guard } = await setup([buddy('a', { rotatable: true }), buddy('b', { rotatable: true })])
    await expect(guard.setGapMs(10)).rejects.toThrow(/1–600 秒/)
    await expect(guard.setGapMs(1.5)).rejects.toThrow(/整数/)
    await guard.setMode('passion')
    expect(storedGuard(ctx).gapMs).toBe(60_000)
    // 激情模式从 0 补两格：第一格立即启用，第二格排在 60s 后。
    expect(enabledIds(ctx)).toEqual(['a'])
    const due = (storedGuard(ctx).pending as { atMs: number }).atMs
    await guard.setGapMs(30_000)
    expect(storedGuard(ctx).gapMs).toBe(30_000)
    const updated = (storedGuard(ctx).pending as { atMs: number; baseMs: number })
    expect(updated.atMs).toBe(updated.baseMs + 30_000)
    expect(updated.atMs).toBe(due - 30_000)
    pool.disposeBuddyGuard()
  })
})

describe('buddy 账号守护：激活与切模', () => {
  it('保守模式激活：优先保留面板顺序第一个已启用账号，多余停用', async () => {
    const { ctx, guard } = await setup([buddy('a', { enabled: true }), buddy('b', { enabled: true }), { ...buddy('c', { enabled: true }), provider: 'workbuddy' }])
    const view = await guard.setMode('conservative')
    expect(view.mode).toBe('conservative')
    // b 被停用且落盘；workbuddy 完全不受影响；a 原有启用保留。
    expect(storedAccounts(ctx).filter((a) => a.provider === 'buddy' && a.enabled !== false).map((a) => a.id)).toEqual(['a'])
    expect(storedAccounts(ctx).find((a) => a.provider === 'workbuddy')?.enabled).toBe(true)
  })

  it('保守模式激活从可轮换里按面板顺序补到上限；激情模式逐格补，两次自动启用之间隔一个 gap', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2027-01-01T04:00:00Z'))
    // 一个可轮换都没有：不启用任何账号，也不排空转定时器。
    const none = await setup([buddy('a'), buddy('b')])
    await none.guard.setMode('conservative')
    expect(none.guard.view().rotatable).toEqual([])
    expect(enabledIds(none.ctx)).toEqual([])
    expect(none.guard.view().pending).toBeNull()
    none.pool.disposeBuddyGuard()

    // 保守：只从标了可轮换的账号里按面板顺序自动启用，未标者永不自动启用。
    const one = await setup([buddy('a', { rotatable: true }), buddy('b'), buddy('c', { rotatable: true })])
    await one.guard.setMode('conservative')
    expect(enabledIds(one.ctx)).toEqual(['a'])
    expect(one.guard.view().pending).toBeNull()
    one.pool.disposeBuddyGuard()

    // 激情：从 0 开始逐格补：先 a，满一个间隔后才补 c，且从不启用未标可轮换的 b。
    const two = await setup([buddy('a', { rotatable: true }), buddy('b'), buddy('c', { rotatable: true }), buddy('d', { rotatable: true })])
    await two.guard.setMode('passion')
    expect(enabledIds(two.ctx)).toEqual(['a'])
    expect(two.guard.view().pending).toMatchObject({ targetCount: 2 })
    await vi.advanceTimersByTimeAsync(59_999)
    expect(enabledIds(two.ctx)).toEqual(['a'])
    await vi.advanceTimersByTimeAsync(1)
    expect(enabledIds(two.ctx)).toEqual(['a', 'c'])
    expect(two.guard.view().pending).toBeNull()
    await vi.advanceTimersByTimeAsync(600_000)
    expect(enabledIds(two.ctx)).toEqual(['a', 'c'])
  })

  it('切模到保守模式只保留最高优先级的已启用账号，多余停用且不自动补位（已在 cap）；未标可轮换者不被启用', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2027-01-01T04:00:00Z'))
    const { ctx, guard, pool } = await setup([buddy('a', { enabled: true }), buddy('b', { enabled: true }), buddy('c', { rotatable: true }), buddy('d', { rotatable: true })])
    await guard.setMode('passion')
    expect(enabledIds(ctx)).toEqual(['a', 'b'])
    const view = await guard.setMode('conservative')
    expect(enabledIds(ctx)).toEqual(['a'])
    expect(view.pending).toBeNull()
    await vi.advanceTimersByTimeAsync(600_000)
    expect(enabledIds(ctx)).toEqual(['a'])
    pool.disposeBuddyGuard()
  })
})

describe('buddy 账号守护：手动操作与拒绝', () => {
  it('手动启用超过上限被拒绝并说明原因；现有启用账号不被踢', async () => {
    const { ctx, pool, guard } = await setup([buddy('a', { enabled: true }), buddy('b'), buddy('c')])
    await guard.setMode('conservative')
    // 仅 a 启用。手动停用 a（manualHold，不补位）→ 0 启用；再手动启用 c 成功（1/1）。
    await pool.updateAccount('a', { enabled: false })
    expect(enabledIds(ctx)).toEqual([])
    expect(pool.getBuddyGuard().pending).toBeNull()
    await pool.updateAccount('c', { enabled: true })
    expect(enabledIds(ctx)).toEqual(['c'])
    // 满了：再手动启用 b 必须拒绝并说明上限（保守模式 1 个），现有启用账号 c 不被踢。
    await expect(pool.updateAccount('b', { enabled: true })).rejects.toThrow(/保守模式最多同时启用 1 个 buddy 账号/)
    expect(enabledIds(ctx)).toEqual(['c'])
    expect(pool.getBuddyGuard().manualHold).toContain('a')
    expect(pool.getBuddyGuard().manualHold).not.toContain('b')
    expect(pool.getBuddyGuard().manualHold).not.toContain('c')
  })

  it('激情模式上限 2：第三个手动启用被拒；关闭守护后不再限制', async () => {
    const { pool, guard } = await setup([buddy('a', { enabled: true }), buddy('b', { enabled: true }), buddy('c')])
    await guard.setMode('passion')
    await expect(pool.updateAccount('c', { enabled: true })).rejects.toThrow(/最多同时启用 2 个/)
    await guard.setMode('off')
    await expect(pool.updateAccount('c', { enabled: true })).resolves.toBeUndefined()
  })

  it('手动关闭当前账号：不触发自动补位，模式保持；手动重新启用后清除 manualHold', async () => {
    const { ctx, pool, guard } = await setup([buddy('a', { enabled: true }), buddy('b', { rotatable: true })])
    await guard.setMode('conservative')
    await pool.updateAccount('a', { enabled: false })
    expect(enabledIds(ctx)).toEqual([])
    expect(pool.getBuddyGuard().pending).toBeNull()
    expect(pool.getBuddyGuard().mode).toBe('conservative')
    expect(pool.getBuddyGuard().manualHold).toContain('a')
    // 手动启用 b 是允许的（1/1），启用后守护继续生效。
    await pool.updateAccount('b', { enabled: true })
    expect(enabledIds(ctx)).toEqual(['b'])
    expect(pool.getBuddyGuard().manualHold).not.toContain('b')
  })

  it('manualHold 账号在守护轮换时不会被自动启用', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2027-01-01T04:00:00Z'))
    const { ctx, pool, guard } = await setup([buddy('a', { enabled: true, rotatable: true }), buddy('b', { enabled: true, rotatable: true }), buddy('c', { rotatable: true })])
    await guard.setMode('conservative')
    // 此时仅 a 启用、b/c 停用。手动停用 a ⇒ a 进 manualHold 且不补位；再把 a 手动启用恢复。
    await pool.updateAccount('a', { enabled: false })
    expect(pool.getBuddyGuard().manualHold).toContain('a')
    await pool.updateAccount('a', { enabled: true })
    expect(pool.getBuddyGuard().manualHold).not.toContain('a')
    expect(enabledIds(ctx)).toEqual(['a'])
    // b 被手动停用（显式意图）⇒ manualHold；本轮 a 额度耗尽后只能轮到 c。
    await guard.setMode('passion') // a 已启用，b 仍停用，b 并未启用过所以 manualHold 不含 b
    // 直接手动启用再手动停用 b：记录 manualHold(b)。
    await pool.updateAccount('b', { enabled: true })
    await pool.updateAccount('b', { enabled: false })
    expect(pool.getBuddyGuard().manualHold).toContain('b')
    const pending = pool.reportBuddyFailure({ accountId: 'a', modelId: 'hy4.1-flash', status: 429, body: JSON.stringify({ code: 14018, msg: 'Credits exhausted.' }), modelIsFree: true })
    await vi.advanceTimersByTimeAsync(60_000)
    expect((await pending).kind).toBe('retry')
    expect(enabledIds(ctx)).toEqual(['c'])
  })

  it('provider 批量启用：守护开启时超上限被拒绝；停用则全部关闭并取消待执行轮换', async () => {
    const { ctx, pool, guard } = await setup([buddy('a'), buddy('b'), buddy('c')])
    await guard.setMode('conservative')
    await expect(pool.setAccountsEnabled('buddy', true)).rejects.toThrow(/最多同时启用 1 个/)
    expect(enabledIds(ctx)).toEqual([])
    await guard.setMode('off')
    expect(await pool.setAccountsEnabled('buddy', true)).toBe(3)
    await guard.setMode('passion')
    // 3 个已启用 → 收敛到 2
    expect(enabledIds(ctx).length).toBe(2)
    expect(await pool.setAccountsEnabled('buddy', false)).toBe(2)
    expect(enabledIds(ctx)).toEqual([])
    expect(pool.getBuddyGuard().pending).toBeNull()
  })

  it('workbuddy / 其它 provider 完全不受限制', async () => {
    const { ctx, pool } = await setup([buddy('a', { enabled: true }), { ...buddy('w1'), provider: 'workbuddy' }, { ...buddy('x1'), provider: 'codearts' }])
    await pool.updateAccount('w1', { enabled: true })
    await pool.updateAccount('x1', { enabled: true })
    expect(pool.getBuddyGuard().mode).toBe('off')
  })
})

describe('buddy 账号守护：可轮换勾选', () => {
  it('setRotatable 落盘到账号条目；只认 buddy 账号；缺键列表回传布尔', async () => {
    const { ctx, pool } = await setup([buddy('a'), { ...buddy('w'), provider: 'workbuddy' }])
    const view = await pool.setBuddyRotatable('a', true)
    expect(view.rotatable).toEqual(['a'])
    expect(storedAccounts(ctx).find((a) => a.id === 'a')?.rotatable).toBe(true)
    await expect(pool.setBuddyRotatable('w', true)).rejects.toThrow(/未找到 buddy 账号/)
    const list = await pool.listAccounts('buddy')
    expect(list[0]!.rotatable).toBe(true)
    await pool.setBuddyRotatable('a', false)
    expect(storedAccounts(ctx).find((a) => a.id === 'a')).not.toHaveProperty('rotatable')
  })

  it('未标可轮换的账号永远不会被自动启用（包括原启用账号耗尽后）', async () => {
    const { ctx, pool, guard } = await setup([buddy('a', { enabled: true }), buddy('b'), buddy('c', { enabled: false })])
    await guard.setMode('conservative')
    const outcome = await pool.reportBuddyFailure({ accountId: 'a', modelId: 'hy4.1-flash', status: 429, body: '{"code":14018,"msg":"Credits exhausted."}', modelIsFree: true })
    expect(outcome.kind).toBe('exhausted')
    if (outcome.kind === 'exhausted') expect(outcome.message).toMatch(/可轮换/)
    expect(enabledIds(ctx)).toEqual([])
  })
})

describe('buddy 账号守护：免费额度耗尽后的轮换', () => {
  it('保守模式：先落盘停用当前账号，等满 60s 再落盘启用下一个可轮换账号；之后返回 retry', async () => {
    vi.useFakeTimers()
    const { ctx, pool, guard } = await setup([buddy('a', { enabled: true, rotatable: true }), buddy('b', { rotatable: true })])
    await guard.setMode('conservative')
    const pending = pool.reportBuddyFailure({ accountId: 'a', modelId: 'hy4.1-flash', status: 429, body: '{"error":{"data":{"code":14018,"msg":"Credits exhausted."}}}', modelIsFree: true })
    // 等守护队列先跑完「停用 a」这一段
    await vi.advanceTimersByTimeAsync(0)
    expect(enabledIds(ctx)).toEqual([])
    expect(storedGuard(ctx).pending).toMatchObject({ targetCount: 1, modelId: 'hy4.1-flash' })
    // 模型冷却已记（migrate: modelRateLimits 在账号上）
    expect(storedAccounts(ctx).find((a) => a.id === 'a')?.modelRateLimits).toBeTruthy()
    await vi.advanceTimersByTimeAsync(59_999)
    expect(enabledIds(ctx)).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(enabledIds(ctx)).toEqual(['b'])
    expect(storedGuard(ctx).pending).toBeUndefined()
    expect((await pending).kind).toBe('retry')
  })

  it('激情模式：一个耗尽时另一个保持启用，等间隔后再补一个新账号（不超过 2）', async () => {
    vi.useFakeTimers()
    const { ctx, pool, guard } = await setup([buddy('a', { enabled: true, rotatable: true }), buddy('b', { enabled: true, rotatable: true }), buddy('c', { rotatable: true }), buddy('d', { rotatable: true })])
    await guard.setMode('passion')
    const pending = pool.reportBuddyFailure({ accountId: 'a', modelId: 'hy4.1-flash', status: 429, body: '{"code":14018,"msg":"Credits exhausted."}', modelIsFree: true })
    await vi.advanceTimersByTimeAsync(0)
    expect(enabledIds(ctx)).toEqual(['b'])
    expect(storedGuard(ctx).pending).toMatchObject({ targetCount: 2 })
    await vi.advanceTimersByTimeAsync(59_999)
    expect(enabledIds(ctx)).toEqual(['b'])
    await vi.advanceTimersByTimeAsync(1)
    expect(enabledIds(ctx)).toEqual(['b', 'c'])
    expect((await pending).kind).toBe('retry')
    // 只补一个，不会把 d 也启用
    await vi.advanceTimersByTimeAsync(120_000)
    expect(enabledIds(ctx)).toEqual(['b', 'c'])
  })

  it('轮换跳过着冷却中的账号，并尊重顺序（按池/面板顺序选下一个）', async () => {
    vi.useFakeTimers()
    const { ctx, pool, guard } = await setup([buddy('a', { enabled: true, rotatable: true }), buddy('b', { rotatable: true, modelRateLimits: { 'hy4.1-flash': Date.now() + 3_600_000 } }), buddy('c', { rotatable: true })])
    await guard.setMode('conservative')
    const pending = pool.reportBuddyFailure({ accountId: 'a', modelId: 'hy4.1-flash', status: 429, body: '{"code":14018,"msg":"额度已用尽"}', modelIsFree: true })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(enabledIds(ctx)).toEqual(['c'])
    expect((await pending).kind).toBe('retry')
  })

  it('进程重启后续上落盘的 pending（不丢模式/不提前启用）', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2027-01-01T04:00:00Z'))
    const initial = [buddy('a', { enabled: false, rotatable: true }), buddy('b', { rotatable: true })]
    const was = await setup(initial)
    await was.guard.setMode('passion')
    expect(enabledIds(was.ctx)).toEqual(['a'])
    const due = (storedGuard(was.ctx).pending as { atMs: number }).atMs
    was.pool.disposeBuddyGuard()
    const snapshot = { accounts: storedAccounts(was.ctx), buddyGuard: storedGuard(was.ctx) }
    vi.setSystemTime(new Date(due - 50_000))
    const ctx = createMockContext(snapshot.accounts as never)
    ctx.overwriteStored(snapshot)
    const restarted = new AccountPool(ctx as never)
    expect(restarted.getBuddyGuard().mode).toBe('passion')
    expect(restarted.getBuddyGuard().pending?.atMs).toBe(due)
    expect(enabledIds(ctx)).toEqual(['a'])
    vi.advanceTimersByTime(49_999)
    await vi.advanceTimersByTimeAsync(0)
    expect(enabledIds(ctx)).toEqual(['a'])
    vi.advanceTimersByTime(2)
    await vi.advanceTimersByTimeAsync(0)
    expect(enabledIds(ctx)).toEqual(['a', 'b'])
    restarted.disposeBuddyGuard()
  })
})

describe('buddy 账号守护：等待者与取消', () => {
  it('waitReady 在间隙中挂起，到点自动启用后唤醒；带 abortSignal 可在间隙中立刻取消（不影响后台轮换）', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2027-01-01T04:00:00Z'))
    const { ctx, pool, guard } = await setup([buddy('a', { enabled: true, rotatable: true }), buddy('b', { rotatable: true }), buddy('c', { rotatable: true })])
    await guard.setMode('conservative')
    const failure = pool.reportBuddyFailure({ accountId: 'a', modelId: 'hy4.1-flash', status: 429, body: '{"code":14018,"msg":"Credits exhausted."}', modelIsFree: true })
    await vi.advanceTimersByTimeAsync(0)
    expect(enabledIds(ctx)).toEqual([])
    let woke = false
    const waiting = guard.waitReady().then(() => { woke = true })
    const controller = new AbortController()
    const aborted = guard.waitReady(controller.signal)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(woke).toBe(false)
    controller.abort()
    await expect(aborted).rejects.toMatchObject({ name: 'AbortError' })
    expect(woke).toBe(false) // 另一个等待者不受影响
    expect(enabledIds(ctx)).toEqual([])
    await vi.advanceTimersByTimeAsync(50_000)
    await waiting
    expect(woke).toBe(true)
    expect(enabledIds(ctx)).toEqual(['b'])
    expect((await failure).kind).toBe('retry')
    // 已有启用账号后 waitReady 立即返回（即便 aborted 之外的正常情况）
    await expect(guard.waitReady()).resolves.toBeUndefined()
  })

  it('已取消的 signal 调用 waitReady 立刻拒绝，不发任何状态变更', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2027-01-01T04:00:00Z'))
    const { ctx, pool, guard } = await setup([buddy('a', { enabled: false, rotatable: true }), buddy('b', { rotatable: true })])
    // 激情模式从 0 补两格：第一格立即启用 a，第二格 60s 后。先让 a 被轮换掉进入纯间隙。
    await guard.setMode('passion')
    expect(enabledIds(ctx)).toEqual(['a'])
    const p = pool.reportBuddyFailure({ accountId: 'a', modelId: 'm', status: 429, body: '{"code":14018,"msg":"额度已用尽"}', modelIsFree: true })
    await vi.advanceTimersByTimeAsync(0)
    expect(enabledIds(ctx)).toEqual([])
    void p
    const controller = new AbortController()
    controller.abort()
    const before = JSON.stringify(pool.getBuddyGuard())
    // 注意：reportBuddyFailure 的“调用方”在上面 await 时已经挂起并会等待；这里它返回的 promise 尚未解决
    await expect(guard.waitReady(controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(JSON.stringify(pool.getBuddyGuard())).toBe(before)
    pool.disposeBuddyGuard()
  })

  it('dispose 后等待者被唤醒且不再排定时器', async () => {
    vi.useFakeTimers()
    const { pool, guard } = await setup([buddy('a', { enabled: true, rotatable: true }), buddy('b', { rotatable: true })])
    await guard.setMode('conservative')
    const failure = pool.reportBuddyFailure({ accountId: 'a', modelId: 'm', status: 429, body: '{"code":14018,"msg":"额度已用尽"}', modelIsFree: true })
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.getTimerCount()).toBeGreaterThan(0)
    pool.disposeBuddyGuard()
    expect(vi.getTimerCount()).toBe(0)
    const outcome = await failure
    expect(outcome.kind).toBe('exhausted')
  })
})

describe('buddy 账号守护：风控锁定', () => {
  const riskBodies: Array<[string, number, string]> = [
    ['频率限流 6004', 400, '{"code":6004,"msg":"usage exceeds frequency limit, reset at 2099-01-01 00:00:00 UTC+8"}'],
    ['通用 429', 429, '{"code":14002,"msg":"rate limited"}'],
    ['模型饱和 14003', 429, '{"code":14003,"msg":"模型繁忙，请稍后重试"}'],
    ['封禁 11140', 403, '{"code":11140,"msg":"账号存在异常行为，已被限制使用"}'],
    ['渠道校验 11128', 400, '{"code":11128,"msg":"conversation id missing"}'],
    ['空体 429', 429, ''],
  ]
  for (const [name, status, body] of riskBodies) {
    it(`${name} ⇒ 立即停用全部账号并落盘锁定，连免费模型也不轮换`, async () => {
      const { ctx, pool, guard } = await setup([buddy('a', { enabled: true, rotatable: true }), buddy('b', { enabled: true, rotatable: true }), { ...buddy('w', { enabled: true }), provider: 'workbuddy' }])
      await guard.setMode('passion')
      const outcome = await pool.reportBuddyFailure({ accountId: 'a', modelId: 'hy4.1-flash', status, body, modelIsFree: true })
      expect(outcome.kind).toBe('locked')
      expect(enabledIds(ctx)).toEqual(['w'])
      expect(storedGuard(ctx).riskLock).toMatchObject({ accountId: 'a', model: 'hy4.1-flash' })
      expect(storedGuard(ctx).pending).toBeUndefined()
    })
  }

  it('付费（非免费）模型的额度耗尽按风险锁定，不轮换', async () => {
    const { ctx, pool, guard } = await setup([buddy('a', { enabled: true, rotatable: true }), buddy('b', { rotatable: true })])
    await guard.setMode('conservative')
    const outcome = await pool.reportBuddyFailure({ accountId: 'a', modelId: 'deepseek-v4.1-flash', status: 429, body: '{"code":14018,"msg":"Credits exhausted."}', modelIsFree: false })
    expect(outcome.kind).toBe('locked')
    expect(enabledIds(ctx)).toEqual([])
  })

  it('锁定后拒绝手动启用（单个/批量），不自动解锁；解除锁定只清锁不自动启用', async () => {
    vi.useFakeTimers()
    const { ctx, pool, guard } = await setup([buddy('a', { enabled: true, rotatable: true }), buddy('b', { rotatable: true })])
    await guard.setMode('conservative')
    await pool.reportBuddyFailure({ accountId: 'a', modelId: 'hy4.1-flash', status: 429, body: '{"code":6004,"msg":"频率限制"}', modelIsFree: true })
    await expect(pool.updateAccount('b', { enabled: true })).rejects.toThrow(/风控锁定/)
    await expect(pool.setAccountsEnabled('buddy', true)).rejects.toThrow(/风控锁定/)
    await vi.advanceTimersByTimeAsync(24 * 3600_000)
    expect(pool.getBuddyGuard().riskLock).not.toBeNull()
    expect(enabledIds(ctx)).toEqual([])
    const view = await guard.unlockRisk()
    expect(view.riskLock).toBeNull()
    expect(enabledIds(ctx)).toEqual([])
    expect(view.pending).toBeNull()
    // 解锁后：不再是「锁定」，但仍必须遵循模式上限（手动启用 b 允许 1/1）
    await pool.updateAccount('b', { enabled: true })
    expect(enabledIds(ctx)).toEqual(['b'])
  })

  it('锁定状态在其它写入（手动关闭/改间隔）后仍保留；关闭守护不能绕过锁定', async () => {
    const { ctx, pool, guard } = await setup([buddy('a', { enabled: true }), buddy('b')])
    await guard.setMode('conservative')
    await pool.reportBuddyFailure({ accountId: 'a', modelId: 'hy4.1-flash', status: 429, body: '{"code":14003,"msg":"模型繁忙"}', modelIsFree: true })
    await guard.setMode('off')
    expect(storedGuard(ctx).riskLock).toBeTruthy()
    await guard.setGapMs(30_000)
    expect(storedGuard(ctx).riskLock).toBeTruthy()
    await expect(pool.updateAccount('b', { enabled: true })).rejects.toThrow(/风控锁定/)
  })

  it('并发信号幂等：只停用一次全部账号', async () => {
    const { ctx, pool, guard } = await setup([buddy('a', { enabled: true })])
    await guard.setMode('conservative')
    const results = await Promise.all([
      pool.reportBuddyFailure({ accountId: 'a', modelId: 'm', status: 429, body: '{"code":6004,"msg":"频率限制"}', modelIsFree: true }),
      pool.reportBuddyFailure({ accountId: 'a', modelId: 'm', status: 429, body: '{"code":6004,"msg":"频率限制"}', modelIsFree: true }),
    ])
    expect(results.map((r) => r.kind)).toEqual(['locked', 'locked'])
    expect(enabledIds(ctx)).toEqual([])
    expect(ctx.replacePayloads.length).toBeLessThan(12)
  })
})
