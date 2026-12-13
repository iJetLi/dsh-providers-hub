/**
 * DevEco Code 浏览器登录：本地回调 server + 两步换证（登录链的「后台那一半」）。
 *
 * ## 协议来源（2026-12-12 本机真机实测）
 *
 * | 步骤 | 实测形态 |
 * |---|---|
 * | 拉起授权页 | `GET {apiBase}/console/DevEcoIDE/apply?port=<本地端口>&appid=1008&code=<32 位 hex nonce>` |
 * | 本地回调 | `GET`（二手实现也收到过 `POST` 表单体）`http://localhost:<port>/callback?code&tempToken&siteId&quit` |
 * | tempToken → JWT | `GET /authrouter/auth/api/temptoken/check?...` ⇒ 响应体是**裸 JWT 文本**（不是 JSON） |
 * | JWT → userInfo | `GET /authrouter/auth/api/jwToken/check`，头 `jwtToken` + `refresh: false` ⇒ `{status, userInfo}` |
 * | 收尾页 | 成功 `302 {apiBase}/console/DevEcoCode/loginSuccess`，失败 `.../loginFailed` |
 *
 * 证据等级：
 * - **实测**（本机真机探针，结论见 `docs/agent-notes/providers-deveco.md` §1 与 §2）：
 *   上述四个端点、
 *   `appid=1008`、`siteId=1`、回调 query 的字段名、成功/失败收尾页路径、
 *   `userInfo.accessToken`（136 字符、不是 JWT）、`refreshToken` 恒为空串。
 * - **推断**（二手实现 `deveco2api`，未经独立抓包）：回调可能走 POST 表单体、
 *   `tempToken` 可能带 `&` 尾巴、授权页在拿到最终结果前可能先发若干帧回调
 *   （⇒ `code` 不等时只能「继续等」，不能判失败）。
 *
 * ## 职责边界
 *
 * 本模块只做「起回调 server → 拉起浏览器 → 收回调 → 换证 → 产出 token set」。
 * 凭据落盘、账号池回写、续期与目录在 `src/deveco-auth.ts`；
 * 协议纯函数（登录 URL、两个换证 URL、换证请求头、错误归一）**全部**来自
 * `src/deveco.ts` / `src/deveco-product.ts`，本模块不写第二份实现。
 *
 * @module src/deveco-oauth.ts
 */

import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'

import { DEVECO, type DevecoProduct } from './deveco-product.js'
import {
  devecoJwtCheckHeaders,
  devecoJwtCheckUrl,
  devecoLoginUrl,
  devecoTempTokenCheckUrl,
  normalizeDevecoError,
} from './deveco.js'
import { autoOpenBrowserEnabled } from './login-preferences.js'

/**
 * access_token 的有效期（毫秒）。
 *
 * ⚠️ 这个值**不是**猜的容错窗口，而是整条续期链的唯一节奏来源：
 * 上游不下发 `exp`（access 是一串 136 字符的不透明串，不是 JWT），只能在每次
 * 换发/续期时按「现在 + 本值」本地记账（实测二手实现与本机剩余寿命都指向 30 分钟）。
 * 换证（本模块）与续期（`src/deveco-auth.ts`）**共用**这一个常量，避免两处各写一份。
 */
export const DEVECO_ACCESS_TOKEN_TTL_MS = 30 * 60 * 1000

/** 首选回调端口：与官方 CLI 一致（`10101`）；被占用时回退系统分配的随机端口。 */
export const DEVECO_PREFERRED_CALLBACK_PORT = 10101

/** 登录等待默认超时：10 分钟（官方 CLI 的 `timeout=600000`）。 */
export const DEVECO_LOGIN_TIMEOUT_MS = 600_000

/** 换证链单个请求的超时（两步串行，最坏 2 倍）。 */
const DEVECO_REQUEST_TIMEOUT_MS = 10_000

/**
 * 回调请求体的上限（字节）。
 *
 * 合法回调只有几个短参数（关键是 1024 字符的 `tempToken`），16 KB 是数量级余量；
 * 上限存在的意义是别让一个畸形/恶意请求把内存吃满 —— 这个端口是「等着收凭据」的
 * 一次性口子，收完就关。
 */
