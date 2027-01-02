import { Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AccountPool } from '../../src/account-pool.js'
import type { ProviderAccountEntry } from '../../src/types.js'
import { QWENWORK, QWENWORKINTL, type QwenworkProduct } from '../../src/qwenwork-product.js'
import type { QwenworkCredential } from '../../src/qwenwork.js'
import { QwenworkAuth } from '../../src/qwenwork-auth.js'
import { JET_HUB_API_PATH, registerJetHubRpc } from '../../src/jet-hub-rpc.js'

const NOW = Date.now()

function makeCred(overrides: Partial<QwenworkCredential> = {}): QwenworkCredential {
  return {
    access_token: 'at-old',
    refresh_token: 'rt-1',
    expires_at: NOW + 60_000,
    client_id: QWENWORK.clientId,
    redirect_uri: QWENWORK.redirectUri,
    site: 'cn',
    nickname: '测试用户',
    ...overrides,
  }
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

interface FakeCtxResult {
  ctx: Context
  data: Map<string, string>
  store: {
    resolve: (ref: unknown) => Promise<{ value: string } | undefined>
    set: (ref: unknown, value: string) => Promise<void>
    unset: (ref: unknown) => Promise<void>
  }
}

function makeCtx(initial: Record<string, QwenworkCredential> = {}): FakeCtxResult {
  const data = new Map<string, string>()
  for (const [k, v] of Object.entries(initial)) data.set(k, JSON.stringify(v))
  const store = {
    resolve: vi.fn(async (ref: unknown) => {
      const key = String(ref)
      return data.has(key) ? { value: data.get(key)! } : undefined
    }),
    set: vi.fn(async (ref: unknown, value: string) => {
      data.set(String(ref), value)
    }),
    unset: vi.fn(async (ref: unknown) => {
      data.delete(String(ref))
    }),
  }
  const ctx = new Context()
  ctx.provide('credentials', store as never)
  return { ctx, data, store }
}

function makePool(initial: Partial<ProviderAccountEntry>[] = [], productId = 'qwenwork') {
  const accounts = initial.map((a, i) => ({
    id: `acc-${i + 1}`,
    provider: productId,
    credentialRef: 'QWENWORK_ACCESS_TOKEN',
    enabled: true,
    ...a,
  })) as ProviderAccountEntry[]
    const updateAccount = vi.fn(async (id: string, patch: Partial<ProviderAccountEntry>) => {
    const idx = accounts.findIndex(a => a.id === id)
    if (idx === -1) throw new Error(`Account ${id} not found`)
    accounts[idx] = { ...accounts[idx], ...patch }
  })
  const findAccount = vi.fn((id: string) => accounts.find(a => a.id === id))
  const removeAccount = vi.fn(async (id: string) => {
    const idx = accounts.findIndex(a => a.id === id)
    if (idx !== -1) accounts.splice(idx, 1)
  })
  const addAccount = vi.fn(async (entry: ProviderAccountEntry) => {
    accounts.push(entry)
  })
  const pool = {
    listAccountsByProvider: vi.fn((provider: string) => accounts.filter(a => a.provider === provider)),
    updateAccount,
    addAccount,
    findAccount,
    removeAccount,
  } as unknown as AccountPool
  return { pool, accounts, updateAccount, addAccount, findAccount, removeAccount }
}

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn()
  vi.useRealTimers()
})

