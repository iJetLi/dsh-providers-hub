import { Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { afterEach, expect, it, vi } from 'vitest'
import { LobsteraiAdapter } from '../../src/lobsterai-adapter.js'
import { LobsteraiAuth } from '../../src/lobsterai-auth.js'
import { LOBSTERAI } from '../../src/lobsterai-product.js'
import {
  guardedLobsteraiFetch,
  lobsteraiMembershipRequired,
  LobsteraiRestrictionError,
  lobsteraiPaused,
  lobsteraiRestriction,
  lobsteraiSafeMessage,
  stopLobsterai,
} from '../../src/lobsterai-safety.js'
import type { LobsteraiCredential } from '../../src/lobsterai.js'
import { createProviderCredits } from '../../src/provider-credits.js'
import { testAccount } from '../../src/account-probe.js'

const createdServices: LobsteraiAuth[] = []

afterEach(() => {
  for (const service of createdServices) service.stop()
  createdServices.length = 0
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

function makeCred(overrides: Partial<LobsteraiCredential> = {}): LobsteraiCredential {
  return {
    access_token: 'AT-1',
    refresh_token: 'RT-1',
    expires_at: String(Date.now() + 3_000_000),
    uid: 'uid-1',
    user_id: 'yid-1',
    nickname: '测试账号',
    uuid: 'uuid-1',
    first_keyfrom: '1700000000000',
    latest_keyfrom: '1700000000000',
    ...overrides,
  }
}

function makeCredStore(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial))
  return {
    store,
    async resolve(ref: string) {
      const value = store.get(ref)
      return value === undefined ? undefined : { value, source: 'fake' }
    },
    async describe(ref: string) {
      return { configured: store.has(ref), source: store.has(ref) ? 'fake' : undefined, writable: true }
    },
    async set(ref: string, value: string) { store.set(ref, value) },
    async unset(ref: string) { store.delete(ref) },
  }
}

function makeAuth(store: ReturnType<typeof makeCredStore>, fetcher: typeof fetch) {
  const ctx = new Context()
  ctx.provide('credentials', store as never)
  const service = new LobsteraiAuth(ctx, { fetcher })
  createdServices.push(service)
  return service
}

function okVersion() {
  return Response.json({ code: 0, msg: 'OK', data: { value: { version: '2026.9.4' } } })
}

function okRefresh(accessToken = 'AT-NEW', refreshToken = 'RT-NEW', expiresIn = 3600) {
  return Response.json({ code: 0, msg: 'OK', data: { accessToken, refreshToken, expiresIn } })
}

function okSse(text = 'ok') {
  const body = `data: {"choices":[{"delta":{"content":"${text}"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n`
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

async function drain(adapter: LobsteraiAdapter) {
  const chunks: unknown[] = []
  let error: (Error & { code?: string; failure?: { status?: number } }) | undefined
  try {
    for await (const chunk of adapter.stream({ model: 'glm-5.2', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })) {
      chunks.push(chunk)
    }
  } catch (e) {
    error = e as Error & { code?: string; failure?: { status?: number } }
  }
  return { chunks, error }
}

it('仅按明确的账号限制判定，不把会员、模型限流、认证错误或警告里的假设当作封禁', () => {
  for (const code of [401, 403, 429, 'subscription_required']) {
    expect(lobsteraiRestriction({ code, message: '会员专享，再次出现异常使用可能导致永久停用' })).toBeUndefined()
  }
  const date = '2099-01-01T00:00:00.000Z'
  expect(lobsteraiRestriction({ data: { accountAccess: { state: 'TEMP_RESTRICTED', restrictedUntil: date } } }))
    .toContain('2099-01-01 00:00:00 UTC')
  expect(lobsteraiRestriction({ error: { message: '账号暂时无法使用相关服务，预计于 2099-01-01 08:00:00 (UTC+08:00) 恢复。' } }))
    .toContain('2099-01-01 00:00:00 UTC')
  // H：本仓 `parseLobsteraiEnvelope` 是 **msg 优先**，且业务码也可能落在 data.code。
  expect(lobsteraiRestriction({ msg: '账号已被永久停用' })).toContain('账号受限')
  expect(lobsteraiRestriction({ code: 40302, data: { accountAccess: { state: 'BANNED' } } })).toContain('账号受限')
  expect(lobsteraiRestriction({ data: { code: 40302 } })).toContain('账号受限')
  expect(lobsteraiRestriction({ error: { msg: '账号存在异常行为，已被限制使用' } })).toContain('账号受限')
})

it('余额成功信封携带受限状态时，保存停用原因并阻止后续账号请求', async () => {
  let stopped = false
  const pool = {
    findAccount: () => ({ enabled: true, policyBlockedAtMs: stopped ? 123 : undefined }) as never,
    markAccountPolicyBlocked: vi.fn(async () => { stopped = true }),
  }
  const request = vi.fn(async () => Response.json({
    code: 0, data: { accountAccess: { state: 'TEMP_RESTRICTED' } },
  }))
  const guarded = guardedLobsteraiFetch(pool, 'test', request)
  await expect(guarded('https://example.invalid')).rejects.toThrow(/账号受限/)
  await expect(guarded('https://example.invalid')).rejects.toThrow(/已暂停访问/)
  expect(pool.markAccountPolicyBlocked).toHaveBeenCalledTimes(1)
  expect(request).toHaveBeenCalledTimes(1)
})

it('lobsteraiPaused 只看 policyBlockedAtMs：手动停用（enabled:false）不算暂停', () => {
  const disabled = { id: 'a', provider: 'lobsterai', credentialRef: 'LOBSTERAI_ACCOUNT_A', enabled: false, refreshable: true }
  const blocked = { ...disabled, enabled: true, policyBlockedAtMs: 123, policyBlockedMessage: '账号受限' }
  const pool = (entry: Record<string, unknown>) => ({
    findAccount: (id: string) => id === 'a' ? entry : undefined,
    listAccountsByProvider: () => [entry],
  })
  expect(lobsteraiPaused(pool(disabled) as never, 'a')).toBe(false)
  expect(lobsteraiPaused(pool(blocked) as never, 'a')).toBe(true)
  // 账号缺失 / 非 lobsterai：语义照旧（视为不可用）
  expect(lobsteraiPaused(pool(disabled) as never, 'missing')).toBe(true)
  expect(lobsteraiPaused({ findAccount: () => ({ ...disabled, provider: 'buddy' }) } as never, 'a')).toBe(true)
  // 无 id：不是「有池就暂停」；只有池里每个账号都 policyBlocked 才暂停
  expect(lobsteraiPaused({ listAccountsByProvider: () => [disabled] } as never)).toBe(false)
  expect(lobsteraiPaused({ listAccountsByProvider: () => [blocked] } as never)).toBe(true)
  expect(lobsteraiPaused({ listAccountsByProvider: () => [disabled, blocked] } as never)).toBe(false)
})

it('暂停时不启动签到，连版本查询也跳过（用 policyBlockedAtMs 表达暂停）', async () => {
  const version = vi.fn(async () => 'test')
  const impl = createProviderCredits({ lobsteraiClientVersion: version }).lobsterai!
  const outcome = await impl.claim!({}, { id: 'a', enabled: true, policyBlockedAtMs: 123 } as never, {} as never)
  expect(outcome.kind).toBe('failed')
  expect(version).not.toHaveBeenCalled()
})

it('手动停用（enabled:false）账号仍可查余额、签到、重测', async () => {
  const disabledEntry = {
    id: 'a', provider: 'lobsterai', credentialRef: 'LOBSTERAI_ACCOUNT_A', enabled: false, refreshable: true,
  }
  const resolveCredential = vi.fn(async () => undefined)
  const pool = {
    findAccount: (id: string) => id === 'a' ? disabledEntry : undefined,
    listAccountsByProvider: () => [disabledEntry],
    resolveCredentialForAccount: resolveCredential,
  }
  const requests: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
    const url = String(input)
    requests.push(url)
    if (url.includes('/api/client-activities/slot')) {
      return Response.json({ code: 0, msg: 'OK', data: { slotState: 'inactive', activity: {} } })
    }
    return Response.json({ code: 0, msg: 'OK', data: { totalCreditsRemaining: 42, creditItems: [] } })
  }))
  const version = vi.fn(async () => 'test')
  const impl = createProviderCredits({ lobsteraiClientVersion: version }).lobsterai!

  // ① 余额：guardedLobsteraiFetch 不再因 enabled:false 抛「已停用」
  const balance = await impl.fetchBalance!(makeCred(), { ...LOBSTERAI }, { accountPool: pool, accountId: 'a' } as never)
  expect(balance?.total).toBe(42)
  expect(requests.some(url => url.includes('/api/user/profile-summary'))).toBe(true)

  // ② 签到：claim 不再因 enabled:false 直接 failed；真的发了槽位查询
  const outcome = await impl.claim!(makeCred(), disabledEntry as never, { accountPool: pool, accountId: 'a' } as never)
  expect(outcome.kind).toBe('inactive')
  expect(version).toHaveBeenCalledTimes(1)
  expect(requests.some(url => url.includes('/api/client-activities/slot'))).toBe(true)

  // ③ 重测：makeDefaultProbe 不再因 enabled:false 短路 ⇒ 真的走到解析凭据
  const tested = await testAccount(pool as never, 'a', 'glm-5.2')
  expect(tested.ok).toBe(false)
  expect(String(tested.message)).toContain('凭据不可用')
  expect(resolveCredential).toHaveBeenCalledTimes(1)
})