const DEVECO_MAX_CALLBACK_BODY_BYTES = 16 * 1024

/**
 * 回调 server 的三条可用性兜底（与 `raccoon-authorize.ts` 同源纪律）。
 *
 * 没有它们时，一个**慢速连接**就能占住这个「等着收凭据」的端口直到整体超时。
 * ⚠️ socket 空闲超时给到 60 s 而不是 20 s：本模块在**回调请求内**串行打两个
 * 上游请求（各 10 s 上限），响应要等它们都结束才发；用 20 s 会在「换证慢一点
 * 但确实成功」的场景把浏览器连接拆掉（用户看到「连接被重置」，而登录其实成了）。
 */
const DEVECO_CALLBACK_MAX_CONNECTIONS = 8
const DEVECO_CALLBACK_HEADERS_TIMEOUT_MS = 5_000
const DEVECO_CALLBACK_REQUEST_TIMEOUT_MS = 15_000
const DEVECO_CALLBACK_SOCKET_TIMEOUT_MS = 60_000

/**
 * 一次浏览器登录换回来的令牌集合（**尚未归一成凭据**）。
 *
 * `accessToken` 是推理/目录用的 Bearer；`jwtToken` 是**续期的唯一材料**
 * （约 30 天，实测 `refreshToken` 恒为空串 ⇒ 续期只靠它）。
 */
export interface DevecoOAuthTokenSet {
  /** 推理/目录请求的 Bearer 令牌。 */
  accessToken: string
  /** 长期 JWT（裸文本，换证链第 ② 步的响应体）。 */
  jwtToken: string
  /** access 的过期时刻，**毫秒**（本地按 `now + 30 分钟` 记账）。 */
  expiresAt: number
  /** 账号 id（稳定身份，判重与池内对账用；换发的令牌不能当身份）。 */
  userId?: string
  /** 展示名（实测形如 `demo****`）。 */
  userName?: string
  /** 是否已实名（实测 `false` 仍可推理 ⇒ 仅提示性状态，**不阻断**）。 */
  realName?: boolean
  /** 地区站点（实测 `"1"` = 中国站；本模块只接受它）。 */
  siteId?: string
}

/**
 * 已启动但尚未完成的登录流（两步式登录的句柄）。
 *
 * 为什么必须「先返回 URL 再等结果」：浏览器由宿主侧（`openDevecoBrowser`）在
 * `startDevecoLogin` 里打开，整个过程**不占用 RPC 调用**；若把「起服务器 → 打开
 * 浏览器 → 等用户」做成一次阻塞调用，`account.create` 要等到用户登完才返回
 * ⇒ 客户端拿不到 `accountId`，也就无法用 `login.poll` 展示进度 / 取消 / 超时。
 */
export interface DevecoLoginFlow {
  /** 展示给用户的登录地址（含**实际**监听端口与本次 nonce）。 */
  readonly loginUrl: string
  /** 用户完成授权（或超时/取消/换证失败）后落定；`close()` 不会让它落定。 */
  readonly result: Promise<DevecoOAuthTokenSet>
  /** 关闭回调 server；**幂等**、软关闭（不硬断在途连接）。 */
  close(): void
}

/** 启动登录流程的选项（后两个是单测注入点，生产走默认值）。 */
export interface DevecoLoginOptions {
  /** 等待用户完成的超时（毫秒），默认 10 分钟。 */
  timeoutMs?: number
  /** 是否自动打开系统浏览器（默认 `true`；`false` 时只把地址写日志）。 */
  openBrowser?: boolean
  /** 产品配置（默认 `DEVECO`）。 */
  product?: DevecoProduct
  /** 换证链用的 `fetch`（单测注入；默认 `globalThis.fetch`）。 */
  fetcher?: typeof fetch
  /**
   * 打开浏览器的方式（单测注入）。默认实现按平台用
   * `rundll32 url.dll,FileProtocolHandler` / `open` / `xdg-open`。
   */
  openBrowserImpl?: (url: string) => void
}

