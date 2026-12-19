import { Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { afterEach, expect, it, vi } from 'vitest'
import { LobsteraiAdapter } from '../../src/lobsterai-adapter.js'
import { LobsteraiAuth } from '../../src/lobsterai-auth.js'
import { LOBSTERAI } from '../../src/lobsterai-product.js'
import {
  guardedLobsteraiFetch,
  LobsteraiRestrictionError,
  lobsteraiRestriction,
  lobsteraiSafeMessage,
} from '../../src/lobsterai-safety.js'
import type { LobsteraiCredential } from '../../src/lobsterai.js'
import { createProviderCredits } from '../../src/provider-credits.js'

const createdServices: LobsteraiAuth[] = []

afterEach(() => {
  for (const service of createdServices) service.stop()
  createdServices.length = 0
  vi.clearAllMocks()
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
  await expect(guarded('https://example.invalid')).rejects.toThrow(/停用/)
  expect(pool.markAccountPolicyBlocked).toHaveBeenCalledTimes(1)
  expect(request).toHaveBeenCalledTimes(1)
})

it('暂停时不启动签到，连版本查询也跳过', async () => {
  const version = vi.fn(async () => 'test')
  const impl = createProviderCredits({ lobsteraiClientVersion: version }).lobsterai!
  const outcome = await impl.claim!({}, { id: 'a', enabled: false } as never, {} as never)
  expect(outcome.kind).toBe('failed')
  expect(version).not.toHaveBeenCalled()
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

it('在途刷新期间凭据被替换或账号停用时丢弃旧结果且不覆盖新凭据', async () => {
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
  let enabled = true
  const pool = {
    findAccount: (id: string) => id === 'acc-a' ? { id: 'acc-a', provider: 'lobsterai', credentialRef: 'LOBSTERAI_ACCOUNT_A', enabled, refreshable: true } : undefined,
    listAccountsByProvider: () => [{ id: 'acc-a', provider: 'lobsterai', credentialRef: 'LOBSTERAI_ACCOUNT_A', enabled, refreshable: true }],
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
  enabled = false
  release()
  await expect(job2).rejects.toBeInstanceOf(LobsteraiRestrictionError)
  expect(JSON.parse(store.store.get('LOBSTERAI_ACCOUNT_A')!).access_token).toBe('AT-REPLACED')
})

it('推理遇到会员 403 或未知 403 时抛 PERMISSION，不续期不换号也不误封账号', async () => {
  for (const body of [
    { code: 'subscription_required', message: '会员专享模型' },
    { code: 403, message: 'forbidden' },
  ]) {
    const refresh = vi.fn(async () => undefined)
    const markAccountPolicyBlocked = vi.fn(async () => {})
    const getAvailableAccount = vi.fn(async () => ({ entry: { id: 'acc-b', provider: 'lobsterai' }, credential: makeCred({ access_token: 'AT-B' }) }))
    const adapter = new LobsteraiAdapter({
      credentialRef: credentialRef('LOBSTERAI_ACCESS_TOKEN'),
      resolveCredential: async (_m, _s, selection) => {
        if (selection) selection.accountId = 'acc-a'
        return makeCred({ access_token: 'AT-A' })
      },
      refresh,
      resolveClientVersion: async () => '2026.9.4',
      product: LOBSTERAI,
      fetchImpl: vi.fn(async () => Response.json(body, { status: 403 })) as unknown as typeof fetch,
      accountPool: {
        findAccount: () => ({ id: 'acc-a', provider: 'lobsterai', enabled: true }),
        findAccountIdByCredential: async () => 'acc-a',
        getAvailableAccount,
        markAccountPolicyBlocked,
        updateModelRateLimit: async () => {},
      } as never,
    })

    const { error } = await drain(adapter)
    expect(error?.code).toBe('PERMISSION')
    expect(refresh).not.toHaveBeenCalled()
    expect(getAvailableAccount).not.toHaveBeenCalled()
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
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturepart'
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