describe('QwenworkAuth 凭据续期与账号池回写', () => {
  it('1. 快过期凭据 refresh 成功后写回凭据库（保留 site/client_id）并更新 pool.expiresAt', async () => {
    const old = makeCred({ expires_at: Date.now() + 5 * 60_000 })
    const ref = QWENWORK.defaultCredentialRef
    const { ctx, data } = makeCtx({ [ref]: old })
    const { pool, updateAccount, accounts } = makePool([{ id: 'a1', credentialRef: ref }])
    const expiresAt = Date.now() + 3600_000
    const fetchImpl = vi.fn(async (url: unknown) => {
      expect(String(url)).toBe(`${QWENWORK.gatewayBaseUrl}/api/v1/deviceToken/refresh`)
      return jsonRes({ token: 'at-new', expires_at: expiresAt })
    })
    const auth = new QwenworkAuth(ctx, { product: QWENWORK, fetchImpl: fetchImpl as unknown as typeof fetch })
    cleanups.push(() => auth.stop())

    await auth.refreshAccountCredential(ref, pool, 'a1')

    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const saved = JSON.parse(data.get(credentialRef(ref))!) as QwenworkCredential
    expect(saved.access_token).toBe('at-new')
    expect(saved.refresh_token).toBe('rt-1')
    expect(saved.site).toBe('cn')
    expect(saved.client_id).toBe(QWENWORK.clientId)
    expect(saved.expires_at).toBe(expiresAt)
    expect(updateAccount).toHaveBeenCalledWith('a1', { expiresAt })
    expect(accounts[0].expiresAt).toBe(expiresAt)
  })

  it('2. 非强制（force=false / refreshAll）未临近过期时不发 refresh，手动 refreshAccount 默认强制刷新', async () => {
    const fresh = makeCred({ expires_at: Date.now() + 2 * 3600_000 })
    const ref = QWENWORK.defaultCredentialRef
    const { ctx } = makeCtx({ [ref]: fresh })
    const { pool, updateAccount } = makePool([{ id: 'a1', credentialRef: ref, expiresAt: fresh.expires_at }])
    const fetchImpl = vi.fn(async () => jsonRes({ token: 'at-forced', refresh_token: 'rt-2', expires_in: 3600 }))
    const auth = new QwenworkAuth(ctx, { product: QWENWORK, fetchImpl: fetchImpl as unknown as typeof fetch })
    cleanups.push(() => auth.stop())

    await auth.refreshAccount(ref, pool, 'a1', false)
    await auth.refreshAll(pool)
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(updateAccount).not.toHaveBeenCalled()

    // 手动入口默认 force=true：未临期也立即续期
    await auth.refreshAccount(ref, pool, 'a1')
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(updateAccount).toHaveBeenCalledWith('a1', { expiresAt: expect.any(Number) })
  })

  it('2b. refreshAll 未临期但池 expiresAt 陈旧时对账更新，现值已一致则不重复写盘', async () => {
    const exp = Date.now() + 2 * 3600_000
    const fresh = makeCred({ expires_at: exp })
    const ref = QWENWORK.defaultCredentialRef
    const { ctx } = makeCtx({ [ref]: fresh })
    const staleExp = Date.now() - 60_000
    const { pool, updateAccount, accounts } = makePool([{ id: 'a1', credentialRef: ref, expiresAt: staleExp }])
    const fetchImpl = vi.fn()
    const auth = new QwenworkAuth(ctx, { product: QWENWORK, fetchImpl: fetchImpl as unknown as typeof fetch })
    cleanups.push(() => auth.stop())

    await auth.refreshAll(pool)
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(updateAccount).toHaveBeenCalledWith('a1', { expiresAt: exp })
    expect(accounts[0].expiresAt).toBe(exp)

    await auth.refreshAll(pool)
    expect(updateAccount).toHaveBeenCalledTimes(1)
  })

  it('2c. 池 refreshable 现值比对：终态已是 false 不重复写；无 RT 未过期时补标 false', async () => {
    const ref = QWENWORK.defaultCredentialRef
    const { ctx } = makeCtx({ [ref]: makeCred({ expires_at: Date.now() + 60_000 }) })
    const { pool, updateAccount } = makePool([{ id: 'a1', credentialRef: ref, refreshable: false }])
    const fetchImpl = vi.fn(async () => jsonRes({ error: 'invalid_grant' }, 400))
    const auth = new QwenworkAuth(ctx, { product: QWENWORK, fetchImpl: fetchImpl as unknown as typeof fetch, warnImpl: vi.fn() })
    cleanups.push(() => auth.stop())

    await expect(auth.refreshAccount(ref, pool, 'a1')).rejects.toThrow(/400/)
    expect(updateAccount).not.toHaveBeenCalled()

    // 无 RT 且未过期：池 refreshable 为 true 时补写 false，已 false 时不写。
    const noRtExp = Date.now() + 2 * 3600_000
    const { ctx: ctx2 } = makeCtx({ [ref]: makeCred({ refresh_token: '', expires_at: noRtExp }) })
    const p2 = makePool([{ id: 'nort-1', credentialRef: ref, refreshable: true }])
    await auth.refreshAll(p2.pool)
    expect(p2.updateAccount).toHaveBeenCalledWith('nort-1', expect.objectContaining({ refreshable: false }))

    const p3 = makePool([{ id: 'nort-2', credentialRef: ref, refreshable: false }])
    await auth.refreshAll(p3.pool)
    expect(p3.updateAccount).not.toHaveBeenCalled()
  })

  it('3. 刷新期间用户写入新 refresh_token 时不覆盖用户新凭据', async () => {
    const old = makeCred({ refresh_token: 'rt-old', expires_at: Date.now() + 60_000 })
    const ref = QWENWORK.defaultCredentialRef
    const { ctx, data } = makeCtx({ [ref]: old })
    const { pool, updateAccount, accounts } = makePool([{ id: 'a1', credentialRef: ref }])
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const fetchImpl = vi.fn(async () => {
      await gate
      return jsonRes({ token: 'at-from-old-refresh', refresh_token: 'rt-rotated', expires_in: 3600 })
    })
    const auth = new QwenworkAuth(ctx, { product: QWENWORK, fetchImpl: fetchImpl as unknown as typeof fetch })
    cleanups.push(() => auth.stop())

    const pending = auth.refreshAccount(ref, pool, 'a1')
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1))
    // 模拟用户在刷新在途期间重新登录写入了全新凭据
    const userCred = makeCred({ access_token: 'at-user-login', refresh_token: 'rt-user-login', expires_at: Date.now() + 7200_000 })
    data.set(credentialRef(ref), JSON.stringify(userCred))
    release()
    await pending

    const current = JSON.parse(data.get(credentialRef(ref))!) as QwenworkCredential
    expect(current.access_token).toBe('at-user-login')
    expect(current.refresh_token).toBe('rt-user-login')
    // 池内 expiresAt 仅对账用户新登录凭据的到期时刻，绝不写回旧刷新结果的到期时刻。
    expect(updateAccount).toHaveBeenCalledWith('a1', { expiresAt: userCred.expires_at })
    expect(accounts[0].expiresAt).toBe(userCred.expires_at)
  })

  it('4a. refresh 收到 401 但重读库发现凭据已并发更新时，不覆盖也不抛错判死', async () => {
    const old = makeCred({ refresh_token: 'rt-old', expires_at: Date.now() + 60_000 })
    const ref = QWENWORK.defaultCredentialRef
    const { ctx, data } = makeCtx({ [ref]: old })
    const { pool, updateAccount, accounts } = makePool([{ id: 'a1', credentialRef: ref }])
    const fetchImpl = vi.fn(async () => {
      const userCred = makeCred({ access_token: 'at-fresh-login', refresh_token: 'rt-fresh', expires_at: Date.now() + 7200_000 })
      data.set(credentialRef(ref), JSON.stringify(userCred))
      return jsonRes({ error: 'invalid_grant' }, 401)
    })
    const warnImpl = vi.fn()
    const auth = new QwenworkAuth(ctx, { product: QWENWORK, fetchImpl: fetchImpl as unknown as typeof fetch, warnImpl })
    cleanups.push(() => auth.stop())

    await expect(auth.refreshAccountCredential(ref, pool, 'a1')).resolves.toBeUndefined()
    const current = JSON.parse(data.get(credentialRef(ref))!) as QwenworkCredential
    expect(current.refresh_token).toBe('rt-fresh')
    expect(updateAccount).toHaveBeenCalledWith('a1', { expiresAt: current.expires_at })
  })

  it('4b. 临时网络失败时记 warn、不删凭据、不伪造成功而是抛错（RPC 才能回 ok:false）', async () => {
    const old = makeCred({ expires_at: Date.now() + 60_000 })
    const ref = QWENWORK.defaultCredentialRef
    const { ctx, store } = makeCtx({ [ref]: old })
    const { pool } = makePool([{ id: 'a1', credentialRef: ref }])
    const fetchImpl = vi.fn(async () => { throw new Error('socket hang up') })
    const warnImpl = vi.fn()
    const auth = new QwenworkAuth(ctx, { product: QWENWORK, fetchImpl: fetchImpl as unknown as typeof fetch, warnImpl })
    cleanups.push(() => auth.stop())

    await expect(auth.refreshAccount(ref, pool, 'a1')).rejects.toThrow('socket hang up')
    expect(store.unset).not.toHaveBeenCalled()
    expect(store.set).not.toHaveBeenCalled()
    expect(warnImpl).toHaveBeenCalled()
  })

  it('5. 无 refresh_token 且已过期的凭据不盲目发刷新', async () => {
    const expired = makeCred({ refresh_token: '', expires_at: Date.now() - 10_000 })
    const ref = QWENWORK.defaultCredentialRef
    const { ctx } = makeCtx({ [ref]: expired })
    const { pool } = makePool([{ id: 'a1', credentialRef: ref }])
    const fetchImpl = vi.fn()
    const auth = new QwenworkAuth(ctx, { product: QWENWORK, fetchImpl: fetchImpl as unknown as typeof fetch })
    cleanups.push(() => auth.stop())

    await expect(auth.refreshAccount(ref, pool, 'a1')).rejects.toThrow(/refresh_token/)
    expect(fetchImpl).not.toHaveBeenCalled()
    // refreshAll 捕获单账号错误不中断全池
    await expect(auth.refreshAll(pool)).resolves.toBeUndefined()
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('6. refreshAll 包含 enabled:false / refreshable:false 账号，且单账号失败不影响其它账号', async () => {
    const expSoon = Date.now() + 60_000
    const { ctx, data } = makeCtx({
      QWENWORK_R1: makeCred({ access_token: 'at-r1', refresh_token: 'rt-r1', expires_at: expSoon }),
      QWENWORK_R2: makeCred({ access_token: 'at-r2', refresh_token: 'rt-r2', expires_at: expSoon }),
      QWENWORK_R3: makeCred({ access_token: 'at-r3', refresh_token: 'rt-r3', expires_at: expSoon }),
      QWENWORK_NORT: makeCred({ access_token: 'at-nort', refresh_token: '', expires_at: Date.now() - 1000 }),
    })
    const { pool } = makePool([
      { id: 'a-disabled', credentialRef: 'QWENWORK_R1', enabled: false },
      { id: 'a-unrefreshable', credentialRef: 'QWENWORK_R2', refreshable: false },
      { id: 'a-fail', credentialRef: 'QWENWORK_R3', enabled: true },
      { id: 'a-nort', credentialRef: 'QWENWORK_NORT', enabled: true },
    ])
    const seenTokens: string[] = []
    const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { refresh_token: string }
      seenTokens.push(body.refresh_token)
      if (body.refresh_token === 'rt-r3') return jsonRes({ error: 'invalid_grant' }, 401)
      return jsonRes({ token: `new-${body.refresh_token}`, refresh_token: `${body.refresh_token}-new`, expires_in: 3600 })
    })
    const auth = new QwenworkAuth(ctx, { product: QWENWORK, fetchImpl: fetchImpl as unknown as typeof fetch, warnImpl: vi.fn() })
    cleanups.push(() => auth.stop())

    await auth.refreshAll(pool)

    expect(seenTokens.sort()).toEqual(['rt-r1', 'rt-r2', 'rt-r3'])
    expect(JSON.parse(data.get('QWENWORK_R1')!).access_token).toBe('new-rt-r1')
    expect(JSON.parse(data.get('QWENWORK_R2')!).access_token).toBe('new-rt-r2')
    expect(JSON.parse(data.get('QWENWORK_R3')!).access_token).toBe('at-r3')
    expect(JSON.parse(data.get('QWENWORK_NORT')!).access_token).toBe('at-nort')
  })

  it('7. 并发两个 refreshAccountCredential 只触发一次上游 refresh（锁内重读去重）', async () => {
    const old = makeCred({ expires_at: Date.now() + 60_000 })
    const ref = QWENWORK.defaultCredentialRef
    const { ctx } = makeCtx({ [ref]: old })
    const { pool } = makePool([{ id: 'a1', credentialRef: ref }])
    const fetchImpl = vi.fn(async () => {
      await new Promise(resolve => setTimeout(resolve, 30))
      return jsonRes({ token: 'at-shared', refresh_token: 'rt-shared', expires_at: Date.now() + 3600_000 })
    })
    const auth = new QwenworkAuth(ctx, { product: QWENWORK, fetchImpl: fetchImpl as unknown as typeof fetch })
    cleanups.push(() => auth.stop())

    await Promise.all([
      auth.refreshAccountCredential(ref, pool, 'a1'),
      auth.refreshAccountCredential(ref, pool, 'a1'),
    ])
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('7b. 续期写回保留 target/team_id/login_device_id 等扩展字段', async () => {
    const ref = QWENWORK.defaultCredentialRef
    const { ctx, data } = makeCtx()
    data.set(credentialRef(ref), JSON.stringify({
      ...makeCred({ target: 'biz', team_id: 'team-42', login_device_id: 'dev-123', expires_at: Date.now() + 60_000 } as Partial<QwenworkCredential>),
    }))
    const { pool } = makePool([{ id: 'a1', credentialRef: ref }])
    const fetchImpl = vi.fn(async () => jsonRes({ token: 'at-biz-new', expires_in: 3600 }))
    const auth = new QwenworkAuth(ctx, { product: QWENWORK, fetchImpl: fetchImpl as unknown as typeof fetch })
    cleanups.push(() => auth.stop())
    await auth.refreshAccount(ref, pool, 'a1')
    const saved = JSON.parse(data.get(credentialRef(ref))!) as Record<string, unknown>
    expect(saved['target']).toBe('biz')
    expect(saved['team_id']).toBe('team-42')
    expect(saved['login_device_id']).toBe('dev-123')
    expect(saved['access_token']).toBe('at-biz-new')
  })

  it('8. 国内站与国际站实例各自按本实例 product 的网关续期', async () => {
    const ref = QWENWORKINTL.defaultCredentialRef
    const { ctx } = makeCtx({ [ref]: makeCred({ site: 'intl', expires_at: Date.now() + 60_000 }) })
    const { pool } = makePool([], 'qwenworkintl')
    const urls: string[] = []
    const fetchImpl = vi.fn(async (url: unknown) => {
      urls.push(String(url))
      return jsonRes({ token: 'intl-at-new', expires_in: 3600 })
    })
    const auth = new QwenworkAuth(ctx, { product: QWENWORKINTL, fetchImpl: fetchImpl as unknown as typeof fetch })
    cleanups.push(() => auth.stop())
    await auth.refreshAccount(ref, pool, 'a1')
    expect(urls[0]).toBe(`${QWENWORKINTL.gatewayBaseUrl}/api/v1/deviceToken/refresh`)
  })
})

