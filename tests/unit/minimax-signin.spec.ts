/**
 * MiniMax 每日签到官方签名请求（2026-12-16）。
 *
 * ## 缺陷背景（真机取证）
 *
 * `claimMinimaxDailyCheckin` / `fetchMinimaxSigninStatus` 原先只发
 * `Authorization: Bearer` 裸请求。2026-12-16 实测：这种裸 `POST signin/claim`
 * 返回 HTTP 200 + `claim_result: 1` + `points: 400`，但积分不落账、`signin/status`
 * 仍显示今天可领；换成官方 CLI 0.8.8 的签名形态后同样两个账号立即真正到账。
 *
 * ## 本文件锁死的不变式
 *
 * 1. 签到两个端点必须带官方设备参数与 `yy` / `x-timestamp` / `x-signature` 头；
 * 2. `yy` 与 `x-signature` 的摘要逐字符合官方 `bQe()`（独立复算，不调被测函数）；
 * 3. `credit/details` 等非签到端点**逐字节不变**（不带签到签名头）；
 * 4. 国际站 `X-Forwarded-For` 仍保留；
 * 5. 业务码 `1406010471` 翻成可读中文原因，但仍判失败（不虚报成功）。
 * 6. 签名的 `user_id` 优先取 `real_user_id`（官方 `bQe()` 用 `realUserID`），
 *    缺失才回退 `user_id`；两者都缺失时 **fail-closed**（绝不退回裸 Bearer）；
 * 7. `timezone_offset` 期望值由固定输入独立计算（不依赖运行机器 `TZ`）。
 */
import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import {
  buildMinimaxSignedSigninRequest,
  MINIMAX_CHECKIN_UNAVAILABLE_CODE,
  MINIMAX_SIGNIN_DESKTOP_VERSION,
  MINIMAX_SIGNIN_USER_ID_MISSING_MESSAGE,
} from '../../src/minimax-signin.js'
import {
  claimMinimaxDailyCheckin,
  fetchMinimaxCreditBalanceDetailed,
  fetchMinimaxSigninStatus,
  fetchMinimaxSigninStatusDetailed,
} from '../../src/minimax-credits.js'
import { MINIMAX, MINIMAX_INTL } from '../../src/minimax-product.js'
import type { MinimaxCredential } from '../../src/minimax.js'

const md5 = (s: string): string => createHash('md5').update(s).digest('hex')
const CRED: MinimaxCredential = { access_token: 'a'.repeat(60), user_id: 'user-xyz', token_type: 'Bearer' }
const CRED_WITH_REAL: MinimaxCredential = { ...CRED, real_user_id: 'real-123456' }
const SALT = 'I*7Cf%WZ#S&%1RlZJ&C2'

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

function makePanel(): Record<string, unknown> {
  const days = Array.from({ length: 7 }, (_, i) => ({
    day_no: i + 1,
    points: 400,
    bonus_points: 0,
    status: i === 0 ? 2 : 1,
    is_today: i === 0,
  }))
  return { data: { scene: 2, days }, base_resp: { status_code: 0, status_msg: 'ok' } }
}

const claimBody = {
  data: {
    claim_id: 'c1',
    claim_result: 1,
    day_no: 1,
    points: 400,
    panel: (makePanel().data as { days: unknown[]; scene: number }),
  },
  base_resp: { status_code: 0, status_msg: 'ok' },
}

/** 记录出站请求（URL + Headers + body）。 */
function recorder(responder: () => Response): { seen: Array<{ url: string; headers: Headers; body: unknown }>; fetcher: typeof fetch } {
  const seen: Array<{ url: string; headers: Headers; body: unknown }> = []
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seen.push({ url: String(input), headers: new Headers(init?.headers), body: init?.body })
    return responder()
  }) as typeof fetch
  return { seen, fetcher }
}

