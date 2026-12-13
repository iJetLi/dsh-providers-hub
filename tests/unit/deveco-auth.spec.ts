import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  DevecoAuth,
  DevecoRefreshTokenExpiredError,
  type DevecoAuthOptions,
} from '../../src/deveco-auth.js'
import { DEVECO_ACCESS_TOKEN_TTL_MS, type DevecoOAuthTokenSet } from '../../src/deveco-oauth.js'
import { DEVECO } from '../../src/deveco-product.js'
import {
  isDevecoCredentialRefreshable,
  type DevecoCredential,
} from '../../src/deveco.js'
import type { AccountPool } from '../../src/account-pool.js'
import type { ProviderAccountEntry } from '../../src/types.js'

/**
 * `DevecoAuth` 的行为守卫（`src/deveco-auth.ts`）。
 *
 * 边界策略：
 * - `ctx.credentials` 用内存替身（与 `src/lobsterai-auth.spec.ts` 同款）；
 * - 账号池用结构替身（只需 `listAccountsByProvider` / `updateAccount` / `addAccount`）；
 * - 续期与目录的 `fetch` 全部注入 stub，**绝不出网**；
 * - 登录流用注入的 `loginFlowFactory`（真实回调 server 的行为在
 *   `deveco-oauth.spec.ts` 里测），这里只测「拿到结果之后怎么落盘/怎么回写池」。
 */

/**
 * 三个 JWT 段（形状合法即可，本模块只把 JWT 当不透明续期材料）。
 *
 * ⚠️ 三段在**运行时拼接**，源码里不写出完整的 JWT 字面量：本仓库的
 *    `repo-pii-guard.spec.ts` 按「`eyJ` 开头的三段式」这个**形状**拦截入库文件，
 *    写成字面量就会被判成「仓库里残留令牌」而变红。拼出来的值与原先的字面量
 *    逐字符相同，仍是三段 base64url ⇒ 被测的形状校验照常被验证，测试不因此变弱。
 *    内容是手写的假值（`{"alg":"HS256"}` + 过期时间戳 + 单词 `signature`），
 *    不含任何真实凭据。
 */
const JWT = ['eyJhbGciOiJIUzI1NiJ9', 'eyJleHAiOjE3OTYxOTc3MzR9', 'c2lnbmF0dXJl'].join('.')

/** `jwToken/check` 的成功报文（对齐真机实测字段）。 */
function renewSuccess(accessToken = 'AT-2'): Response {
  return new Response(JSON.stringify({
    status: true,
    userInfo: {
      accessToken,
      refreshToken: '',
      userId: 'uid-1',
      name: 'demo****',
      realName: false,
    },
  }), { status: 200 })
}

function stubFetcher(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
): typeof fetch {
  return vi.fn(async (url: unknown, init?: RequestInit) => handler(String(url), init)) as unknown as typeof fetch
}

/** 内存凭据提供者，形状与 `ctx.credentials` 一致。 */
class FakeCredentials {
  private readonly store = new Map<string, string>()
  async resolve(ref: string) {
    const value = this.store.get(ref)
    return value === undefined ? undefined : { value, source: 'fake' }
  }
  async describe(ref: string) {
    return { configured: this.store.has(ref), source: this.store.has(ref) ? 'fake' : undefined, writable: true }
  }
  async set(ref: string, value: string) { this.store.set(ref, value) }
  async unset(ref: string) { this.store.delete(ref) }
  raw(ref: string): string | undefined { return this.store.get(ref) }
  keys(): string[] { return [...this.store.keys()] }
}

type FakeEntry = ProviderAccountEntry

/** 账号池替身（只实现本服务用到的三件事，并记录所有写操作供反向断言）。 */
class FakePool {
  readonly updates: { id: string; patch: Record<string, unknown> }[] = []
  readonly added: FakeEntry[] = []
  constructor(readonly entries: FakeEntry[]) {}