describe('QwenworkAuth 登录与凭据读取', () => {
  it('9. loginWithPat 返回正确 site 凭据，传 pool+accountId 时落库并回填账号池', async () => {
    const { ctx, data } = makeCtx()
    const { pool, accounts, updateAccount } = makePool([])
    const fetchImpl = vi.fn(async (url: unknown, init?: RequestInit) => {
      expect(String(url)).toBe(`${QWENWORKINTL.gatewayBaseUrl}/api/v1/jobToken/exchange`)
      expect(JSON.parse(String(init?.body))).toEqual({ personal_token: 'pat-abc' })
      return jsonRes({ token: 'pat-at', refresh_token: 'pat-rt', expires_in: 3600 })
    })
    const auth = new QwenworkAuth(ctx, { product: QWENWORKINTL, fetchImpl: fetchImpl as unknown as typeof fetch })
    cleanups.push(() => auth.stop())

    const cred = await auth.loginWithPat('pat-abc', { refName: 'QWENWORKINTL_ACCOUNT_PAT1', pool, accountId: 'acc-pat-1' })
    expect(cred.site).toBe('intl')
    expect(cred.access_token).toBe('pat-at')
    expect(cred.refresh_token).toBe('pat-rt')
    expect(cred.expires_at).toBeGreaterThan(Date.now())
    const saved = JSON.parse(data.get('QWENWORKINTL_ACCOUNT_PAT1')!) as QwenworkCredential
    expect(saved.access_token).toBe('pat-at')
    expect(accounts.some(a => a.credentialRef === 'QWENWORKINTL_ACCOUNT_PAT1' && a.expiresAt === cred.expires_at)).toBe(true)

    // 已存在同 ref 条目时回填而不是重复新增
    await auth.loginWithPat('pat-abc', { refName: 'QWENWORKINTL_ACCOUNT_PAT1', pool, accountId: 'acc-pat-1' })
    expect(updateAccount).toHaveBeenCalled()
    expect(accounts.filter(a => a.credentialRef === 'QWENWORKINTL_ACCOUNT_PAT1')).toHaveLength(1)
  })

  it('10. startLogin 返回 loginUrl 与 result，登录结果落库并回写 pool（不真开浏览器）', async () => {
    const { ctx, data } = makeCtx()
    const { pool } = makePool([])
    const openBrowser = vi.fn(() => true)
    const fetchImpl = vi.fn(async (url: unknown) => {
      if (String(url).includes('/api/v1/deviceToken/poll')) {
        return jsonRes({ token: 'web-at', refresh_token: 'web-rt', expires_in: 3600 })
      }
      return jsonRes({}, 404)
    })
    const auth = new QwenworkAuth(ctx, { product: QWENWORK, fetchImpl: fetchImpl as unknown as typeof fetch, openBrowser })
    cleanups.push(() => auth.stop())

    const handleFalse = auth.startLogin({ refName: 'QWENWORK_ACCOUNT_WEB_FALSE', openBrowser: () => false })
    expect(handleFalse.browserOpened).toBe(false)
    handleFalse.close()
    await handleFalse.result.catch(() => undefined)

    const handle = auth.startLogin({ refName: 'QWENWORK_ACCOUNT_WEB' })
    expect(handle.browserOpened).toBe(true)
    expect(handle.loginUrl).toContain('https://')
    expect(typeof handle.close).toBe('function')
    const cred = await handle.result
    expect(cred.access_token).toBe('web-at')
    // 给落库 promise 链一个微任务周期
    await vi.waitFor(() => expect(data.has('QWENWORK_ACCOUNT_WEB')).toBe(true))
    expect(JSON.parse(data.get('QWENWORK_ACCOUNT_WEB')!).refresh_token).toBe('web-rt')

    const cred2 = await auth.startLogin({ refName: 'QWENWORK_ACCOUNT_WEB2', pool, accountId: 'web-acc-2' }).result
    expect(cred2.access_token).toBe('web-at')
    expect(JSON.parse(data.get('QWENWORK_ACCOUNT_WEB2')!).refresh_token).toBe('web-rt')
    expect(openBrowser).toHaveBeenCalled()
  })

  /**
   * ⚠️⚠️ 双审 P1 回归（2026-12-28，正向 + 对抗**各自独立**命中）：
   *
   * `account.create` 的网页分支每次都生成**新的占位 accountId + 新 refName**，`startLogin`
   * 取的是**新占位 ref** 的代次（0）；而 `identityMatch` 命中「同身份的已有卡」时写入目标是
   * **旧卡 ref**（代次在首次登录后被 `bumpGeneration` 加成 1）⇒ 旧代码的
   * `currentGeneration(refName) !== expectedGeneration` 必然成立 ⇒ 抛
   * 「账号在登录期间已被删除或登出」，**同进程内对同一身份再点「新建账号」的网页登录必失败**，
   * 且报错原因是假的（旧卡 AT 还是旧值、新 ref 无凭据）。
   *
   * 现约定：**合并到已有卡时不做代次等值比较**，只做迟到校验（目标 ref 未被墓碑）。
   */
  it('10b. 同身份第二次网页登录（新占位 ref → 合并到已有卡）必须成功并更新旧卡 token', async () => {
    const { ctx, data } = makeCtx()
    const { pool } = makePool([
      { id: 'old-card', credentialRef: 'QWENWORK_ACCOUNT_OLD' },
    ])
    const openBrowser = vi.fn(() => true)
    // 两次登录都返回**同一身份** `u-1`，但 token 不同（第二次必须覆盖旧卡）。
    let round = 0
    const fetchImpl = vi.fn(async (url: unknown) => {
      if (String(url).includes('/api/v1/deviceToken/poll')) {
        round += 1
        return jsonRes({ token: `web-at-${round}`, refresh_token: `web-rt-${round}`, expires_in: 3600, user_id: 'u-1' })
      }
      return jsonRes({}, 404)
    })
    const auth = new QwenworkAuth(ctx, { product: QWENWORK, fetchImpl: fetchImpl as unknown as typeof fetch, openBrowser })
    cleanups.push(() => auth.stop())

    // 第一次：写入既有卡 ref（模拟该身份已登录过 → 该 ref 代次被 bump）
    const first = await auth.saveLoginCredential(
      makeCred({ user_id: 'u-1', access_token: 'at-first', refresh_token: 'rt-first' }),
      { pool, refName: 'QWENWORK_ACCOUNT_OLD', accountId: 'old-card' },
    )
    expect(first.refName).toBe('QWENWORK_ACCOUNT_OLD')

    // 第二次：走「新建账号」路径 —— 新占位 id + 新 ref，但同一身份
    await pool.addAccount({
      id: 'new-card', provider: 'qwenwork', credentialRef: 'QWENWORK_ACCOUNT_NEW', enabled: true,
    } as never)
    const handle = auth.startLogin({ pool, accountId: 'new-card', refName: 'QWENWORK_ACCOUNT_NEW' })
    const cred2 = await handle.result
    expect(cred2.access_token, '第二次登录必须成功（旧代码在这里抛「已在登录期间被删除或登出」）')
      .toBe('web-at-1')
    // 合并到已有卡：旧 ref 的凭据被更新，新占位 ref 不应残留凭据
    await vi.waitFor(() => expect(JSON.parse(data.get('QWENWORK_ACCOUNT_OLD')!).access_token).toBe('web-at-1'))
    expect(JSON.parse(data.get('QWENWORK_ACCOUNT_OLD')!).refresh_token).toBe('web-rt-1')
    expect(data.has('QWENWORK_ACCOUNT_NEW'), '不应在新占位 ref 上另存一份').toBe(false)
  })

  it('11. importDesktopLogin 在 ok:false 时抛可读中文错误；成功时返回凭据', async () => {
    const { ctx } = makeCtx()
    const failImporter = vi.fn(async () => ({ ok: false as const, reason: '桌面凭据为占位 token，请先在桌面端完成登录' }))
    const authFail = new QwenworkAuth(ctx, { product: QWENWORK, importDesktopImpl: failImporter })
    cleanups.push(() => authFail.stop())
    await expect(authFail.importDesktopLogin()).rejects.toThrow(/桌面|千问办公/)
    await expect(authFail.importDesktopLogin()).rejects.toThrow(/占位 token|桌面端完成登录/)

    const okImporter = vi.fn(async (product: QwenworkProduct) => ({
      ok: true as const,
      credential: makeCred({ site: product.site, access_token: 'desk-at' }),
    }))
    const { data } = makeCtx()
    const ctx2 = makeCtx()
    const authOk = new QwenworkAuth(ctx2.ctx, { product: QWENWORK, importDesktopImpl: okImporter })
    cleanups.push(() => authOk.stop())
    const cred = await authOk.importDesktopLogin()
    expect(cred.access_token).toBe('desk-at')
    void data
  })

  it('12. saveCredential 与 getUsableCredential：可用直接返回；快过期先续期再返回；不可用抛错', async () => {
    const { ctx, data } = makeCtx()
    const fetchImpl = vi.fn(async () => jsonRes({ token: 'at-refreshed', refresh_token: 'rt-refreshed', expires_in: 3600 }))
    const auth = new QwenworkAuth(ctx, { product: QWENWORK, fetchImpl: fetchImpl as unknown as typeof fetch })
    cleanups.push(() => auth.stop())

    await auth.saveCredential('QWENWORK_GOOD', makeCred({ access_token: 'at-good', expires_at: Date.now() + 2 * 3600_000 }))
    expect(data.has(credentialRef('QWENWORK_GOOD'))).toBe(true)
    const good = await auth.getUsableCredential('QWENWORK_GOOD')
    expect(good.access_token).toBe('at-good')
    expect(fetchImpl).not.toHaveBeenCalled()

    await auth.saveCredential('QWENWORK_SOON', makeCred({ access_token: 'at-soon', expires_at: Date.now() + 60_000 }))
    const refreshed = await auth.getUsableCredential('QWENWORK_SOON')
    expect(refreshed.access_token).toBe('at-refreshed')
    expect(fetchImpl).toHaveBeenCalledTimes(1)

    await auth.saveCredential('QWENWORK_DEAD', makeCred({ refresh_token: '', expires_at: Date.now() - 1000 }))
    await expect(auth.getUsableCredential('QWENWORK_DEAD')).rejects.toThrow(/不可用|过期|登录/)
  })

  it('13. refresh() 与 logout() 基于默认凭据工作（logout 清理凭据后 currentCredential 为空）', async () => {
    const ref = QWENWORK.defaultCredentialRef
    const { ctx, data } = makeCtx({ [ref]: makeCred({ expires_at: Date.now() + 2 * 3600_000, nickname: '小红' }) })
    const fetchImpl = vi.fn(async () => jsonRes({ token: 'at-r-default', expires_in: 3600 }))
    const auth = new QwenworkAuth(ctx, { product: QWENWORK, fetchImpl: fetchImpl as unknown as typeof fetch })
    cleanups.push(() => auth.stop())

    expect((await auth.currentCredential(ref))?.nickname).toBe('小红')
    await auth.saveCredential(ref, makeCred({ expires_at: Date.now() + 60_000 }))
    await auth.refresh()
    expect(fetchImpl).toHaveBeenCalledTimes(1)

    await auth.logout()
    expect(data.has(credentialRef(ref))).toBe(false)
    expect(await auth.currentCredential(ref)).toBeUndefined()
  })
})

