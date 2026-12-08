/**
 * QuWork 网页版登录：起一个**独立 profile、可见**的浏览器窗口，等用户在
 * `https://quwork.cn/chat/login` 完成手机号/微信登录，再从页面 localStorage
 * 读回会话。
 *
 * ## 为什么读 localStorage 就够
 *
 * QuWork Chat 把登录响应归一化后写在 `localStorage['quwork-chat-auth']`：
 *
 * ```json
 * { "version": 2, "session": { "accessToken": "…", "expiresAt": 0,
 *   "llmToken": "sk-…", "user": { "id": 1, "phone": "…" } } }
 * ```
 *
 * `llmToken` 正是模型网关的 Bearer，**只在登录响应里下发一次**（没有换发端点）
 * ⇒ 浏览器登录是拿到它的唯一自动化途径，不需要抓网络响应。
 *
 * ## 复用 `ChromiumSession` 的 CDP 通道
 *
 * 与 `magicrew-browser-login.ts` / `baizhi-browser-login.ts` 同款：
 * `Target.getTargets` → `Target.attachToTarget { flatten: true }` →
 * `Runtime.evaluate`（**必须带 sessionId**）。⚠️ 每轮都要重新 attach：
 * 登录成功后页面会从 `/chat/login` 导航到 `/chat/`，旧 sessionId 会失效。
 *
 * @module src/qurwork-browser-login.ts
 */

import {
  BrowserDeploymentError,
  ChromiumSession,
  browserCandidates,
  browserNotFoundMessage,
  findBrowserExecutable,
  sleep as defaultSleep,
} from './chromium-session.js'
import { QURWORK, type QurworkProduct } from './qurwork-product.js'
import { parseQurworkChatSession, type QurworkChatSession } from './qurwork.js'

/** 等待用户完成登录的上限（毫秒），与 magicrew / monkeycode 同档。 */
export const QURWORK_BROWSER_LOGIN_TIMEOUT_MS = 240_000

/** 轮询间隔（毫秒）。 */
export const QURWORK_BROWSER_LOGIN_POLL_MS = 500

/** 单次 CDP 调用超时（毫秒）。 */
const CDP_TIMEOUT_MS = 15_000

/** 页面 localStorage 的会话键。 */
export const QURWORK_CHAT_AUTH_STORAGE_KEY = 'quwork-chat-auth'

/** 在页面里读取会话原文的表达式（解析留在 Node 侧，便于单测）。 */
export const QURWORK_SESSION_EXPRESSION =
  `(() => { try { return window.localStorage.getItem(${JSON.stringify(QURWORK_CHAT_AUTH_STORAGE_KEY)}) || '' } catch { return '' } })()`

/** 一个已起好浏览器的网页登录会话。 */
export interface QurworkBrowserLogin {
  /** 收掉浏览器（**幂等**，必须在 `finally` 里调）。 */
  close(): void
  /**
   * 等用户登完并读到会话；**绝不抛错** —— 用户没登完 / 关窗 / 超时都返回
   * `undefined`，由调用方给可读文案。
   */
  waitForLogin(timeoutMs?: number): Promise<QurworkChatSession | undefined>
}

/** 浏览器会话的最小依赖面（便于单测注入假会话）。 */
export interface QurworkLoginSession {
  cdp: { send: (method: string, params?: unknown, timeoutMs?: number, sessionId?: string) => Promise<unknown> } | undefined
  readonly exited: boolean
  start(): Promise<void>
  dispose(): void
  readonly userDataDir: string | undefined
}

/** 起浏览器用的选项。 */
export interface QurworkLoginSessionOptions {
  executablePath: string
  hideWindow: boolean
  windowSize: string
  profilePrefix: string
  initialUrl: string
  label: string
  notFoundHint: string
  readyTimeoutMs?: number
  log?: (message: string) => void
}

