import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { CreditBalance } from '../../src/credits.js'
import {
  fetchQwenworkBalanceDetailed,
  type QwenworkCreditsProductLike,
  type QwenworkTokenCredentialLike,
} from '../../src/qwenwork-credits.js'

const product: QwenworkCreditsProductLike = {
  id: 'qwenwork',
  origin: 'https://qwenwork.example.com',
  gatewayBaseUrl: 'https://qwenwork.example.com/gateway',
  userAgent: 'QwenWork-Test/1.0',
}

const credential: QwenworkTokenCredentialLike = { access_token: 'test-access-token' }

function loadFixture(name: string): Record<string, unknown> {
  const raw = readFileSync(join(process.cwd(), 'tests', 'fixtures', 'qwenwork', name), 'utf8')
  return JSON.parse(raw) as Record<string, unknown>
}

const walletsFixture = loadFixture('wallets-personal.json')
const accountContextFixture = loadFixture('account-context-personal.json')

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

type RouteHandler = (url: string, init?: RequestInit) => Response | Promise<Response>

function makeFetcher(handler: RouteHandler): typeof fetch {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    return handler(url, init)
  }) as unknown as typeof fetch
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function defaultFetcherFor(wallets: unknown, context: unknown = accountContextFixture): typeof fetch {
  return makeFetcher((url) => {
    if (url.includes('/api/v1/adapter/user/wallets')) return jsonResponse(wallets)
    if (url.includes('/api/v1/adapter/user/account-context')) return jsonResponse(context)
    return jsonResponse({ code: 'ok' })
  })
}

function expectConservation(balance: CreditBalance): void {
  const activeSum = balance.packages
    .filter((p) => p.active)
    .reduce((s, p) => s + p.remaining, 0)
  expect(Math.abs(activeSum - balance.total)).toBeLessThan(0.01)
  const expiredSum = balance.packages
    .filter((p) => !p.active)
    .reduce((s, p) => s + p.remaining, 0)
  expect(Math.abs(expiredSum - balance.expiredTotal)).toBeLessThan(0.01)
  for (const p of balance.packages) {
    expect(Number.isFinite(p.remaining)).toBe(true)
    expect(Number.isFinite(p.total)).toBe(true)
  }
}