it('同一账号并发 refreshForRequest 合并为单次刷新且双方拿到新凭据', async () => {
  const initial = makeCred({ access_token: 'AT-OLD' })
  const store = makeCredStore({ LOBSTERAI_ACCOUNT_A: JSON.stringify(initial) })
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  let refreshCalls = 0
  const fetcher = vi.fn(async (url: unknown) => {
    if (String(url).includes('api-overmind.youdao.com')) return okVersion()
    refreshCalls++
    await gate
    return okRefresh('AT-MERGED', 'RT-MERGED')
  }) as unknown as typeof fetch
  const auth = makeAuth(store, fetcher)
  const entry = { id: 'acc-a', provider: 'lobsterai', credentialRef: 'LOBSTERAI_ACCOUNT_A', enabled: true, refreshable: true }
  const pool = {
    findAccount: (id: string) => id === 'acc-a' ? entry : undefined,
    listAccountsByProvider: () => [entry],
    updateAccount: vi.fn(async () => {}),
  } as never

  const p1 = auth.refreshForRequest(pool, 'acc-a', initial)
  const p2 = auth.refreshForRequest(pool, 'acc-a', initial)
  await vi.waitFor(() => expect(refreshCalls).toBe(1))
  release()
  const [c1, c2] = await Promise.all([p1, p2])
  expect(refreshCalls).toBe(1)
  expect(c1.access_token).toBe('AT-MERGED')
  expect(c2.access_token).toBe('AT-MERGED')
})

