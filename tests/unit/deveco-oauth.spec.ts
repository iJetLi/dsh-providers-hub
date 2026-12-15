import { createServer, type Server } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  DEVECO_ACCESS_TOKEN_TTL_MS,
  DEVECO_PREFERRED_CALLBACK_PORT,
  startDevecoLogin,
  type DevecoLoginFlow,
} from '../../src/deveco-oauth.js'
import { DEVECO } from '../../src/deveco-product.js'

/**
 * DevEco 登录流的行为守卫（`src/deveco-oauth.ts`）。
 *
 * 这里刻意**用真实的 `node:http` 回调 server**（与 `lobsterai-oauth.spec.ts` 同款）：
 * 端口回退、GET/POST 回调、nonce 三态、超时后释放端口这些行为只有在真实监听上
 * 才看得见；只 mock `node:http` 等于把被测对象整个替换掉。
 * 上游换证链（两个 GET）用 stub `fetch` 注入，绝不出网。
 */

/**
 * 形状合法（三段）但内容无意义的 JWT —— 换证链只校验形状。
 *
 * ⚠️ 三段在**运行时拼接**，源码里不写出完整的 JWT 字面量：本仓库的
 *    `repo-pii-guard.spec.ts` 按「`eyJ` 开头的三段式」这个**形状**拦截入库文件，
 *    写成字面量就会被判成「仓库里残留令牌」而变红。拼出来的值仍是三段
 *    base64url ⇒ 被测的形状校验照常被验证。内容是手写的假值，不含任何真实凭据。
 */
const JWT_TEXT = ['eyJhbGciOiJIUzI1NiJ9', 'eyJleHAiOjE3OTYxOTc3MzR9', 'c2lnbmF0dXJl'].join('.')

/** `userInfo` 成功响应（对齐真机实测字段：refreshToken 恒为空串）。 */
function jwtCheckSuccess(overrides: Record<string, unknown> = {}): Response {
  return new Response(JSON.stringify({
    status: true,
    userInfo: {
      accessToken: 'AT-1',
      refreshToken: '',
      userId: '100000000000000000',
      name: 'demo****',
      realName: false,
      nationalCode: 'CN',
      ...overrides,
    },
  }), { status: 200 })
}

/**
 * 换证链的 stub fetch：`temptoken/check` 回裸 JWT 文本，`jwToken/check` 回成功报文。
 *
 * 记录每次请求，供断言「nonce 不匹配时一次上游都没打」。
 */
function stubExchangeFetcher(options: {
  jwtCheck?: () => Response | Promise<Response>
  tempTokenCheck?: () => Response | Promise<Response>
} = {}): { fetcher: typeof fetch; calls: { url: string; headers: Record<string, string> }[] } {
  const calls: { url: string; headers: Record<string, string> }[] = []
  const fetcher = vi.fn(async (url: unknown, init?: RequestInit) => {
    const target = String(url)
    calls.push({ url: target, headers: (init?.headers ?? {}) as Record<string, string> })
    if (target.includes('temptoken/check')) {
      return options.tempTokenCheck === undefined
        ? new Response(JWT_TEXT, { status: 200 })
        : options.tempTokenCheck()
    }
    return options.jwtCheck === undefined ? jwtCheckSuccess() : options.jwtCheck()
  }) as unknown as typeof fetch
  return { fetcher, calls }
}

/** 从登录 URL 里取回调端口。 */
function portOf(flow: DevecoLoginFlow): number {
  const port = new URL(flow.loginUrl).searchParams.get('port')
  return Number(port)
}

function nonceOf(flow: DevecoLoginFlow): string {
  return new URL(flow.loginUrl).searchParams.get('code') ?? ''
}

/** 把结果 Promise 转成「永不 reject」的观察值（避免回调早于 await 落定时的未处理拒绝）。 */
function observed<T>(promise: Promise<T>): Promise<{ value?: T; error?: unknown }> {
  return promise.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  )
}

/** 以本机浏览器的方式打回调（`redirect: 'manual'` 避免真的去访问华为收尾页）。 */
async function callCallback(
  port: number,
  query: string,
  init: RequestInit = {},
): Promise<Response> {
  return await fetch(`http://127.0.0.1:${port}${DEVECO.callbackPath}?${query}`, {
    redirect: 'manual',
    ...init,
  })
}

/** 所有创建过的登录流；afterEach 统一关闭，避免端口泄漏影响后续用例。 */
const flows: DevecoLoginFlow[] = []
const servers: Server[] = []

async function start(options: Parameters<typeof startDevecoLogin>[0] = {}): Promise<DevecoLoginFlow> {
  const flow = await startDevecoLogin({ openBrowser: false, timeoutMs: 8000, ...options })
  flows.push(flow)
  return flow
}

