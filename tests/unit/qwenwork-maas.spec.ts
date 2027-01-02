/**
 * tests/unit/qwenwork-maas.spec.ts —— MaaS Session Broker（T1→T2 铸造 / ttl/2 轮换 / 请求头）单测
 * 全程 mock fetch，零真实网络请求，零真实凭据读取。
 */
import { describe, expect, it, vi } from 'vitest'
import {
  QwenworkMaasHttpError,
  QwenworkMaasSessionBroker,
  maasRequestHeaders,
  normalizeDesktopSessionUuid,
  type QwenworkMaasBrokerOptions,
} from '../../src/qwenwork-maas.js'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const UUID_V5_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

const PRODUCT = {
  // `id` 必填（PR #311 双审把它从可选改必填：可选会给 `pickFetch` 留一条
  // 静默回落 `globalThis.fetch` 的口子，而那正是本 PR 在消的东西）。
  id: 'qwenwork',
  gatewayBaseUrl: 'https://gateway.qwenwork.test',
  clientVersion: '2.9.1',
  userAgent: 'QwenWork/2.9.1 (Windows; x64)',
}

interface FetchCall {
  url: string
  method: string
  headers: Record<string, string>
  body: Record<string, unknown> | undefined
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function makeFetchMock(handler: (call: FetchCall) => Promise<Response> | Response) {
  const calls: FetchCall[] = []
  const fn = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const method = (init?.method ?? 'GET').toUpperCase()
    const headers: Record<string, string> = {}
    new Headers(init?.headers).forEach((value, key) => {
      headers[key.toLowerCase()] = value
    })
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined
    const call: FetchCall = { url, method, headers, body }
    calls.push(call)
    return handler(call)
  })
  return { fetchImpl: fn as unknown as typeof fetch, calls }
}

function makeBroker(overrides: Partial<QwenworkMaasBrokerOptions> = {}) {
  const options: QwenworkMaasBrokerOptions = {
    product: PRODUCT,
    getHostToken: async () => ({ token: 't1-token-A', accountKey: 'acct-1', endpoint: 'ep-cn' }),
    ...overrides,
  }
  return new QwenworkMaasSessionBroker(options)
}

describe('normalizeDesktopSessionUuid', () => {
  it('标准 UUID 转小写；空值返回 undefined；非 UUID 映射为稳定的 v5 UUID', () => {
    expect(normalizeDesktopSessionUuid(undefined)).toBeUndefined()
    expect(normalizeDesktopSessionUuid('')).toBeUndefined()
    expect(normalizeDesktopSessionUuid('   ')).toBeUndefined()
    expect(normalizeDesktopSessionUuid('550E8400-E29B-41D4-A716-446655440000')).toBe(
      '550e8400-e29b-41d4-a716-446655440000',
    )
    const a = normalizeDesktopSessionUuid('session-123')
    const b = normalizeDesktopSessionUuid('session-123')
    expect(a).toBeDefined()
    expect(a).toBe(b)
    expect(a).toMatch(UUID_V5_RE)
    expect(normalizeDesktopSessionUuid('session-124')).not.toBe(a)
  })
})