/**
 * 容错 JSON 解析（解析失败返回 `undefined`，不抛）。
 *
 * 换证链与续期链都拿得到「可能是 JSON、也可能是 HTML/空串」的上游响应体：
 * 解析失败不是异常，而是「这份响应体不是 JSON」这一条**信息**（交给
 * `normalizeDevecoError` 的字符串分支去拼可读文案）。本函数是**本渠道唯一**的
 * 这一份实现（`src/deveco-auth.ts` 复用），不要再各写一份 `try { JSON.parse }`。
 */
export function parseDevecoJsonBody(text: string): unknown {
  const trimmed = text.trim()
  if (trimmed.length === 0) return undefined
  try {
    return JSON.parse(trimmed) as unknown
  } catch {
    return undefined
  }
}

/** 从上游响应体拼一句可读的错误详情（含 `normalizeDevecoError` 的合并文案）。 */
function describeDevecoResponseBody(text: string, status: number): string {
  const normalized = normalizeDevecoError(parseDevecoJsonBody(text) ?? text, status)
  if (normalized === undefined) return ''
  return normalized.message.length === 0 ? '' : `（${normalized.message}）`
}

/**
 * 启动一次 DevEco Code 浏览器登录，**立即返回**登录 URL 与结果 Promise。
 *
 * ## 三条顺序纪律（都踩过才知道）
 *
 * 1. **先 `createServer` 并先挂 `'error'` 监听，再 `listen`**：`listen` 失败是
 *    异步 `'error'` 事件；没有监听者时它是**进程级 unhandled error** —— 用户点
 *    「新建账号」时若端口被占，看到的不是一条可读错误，而是**整个宿主进程退出**。
 * 2. **先 `listen` 再拼登录 URL**：`port` 是授权页的**必填参数**，而真实端口
 *    只有 listen 之后才知道（首选 10101 被占时会回退到随机端口）。
 * 3. **只绑 `127.0.0.1`**：绑 `0.0.0.0` 等于让同局域网的机器也能向这个端口投递
 *    伪造的 `code` + `tempToken`，把别人的授权写进用户凭据。
 *
 * ## 超时与关闭
 *
 * 两步式登录没有外层 `finally`：结果一旦落定（成功/失败/超时）就必须关掉 server，
 * 否则会一直占着监听端口；超时本身也负责关闭（并给可读文案）。
 */
