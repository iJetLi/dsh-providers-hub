import { describe, expect, it, vi } from 'vitest'
import { fetchDevecoCreditBalance } from '../../src/deveco-credits.js'
import { DEVECO } from '../../src/deveco-product.js'
import type { DevecoCredential } from '../../src/deveco.js'

const CREDENTIAL: DevecoCredential = { access_token: 'deveco-access-test' }

const CREDIT_RESPONSE = {
  code: 200,
  data: {
    availableCredit: '125.5',
    totalUsedCredit: '4.5',
    totalGrantedCredit: '130',
  },
}

describe('fetchDevecoCreditBalance', () => {
  it('未知响应结构不会误报为 0', async () => {
    const fetcher = (async () => new Response(JSON.stringify({ code: 200, data: {} }), { status: 200 })) as unknown as typeof fetch

    const result = await fetchDevecoCreditBalance(CREDENTIAL, DEVECO, fetcher)

    expect(result.balance).toBeNull()
    expect(result.error).toContain('availableCredit')
  })

  it('以 DevEco 凭据查询可用积分并映射为余额包', async () => {
    let requestUrl = ''
    let requestInit: RequestInit | undefined
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      requestUrl = String(url)
      requestInit = init
      return new Response(JSON.stringify(CREDIT_RESPONSE), { status: 200 })
    }) as unknown as typeof fetch

    const result = await fetchDevecoCreditBalance(CREDENTIAL, DEVECO, fetcher)

    expect(requestUrl).toBe('https://cn.devecostudio.huawei.com/codeGenie/credit/query')
    expect(requestInit?.method).toBe('POST')
    expect(requestInit?.body).toBeUndefined()
    const headers = new Headers(requestInit?.headers)
    expect(headers.get('Authorization')).toBe('Bearer deveco-access-test')
    expect(headers.get('lang')).toBe('cn')
    expect(headers.get('Content-Type')).toBe('application/json;charset=UTF-8')
    expect(result.balance).toEqual({
      total: 125.5,
      packages: [{
        name: 'Credits',
        unit: 'credit',
        remaining: 125.5,
        total: 130,
        totalKnown: true,
        used: 4.5,
        active: true,
        cycleStartTime: '',
        cycleEndTime: '',
        expiredTime: '',
      }],
      expiredTotal: 0,
    })
    expect(result.error).toBeUndefined()
  })

  it('上游不可用时保留 HTTP 状态与错误原因，不伪造余额', async () => {
    const fetcher = (async () => new Response(
      JSON.stringify({ message: 'CreditDisabled' }),
      { status: 409 },
    )) as unknown as typeof fetch

    const result = await fetchDevecoCreditBalance(CREDENTIAL, DEVECO, fetcher)

    expect(result.balance).toBeNull()
    expect(result.error).toContain('HTTP 409')
    expect(result.error).toContain('CreditDisabled')
  })

  it('积分端点被拒（401）时回退到 token 配额窗口（带 Chat-Id，读 usage 映射）', async () => {
    const urls: string[] = []
    let quotaHeaders: Headers | undefined
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      urls.push(String(url))
      if (String(url).endsWith('/codeGenie/credit/query')) {
        return new Response(JSON.stringify({ message: '用户修改的审核状态非法' }), { status: 401 })
      }
      quotaHeaders = new Headers(init?.headers)
      return new Response(JSON.stringify({
        code: 200,
        data: {
          userHourly: {
            enabled: true,
            usage: { 'model-a': { used: '1200', total: '100000' } },
            nextResetTime: '2026-12-14T10:00:00+08:00',
          },
          userWeekly: {
            enabled: true,
            usage: {
              'model-a': { used: '34000', total: '500000' },
              'model-b': { used: '1000', total: '100000' },
            },
          },
          // enabled:false 的窗口必须跳过，不参与配额计算。
          userMonthly: { enabled: false, usage: { 'model-a': { used: '9', total: '100' } } },
        },
      }), { status: 200 })
    }) as unknown as typeof fetch

    const result = await fetchDevecoCreditBalance(CREDENTIAL, DEVECO, fetcher)

    expect(urls).toEqual([
      'https://cn.devecostudio.huawei.com/codeGenie/credit/query',
      'https://cn.devecostudio.huawei.com/sse/codeGenie/queryUsageQuota',
    ])
    // /sse/ 网关路径必带 Chat-Id（缺它回 400，同对话路径的实测）。
    expect(quotaHeaders?.get('Chat-Id')).toMatch(/^[0-9a-f]{32}$/)
    expect(result.error).toBeUndefined()
    // 月窗口被跳过；周窗口两条 usage 求和（used=35000, total=600000）。
    expect(result.balance?.packages.map((p) => [p.name, p.remaining, p.total])).toEqual([
      ['本小时 Token 配额', 100000 - 1200, 100000],
      ['本周 Token 配额', 600000 - 35000, 600000],
    ])
    expect(result.balance?.packages[0]?.cycleEndTime).toBe('2026-12-14T10:00:00+08:00')
    // 总数取最宽窗口（周，600000），不把两个窗口相加。
    expect(result.balance?.total).toBe(600000 - 35000)
  })

  it('HTTP 200 + 业务码 409（积分未启用，字符串形态 code）同样回退到配额窗口', async () => {
    const fetcher = (async (url: string | URL | Request) => {
      if (String(url).endsWith('/codeGenie/credit/query')) {
        // 上游业务码常以字符串出现（SSE 错误帧实测 code 为字符串），
        // "409" 与 409 都必须触发回退。
        return new Response(JSON.stringify({ code: '409', message: 'CreditDisabled' }), { status: 200 })
      }
      return new Response(JSON.stringify({
        code: 200,
        data: { userHourly: { enabled: true, usage: { m: { used: 1, total: 10 } } } },
      }), { status: 200 })
    }) as unknown as typeof fetch

    const result = await fetchDevecoCreditBalance(CREDENTIAL, DEVECO, fetcher)

    expect(result.balance?.total).toBe(9)
    expect(result.error).toBeUndefined()
  })

  it('配额请求被网关拒绝时保留上游原文（error / param.originalMessage）', async () => {
    const fetcher = (async (url: string | URL | Request) => {
      if (String(url).endsWith('/codeGenie/credit/query')) {
        return new Response(JSON.stringify({ message: '用户修改的审核状态非法' }), { status: 401 })
      }
      return new Response(JSON.stringify({
        param: { originalMessage: 'SSE request missing header:Chat-Id' },
      }), { status: 400 })
    }) as unknown as typeof fetch

    const result = await fetchDevecoCreditBalance(CREDENTIAL, DEVECO, fetcher)

    expect(result.balance).toBeNull()
    expect(result.error).toContain('HTTP 400')
    expect(result.error).toContain('SSE request missing header:Chat-Id')
  })
})