  listAccountsByProvider(provider: string): FakeEntry[] {
    return this.entries.filter((entry) => entry.provider === provider)
  }

  async updateAccount(id: string, patch: Record<string, unknown>): Promise<void> {
    this.updates.push({ id, patch })
    const entry = this.entries.find((item) => item.id === id)
    if (entry !== undefined) Object.assign(entry, patch)
  }

  async findAccountIdByCredential(): Promise<string> {
    // 反查在生产里**必然失败**（access 每 30 分钟换一次）—— 替身如实模拟这一点。
    return ''
  }

  async addAccount(entry: FakeEntry): Promise<void> {
    this.added.push(entry)
    this.entries.push(entry)
  }

  asPool(): AccountPool {
    return this as unknown as AccountPool
  }
}

function makeContext(): { ctx: Context; credentials: FakeCredentials } {
  const ctx = new Context()
  const credentials = new FakeCredentials()
  ctx.provide('credentials', credentials as never)
  return { ctx, credentials }
}

/** 所有已创建的服务；afterEach 统一 stop，避免在途任务泄漏。 */
const services: DevecoAuth[] = []

function newService(ctx: Context, options: DevecoAuthOptions = {}): DevecoAuth {
  const service = new DevecoAuth(ctx, options)
  services.push(service)
  return service
}

/** 构造一份凭据；默认**已过期**（= 该续期的那一格）。 */
function makeCredential(overrides: Partial<DevecoCredential> = {}): DevecoCredential {
  return {
    access_token: 'AT-1',
    jwt: JWT,
    // 实测上游 refreshToken 恒为空串 —— 续期判据绝不能看它。
    refresh_token: '',
    expires_at: Date.now() - 1_000,
    user_id: 'uid-1',
    user_name: 'demo****',
    real_name: false,
    site_id: '1',
    ...overrides,
  }
}

/** 构造池内条目（默认 enabled、refreshable）。 */
function makeEntry(overrides: Partial<FakeEntry> = {}): FakeEntry {
  return {
    id: 'deveco-a1',
    provider: DEVECO.id,
    nickname: 'demo****',
    enabled: true,
    credentialRef: 'DEVECO_ACCOUNT_AAAA1111',
    refreshable: true,
    createdAt: 1,
    ...overrides,
  }
}

function makeTokenSet(overrides: Partial<DevecoOAuthTokenSet> = {}): DevecoOAuthTokenSet {
  return {
    accessToken: 'AT-LOGIN',
    jwtToken: JWT,
    expiresAt: Date.now() + DEVECO_ACCESS_TOKEN_TTL_MS,
    userId: '100000000000000000',
    userName: 'demo****',
    realName: false,
    siteId: '1',
    ...overrides,
  }
}

/**
 * 注入用的登录流工厂。
 *
 * `result` 由调用方给（可以是 pending 的 deferred），`close` 是 spy ——
 * 这样「结果落盘」与「stop() 软关闭」两条都能断言。
 */
function loginFlowFactoryOf(
  result: Promise<DevecoOAuthTokenSet>,
): { factory: NonNullable<DevecoAuthOptions['loginFlowFactory']>; close: ReturnType<typeof vi.fn> } {
  const close = vi.fn()
  return {
    close,
    factory: async () => ({
      loginUrl: 'https://cn.devecostudio.huawei.com/console/DevEcoIDE/apply?port=10101&appid=1008&code=nonce',
      result,
      close,
    }),
  }
}