describe('fetchQwenworkBalanceDetailed', () => {
  it('1. 真机 fixture 正常解析：total ≈ 899.9989，3 个有效包带精确 deductionEndTime 且守恒', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = []
    const fetcher = makeFetcher((url, init) => {
      calls.push({ url, init })
      if (url.includes('/api/v1/adapter/user/wallets')) return jsonResponse(walletsFixture)
      if (url.includes('/api/v1/adapter/user/account-context')) return jsonResponse(accountContextFixture)
      throw new Error('unexpected url: ' + url)
    })

    const result = await fetchQwenworkBalanceDetailed(product, credential, fetcher)
    expect(result.error).toBeUndefined()
    expect(result.balance).not.toBeNull()
    const balance = result.balance!
    expect(balance.total).toBeCloseTo(899.9989, 6)

    const activePackages = balance.packages.filter((p) => p.active)
    expect(activePackages).toHaveLength(3)
    const data = (walletsFixture as any).data
    const expectedEnds = data.active_wallets.wallets.map((w: any) => Date.parse(w.valid_to))
    expect(activePackages.map((p) => p.deductionEndTime)).toEqual(expectedEnds)
    for (const p of balance.packages) {
      expect(p.totalKnown).toBe(false)
      expect(p.unit).toBe('credits')
    }
    expectConservation(balance)

    for (const call of calls) {
      const headers = new Headers(call.init?.headers)
      expect(headers.get('Authorization')).toBe('Bearer test-access-token')
      expect(headers.get('User-Agent')).toBe(product.userAgent)
      expect(headers.get('x-client-source')).toBe('desktop')
      expect(headers.get('x-mule-language')).toBe('zh-CN')
      expect(headers.get('content-type')).toBeNull()
    }
  })

  it('2. 过期钱包与 balance 为 0 的钱包：失效包保留 remaining 且计入 expiredTotal', async () => {
    const wallets = clone(walletsFixture) as any
    wallets.data.daily_credits.total_balance = 0
    wallets.data.monthly_credits.total_balance = 100
    wallets.data.longterm_credits.total_balance = 0
    wallets.data.active_wallets.wallets = [
      { balance: 100, valid_to: '2099-01-01T00:00:00+08:00' },
      { balance: 50, valid_to: '2020-01-01T00:00:00+08:00' },
      { balance: 0, valid_to: '2099-06-01T00:00:00+08:00' },
    ]
    const result = await fetchQwenworkBalanceDetailed(product, credential, defaultFetcherFor(wallets))
    expect(result.balance).not.toBeNull()
    const balance = result.balance!
    expect(balance.total).toBe(100)
    const active = balance.packages.filter((p) => p.active)
    expect(active).toHaveLength(1)
    expect(active[0].remaining).toBe(100)
    expect(balance.packages.some((p) => p.active && p.remaining === 0)).toBe(false)
    const inactive = balance.packages.filter((p) => !p.active)
    expect(inactive).toHaveLength(1)
    expect(inactive[0].remaining).toBe(50)
    expect(balance.expiredTotal).toBe(50)
    expectConservation(balance)
  })

  it('3. wallets 返回 HTTP 401 时 balance 为 null 且 error 提示重新登录（括号不嵌套）', async () => {
    const fetcher = makeFetcher((url) => {
      if (url.includes('/api/v1/adapter/user/wallets')) {
        return jsonResponse({ code: 'invalid_token', message: 'access token expired' }, 401)
      }
      return jsonResponse(accountContextFixture)
    })
    const result = await fetchQwenworkBalanceDetailed(product, credential, fetcher)
    expect(result.balance).toBeNull()
    expect(result.error).toBeTruthy()
    expect(result.error).toContain('401')
    expect(result.error).toContain('凭据已失效')
    expect(result.error).toContain('重新登录')
    expect(result.error).not.toMatch(/（[^）]*（/)
  })

  it('4. wallets 返回 HTTP 200 但 code 非 ok 时 balance 为 null（invalid_token 提示重新登录）', async () => {
    const fetcherInvalid = makeFetcher((url) => {
      if (url.includes('/api/v1/adapter/user/wallets')) {
        return jsonResponse({ code: 'invalid_token', message: 'bad token' }, 200)
      }
      return jsonResponse(accountContextFixture)
    })
    const r1 = await fetchQwenworkBalanceDetailed(product, credential, fetcherInvalid)
    expect(r1.balance).toBeNull()
    expect(r1.error).toContain('invalid_token')
    expect(r1.error).toContain('凭据已失效')
    expect(r1.error).toContain('重新登录')

    const fetcherBizErr = makeFetcher((url) => {
      if (url.includes('/api/v1/adapter/user/wallets')) {
        return jsonResponse({ code: 'quota_service_unavailable', message: 'downstream busy' }, 200)
      }
      return jsonResponse(accountContextFixture)
    })
    const r2 = await fetchQwenworkBalanceDetailed(product, credential, fetcherBizErr)
    expect(r2.balance).toBeNull()
    expect(r2.error).toContain('quota_service_unavailable')
  })

  it('5. account-context 网络抛错而 wallets 成功时仍正常返回余额', async () => {
    const fetcher = makeFetcher((url) => {
      if (url.includes('/api/v1/adapter/user/wallets')) return jsonResponse(walletsFixture)
      throw new Error('network down')
    })
    const result = await fetchQwenworkBalanceDetailed(product, credential, fetcher)
    expect(result.error).toBeUndefined()
    expect(result.balance).not.toBeNull()
    expect(result.balance!.total).toBeCloseTo(899.9989, 6)
  })

  it('6. active_wallets 缺失时回退三档包且每日积分 expiryUnknown 为 true', async () => {
    const wallets = clone(walletsFixture) as any
    delete wallets.data.active_wallets
    const result = await fetchQwenworkBalanceDetailed(product, credential, defaultFetcherFor(wallets))
    expect(result.balance).not.toBeNull()
    const balance = result.balance!
    expect(balance.total).toBeCloseTo(899.9989, 6)

    const daily = balance.packages.find((p) => p.name.includes('每日'))
    const monthly = balance.packages.find((p) => p.name.includes('月度'))
    const longterm = balance.packages.find((p) => p.name.includes('长期'))
    expect(daily?.expiryUnknown).toBe(true)
    expect(daily?.deductionEndTime).toBeUndefined()
    expect(daily?.totalKnown).toBe(false)
    expect(monthly?.deductionEndTime).toBe(Date.parse('2027-01-24T22:43:25+08:00'))
    expect(longterm?.deductionEndTime).toBeUndefined()
    expectConservation(balance)
  })

  it('6b. 偏差超过容差（明细 10 vs 三档 899.9989）时回退三档包', async () => {
    const wallets = clone(walletsFixture) as any
    wallets.data.active_wallets.wallets = [{ balance: 10, valid_to: '2099-01-01T00:00:00+08:00' }]
    const result = await fetchQwenworkBalanceDetailed(product, credential, defaultFetcherFor(wallets))
    expect(result.balance).not.toBeNull()
    expect(result.balance!.total).toBeCloseTo(899.9989, 6)
    expect(result.balance!.packages.some((p) => p.name.includes('月度'))).toBe(true)
    expectConservation(result.balance!)
  })

  it('7. 主路径走钱包明细时只请求 wallets 端点，不请求 account-context 与 enterprise/quota', async () => {
    const requestedUrls: string[] = []
    const fetcher = makeFetcher((url) => {
      requestedUrls.push(url)
      if (url.includes('/api/v1/adapter/user/wallets')) return jsonResponse(walletsFixture)
      throw new Error('unexpected url on main path: ' + url)
    })
    const result = await fetchQwenworkBalanceDetailed(product, credential, fetcher)
    expect(requestedUrls).toHaveLength(1)
    expect(requestedUrls.every((u) => u.includes('/api/v1/adapter/user/wallets'))).toBe(true)
    expect(requestedUrls.some((u) => u.includes('account-context'))).toBe(false)
    expect(requestedUrls.some((u) => u.includes('enterprise/quota'))).toBe(false)
    expect(result.error).toBeUndefined()
    expect(result.balance!.total).toBeCloseTo(899.9989, 6)
  })

  it('7b. 明细同时含活跃与已过期钱包且三档总额已扣除过期时，直接返回仅含 active 包的 packages 且总额守恒', async () => {
    const wallets = clone(walletsFixture) as any
    wallets.data.active_wallets.wallets = [
      { balance: 100, valid_to: '2099-01-01T00:00:00+08:00' },
      { balance: 50, valid_to: '2020-01-01T00:00:00+08:00' },
      { balance: 200, valid_to: '2099-06-01T00:00:00+08:00' },
    ]
    wallets.data.active_wallets.total = 3
    wallets.data.daily_credits.total_balance = 0
    wallets.data.monthly_credits.total_balance = 300
    wallets.data.longterm_credits.total_balance = 0
    const result = await fetchQwenworkBalanceDetailed(product, credential, defaultFetcherFor(wallets))
    expect(result.balance).not.toBeNull()
    expect(result.balance!.total).toBe(300)
    expect(result.balance!.expiredTotal).toBe(50)
    const activePkgs = result.balance!.packages.filter((p) => p.active)
    expect(activePkgs).toHaveLength(2)
    expect(activePkgs.reduce((s, p) => s + p.remaining, 0)).toBe(result.balance!.total)
    const expiredPkgs = result.balance!.packages.filter((p) => !p.active)
    expect(expiredPkgs).toHaveLength(1)
    expect(expiredPkgs[0].remaining).toBe(50)
    expectConservation(result.balance!)
  })

  it('7c. 分页截断回退时从 tierTotal 扣除明细可知的过期钱包余额，过期部分不生成 active 包', async () => {
    const wallets = clone(walletsFixture) as any
    wallets.data.active_wallets.wallets = [
      { balance: 100, valid_to: '2099-01-01T00:00:00+08:00' },
      { balance: 50, valid_to: '2020-01-01T00:00:00+08:00' },
      { balance: 200, valid_to: '2099-06-01T00:00:00+08:00' },
    ]
    wallets.data.active_wallets.total = 10
    wallets.data.daily_credits.total_balance = 0
    wallets.data.monthly_credits.total_balance = 300
    wallets.data.longterm_credits.total_balance = 50
    const result = await fetchQwenworkBalanceDetailed(product, credential, defaultFetcherFor(wallets))
    expect(result.balance).not.toBeNull()
    expect(result.balance!.total).toBe(300)
    expect(result.balance!.expiredTotal).toBe(50)
    expect(result.balance!.packages.every((p) => p.active)).toBe(true)
    expect(result.balance!.packages.reduce((s, p) => s + p.remaining, 0)).toBe(300)
  })

  it('8. 三档本身全缺时返回 null 余额与可读错误，绝不返回 total: 0', async () => {
    const result = await fetchQwenworkBalanceDetailed(product, credential, defaultFetcherFor({ code: 'ok', data: {} }))
    expect(result.balance).toBeNull()
    expect(result.error).toBeTruthy()
  })

  it('9. P0-1 小额 0.4 + 空 wallets 回退三档包返回 0.4 而非假 0', async () => {
    const wallets = clone(walletsFixture) as any
    wallets.data.daily_credits.total_balance = 0.4
    wallets.data.monthly_credits.total_balance = 0
    wallets.data.longterm_credits.total_balance = 0
    wallets.data.active_wallets = { wallets: [], total: 0, page_size: 20, page_number: 1 }
    const result = await fetchQwenworkBalanceDetailed(product, credential, defaultFetcherFor(wallets))
    expect(result.balance).not.toBeNull()
    expect(result.balance!.total).toBeCloseTo(0.4, 6)
    expectConservation(result.balance!)
  })

  it('10. P0-1 明细 1.3 vs 三档 0.4（差 0.9 ≤ 旧容差 1）回退三档包返回 0.4', async () => {
    const wallets = clone(walletsFixture) as any
    wallets.data.daily_credits.total_balance = 0.4
    wallets.data.monthly_credits.total_balance = 0
    wallets.data.longterm_credits.total_balance = 0
    wallets.data.active_wallets.wallets = [{ balance: 1.3, valid_to: '2099-01-01T00:00:00+08:00' }]
    const result = await fetchQwenworkBalanceDetailed(product, credential, defaultFetcherFor(wallets))
    expect(result.balance!.total).toBeCloseTo(0.4, 6)
    expect(result.balance!.packages.some((p) => p.name.includes('每日'))).toBe(true)
    expectConservation(result.balance!)
  })

  it('11. P0-1 分页截断（active_wallets.total > wallets.length）直接回退三档包', async () => {
    const wallets = clone(walletsFixture) as any
    wallets.data.active_wallets.total = 10
    const result = await fetchQwenworkBalanceDetailed(product, credential, defaultFetcherFor(wallets))
    expect(result.balance).not.toBeNull()
    expect(result.balance!.total).toBeCloseTo(899.9989, 6)
    expect(result.balance!.packages.some((p) => p.name.includes('长期'))).toBe(true)
    expectConservation(result.balance!)
  })

  it('12. P1-4 balance>0 但 valid_to 为 null / 缺失 / 非法字符串时回退三档包', async () => {
    for (const badWallet of [
      { balance: 100, valid_to: null },
      { balance: 100 },
      { balance: 100, valid_to: 'not-a-date' },
    ]) {
      const wallets = clone(walletsFixture) as any
      wallets.data.daily_credits.total_balance = 100
      wallets.data.monthly_credits.total_balance = 0
      wallets.data.longterm_credits.total_balance = 0
      wallets.data.active_wallets.wallets = [badWallet]
      const result = await fetchQwenworkBalanceDetailed(product, credential, defaultFetcherFor(wallets))
      expect(result.balance).not.toBeNull()
      expect(result.balance!.total).toBe(100)
      const daily = result.balance!.packages.find((p) => p.name.includes('每日'))
      expect(daily).toBeDefined()
      expect(daily!.deductionEndTime).toBeUndefined()
      expectConservation(result.balance!)
    }
  })

  it('13. P1-3 明细条目非对象或 balance 非有限数字时判明细不可信走三档回退', async () => {
    for (const badWallet of [null, 'broken', { balance: '100', valid_to: '2099-01-01T00:00:00Z' }, { balance: NaN, valid_to: '2099-01-01T00:00:00Z' }]) {
      const wallets = clone(walletsFixture) as any
      // 放入 balance 与三档总和一致的坏条目，确保不是因金额对账失败才回退
      const raw = badWallet !== null && typeof badWallet === 'object' && Number.isNaN((badWallet as any).balance)
        ? { balance: 'NaN-string', valid_to: '2099-01-01T00:00:00Z' }
        : badWallet
      wallets.data.active_wallets.wallets = [raw, ...(wallets.data.active_wallets.wallets as unknown[])]
      // 坏条目不应被当成 0 参与对账；即使合法部分与三档对得上也必须回退
      const result = await fetchQwenworkBalanceDetailed(product, credential, defaultFetcherFor(wallets))
      expect(result.balance).not.toBeNull()
      expect(result.balance!.packages.some((p) => p.name.includes('月度积分'))).toBe(true)
      expectConservation(result.balance!)
    }
  })

  it('14. P1-1 account-context 失败触发回退时月度包带 expiryUnknown 且未来刷新日不误用', async () => {
    const wallets = clone(walletsFixture) as any
    delete wallets.data.active_wallets
    // account-context 抛错：拿不到 next_refresh_date，月度包必须 expiryUnknown
    const fetcherFailCtx = makeFetcher((url) => {
      if (url.includes('/api/v1/adapter/user/wallets')) return jsonResponse(wallets)
      throw new Error('account-context timeout')
    })
    const r1 = await fetchQwenworkBalanceDetailed(product, credential, fetcherFailCtx)
    const monthly1 = r1.balance!.packages.find((p) => p.name.includes('月度'))!
    expect(monthly1).toBeDefined()
    expect(monthly1.expiryUnknown).toBe(true)
    expect(monthly1.deductionEndTime).toBeUndefined()
    expectConservation(r1.balance!)

    // next_refresh_date 早于当前时间：视为无效刷新参考，不设 deductionEndTime 并标 expiryUnknown
    const ctxPast = clone(accountContextFixture) as any
    ctxPast.data.plan.next_refresh_date = '2020-01-01T00:00:00+08:00'
    const r2 = await fetchQwenworkBalanceDetailed(product, credential, defaultFetcherFor(wallets, ctxPast))
    const monthly2 = r2.balance!.packages.find((p) => p.name.includes('月度'))!
    expect(monthly2.expiryUnknown).toBe(true)
    expect(monthly2.deductionEndTime).toBeUndefined()
    expectConservation(r2.balance!)
  })

  it('15. P2 回退三档包时跳过原本缺失或非数字的档位，不生成假 0 包', async () => {
    const wallets = clone(walletsFixture) as any
    delete wallets.data.active_wallets
    delete wallets.data.daily_credits
    wallets.data.monthly_credits.total_balance = 'oops'
    // longterm_credits.total_balance 保持 300
    const result = await fetchQwenworkBalanceDetailed(product, credential, defaultFetcherFor(wallets))
    expect(result.balance).not.toBeNull()
    expect(result.balance!.total).toBe(300)
    expect(result.balance!.packages).toHaveLength(1)
    expect(result.balance!.packages[0].name).toContain('长期')
    expectConservation(result.balance!)
  })

  it('16. 可选第 4 参 accountId 传入时不影响默认 fetcher 注入调用', async () => {
    const fetcher = defaultFetcherFor(walletsFixture)
    const result = await fetchQwenworkBalanceDetailed(product, credential, fetcher, 'acct-123')
    expect(result.balance).not.toBeNull()
  })

  it('17. 明细与三档差额落在容差内时以 activeSum 为 total 保证严格守恒', async () => {
    const wallets = clone(walletsFixture) as any
    wallets.data.daily_credits.total_balance = 0
    wallets.data.monthly_credits.total_balance = 100000
    wallets.data.longterm_credits.total_balance = 0
    wallets.data.active_wallets.wallets = [{ balance: 99995, valid_to: '2099-01-01T00:00:00+08:00' }]
    wallets.data.active_wallets.total = 1
    const result = await fetchQwenworkBalanceDetailed(product, credential, defaultFetcherFor(wallets))
    expect(result.balance).not.toBeNull()
    expect(result.balance!.total).toBe(99995)
    expectConservation(result.balance!)
  })

  it('18. 真实全 0 余额且空钱包时正常返回 total: 0', async () => {
    const wallets = clone(walletsFixture) as any
    wallets.data.daily_credits.total_balance = 0
    wallets.data.monthly_credits.total_balance = 0
    wallets.data.longterm_credits.total_balance = 0
    wallets.data.active_wallets = { wallets: [], total: 0, page_size: 20, page_number: 1 }
    const result = await fetchQwenworkBalanceDetailed(product, credential, defaultFetcherFor(wallets))
    expect(result.balance).not.toBeNull()
    expect(result.balance!.total).toBe(0)
    expectConservation(result.balance!)
  })

  it('19. Spec L101：无时区 YYYY-MM-DD HH:mm:ss 的 valid_to 按 +08:00 解析（带时区 ISO 仍走 Date.parse）', async () => {
    const wallets = clone(walletsFixture) as any
    wallets.data.daily_credits.total_balance = 0
    wallets.data.monthly_credits.total_balance = 100
    wallets.data.longterm_credits.total_balance = 0
    wallets.data.active_wallets.wallets = [
      { balance: 100, valid_to: '2099-01-01 00:00:00' },
    ]
    wallets.data.active_wallets.total = 1
    const result = await fetchQwenworkBalanceDetailed(product, credential, defaultFetcherFor(wallets))
    expect(result.balance).not.toBeNull()
    const active = result.balance!.packages.filter((p) => p.active)
    expect(active).toHaveLength(1)
    expect(active[0].deductionEndTime).toBe(Date.parse('2099-01-01T00:00:00+08:00'))
    expectConservation(result.balance!)
  })

  it('20. Spec L100：回退三档包继承各档位非过期钱包的最大 deductionEndTime，过期钱包不参与继承', async () => {
    const wallets = clone(walletsFixture) as any
    const futureA = '2099-01-01T00:00:00+08:00'
    const futureB = '2099-06-01T00:00:00+08:00'
    const futureC = '2099-09-01T00:00:00+08:00'
    const past = '2020-01-01T00:00:00+08:00'
    wallets.data.active_wallets.wallets = [
      { balance: 10, valid_to: futureA, period_type: 'monthly_credits' },
      { balance: 20, valid_to: futureB, period_type: 'monthly_credits' },
      { balance: 5, valid_to: futureC, period_type: 'monthly_credits' },
      { balance: 50, valid_to: past, period_type: 'monthly_credits' },
      { balance: 30, valid_to: futureC, period_type: 'longterm_credits' },
      { balance: 70, valid_to: past, period_type: 'longterm_credits' },
    ]
    wallets.data.active_wallets.total = 6
    // 明细活跃和 65 与三档 800 严重不一致 ⇒ 走回退三档包
    wallets.data.daily_credits.total_balance = 0
    wallets.data.monthly_credits.total_balance = 500
    wallets.data.longterm_credits.total_balance = 300
    const result = await fetchQwenworkBalanceDetailed(product, credential, defaultFetcherFor(wallets))
    expect(result.balance).not.toBeNull()
    const monthly = result.balance!.packages.find((p) => p.name.includes('月度'))!
    const longterm = result.balance!.packages.find((p) => p.name.includes('长期'))!
    expect(monthly.deductionEndTime).toBe(Date.parse(futureC))
    expect(monthly.expiryUnknown).toBeUndefined()
    expect(longterm.deductionEndTime).toBe(Date.parse(futureC))
    expect(longterm.expiryUnknown).toBeUndefined()
    // 回退路径 packages 全为 active 包（无 inactive 包），守恒口径为 active 包之和 === total
    const activeSum = result.balance!.packages.filter((p) => p.active).reduce((s, p) => s + p.remaining, 0)
    expect(Math.abs(activeSum - result.balance!.total)).toBeLessThan(0.01)
    expect(result.balance!.expiredTotal).toBe(120)
  })
})