describe('buildMinimaxSignedSigninRequest：逐字复刻官方 CLI 0.8.8 bQe()', () => {
  const nowMs = 1_797_428_000_123
  const sec = String(Math.floor(nowMs / 1000))
  // ⚠️ 显式注入**非本机默认**的时区偏移（21600 秒 = UTC+6）：本机 Asia/Shanghai
  //    的默认是 28800（`-getTimezoneOffset() * 60`）—— 注入值若与默认相等，
  //    「忽略 timezoneOffsetSeconds 选项」的变异会照样全绿（M4）；
  //    期望值也由此不依赖运行机器 TZ。
  const offsetSeconds = 21600

  it('中国版：主机、路径、设备参数、语言与签名头', () => {
    const r = buildMinimaxSignedSigninRequest(MINIMAX, CRED, '/minimax-cloud/api/v1/signin/claim', 'POST', '{}', { nowMs, timezoneId: 'Asia/Shanghai', timezoneOffsetSeconds: offsetSeconds })
    const u = new URL(r.url)
    expect(u.origin).toBe('https://agent.minimax.cn')
    expect(u.pathname).toBe('/minimax-cloud/api/v1/signin/claim')
    expect(Object.fromEntries(u.searchParams)).toEqual({
      device_platform: 'web',
      biz_id: '3',
      app_id: '3001',
      version_code: '22201',
      is_desktop: '1',
      desktop_version: MINIMAX_SIGNIN_DESKTOP_VERSION,
      unix: String(nowMs),
      timezone_offset: String(offsetSeconds),
      sys_language: 'zh',
      lang: 'zh',
      device_id: '0',
      os_name: process.platform,
      browser_name: 'mcode',
      user_id: 'user-xyz',
      client: 'mcode',
      timezone_id: 'Asia/Shanghai',
    })
    expect(r.body).toBe('{}')
    expect(r.headers.get('authorization')).toBe(`Bearer ${CRED.access_token}`)
    expect(r.headers.get('user-agent')).toBe('MiniMaxCode')
    expect(r.headers.get('accept')).toBe('application/json')
    expect(r.headers.get('content-type')).toBe('application/json')
    expect(r.headers.get('x-timestamp')).toBe(sec)
    // 独立复算两个摘要（不调被测函数）
    const signedPath = `${u.pathname}${u.search}`
    expect(r.headers.get('yy')).toBe(md5(`${encodeURIComponent(signedPath)}_${'{}'}${md5(String(nowMs))}ooui`))
    expect(r.headers.get('x-signature')).toBe(md5(`${sec}${SALT}{}`))
  })

  it('GET 状态：x-signature 的原文为空串，yy 仍固定用 "{}"', () => {
    const r = buildMinimaxSignedSigninRequest(MINIMAX, CRED, '/minimax-cloud/api/v1/signin/status', 'GET', undefined, { nowMs, timezoneId: 'Asia/Shanghai', timezoneOffsetSeconds: offsetSeconds })
    const u = new URL(r.url)
    expect(r.body).toBeUndefined()
    expect(r.headers.get('x-signature')).toBe(md5(`${sec}${SALT}`))
    expect(r.headers.get('yy')).toBe(md5(`${encodeURIComponent(`${u.pathname}${u.search}`)}_${'{}'}${md5(String(nowMs))}ooui`))
  })

  it('国际版：主机 .io、语言 en；保留 timezone_id', () => {
    const r = buildMinimaxSignedSigninRequest(MINIMAX_INTL, CRED, '/minimax-cloud/api/v1/signin/status', 'GET', undefined, { nowMs, timezoneId: 'Asia/Shanghai', timezoneOffsetSeconds: offsetSeconds })
    const u = new URL(r.url)
    expect(u.origin).toBe('https://agent.minimax.io')
    expect(u.searchParams.get('sys_language')).toBe('en')
    expect(u.searchParams.get('lang')).toBe('en')
    expect(u.searchParams.get('timezone_id')).toBe('Asia/Shanghai')
    expect(r.headers.get('yy')).toMatch(/^[0-9a-f]{32}$/)
  })

  it('★★ 不传 timezoneOffsetSeconds ⇒ 默认式按 -getTimezoneOffset()*60 算出（固定 TZ 的默认分支守卫）', () => {
    // ⚠️ 生产走的是这条默认分支（requestEnvelope 调 build 时不传 options）。
    //    用 spy 把 TZ 钉死（-480 分钟 = UTC+8）⇒ 期望写**字面量** 28800，
    //    绝不写动态公式（否则「符号翻转 / 少乘 60」两种变异都能逃过）。
    const spy = vi.spyOn(Date.prototype, 'getTimezoneOffset').mockReturnValue(-480)
    try {
      const r = buildMinimaxSignedSigninRequest(MINIMAX, CRED, '/minimax-cloud/api/v1/signin/status', 'GET', undefined, { nowMs, timezoneId: 'Asia/Shanghai' })
      expect(new URL(r.url).searchParams.get('timezone_offset')).toBe('28800')
    } finally {
      spy.mockRestore()
    }
  })

  it('★★ 签名的 user_id 优先取 real_user_id（官方 bQe() 用 realUserID），而不是 user_id', () => {
    const r = buildMinimaxSignedSigninRequest(MINIMAX, CRED_WITH_REAL, '/minimax-cloud/api/v1/signin/status', 'GET', undefined, { nowMs, timezoneId: 'Asia/Shanghai', timezoneOffsetSeconds: offsetSeconds })
    expect(new URL(r.url).searchParams.get('user_id')).toBe('real-123456')
  })

  it('★ 只有 user_id（存量凭据形态）时回退它（真机已证明服务端接受）', () => {
    const r = buildMinimaxSignedSigninRequest(MINIMAX, CRED, '/minimax-cloud/api/v1/signin/status', 'GET', undefined, { nowMs, timezoneId: 'Asia/Shanghai', timezoneOffsetSeconds: offsetSeconds })
    expect(new URL(r.url).searchParams.get('user_id')).toBe('user-xyz')
  })

  it('★★ real_user_id 为空串 / 纯空白时回退 user_id（不把空串签进请求）', () => {
    const r = buildMinimaxSignedSigninRequest(MINIMAX, { ...CRED, real_user_id: '   ' }, '/minimax-cloud/api/v1/signin/status', 'GET', undefined, { nowMs, timezoneId: 'Asia/Shanghai', timezoneOffsetSeconds: offsetSeconds })
    expect(new URL(r.url).searchParams.get('user_id')).toBe('user-xyz')
  })

  it('★★ 两者都缺失 ⇒ 拒绝构造请求（fail-closed，不回退裸 Bearer）', () => {
    const call = (): unknown => buildMinimaxSignedSigninRequest(MINIMAX, { access_token: 't' }, '/minimax-cloud/api/v1/signin/status', 'GET', undefined, { nowMs, timezoneId: 'UTC' })
    expect(call).toThrow(MINIMAX_SIGNIN_USER_ID_MISSING_MESSAGE)
    // ⚠️ 字面量期望：只断言同一个 import 的常量是**自指**（文案改短照样绿）。
    expect(call).toThrow(/重启插件/)
    expect(call).toThrow(/重新登录/)
  })
})