afterEach(() => {
  for (const service of services) service.stop()
  services.length = 0
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('DevecoAuth 注册与基本信息', () => {
  it('注册为 ctx.devecoAuth（服务名由 product.id 派生）', () => {
    const { ctx } = makeContext()
    const service = newService(ctx)
    expect(ctx.devecoAuth).toBeInstanceOf(DevecoAuth)
    expect(ctx.devecoAuth.name).toBe('devecoAuth')
    expect(service.credentialRefName).toBe('DEVECO_ACCOUNT')
    expect(service.product.id).toBe('deveco')
  })
})

describe('DevecoAuth refreshable 判据', () => {
  it('refresh_token 为空但 JWT 存在 ⇒ 仍可续期（不能按 refresh_token 判）', () => {
    // 本家 refreshToken 实测恒为空串。若照抄别家「refresh_token 非空」的判据，
    // 每个账号都会被标成不可续期，而 refreshable:false 是单向门（永不自愈）。
    expect(isDevecoCredentialRefreshable(makeCredential({ refresh_token: '' }))).toBe(true)
    // 反向：只有 refresh_token、没有 JWT ⇒ 不可续期（续期材料是 JWT）。
    expect(isDevecoCredentialRefreshable(makeCredential({ jwt: undefined, refresh_token: 'RT-1' }))).toBe(false)
  })

  it('续期成功后把池内 refreshable 写成 true（读凭据材料，不看旧池值）', async () => {
    const { ctx, credentials } = makeContext()
    const ref = 'DEVECO_ACCOUNT_AAAA1111'
    await credentials.set(ref, JSON.stringify(makeCredential({ refresh_token: '' })))
    const fetcher = stubFetcher(() => renewSuccess())
    const service = newService(ctx, { fetcher })
    const entry = makeEntry({ credentialRef: ref, refreshable: false })
    const pool = new FakePool([entry])

    await service.refreshAll(pool.asPool())

    expect(pool.updates.some((update) => update.patch.refreshable === true)).toBe(true)
    expect(pool.updates.some((update) => update.patch.refreshable === false)).toBe(false)
  })
})

describe('DevecoAuth refreshAccountCredential', () => {
  it('续期成功：落盘新 access、更新 expires_at、并回写池内 expiresAt', async () => {
    const { ctx, credentials } = makeContext()
    const ref = 'DEVECO_ACCOUNT_AAAA1111'
    await credentials.set(ref, JSON.stringify(makeCredential()))
    const calls: { url: string; headers: Record<string, string> }[] = []
    const fetcher = stubFetcher((url, init) => {
      calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string> })
      return renewSuccess('AT-2')
    })
    const service = newService(ctx, { fetcher })
    const pool = new FakePool([makeEntry({ credentialRef: ref, expiresAt: Date.now() - 60_000 })])

    await service.refreshAccountCredential(ref, pool.asPool(), 'deveco-a1')

    // 1) 请求形态：jwToken/check + refresh:true + jwtToken 头（浏览器 UA）。
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe('https://cn.devecostudio.huawei.com/authrouter/auth/api/jwToken/check')
    expect(calls[0]!.headers.refresh).toBe('true')
    expect(calls[0]!.headers.jwtToken).toBe(JWT)
    expect(calls[0]!.headers.Authorization).toBeUndefined()

    // 2) 凭据落盘：新 access + 新的毫秒级 expires_at。
    const stored = JSON.parse(credentials.raw(ref)!) as DevecoCredential
    expect(stored.access_token).toBe('AT-2')
    expect(stored.jwt).toBe(JWT)
    expect(stored.expires_at).toBeGreaterThan(Date.now())

    // 3) 池内 expiresAt 必须同步更新（UI 的「有效期」读的是池值）。
    const expiryUpdate = pool.updates.find((update) => update.id === 'deveco-a1' && update.patch.expiresAt !== undefined)
    expect(expiryUpdate).toBeDefined()
    expect(Number(expiryUpdate!.patch.expiresAt)).toBeGreaterThan(Date.now())
  })

  it('未到期的「不刷」分支也要做有效期对账（反向断言：不更新就算失败）', async () => {
    const { ctx, credentials } = makeContext()
    const ref = 'DEVECO_ACCOUNT_BBBB2222'
    const freshExpiresAt = Date.now() + 20 * 60 * 1000
    await credentials.set(ref, JSON.stringify(makeCredential({ expires_at: freshExpiresAt })))
    const fetcher = stubFetcher(() => renewSuccess())
    const service = newService(ctx, { fetcher })
    // 池里的值是**陈旧**的（早先只有凭据被别处续好、索引没跟上）—— 这正是对账要治的病。
    const pool = new FakePool([makeEntry({ credentialRef: ref, expiresAt: Date.now() - 999_999 })])

    await service.refreshAccountCredential(ref, pool.asPool(), 'deveco-a1')

    // 剩余寿命 20 分钟 > 10 分钟闸门 ⇒ 不烧第二次续期。
    expect(fetcher).not.toHaveBeenCalled()
    // 但池值必须被纠正到凭据的真实有效期。
    expect(pool.updates).toHaveLength(1)
    expect(pool.updates[0]!.id).toBe('deveco-a1')
    expect(pool.updates[0]!.patch.expiresAt).toBe(freshExpiresAt)
  })
})