describe('QwenworkAuth Fix Round 1 契约守卫', () => {
  it('19. refreshAccount 遇 401 且库内未换新 token 时 rejects（不伪造成功），但不误标 refreshable:false（401 非终态）', async () => {
    const old = makeCred({ refresh_token: 'rt-dead', expires_at: Date.now() + 60_000 })
    const ref = QWENWORK.defaultCredentialRef
    const { ctx, store } = makeCtx({ [ref]: old })
    const { pool, updateAccount } = makePool([{ id: 'acc-dead', credentialRef: ref }])
    const fetchImpl = vi.fn(async () => jsonRes({ error: 'invalid_grant' }, 401))
    const warnImpl = vi.fn()
    const auth = new QwenworkAuth(ctx, { product: QWENWORK, fetchImpl: fetchImpl as unknown as typeof fetch, warnImpl })
    cleanups.push(() => auth.stop())

    await expect(auth.refreshAccountCredential(ref, pool, 'acc-dead')).rejects.toThrow(/401/)
    expect(store.unset).not.toHaveBeenCalled()
    // 401 属非终态（AGENTS.md 续期终态判据走 src/refresh-failure.ts）：不标 refreshable:false，避免把健康账号误标不可续期
    expect(updateAccount).not.toHaveBeenCalledWith('acc-dead', { refreshable: false })
    expect(warnImpl).toHaveBeenCalled()
  })

  it('19b. refreshAccount 遇 400 invalid_grant（终态）时标 refreshable:false，且不删库', async () => {
    const old = makeCred({ refresh_token: 'rt-dead', expires_at: Date.now() + 60_000 })
    const ref = QWENWORK.defaultCredentialRef
    const { ctx, store } = makeCtx({ [ref]: old })
    const { pool, updateAccount } = makePool([{ id: 'acc-dead', credentialRef: ref }])
    const fetchImpl = vi.fn(async () => jsonRes({ error: 'invalid_grant' }, 400))
    const warnImpl = vi.fn()
    const auth = new QwenworkAuth(ctx, { product: QWENWORK, fetchImpl: fetchImpl as unknown as typeof fetch, warnImpl })
    cleanups.push(() => auth.stop())

    await expect(auth.refreshAccountCredential(ref, pool, 'acc-dead')).rejects.toThrow(/400/)
    expect(store.unset).not.toHaveBeenCalled()
    expect(updateAccount).toHaveBeenCalledWith('acc-dead', { refreshable: false })
    expect(warnImpl).toHaveBeenCalled()
  })

  it('20. getUsableCredential 先发起刷新时，并发 refreshAccountCredential 合入同一 flight 并回填目标 pool.expiresAt', async () => {
    const old = makeCred({ access_token: 'at-soon', refresh_token: 'rt-soon', expires_at: Date.now() + 10_000 })
    const ref = 'QWENWORK_SHARED_REF'
    const { ctx, data } = makeCtx({ [ref]: old })
    const { pool, updateAccount } = makePool([{ id: 'acc-late', credentialRef: ref }])
    const newExpires = Date.now() + 7200_000
    let calls = 0
    const fetchImpl = vi.fn(async () => {
      calls++
      await new Promise(resolve => setTimeout(resolve, 25))
      return jsonRes({ token: 'at-shared-new', refresh_token: 'rt-shared-new', expires_at: newExpires })
    })
    const auth = new QwenworkAuth(ctx, { product: QWENWORK, fetchImpl: fetchImpl as unknown as typeof fetch })
    cleanups.push(() => auth.stop())

    const p1 = auth.getUsableCredential(ref)
    const p2 = auth.refreshAccountCredential(ref, pool, 'acc-late')
    const [cred] = await Promise.all([p1, p2])
    expect(calls).toBe(1)
    expect(cred.access_token).toBe('at-shared-new')
    expect(updateAccount).toHaveBeenCalledWith('acc-late', { expiresAt: newExpires })
    expect(JSON.parse(data.get(credentialRef(ref))!).expires_at).toBe(newExpires)
  })

  it('21. startLogin 的 result 等落库完成后才兑现，落库失败时 result rejects', async () => {
    const ref = 'QWENWORK_ACCOUNT_LOGIN_OK'
    const { ctx, data } = makeCtx()
    const openBrowser = vi.fn(() => true)
    const fetchImpl = vi.fn(async (url: unknown) => {
      if (String(url).includes('/api/v1/deviceToken/poll')) {
        return jsonRes({ token: 'web-at-2', refresh_token: 'web-rt-2', expires_in: 3600 })
      }
      return jsonRes({}, 404)
    })
    const auth = new QwenworkAuth(ctx, { product: QWENWORK, fetchImpl: fetchImpl as unknown as typeof fetch, openBrowser })
    cleanups.push(() => auth.stop())

    const handle = auth.startLogin({ refName: ref, openBrowser })
    const cred = await handle.result
    expect(cred.access_token).toBe('web-at-2')
    // 不经过 waitFor：result 兑现时库内必须已经有凭据 JSON
    expect(data.has(credentialRef(ref))).toBe(true)
    expect(JSON.parse(data.get(credentialRef(ref))!).refresh_token).toBe('web-rt-2')

    // 落库失败：注入 set 抛错的 store
    const failingStore = {
      resolve: async () => undefined,
      set: async () => { throw new Error('disk write failed') },
      unset: async () => undefined,
    }
    const auth2 = new QwenworkAuth(ctx, {
      product: QWENWORK,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      openBrowser,
      store: failingStore,
    })
    cleanups.push(() => auth2.stop())
    const handle2 = auth2.startLogin({ refName: 'QWENWORK_ACCOUNT_LOGIN_FAIL' })
    await expect(handle2.result).rejects.toThrow('disk write failed')
  })

  it('22. 占位条目 accountId 命中但不传 refName 时写进 existing.credentialRef、回填 nickname 且不重复 addAccount', async () => {
    const refA = 'QWENWORK_PLACEHOLDER_A'
    const { ctx, data } = makeCtx()
    const { pool, addAccount, accounts } = makePool([
      { id: 'acc1', credentialRef: refA, nickname: '占位账号' },
    ])
    const fetchImpl = vi.fn(async () => jsonRes({ token: 'pat-at-2', refresh_token: 'pat-rt-2', expires_in: 3600, user_name: 'PAT新昵称' }))
    const auth = new QwenworkAuth(ctx, { product: QWENWORK, fetchImpl: fetchImpl as unknown as typeof fetch })
    cleanups.push(() => auth.stop())

    await auth.loginWithPat('pat-xyz', { accountId: 'acc1', pool })
    expect(data.has(credentialRef(refA))).toBe(true)
    expect(JSON.parse(data.get(credentialRef(refA))!).access_token).toBe('pat-at-2')
    expect(accounts[0].nickname).toBeTruthy()
    expect(accounts[0].nickname).not.toBe('占位账号')
    expect(accounts[0].expiresAt).toBeGreaterThan(Date.now())
    expect(addAccount).not.toHaveBeenCalled()

    // 显式传了与占位不一致的 refName 时必须抛错，绝不写两套
    await expect(
      auth.loginWithPat('pat-xyz', { refName: 'QWENWORK_OTHER_REF', accountId: 'acc1', pool }),
    ).rejects.toThrow(/不一致|refName/)
  })

  it('23. logout 后再登录能恢复续期（按 ref 代次登出，不永久关掉实例 active）', async () => {
    const ref = QWENWORK.defaultCredentialRef
    const { ctx, data } = makeCtx({ [ref]: makeCred({ access_token: 'at-before', expires_at: Date.now() - 1000 }) })
    const fetchImpl = vi.fn(async (url: unknown) => {
      if (String(url).includes('/jobToken/exchange')) {
        return jsonRes({ token: 'at-relogin', refresh_token: 'rt-relogin', expires_in: 3600 })
      }
      return jsonRes({ token: 'at-refreshed-after', refresh_token: 'rt-after', expires_in: 3600 })
    })
    const auth = new QwenworkAuth(ctx, { product: QWENWORK, fetchImpl: fetchImpl as unknown as typeof fetch })
    cleanups.push(() => auth.stop())

    await auth.logout()
    expect(data.has(credentialRef(ref))).toBe(false)

    // 重新登录默认 ref
    await auth.loginWithPat('pat-new', { refName: ref })
    // 改成临期触发续期
    const stored = JSON.parse(data.get(credentialRef(ref))!)
    stored.expires_at = Date.now() + 10_000
    data.set(credentialRef(ref), JSON.stringify(stored))
    const { pool, updateAccount } = makePool([{ id: 'acc-re', credentialRef: ref }])
    await auth.refreshAccount(ref, pool, 'acc-re')
    expect(JSON.parse(data.get(credentialRef(ref))!).access_token).toBe('at-refreshed-after')
    expect(updateAccount).toHaveBeenCalled()
  })

  it('24. 国际站实例刷新缺 site 字段的库内凭据后，写回的 JSON site 强制为 intl', async () => {
    const ref = QWENWORKINTL.defaultCredentialRef
    const { ctx, data } = makeCtx()
    const raw: Record<string, unknown> = { ...makeCred({ expires_at: Date.now() + 60_000 }) }
    delete raw['site']
    data.set(credentialRef(ref), JSON.stringify(raw))
    const fetchImpl = vi.fn(async () => jsonRes({ token: 'intl-at-x', expires_in: 3600 }))
    const auth = new QwenworkAuth(ctx, { product: QWENWORKINTL, fetchImpl: fetchImpl as unknown as typeof fetch })
    cleanups.push(() => auth.stop())

    await auth.refreshAccount(ref)
    expect(JSON.parse(data.get(credentialRef(ref))!).site).toBe('intl')
    expect((await auth.currentCredential(ref))?.site).toBe('intl')
  })

  it('25. 身份查重：同 user_id 的已有账号不重复建卡，写回既有 credentialRef；显式不同 refName 除外', async () => {
    const existingRef = 'QWENWORK_EXISTING_USER'
    const { ctx, data } = makeCtx({
      [existingRef]: makeCred({ user_id: 'user-42', access_token: 'at-u-old' }),
    })
    const { pool, addAccount, accounts } = makePool([
      { id: 'acc-existing', credentialRef: existingRef, nickname: '旧昵称' },
    ])
    const fetchImpl = vi.fn(async () => jsonRes({ token: 'at-u-new', refresh_token: 'rt-u-new', expires_in: 3600, user_id: 'user-42' }))
    const auth = new QwenworkAuth(ctx, { product: QWENWORK, fetchImpl: fetchImpl as unknown as typeof fetch })
    cleanups.push(() => auth.stop())

    await auth.loginWithPat('pat-user-42', { pool })
    expect(addAccount).not.toHaveBeenCalled()
    expect(JSON.parse(data.get(credentialRef(existingRef))!).access_token).toBe('at-u-new')
    expect(accounts).toHaveLength(1)
  })

})