it('后台 refreshAll 仅做过期对账时不会吞掉同时到达的强制续期', async () => {
  const fresh = makeCred({ access_token: 'AT-FRESH', expires_at: String(Date.now() + 7_200_000) })
  const store = makeCredStore({ LOBSTERAI_ACCOUNT_A: JSON.stringify(fresh) })
  let releaseUpdate!: () => void
  const updateGate = new Promise<void>((resolve) => { releaseUpdate = resolve })
  let updateStarted = false
  let refreshCalls = 0
  const fetcher = vi.fn(async (url: unknown) => {
    if (String(url).includes('api-overmind.youdao.com')) return okVersion()
    refreshCalls++
    return okRefresh('AT-FORCED', 'RT-FORCED')
  }) as unknown as typeof fetch
  const auth = makeAuth(store, fetcher)
  const entry = { id: 'acc-a', provider: 'lobsterai', credentialRef: 'LOBSTERAI_ACCOUNT_A', enabled: true, refreshable: true, expiresAt: Date.now() + 1_000 }
  const pool = {
    findAccount: (id: string) => id === 'acc-a' ? entry : undefined,
    listAccountsByProvider: () => [entry],
    listAccounts: async () => [entry],
    updateAccount: vi.fn(async () => {
      if (!updateStarted) {
        updateStarted = true
        await updateGate
      }
    }),
  } as never

  const bg = auth.refreshAll(pool)
  await vi.waitFor(() => expect(updateStarted).toBe(true))
  const forced = auth.refreshForRequest(pool, 'acc-a', fresh)
  releaseUpdate()
  await bg
  const updated = await forced
  expect(refreshCalls).toBe(1)
  expect(updated.access_token).toBe('AT-FORCED')
})

it('多账号池中账号 A 返回 401 时仅续期并重试 A，不触碰 B', async () => {
  const credA = makeCred({ access_token: 'AT-A', uid: 'uid-a', user_id: 'yid-a', uuid: 'uuid-a' })
  const credB = makeCred({ access_token: 'AT-B', uid: 'uid-b', user_id: 'yid-b', uuid: 'uuid-b' })
  const seenTokens: string[] = []
  const refreshedIds: string[] = []
  const entryA = { id: 'acc-a', provider: 'lobsterai', credentialRef: 'LOBSTERAI_ACCOUNT_A', enabled: true, refreshable: true }
  const entryB = { id: 'acc-b', provider: 'lobsterai', credentialRef: 'LOBSTERAI_ACCOUNT_B', enabled: true, refreshable: true }
  const adapter = new LobsteraiAdapter({
    credentialRef: credentialRef('LOBSTERAI_ACCESS_TOKEN'),
    resolveCredential: async (_m, _s, selection) => {
      if (selection) selection.accountId = 'acc-a'
      return credA
    },
    refresh: async (id) => {
      refreshedIds.push(id)
      return makeCred({ ...credA, access_token: 'AT-A-NEW' })
    },
    resolveClientVersion: async () => '2026.9.4',
    product: LOBSTERAI,
    fetchImpl: vi.fn(async (_url: unknown, init?: RequestInit) => {
      const token = new Headers(init?.headers).get('Authorization') ?? ''
      seenTokens.push(token)
      if (token === 'Bearer AT-A') return Response.json({ code: 401, message: 'unauthorized' }, { status: 401 })
      return okSse('from-a')
    }) as unknown as typeof fetch,
    accountPool: {
      findAccount: (id: string) => id === 'acc-a' ? entryA : id === 'acc-b' ? entryB : undefined,
      findAccountIdByCredential: async () => 'acc-a',
      getAvailableAccount: async () => ({ entry: entryB, credential: credB }),
      updateModelRateLimit: async () => {},
    } as never,
  })

  const { error } = await drain(adapter)
  expect(error).toBeUndefined()
  expect(refreshedIds).toEqual(['acc-a'])
  expect(seenTokens).toEqual(['Bearer AT-A', 'Bearer AT-A-NEW'])
})