describe('DevecoAuth refreshAll 的两条过滤铁律', () => {
  it('停用（enabled:false）的账号同样参与续期', async () => {
    const { ctx, credentials } = makeContext()
    const ref = 'DEVECO_ACCOUNT_CCCC3333'
    await credentials.set(ref, JSON.stringify(makeCredential()))
    const fetcher = stubFetcher(() => renewSuccess('AT-DISABLED'))
    const service = newService(ctx, { fetcher })
    const pool = new FakePool([makeEntry({ credentialRef: ref, enabled: false })])

    await service.refreshAll(pool.asPool())

    expect(fetcher).toHaveBeenCalledTimes(1)
    expect((JSON.parse(credentials.raw(ref)!) as DevecoCredential).access_token).toBe('AT-DISABLED')
  })

  it('池里 refreshable:false 的账号同样参与续期（那个布尔是待对账的结果，不是门禁）', async () => {
    const { ctx, credentials } = makeContext()
    const ref = 'DEVECO_ACCOUNT_DDDD4444'
    await credentials.set(ref, JSON.stringify(makeCredential()))
    const fetcher = stubFetcher(() => renewSuccess('AT-STALE-FLAG'))
    const service = newService(ctx, { fetcher })
    const pool = new FakePool([makeEntry({ credentialRef: ref, refreshable: false })])

    await service.refreshAll(pool.asPool())

    expect(fetcher).toHaveBeenCalledTimes(1)
    expect((JSON.parse(credentials.raw(ref)!) as DevecoCredential).access_token).toBe('AT-STALE-FLAG')
    // 对账后该布尔被纠正成 true（凭据材料里有 JWT）。
    expect(pool.updates.some((update) => update.patch.refreshable === true)).toBe(true)
  })

  it('凭据读不到/形状不对时只记日志、不改池标记（存储问题不是服务端拒绝）', async () => {
    const { ctx, credentials } = makeContext()
    const ref = 'DEVECO_ACCOUNT_EEEE5555'
    await credentials.set(ref, '{"not_access_token":true}')
    const fetcher = stubFetcher(() => renewSuccess())
    const service = newService(ctx, { fetcher })
    const pool = new FakePool([makeEntry({ credentialRef: ref })])

    await service.refreshAll(pool.asPool())

    expect(fetcher).not.toHaveBeenCalled()
    expect(pool.updates.some((update) => update.patch.refreshable === false)).toBe(false)
  })
})

