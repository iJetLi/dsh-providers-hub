import { afterEach, describe, expect, it, vi } from 'vitest'
import { AccountPool } from '../../src/account-pool.js'
import { BUDDY_GUARD_DEFAULT_GAP_MS, type BuddyGuardHandle, type BuddyGuardView } from '../../src/buddy-account-guard.js'
import { JET_HUB_API_PATH, registerJetHubRpc } from '../../src/jet-hub-rpc.js'
import { createMockContext } from './_support/account-pool-mock.js'

type Handler = (request: Request) => Promise<Response>

function buddy(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, provider: 'buddy', nickname: id, enabled: false, credentialRef: `REF_${id}`, createdAt: 1, refreshable: true, ...over }
}

async function boot(initial: Record<string, unknown>[]) {
  const ctxMock = createMockContext(initial as never)
  const pool = new AccountPool(ctxMock as never)
  let handler: Handler | undefined
  const ctx = {
    get: (key: string) => key === 'connection'
      ? { fetch: { register: (config: { path: string; fetch: Handler }) => { if (config.path === JET_HUB_API_PATH) handler = config.fetch } } }
      : undefined,
    inject: (_deps: string[], callback: (ctx: unknown) => void) => { callback(ctx) },
    logger: { warn: () => {}, info: () => {} },
    credentials: { resolve: async () => undefined, set: async () => {}, unset: async () => {} },
    // provider.setEnabled(false) 的关闭分支会读一次模型目录（只读本地桩，不联网）；
    // 有 llm 服务且返回空目录 ⇒ 无 remoteError/notReady ⇒ 走「关闭全部账号」路径。
    llm: { listModels: async () => [] },
  }
  registerJetHubRpc(ctx as never, pool as never, {} as never, undefined, pool.buddyGuard as BuddyGuardHandle)
  if (handler === undefined) throw new Error('endpoint handler was not registered')
  const call = async (method: string, payload: unknown = {}): Promise<{ ok: boolean; value?: Record<string, unknown>; error?: { code: string; message: string } }> => {
    const response = await handler!(new Request('http://localhost/api/jet-hub', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: 'rpc-buddy-guard', method: 'jet-hub', payload: { method, payload } }),
    }))
    const body = await response.json() as { result: { ok: boolean; value?: Record<string, unknown>; error?: { code: string; message: string } } }
    return body.result
  }
  const accounts = async (provider = 'buddy'): Promise<Array<Record<string, unknown>>> => {
    const res = await call('account.list', { provider })
    expect(res.ok, JSON.stringify(res)).toBe(true)
    return (res.value?.accounts ?? []) as Array<Record<string, unknown>>
  }
  return { pool, call, accounts, ctxMock }
}

const enabledIds = (accounts: Array<Record<string, unknown>>) => accounts.filter((a) => a.enabled === true).map((a) => String(a.id))

afterEach(() => {
  vi.useRealTimers()
})