describe('积分属性测试（Spec L114，固定种子 PRNG 10,000 轮）', () => {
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

  it('10,000 轮随机钱包/三档：totalKnown 恒 false、余额守恒、过期钱包不复活为 NEVER', async () => {
    const rand = mulberry32(20261226)
    const realNow = Date.now()
    const DAY = 86_400_000
    const tiers = ['daily_credits', 'monthly_credits', 'longterm_credits'] as const
    for (let iter = 0; iter < 10_000; iter++) {
      const walletCount = Math.floor(rand() * 5)
      const wallets: Record<string, unknown>[] = []
      for (let i = 0; i < walletCount; i++) {
        const roll = rand()
        const balance = roll < 0.1 ? 0 : roll < 0.2 ? -5 : Math.round(rand() * 5000) / 10
        const timeRoll = rand()
        let validTo: unknown
        if (timeRoll < 0.35) validTo = new Date(realNow - DAY * (1 + rand() * 30)).toISOString()
        else if (timeRoll < 0.85) validTo = new Date(realNow + DAY * (1 + rand() * 60)).toISOString()
        else if (timeRoll < 0.92) validTo = new Date(realNow + DAY * (1 + rand() * 60)).toISOString().replace('T', ' ').replace(/\..*Z$/, '')
        else validTo = rand() < 0.5 ? null : 'not-a-date'
        const w: Record<string, unknown> = { balance, valid_to: validTo }
        if (rand() < 0.6) w.period_type = tiers[Math.floor(rand() * 3)]!
        wallets.push(w)
      }
      const tierVals: Record<string, unknown> = {}
      for (const key of tiers) {
        const r = rand()
        tierVals[key] = r < 0.08 ? undefined : r < 0.12 ? 'oops' : Math.round(rand() * 5000) / 10
      }
      const reportedTotal = rand() < 0.15 ? wallets.length + Math.floor(rand() * 3) : wallets.length
      const payload = {
        code: 'ok',
        data: {
          active_wallets: { wallets, total: reportedTotal },
          daily_credits: { total_balance: tierVals.daily_credits },
          monthly_credits: { total_balance: tierVals.monthly_credits },
          longterm_credits: { total_balance: tierVals.longterm_credits },
        },
      }
      const fetcher = makeFetcher((url) => {
        if (url.includes('/api/v1/adapter/user/wallets')) return jsonResponse(payload)
        return jsonResponse({ code: 'ok', data: { plan: {} } })
      })
      const result = await fetchQwenworkBalanceDetailed(product, credential, fetcher)
      if (result.balance === null) {
        // 三档全缺（全 undefined / 非数字）时返回 null 错误，属合法分支
        const anyFinite = tiers.some((k) => typeof tierVals[k] === 'number' && Number.isFinite(tierVals[k] as number))
        expect(anyFinite, 'unexpected null balance at iter ' + iter).toBe(false)
        continue
      }
      const balance = result.balance
      // ① 所有输出 package 的 totalKnown 恒为 false
      for (const p of balance.packages) {
        expect(p.totalKnown, 'totalKnown at iter ' + iter).toBe(false)
        expect(Number.isFinite(p.remaining), 'finite remaining at iter ' + iter).toBe(true)
      }
      // 期望路径与余额
      const tierTotal = tiers.reduce((s, k) => {
        const v = tierVals[k]
        return s + (typeof v === 'number' && Number.isFinite(v) ? v : 0)
      }, 0)
      let activeSum = 0
      let expiredSum = 0
      let detailTrusted = true
      const tierActiveMax: Record<string, number> = {}
      for (const w of wallets) {
        const b = w.balance as number
        if (!(typeof b === 'number' && Number.isFinite(b)) || b <= 0) {
          if (!(typeof b === 'number' && Number.isFinite(b))) detailTrusted = false
          continue
        }
        const endMs = typeof w.valid_to === 'string' ? (w.valid_to.includes(' ') && !/[Zz]|[+-]\d{2}:\d{2}$/.test(w.valid_to) ? Date.parse(w.valid_to.replace(' ', 'T') + '+08:00') : Date.parse(w.valid_to)) : Number.NaN
        if (!Number.isFinite(endMs)) {
          detailTrusted = false
          continue
        }
        if (endMs > realNow) {
          activeSum += b
          const tier = w.period_type as string | undefined
          if (tier !== undefined) tierActiveMax[tier] = Math.max(tierActiveMax[tier] ?? 0, endMs)
        } else {
          expiredSum += b
        }
      }
      const truncated = reportedTotal > wallets.length
      const tolerance = Math.max(0.01, tierTotal * 1e-4)
      const direct = detailTrusted && !truncated && (tierTotal <= 0 || activeSum > 0)
        && (Math.abs(activeSum - tierTotal) <= tolerance || Math.abs(activeSum + expiredSum - tierTotal) <= tolerance)
      const expectedTotal = direct
        ? activeSum
        : (expiredSum > 0 ? Math.max(0, tierTotal - Math.min(expiredSum, tierTotal)) : tierTotal)
      // ② 各包 remaining 之和与对应路径期望余额守恒
      const activePkgSum = balance.packages.filter((p) => p.active).reduce((s, p) => s + p.remaining, 0)
      expect(Math.abs(balance.total - expectedTotal), 'total at iter ' + iter + ' direct=' + direct).toBeLessThan(0.01)
      expect(Math.abs(activePkgSum - balance.total), 'active sum at iter ' + iter + ' direct=' + direct).toBeLessThan(0.01)
      expect(balance.expiredTotal, 'expiredTotal at iter ' + iter).toBeCloseTo(expiredSum, 6)
      // ③ 过期钱包不会变成 NEVER 到期时间（不复活成 active:true / 继承已过期时刻）
      for (const p of balance.packages) {
        if (p.active && p.deductionEndTime !== undefined) {
          expect(p.deductionEndTime, 'active pkg expired at iter ' + iter).toBeGreaterThan(realNow)
        }
      }
      if (!direct) {
        // 回退路径：有活跃钱包的档位必须继承其最大 deductionEndTime，绝不留 expiryUnknown；无活跃钱包的档位不得继承过期时刻
        for (const pkg of balance.packages) {
          const kind = pkg.name.includes('每日') ? 'daily_credits' : pkg.name.includes('月度') ? 'monthly_credits' : 'longterm_credits'
          const expectedEnd = tierActiveMax[kind]
          if (expectedEnd !== undefined) {
            expect(pkg.deductionEndTime, 'inherit end at iter ' + iter).toBe(expectedEnd)
            expect(pkg.expiryUnknown, 'inherit expiryUnknown at iter ' + iter).toBeUndefined()
          } else {
            expect(pkg.deductionEndTime, 'no inherited end at iter ' + iter).toBeUndefined()
          }
        }
      }
    }
  })
})