export async function startDevecoLogin(options: DevecoLoginOptions = {}): Promise<DevecoLoginFlow> {
  const product = options.product ?? DEVECO
  const fetcher = options.fetcher ?? globalThis.fetch
  const timeoutMs = options.timeoutMs ?? DEVECO_LOGIN_TIMEOUT_MS
  /** 本次登录的一次性 nonce（32 位 hex）：登录 URL 的 `code`，回调必须逐字带回。 */
  const nonce = randomBytes(16).toString('hex')

  let resolveResult!: (value: DevecoOAuthTokenSet) => void
  let rejectResult!: (reason: unknown) => void
  const result = new Promise<DevecoOAuthTokenSet>((resolve, reject) => {
    resolveResult = resolve
    rejectResult = reject
  })
  /**
   * 这个 Promise 是手工创建的，而回调处理器可能在「构造完成」与「被 await」
   * 之间就把它 reject 掉（用户浏览器回调极快、或换证立刻失败）。那一段窗口里
   * Node 会把它视为**未处理的拒绝**（`minimax-auth.ts` 记着「本例必然走到」）。
   * 先挂一个空消费者把「已处理」标记打上，不影响后续消费者拿到同一份结果。
   */
  result.catch(() => {})

  let settled = false
  let closed = false
  /** 换证链是否已有一次在飞（见 `handleCallback` 的并发回调闸门）。 */
  let exchanging = false
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined
  let server: Server | undefined

  /** 只落定一次（重复回调/超时竞争都走这里）。 */
  const settleOnce = (value: DevecoOAuthTokenSet): void => {
    if (settled) return
    settled = true
    resolveResult(value)
  }
  const failOnce = (error: unknown): void => {
    if (settled) return
    settled = true
    rejectResult(error instanceof Error ? error : new Error(String(error)))
  }

  /**
   * 幂等的**软关闭**。
   *
   * ⚠️ 刻意**不**调 `server.closeAllConnections()`：成功路径上浏览器正在读那个
   * 302/200 响应，硬拆连接会让它报「连接被重置」—— 而那是一次**其实成功了**的登录
   * （`raccoon-authorize.ts` 的同款注释）。只有「没人欠响应」的场景（超时）
   * 也走软关闭：server.close 会让在途请求自然结束。
   */
  const close = (): void => {
    if (closed) return
    closed = true
    if (timeoutTimer !== undefined) {
      clearTimeout(timeoutTimer)
      timeoutTimer = undefined
    }
    server?.close(() => {})
  }

  /** 回调处理：三态校验（accept / ignore / cancel）+ 两步换证。 */
  const handleCallback = async (params: URLSearchParams, response: ServerResponse): Promise<void> => {
    // 已经结束过的登录：再来的回调（浏览器刷新/重放）只回一句提示，不重复换证。
    if (settled) {
      answerText(response, 200, '登录流程已结束，可以关闭此页面了')
      return
    }
    // 并发回调（浏览器/授权页重放）：只让第一个进入换证链，避免重复消费 tempToken。
    if (exchanging) {
      answerText(response, 200, '正在换取凭据，请稍候…')
      return
    }
    const quit = (params.get('quit') ?? '').trim().toLowerCase()
    const accessDenied = (params.get('access_denied') ?? '').trim().toLowerCase()
    const truthy = (value: string): boolean => value.length > 0 && value !== 'false' && value !== '0'
    if (truthy(quit) || truthy(accessDenied)) {
      // 用户主动取消：这是**终态**，不是「还没轮到」。
      redirectTo(response, `${product.apiBase}${product.loginFailedPath}`)
      failOnce(new Error(
        '[deveco] 你在浏览器里取消了登录（回调带 quit/access_denied）。'
        + '请在 Jet Hub 的 DevEco Code 面板重试，并在华为授权页点「允许」。',
      ))
      return
    }
    // ⚠️ 决定性的一行：`code` 是本地生成的 nonce，**不等只能继续等**。
    // 授权页可能先发别的帧（或上一个页面残留的回调），把「还没轮到」判成
    // 「登录失败」是这套流程里最容易写错、也最难让用户理解的一处。
    const code = (params.get('code') ?? '').trim()
    if (code !== nonce) {
      answerText(response, 400, '登录回调参数不匹配，继续等待官方页面的回调')
      return
    }
    // 只支持中国站（实测只有 siteId=1 可用，没有第二套站点）。
    const siteId = (params.get('siteId') ?? '').trim()
    if (siteId !== '1') {
      redirectTo(response, `${product.apiBase}${product.loginFailedPath}`)
      failOnce(new Error(
        `[deveco] 登录回调的站点不受支持（siteId=${siteId === '' ? '缺失' : siteId}）：`
        + '本渠道只支持中国站（siteId=1）的华为账号。请用中国站账号重新登录。',
      ))
      return
    }
    // ⚠️ 上游的 tempToken 可能带 `&` 尾巴（二手实现实测形态）⇒ 先截断到第一个 `&`。
    const rawTempToken = (params.get('tempToken') ?? '').trim()
    const tempToken = rawTempToken.split('&')[0]?.trim() ?? ''
    if (tempToken.length === 0) {
      redirectTo(response, `${product.apiBase}${product.loginFailedPath}`)
      failOnce(new Error(
        '[deveco] 登录回调缺少 tempToken：授权页可能没有把结果完整回传。'
        + '请重新登录；若反复出现，请确认浏览器没有拦截本地回调（127.0.0.1）。',
      ))
      return
    }
    exchanging = true
    try {
      const tokenSet = await exchangeTempToken(tempToken, product, fetcher)
      // 先给浏览器一个「成功」的收尾页（别让用户看着白屏），再落定结果。
      redirectTo(response, `${product.apiBase}${product.loginSuccessPath}`)
      settleOnce(tokenSet)
    } catch (error) {
      redirectTo(response, `${product.apiBase}${product.loginFailedPath}`)
      failOnce(error)
    } finally {
      exchanging = false
    }
  }

  server = createServer((request, response) => {
    // 回调路径之外一律 404：这个口子只服务一件事。
    const requestUrl = request.url ?? '/'
    const localPort = request.socket.localPort ?? 0
    let url: URL
    try {
      url = new URL(requestUrl, `http://127.0.0.1:${localPort}`)
    } catch {
      answerText(response, 400, '登录回调地址无效')
      return
    }
    if (url.pathname !== product.callbackPath) {
      answerText(response, 404, 'Not found')
      return
    }
    void collectCallbackParams(request, url)
      .then((params) => handleCallback(params, response))
      .catch((error: unknown) => {
        answerText(response, 400, '登录回调参数读取失败')
        failOnce(error)
      })
  })

  // 三条可用性兜底（见常量注释）。
  server.maxConnections = DEVECO_CALLBACK_MAX_CONNECTIONS
  server.headersTimeout = DEVECO_CALLBACK_HEADERS_TIMEOUT_MS
  server.requestTimeout = DEVECO_CALLBACK_REQUEST_TIMEOUT_MS
  server.setTimeout(DEVECO_CALLBACK_SOCKET_TIMEOUT_MS, (socket) => { socket.destroy() })

  // ⚠️ 首选端口被占用时必须回退，不能让「新建账号」在一台端口冲突的机器上整机不可用。
  const port = await listenWithFallback(server, DEVECO_PREFERRED_CALLBACK_PORT)
  const loginUrl = devecoLoginUrl(port, nonce, product)

  timeoutTimer = setTimeout(() => {
    failOnce(new Error(
      `[deveco] 登录超时（${Math.round(timeoutMs / 1000)} 秒内未完成）：没等到浏览器把授权结果送回本地回调。`
      + '请重试；若浏览器没自动打开，请手动打开面板上显示的登录地址。',
    ))
    close()
  }, timeoutMs)
  timeoutTimer.unref?.()

  // 结果落定即关 server（含超时/失败/取消路径）—— 两步式没有外层 finally。
  result.then(() => {}, () => {}).finally(() => { close() })

  // 拉起浏览器放在最后：此时 URL 一定已就绪（含实际端口）。
  if (options.openBrowser !== false) {
    try {
      ;(options.openBrowserImpl ?? openDevecoBrowser)(loginUrl)
    } catch {
      // 打开失败不影响流程：调用方会把 loginUrl 显示给用户手动打开。
    }
  } else {
    console.info('[deveco] 未自动打开浏览器，请手动打开 DevEco Code 登录地址:', loginUrl)
  }

  return { loginUrl, result, close }
}