describe('buddyGuard RPC 端点（真实 AccountPool）', () => {
  it('buddyGuard.get 默认返回关闭 / 60s / 无锁 / 无待执行', async () => {
    const { pool, call } = await boot([buddy('a'), buddy('b')])
    const res = await call('buddyGuard.get')
    expect(res.ok).toBe(true)
    expect(res.value?.guard).toEqual({
      mode: 'off', gapMs: BUDDY_GUARD_DEFAULT_GAP_MS, rotatable: [], manualHold: [], riskLock: null, pending: null, lastAutoEnableAtMs: null, lastDisableAtMs: null,
    })
    pool.disposeBuddyGuard()
  })

  it('setMode 校验非法值；合法值落盘并通过 account.list 可见；切模会补位/收敛', async () => {
    vi.useFakeTimers()
    const { pool, call, accounts, ctxMock } = await boot([buddy('a', { enabled: true }), buddy('b', { rotatable: true }), buddy('c', { rotatable: true })])
    expect(await call('buddyGuard.setMode', { mode: 'turbo' })).toMatchObject({ ok: false, error: { code: 'bad-request' } })
    expect(await call('buddyGuard.setMode', {})).toMatchObject({ ok: false, error: { code: 'bad-request' } })
    const res = await call('buddyGuard.setMode', { mode: 'passion' })
    expect(res.ok).toBe(true)
    expect(res.value?.guard).toMatchObject({ mode: 'passion', gapMs: 60_000 })
    // 持久化的整文档里能看到 buddyGuard，且模式不是只存在于内存里。
    const last = ctxMock.replacePayloads[ctxMock.replacePayloads.length - 1] as unknown as { buddyGuard: { mode: string } }
    expect(last.buddyGuard.mode).toBe('passion')
    // 激情模式：a 已在；b 在第一格间隔到后自动补上。
    await vi.advanceTimersByTimeAsync(60_000)
    expect(enabledIds(await accounts())).toEqual(['a', 'b'])
    pool.disposeBuddyGuard()
  })

  it('setGapMs 拒绝非整数/越界/字符串，接受 1–600 秒内的整数毫秒并落盘', async () => {
    const { pool, call, ctxMock } = await boot([buddy('a')])
    for (const gapMs of [0, -1, 999, 600_001, 1.5, '60000', null, undefined, Number.NaN]) {
      const res = await call('buddyGuard.setGapMs', { gapMs })
      expect(res.ok, `gapMs=${String(gapMs)}`).toBe(false)
      expect(res.error?.code).toBe('bad-request')
      expect(res.error?.message).toMatch(/1–600 秒/)
    }
    for (const gapMs of [1_000, 60_000, 600_000]) {
      const res = await call('buddyGuard.setGapMs', { gapMs })
      expect(res.ok).toBe(true)
      expect(res.value?.guard).toMatchObject({ gapMs })
    }
    const last = ctxMock.replacePayloads[ctxMock.replacePayloads.length - 1] as unknown as { buddyGuard: { gapMs: number } }
    expect(last.buddyGuard.gapMs).toBe(600_000)
    pool.disposeBuddyGuard()
  })

  it('setRotatable 校验参数与账号存在性；勾选体现在 account.list 的 rotatable 布尔字段并落盘', async () => {
    const { pool, call, accounts, ctxMock } = await boot([buddy('a'), buddy('b'), { ...buddy('w'), provider: 'workbuddy' }])
    expect(await call('buddyGuard.setRotatable', { accountId: '', rotatable: true })).toMatchObject({ ok: false, error: { code: 'bad-request' } })
    expect(await call('buddyGuard.setRotatable', { accountId: 'a', rotatable: 'true' })).toMatchObject({ ok: false, error: { code: 'bad-request' } })
    expect(await call('buddyGuard.setRotatable', { accountId: 'nope', rotatable: true })).toMatchObject({ ok: false })
    expect(await call('buddyGuard.setRotatable', { accountId: 'w', rotatable: true })).toMatchObject({ ok: false })
    const res = await call('buddyGuard.setRotatable', { accountId: 'a', rotatable: true })
    expect(res).toMatchObject({ ok: true, value: { accountId: 'a', rotatable: true, guard: { rotatable: ['a'] } } })
    let list = await accounts('buddy')
    expect(list.find((a) => a.id === 'a')?.rotatable).toBe(true)
    expect(list.find((a) => a.id === 'b')?.rotatable).toBe(false)
    expect(enabledIds(list)).toEqual([])
    const stored = ctxMock.replacePayloads[ctxMock.replacePayloads.length - 1] as unknown as { accounts: Array<{ id: string; rotatable?: boolean }> }
    expect(stored.accounts.find((a) => a.id === 'a')?.rotatable).toBe(true)
    await call('buddyGuard.setRotatable', { accountId: 'a', rotatable: false })
    list = await accounts('buddy')
    expect(list.find((a) => a.id === 'a')?.rotatable).toBe(false)
    // workbuddy 列表条目没有 rotatable 字段（不渲染 / 不泄露 buddy 专属状态）
    const wb = await accounts('workbuddy')
    expect(wb[0]).not.toHaveProperty('rotatable')
    pool.disposeBuddyGuard()
  })

  it('account.update 手动启用遵守上限并返回可读错误；超限不会踢掉现有账号', async () => {
    const { pool, call, accounts } = await boot([buddy('a', { enabled: true }), buddy('b'), buddy('c')])
    await call('buddyGuard.setMode', { mode: 'conservative' })
    const res = await call('account.update', { accountId: 'b', patch: { enabled: true } })
    expect(res.ok).toBe(false)
    expect(res.error?.message).toMatch(/保守模式最多同时启用 1 个 buddy 账号/)
    expect(res.error?.message).toMatch(/已拒绝/)
    expect(enabledIds(await accounts())).toEqual(['a'])
    // 昵称等其它字段的更新照常成功。
    expect((await call('account.update', { accountId: 'b', patch: { nickname: 'renamed' } })).ok).toBe(true)
    // 先停用 a（手动关闭，不自动补位），再启用 b：允许。
    expect((await call('account.update', { accountId: 'a', patch: { enabled: false } })).ok).toBe(true)
    expect(enabledIds(await accounts())).toEqual([])
    expect((await call('account.update', { accountId: 'b', patch: { enabled: true } })).ok).toBe(true)
    expect(enabledIds(await accounts())).toEqual(['b'])
    pool.disposeBuddyGuard()
  })

  it('provider.setEnabled 对 buddy 同样经过守护：超上限拒绝、全部停用清 pending', async () => {
    const { pool, call, accounts } = await boot([buddy('a'), buddy('b'), buddy('c')])
    await call('buddyGuard.setMode', { mode: 'conservative' })
    const rejected = await call('provider.setEnabled', { provider: 'buddy', enabled: true })
    expect(rejected.ok).toBe(false)
    expect(rejected.error?.message).toMatch(/最多同时启用 1 个/)
    expect(enabledIds(await accounts())).toEqual([])
    await call('buddyGuard.setMode', { mode: 'off' })
    expect((await call('provider.setEnabled', { provider: 'buddy', enabled: true })).ok).toBe(true)
    expect(enabledIds(await accounts())).toEqual(['a', 'b', 'c'])
    await call('buddyGuard.setMode', { mode: 'passion' })
    expect((await call('provider.setEnabled', { provider: 'buddy', enabled: false })).ok).toBe(true)
    expect(enabledIds(await accounts())).toEqual([])
    expect((await call('buddyGuard.get')).value?.guard).toMatchObject({ mode: 'passion', pending: null })
    pool.disposeBuddyGuard()
  })

  it('风控锁定后 account.update / provider.setEnabled 启用被拒绝；buddyGuard.unlockRisk 只清锁；解锁后按上限手动启用', async () => {
    const { pool, call, accounts } = await boot([buddy('a', { enabled: true, rotatable: true }), buddy('b', { rotatable: true }), { ...buddy('w', { enabled: true }), provider: 'workbuddy' }])
    await call('buddyGuard.setMode', { mode: 'conservative' })
    const outcome = await pool.reportBuddyFailure({ accountId: 'a', modelId: 'hy4.1-flash', status: 429, body: '{"code":6004,"msg":"usage exceeds frequency limit"}', modelIsFree: true })
    expect(outcome.kind).toBe('locked')
    const view = await call('buddyGuard.get')
    expect(view.value?.guard).toMatchObject({ riskLock: { accountId: 'a', model: 'hy4.1-flash' }, pending: null })
    expect(String((view.value?.guard as { riskLock: { reason: string } }).riskLock.reason)).toMatch(/6004/)
    expect(enabledIds(await accounts())).toEqual([])
    expect(enabledIds(await accounts('workbuddy'))).toEqual(['w'])

    const single = await call('account.update', { accountId: 'b', patch: { enabled: true } })
    expect(single.ok).toBe(false)
    expect(single.error?.message).toMatch(/风控锁定/)
    expect(single.error?.message).toMatch(/解除风控锁定/)
    const bulk = await call('provider.setEnabled', { provider: 'buddy', enabled: true })
    expect(bulk.ok).toBe(false)
    expect(bulk.error?.message).toMatch(/风控锁定/)
    expect(enabledIds(await accounts())).toEqual([])

    const unlocked = await call('buddyGuard.unlockRisk')
    expect(unlocked.ok).toBe(true)
    expect(unlocked.value?.guard).toMatchObject({ riskLock: null, pending: null })
    // 解锁不自动启用任何账号
    expect(enabledIds(await accounts())).toEqual([])
    // 解锁后手动启用 b：模式仍生效（1/1）
    expect((await call('account.update', { accountId: 'b', patch: { enabled: true } })).ok).toBe(true)
    expect(enabledIds(await accounts())).toEqual(['b'])
    expect((await call('account.update', { accountId: 'a', patch: { enabled: true } })).ok).toBe(false)
    pool.disposeBuddyGuard()
  })

  it('workbuddy 渠道完全不暴露/不新增守护端点语义：buddyGuard.get 的视图只统计 buddy 账号', async () => {
    const { pool, call } = await boot([{ ...buddy('w1', { enabled: true, rotatable: true }), provider: 'workbuddy' }, buddy('b')])
    const res = await call('buddyGuard.get')
    expect(res.value?.guard).toMatchObject({ mode: 'off', rotatable: [], riskLock: null })
    pool.disposeBuddyGuard()
  })
})