it('在途刷新期间凭据被替换或账号被标受限时丢弃旧结果且不覆盖新凭据', async () => {
  const oldCred = makeCred({ access_token: 'AT-OLD', refresh_token: 'RT-OLD' })
  const replacedCred = makeCred({ access_token: 'AT-REPLACED', refresh_token: 'RT-REPLACED', uid: 'uid-2', user_id: 'yid-2', uuid: 'uuid-2' })
  const store = makeCredStore({ LOBSTERAI_ACCOUNT_A: JSON.stringify(oldCred) })
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  let refreshStarted = false
  const auth = makeAuth(store, vi.fn(async (url: unknown) => {
    if (String(url).includes('api-overmind.youdao.com')) return okVersion()
    refreshStarted = true
    await gate
    return okRefresh('AT-STALE', 'RT-STALE')
  }) as unknown as typeof fetch)
  // 「暂停」由 policyBlockedAtMs 表达（不再用 enabled:false —— 那是手动停用，
  // 续期绝不看 enabled）。
  let policyBlockedAtMs: number | undefined
  const entryNow = () => ({ id: 'acc-a', provider: 'lobsterai', credentialRef: 'LOBSTERAI_ACCOUNT_A', enabled: true, refreshable: true, policyBlockedAtMs })
  const pool = {
    findAccount: (id: string) => id === 'acc-a' ? entryNow() : undefined,
    listAccountsByProvider: () => [entryNow()],
    updateAccount: vi.fn(async () => {}),
  } as never

  const job1 = auth.refreshForRequest(pool, 'acc-a', oldCred)
  await vi.waitFor(() => expect(refreshStarted).toBe(true))
  await store.set('LOBSTERAI_ACCOUNT_A', JSON.stringify(replacedCred))
  release()
  await expect(job1).rejects.toBeInstanceOf(LobsteraiRestrictionError)
  expect(JSON.parse(store.store.get('LOBSTERAI_ACCOUNT_A')!).access_token).toBe('AT-REPLACED')

  refreshStarted = false
  const gate2 = new Promise<void>((resolve) => { release = resolve })
  const auth2 = makeAuth(store, vi.fn(async (url: unknown) => {
    if (String(url).includes('api-overmind.youdao.com')) return okVersion()
    refreshStarted = true
    await gate2
    return okRefresh('AT-STALE-2', 'RT-STALE-2')
  }) as unknown as typeof fetch)
  const job2 = auth2.refreshForRequest(pool, 'acc-a', replacedCred)
  await vi.waitFor(() => expect(refreshStarted).toBe(true))
  policyBlockedAtMs = 456
  release()
  await expect(job2).rejects.toBeInstanceOf(LobsteraiRestrictionError)
  expect(JSON.parse(store.store.get('LOBSTERAI_ACCOUNT_A')!).access_token).toBe('AT-REPLACED')
})

it('推理遇到会员 403 或普通 403 走旧路径：先续期一次重试，仍失败则换号完成，且不误封账号', async () => {
  for (const body of [
    { code: 'subscription_required', message: '会员专享模型' },
    { code: 403, message: 'forbidden' },
  ]) {
    const credA = makeCred({ access_token: 'AT-A', uid: 'uid-a', user_id: 'yid-a', uuid: 'uuid-a' })
    const credB = makeCred({ access_token: 'AT-B', uid: 'uid-b', user_id: 'yid-b', uuid: 'uuid-b' })
    const entryA = { id: 'acc-a', provider: 'lobsterai', enabled: true }
    const entryB = { id: 'acc-b', provider: 'lobsterai', enabled: true }
    const refreshed: string[] = []
    const seenTokens: string[] = []
    const markAccountPolicyBlocked = vi.fn(async () => {})
    const getAvailableAccount = vi.fn(async () => ({ entry: entryB, credential: credB }))
    const adapter = new LobsteraiAdapter({
      credentialRef: credentialRef('LOBSTERAI_ACCESS_TOKEN'),
      resolveCredential: async (_m, _s, selection) => {
        if (selection) selection.accountId = 'acc-a'
        return credA
      },
      refresh: async (id) => {
        refreshed.push(id)
        return makeCred({ ...credA, access_token: 'AT-A-NEW' })
      },
      resolveClientVersion: async () => '2026.9.4',
      product: LOBSTERAI,
      fetchImpl: vi.fn(async (_url: unknown, init?: RequestInit) => {
        const token = new Headers(init?.headers).get('Authorization') ?? ''
        seenTokens.push(token)
        if (token === 'Bearer AT-A' || token === 'Bearer AT-A-NEW') return Response.json(body, { status: 403 })
        return okSse('from-b')
      }) as unknown as typeof fetch,
      accountPool: {
        findAccount: (id: string) => id === 'acc-a' ? entryA : id === 'acc-b' ? entryB : undefined,
        findAccountIdByCredential: async () => 'acc-a',
        getAvailableAccount,
        markAccountPolicyBlocked,
        updateModelRateLimit: async () => {},
      } as never,
    })

    const { error, chunks } = await drain(adapter)
    expect(error).toBeUndefined()
    expect(chunks.length).toBeGreaterThan(0)
    // 403 ⇒ 续期一次（绑定原账号 A）→ 重试 A 仍 403 → 按 client 类换号到 B 成功
    expect(refreshed).toEqual(['acc-a'])
    expect(seenTokens).toEqual(['Bearer AT-A', 'Bearer AT-A-NEW', 'Bearer AT-B'])
    expect(getAvailableAccount).toHaveBeenCalledTimes(1)
    expect(markAccountPolicyBlocked).not.toHaveBeenCalled()
  }
})