/**
 * 在 `127.0.0.1` 上监听 `preferredPort`，被占用时回退到系统分配的随机端口。
 *
 * 只回退**可恢复**的启动错误（`EADDRINUSE` / `EACCES`）；其它错误（如畸形状态）
 * 重试没有意义，直接冒泡给调用方。
 */
async function listenWithFallback(server: Server, preferredPort: number): Promise<number> {
  try {
    return await listenOnPort(server, preferredPort)
  } catch (error) {
    const code = (error as { code?: unknown }).code
    if (code !== 'EADDRINUSE' && code !== 'EACCES') throw error
    return await listenOnPort(server, 0)
  }
}

/**
 * 在 `127.0.0.1:port` 上启动监听（`port = 0` 表示由系统分配），返回**实际**端口。
 *
 * ⚠️ `server.once('error', …)` **必须先于** `listen()` 注册（原因见
 * `startDevecoLogin` 的顺序纪律 ①）；拿到端口后再把一次性处理器降级为常驻监听，
 * 否则运行期的 `'error'`（如 EMFILE）仍是进程级崩溃。
 */
function listenOnPort(server: Server, port: number): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    let settled = false
    const onListenError = (error: Error): void => {
      if (settled) return
      settled = true
      reject(error)
    }
    server.once('error', onListenError)
    server.listen(port, '127.0.0.1', () => {
      settled = true
      server.removeListener('error', onListenError)
      server.on('error', () => { /* 运行期错误：吞掉以免崩进程，由上层超时兜底 */ })
      const address = server.address()
      const actualPort = typeof address === 'object' && address !== null ? address.port : 0
      if (actualPort === 0) {
        reject(new Error('[deveco] 登录回调服务器未能获得端口'))
        return
      }
      resolve(actualPort)
    })
  })
}