describe('QwenworkMaasSessionBroker.resolve', () => {
  it('首次调 POST {gateway}/api/desktop-sessions 铸造 T2，baseUrl 去尾斜杠及末尾 /v1', async () => {
    const now = 1_700_000_000_000
    const { fetchImpl, calls } = makeFetchMock(() =>
      jsonResponse({
        access_token: 't2-token-1',
        base_url: 'https://maas-node.example.com/v1/',
        expires_at_ms: now + 100_000,
        ttl_ms: 100_000,
      }),
    )
    const broker = makeBroker({ fetchImpl, now: () => now })
    const cred = await broker.resolve('Session-123')

    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe('https://gateway.qwenwork.test/api/desktop-sessions')
    expect(calls[0].method).toBe('POST')
    expect(calls[0].headers['authorization']).toBe('Bearer t1-token-A')
    expect(calls[0].headers['content-type']).toBe('application/json')
    expect(calls[0].body?.session_id).toBe(normalizeDesktopSessionUuid('Session-123'))
    expect(calls[0].body?.client_type).toBe('desktop')
    expect(calls[0].body?.client_version).toBe('2.9.1')

    expect(cred.accessToken).toBe('t2-token-1')
    expect(cred.baseUrl).toBe('https://maas-node.example.com')
    expect(cred.sessionId).toBe(normalizeDesktopSessionUuid('Session-123'))
    expect(cred.expiresAtMs).toBe(now + 100_000)
    expect(cred.ttlMs).toBe(100_000)
  })

  it('未传 sessionId 时生成合法 UUID，并兼容 data 包裹的响应', async () => {
    const now = 1_700_000_000_000
    const { fetchImpl, calls } = makeFetchMock(() =>
      jsonResponse({
        data: {
          access_token: 't2-nested',
          base_url: 'https://maas-data.example.com/v1',
          expires_at_ms: now + 60_000,
          ttl_ms: 60_000,
        },
      }),
    )
    const broker = makeBroker({ fetchImpl, now: () => now })
    const cred = await broker.resolve()
    expect(cred.sessionId).toMatch(UUID_RE)
    expect(calls[0].body?.session_id).toBe(cred.sessionId)
    expect(cred.baseUrl).toBe('https://maas-data.example.com')
    expect(cred.accessToken).toBe('t2-nested')
  })

  it('响应缺 base_url 时抛错，绝不写死 api9 默认域名', async () => {
    const { fetchImpl } = makeFetchMock(() =>
      jsonResponse({ access_token: 't2-x', expires_at_ms: Date.now() + 60_000, ttl_ms: 60_000 }),
    )
    const broker = makeBroker({ fetchImpl })
    await expect(broker.resolve('s-no-base')).rejects.toThrow(/base_url/i)
  })

  it('响应缺 access_token 时抛错', async () => {
    const { fetchImpl } = makeFetchMock(() =>
      jsonResponse({ base_url: 'https://maas.example.com', ttl_ms: 60_000 }),
    )
    const broker = makeBroker({ fetchImpl })
    await expect(broker.resolve('s-no-token')).rejects.toThrow(/access_token/i)
  })

  it('非 200/201 响应（500 与 401）抛出带状态码的错误', async () => {
    const { fetchImpl } = makeFetchMock((call) => {
      return call.url.includes('fail500')
        ? jsonResponse({ error: 'boom' }, 500)
        : jsonResponse({ error: 'unauthorized' }, 401)
    })
    const b1 = makeBroker({ product: { ...PRODUCT, gatewayBaseUrl: 'https://fail500.test' }, fetchImpl })
    const b2 = makeBroker({ fetchImpl })
    await expect(b1.resolve('s-500')).rejects.toMatchObject({ status: 500 })
    await expect(b1.resolve('s-500')).rejects.toThrow(/500/)
    await expect(b2.resolve('s-401')).rejects.toMatchObject({ status: 401 })
    await expect(b2.resolve('s-401')).rejects.toThrow(/401/)
  })

  it('ttl/2 内复用缓存不发请求；超过 ttl/2 触发 exchange 并更新 T2', async () => {
    let now = 1_700_000_000_000
    const { fetchImpl, calls } = makeFetchMock((call) => {
      if (call.url.endsWith('/api/desktop-sessions')) {
        return jsonResponse({
          access_token: 't2-old',
          base_url: 'https://maas-rot.example.com/v1/',
          expires_at_ms: now + 100_000,
          ttl_ms: 100_000,
        })
      }
      if (call.url.endsWith('/v1/access-tokens/exchange')) {
        return jsonResponse({
          access_token: 't2-new',
          expires_at_ms: now + 100_000,
          ttl_ms: 100_000,
        })
      }
      throw new Error('unexpected url ' + call.url)
    })
    const broker = makeBroker({ fetchImpl, now: () => now })
    const first = await broker.resolve('conv-ttl')
    expect(first.accessToken).toBe('t2-old')

    now += 30_000
    const cached = await broker.resolve('conv-ttl')
    expect(cached.accessToken).toBe('t2-old')
    expect(calls).toHaveLength(1)

    now = 1_700_000_000_000 + 55_000
    const rotated = await broker.resolve('conv-ttl')
    expect(rotated.accessToken).toBe('t2-new')
    expect(calls).toHaveLength(2)
    expect(calls[1].url).toBe('https://maas-rot.example.com/v1/access-tokens/exchange')
    expect(calls[1].method).toBe('POST')
    expect(calls[1].headers['authorization']).toBe('Bearer t2-old')
    expect(calls[1].body).toEqual({ session_id: normalizeDesktopSessionUuid('conv-ttl'), ttl_ms: 100_000 })

    now += 1_000
    const reused = await broker.resolve('conv-ttl')
    expect(reused.accessToken).toBe('t2-new')
    expect(calls).toHaveLength(2)
  })

  it('exchange 缺 expires_at_ms / ttl_ms 时按原 ttl_ms 顺延，且兼容 data 包裹', async () => {
    let now = 1_700_000_000_000
    const { fetchImpl, calls } = makeFetchMock((call) => {
      if (call.url.endsWith('/api/desktop-sessions')) {
        return jsonResponse({
          access_token: 't2-a',
          base_url: 'https://maas-ext.example.com',
          expires_at_ms: now + 80_000,
          ttl_ms: 80_000,
        })
      }
      return jsonResponse({ data: { access_token: 't2-b' } })
    })
    const broker = makeBroker({ fetchImpl, now: () => now })
    await broker.resolve('conv-ext')
    now += 41_000
    const rotated = await broker.resolve('conv-ext')
    expect(rotated.accessToken).toBe('t2-b')
    expect(rotated.ttlMs).toBe(80_000)
    expect(rotated.expiresAtMs).toBe(now + 80_000)
    expect(calls).toHaveLength(2)
  })

  it('exchange 轮换失败时回退重新走 desktop-sessions 铸新 T2', async () => {
    let now = 1_700_000_000_000
    let mintCount = 0
    const { fetchImpl, calls } = makeFetchMock((call) => {
      if (call.url.endsWith('/api/desktop-sessions')) {
        mintCount += 1
        return jsonResponse({
          access_token: `t2-mint-${mintCount}`,
          base_url: 'https://maas-fb.example.com',
          expires_at_ms: now + 100_000,
          ttl_ms: 100_000,
        })
      }
      return jsonResponse({ error: 'exchange failed' }, 401)
    })
    const broker = makeBroker({ fetchImpl, now: () => now })
    const first = await broker.resolve('conv-fallback')
    expect(first.accessToken).toBe('t2-mint-1')
    now += 60_000
    const second = await broker.resolve('conv-fallback')
    expect(second.accessToken).toBe('t2-mint-2')
    expect(calls.map((c) => c.url)).toEqual([
      'https://gateway.qwenwork.test/api/desktop-sessions',
      'https://maas-fb.example.com/v1/access-tokens/exchange',
      'https://gateway.qwenwork.test/api/desktop-sessions',
    ])
  })

  it('singleflight：同一缓存键并发 3 个 resolve() 只发一次 desktop-sessions', async () => {
    const { fetchImpl, calls } = makeFetchMock(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
      return jsonResponse({
        access_token: 't2-shared',
        base_url: 'https://maas-sf.example.com',
        expires_at_ms: Date.now() + 60_000,
        ttl_ms: 60_000,
      })
    })
    const broker = makeBroker({ fetchImpl })
    const results = await Promise.all([broker.resolve('conv-sf'), broker.resolve('conv-sf'), broker.resolve('conv-sf')])
    expect(results.map((r) => r.accessToken)).toEqual(['t2-shared', 't2-shared', 't2-shared'])
    expect(calls).toHaveLength(1)

    const anon = makeBroker({ fetchImpl })
    await Promise.all([anon.resolve(), anon.resolve(), anon.resolve()])
    expect(calls).toHaveLength(2)
  })

  it('隔离：getHostToken 返回不同 T1 token 时缓存不串用', async () => {
    let t1 = 't1-account-1'
    const { fetchImpl, calls } = makeFetchMock((call) => {
      const token = call.headers['authorization'].replace('Bearer ', '')
      return jsonResponse({
        access_token: 't2-for-' + token,
        base_url: 'https://maas-iso.example.com',
        expires_at_ms: Date.now() + 100_000,
        ttl_ms: 100_000,
      })
    })
    const broker = makeBroker({ getHostToken: async () => ({ token: t1, accountKey: 'acct', endpoint: 'ep' }), fetchImpl })
    const a = await broker.resolve('shared-session')
    expect(a.accessToken).toBe('t2-for-t1-account-1')
    t1 = 't1-account-2'
    const b = await broker.resolve('shared-session')
    expect(b.accessToken).toBe('t2-for-t1-account-2')
    expect(calls).toHaveLength(2)
  })

  it('invalidate：accessToken 不匹配时保留缓存，匹配时或不传 accessToken 时清除', async () => {
    const { fetchImpl, calls } = makeFetchMock(() =>
      jsonResponse({
        access_token: 't2-cur',
        base_url: 'https://maas-inv.example.com',
        expires_at_ms: Date.now() + 100_000,
        ttl_ms: 100_000,
      }),
    )
    const broker = makeBroker({ fetchImpl })
    await broker.resolve('conv-inv')

    broker.invalidate('conv-inv', 't2-stale-old-token')
    await broker.resolve('conv-inv')
    expect(calls).toHaveLength(1)

    broker.invalidate('conv-inv', 't2-cur')
    await broker.resolve('conv-inv')
    expect(calls).toHaveLength(2)

    broker.invalidate('conv-inv')
    await broker.resolve('conv-inv')
    expect(calls).toHaveLength(3)
  })

  it('支持通过 fetchForEndpoint(endpoint) 获取底层 fetch', async () => {
    const { fetchImpl } = makeFetchMock(() =>
      jsonResponse({
        access_token: 't2-ep',
        base_url: 'https://maas-ep.example.com',
        expires_at_ms: Date.now() + 60_000,
        ttl_ms: 60_000,
      }),
    )
    const seenEndpoints: string[] = []
    const broker = makeBroker({
      fetchForEndpoint: (endpoint) => {
        seenEndpoints.push(endpoint)
        return fetchImpl
      },
    })
    const cred = await broker.resolve('s-ep')
    expect(cred.accessToken).toBe('t2-ep')
    expect(seenEndpoints).toEqual(['ep-cn'])
  })
})