/** `createChromiumQurworkLogin` 的依赖（生产缺省全接线；单测逐个注入）。 */
export interface QurworkBrowserLoginDeps {
  product?: QurworkProduct
  resolveBrowser?: () => string | undefined
  platform?: NodeJS.Platform
  executablePath?: string
  readyTimeoutMs?: number
  timeoutMs?: number
  pollIntervalMs?: number
  readSession?: (session: QurworkLoginSession) => Promise<QurworkChatSession | undefined>
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  log?: (message: string) => void
  sessionFactory?: (options: QurworkLoginSessionOptions) => Promise<QurworkLoginSession>
}

function normalizeTimeoutMs(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return QURWORK_BROWSER_LOGIN_TIMEOUT_MS
  }
  return Math.min(Math.max(Math.trunc(value), 1_000), 600_000)
}

/** 从 URL 取 hostname；非法返回空串。 */
function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase()
  } catch {
    return ''
  }
}

/** QuWork 相关的 host（登录页与控制台同域）。 */
function isQurworkHost(hostname: string): boolean {
  return hostname === 'quwork.cn' || hostname.endsWith('.quwork.cn')
}

/** 在 `Target.getTargets` 的结果里找 QuWork 的 page target。 */
function pickPageTarget(targets: unknown): { targetId: string } | undefined {
  const infos = (targets as { targetInfos?: unknown } | undefined)?.targetInfos
  if (!Array.isArray(infos)) return undefined
  for (const raw of infos) {
    const info = raw as { type?: unknown, url?: unknown, targetId?: unknown }
    if (info.type !== 'page') continue
    if (typeof info.url !== 'string' || typeof info.targetId !== 'string') continue
    if (!isQurworkHost(hostnameOf(info.url))) continue
    return { targetId: info.targetId }
  }
  return undefined
}

/**
 * 通过 CDP 读一次 `localStorage['quwork-chat-auth']`。
 *
 * ⚠️ 任何一步失败都返回 `undefined`（不抛）：这条路径每 500ms 走一次，
 * 「页面还在加载 / 用户还没登」都是正常未完成态。
 */
export async function readQurworkSessionViaCdp(
  session: Pick<QurworkLoginSession, 'cdp'>,
  onError?: (error: unknown) => void,
): Promise<QurworkChatSession | undefined> {
  const cdp = session.cdp
  if (cdp === undefined) return undefined
  let sessionId: string | undefined
  try {
    const targets = await cdp.send('Target.getTargets', {}, CDP_TIMEOUT_MS)
    const target = pickPageTarget(targets)
    if (target === undefined) return undefined
    const attached = await cdp.send(
      'Target.attachToTarget',
      { targetId: target.targetId, flatten: true },
      CDP_TIMEOUT_MS,
    ) as { sessionId?: unknown } | undefined
    const attachedId = typeof attached?.sessionId === 'string' ? attached.sessionId : ''
    if (attachedId.length === 0) return undefined
    sessionId = attachedId
    const evaluated = await cdp.send(
      'Runtime.evaluate',
      { expression: QURWORK_SESSION_EXPRESSION, returnByValue: true },
      CDP_TIMEOUT_MS,
      attachedId,
    ) as { result?: { value?: unknown } } | undefined
    return parseQurworkChatSession(evaluated?.result?.value)
  } catch (error) {
    onError?.(error)
    return undefined
  } finally {
    if (sessionId !== undefined) {
      try {
        await cdp.send('Target.detachFromTarget', { sessionId }, CDP_TIMEOUT_MS)
      } catch {
        // 尽力而为；收窗时整条通道一起关闭。
      }
    }
  }
}

class ChromiumQurworkLogin implements QurworkBrowserLogin {
  private closed = false
  private lastReadError: string | undefined
  private readonly defaultTimeoutMs: number
  private readonly sleep: (ms: number) => Promise<void>
  private readonly now: () => number
  private readonly pollIntervalMs: number
  private readonly log: ((message: string) => void) | undefined
  private readonly read: () => Promise<QurworkChatSession | undefined>