describe('接线：业务入口真的发出官方签名请求', () => {
  it('fetchMinimaxSigninStatus（中国版）带齐设备参数与三个签名头', async () => {
    const { seen, fetcher } = recorder(() => json(makePanel()))
    const status = await fetchMinimaxSigninStatus(CRED, fetcher, MINIMAX)
    expect(status?.active).toBe(true)
    const { url, headers } = seen[0]!
    const u = new URL(url)
    expect(u.origin).toBe('https://agent.minimax.cn')
    expect(u.pathname).toBe('/minimax-cloud/api/v1/signin/status')
    const unix = u.searchParams.get('unix')!
    expect(u.searchParams.get('desktop_version')).toBe('0.8.8')
    expect(u.searchParams.get('client')).toBe('mcode')
    expect(u.searchParams.get('browser_name')).toBe('mcode')
    expect(u.searchParams.get('user_id')).toBe('user-xyz')
    expect(u.searchParams.get('is_desktop')).toBe('1')
    expect(u.searchParams.get('timezone_id')).toBeTruthy()
    expect(headers.get('user-agent')).toBe('MiniMaxCode')
    expect(headers.get('x-timestamp')).toBe(String(Math.floor(Number(unix) / 1000)))
    expect(headers.get('yy')).toBe(md5(`${encodeURIComponent(`${u.pathname}${u.search}`)}_${'{}'}${md5(unix)}ooui`))
    expect(headers.get('x-signature')).toBe(md5(`${Math.floor(Number(unix) / 1000)}${SALT}`))
    // 不得再带旧的 X-Timezone-Id 头
    expect(headers.get('x-timezone-id')).toBeNull()
  })

  it('claimMinimaxDailyCheckin（中国版）POST {} 且 x-signature 含请求体原文', async () => {
    const { seen, fetcher } = recorder(() => json(claimBody))
    const outcome = await claimMinimaxDailyCheckin(CRED, fetcher, MINIMAX)
    expect(outcome.kind).toBe('claimed')
    const { url, headers, body } = seen[0]!
    const u = new URL(url)
    expect(u.pathname).toBe('/minimax-cloud/api/v1/signin/claim')
    expect(body).toBe('{}')
    const unix = u.searchParams.get('unix')!
    expect(headers.get('yy')).toBe(md5(`${encodeURIComponent(`${u.pathname}${u.search}`)}_${'{}'}${md5(unix)}ooui`))
    expect(headers.get('x-signature')).toBe(md5(`${Math.floor(Number(unix) / 1000)}${SALT}{}`))
  })

  it('国际站：签名头之外仍保留 X-Forwarded-For', async () => {
    const { seen, fetcher } = recorder(() => json(makePanel()))
    await fetchMinimaxSigninStatus(CRED, fetcher, MINIMAX_INTL, '8.8.8.8')
    const { url, headers } = seen[0]!
    expect(new URL(url).origin).toBe('https://agent.minimax.io')
    expect(new URL(url).searchParams.get('lang')).toBe('en')
    expect(headers.get('x-forwarded-for')).toBe('8.8.8.8')
    expect(headers.get('yy')).toMatch(/^[0-9a-f]{32}$/)
    expect(headers.get('x-signature')).toMatch(/^[0-9a-f]{32}$/)
  })

  it('★★ 反向：credit/details 仍走原 Bearer 请求，不带任何签到签名头', async () => {
    const { seen, fetcher } = recorder(() => json({
      details: [{ remaining_amount: '100.00', granted_at_ms: 1, expire_at_ms: 2 }],
      total_count: 1,
      base_resp: { status_code: 0 },
    }))
    const result = await fetchMinimaxCreditBalanceDetailed(CRED, fetcher, MINIMAX)
    expect(result.balance?.total).toBe(100)
    const { url, headers } = seen[0]!
    expect(url).toBe('https://agent.minimax.cn/minimax-cloud/api/v1/credit/details?page_size=100')
    expect(headers.get('authorization')).toBe(`Bearer ${CRED.access_token}`)
    expect(headers.get('accept')).toBe('application/json')
    expect(headers.get('yy')).toBeNull()
    expect(headers.get('x-signature')).toBeNull()
    expect(headers.get('x-timestamp')).toBeNull()
    expect(headers.get('user-agent')).toBeNull()
    expect(headers.get('content-type')).toBeNull()
  })

  it('★★ fail-closed：凭据缺 user_id/real_user_id 时签到入口直接失败且给出可操作文案（不退回裸请求）', async () => {
    const { seen, fetcher } = recorder(() => json(makePanel()))
    const status = await fetchMinimaxSigninStatus({ access_token: 't' }, fetcher, MINIMAX)
    expect(status).toBeNull()
    const outcome = await claimMinimaxDailyCheckin({ access_token: 't' }, fetcher, MINIMAX)
    expect(outcome.kind).toBe('failed')
    if (outcome.kind === 'failed') {
      expect(outcome.message).toContain(MINIMAX_SIGNIN_USER_ID_MISSING_MESSAGE)
      // ⚠️ 字面量断言（M9/A8）：上面那条用的是同一个 import 的常量，**自指**——
      //    文案改短照样绿。可操作文案的关键词必须用**字面量**钉住。
      expect(outcome.message).toContain('重启插件')
      expect(outcome.message).toContain('重新登录')
    }
    expect(seen.length, '★★ 缺 user_id 时绝不能发出裸 Bearer 请求').toBe(0)
  })

  it('★ GET signin/status 也带 Content-Type: application/json（与官方 bQe() 一致）', async () => {
    const { seen, fetcher } = recorder(() => json(makePanel()))
    await fetchMinimaxSigninStatus(CRED, fetcher, MINIMAX)
    expect(seen[0]?.headers.get('content-type')).toBe('application/json')
  })
})