describe('buddyGuard RPC：注入替身句柄（校验与透传）', () => {
  it('只通过第 5 参与 pool.buddyGuard 取句柄；所有写方法都把参数原样交给句柄并用其返回值回复', async () => {
    const calls: Array<[string, unknown]> = []
    let view: BuddyGuardView = { mode: 'off', gapMs: 60_000, rotatable: [], manualHold: [], riskLock: null, pending: null, lastAutoEnableAtMs: null, lastDisableAtMs: null }
    const handle: BuddyGuardHandle = {
      view: () => view,
      setMode: async (mode) => { calls.push(['setMode', mode]); view = { ...view, mode }; return view },
      setGapMs: async (gapMs) => { calls.push(['setGapMs', gapMs]); view = { ...view, gapMs }; return view },
      setRotatable: async (accountId, rotatable) => { calls.push(['setRotatable', [accountId, rotatable]]); return view },
      unlockRisk: async () => { calls.push(['unlockRisk', undefined]); view = { ...view, riskLock: null }; return view },
    } as unknown as BuddyGuardHandle
    let handler: Handler | undefined
    const ctx = {
      get: (key: string) => key === 'connection'
        ? { fetch: { register: (config: { path: string; fetch: Handler }) => { if (config.path === JET_HUB_API_PATH) handler = config.fetch } } }
        : undefined,
      inject: (_deps: string[], callback: (ctx: unknown) => void) => { callback(ctx) },
      logger: { warn: () => {}, info: () => {} },
      credentials: { resolve: async () => undefined, set: async () => {}, unset: async () => {} },
    }
    registerJetHubRpc(ctx as never, {} as never, {} as never, undefined, handle)
    if (handler === undefined) throw new Error('endpoint handler was not registered')
    const call = async (method: string, payload: unknown = {}) => {
      const response = await handler!(new Request('http://localhost/api/jet-hub', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: 'rpc-buddy-guard-stub', method: 'jet-hub', payload: { method, payload } }),
      }))
      return (await response.json() as { result: { ok: boolean; value?: Record<string, unknown>; error?: { message: string } } }).result
    }
    expect(await call('buddyGuard.get')).toMatchObject({ ok: true, value: { guard: { mode: 'off' } } })
    expect(await call('buddyGuard.setMode', { mode: 'passion' })).toMatchObject({ ok: true, value: { guard: { mode: 'passion' } } })
    expect(await call('buddyGuard.setGapMs', { gapMs: 30_000 })).toMatchObject({ ok: true, value: { guard: { gapMs: 30_000 } } })
    expect(await call('buddyGuard.setRotatable', { accountId: 'acct-x', rotatable: true }))
      .toMatchObject({ ok: true, value: { accountId: 'acct-x', rotatable: true } })
    expect(await call('buddyGuard.unlockRisk')).toMatchObject({ ok: true, value: { guard: { riskLock: null } } })
    expect(calls).toEqual([['setMode', 'passion'], ['setGapMs', 30_000], ['setRotatable', ['acct-x', true]], ['unlockRisk', undefined]])
  })
})