describe('maasRequestHeaders', () => {
  it('包含 MaaS 专用头、v5/随机 UUID request-id、32 位 trace-id 及桌面来源常量', () => {
    const h = maasRequestHeaders({
      token: 't2-abc',
      sessionId: '550e8400-e29b-41d4-a716-446655440000',
      userAgent: 'QwenWork/2.9.1 (Windows; x64)',
    })
    expect(h['Authorization']).toBe('Bearer t2-abc')
    expect(h['Content-Type']).toBe('application/json')
    expect(h['Accept']).toBe('text/event-stream')
    expect(h['x-session-id']).toBe('550e8400-e29b-41d4-a716-446655440000')
    expect(h['x-mm-client-request-id']).toMatch(UUID_RE)
    expect(h['x-mm-client-trace-id']).toMatch(/^[0-9a-f]{32}$/)
    expect(h['x-mm-client-request-source']).toBe('qwenwork_desktop')
    expect(['windows', 'macos', 'linux', 'unknown']).toContain(h['x-mm-device-type'])
    expect(h['User-Agent']).toBe('QwenWork/2.9.1 (Windows; x64)')
    expect('anthropic-version' in h).toBe(false)

    const h2 = maasRequestHeaders({
      token: 't2-abc',
      sessionId: 's2',
      userAgent: '',
      anthropicVersion: '2023-06-01',
      accept: 'application/json',
      extraHeaders: { 'x-extra': '1' },
    })
    expect(h2['anthropic-version']).toBe('2023-06-01')
    expect(h2['Accept']).toBe('application/json')
    expect(h2['x-extra']).toBe('1')
    expect('User-Agent' in h2).toBe(false)
    expect(h2['x-mm-client-request-id']).not.toBe(h['x-mm-client-request-id'])
  })
})
describe('Fix Round 1 回归测试：代次竞态 / expires_at / endpoint / base_url 安全', () => {
  function deferred<T>() {
    let resolve!: (value: T) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<T>((res, rej) => {
      resolve = res
      reject = rej
    })
    return { promise, resolve, reject }
  }

  it('P0-1 场景1：在途 mint 期间 invalidate 后仍复用在途 Promise（不重复铸票），且迟到旧结果不污染缓存', async () => {
    const d1 = deferred<Response>()
    let n = 0
    const { fetchImpl, calls } = makeFetchMock(() => {
      n += 1
      if (n === 1) return d1.promise
      return jsonResponse({
        access_token: 't2-fresh-mint',
        base_url: 'https://maas-race.example.com',
        expires_at_ms: Date.now() + 100_000,
        ttl_ms: 100_000,
      })
    })
    const broker = makeBroker({ fetchImpl })

    const p1 = broker.resolve('race-s1')
    await vi.waitFor(() => expect(calls).toHaveLength(1))

    broker.invalidate('race-s1')
    const p2 = broker.resolve('race-s1')
    for (let i = 0; i < 10; i += 1) await Promise.resolve()
    expect(calls).toHaveLength(1)

    d1.resolve(jsonResponse({
      access_token: 't2-stale-mint',
      base_url: 'https://maas-race.example.com',
      expires_at_ms: Date.now() + 100_000,
      ttl_ms: 100_000,
    }))
    const r1 = await p1
    expect(r1.accessToken).toBe('t2-stale-mint')
    const r2 = await p2
    expect(r2.accessToken).toBe('t2-stale-mint')

    // 旧结果未写回缓存，再次 resolve 触发第 2 次铸票并落缓存
    const after = await broker.resolve('race-s1')
    expect(after.accessToken).toBe('t2-fresh-mint')
    expect(calls).toHaveLength(2)
  })

  it('P0-1 场景2：旧 exchange 挂起 → invalidate + 新 resolve 共享在途 exchange → 旧结果不覆盖缓存，后续重新铸 T2', async () => {
    let now = 1_700_000_000_000
    const exDeferred = deferred<Response>()
    const { fetchImpl, calls } = makeFetchMock((call) => {
      if (call.url.endsWith('/api/desktop-sessions')) {
        const isFirst = calls.filter((c) => c.url.endsWith('/api/desktop-sessions')).length === 1
        return jsonResponse({
          access_token: isFirst ? 't2-initial' : 't2-reminted',
          base_url: 'https://maas-exrace.example.com',
          expires_at_ms: now + 100_000,
          ttl_ms: 100_000,
        })
      }
      return exDeferred.promise
    })
    const broker = makeBroker({ fetchImpl, now: () => now })
    await broker.resolve('race-s2')
    expect(calls).toHaveLength(1)

    now += 60_000
    const pExchange = broker.resolve('race-s2')
    await vi.waitFor(() => expect(calls).toHaveLength(2))
    expect(calls[1].url).toContain('/v1/access-tokens/exchange')

    broker.invalidate('race-s2')
    const pFresh = broker.resolve('race-s2')

    exDeferred.resolve(jsonResponse({
      access_token: 'test-access-token',
      expires_at_ms: now + 100_000,
      ttl_ms: 100_000,
    }))
    const oldCaller = await pExchange
    expect(oldCaller.accessToken).toBe('test-access-token')
    const sharedCaller = await pFresh
    expect(sharedCaller.accessToken).toBe('test-access-token')
    expect(calls).toHaveLength(2)

    // 旧 exchange 结果未写回 cache，但 inflight 已清理 → 后续 resolve 铸新 T2
    const after = await broker.resolve('race-s2')
    expect(after.accessToken).toBe('t2-reminted')
    expect(calls).toHaveLength(3)
  })

  it('P1-1：exchange 响应兼容 expires_at（秒级）并按毫秒归一', async () => {
    let now = 1_700_000_000_000
    const { fetchImpl } = makeFetchMock((call) => {
      if (call.url.endsWith('/api/desktop-sessions')) {
        return jsonResponse({
          access_token: 't2-a',
          base_url: 'https://maas-exp.example.com',
          expires_at_ms: now + 100_000,
          ttl_ms: 100_000,
        })
      }
      return jsonResponse({
        access_token: 't2-sec',
        expires_at: Math.floor((now + 120_000) / 1000),
      })
    })
    const broker = makeBroker({ fetchImpl, now: () => now })
    await broker.resolve('exp-s')
    now += 60_000
    const rotated = await broker.resolve('exp-s')
    expect(rotated.accessToken).toBe('t2-sec')
    expect(rotated.expiresAtMs).toBe(Math.floor((now + 120_000) / 1000) * 1000)
  })

  it('P1-4：host.endpoint 为合法 http(s) URL 时优先请求该 origin，fetchForEndpoint 仍收到原 endpoint', async () => {
    const { fetchImpl, calls } = makeFetchMock(() =>
      jsonResponse({
        access_token: 't2-epurl',
        base_url: 'https://maas-epurl.example.com/v1/',
        expires_at_ms: Date.now() + 60_000,
        ttl_ms: 60_000,
      }),
    )
    const seen: string[] = []
    const broker = makeBroker({
      fetchImpl,
      getHostToken: async () => ({
        token: 't1',
        accountKey: 'acct-epurl',
        endpoint: 'https://endpoint-gateway.example.com:8443/',
      }),
      fetchForEndpoint: (ep) => {
        seen.push(ep)
        return fetchImpl
      },
    })
    await broker.resolve('s-epurl')
    expect(calls[0].url).toBe('https://endpoint-gateway.example.com:8443/api/desktop-sessions')
    expect(seen).toEqual(['https://endpoint-gateway.example.com:8443/'])
  })

  it('安全：base_url 为非 http(s) 协议（如 ftp://）时抛错', async () => {
    const { fetchImpl } = makeFetchMock(() =>
      jsonResponse({
        access_token: 't2-ftp',
        base_url: 'ftp://evil.example.com/v1',
        expires_at_ms: Date.now() + 60_000,
        ttl_ms: 60_000,
      }),
    )
    const broker = makeBroker({ fetchImpl })
    await expect(broker.resolve('s-ftp')).rejects.toThrow(/http/i)
  })

  it('invalidate 传旧 accessToken 时不误伤当前新缓存与在途请求', async () => {
    let tokenT2 = 't2-v1'
    const { fetchImpl, calls } = makeFetchMock(() =>
      jsonResponse({
        access_token: tokenT2,
        base_url: 'https://maas-inv2.example.com',
        expires_at_ms: Date.now() + 100_000,
        ttl_ms: 100_000,
      }),
    )
    const broker = makeBroker({ fetchImpl })
    await broker.resolve('s-protect')
    tokenT2 = 't2-v2'
    broker.invalidate('s-protect', 't2-v1')
    await broker.resolve('s-protect')
    expect(calls).toHaveLength(2)

    broker.invalidate('s-protect', 't2-v1')
    const again = await broker.resolve('s-protect')
    expect(again.accessToken).toBe('t2-v2')
    expect(calls).toHaveLength(2)
  })

  it('UUID 映射盐值与参考实现 dsh-qwenwork-session: 精确对齐', () => {
    expect(normalizeDesktopSessionUuid('session-123')).toBe('e2dbc8fe-da0c-55e7-bab5-c4e9f6559680')
  })
})
describe('缓存键回收', () => {
  it('C-L5：CachedSession 不再携带死字段 t1Fingerprint，缓存条目仅保留 credential 与 mintedAtMs', async () => {
    const { fetchImpl } = makeFetchMock(() =>
      jsonResponse({
        access_token: 't2-l5',
        base_url: 'https://maas-l5.example.com',
        expires_at_ms: Date.now() + 100_000,
        ttl_ms: 100_000,
      }),
    )
    const broker = makeBroker({ fetchImpl })
    await broker.resolve('l5-s')
    const internals = broker as unknown as { cache: Map<string, Record<string, unknown>> }
    const entry = [...internals.cache.values()][0]!
    expect(Object.prototype.hasOwnProperty.call(entry, 't1Fingerprint')).toBe(false)
    expect(Object.keys(entry).sort()).toEqual(['credential', 'mintedAtMs'])
  })

  it('C-L4：generations 不随 T1 轮换累积（mock 20 个 T1 后 size 不增长），且 invalidate 无在途时立即回收', async () => {
    let t1 = 't1-0'
    const { fetchImpl, calls } = makeFetchMock(() =>
      jsonResponse({
        access_token: 't2-' + t1,
        base_url: 'https://maas-gen.example.com',
        expires_at_ms: Date.now() + 100_000,
        ttl_ms: 100_000,
      }),
    )
    const broker = makeBroker({
      fetchImpl,
      getHostToken: async () => ({ token: t1, accountKey: 'acct-gen', endpoint: 'ep-cn' }),
    })
    const internals = broker as unknown as {
      generations: Map<string, number>
      cache: Map<string, unknown>
      inflight: Map<string, unknown>
    }
    let sizeAfterFirst = -1
    for (let i = 0; i < 20; i += 1) {
      t1 = 't1-' + i
      await broker.resolve('gen-s')
      broker.invalidate('gen-s')
      if (i === 0) sizeAfterFirst = internals.generations.size
    }
    expect(sizeAfterFirst).toBeLessThanOrEqual(1)
    expect(internals.generations.size).toBe(sizeAfterFirst)
    expect(internals.cache.size).toBeLessThanOrEqual(1)
    expect(internals.inflight.size).toBe(0)
    expect(calls).toHaveLength(20)
  })

  it('C-L4：pruneStaleKeys 回收旧 T1 在途结束后的 generations 条目，不打断旧 key 在途调用', async () => {
    let t1 = 't1-old'
    let n = 0
    let release: (() => void) | undefined
    const gate = new Promise<void>((res) => { release = res })
    const { fetchImpl, calls } = makeFetchMock(async (call) => {
      const tokenAtCall = call.headers.authorization?.replace(/^Bearer /, '') ?? ''
      n += 1
      if (n === 1) await gate
      return jsonResponse({
        access_token: 't2-' + tokenAtCall,
        base_url: 'https://maas-prune2.example.com',
        expires_at_ms: Date.now() + 100_000,
        ttl_ms: 100_000,
      })
    })
    const broker = makeBroker({
      fetchImpl,
      getHostToken: async () => ({ token: t1, accountKey: 'acct-prune', endpoint: 'ep-cn' }),
    })
    const internals = broker as unknown as {
      generations: Map<string, number>
      cache: Map<string, unknown>
      inflight: Map<string, unknown>
    }
    const pOld = broker.resolve('prune-s2')
    await vi.waitFor(() => expect(calls).toHaveLength(1))
    broker.invalidate('prune-s2')
    t1 = 't1-new'
    const pNew = broker.resolve('prune-s2')
    const fresh = await pNew
    expect(fresh.accessToken).toBe('t2-t1-new')
    // 旧 key 仍在途，不得提前删 generations（否则迟到结果会错误写回缓存）
    expect(internals.cache.has([...internals.cache.keys()][0]!)).toBe(true)
    release!()
    const stale = await pOld
    expect(stale.accessToken).toBe('t2-t1-old')
    await vi.waitFor(() => expect(internals.inflight.size).toBe(0))
    // 旧 key 在途已结束，generations 条目被回收；新 key 缓存保留
    expect(internals.generations.size).toBe(0)
  })

  it('缓存键回收：同 accountKey T1 变化时不无限堆积同会话旧键，invalidate 按规范化 sessionId 正确清理', async () => {
    let t1 = 't1-first'
    const { fetchImpl, calls } = makeFetchMock(() =>
      jsonResponse({
        access_token: 't2-' + t1,
        base_url: 'https://maas-prune.example.com',
        expires_at_ms: Date.now() + 100_000,
        ttl_ms: 100_000,
      }),
    )
    const broker = makeBroker({
      fetchImpl,
      getHostToken: async () => ({ token: t1, accountKey: 'same-acct', endpoint: 'ep-cn' }),
    })
    await broker.resolve('prune-s')
    t1 = 't1-second'
    await broker.resolve('prune-s')
    expect(calls).toHaveLength(2)
    broker.invalidate('prune-s')
    await broker.resolve('prune-s')
    expect(calls).toHaveLength(3)
  })
})