it('续期遇到普通 403 抛 LobsteraiRestrictionError 且不误标 policyBlocked', async () => {
  const cred = makeCred({ access_token: 'AT-A' })
  const store = makeCredStore({ LOBSTERAI_ACCOUNT_A: JSON.stringify(cred) })
  const markAccountPolicyBlocked = vi.fn(async () => {})
  const auth = makeAuth(store, vi.fn(async (url: unknown) => {
    if (String(url).includes('api-overmind.youdao.com')) return okVersion()
    return Response.json({ code: 403, message: 'forbidden' }, { status: 403 })
  }) as unknown as typeof fetch)
  const pool = {
    findAccount: () => ({ id: 'acc-a', provider: 'lobsterai', credentialRef: 'LOBSTERAI_ACCOUNT_A', enabled: true, refreshable: true }),
    listAccountsByProvider: () => [{ id: 'acc-a', provider: 'lobsterai', credentialRef: 'LOBSTERAI_ACCOUNT_A', enabled: true, refreshable: true }],
    markAccountPolicyBlocked,
  } as never

  await expect(auth.refreshForRequest(pool, 'acc-a', cred)).rejects.toBeInstanceOf(LobsteraiRestrictionError)
  expect(markAccountPolicyBlocked).not.toHaveBeenCalled()
})

it('换号到账号 B 后若 B 返回 401，仅续期 B 一次并完成响应', async () => {
  const credA = makeCred({ access_token: 'AT-A', uid: 'uid-a', user_id: 'yid-a', uuid: 'uuid-a' })
  const credB = makeCred({ access_token: 'AT-B', uid: 'uid-b', user_id: 'yid-b', uuid: 'uuid-b' })
  const refreshed: string[] = []
  const seenTokens: string[] = []
  const entryA = { id: 'acc-a', provider: 'lobsterai', enabled: true }
  const entryB = { id: 'acc-b', provider: 'lobsterai', enabled: true }
  const adapter = new LobsteraiAdapter({
    credentialRef: credentialRef('LOBSTERAI_ACCESS_TOKEN'),
    resolveCredential: async (_m, _s, selection) => {
      if (selection) selection.accountId = 'acc-a'
      return credA
    },
    refresh: async (id) => {
      refreshed.push(id)
      return makeCred({ ...credB, access_token: 'AT-B-NEW' })
    },
    resolveClientVersion: async () => '2026.9.4',
    product: LOBSTERAI,
    fetchImpl: vi.fn(async (_url: unknown, init?: RequestInit) => {
      const token = new Headers(init?.headers).get('Authorization') ?? ''
      seenTokens.push(token)
      if (token === 'Bearer AT-A') return new Response('频率限制', { status: 429 })
      if (token === 'Bearer AT-B') return Response.json({ code: 401, message: 'expired' }, { status: 401 })
      return okSse('from-b')
    }) as unknown as typeof fetch,
    accountPool: {
      findAccount: (id: string) => id === 'acc-a' ? entryA : id === 'acc-b' ? entryB : undefined,
      findAccountIdByCredential: async () => 'acc-a',
      getAvailableAccount: async () => ({ entry: entryB, credential: credB }),
      updateModelRateLimit: async () => {},
    } as never,
  })

  const { error } = await drain(adapter)
  expect(error).toBeUndefined()
  expect(refreshed).toEqual(['acc-b'])
  expect(seenTokens).toEqual(['Bearer AT-A', 'Bearer AT-B', 'Bearer AT-B-NEW'])
})