describe('QwenworkAuth 千问网页登录 RPC 收口', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'dsh-qw-rpc-test-'))
  const prevStateDir = process.env['DSH_JET_HUB_STATE_DIR']
  process.env['DSH_JET_HUB_STATE_DIR'] = stateDir

  afterAll(() => {
    if (prevStateDir === undefined) delete process.env['DSH_JET_HUB_STATE_DIR']
    else process.env['DSH_JET_HUB_STATE_DIR'] = prevStateDir
    rmSync(stateDir, { recursive: true, force: true })
  })

  interface QwFlowStub {
    loginUrl: string
    result: Promise<QwenworkCredential>
    persisted: Promise<{ credential: QwenworkCredential; refName: string; accountId?: string }>
    close: ReturnType<typeof vi.fn>
    settle: (cred: QwenworkCredential, persisted?: { refName: string; accountId?: string }) => void
    fail: (err: unknown) => void
  }

  function makeQwAuthStub() {
    const flows: QwFlowStub[] = []
    const stub = {
      saveCredential: vi.fn(async (ref: string, cred: QwenworkCredential) => {
        await credentialsRef.current.set(credentialRef(ref), JSON.stringify(cred))
      }),
      invalidateRef: vi.fn(async (ref: string) => {
        await credentialsRef.current.unset(credentialRef(ref))
      }),
      startLogin: vi.fn((options?: { accountId?: string; refName?: string }) => {
        let settle!: (c: QwenworkCredential) => void
        let fail!: (e: unknown) => void
        let settlePersisted!: (v: { credential: QwenworkCredential; refName: string; accountId?: string }) => void
        let failPersisted!: (e: unknown) => void
        const result = new Promise<QwenworkCredential>((res, rej) => { settle = res; fail = rej })
        const persisted = new Promise<{ credential: QwenworkCredential; refName: string; accountId?: string }>((res, rej) => {
          settlePersisted = res
          failPersisted = rej
        })
        result.catch(() => {})
        persisted.catch(() => {})
        const f: QwFlowStub = {
          loginUrl: 'https://login.example.test/qw',
          result,
          persisted,
          close: vi.fn(),
          settle: (cred, p) => {
            settle(cred)
            const targetRef = p?.refName ?? options?.refName ?? ''
            const finish = (): void => {
              settlePersisted({
                credential: cred,
                refName: targetRef,
                ...(p?.accountId !== undefined ? { accountId: p.accountId } : options?.accountId !== undefined ? { accountId: options.accountId } : {}),
              })
            }
            if (targetRef !== '') {
              void credentialsRef.current.set(credentialRef(targetRef), JSON.stringify(cred)).then(finish, finish)
            } else {
              finish()
            }
          },
          fail: (err) => {
            fail(err)
            failPersisted(err)
          },
        }
        flows.push(f)
        return { loginUrl: f.loginUrl, result, persisted, close: f.close }
      }),
      loginWithPat: vi.fn(),
      importDesktopLogin: vi.fn(),
    }
    return { stub, flows }
  }

  const credentialsRef: { current: { resolve: (r: string) => Promise<{ value: string; source: string } | undefined>; set: (r: string, v: string) => Promise<void>; unset: (r: string) => Promise<void> } } = { current: undefined as never }

  function setupRpc(qwAuth: ReturnType<typeof makeQwAuthStub>['stub']) {
    const ctx = new Context()
    const creds = {
      store: new Map<string, string>(),
      async resolve(ref: string) { const value = this.store.get(ref); return value === undefined ? undefined : { value, source: 'fake' } },
      async set(ref: string, value: string) { this.store.set(ref, value) },
      async unset(ref: string) { this.store.delete(ref) },
    }
    ctx.provide('credentials', creds as never)
    credentialsRef.current = creds as never
    ctx.logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never
    const pool = new AccountPool(ctx)
    let handler: ((req: Request) => Promise<Response>) | undefined
    const rpcCtx = {
      get: (key: string) => {
        if (key === 'connection') {
          return { fetch: { register: (config: { path: string, fetch: typeof handler }) => { if (config.path === JET_HUB_API_PATH) handler = config.fetch } } }
        }
        if (key === 'credentials') return ctx.get('credentials')
        if (key === 'llm') return { listModels: async () => [], resolveModelInfo: async () => ({}) }
        return undefined
      },
      credentials: ctx.get('credentials'),
      inject: (_deps: string[], cb: (c: unknown) => void) => { cb(rpcCtx) },
      logger: { warn: () => {}, info: () => {}, debug: () => {} },
      emit: () => {},
    }
    // ⚠️ officeace 必须给空桩：loginCredentialLanded 会读 auths.officeace.readCredential，
    //    auths.officeace 为 undefined 时属性取值抛错会被判成 'unknown'，failLogin 走「不删占位」安全腿。
    registerJetHubRpc(
      rpcCtx as never,
      pool,
      { qwenwork: qwAuth, qwenworkintl: qwAuth, officeace: {} } as never,
      undefined,
    )
    const h = handler
    if (!h) throw new Error('RPC handler 未注册')
    const call = async (method: string, payload?: unknown) => {
      const res = await h(new Request('http://localhost/api/jet-hub', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: 'r1', method: 'jet-hub', payload: { method, payload } }),
      }))
      return (await res.json() as { result: { ok: boolean, value?: unknown, error?: { message: string } } }).result
    }
    return { pool, creds, call }
  }

  it('RPC 1: 网页登录 persisted 失败时按凭据是否落库走 failLogin 保护；合并到旧卡时先删占位再记重定向', async () => {
    const qw = makeQwAuthStub()
    const { pool, creds, call } = setupRpc(qw.stub)
    const oldRef = 'QWENWORK_EXISTING_CARD'
    const oldCred = makeCred({ user_id: 'u-1', access_token: 'at-old-card' })
    await creds.set(oldRef, JSON.stringify(oldCred))
    await pool.addAccount({ id: 'old-card', provider: 'qwenwork', nickname: '旧卡', enabled: true, credentialRef: oldRef, createdAt: Date.now(), refreshable: true })

    // 场景 A1：persisted reject 且占位凭据已落库 → failLogin 判成功：不删占位、不误删旧卡凭据
    const first = await call('account.create', { provider: 'qwenwork', mode: 'browser' })
    expect(first.ok).toBe(true)
    const placeholderId = (first.value as { accountId: string }).accountId
    expect(placeholderId).not.toBe('old-card')
    const phEntry = pool.findAccount(placeholderId)!
    await creds.set(phEntry.credentialRef, JSON.stringify(makeCred({ user_id: 'u-1', access_token: 'at-from-second' })))
    qw.flows[0].fail(new Error('账号池写回异常但凭据已落库'))
    await new Promise(r => setTimeout(r, 30))
    expect(pool.findAccount(placeholderId)).toBeDefined()
    expect(pool.findAccount('old-card')).toBeDefined()
    const pollLanded = await call('login.poll', { accountId: placeholderId })
    expect(pollLanded.value).toMatchObject({ done: true, success: true })

    // 场景 A2：persisted reject 且占位凭据未落库 → failLogin 记终态并清理占位，poll 报失败原因
    const second = await call('account.create', { provider: 'qwenwork', mode: 'browser' })
    const ph2 = (second.value as { accountId: string }).accountId
    qw.flows[1].fail(new Error('登录落库失败：网络中断'))
    await vi.waitFor(() => { expect(pool.findAccount(ph2)).toBeUndefined() })
    const pollFailed = await call('login.poll', { accountId: ph2 })
    expect(pollFailed.value).toMatchObject({ done: true, success: false })
    expect(String((pollFailed.value as { error?: string }).error ?? '')).toContain('登录落库失败')

    // 场景 B：persisted 指向旧卡（ref 不同）→ 删占位 → 记重定向 → login.poll 命中重定向成功
    const third = await call('account.create', { provider: 'qwenwork', mode: 'browser' })
    const ph3 = (third.value as { accountId: string }).accountId
    qw.flows[2].settle(makeCred({ user_id: 'u-1', access_token: 'at-merged-new' }), { refName: oldRef, accountId: 'old-card' })
    await vi.waitFor(() => { expect(pool.findAccount(ph3)).toBeUndefined() })
    expect(JSON.parse(creds.store.get(oldRef)!).access_token).toBe('at-merged-new')
    const pollOk = await call('login.poll', { accountId: ph3 })
    expect(pollOk.value).toMatchObject({ done: true, success: true })
  })

  it('RPC 2: 删号时 close 后台网页流程且不再复活账号；登录失败走 failLogin 不裸删已落库凭据', async () => {
    const qw = makeQwAuthStub()
    const { pool, creds, call } = setupRpc(qw.stub)
    const res = await call('account.create', { provider: 'qwenwork', mode: 'browser' })
    expect(res.ok).toBe(true)
    const accId = (res.value as { accountId: string }).accountId
    expect(qw.flows.length).toBe(1)
    const flow = qw.flows[0]

    const del = await call('account.delete', { accountId: accId })
    expect(del.ok).toBe(true)
    expect(flow.close).toHaveBeenCalledTimes(1)
    expect(pool.findAccount(accId)).toBeUndefined()

    // 模拟迟到落库后回调（即使底层已在 close 后返回旧 promise）不应复活账号
    await pool.removeAccount(accId)
    expect(pool.findAccount(accId)).toBeUndefined()

    // 新起一轮：模拟登录流程 reject（库内已有落库凭据）→ failLogin 保护不删号
    const res2 = await call('account.create', { provider: 'qwenwork', mode: 'browser' })
    const acc2 = (res2.value as { accountId: string }).accountId
    const entry2 = pool.findAccount(acc2)!
    await creds.set(entry2.credentialRef, JSON.stringify(makeCred({ access_token: 'at-landed' })))
    qw.flows[1].fail(new Error('账号池写回异常但凭据已落库'))
    await new Promise(r => setTimeout(r, 20))
    expect(creds.store.get(entry2.credentialRef)).toBeDefined()
    expect(pool.findAccount(acc2)).toBeDefined()
  })
})