/**
 * 收集回调参数：`GET` 走 query，`POST` 读表单体。
 *
 * 解析优先级取自二手实现的实测形态：**体非空就用体**；这里做成「先 query、
 * 再被体覆盖」的合并 —— 它与「体优先」等价，但对「体只带了部分字段」的畸形
 * 回调更宽容（例如 code 在 query、其余在体里）。
 */
async function collectCallbackParams(request: IncomingMessage, url: URL): Promise<URLSearchParams> {
  const merged = new URLSearchParams(url.searchParams)
  if (request.method !== 'POST') return merged
  const body = await readRequestBody(request)
  if (body.trim().length === 0) return merged
  const fromBody = new URLSearchParams(body)
  for (const [key, value] of fromBody) merged.set(key, value)
  return merged
}

/** 读取请求体（上限见 `DEVECO_MAX_CALLBACK_BODY_BYTES`；超限即拒绝并断开）。 */
function readRequestBody(request: IncomingMessage): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    let done = false
    request.on('data', (chunk: Buffer) => {
      if (done) return
      total += chunk.length
      if (total > DEVECO_MAX_CALLBACK_BODY_BYTES) {
        done = true
        reject(new Error('[deveco] 登录回调请求体过大，已拒绝'))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      if (done) return
      done = true
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    request.on('error', (error: Error) => {
      if (done) return
      done = true
      reject(error)
    })
  })
}

/**
 * 两步换证：`tempToken` → 裸 JWT 文本 → `userInfo` → token set。
 *
 * 两个请求都是**浏览器味**的（UA / Accept-Language 见 `devecoJwtCheckHeaders`），
 * 与推理面用的 `deveco/<ver>` UA 刻意不同：混用会让换证在某个环节被拒，
 * 且报错形态很含糊（`src/deveco-product.ts` 的 `browserUserAgent` 注释）。
 *
 * 只做归一，不落盘：落盘由 `src/deveco-auth.ts` 负责（凭据形状在那边才有一份实现）。
 */