describe('业务码 1406010471：给出中文原因但仍判失败', () => {
  const unavailable = {
    base_resp: {
      status_code: MINIMAX_CHECKIN_UNAVAILABLE_CODE,
      status_msg: 'Daily check-in Credits are currently unavailable for this account.',
    },
  }

  it('fetchMinimaxSigninStatusDetailed：status=null，error 带中文原因与原业务码', async () => {
    const { fetcher } = recorder(() => json(unavailable))
    const r = await fetchMinimaxSigninStatusDetailed(CRED, fetcher, MINIMAX_INTL)
    expect(r.status).toBeNull()
    expect(r.error).toContain('上游未对该账号开放每日签到积分')
    expect(r.error).toContain('1406010471')
  })

  it('claimMinimaxDailyCheckin：failed + code 1406010471 + 中文原因（不虚报 claimed）', async () => {
    const { fetcher } = recorder(() => json(unavailable))
    const outcome = await claimMinimaxDailyCheckin(CRED, fetcher, MINIMAX_INTL)
    expect(outcome.kind).toBe('failed')
    if (outcome.kind === 'failed') {
      expect(outcome.code).toBe(1406010471)
      expect(outcome.message).toContain('上游未对该账号开放每日签到积分')
      expect(outcome.message).toContain('1406010471')
    }
  })

  it('反向：其它非 0 业务码文案仍取上游原文（不被 1406010471 分支抢走）', async () => {
    const { fetcher } = recorder(() => json({ base_resp: { status_code: 1406010011, status_msg: 'invalid timezone_id' } }))
    const outcome = await claimMinimaxDailyCheckin(CRED, fetcher, MINIMAX)
    expect(outcome.kind).toBe('failed')
    if (outcome.kind === 'failed') expect(outcome.message).toBe('invalid timezone_id')
  })
})