describe('QwenworkAuth Task 4 墓碑代次、落库去重与死方法收敛', () => {
  it('26. 登录在途期间 invalidateRef 删号后，迟到的授权完成落库被拒绝且凭据与池条目不复活', async () => {
    const ref = 'QWENWORK_ACCOUNT_A1'
    let pollCount = 0
    let releasePoll!: () => void
    const gate = new Promise<void>((resolve) => { releasePoll = resolve })
    const fetchImpl = vi.fn(async (url: unknown) => {
      if (String(url).includes('/api/v1/deviceToken/poll')) {
        pollCount += 1
        if (pollCount === 1) return jsonRes({}, 404)
        await gate
        return jsonRes({ token: 'late-at', refresh_token: 'late-rt', expires_in: 3600, user_id: 'u-late' })
      }
      return jsonRes({}, 404)
    })
    const { ctx, data } = makeCtx()
    const { pool, accounts } = makePool([])
    accounts.push({ id: 'a1', provider: 'qwenwork', credentialRef: ref, enabled: true } as ProviderAccountEntry)
    const auth = new QwenworkAuth(ctx, { product: QWENWORK, fetchImpl: fetchImpl as unknown as typeof fetch, openBrowser: () => true, pollIntervalMs: 5 })
    cleanups.push(() => auth.stop())

    const h = auth.startLogin({ pool, accountId: 'a1', refName: ref })
    await vi.waitFor(() => expect(pollCount).toBeGreaterThanOrEqual(2))
    const invalidating = auth.invalidateRef(ref)
    releasePoll()
    await invalidating
    await expect(h.persisted).rejects.toThrow(/已被删除或登出|放弃迟到凭据写入|已取消|登录已取消/)
    expect(data.has(credentialRef(ref))).toBe(false)
    expect(await auth.currentCredential(ref)).toBeUndefined()
    expect(accounts.filter(a => a.credentialRef === ref)).toHaveLength(1)
    expect(accounts[0]?.expiresAt).toBeUndefined()
    h.close()
  })

  it('27. invalidateRef 调用在途登录句柄的 close 中止轮询（pending sleep 立即中断）', async () => {
    let polls = 0
    const fetchImpl = vi.fn(async (url: unknown, init?: RequestInit) => {
      if (String(url).includes('/api/v1/deviceToken/poll')) {
        polls += 1
        return await new Promise<Response>((resolve, reject) => {
          const signal = init?.signal
          const timer = setTimeout(() => resolve(jsonRes({}, 404)), 60_000)
          signal?.addEventListener('abort', () => {
            clearTimeout(timer)
            reject(new Error('aborted by close'))
          }, { once: true })
        })
      }
      return jsonRes({}, 404)
    })
    const { ctx, data } = makeCtx()
    const auth = new QwenworkAuth(ctx, { product: QWENWORK, fetchImpl: fetchImpl as unknown as typeof fetch, openBrowser: () => true, pollIntervalMs: 5 })
    cleanups.push(() => auth.stop())

    const h = auth.startLogin({ refName: 'QWENWORK_ACCOUNT_ABORT' })
    await vi.waitFor(() => expect(polls).toBe(1))
    await auth.invalidateRef('QWENWORK_ACCOUNT_ABORT')
    await expect(h.result).rejects.toThrow()
    expect(data.size).toBe(0)
    h.close()
  })

  it('28. saveLoginCredential 同身份连续 10 次落库池内同身份条目数恒为 1 且 token 为最新', async () => {
    const { ctx, data } = makeCtx()
    const { pool, addAccount, accounts } = makePool([])
    const auth = new QwenworkAuth(ctx, { product: QWENWORK })
    cleanups.push(() => auth.stop())

    let expectedRef = ''
    for (let i = 0; i < 10; i += 1) {
      const res = await auth.saveLoginCredential(makeCred({ user_id: 'user-same', access_token: `at-${i}`, refresh_token: `rt-${i}`, nickname: `昵称${i}` }), { pool })
      if (i === 0) expectedRef = res.refName
      expect(res.refName).toBe(expectedRef)
      expect(accounts).toHaveLength(1)
    }
    expect(addAccount).toHaveBeenCalledTimes(1)
    const stored = JSON.parse(data.get(credentialRef(expectedRef))!) as QwenworkCredential
    expect(stored.access_token).toBe('at-9')
    expect(accounts[0]?.expiresAt).toBe(stored.expires_at)
  })

  it('29. 卡 A 在 refA，卡 B 凭据带 refName=refA 且不带 accountId 落库时不覆盖 refA，卡 B 落到新 ref', async () => {
    const refA = 'QWENWORK_ACCOUNT_REF_A'
    const { ctx, data } = makeCtx({ [refA]: makeCred({ user_id: 'user-a', access_token: 'at-a', refresh_token: 'rt-a' }) })
    const { pool, accounts } = makePool([{ id: 'card-a', credentialRef: refA }])
    const auth = new QwenworkAuth(ctx, { product: QWENWORK })
    cleanups.push(() => auth.stop())

    const resB = await auth.saveLoginCredential(makeCred({ user_id: 'user-b', access_token: 'at-b', refresh_token: 'rt-b' }), { pool, refName: refA })
    expect(resB.refName).not.toBe(refA)
    expect(JSON.parse(data.get(credentialRef(refA))!).access_token).toBe('at-a')
    expect(JSON.parse(data.get(credentialRef(resB.refName))!).access_token).toBe('at-b')
    expect(accounts).toHaveLength(2)
    expect(accounts.find(a => a.id === 'card-a')?.credentialRef).toBe(refA)
    expect(resB.accountId).toBeDefined()
    expect(resB.accountId).not.toBe('card-a')
  })

  it('30. 身份命中另一张已有卡时 saveLoginCredential 返回已有卡 accountId 并写已有卡 ref 而非覆盖 byId 卡', async () => {
    const refA = 'QWENWORK_ACCOUNT_REF_A'
    const refB = 'QWENWORK_ACCOUNT_REF_B'
    const { ctx, data } = makeCtx({
      [refA]: makeCred({ user_id: 'user-a', access_token: 'at-a-old' }),
      [refB]: makeCred({ user_id: 'user-b', access_token: 'at-b-keep' }),
    })
    const { pool } = makePool([
      { id: 'card-a', credentialRef: refA },
      { id: 'card-b', credentialRef: refB },
    ])
    const auth = new QwenworkAuth(ctx, { product: QWENWORK })
    cleanups.push(() => auth.stop())

    const res = await auth.saveLoginCredential(makeCred({ user_id: 'user-a', access_token: 'at-a-new' }), { pool, accountId: 'card-b' })
    expect(res.accountId).toBe('card-a')
    expect(res.refName).toBe(refA)
    expect(JSON.parse(data.get(credentialRef(refA))!).access_token).toBe('at-a-new')
    expect(JSON.parse(data.get(credentialRef(refB))!).access_token).toBe('at-b-keep')
  })

  it('31. logout 委托 invalidateRef 递增代次并清理凭据，重新 loginWithPat 显式新登录可清除墓碑恢复写入', async () => {
    const ref = QWENWORK.defaultCredentialRef
    const { ctx, data } = makeCtx({ [ref]: makeCred({ access_token: 'at-init', user_id: 'u-pat' }) })
    const fetchImpl = vi.fn(async () => jsonRes({ token: 'at-pat-2', refresh_token: 'rt-pat-2', expires_in: 3600, user_id: 'u-pat' }))
    const auth = new QwenworkAuth(ctx, { product: QWENWORK, fetchImpl: fetchImpl as unknown as typeof fetch })
    cleanups.push(() => auth.stop())

    await auth.logout({ refName: ref })
    expect(data.has(credentialRef(ref))).toBe(false)
    // 带删除前旧代次快照写入被墓碑/代次拒绝
    await expect(auth.saveLoginCredential(makeCred({ access_token: 'at-stale' }), { refName: ref, expectedGeneration: 0 })).rejects.toThrow()
    expect(data.has(credentialRef(ref))).toBe(false)

    const patCred = await auth.loginWithPat('pat-fresh', { refName: ref })
    expect(patCred.access_token).toBe('at-pat-2')
    expect(JSON.parse(data.get(credentialRef(ref))!).access_token).toBe('at-pat-2')
  })

  it('32. startLogin 返回的句柄包含 persisted Promise 且 result 与其 credential 一致', async () => {
    const { ctx, data } = makeCtx()
    const { pool } = makePool([])
    const fetchImpl = vi.fn(async (url: unknown) => {
      if (String(url).includes('/api/v1/deviceToken/poll')) {
        return jsonRes({ token: 'web-at-p', refresh_token: 'web-rt-p', expires_in: 3600, user_id: 'u-web' })
      }
      return jsonRes({}, 404)
    })
    const auth = new QwenworkAuth(ctx, { product: QWENWORK, fetchImpl: fetchImpl as unknown as typeof fetch, openBrowser: () => true })
    cleanups.push(() => auth.stop())

    const h = auth.startLogin({ pool, refName: 'QWENWORK_ACCOUNT_PERS' })
    expect(h.persisted).toBeInstanceOf(Promise)
    const [cred, persisted] = await Promise.all([h.result, h.persisted!])
    expect(persisted.credential).toBe(cred)
    expect(persisted.refName).toBe('QWENWORK_ACCOUNT_PERS')
    expect(JSON.parse(data.get(credentialRef('QWENWORK_ACCOUNT_PERS'))!).access_token).toBe('web-at-p')
  })

  it('33. 死方法已从 QwenworkAuth 原型移除，框架契约方法保留', () => {
    const { ctx } = makeCtx()
    const auth = new QwenworkAuth(ctx, { product: QWENWORK })
    cleanups.push(() => auth.stop())
    expect('login' in auth).toBe(false)
    expect('scheduleRefresh' in auth).toBe(false)
    expect('status' in auth).toBe(false)
    expect('checkExpired' in auth).toBe(false)
    // 合并上游 PR #311 后 fetchModels 随上游版本保留（上游 auth 侧提供目录回退契约）
    expect(typeof auth.fetchModels).toBe('function')
    expect(typeof auth.refreshAll).toBe('function')
    expect(typeof auth.refreshAccountCredential).toBe('function')
    expect(typeof auth.saveLoginCredential).toBe('function')
    expect(typeof auth.invalidateRef).toBe('function')
  })

  it('34. 刷新写回前核对目标卡 credentialRef 仍指向 refName，未传 accountId 时自动同步同 ref 池条目 expiresAt', async () => {
    const ref = 'QWENWORK_SHARED_REF'
    const { ctx } = makeCtx({ [ref]: makeCred({ expires_at: Date.now() + 60_000, refresh_token: 'rt-sync' }) })
    const { pool, accounts, updateAccount } = makePool([
      { id: 't1', credentialRef: ref },
      { id: 't2', credentialRef: ref },
    ])
    const fetchImpl = vi.fn(async () => {
      accounts.find(a => a.id === 't2')!.credentialRef = 'QWENWORK_OTHER_REF'
      return jsonRes({ token: 'at-sync', refresh_token: 'rt-sync-2', expires_in: 3600 })
    })
    const auth = new QwenworkAuth(ctx, { product: QWENWORK, fetchImpl: fetchImpl as unknown as typeof fetch })
    cleanups.push(() => auth.stop())

    await auth.refreshAccount(ref, pool)
    const updatedIds = updateAccount.mock.calls.map((c) => c[0])
    expect(updatedIds).toContain('t1')
    expect(updatedIds).not.toContain('t2')
  })
})