async function exchangeTempToken(
  tempToken: string,
  product: DevecoProduct,
  fetcher: typeof fetch,
): Promise<DevecoOAuthTokenSet> {
  // ① tempToken → 裸 JWT 文本
  const jwtToken = await fetchJwtToken(tempToken, product, fetcher)
  // ② JWT → userInfo / accessToken
  const url = devecoJwtCheckUrl(product)
  const headers = devecoJwtCheckHeaders(jwtToken, { refresh: false, product })
  let response: Response
  try {
    response = await fetcher(url, { method: 'GET', headers, signal: AbortSignal.timeout(DEVECO_REQUEST_TIMEOUT_MS) })
  } catch (error) {
    throw new Error(
      '[deveco] JWT 换 accessToken 网络失败：'
      + `${error instanceof Error ? error.message : String(error)}。请检查网络/代理后重试。`,
    )
  }
  const text = await response.text().catch(() => '')
  if (!response.ok) {
    throw new Error(
      `[deveco] JWT 换 accessToken 失败：HTTP ${response.status}`
      + describeDevecoResponseBody(text, response.status),
    )
  }
  const payload = parseDevecoJsonBody(text)
  if (payload === undefined || typeof payload !== 'object' || payload === null) {
    throw new Error(
      `[deveco] JWT 换 accessToken 的响应不是 JSON（HTTP ${response.status}）：${text.slice(0, 200)}`,
    )
  }
  const record = payload as Record<string, unknown>
  if (record.status !== true) {
    // 实测：`status=false`（或缺失）就是「这把 JWT 不被接受」的唯一形态。
    throw new Error(
      '[deveco] 换证被上游拒绝（响应 status 不为 true）：'
      + `${describeDevecoResponseBody(text, response.status) || '上游未给出原因'}。`
      + '请重新登录。',
    )
  }
  const userInfo = typeof record.userInfo === 'object' && record.userInfo !== null
    ? record.userInfo as Record<string, unknown>
    : undefined
  const accessToken = nonEmptyString(userInfo?.accessToken)
  if (accessToken === undefined) {
    // 没有 access 就**不产出半成品**：空白 token 等于「已登录但永远 401」。
    throw new Error('[deveco] 换证响应缺少 accessToken（userInfo.accessToken 为空），请重试登录')
  }
  const userId = nonEmptyString(userInfo?.userId)
  const userName = nonEmptyString(userInfo?.name)
  const realName = parseRealName(userInfo?.realName)
  // ⚠️ 上游的 `refreshToken` 实测**恒为空串**，刻意不往 token set 里塞：
  //    保留它只会让后来者误以为「能按 refresh_token 续期」，而真正可续期的材料是
  //    `jwtToken`（见 `isDevecoCredentialRefreshable`）。
  return {
    accessToken,
    jwtToken,
    expiresAt: Date.now() + DEVECO_ACCESS_TOKEN_TTL_MS,
    ...userId === undefined ? {} : { userId },
    ...userName === undefined ? {} : { userName },
    ...realName === undefined ? {} : { realName },
    siteId: '1',
  }
}

/** 第一步：`tempToken` → 裸 JWT 文本（校验它确实是三段式 JWT）。 */
async function fetchJwtToken(
  tempToken: string,
  product: DevecoProduct,
  fetcher: typeof fetch,
): Promise<string> {
  const url = devecoTempTokenCheckUrl(tempToken, product)
  let response: Response
  try {
    response = await fetcher(url, {
      method: 'GET',
      headers: {
        'User-Agent': product.browserUserAgent,
        'Accept-Language': 'zh-CN',
        Accept: '*/*',
      },
      signal: AbortSignal.timeout(DEVECO_REQUEST_TIMEOUT_MS),
    })
  } catch (error) {
    throw new Error(
      '[deveco] tempToken 换 JWT 网络失败：'
      + `${error instanceof Error ? error.message : String(error)}。请检查网络/代理后重试。`,
    )
  }
  const text = await response.text().catch(() => '')
  if (!response.ok) {
    throw new Error(
      `[deveco] tempToken 换 JWT 失败：HTTP ${response.status}`
      + describeDevecoResponseBody(text, response.status),
    )
  }
  const jwtToken = text.trim()
  // 响应体是**裸文本**，不是 JSON。上游在异常时会回 JSON/HTML ⇒ 用「三段式 JWT」
  // 这个形状判据把它挡在这里，给出可读原因（而不是让下一步的 401 去背锅）。
  if (!looksLikeJwt(jwtToken)) {
    // ⚠️ 贴进错误信息的原文片段**必须先确认不是令牌**：响应体若是「JWT + 尾巴」这类
    //    畸形体，开头就是一枚**真令牌**（续期全靠它）⇒ 贴出来等于把长期凭据写进
    //    错误信息 / 日志。这类体只报长度，不贴原文。
    const startsWithJwt = JWT_LIKE_PREFIX.test(jwtToken)
    const snippet = startsWithJwt
      ? `（响应体以令牌开头、共 ${jwtToken.length} 字符，疑似「JWT + 尾巴」的畸形响应，原文不贴出）`
      : describeDevecoResponseBody(jwtToken, response.status) || jwtToken.slice(0, 200)
    throw new Error(
      '[deveco] tempToken 换 JWT 的响应不是 JWT（上游可能返回了错误报文）：'
      + `${snippet}`,
    )
  }
  return jwtToken
}