it('lobsteraiSafeMessage 脱敏敏感字段、丢弃 HTML 与未知 JSON 并截断超长文本', () => {
  const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'signaturepart'].join('.')
  const raw = `Authorization: Bearer secret_token_12345 jwt=${jwt} cookie=sid_abc uid=user999 uuid=abc-123 mail=user@example.com phone=13800138000`
  const sanitized = lobsteraiSafeMessage(raw, 'fallback')
  expect(sanitized).not.toContain('secret_token_12345')
  expect(sanitized).not.toContain(jwt)
  expect(sanitized).not.toContain('sid_abc')
  expect(sanitized).not.toContain('user999')
  expect(sanitized).not.toContain('abc-123')
  expect(sanitized).not.toContain('user@example.com')
  expect(sanitized).not.toContain('13800138000')
  expect(sanitized).toContain('[REDACTED]')

  expect(lobsteraiSafeMessage('<!doctype html><html><body>502 Bad Gateway</body></html>', 'fallback')).toBe('fallback')
  expect(lobsteraiSafeMessage(JSON.stringify({ prompt: 'private user text', access_token: 'abc' }), 'fallback')).toBe('fallback')
  expect(lobsteraiSafeMessage(JSON.stringify({ code: 500, message: '参数非法' }), 'fallback')).toBe('code=500 参数非法')
  expect(lobsteraiSafeMessage('a'.repeat(20) + ' ' + 'b'.repeat(20), 'fallback', 15)).toHaveLength(16)
  expect(lobsteraiSafeMessage('a'.repeat(20) + ' ' + 'b'.repeat(20), 'fallback', 15).endsWith('…')).toBe(true)
})

it('G：fetchModels 的目录请求也过 guard —— 受限信号标记账号并停止', async () => {
  const cred = makeCred()
  const entry = { id: 'acc-a', provider: 'lobsterai', credentialRef: 'LOBSTERAI_ACCOUNT_A', enabled: true, refreshable: true }
  const markAccountPolicyBlocked = vi.fn(async () => {})
  const pool = {
    getAvailableAccount: async () => ({ entry, credential: cred }),
    findAccount: (id: string) => id === 'acc-a' ? entry : undefined,
    markAccountPolicyBlocked,
    listAccountsByProvider: () => [entry],
  }
  const fetcher = vi.fn(async () => Response.json({
    code: 40302, msg: '账号暂时无法使用相关服务', data: { accountAccess: { state: 'TEMP_RESTRICTED' } },
  }))
  const auth = makeAuth(makeCredStore(), fetcher as unknown as typeof fetch)
  const models = await auth.fetchModels(pool as never)
  expect(models).toEqual([])
  expect(fetcher).toHaveBeenCalled()
  expect(markAccountPolicyBlocked).toHaveBeenCalledTimes(1)
  expect(markAccountPolicyBlocked.mock.calls[0]![0]).toBe('acc-a')
})

it('E：后台 refreshAll 仍为 policyBlockedAtMs 的账号续期（暂停访问不停凭据保鲜）', async () => {
  const cred = makeCred({ expires_at: String(Date.now() + 600_000) })
  const store = makeCredStore({ LOBSTERAI_ACCOUNT_A: JSON.stringify(cred) })
  let refreshCalls = 0
  const fetcher = vi.fn(async (url: unknown) => {
    if (String(url).includes('api-overmind.youdao.com')) return okVersion()
    refreshCalls++
    return okRefresh('AT-RENEWED', 'RT-RENEWED')
  }) as unknown as typeof fetch
  const auth = makeAuth(store, fetcher)
  const entry = {
    id: 'acc-a', provider: 'lobsterai', credentialRef: 'LOBSTERAI_ACCOUNT_A',
    enabled: true, refreshable: true, policyBlockedAtMs: 123,
  }
  const pool = {
    listAccounts: async () => [entry],
    findAccount: () => entry,
    listAccountsByProvider: () => [entry],
    updateAccount: vi.fn(async () => {}),
  } as never

  await auth.refreshAll(pool)
  expect(refreshCalls).toBe(1)
  expect(JSON.parse(store.store.get('LOBSTERAI_ACCOUNT_A')!).access_token).toBe('AT-RENEWED')
})

it('M15：同账号跨进程续期（身份一致）⇒ 采用新凭据不抛错；身份变了才报错', async () => {
  const oldCred = makeCred({ access_token: 'AT-OLD', refresh_token: 'RT-OLD' })
  const newCred = makeCred({ ...oldCred, access_token: 'AT-OTHER', refresh_token: 'RT-OTHER' })

  const run = async (replacement: LobsteraiCredential) => {
    const store = makeCredStore({ LOBSTERAI_ACCOUNT_A: JSON.stringify(oldCred) })
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let started = false
    const auth = makeAuth(store, vi.fn(async (url: unknown) => {
      if (String(url).includes('api-overmind.youdao.com')) return okVersion()
      started = true
      await gate
      return okRefresh('AT-STALE', 'RT-STALE')
    }) as unknown as typeof fetch)
    const entry = { id: 'acc-a', provider: 'lobsterai', credentialRef: 'LOBSTERAI_ACCOUNT_A', enabled: true, refreshable: true }
    const pool = {
      findAccount: (id: string) => id === 'acc-a' ? entry : undefined,
      listAccountsByProvider: () => [entry],
      updateAccount: vi.fn(async () => {}),
    } as never
    const job = auth.refreshForRequest(pool, 'acc-a', oldCred)
    await vi.waitFor(() => expect(started).toBe(true))
    await store.set('LOBSTERAI_ACCOUNT_A', JSON.stringify(replacement))
    release()
    return { job, store }
  }

  const same = await run(newCred)
  const got = await same.job
  expect(got.access_token).toBe('AT-OTHER')
  expect(JSON.parse(same.store.store.get('LOBSTERAI_ACCOUNT_A')!).access_token).toBe('AT-OTHER')

  const changed = makeCred({
    ...oldCred, access_token: 'AT-OTHER', refresh_token: 'RT-OTHER',
    uid: 'uid-2', user_id: 'yid-2', uuid: 'uuid-2',
  })
  await expect((await run(changed)).job).rejects.toBeInstanceOf(LobsteraiRestrictionError)
})