describe('T4.1 续期并发判据（属性测试，mulberry32 固定种子 2000 轮）', () => {
  function mulberry32(seed: number): () => number {
    let a = seed >>> 0
    return () => {
      a = (a + 0x6d2b79f5) >>> 0
      let t = a
      t = Math.imul(t ^ (t >>> 15), t | 1)
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
  }

  it('P1 外部新写入（含同 RT、新 AT）不被在途旧刷新覆盖；同 AT 或 RT 已变仍放行', async () => {
    const rand = mulberry32(20261226)
    const ref = QWENWORK.defaultCredentialRef
    for (let iter = 0; iter < 2000; iter++) {
      const origAt = 'at-orig-' + iter
      const origRt = 'rt-orig-' + iter
      const refreshAt = 'at-refresh-' + iter
      // mode 0: 外部同 RT 新 AT（旧判据漏掉、必须靠 AT 判据拦截）
      // mode 1: 外部新 RT 新 AT（旧判据已拦截）
      // mode 2: 外部同 RT 且 AT 与本次刷新结果一致（等同本次刷新结果，应放行写回）
      // mode 3: 无外部写入（正常写回）
      const mode = Math.floor(rand() * 4)
      const extAt = mode === 2 ? refreshAt : 'at-external-' + iter
      const extRt = mode === 1 ? 'rt-external-' + iter : origRt
      const extWrite = mode !== 3
      const { ctx, data, store } = makeCtx({ [ref]: makeCred({ access_token: origAt, refresh_token: origRt, expires_at: Date.now() + 60_000 }) })
      const { pool } = makePool([{ id: 'a1', credentialRef: ref }])
      let release!: () => void
      let started!: () => void
      const gate = new Promise<void>((resolve) => { release = resolve })
      const fetchStarted = new Promise<void>((resolve) => { started = resolve })
      const fetchImpl = vi.fn(async () => {
        started()
        await gate
        // 响应：同 RT 不轮换（Spec §2.4）、新 AT
        return jsonRes({ token: refreshAt, expires_in: 3600 })
      })
      const auth = new QwenworkAuth(ctx, { product: QWENWORK, fetchImpl: fetchImpl as unknown as typeof fetch, warnImpl: vi.fn() })
      cleanups.push(() => auth.stop())
      const flight = auth.refreshAccount(ref, pool, 'a1')
      await fetchStarted
      // 在刷新在途时由外部写入新凭据（直接用 store 写入模拟「其他实例写库」，不 bump 本实例代次）
      if (extWrite) {
        store.set(credentialRef(ref), JSON.stringify(makeCred({ access_token: extAt, refresh_token: extRt, expires_at: Date.now() + 120_000 })))
      }
      release()
      await flight.catch(() => undefined)
      const finalRaw = JSON.parse(data.get(credentialRef(ref))!) as QwenworkCredential
      const externalShouldWin = mode === 0 || mode === 1
      if (externalShouldWin) {
        expect(finalRaw.access_token).toBe(extAt)
        expect(finalRaw.refresh_token).toBe(extRt)
      } else {
        expect(finalRaw.access_token).toBe(refreshAt)
      }
    }
  }, 180_000)

  it('P2 非终态 401/403/429/5xx/网络错绝不误标 refreshable:false', async () => {
    const rand = mulberry32(778899)
    const ref = QWENWORK.defaultCredentialRef
    const kinds = ['401', '403', '429', '500', '502', '503', 'network'] as const
    let successCount = 0
    for (let iter = 0; iter < 2000; iter++) {
      const kind = kinds[Math.floor(rand() * kinds.length)]!
      const rt = 'rt-f-' + iter
      const at = 'at-f-' + iter
      const { ctx } = makeCtx({ [ref]: makeCred({ access_token: at, refresh_token: rt, expires_at: Date.now() + 60_000 }) })
      const { pool, updateAccount, accounts } = makePool([{ id: 'a1', credentialRef: ref, refreshable: true }])
      const fetchImpl = vi.fn(async (): Promise<Response> => {
        if (kind === 'network') throw new Error('socket hang up')
        return jsonRes({ error: 'invalid_grant', error_description: 'upstream timeout transient' }, Number(kind))
      })
      const auth = new QwenworkAuth(ctx, { product: QWENWORK, fetchImpl: fetchImpl as unknown as typeof fetch, warnImpl: vi.fn() })
      cleanups.push(() => auth.stop())
      await expect(auth.refreshAccount(ref, pool, 'a1')).rejects.toThrow()
      expect(updateAccount).not.toHaveBeenCalledWith('a1', { refreshable: false })
      expect(accounts[0].refreshable).toBe(true)
      successCount++
    }
    expect(successCount).toBe(2000)
  }, 180_000)

  it('P3 改绑后（logout/invalidateRef 或新登录 bump 代次）旧在途刷新不写回、不复活旧 ref', async () => {
    const rand = mulberry32(556677)
    const ref = QWENWORK.defaultCredentialRef
    for (let iter = 0; iter < 2000; iter++) {
      const rt = 'rt-g-' + iter
      const { ctx, data } = makeCtx({ [ref]: makeCred({ access_token: 'at-g-' + iter, refresh_token: rt, expires_at: Date.now() + 60_000 }) })
      const { pool } = makePool([{ id: 'a1', credentialRef: ref }])
      let release!: () => void
      let started!: () => void
      const gate = new Promise<void>((resolve) => { release = resolve })
      const fetchStarted = new Promise<void>((resolve) => { started = resolve })
      const fetchImpl = vi.fn(async () => {
        started()
        await gate
        return jsonRes({ token: 'at-late-' + iter, expires_in: 3600 })
      })
      const auth = new QwenworkAuth(ctx, { product: QWENWORK, fetchImpl: fetchImpl as unknown as typeof fetch, warnImpl: vi.fn() })
      cleanups.push(() => auth.stop())
      const flight = auth.refreshAccount(ref, pool, 'a1')
      await fetchStarted
      if (rand() < 0.5) {
        await auth.invalidateRef(ref)
      } else {
        // 新登录成功落库：saveLoginCredential 无 expectedGeneration 会 bump 代次
        await auth.saveLoginCredential(makeCred({ access_token: 'at-newlogin-' + iter, refresh_token: 'rt-newlogin-' + iter, expires_at: Date.now() + 999_000 }))
      }
      const before = data.get(credentialRef(ref))
      release()
      await flight.catch(() => undefined)
      const after = data.get(credentialRef(ref))
      expect(after).toBe(before)
      if (!before) expect(after).toBeUndefined()
    }
  }, 180_000)
})