describe('★ ⑥ expiryUnknown 包的折算口径（已接受取舍的锁定）', () => {
  it('★★ 只有 expiryUnknown 的聚合档位包（无 deductionEndTime）⇒ qwenworkExpiry 返回 NEVER（可用、无临期），绝不剔除', async () => {
    const wallets = clone(walletsFixture) as any
    delete wallets.data.active_wallets
    // 只留每日档（fallback 会给它 expiryUnknown:true 且没有 deductionEndTime）
    wallets.data.monthly_credits.total_balance = 0
    wallets.data.longterm_credits.total_balance = 0
    wallets.data.daily_credits.total_balance = 100
    const fetcher = defaultFetcherFor(wallets)
    const balance = await fetchQwenworkBalanceDetailed(product, credential, fetcher)
    expect(balance.balance).not.toBeNull()
    const pkg = balance.balance!.packages[0]!
    expect(pkg.expiryUnknown).toBe(true)
    expect(pkg.deductionEndTime).toBeUndefined()
    expect(balance.balance!.total).toBe(100)

    const { qwenworkExpiry } = await import('../../src/aggregate-expiry.js')
    const { NEVER } = await import('../../src/aggregate-core.js')
    const { QWENWORK } = await import('../../src/qwenwork-product.js')
    const expiry = await qwenworkExpiry(
      { access_token: credential.access_token } as never,
      QWENWORK,
      undefined,
      defaultFetcherFor(wallets),
    )
    // 与 marvis / agnescode 同格：不看 expiryUnknown ⇒ 没有可用的 deductionEndTime ⇒ NEVER。
    // 若有人把 sharedPackageExpiry 改成「带 expiryUnknown 的包一律 UNUSABLE」⇒ 这里变红。
    expect(expiry).toBe(NEVER)
    expect(Number.isFinite(expiry)).toBe(false)
  })

  it('★ 有精确 valid_to 的钱包（非 expiryUnknown）⇒ qwenworkExpiry 取最早的有效到期时刻', async () => {
    const { qwenworkExpiry } = await import('../../src/aggregate-expiry.js')
    const { QWENWORK } = await import('../../src/qwenwork-product.js')
    const expiry = await qwenworkExpiry(
      { access_token: credential.access_token } as never,
      QWENWORK,
      undefined,
      defaultFetcherFor(walletsFixture),
    )
    expect(expiry).toBe(Date.parse('2027-01-01T00:00:00+08:00'))
    expect(Number.isFinite(expiry)).toBe(true)
  })
})