it('M20：推理流在账号已被标受限（policyBlockedAtMs）时不再发起任何请求', async () => {
  const entry = { id: 'acc-a', provider: 'lobsterai', enabled: true, policyBlockedAtMs: 123 }
  const fetchImpl = vi.fn(async () => okSse())
  const adapter = new LobsteraiAdapter({
    credentialRef: credentialRef('LOBSTERAI_ACCESS_TOKEN'),
    resolveCredential: async (_m, _s, selection) => {
      if (selection) selection.accountId = 'acc-a'
      return makeCred({ access_token: 'AT-A' })
    },
    refresh: vi.fn(async () => undefined),
    resolveClientVersion: async () => '2026.9.4',
    product: LOBSTERAI,
    fetchImpl: fetchImpl as unknown as typeof fetch,
    accountPool: {
      findAccount: (id: string) => id === 'acc-a' ? entry : undefined,
      findAccountIdByCredential: async () => 'acc-a',
      getAvailableAccount: async () => null,
      updateModelRateLimit: async () => {},
    } as never,
  })
  const { error, chunks } = await drain(adapter)
  expect(error).toBeInstanceOf(LobsteraiRestrictionError)
  expect(error?.code).toBe('PERMISSION')
  expect(fetchImpl).not.toHaveBeenCalled()
  expect(chunks).toHaveLength(0)
})

it('M10：makeDefaultProbe 对 policyBlocked 的 LobsterAI 账号短路（不发起探测）', async () => {
  const blockedEntry = {
    id: 'acc-b', provider: 'lobsterai', credentialRef: 'LOBSTERAI_ACCOUNT_B', enabled: true, policyBlockedAtMs: 123,
  }
  const resolveBlocked = vi.fn(async () => undefined)
  const blockedPool = {
    findAccount: () => blockedEntry, listAccountsByProvider: () => [blockedEntry], resolveCredentialForAccount: resolveBlocked,
  } as never
  const blockedResult = await testAccount(blockedPool, 'acc-b', 'glm-5.2')
  expect(blockedResult.ok).toBe(false)
  expect(String(blockedResult.message)).toContain('受限')
  expect(resolveBlocked).not.toHaveBeenCalled()
})

it('M11：lobsteraiMembershipRequired 识别会员码/文案，不把额度耗尽当会员', () => {
  expect(lobsteraiMembershipRequired({ code: 'subscription_required' })).toBe(true)
  expect(lobsteraiMembershipRequired({ error: { code: 'membership_required' } })).toBe(true)
  expect(lobsteraiMembershipRequired({ message: '该模型为会员专享' })).toBe(true)
  expect(lobsteraiMembershipRequired({ msg: '订阅不足，请升级会员' })).toBe(true)
  expect(lobsteraiMembershipRequired({ message: '免费额度已用完，请升级套餐' })).toBe(false)
  expect(lobsteraiMembershipRequired({ code: 403, message: 'forbidden' })).toBe(false)
})

it('M18：consumeSse 的会员错误帧走换号重试（不是 PERMISSION 终止）', async () => {
  const credA = makeCred({ access_token: 'AT-A', uid: 'uid-a', user_id: 'yid-a', uuid: 'uuid-a' })
  const credB = makeCred({ access_token: 'AT-B', uid: 'uid-b', user_id: 'yid-b', uuid: 'uuid-b' })
  const entryA = { id: 'acc-a', provider: 'lobsterai', enabled: true }
  const entryB = { id: 'acc-b', provider: 'lobsterai', enabled: true }
  const seenTokens: string[] = []
  const adapter = new LobsteraiAdapter({
    credentialRef: credentialRef('LOBSTERAI_ACCESS_TOKEN'),
    resolveCredential: async (_m, _s, selection) => {
      if (selection) selection.accountId = 'acc-a'
      return credA
    },
    refresh: vi.fn(async () => undefined),
    resolveClientVersion: async () => '2026.9.4',
    product: LOBSTERAI,
    fetchImpl: vi.fn(async (_url: unknown, init?: RequestInit) => {
      const token = new Headers(init?.headers).get('Authorization') ?? ''
      seenTokens.push(token)
      if (token === 'Bearer AT-A') {
        return new Response(`data: ${JSON.stringify({ error: { message: '会员专享模型' } })}\n\n`, {
          status: 200, headers: { 'content-type': 'text/event-stream' },
        })
      }
      return okSse('from-b')
    }) as unknown as typeof fetch,
    accountPool: {
      findAccount: (id: string) => id === 'acc-a' ? entryA : id === 'acc-b' ? entryB : undefined,
      findAccountIdByCredential: async () => 'acc-a',
      getAvailableAccount: async () => ({ entry: entryB, credential: credB }),
      updateModelRateLimit: async () => {},
    } as never,
  })
  const { error, chunks } = await drain(adapter)
  expect(error).toBeUndefined()
  expect(seenTokens).toEqual(['Bearer AT-A', 'Bearer AT-B'])
  expect(chunks.length).toBeGreaterThan(0)
})