  constructor(
    private readonly session: QurworkLoginSession,
    deps: QurworkBrowserLoginDeps,
    defaultTimeoutMs: number,
  ) {
    this.defaultTimeoutMs = defaultTimeoutMs
    this.sleep = deps.sleep ?? defaultSleep
    this.now = deps.now ?? Date.now
    this.pollIntervalMs = deps.pollIntervalMs ?? QURWORK_BROWSER_LOGIN_POLL_MS
    this.log = deps.log
    this.read = async () => {
      if (this.closed || this.session.exited) return undefined
      const read = deps.readSession
      if (read !== undefined) return await read(this.session)
      const session = await readQurworkSessionViaCdp(this.session, (error) => {
        const message = error instanceof Error ? error.message : String(error)
        if (this.lastReadError === message) return
        this.lastReadError = message
        this.log?.(`[qurwork] 读取登录态失败（CDP）：${message}`)
      })
      if (session !== undefined) this.lastReadError = undefined
      return session
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    try {
      this.session.dispose()
    } catch {
      // 尽力而为：窗口/进程/临时目录各有兜底。
    }
  }

  async waitForLogin(timeoutMs: number = this.defaultTimeoutMs): Promise<QurworkChatSession | undefined> {
    const timeout = normalizeTimeoutMs(timeoutMs)
    const deadline = this.now() + timeout
    while (this.now() < deadline) {
      if (this.closed) return undefined
      const session = await this.read()
      // ⚠️ 读到会话就返回：`llmToken` 可能为空（未激活账号），由 `QurworkAuth`
      // 给出**明确**的「未下发模型令牌」文案；继续在这里空等只会让用户看到
      // 5 分钟超时，而真实原因被埋掉。
      if (session !== undefined) return session
      if (this.session.exited) {
        this.log?.('[qurwork] 浏览器窗口已关闭，停止等待登录')
        return undefined
      }
      await this.sleep(this.pollIntervalMs)
    }
    this.log?.(`[qurwork] 等待网页登录超时（${timeout}ms），未读到 llmToken`)
    return undefined
  }
}

/**
 * 起浏览器并打开 QuWork 登录页（独立 profile、可见窗口）。
 */
export async function createChromiumQurworkLogin(
  deps: QurworkBrowserLoginDeps = {},
): Promise<QurworkBrowserLogin> {
  const product = deps.product ?? QURWORK
  const executable = deps.executablePath ?? (deps.resolveBrowser ?? findBrowserExecutable)()
  if (executable === undefined || executable.length === 0) {
    throw new BrowserDeploymentError(
      'QuWork: 找不到可用的浏览器（网页版登录需要本机有一个 Chromium 内核浏览器）。'
        + browserNotFoundMessage(deps.platform ?? process.platform, 'ZCODE_CHROME_PATH', {
          tried: browserCandidates({ platform: deps.platform })
            .filter((candidate) => candidate.length > 0),
          overrideValue: process.env.ZCODE_CHROME_PATH,
        }),
      'browser-not-found',
    )
  }
  const sessionOptions: QurworkLoginSessionOptions = {
    executablePath: executable,
    // ⚠️ 窗口必须可见：用户要手动完成手机号/微信登录与滑块验证。
    hideWindow: false,
    windowSize: '1024,800',
    profilePrefix: 'qurwork-login-',
    initialUrl: product.loginUrl,
    label: 'QuWork',
    notFoundHint: '（网页版登录需要本机有一个 Chromium 内核浏览器）',
    ...deps.readyTimeoutMs === undefined ? {} : { readyTimeoutMs: deps.readyTimeoutMs },
    ...deps.log === undefined ? {} : { log: deps.log },
  }
  const session = await (deps.sessionFactory
    ?? ((options: QurworkLoginSessionOptions) => new ChromiumSession(options) as unknown as QurworkLoginSession))(sessionOptions)
  try {
    await session.start()
  } catch (error) {
    session.dispose()
    throw error
  }
  return new ChromiumQurworkLogin(session, deps, normalizeTimeoutMs(deps.timeoutMs))
}

/** 起一次网页登录（便捷包装）；调用方必须在 `finally` 里 `close()`。 */
export async function startQurworkBrowserLogin(
  options: { product?: QurworkProduct; timeoutMs?: number; log?: (message: string) => void } = {},
): Promise<QurworkBrowserLogin> {
  return await createChromiumQurworkLogin({
    ...options.product === undefined ? {} : { product: options.product },
    ...options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs },
    ...options.log === undefined ? {} : { log: options.log },
  })
}