describe('Task 2 修复契约：默认超时 / 401 T1 自愈 / code / invalidate 并发安全 / TTL 兼容', () => {
  function deferred<T>() {
    let resolve!: (value: T) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<T>((res, rej) => {
      resolve = res
      reject = rej
    })
    return { promise, resolve, reject }
  }

  it('postJson 在无外部 signal 时注入默认 15s 超时，超时后 inflight 释放且后续可重新铸票', async () => {
    vi.useFakeTimers()
    try {
      let shouldHang = true
      const signalsSeen: Array<AbortSignal | undefined> = []
      const fn = vi.fn(async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        signalsSeen.push(init?.signal ?? undefined)
        if (shouldHang) {
          return new Promise<Response>((_res, reject) => {
            const sig = init?.signal
            if (!sig) return
            sig.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
          })
        }
        return jsonResponse({
          access_token: 't2-ok',
          base_url: 'https://maas-timeout.example.com',
          expires_at_ms: Date.now() + 600_000,
          ttl_ms: 600_000,
        })
      })
      const broker = makeBroker({ fetchImpl: fn as unknown as typeof fetch })

      const p1 = broker.resolve('timeout-s')
      const assertion1 = expect(p1).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof QwenworkMaasHttpError &&
          (err.status === 408 || /timeout|timed out/i.test(err.message)),
      )
      await vi.advanceTimersByTimeAsync(15_000)
      await assertion1
      expect(fn).toHaveBeenCalledTimes(1)
      expect(signalsSeen[0]).toBeInstanceOf(AbortSignal)

      shouldHang = false
      const cred = await broker.resolve('timeout-s')
      expect(cred.accessToken).toBe('t2-ok')
      expect(fn).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('外部传入 signal 主动 abort 时也会中断请求并释放 inflight', async () => {
    const fn = vi.fn(async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      return new Promise<Response>((_res, reject) => {
        if (init?.signal?.aborted) {
          reject(new DOMException('aborted', 'AbortError'))
          return
        }
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
      })
    })
    const broker = makeBroker({ fetchImpl: fn as unknown as typeof fetch })
    const ctrl = new AbortController()
    const p = broker.resolve('ext-abort-s', ctrl.signal)
    const assertion = expect(p).rejects.toBeDefined()
    await vi.waitFor(() => expect(fn).toHaveBeenCalledTimes(1))
    ctrl.abort()
    await assertion
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('desktop-sessions 返回 401 时调用 onHostAuthFailure，返回 true 后用新 T1 重试一次成功', async () => {
    let hostToken = 't1-old'
    const seenHosts: Array<{ token: string; accountKey: string; endpoint: string }> = []
    const { fetchImpl, calls } = makeFetchMock((call) => {
      if (call.headers.authorization === 'Bearer t1-old') {
        return jsonResponse({ code: 'UNAUTHORIZED', error: 'bad t1' }, 401)
      }
      return jsonResponse({
        access_token: 't2-fresh',
        base_url: 'https://maas-auth.example.com',
        ttl_ms: 600_000,
      })
    })
    const onHostAuthFailure = vi.fn(async (host: { token: string; accountKey: string; endpoint: string }) => {
      seenHosts.push(host)
      hostToken = 't1-new'
      return true
    })
    const broker = makeBroker({
      fetchImpl,
      getHostToken: async () => ({ token: hostToken, accountKey: 'acct-1', endpoint: 'ep-cn' }),
      onHostAuthFailure,
    })

    const cred = await broker.getSession('auth-s')
    expect(cred.accessToken).toBe('t2-fresh')
    expect(onHostAuthFailure).toHaveBeenCalledTimes(1)
    expect(seenHosts[0]).toEqual({ token: 't1-old', accountKey: 'acct-1', endpoint: 'ep-cn' })
    const dsCalls = calls.filter((c) => c.url.endsWith('/api/desktop-sessions'))
    expect(dsCalls).toHaveLength(2)
    expect(dsCalls[0].headers.authorization).toBe('Bearer t1-old')
    expect(dsCalls[1].headers.authorization).toBe('Bearer t1-new')
  })

  it('onHostAuthFailure 重试后仍 401 时不再重试并抛 status=401 的 QwenworkMaasHttpError（code 透传）', async () => {
    const { fetchImpl, calls } = makeFetchMock(() =>
      jsonResponse({ code: 'T1_REVOKED', error: 'still unauthorized' }, 401),
    )
    const onHostAuthFailure = vi.fn(async () => true)
    const broker = makeBroker({ fetchImpl, onHostAuthFailure })

    await expect(broker.getSession('auth-fail-s')).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof QwenworkMaasHttpError &&
        err.status === 401 &&
        err.code === 'T1_REVOKED'
    )
    expect(onHostAuthFailure).toHaveBeenCalledTimes(1)
    expect(calls.filter((c) => c.url.endsWith('/api/desktop-sessions'))).toHaveLength(2)
  })

  it('未配置 onHostAuthFailure 或返回 false 时不重试，直接抛保留 status=403 的错误且 body 脱敏截断', async () => {
    const { fetchImpl, calls } = makeFetchMock(() =>
      jsonResponse({ error_code: 'FORBIDDEN_T1', detail: 'x'.repeat(800), auth: 'Bearer sk-secretsecret' }, 403)
    )
    const brokerNoCb = makeBroker({ fetchImpl })
    await expect(brokerNoCb.resolve('auth-f-s')).rejects.toSatisfy(
      (err: unknown) => err instanceof QwenworkMaasHttpError && err.status === 403 && err.code === 'FORBIDDEN_T1'
    )

    const onHostAuthFailure = vi.fn(async () => false)
    const brokerFalse = makeBroker({ fetchImpl, onHostAuthFailure })
    let caught: unknown
    try {
      await brokerFalse.resolve('auth-f-s')
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(QwenworkMaasHttpError)
    expect((caught as QwenworkMaasHttpError).code).toBe('FORBIDDEN_T1')
    expect((caught as QwenworkMaasHttpError).body.length).toBeLessThanOrEqual(500)
    expect((caught as QwenworkMaasHttpError).body).not.toContain('sk-secretsecret')
    expect(onHostAuthFailure).toHaveBeenCalledTimes(1)
    expect(calls.filter((c) => c.url.endsWith('/api/desktop-sessions'))).toHaveLength(2)
  })

  it('有缓存触发 rotate 失败回退 mint 的 create 路径遇 401 同样触发 onHostAuthFailure 自愈', async () => {
    let now = 1_700_000_000_000
    let hostToken = 't1-first'
    const { fetchImpl, calls } = makeFetchMock((call) => {
      if (call.url.endsWith('/api/desktop-sessions')) {
        if (call.headers.authorization === 'Bearer t1-expired') {
          return jsonResponse({ error: 't1 expired on mint' }, 401)
        }
        return jsonResponse({
          access_token: 't2-from-' + call.headers.authorization?.slice('Bearer '.length),
          base_url: 'https://maas-rotate401.example.com',
          ttl_ms: 60_000,
        })
      }
      return jsonResponse({ error: 'exchange fail' }, 500)
    })
    const onHostAuthFailure = vi.fn(async () => {
      hostToken = 't1-refreshed'
      return true
    })
    const broker = makeBroker({
      fetchImpl,
      getHostToken: async () => ({ token: hostToken, accountKey: 'acct-1', endpoint: 'ep-cn' }),
      onHostAuthFailure,
    })

    const first = await broker.resolve('rot401-s')
    expect(first.accessToken).toBe('t2-from-t1-first')

    now += 40_000
    hostToken = 't1-expired'
    const second = await broker.resolve('rot401-s')
    expect(second.accessToken).toBe('t2-from-t1-refreshed')
    expect(onHostAuthFailure).toHaveBeenCalledTimes(1)
    const mintCalls = calls.filter((c) => c.url.endsWith('/api/desktop-sessions'))
    expect(mintCalls).toHaveLength(3)
  })

  it('并发共享在途换票时 invalidate 不打断 inflight、不重复发请求且旧结果不写回缓存', async () => {
    const d1 = deferred<Response>()
    const { fetchImpl, calls } = makeFetchMock(() => {
      if (calls.filter((c) => c.url.endsWith('/api/desktop-sessions')).length === 1) return d1.promise
      return jsonResponse({
        access_token: 't2-second-mint',
        base_url: 'https://maas-inv.example.com',
        ttl_ms: 600_000,
      })
    })
    const broker = makeBroker({ fetchImpl })

    const p1 = broker.getSession('inv-shared-s')
    await vi.waitFor(() => expect(calls).toHaveLength(1))
    broker.invalidate('inv-shared-s')
    const p2 = broker.getSession('inv-shared-s')
    await Promise.resolve()
    expect(calls.filter((c) => c.url.endsWith('/api/desktop-sessions'))).toHaveLength(1)

    d1.resolve(jsonResponse({
      access_token: 't2-in-1',
      base_url: 'https://maas-inv.example.com',
      ttl_ms: 600_000,
    }))
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1.accessToken).toBe('t2-in-1')
    expect(r2.accessToken).toBe('t2-in-1')

    const r3 = await broker.getSession('inv-shared-s')
    expect(r3.accessToken).toBe('t2-second-mint')
    expect(calls.filter((c) => c.url.endsWith('/api/desktop-sessions'))).toHaveLength(2)
    const r4 = await broker.getSession('inv-shared-s')
    expect(r4.accessToken).toBe('t2-second-mint')
    expect(calls.filter((c) => c.url.endsWith('/api/desktop-sessions'))).toHaveLength(2)
  })

  it('TTL 兼容 ttlMs、expires_in、ttl 与秒级/驼峰 expires_at_ms', async () => {
    let now = 1_700_000_000_000
    let mode: 'ttlMs' | 'expires_in' | 'ttl' | 'sec_expires_at_ms' | 'camel_expiresAtMs' = 'ttlMs'
    const { fetchImpl } = makeFetchMock(() => {
      const base = 'https://maas-ttl.example.com'
      if (mode === 'ttlMs') return jsonResponse({ access_token: 't2-1', base_url: base, ttlMs: 3_600_000 })
      if (mode === 'expires_in') return jsonResponse({ access_token: 't2-2', base_url: base, expires_in: 1800 })
      if (mode === 'ttl') return jsonResponse({ access_token: 't2-3', base_url: base, ttl: 1200 })
      if (mode === 'sec_expires_at_ms') {
        return jsonResponse({ access_token: 't2-4', base_url: base, expires_at_ms: Math.floor(now / 1000) + 600 })
      }
      return jsonResponse({ access_token: 't2-5', base_url: base, expiresAtMs: now + 500_000 })
    })
    const broker = makeBroker({ fetchImpl, now: () => now })

    const c1 = await broker.resolve('ttl-a')
    expect(c1.ttlMs).toBe(3_600_000)

    mode = 'expires_in'
    const c2 = await broker.resolve('ttl-b')
    expect(c2.ttlMs).toBe(1_800_000)
    expect(c2.expiresAtMs).toBe(now + 1_800_000)

    mode = 'ttl'
    const c3 = await broker.resolve('ttl-c')
    expect(c3.ttlMs).toBe(1_200_000)

    mode = 'sec_expires_at_ms'
    const c4 = await broker.resolve('ttl-d')
    expect(c4.expiresAtMs).toBe((Math.floor(now / 1000) + 600) * 1000)

    mode = 'camel_expiresAtMs'
    const c5 = await broker.resolve('ttl-e')
    expect(c5.expiresAtMs).toBe(now + 500_000)
    expect(c5.ttlMs).toBe(500_000)
  })

  it('exchange 响应 expires_in 与缺失过期字段按规则换算或按原 TTL 顺延', async () => {
    let now = 1_700_000_000_000
    let exchangeMode: 'sec' | 'none' = 'sec'
    const { fetchImpl } = makeFetchMock((call) => {
      if (call.url.endsWith('/api/desktop-sessions')) {
        return jsonResponse({ access_token: 't2-init', base_url: 'https://maas-ex2.example.com', ttlMs: 100_000 })
      }
      if (exchangeMode === 'sec') return jsonResponse({ access_token: 't2-ex-sec', expires_in: 600 })
      return jsonResponse({ access_token: 't2-ex-none' })
    })
    const broker = makeBroker({ fetchImpl, now: () => now })
    await broker.resolve('ex-ttl-s')
    now += 60_000
    const r1 = await broker.resolve('ex-ttl-s')
    expect(r1.accessToken).toBe('t2-ex-sec')
    expect(r1.ttlMs).toBe(600_000)
    expect(r1.expiresAtMs).toBe(now + 600_000)

    now += 310_000
    exchangeMode = 'none'
    const r2 = await broker.resolve('ex-ttl-s')
    expect(r2.accessToken).toBe('t2-ex-none')
    expect(r2.ttlMs).toBe(600_000)
    expect(r2.expiresAtMs).toBe(now + 600_000)
  })

  it('x-mm-device-type 与参考实现一致按平台映射（候选 does not hold 守卫）', () => {
    const h = maasRequestHeaders({ token: 't2-h', sessionId: 's-h', userAgent: '' })
    const expected = process.platform === 'win32'
      ? 'windows'
      : process.platform === 'darwin'
        ? 'macos'
        : process.platform === 'linux'
          ? 'linux'
          : 'unknown'
    expect(h['x-mm-device-type']).toBe(expected)
  })

  it('Fix Round 1：TTL 秒/毫秒判定（ttl/expires_in 及 <100000 按秒）与 ttl_ms 异常小值夹紧 30000ms', async () => {
    const now = 1_700_000_000_000
    type TtlCase = 'clamp' | 'ttl_3600' | 'ttl_90000' | 'ttl_120000' | 'expires_7200' | 'ttlms_1800'
    let mode: TtlCase = 'clamp'
    const { fetchImpl } = makeFetchMock(() => {
      const base = 'https://maas-ttl2.example.com'
      if (mode === 'clamp') return jsonResponse({ access_token: 't2-c1', base_url: base, ttl_ms: 500 })
      if (mode === 'ttl_3600') return jsonResponse({ access_token: 't2-c2', base_url: base, ttl: 3600 })
      if (mode === 'ttl_90000') return jsonResponse({ access_token: 't2-c3', base_url: base, ttl: 90_000 })
      if (mode === 'ttl_120000') return jsonResponse({ access_token: 't2-c4', base_url: base, ttl: 120_000 })
      if (mode === 'expires_7200') return jsonResponse({ access_token: 't2-c5', base_url: base, expires_in: 7200 })
      return jsonResponse({ access_token: 't2-c6', base_url: base, ttl_ms: 1800 })
    })
    const broker = makeBroker({ fetchImpl, now: () => now })

    const c1 = await broker.resolve('fix-ttl-clamp')
    expect(c1.ttlMs).toBe(30_000)
    expect(c1.expiresAtMs).toBe(now + 30_000)

    mode = 'ttl_3600'
    const c2 = await broker.resolve('fix-ttl-3600')
    expect(c2.ttlMs).toBe(3_600_000)

    mode = 'ttl_90000'
    const c3 = await broker.resolve('fix-ttl-90000')
    expect(c3.ttlMs).toBe(90_000_000)

    mode = 'ttl_120000'
    const c4 = await broker.resolve('fix-ttl-120000')
    expect(c4.ttlMs).toBe(120_000)

    mode = 'expires_7200'
    const c5 = await broker.resolve('fix-ttl-expires-7200')
    expect(c5.ttlMs).toBe(7_200_000)

    mode = 'ttlms_1800'
    const c6 = await broker.resolve('fix-ttlms-1800')
    expect(c6.ttlMs).toBe(1800)
  })
})