it('lobsteraiSafeMessage 的 detail 腿走 detailFieldText：嵌套 detail.message 不丢', () => {
  expect(lobsteraiSafeMessage(JSON.stringify({ message: '参数非法', detail: { message: 'nested detail' } }), 'fallback'))
    .toBe('参数非法 nested detail')
  expect(lobsteraiSafeMessage(JSON.stringify({ message: '参数非法', detail: 'plain detail' }), 'fallback'))
    .toBe('参数非法 plain detail')
})

it('resolveCredential 返回的 selection.accountId 被当作真实账号（优先于按 token 反查）', async () => {
  const credA = makeCred({ access_token: 'AT-A', uid: 'uid-a', user_id: 'yid-a', uuid: 'uuid-a' })
  const entryA = { id: 'acc-a', provider: 'lobsterai', enabled: true }
  const refreshed: string[] = []
  const adapter = new LobsteraiAdapter({
    credentialRef: credentialRef('LOBSTERAI_ACCESS_TOKEN'),
    resolveCredential: async (_m, _s, selection) => {
      if (selection) selection.accountId = 'acc-a'
      return credA
    },
    refresh: async (id) => {
      refreshed.push(id)
      return makeCred({ ...credA, access_token: 'AT-A-NEW' })
    },
    resolveClientVersion: async () => '2026.9.4',
    product: LOBSTERAI,
    fetchImpl: vi.fn(async (_url: unknown, init?: RequestInit) => {
      const token = new Headers(init?.headers).get('Authorization') ?? ''
      if (token === 'Bearer AT-A') return Response.json({ code: 401, message: 'unauthorized' }, { status: 401 })
      return okSse('ok')
    }) as unknown as typeof fetch,
    accountPool: {
      findAccount: (id: string) => id === 'acc-a' ? entryA : undefined,
      // 按 token 反查会给出**另一个**账号 id —— 必须用 selection.accountId 而不是它。
      findAccountIdByCredential: async () => 'wrong-account',
      getAvailableAccount: async () => null,
      updateModelRateLimit: async () => {},
    } as never,
  })
  const { error } = await drain(adapter)
  expect(error).toBeUndefined()
  expect(refreshed).toEqual(['acc-a'])
})

it('force 请求撞上在飞的后台续期失败时自己重试，不继承 leader 的 rejection', async () => {
  const fresh = makeCred({ access_token: 'AT-FRESH', expires_at: String(Date.now() + 600_000) })
  const store = makeCredStore({ LOBSTERAI_ACCOUNT_A: JSON.stringify(fresh) })
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  let calls = 0
  let firstStarted = false
  const fetcher = vi.fn(async (url: unknown) => {
    if (String(url).includes('api-overmind.youdao.com')) return okVersion()
    calls++
    if (calls === 1) {
      firstStarted = true
      await gate
      throw new Error('network down')
    }
    return okRefresh('AT-FORCED-2', 'RT-FORCED-2')
  }) as unknown as typeof fetch
  const auth = makeAuth(store, fetcher)
  const entry = {
    id: 'acc-a', provider: 'lobsterai', credentialRef: 'LOBSTERAI_ACCOUNT_A',
    enabled: true, refreshable: true, expiresAt: Date.now() + 600_000,
  }
  const pool = {
    findAccount: () => entry,
    listAccountsByProvider: () => [entry],
    listAccounts: async () => [entry],
    updateAccount: vi.fn(async () => {}),
  } as never

  const bg = auth.refreshAll(pool)
  await vi.waitFor(() => expect(firstStarted).toBe(true))
  const forced = auth.refreshForRequest(pool, 'acc-a', fresh)
  release()
  await bg
  const updated = await forced
  expect(calls).toBe(2)
  expect(updated.access_token).toBe('AT-FORCED-2')
})

it('stopLobsterai 落盘失败时保留原 mark 错误对象（cause）', async () => {
  const sentinel = new Error('disk full')
  const pool = { markAccountPolicyBlocked: vi.fn(async () => { throw sentinel }) }
  const err = await stopLobsterai(pool as never, 'acc-a', 'LobsterAI 账号受限').catch((e) => e as LobsteraiRestrictionError)
  expect(err).toBeInstanceOf(LobsteraiRestrictionError)
  expect(err.message).toContain('账号状态未能保存')
  expect(err.cause).toBe(sentinel)
})