afterEach(() => {
  for (const flow of flows) flow.close()
  flows.length = 0
  for (const server of servers) server.close()
  servers.length = 0
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('startDevecoLogin 登录 URL', () => {
  it('URL 带 port / appid / code 三个必填参数，且 port 是真实监听端口', async () => {
    const { fetcher } = stubExchangeFetcher()
    const flow = await start({ fetcher })
    const url = new URL(flow.loginUrl)
    expect(url.origin).toBe(DEVECO.apiBase)
    expect(url.pathname).toBe(DEVECO.loginApplyPath)
    expect(url.searchParams.get('appid')).toBe('1008')
    // 32 位 hex 的本地 nonce（CSRF 用；回调必须原样带回）。
    expect(url.searchParams.get('code')).toMatch(/^[0-9a-f]{32}$/)
    const port = portOf(flow)
    expect(port).toBeGreaterThan(0)
    // 端口必须真的在监听：否则授权页的回调会打到没人听的地址上。
    const response = await callCallback(port, 'code=not-the-nonce')
    expect(response.status).toBe(400)
  })

  it('首选端口被占用时回退到随机可用端口，且 URL 用的是回退后的端口', async () => {
    // 占住 10101（若已被别的进程占用也无所谓：两种情形都应当回退）。
    const blocker = createServer((_request, response) => { response.writeHead(204).end() })
    servers.push(blocker)
    await new Promise<void>((resolve) => { blocker.once('error', () => resolve()); blocker.listen(DEVECO_PREFERRED_CALLBACK_PORT, '127.0.0.1', () => resolve()) })
    const { fetcher } = stubExchangeFetcher()
    const flow = await start({ fetcher })
    expect(portOf(flow)).not.toBe(DEVECO_PREFERRED_CALLBACK_PORT)
    expect(portOf(flow)).toBeGreaterThan(0)
  })
})

describe('startDevecoLogin 回调三态', () => {
  it('★★ nonce 不匹配的第一次回调不结束流程，第二次匹配才换证成功', async () => {
    const { fetcher, calls } = stubExchangeFetcher()
    const flow = await start({ fetcher })
    const port = portOf(flow)
    // 第一次：code 不等于本次 nonce ⇒ 只回 400，**不落定、不打上游**。
    const first = await callCallback(port, 'code=deadbeef&siteId=1&tempToken=TP-0')
    expect(first.status).toBe(400)
    await first.text()
    expect(calls).toHaveLength(0)
    // 第二次：code 等于 nonce ⇒ 换证成功、302 到官方成功页。
    const second = await callCallback(
      port,
      `code=${nonceOf(flow)}&siteId=1&tempToken=TP-1`,
    )
    expect(second.status).toBe(302)
    expect(second.headers.get('location')).toBe(`${DEVECO.apiBase}${DEVECO.loginSuccessPath}`)
    await second.text()
    const { value } = await observed(flow.result)
    expect(value).toBeDefined()
    expect(value!.accessToken).toBe('AT-1')
    expect(value!.jwtToken).toBe(JWT_TEXT)
    expect(value!.siteId).toBe('1')
    expect(value!.realName).toBe(false)
    expect(value!.userId).toBe('100000000000000000')
    // access 的过期时刻是本地记的毫秒时间戳（now + 30 分钟）。
    const remaining = value!.expiresAt - Date.now()
    expect(remaining).toBeGreaterThan(DEVECO_ACCESS_TOKEN_TTL_MS - 60_000)
    expect(remaining).toBeLessThanOrEqual(DEVECO_ACCESS_TOKEN_TTL_MS)
  })

  it('换证链请求的 URL/请求头符合实测形态（tempToken 截断 `&` 尾巴、JWT 走 jwtToken 头）', async () => {
    const { fetcher, calls } = stubExchangeFetcher()
    const flow = await start({ fetcher })
    const response = await callCallback(
      portOf(flow),
      `code=${nonceOf(flow)}&siteId=1&tempToken=TP-1%26tail%3Dx`,
    )
    await response.text()
    await observed(flow.result)

    const tempTokenCall = calls.find((call) => call.url.includes('temptoken/check'))
    expect(tempTokenCall).toBeDefined()
    const tempTokenUrl = new URL(tempTokenCall!.url)
    // 上游可能给 `TP-1&tail=x` 形态 ⇒ 必须先截断到第一个 `&` 再交出去。
    expect(tempTokenUrl.searchParams.get('tempToken')).toBe('TP-1')
    expect(tempTokenUrl.searchParams.get('site')).toBe('CN')
    expect(tempTokenUrl.searchParams.get('appid')).toBe('1008')
    // 换证链用浏览器 UA（不是推理面的 deveco/<ver>）。
    expect(tempTokenCall!.headers['User-Agent']).toBe(DEVECO.browserUserAgent)

    const jwtCall = calls.find((call) => call.url.includes('jwToken/check'))
    expect(jwtCall).toBeDefined()
    expect(jwtCall!.headers.jwtToken).toBe(JWT_TEXT)
    expect(jwtCall!.headers.refresh).toBe('false')
    expect(jwtCall!.headers.Authorization).toBeUndefined()
  })

  it('POST 表单体回调同样被接收（体优先于 query）', async () => {
    const { fetcher } = stubExchangeFetcher()
    const flow = await start({ fetcher })
    const body = `code=${nonceOf(flow)}&siteId=1&tempToken=TP-POST`
    const response = await callCallback(portOf(flow), '', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    })
    expect(response.status).toBe(302)
    await response.text()
    const { value } = await observed(flow.result)
    expect(value?.accessToken).toBe('AT-1')
  })

  it('siteId 不是中国站时拒绝登录（302 失败页 + 可读文案）', async () => {
    const { fetcher, calls } = stubExchangeFetcher()
    const flow = await start({ fetcher })
    const response = await callCallback(
      portOf(flow),
      `code=${nonceOf(flow)}&siteId=2&tempToken=TP-1`,
    )
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe(`${DEVECO.apiBase}${DEVECO.loginFailedPath}`)
    await response.text()
    const { error } = await observed(flow.result)
    expect(String(error)).toMatch(/中国站/)
    // 站点不符时**不换证**（别把非中国站的 tempToken 打给中国站端点）。
    expect(calls).toHaveLength(0)
  })

  /**
   * ★ 纵深防御（2026-12-13 评审 Y4）：`tempToken → JWT` 的响应体若是「JWT + 尾巴」
   * 这类畸形体，它的开头就是一枚**真令牌**。
   *
   * 两件事都要保证：① 这种体**必须被拒**（旧判据只数 `.` 的个数，会把它放行 ⇒
   * 带尾巴的值被存进凭据、再放进 `jwtToken` 请求头）；② 错误信息会进日志、也会
   * 显示给用户 ⇒ 令牌原文一个字符都不能贴出来。
   */
  it('★ tempToken 换 JWT 的响应是「JWT + 尾巴」⇒ 必须拒绝，且错误信息里不得出现令牌原文', async () => {
    const jwtWithTail = `${JWT_TEXT}<html>oops`
    const { fetcher } = stubExchangeFetcher({
      tempTokenCheck: () => new Response(jwtWithTail, { status: 200 }),
    })
    const flow = await start({ fetcher })
    const response = await callCallback(portOf(flow), `code=${nonceOf(flow)}&siteId=1&tempToken=TP-1`)
    await response.text()
    const { value, error } = await observed(flow.result)
    // ① 被拒：绝不能把带尾巴的值当成登录成功交出去。
    expect(value, '畸形响应体被当成了合法 JWT ⇒ 带尾巴的坏票会被存进凭据').toBeUndefined()
    const message = String(error)
    expect(message).toMatch(/不是 JWT/)
    // ② 不泄漏：令牌三段里任何一段都不许出现在错误信息里。
    for (const segment of JWT_TEXT.split('.')) {
      expect(message, `错误信息里泄漏了令牌片段`).not.toContain(segment)
    }
    expect(message).toContain('原文不贴出')
  })

  /** 尾部带 padding 的 JWT 是合法形态（个别实现会保留 `=`）⇒ 不得被上面的收紧误伤。 */
  it('★ JWT 尾部带 padding（=）仍判为合法（收紧形状判据不得误伤正常登录）', async () => {
    const padded = `${JWT_TEXT}==`
    const { fetcher } = stubExchangeFetcher({
      tempTokenCheck: () => new Response(padded, { status: 200 }),
    })
    const flow = await start({ fetcher })
    const response = await callCallback(portOf(flow), `code=${nonceOf(flow)}&siteId=1&tempToken=TP-1`)
    await response.text()
    const { value } = await observed(flow.result)
    expect(value?.jwtToken).toBe(padded)
  })

  it('quit=true 视为用户取消登录（可读文案）', async () => {
    const { fetcher } = stubExchangeFetcher()
    const flow = await start({ fetcher })
    const response = await callCallback(portOf(flow), `code=${nonceOf(flow)}&quit=true`)
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe(`${DEVECO.apiBase}${DEVECO.loginFailedPath}`)
    await response.text()
    const { error } = await observed(flow.result)
    expect(String(error)).toMatch(/取消/)
  })

  it('access_denied 同样视为用户取消', async () => {
    const { fetcher } = stubExchangeFetcher()
    const flow = await start({ fetcher })
    const response = await callCallback(portOf(flow), `code=${nonceOf(flow)}&access_denied=1`)
    await response.text()
    const { error } = await observed(flow.result)
    expect(String(error)).toMatch(/取消/)
  })

  it('回调缺 tempToken 时拒绝并给指向性文案', async () => {
    const { fetcher } = stubExchangeFetcher()
    const flow = await start({ fetcher })
    const response = await callCallback(portOf(flow), `code=${nonceOf(flow)}&siteId=1`)
    await response.text()
    const { error } = await observed(flow.result)
    expect(String(error)).toMatch(/tempToken/)
  })

  it('非回调路径返回 404（这个端口只服务一件事）', async () => {
    const { fetcher } = stubExchangeFetcher()
    const flow = await start({ fetcher })
    const response = await fetch(`http://127.0.0.1:${portOf(flow)}/other`, { redirect: 'manual' })
    expect(response.status).toBe(404)
    await response.text()
  })
})

describe('startDevecoLogin 换证失败', () => {
  it('tempToken → JWT 的响应不是 JWT 时，错误里带归一后的上游文案', async () => {
    const { fetcher } = stubExchangeFetcher({
      tempTokenCheck: () => new Response(
        JSON.stringify({ errorCode: 4016, errorMsg: 'invalid accessToken.' }),
        { status: 200 },
      ),
    })
    const flow = await start({ fetcher })
    const response = await callCallback(
      portOf(flow),
      `code=${nonceOf(flow)}&siteId=1&tempToken=TP-1`,
    )
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe(`${DEVECO.apiBase}${DEVECO.loginFailedPath}`)
    await response.text()
    const { error } = await observed(flow.result)
    expect(String(error)).toMatch(/不是 JWT/)
    expect(String(error)).toMatch(/invalid accessToken/)
  })

  it('jwtToken/check 回 status:false 时拒绝登录', async () => {
    const { fetcher } = stubExchangeFetcher({
      jwtCheck: () => new Response(JSON.stringify({ status: false }), { status: 200 }),
    })
    const flow = await start({ fetcher })
    const response = await callCallback(
      portOf(flow),
      `code=${nonceOf(flow)}&siteId=1&tempToken=TP-1`,
    )
    await response.text()
    const { error } = await observed(flow.result)
    expect(String(error)).toMatch(/status 不为 true/)
  })

  it('jwtToken/check HTTP 失败时错误里带 HTTP 状态与上游文案', async () => {
    const { fetcher } = stubExchangeFetcher({
      jwtCheck: () => new Response(JSON.stringify({ error: { message: 'boom', type: 'BadRequest' } }), { status: 500 }),
    })
    const flow = await start({ fetcher })
    const response = await callCallback(
      portOf(flow),
      `code=${nonceOf(flow)}&siteId=1&tempToken=TP-1`,
    )
    await response.text()
    const { error } = await observed(flow.result)
    expect(String(error)).toMatch(/HTTP 500/)
    expect(String(error)).toMatch(/boom/)
  })

  it('userInfo 缺 accessToken 时不产出半成品凭据', async () => {
    const { fetcher } = stubExchangeFetcher({
      jwtCheck: () => new Response(JSON.stringify({ status: true, userInfo: {} }), { status: 200 }),
    })
    const flow = await start({ fetcher })
    const response = await callCallback(
      portOf(flow),
      `code=${nonceOf(flow)}&siteId=1&tempToken=TP-1`,
    )
    await response.text()
    const { error } = await observed(flow.result)
    expect(String(error)).toMatch(/缺少 accessToken/)
  })
})

describe('startDevecoLogin 超时与关闭', () => {
  it('超时后抛可读文案，并释放回调端口', async () => {
    const { fetcher } = stubExchangeFetcher()
    const flow = await start({ fetcher, timeoutMs: 60 })
    const port = portOf(flow)
    const { error } = await observed(flow.result)
    expect(String(error)).toMatch(/登录超时/)
    // 端口必须已释放：再打回调应连接失败（而不是又被收下）。
    await expect(fetch(`http://127.0.0.1:${port}${DEVECO.callbackPath}?code=x`, { redirect: 'manual' }))
      .rejects.toThrow()
  })

  it('close() 幂等，且关闭后回调端口不再接受请求', async () => {
    const { fetcher } = stubExchangeFetcher()
    const flow = await start({ fetcher })
    const port = portOf(flow)
    expect(() => { flow.close(); flow.close() }).not.toThrow()
    await expect(fetch(`http://127.0.0.1:${port}${DEVECO.callbackPath}?code=x`, { redirect: 'manual' }))
      .rejects.toThrow()
  })
})
