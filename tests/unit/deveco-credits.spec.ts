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

/**
 * ⚠️ **回退判定的守卫：只认「HTTP 状态码 + 业务码」，**不认**文案。**
 *
 * ## 为什么单独一组（2026-12-15 合并审计，PR #246）
 *
 * `shouldFallbackToQuota(httpStatus, body)` 是模块私有函数，判据只有两条：
 * ① 状态码（409 / 404 / 501 / 带条件的 401）、② 业务码（`code` / `errorCode`，
 * 数字与字符串形态都认）。**它一次都没读 `message`。**
 *
 * 问题在于**没有任何用例锁住这件事**：上面「正常路径」那几条即便把整个判据换成
 * `message` 正则也照样全绿（因为它们的报文里 message 与状态码恰好一致）。
 * 于是「改成 `/409|124002|配额/.test(message)`」这种改动**零红灯**通过 —— 而这正是
 * AGENTS.md §4.4 点名的形态（message 正则把「网关抖动/文案复用」误判成业务语义）。
 *
 * ⇒ 下面每条都用**状态码与 message 互相矛盾**的报文，只有「按结构化判据」才能正确：
 *
 * | 报文 | 正确动作 | 换成 message 正则会怎样 |
 * |---|---|---|
 * | `HTTP 500` + message「配额不可用」 | **不回退**（5xx 是上游故障，回退只会把故障藏起来） | 回退 ⇒ 假数据 |
 * | `HTTP 200` + 无 code + message 含「409」 | **不回退** | 回退 ⇒ 假数据 |
 * | `HTTP 401` + `code: 124002` | 回退 | 文案无关 ⇒ **漏回退** |
 * | `HTTP 401` + `code: 124003` | **不回退**（只认 124002） | 按「401 就回退」的实现会红 |
 *
 * **变异实测**（2026-12-15 本轮）：把 `shouldFallbackToQuota` 换成 message 正则
 * （`/409|124002|配额不可用|CreditDisabled|未启用|审核状态/.test(message)`）⇒
 * **本组 5 条里 3 条变红**（「HTTP 500 + 配额不可用」「HTTP 200 + message 含 409」
 * 「401 + 124002」），而**上面那 6 条老用例全绿** —— 正是「老用例没锁住判据」的直接证据。
 * 再把 401 分支放宽成「一律回退」⇒「401 + 124003」那 1 条变红。两处都已恢复，
 * 恢复后本文件 **11/11 全绿**。
 */
describe('fetchDevecoCreditBalance：回退判定的结构化判据（不认 message 文案）', () => {
  const QUOTA_RESPONSE = {
    code: 200,
    data: { userHourly: { enabled: true, usage: { m: { used: 1, total: 10 } } } },
  }

  /** 记录打了哪几个 URL —— 「回退」的**唯一**可观测证据就是配额端点被请求过。 */
  function makeFetcher(
    credit: { status: number, body: unknown },
    opts: { quotaStatus?: number, quotaBody?: unknown } = {},
  ): { fetcher: typeof fetch, urls: string[] } {
    const urls: string[] = []
    const fetcher = (async (url: string | URL | Request) => {
      const target = String(url)
      urls.push(target)
      if (target.endsWith('/codeGenie/credit/query')) {
        return new Response(JSON.stringify(credit.body), { status: credit.status })
      }
      if (!target.endsWith('/sse/codeGenie/queryUsageQuota')) {
        throw new Error(`意外的 URL：${target}`)
      }
      return new Response(
        JSON.stringify(opts.quotaBody ?? QUOTA_RESPONSE),
        { status: opts.quotaStatus ?? 200 },
      )
    }) as unknown as typeof fetch
    return { fetcher, urls }
  }

  const QUOTA_PATH = '/sse/codeGenie/queryUsageQuota'
  const CREDIT_PATH = '/codeGenie/credit/query'

  /**
   * 把 URL 列表折成可读的「请求序列」—— 断言回退有没有发生。
   *
   * 只打了 `['credit']` = **没回退**；序列里出现 `'quota'` = **回退了**。
   */
  function requestSequence(urls: string[]): string[] {
    return urls.map((u) => (u.endsWith(CREDIT_PATH) ? 'credit' : u.endsWith(QUOTA_PATH) ? 'quota' : u))
  }

  it('HTTP 500 + 无关 message（写着「配额不可用」）⇒ 按状态码**不回退**', async () => {
    const { fetcher, urls } = makeFetcher({ status: 500, body: { message: '配额不可用，请稍后重试' } })

    const result = await fetchDevecoCreditBalance(CREDENTIAL, DEVECO, fetcher)

    expect(requestSequence(urls)).toEqual(['credit'])
    expect(result.balance).toBeNull()
    // 5xx 必须原样上报，不能因为文案像「配额」就吞成一次回退。
    expect(result.error).toContain('HTTP 500')
    expect(result.error).toContain('配额不可用')
  })

  it('HTTP 200 + 无 code + message 含「409」字样 ⇒ **不回退**', async () => {
    const { fetcher, urls } = makeFetcher({
      status: 200,
      body: { message: '上游说明：积分未启用时应返回 409 CreditDisabled' },
    })

    const result = await fetchDevecoCreditBalance(CREDENTIAL, DEVECO, fetcher)

    expect(requestSequence(urls)).toEqual(['credit'])
    expect(result.balance).toBeNull()
    expect(result.error).toContain('data')
  })

  it('HTTP 200 + code 409（数字形态）⇒ 回退（与字符串形态同结论）', async () => {
    const { fetcher, urls } = makeFetcher({ status: 200, body: { code: 409, message: 'CreditDisabled' } })

    const result = await fetchDevecoCreditBalance(CREDENTIAL, DEVECO, fetcher)

    expect(urls.some((u) => u.endsWith(QUOTA_PATH))).toBe(true)
    expect(result.error).toBeUndefined()
    expect(result.balance?.total).toBe(9)
  })

  it('HTTP 401 + code 124002 ⇒ 回退', async () => {
    const { fetcher, urls } = makeFetcher({
      status: 401,
      body: { code: 124002, message: 'gateway rejected' },
    })

    const result = await fetchDevecoCreditBalance(CREDENTIAL, DEVECO, fetcher)

    expect(urls.some((u) => u.endsWith(QUOTA_PATH))).toBe(true)
    expect(result.error).toBeUndefined()
    expect(result.balance?.total).toBe(9)
  })

  it('HTTP 401 + 其它 code ⇒ **不回退**（只认 124002，别放宽成「401 一律回退」）', async () => {
    const { fetcher, urls } = makeFetcher({
      status: 401,
      body: { code: 124003, message: 'unauthorized' },
    })

    const result = await fetchDevecoCreditBalance(CREDENTIAL, DEVECO, fetcher)

    expect(requestSequence(urls)).toEqual(['credit'])
    expect(result.balance).toBeNull()
    expect(result.error).toContain('HTTP 401')
  })
})