/**
 * 「开头就是一枚 JWT 形状的串」（后面可以还跟着别的东西）。
 *
 * 与 {@link looksLikeJwt} 的区别：本判据**只看开头**，专门用于识别「JWT + 尾巴」
 * 的畸形响应体 —— 好让错误信息**不贴原文**。
 */
const JWT_LIKE_PREFIX = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/u

/**
 * 形状判据：三段 base64url、段间以 `.` 分隔、**整串再无其它字符**（JWT 的通用形状）。
 *
 * ⚠️ 必须逐字符校验，不能只数 `.` 的个数（2026-12-13 评审 Y4，单测实测）：
 *    旧判据是「无空白 + 恰好两个 `.`」，而 `aaa.bbb.ccc<html>oops` 这种
 *    「JWT + 不含空白的尾巴」**照样通过** ⇒ 带尾巴的值被当成合法 JWT 存进凭据、
 *    再放进 `jwtToken` 请求头，后面每一步都拿着一枚坏票去打上游。
 * ⚠️ 尾部容许 1–2 个 `=`：JWT 规范是不带 padding 的 base64url，但个别实现会保留；
 *    一律拒绝 `=` 会把**正常登录**判成失败，那比放进来一个畸形体严重得多。
 */
function looksLikeJwt(value: string): boolean {
  return /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+={0,2}$/u.test(value)
}

/**
 * 打开系统浏览器（**不经 shell**）。
 *
 * ⚠️ 绝不能用 `cmd /c start`：`cmd.exe` 把 URL 里的 `&` 当**命令分隔符**，
 * 登录 URL 恰好带多个 query 参数 ⇒ URL 被截断成半条，症状是「回调永不到达」
 * 或「弹出一个文件管理器窗口」。
 *
 * ⚠️ `execFile` 第三个参数（空回调）**不是装饰**：`execFile` 的失败是异步
 * `'error'` 事件，传了回调 Node 才会代为挂上 `'error'` 监听器；删掉它会把
 * 未捕获异常打到宿主进程上（POSIX 上 `open`/`xdg-open` 不存在时尤其明显）。
 */
function openDevecoBrowser(url: string): void {
  // 与 `accio-oauth.ts` / `login.ts` 同一条面板闸门（默认开）：
  // 用户关掉「自动打开浏览器」后只把地址写日志，让 ta 手动复制。
  if (!autoOpenBrowserEnabled()) {
    console.info('[deveco] 已关闭「自动打开浏览器」，请手动打开 DevEco Code 登录地址:', url)
    return
  }
  try {
    if (process.platform === 'win32') {
      execFile('rundll32.exe', ['url.dll,FileProtocolHandler', url], () => {})
      return
    }
    execFile(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], () => {})
  } catch {
    // 打开失败不影响流程：调用方会把 loginUrl 显示给用户手动打开。
  }
}

/** 302 到官方收尾页（让用户在浏览器里看到结果，而不是对着一片白屏）。 */
function redirectTo(response: ServerResponse, location: string): void {
  try {
    response.writeHead(302, { Location: location, Connection: 'close' }).end()
  } catch {
    // 客户端已断开（用户关了标签页）：登录结果仍会照常落定，这里无需处理。
  }
}

/** 回一段纯文本并结束响应。 */
function answerText(response: ServerResponse, status: number, body: string): void {
  try {
    response
      .writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' })
      .end(body)
  } catch {
    // 同 redirectTo 的注释：断开不影响登录结果。
  }
}

/** 非空字符串（trim 后）；其它一律 `undefined`。 */
function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

/**
 * 上游 `realName` 的宽松布尔归一。
 *
 * 实测它既可能是 bool 也可能是字符串（二手实现用过
 * `String(v).trim().toLowerCase() === 'true'`）；只有明确为真才记 `true`，
 * 「读不到」返回 `undefined`（不冒充 false —— 三者语义不同）。
 */
function parseRealName(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value === 1 ? true : value === 0 ? false : undefined
  const text = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (text === 'true' || text === '1') return true
  if (text === 'false' || text === '0' || text === '') return false
  return undefined
}