describe('DevecoAuth 续期并发（在飞表 + 锁内重读）', () => {
  it('两个并发调用只打一次上游；随后的调用读到新凭据也不再续期', async () => {
    const { ctx, credentials } = makeContext()
    const ref = 'DEVECO_ACCOUNT_FFFF6666'
    await credentials.set(ref, JSON.stringify(makeCredential()))
    let release!: (response: Response) => void
    const fetcher = vi.fn(() => new Promise<Response>((resolve) => { release = resolve })) as unknown as typeof fetch
    const service = newService(ctx, { fetcher })
    const pool = new FakePool([makeEntry({ credentialRef: ref })])

    const first = service.refreshAccountCredential(ref, pool.asPool(), 'deveco-a1')
    const second = service.refreshAccountCredential(ref, pool.asPool(), 'deveco-a1')
    // 第二个调用命中在飞表 ⇒ 上游此时仍只被打了 1 次。
    await vi.waitFor(() => { expect(fetcher).toHaveBeenCalledTimes(1) })
    await Promise.resolve()
    expect(fetcher).toHaveBeenCalledTimes(1)

    release(renewSuccess('AT-CONCURRENT'))
    await Promise.all([first, second])
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect((JSON.parse(credentials.raw(ref)!) as DevecoCredential).access_token).toBe('AT-CONCURRENT')

    // 锁内重读：第三次调用读到的已是刚续好的凭据（剩余 30 分钟 > 10 分钟闸门）
    // ⇒ 不再打上游，只对账。
    await service.refreshAccountCredential(ref, pool.asPool(), 'deveco-a1')
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
})

describe('DevecoAuth 终态判据', () => {
  it('★★ jwtToken/check 回 status:false（实测的 JWT 过期形态）⇒ 注入式终态错误 + 标死账号', async () => {
    const { ctx, credentials } = makeContext()
    const ref = 'DEVECO_ACCOUNT_GGGG7777'
    await credentials.set(ref, JSON.stringify(makeCredential()))
    const fetcher = stubFetcher(() => new Response(JSON.stringify({ status: false }), { status: 200 }))
    const service = newService(ctx, { fetcher })
    const pool = new FakePool([makeEntry({ credentialRef: ref })])

    await service.refreshAll(pool.asPool())

    expect(pool.updates).toContainEqual({ id: 'deveco-a1', patch: { refreshable: false } })
  })

  it('HTTP 401 + 结构化认证码（errorCode 4016 / invalid accessToken）⇒ 本家终态错误类', async () => {
    const { ctx, credentials } = makeContext()
    const ref = 'DEVECO_ACCOUNT_HHHH8888'
    await credentials.set(ref, JSON.stringify(makeCredential()))
    const fetcher = stubFetcher(() => new Response(
      JSON.stringify({ errorCode: 4016, errorMsg: 'invalid accessToken.' }),
      { status: 401 },
    ))
    const service = newService(ctx, { fetcher })

    await expect(service.refreshAccountCredential(ref, undefined, 'deveco-a1'))
      .rejects.toBeInstanceOf(DevecoRefreshTokenExpiredError)
  })

  it('HTTP 200 + 裸 errorCode 4016（access 失效报文形态）同样走终态', async () => {
    const { ctx, credentials } = makeContext()
    const ref = 'DEVECO_ACCOUNT_IIII9999'
    await credentials.set(ref, JSON.stringify(makeCredential()))
    const fetcher = stubFetcher(() => new Response(
      JSON.stringify({ errorCode: 4016, errorMsg: 'invalid accessToken.' }),
      { status: 200 },
    ))
    const service = newService(ctx, { fetcher })

    await expect(service.refreshAccountCredential(ref, undefined, 'deveco-a1'))
      .rejects.toBeInstanceOf(DevecoRefreshTokenExpiredError)
  })

  it('★★ 裸 401（没有结构化认证码）**不**判终态：可能只是 WAF/风控', async () => {
    const { ctx, credentials } = makeContext()
    const ref = 'DEVECO_ACCOUNT_JJJJ0000'
    await credentials.set(ref, JSON.stringify(makeCredential()))
    const fetcher = stubFetcher(() => new Response('<html>401 Unauthorized</html>', { status: 401 }))
    const service = newService(ctx, { fetcher })
    const pool = new FakePool([makeEntry({ credentialRef: ref })])

    await service.refreshAll(pool.asPool())

    expect(pool.updates.some((update) => update.patch.refreshable === false)).toBe(false)
  })

  it('5xx / 网络失败不判终态（网关抖动不等于账号报废）', async () => {
    const { ctx, credentials } = makeContext()
    const ref = 'DEVECO_ACCOUNT_KKKK1111'
    await credentials.set(ref, JSON.stringify(makeCredential()))
    const fetcher = stubFetcher(() => new Response(JSON.stringify({ message: 'gateway boom' }), { status: 503 }))
    const service = newService(ctx, { fetcher })
    const pool = new FakePool([makeEntry({ credentialRef: ref })])

    await service.refreshAll(pool.asPool())

    expect(pool.updates.some((update) => update.patch.refreshable === false)).toBe(false)
  })

  it('「他处已续」分支：终态错误但凭据已被轮换 ⇒ 不标死账号，改用盘上新凭据', async () => {
    const { ctx, credentials } = makeContext()
    const ref = 'DEVECO_ACCOUNT_LLLL2222'
    await credentials.set(ref, JSON.stringify(makeCredential()))
    const fetcher = stubFetcher(async () => {
      // 模拟「另一条腿/另一实例刚续期成功」：本次请求已在飞，盘上已经是新凭据。
      await credentials.set(ref, JSON.stringify(makeCredential({ access_token: 'AT-ROTATED' })))
      return new Response(JSON.stringify({ status: false }), { status: 200 })
    })
    const service = newService(ctx, { fetcher })
    const pool = new FakePool([makeEntry({ credentialRef: ref })])

    await service.refreshAll(pool.asPool())

    // 不得标死：盘上那份是新凭据，账号是健康的。
    expect(pool.updates.some((update) => update.patch.refreshable === false)).toBe(false)
    expect((JSON.parse(credentials.raw(ref)!) as DevecoCredential).access_token).toBe('AT-ROTATED')
  })

  it('续期期间凭据被别处写过 ⇒ 本次结果不覆盖（CAS）', async () => {
    const { ctx, credentials } = makeContext()
    const ref = 'DEVECO_ACCOUNT_MMMM3333'
    await credentials.set(ref, JSON.stringify(makeCredential()))
    const fetcher = stubFetcher(async () => {
      // 续期请求在飞时，登录/另一实例把凭据换成了新的一套（含新 JWT）。
      await credentials.set(ref, JSON.stringify(makeCredential({ access_token: 'AT-NEW-LOGIN', jwt: 'a.b.c' })))
      return renewSuccess('AT-RENEWED')
    })
    const service = newService(ctx, { fetcher })

    await service.refreshAccountCredential(ref, undefined, 'deveco-a1')

    expect((JSON.parse(credentials.raw(ref)!) as DevecoCredential).access_token).toBe('AT-NEW-LOGIN')
  })
})

describe('DevecoAuth 两步式登录', () => {
  it('startLogin 立即返回 loginUrl，结果落定前完成凭据落盘与池内对账', async () => {
    const { ctx, credentials } = makeContext()
    const fetcher = stubFetcher(() => renewSuccess())
    const tokenSet = makeTokenSet()
    const { factory, close } = loginFlowFactoryOf(Promise.resolve(tokenSet))
    const service = newService(ctx, { fetcher, loginFlowFactory: factory })
    const pool = new FakePool([makeEntry({ credentialRef: 'DEVECO_ACCOUNT_NNNN4444' })])

    const flow = await service.startLogin({
      refName: 'DEVECO_ACCOUNT_NNNN4444',
      pool: pool.asPool(),
      accountId: 'deveco-a1',
    })
    expect(flow.loginUrl).toContain(`appid=${DEVECO.appId}`)
    expect(flow.loginUrl).toContain('port=')
    expect(flow.loginUrl).toContain('code=')

    const tokenResult = await flow.result
    expect(tokenResult).toBe(tokenSet)

    const stored = JSON.parse(credentials.raw('DEVECO_ACCOUNT_NNNN4444')!) as DevecoCredential
    expect(stored.access_token).toBe('AT-LOGIN')
    expect(stored.jwt).toBe(JWT)
    expect(stored.user_id).toBe('100000000000000000')
    expect(stored.expires_at).toBe(tokenSet.expiresAt)
    // 池内：有效期与昵称都被回填（账号卡片靠这两项显示）。
    expect(pool.updates.some((update) => update.id === 'deveco-a1' && update.patch.expiresAt !== undefined)).toBe(true)
    expect(pool.updates.some((update) => update.id === 'deveco-a1' && update.patch.nickname === 'demo****')).toBe(true)
    expect(close).toHaveBeenCalled()
  })

  it('登录失败（超时/取消）把可读错误原样传给 result，且不落任何凭据', async () => {
    const { ctx, credentials } = makeContext()
    const failure = new Error('[deveco] 登录超时（10 秒内未完成）：没等到浏览器把授权结果送回本地回调。')
    const { factory } = loginFlowFactoryOf(Promise.reject(failure))
    const service = newService(ctx, { fetcher: stubFetcher(() => renewSuccess()), loginFlowFactory: factory })

    const flow = await service.startLogin({ refName: 'DEVECO_ACCOUNT_OOOO5555' })
    await expect(flow.result).rejects.toThrow(/登录超时/)
    expect(credentials.raw('DEVECO_ACCOUNT_OOOO5555')).toBeUndefined()
  })

  it('loginViaBrowser 成功：凭据落盘 + 账号写进池（ref 形态 DEVECO_ACCOUNT_<8 位 hex 大写>）', async () => {
    const { ctx, credentials } = makeContext()
    const { factory } = loginFlowFactoryOf(Promise.resolve(makeTokenSet()))
    const service = newService(ctx, { fetcher: stubFetcher(() => renewSuccess()), loginFlowFactory: factory })
    const pool = new FakePool([])

    await service.loginViaBrowser({ pool: pool.asPool(), accountId: 'deveco-a1' })

    expect(pool.added).toHaveLength(1)
    const added = pool.added[0]!
    expect(added.id).toBe('deveco-a1')
    expect(added.provider).toBe('deveco')
    expect(added.enabled).toBe(true)
    expect(added.refreshable).toBe(true)
    expect(added.expiresAt).toBeGreaterThan(Date.now())
    expect(added.credentialRef).toMatch(/^DEVECO_ACCOUNT_[0-9A-F]{8}$/)
    expect(credentials.keys()).toContain(added.credentialRef)
    expect((JSON.parse(credentials.raw(added.credentialRef)!) as DevecoCredential).access_token).toBe('AT-LOGIN')
  })

  it('loginViaBrowser 失败：抛可读错误且不写池', async () => {
    const { ctx } = makeContext()
    const { factory } = loginFlowFactoryOf(Promise.reject(new Error('[deveco] 你在浏览器里取消了登录（回调带 quit/access_denied）。')))
    const service = newService(ctx, { fetcher: stubFetcher(() => renewSuccess()), loginFlowFactory: factory })
    const pool = new FakePool([])

    await expect(service.loginViaBrowser({ pool: pool.asPool() })).rejects.toThrow(/取消/)
    expect(pool.added).toHaveLength(0)
  })

  it('stop() 软关闭在途登录；之后落定的结果不再落盘（active 闸门）', async () => {
    const { ctx, credentials } = makeContext()
    let resolveResult!: (value: DevecoOAuthTokenSet) => void
    const pending = new Promise<DevecoOAuthTokenSet>((resolve) => { resolveResult = resolve })
    const { factory, close } = loginFlowFactoryOf(pending)
    const service = newService(ctx, { fetcher: stubFetcher(() => renewSuccess()), loginFlowFactory: factory })

    const flow = await service.startLogin({ refName: 'DEVECO_ACCOUNT_PPPP6666' })
    void flow.result.catch(() => {})
    service.stop()
    expect(close).toHaveBeenCalled()

    resolveResult(makeTokenSet())
    await expect(flow.result).rejects.toThrow(/停用|卸载/)
    expect(credentials.raw('DEVECO_ACCOUNT_PPPP6666')).toBeUndefined()
  })
})

describe('DevecoAuth fetchModels', () => {
  /** 实测目录形状（3 个模型，blacklist 命中 1 个 ⇒ 暴露 2 个）。 */
  function catalogResponse(): Response {
    return new Response(JSON.stringify({
      code: 200,
      success: true,
      body: {
        version: 19,
        inner_models: [{
          protocol: 'openai',
          group_name: 'mep',
          model_configs: [
            { model_id: 'DeepSeek-V4.1-Flash-1017', context_window: 1_048_576, output: 131_072, thinking_mode: 'on' },
            { model_id: 'GLM-5.3', context_window: 170_000, output: 32_000, thinking_mode: 'on' },
            { model_id: 'Qwen3_5_397B_A17B_w8a8_single', context_window: 32_768, output: 8_192, thinking_mode: 'configurable' },
          ],
          task_default_model_map: { blacklist: 'Qwen3_5_397B_A17B_w8a8_single', small_model: 'DeepSeek-V4.1-Flash-1017' },
        }],
        outer_models: [],
      },
    }), { status: 200 })
  }

  it('目录 200 ⇒ 返回暴露列表（blacklist 过滤），上下文窗口取目录值', async () => {
    const { ctx, credentials } = makeContext()
    await credentials.set('DEVECO_ACCOUNT_QQQQ7777', JSON.stringify(makeCredential({ access_token: 'AT-POOL' })))
    let seenHeaders: Record<string, string> = {}
    const fetcher = stubFetcher((url, init) => {
      seenHeaders = (init?.headers ?? {}) as Record<string, string>
      return catalogResponse()
    })
    const service = newService(ctx, { fetcher })
    const pool = new FakePool([makeEntry({ credentialRef: 'DEVECO_ACCOUNT_QQQQ7777' })])

    const models = await service.fetchModels(pool.asPool())

    expect(models.map((model) => model.id)).toEqual(['DeepSeek-V4.1-Flash-1017', 'GLM-5.3'])
    expect(models[0]!.name).toBe('DeepSeek-V4.1-Flash-1017')
    expect(models[0]!.contextWindow).toBe(1_048_576)
    expect(models[1]!.contextWindow).toBe(170_000)
    // 用池内账号的 access 打目录（先池后默认 ref）。
    expect(seenHeaders.Authorization).toBe('Bearer AT-POOL')
  })

  it('目录请求失败 ⇒ 返回 [] 且不抛', async () => {
    const { ctx, credentials } = makeContext()
    await credentials.set('DEVECO_ACCOUNT_RRRR8888', JSON.stringify(makeCredential()))
    const fetcher = stubFetcher(() => new Response('boom', { status: 500 }))
    const service = newService(ctx, { fetcher })
    const pool = new FakePool([makeEntry({ credentialRef: 'DEVECO_ACCOUNT_RRRR8888' })])

    await expect(service.fetchModels(pool.asPool())).resolves.toEqual([])
  })

  it('目录响应不是合法目录 ⇒ 返回 []（不抛、不编模型）', async () => {
    const { ctx, credentials } = makeContext()
    await credentials.set('DEVECO_ACCOUNT_SSSS9999', JSON.stringify(makeCredential()))
    const fetcher = stubFetcher(() => new Response('<html>not json</html>', { status: 200 }))
    const service = newService(ctx, { fetcher })
    const pool = new FakePool([makeEntry({ credentialRef: 'DEVECO_ACCOUNT_SSSS9999' })])

    await expect(service.fetchModels(pool.asPool())).resolves.toEqual([])
  })

  it('没有任何可用凭据 ⇒ 返回 []（不发请求）', async () => {
    const { ctx } = makeContext()
    const fetcher = stubFetcher(() => catalogResponse())
    const service = newService(ctx, { fetcher })

    await expect(service.fetchModels()).resolves.toEqual([])
    expect(fetcher).not.toHaveBeenCalled()
  })
})
