/**
 * DevEco Code 建号分支的 **RPC 级行为守卫**（2026-12-12 接线审计 M4 / L7）。
 *
 * 被测源码：`src/jet-hub-rpc.ts` 里 deveco 出现的**四处必须同源**的判据：
 *
 * | # | 位置 | 漏掉 deveco 那一项的后果 |
 * |---|---|---|
 * | ① | `account.create` 的 `provider === DEVECO.id && req.mode === 'browser'` | 落到链尾的 `unknown provider: deveco`，渠道**完全不可用** |
 * | ② | `sweepAbandonedMagicrewBrowserLogins` 的 `entry.provider !== DEVECO.id` | 宿主崩溃/重启后「登录中途关窗」的占位卡**永不收口** = 幽灵卡片 |
 * | ③ | `account.create` 之后、`account.list` 里触发 sweep 的 `req.provider === DEVECO.id` | 同上：sweep 的内部判据再全，**这一家也永不触发它** |
 * | ④ | `login.poll` 的在途任务共享 `entry.provider === DEVECO.id` | 登录中点刷新落到「凭据缺失 ⇒ `{done:false}`」，前端转圈到 5 分钟，而账号其实早已建好 |
 *
 * ## 为什么需要这一份（审计实测）
 *
 * 改前：把 ②③④ 任一处的 `DEVECO.id` 删掉，**全套一万六千条单测仍然全绿** ——
 * 四份 deveco 单测全是纯函数 / 适配器层，`registerJetHubRpc` 命中数为 0。
 * 本仓反复记录过这种「接线层零守卫」形态（Marvis 在 2026-11-09 的评审 I1 里
 * 就是 ③ 漏了一处）。
 *
 * ## 判据打在**行为**上
 *
 * 与 `qurwork-rpc-account-create.spec.ts` / `qurwork-login-failures.spec.ts` 同构：
 * 真 `AccountPool` + 真 `DevecoAuth`（只把「起本地回调 server + 开浏览器」换成
 * 注入的假登录流）+ 假凭据库，经 `registerJetHubRpc` 注册后**真的发 RPC 请求**。
 * 每一处名单项都有一条「删掉它就红」的行为用例（见各用例顶部的「变异」注释）；
 * 末尾另有一条源码文本判据作补充（与 `magicrew-browser-login.spec.ts` 对两站
 * 那条守卫同型），文本断言**只补位、不替代**行为断言。
 *
 * ⚠️ 全程离线：绝不起本地回调 server、绝不开浏览器；`fetcher` 一被调用就抛错
 * （登录成功后的落盘收口**不该**打网络；换证由注入的假 `result` 直接给 token set）。
 */

import { readFileSync } from 'node:fs'

import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'

/**
 * 把「找系统默认浏览器 / 真的 spawn 浏览器」换成**可控替身**（2026-12-13）。
 *
 * ## 为什么需要
 *
 * deveco 的建号分支与其余浏览器登录渠道同款，由宿主拉起**无痕独立窗口**
 * （`openIncognitoWindow`）。该函数在单测里被 `NODE_ENV === 'test'` 断路器
 * 挡住、恒回 `false` ⇒ 「到底有没有尝试拉起、传的是哪个地址」这两格在默认
 * 环境里**不可观察**。这里保留 `login.js` 的其余导出，只把断路器与
 * 「找浏览器」换成可编程的替身：
 *
 * - `setIncognitoProbe({ browser: 'found' | 'missing' })` 决定「找不找得到默认浏览器」；
 * - `incognitoProbe` 记录**尝试拉起的地址**与**是否真的走到 spawn**。
 *
 * ⚠️ 替身**绝不 spawn** 任何进程：`child_process.spawn` 一被调用就抛错并记账。
 */
const incognitoProbe = { attemptedUrls: [] as string[], spawned: 0 }
const incognitoSwitch = { browser: 'missing' as 'found' | 'missing' }
vi.mock('../../src/login.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/login.js')>()
  const { autoOpenBrowserEnabled } = await import('../../src/login-preferences.js')
  return {
    ...actual,
    openIncognitoWindow: (url: string): boolean => {
      // 与真实实现**同序**的两道闸（测试断路器在真实实现里恒开，这里不模拟它）：
      // ① 面板的「自动打开浏览器」开关 → ② 找不找得到默认浏览器。
      // ⚠️ ① 直接读真实的开关函数（它住在 `login-preferences.ts`）：默认开，
      //    被关掉时各用例会自己把它关上再断言「不拉起」。
      if (!autoOpenBrowserEnabled()) return false
      if (incognitoSwitch.browser === 'missing') return false
      incognitoProbe.attemptedUrls.push(url)
      incognitoProbe.spawned += 1
      return true
    },
  }
})

import { AccountPool } from '../../src/account-pool.js'
import { DevecoAuth } from '../../src/deveco-auth.js'
import { DEVECO } from '../../src/deveco-product.js'
import type { DevecoLoginFlow, DevecoOAuthTokenSet } from '../../src/deveco-oauth.js'
import { JET_HUB_API_PATH, registerJetHubRpc } from '../../src/jet-hub-rpc.js'

// ── fixtures ────────────────────────────────────────────────────────────

/** 一次「用户在浏览器里登完了」的 token set（字段形状见 `DevecoOAuthTokenSet`）。 */
function tokenSet(overrides: Partial<DevecoOAuthTokenSet> = {}): DevecoOAuthTokenSet {
  return {
    accessToken: 'access-a',
    jwtToken: 'jwt-a',
    expiresAt: Date.now() + 30 * 60_000,
    userId: '10000000000000001',
    userName: 'demo****',
    realName: false,
    siteId: '1',
    ...overrides,
  }
}

/** 假凭据库：`credentialRef()` 返回带 brand 的字符串 ⇒ 一律 `String(ref)` 取键。 */
class FakeStore {
  readonly values = new Map<string, string>()

  async resolve(ref: unknown): Promise<{ value: string } | undefined> {
    const value = this.values.get(String(ref))
    return value === undefined ? undefined : { value }
  }

  async set(ref: unknown, value: string): Promise<void> {
    this.values.set(String(ref), value)
  }

  async unset(ref: unknown): Promise<void> {
    this.values.delete(String(ref))
  }

  saved(refName: string): Record<string, unknown> | undefined {
    const raw = this.values.get(refName)
    return raw === undefined ? undefined : JSON.parse(raw) as Record<string, unknown>
  }
}

type RpcResult = { ok: boolean, value?: unknown, error?: { code?: string, message: string } }
type PollValue = { done: boolean, success?: boolean, error?: string }

/** 用例脚本：假登录流怎么落定、要不要卡住、`startLogin` 要不要同步抛。 */
interface Script {
  /** `result` resolve 出的 token set；与 `rejectWith` 二选一。 */
  tokenSet?: DevecoOAuthTokenSet
  /** `result` reject 的原因（超时 / 关窗 / 换证失败）。 */
  rejectWith?: Error
  /**
   * 「用户还在浏览器里」的闸门：给了就卡住 `result`，直到用例 `release()`。
   *
   * ⚠️ 这是本文件唯一能区分「占位先登记再等用户」与「等用户登完才登记」的手段：
   * 不卡住的话后台任务瞬间落定，两种实现在断言上不可区分。
   */
  gate?: boolean
  /** 让 `DevecoAuth.startLogin` **同步抛**（模拟本地回调端口起不来 / 被占用）。 */
  startLoginThrows?: Error
  /**
   * 系统里「找不找得到默认浏览器」。默认 `missing`（拉不起无痕窗 ⇒ 回报 `false`）。
   * ⚠️ 默认取 `missing` 是刻意的：既有用例都不关心开窗，保持「什么都没拉起」。
   */
  browser?: 'found' | 'missing'
}

/**
 * 搭一个能跑 `account.create` / `account.list` / `login.poll` 的最小宿主。
 *
 * ⚠️ **绝不起真回调 server、绝不打上游**：`loginFlowFactory` 返回假登录流，
 * `fetcher` 一打就抛 —— 登录收口路径不该有任何网络请求，多打一次就该红。
 */
async function setup(script: Script = {}) {
  let stored: Record<string, unknown> = { accounts: [], disabledModels: {} }
  const ctxLike = new Context() as never as {
    provide: (name: string, value: unknown) => void
    get: (name: string) => unknown
  }
  const store = new FakeStore()
  const credentials = store as unknown as {
    resolve: (ref: unknown) => Promise<{ value: string } | undefined>
    set: (ref: unknown, value: string) => Promise<void>
    unset: (ref: unknown) => Promise<void>
  }
  ctxLike.provide('credentials', credentials)
  const pool = new AccountPool({
    get: (key: string) => key === 'settings'
      ? {
          register: () => ({
            get: () => stored,
            replace: async (value: Record<string, unknown>) => { stored = value },
          }),
        }
      : undefined,
    logger: { warn: () => {}, info: () => {} },
    credentials,
  } as never)
  ctxLike.provide('accountPool', pool)

  let releaseGate: () => void = () => {}
  const gate = {
    promise: new Promise<void>((resolve) => { releaseGate = resolve }),
    release: () => { releaseGate() },
  }

  const warnings: string[] = []
  /** 最底层登录入口收到的 `openBrowser`（`undefined` = 调用方没传这一项）。 */
  const loginOptionsSeen: Array<boolean | undefined> = []
  incognitoSwitch.browser = script.browser ?? 'missing'
  const auth = new DevecoAuth(ctxLike as never, {
    loginFlowFactory: async (params): Promise<DevecoLoginFlow> => {
      loginOptionsSeen.push(params.openBrowser)
      const result = (async (): Promise<DevecoOAuthTokenSet> => {
        // 先挂上「等用户」的闸门再落定：让占位条目有机会被观察到。
        if (script.gate === true) await gate.promise
        if (script.rejectWith !== undefined) throw script.rejectWith
        return tokenSet(script.tokenSet)
      })()
      // 结果可能早于消费者挂上处理器就落定 ⇒ 先挂空消费者，避免 unhandledRejection。
      result.catch(() => {})
      return { loginUrl: 'http://127.0.0.1:10101/authorize', result, close: () => {} }
    },
    fetcher: (async () => {
      throw new Error('deveco-rpc-account-create：建号/登录收口路径不应发起网络请求')
    }) as unknown as typeof fetch,
  })
  // 把 auth 内部的 warn 收进来（判「不许静默」用）；`Service` 的 logger 经 ctx 取。
  ctxLike.provide('logger', {
    warn: (message: string) => { warnings.push(String(message)) },
    info: () => {},
    debug: () => {},
  })
  if (script.startLoginThrows !== undefined) {
    vi.spyOn(auth, 'startLogin').mockRejectedValue(script.startLoginThrows)
  }

  // ⚠️ `loginCredentialLanded` 会读 `auths.officeace.readCredential`；officeace 整个
  //    缺席时那次属性读取是同步 TypeError ⇒ 判 `'unknown'` ⇒ `failLogin` 走
  //    「不删账号」的安全腿（生产里 officeace 恒存在，故这不是要测的分支）。
  let handler: ((req: Request) => Promise<Response>) | undefined
  const rpcCtx = {
    credentials,
    get: (key: string) => {
      if (key === 'connection') {
        return {
          fetch: {
            register: (config: { path: string, fetch: typeof handler }) => {
              if (config.path === JET_HUB_API_PATH) handler = config.fetch
            },
          },
        }
      }
      if (key === 'credentials') return credentials
      if (key === 'llm') return { listModels: async () => [], resolveModelInfo: async () => ({}) }
      return undefined
    },
    inject: (_deps: string[], cb: (c: unknown) => void) => { cb(rpcCtx) },
    logger: { warn: () => {}, info: () => {}, debug: () => {} },
    emit: () => {},
  }
  registerJetHubRpc(rpcCtx as never, pool, {
    deveco: auth,
    officeace: {},
  } as never)
  if (handler === undefined) throw new Error('RPC handler 未注册')

  const invoke = async (method: string, payload: unknown): Promise<RpcResult> => {
    const response = await handler!(new Request('http://localhost/api/jet-hub', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request', rpcId: 'r1', method: 'jet-hub',
        payload: { method, payload },
      }),
    }))
    const body = await response.json() as { result: RpcResult }
    return body.result
  }

  return {
    pool,
    store,
    auth,
    warnings,
    /** 最底层登录入口收到的 `openBrowser` 逐次记录（断言「宿主有没有把开窗接过去」）。 */
    loginOptionsSeen,
    release: () => { gate.release() },
    callCreate: () => invoke('account.create', { provider: 'deveco', mode: 'browser' }),
    callPoll: (accountId: string) => invoke('login.poll', { accountId, provider: 'deveco' }),
    /** 按 provider 触发 `account.list`（它内部的 sweep 名单是本文件要守的第 ③ 处）。 */
    callList: (provider: string = 'deveco') => invoke('account.list', { provider }),
  }
}

/** 有界轮询：`login.poll` 对 deveco 会 `await` 在途任务 ⇒ 一拍即落定。 */
async function pollUntilDone(
  callPoll: (accountId: string) => Promise<RpcResult>,
  accountId: string,
): Promise<PollValue> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const polled = await callPoll(accountId)
    expect(polled.ok, `login.poll 应当成功：${polled.error?.message ?? ''}`).toBe(true)
    const value = polled.value as PollValue
    if (value.done) return value
    await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
  }
  throw new Error('login.poll 在 100 拍内没有落定')
}

/** 有界等待池条目消失（`failLogin` 的 `removeAccount` 是 `void` 起的，不 await）。 */
async function waitUntilGone(pool: AccountPool, accountId: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (pool.findAccount(accountId) === undefined) return
    await new Promise<void>((resolve) => { setTimeout(resolve, 5) })
  }
}

/**
 * 把「现在」往前拨过占位条目的 TTL（10 分钟）。
 *
 * ⚠️ 拨 11 分钟而不是更久：`loginMergedRedirect` / `loginFailures` 的 TTL 是 30 分钟，
 *    拨过头会把别的记录也一起放过期，让「因为哪一条 TTL 而红」变得说不清。
 */
function fastForwardPastPendingTtl(): () => void {
  const realNow = Date.now.bind(Date)
  let offset = 0
  vi.spyOn(Date, 'now').mockImplementation(() => realNow() + offset)
  offset = 11 * 60_000
  return () => { offset = 0 }
}

/**
 * 直接往池里塞一张 deveco 占位卡（模拟「宿主崩溃 / 重启前的残留」：本进程
 * 没有它的在途任务，也没有凭据）。
 *
 * ⚠️ 凭据 ref 必须是**生产同形**的 `DEVECO_ACCOUNT_<8 位大写 hex>`：
 *    `credentialRef()` 的语法是 `[A-Za-z_][A-Za-z0-9_]*`，带连字符的 ref 会在
 *    sweep 的「凭据是否落库」判定里抛错 ⇒ 判 `'unknown'` ⇒ **不删**（不可逆删除
 *    必须建立在确证上）。用畸形 ref 夹具会把「守卫没生效」误测成「守卫生效」。
 */
async function seedOrphanPlaceholder(pool: AccountPool, id: string): Promise<string> {
  const credentialRef = `DEVECO_ACCOUNT_${id.replace(/^deveco-/u, '').toUpperCase()}`
  await pool.addAccount({
    id,
    provider: DEVECO.id,
    nickname: DEVECO.displayName,
    enabled: true,
    credentialRef,
    refreshable: false,
    createdAt: Date.now(),
  })
  return credentialRef
}

// ── ① account.create 的 browser 分支 ────────────────────────────────────

describe("★ account.create({ provider: 'deveco', mode: 'browser' })：占位条目 + 立刻返回", () => {
  afterEach(() => {
    vi.restoreAllMocks()
    // 无痕窗替身的记账必须逐用例清零，否则「拉起次数」会跨用例累加。
    incognitoProbe.attemptedUrls.length = 0
    incognitoProbe.spawned = 0
    incognitoSwitch.browser = 'missing'
  })

  // ── 无痕独立窗口（2026-12-13：与其余浏览器登录渠道同款）────────────────

  /**
   * 变异：把建号分支里 `startLogin({ …, openBrowser: false })` 的 `openBrowser: false`
   * 删掉 ⇒ 登录入口回到「自己开系统浏览器」的默认行为，而宿主又拉起一个无痕窗
   * ⇒ 用户同时面对**两个登录页**。本用例红在「最底层入口必须收到 false」。
   */
  it('★★ 建号时把「打开浏览器」交给宿主：最底层登录入口收到 openBrowser:false（不得自己再开一个系统浏览器）', async () => {
    const h = await setup({ browser: 'found' })

    const created = await h.callCreate()
    expect(created.ok, `account.create 应当成功：${created.error?.message ?? ''}`).toBe(true)

    expect(h.loginOptionsSeen, '建号分支必须显式传 openBrowser:false').toEqual([false])
  })

  /**
   * 变异：删掉建号分支末尾的 `const incognitoOpened = openIncognitoWindow(started.loginUrl)`
   * ⇒ ① `incognitoOpened` 恒为 `false`（前端据此改开普通窗口，隔离性丢失）；
   *    ② `attemptedUrls` 为空。两格都红。
   */
  it('★★ 找得到默认浏览器 ⇒ 宿主拉起无痕独立窗口打开**登录地址**，并回报 incognitoOpened:true', async () => {
    const h = await setup({ browser: 'found' })

    const created = await h.callCreate()
    expect(created.ok).toBe(true)
    const value = created.value as { accountId: string, loginUrl: string, incognitoOpened?: boolean }

    expect(value.incognitoOpened, '拉起成功必须如实回报 true（前端据此不再自己开窗）').toBe(true)
    // 拉起的是**登录入口给的**那个地址（含实际端口与本次 nonce），不是另造的一个。
    expect(incognitoProbe.attemptedUrls).toEqual([value.loginUrl])
    expect(incognitoProbe.spawned, '一次建号只拉起一个窗口').toBe(1)
  })

  /**
   * 变异：把建号分支的返回值写死成 `incognitoOpened: true`（不看 `openIncognitoWindow`
   * 的结果）⇒ 找不到浏览器时前端以为自己不用开窗 ⇒ **没有任何登录窗口**，
   * 用户只能等到超时。本用例红在「必须如实回报 false」。
   */
  it('★★ 找不到默认浏览器 ⇒ 不假装开了窗：如实回报 incognitoOpened:false，且一次都没拉起', async () => {
    const h = await setup({ browser: 'missing' })

    const created = await h.callCreate()
    expect(created.ok).toBe(true)
    const value = created.value as { accountId: string, loginUrl: string, incognitoOpened?: boolean }

    expect(value.incognitoOpened, '拉不起来必须回报 false（前端据此回退到普通窗口）').toBe(false)
    expect(incognitoProbe.attemptedUrls, '找不到浏览器时不该有任何拉起动作').toEqual([])
    // 回退要靠这个地址：拉起失败时它必须照常返回，不能一并丢掉。
    expect(value.loginUrl).toBe('http://127.0.0.1:10101/authorize')
  })

  /**
   * 变异：删掉 ① 的 `provider === DEVECO.id && req.mode === 'browser'` 整条分支
   * ⇒ 请求落到链尾的 `unknown provider: deveco` ⇒ `ok:false` ⇒ 本用例红在
   * 「account.create 应当成功」那句。
   */
  it('★★ 占位先登记再开窗：返回 { accountId, loginUrl }，池里已有 enabled/refreshable:false 的占位条目', async () => {
    const h = await setup({ gate: true })

    // 记录「池登记」与「起登录」的先后：两者都必须真的发生，且顺序不能反。
    const order: string[] = []
    const originalStart = h.auth.startLogin.bind(h.auth)
    vi.spyOn(h.auth, 'startLogin').mockImplementation(async (options) => {
      order.push('startLogin')
      return originalStart(options)
    })

    const created = await h.callCreate()
    expect(created.ok, `account.create 应当成功：${created.error?.message ?? ''}`).toBe(true)
    const value = created.value as { accountId: string, loginUrl: string }
    expect(value.accountId).toMatch(/^deveco-[0-9a-f]{8}$/u)
    // ⚠️ URL 必须随 create **一起**返回：前端 `window.open` 只在用户点击后的
    //    transient activation 窗口内有效，等用户登完再给就被弹窗拦截。
    expect(value.loginUrl).toBe('http://127.0.0.1:10101/authorize')

    const entry = h.pool.findAccount(value.accountId)
    expect(entry, '占位条目必须在 create 返回时就已就位（login.poll 靠它）').toBeDefined()
    expect(entry?.provider).toBe('deveco')
    expect(entry?.credentialRef).toMatch(/^DEVECO_ACCOUNT_/u)
    expect(entry?.enabled).toBe(true)
    expect(entry?.nickname).toBe(DEVECO.displayName)
    // 凭据尚未到手 ⇒ 此刻确实不可续期。登录成功后由 `DevecoAuth.startLogin`
    // 的对账按「有没有长期 JWT」回写成 true（见下一条）。
    expect(entry?.refreshable, '占位条目没有凭据 ⇒ refreshable 必须是诚实的 false').toBe(false)
    expect(h.store.values.has(entry!.credentialRef), '占位条目不得预先写入空凭据').toBe(false)

    h.release()
  })

  it('★★ 占位条目的 pool.addAccount 必须发生在 startLogin 之前（客户端 1 秒一拍 login.poll）', async () => {
    const h = await setup({ gate: true })
    const order: string[] = []
    const originalStart = h.auth.startLogin.bind(h.auth)
    vi.spyOn(h.auth, 'startLogin').mockImplementation(async (options) => {
      // 走到这里的**这一刻**，占位条目必须已经在池里。
      order.push(h.pool.listAccountsByProvider(DEVECO.id).length === 1 ? 'startLogin:占位已在' : 'startLogin:占位缺失')
      return originalStart(options)
    })

    const created = await h.callCreate()
    expect(created.ok).toBe(true)

    expect(order).toEqual(['startLogin:占位已在'])
    h.release()
  })

  /**
   * 变异：把 `pool.addAccount(...)` 挪到 `await auths.deveco.startLogin(...)` 之后
   * ⇒ `order` 变成 `['startLogin:占位缺失']` ⇒ 红。
   */
  it('★★ startLogin 同步抛错（本地回调端口起不来）⇒ 占位条目被清、不留幽灵卡，并如实报错', async () => {
    const h = await setup({ startLoginThrows: new Error('listen EADDRINUSE 127.0.0.1:10101') })

    const created = await h.callCreate()
    // `failLogin` 此处判「凭据未落库」⇒ 记终态并删条目，返回文案 ⇒ 宿主回 `ok:false`。
    expect(created.ok, '回调 server 起不来必须报失败，不得假装登录已开始').toBe(false)
    expect(created.error?.message).toContain('EADDRINUSE')

    // 占位条目必须被收掉：否则用户面板上多一张永远登不上的「DevEco Code」卡。
    const orphan = h.pool.listAccountsByProvider(DEVECO.id)
    expect(orphan, 'startLogin 抛错后占位条目仍在池里 ⇒ 幽灵卡片').toHaveLength(0)
    expect([...h.store.values.keys()].filter((key) => key.startsWith('DEVECO_ACCOUNT_'))).toHaveLength(0)
  })

  /**
   * 变异：删掉 `startLogin` 那段 `try/catch` 里的 `failLogin(id, error)`
   * ⇒ 异常逃逸出 RPC handler（`ok:false` 但条目残留）⇒ 红在「占位条目仍在」。
   */
  it('登录成功（result resolve 出 tokenSet）⇒ login.poll 报 done:true, success:true；凭据落库、refreshable 回写为 true', async () => {
    // ⚠️ token set 只造一次：断言里再造一次会重新取 `Date.now()`，与落盘的那份差几毫秒。
    const settledToken = tokenSet()
    const h = await setup({ tokenSet: settledToken })

    const created = await h.callCreate()
    expect(created.ok).toBe(true)
    const accountId = (created.value as { accountId: string }).accountId

    const polled = await pollUntilDone((id) => h.callPoll(id), accountId)
    expect(polled.done).toBe(true)
    expect(polled.success, '登录成功必须是成功终态').toBe(true)
    expect(polled.error).toBeUndefined()

    const entry = h.pool.findAccount(accountId)
    expect(entry, '登录成功后账号必须在池里').toBeDefined()
    expect(entry?.nickname).toBe('demo****')
    // 有长期 JWT ⇒ 可续期；这是 `DevecoAuth.startLogin` 落盘收口时对账出来的。
    expect(entry?.refreshable, '有长期 JWT 的账号必须被回写成可续期').toBe(true)
    expect(entry?.expiresAt).toBe(settledToken.expiresAt)
    const saved = h.store.saved(entry!.credentialRef)
    expect(saved?.access_token).toBe('access-a')
    expect(saved?.jwt).toBe('jwt-a')
    expect(saved?.user_id).toBe('10000000000000001')
  })

  /**
   * 变异：把 ① 分支里判重那段 `pool.findAccountIdByIdentityField(DEVECO.id, 'user_id', …)`
   * 删掉 ⇒ 第二个账号独立成卡 ⇒ 池里 2 条 ⇒ 红在 `toHaveLength(1)`。
   */
  it('★★ 判重按 user_id：access/JWT 不同但 user_id 相同 ⇒ 合并回既有卡片，不攒重复账号', async () => {
    // 第二次登录拿到的是**另一枚** access / JWT（续期不撤销旧 access，见笔记 §2）。
    // ⚠️ 闸门卡住后台任务：否则它在微任务里就落定，合并会跑在 `account.create` 的
    //    响应回到这里之前 ⇒ 断言看到的时序随机器而变。
    const h = await setup({ gate: true, tokenSet: tokenSet({ accessToken: 'access-second', jwtToken: 'jwt-second' }) })

    // 预置一张「同一华为账号」的既有卡片（旧 access / 旧 JWT）。
    await h.pool.addAccount({
      id: 'deveco-00000001',
      provider: DEVECO.id,
      nickname: 'demo****',
      enabled: true,
      credentialRef: 'DEVECO_ACCOUNT_00000001',
      refreshable: true,
      createdAt: 1,
    })
    h.store.values.set(
      'DEVECO_ACCOUNT_00000001',
      JSON.stringify({ access_token: 'access-old', jwt: 'jwt-old', user_id: '10000000000000001' }),
    )
    const existingSnapshotRef = 'DEVECO_ACCOUNT_00000001'

    const created = await h.callCreate()
    expect(created.ok).toBe(true)
    const placeholderId = (created.value as { accountId: string }).accountId
    expect(placeholderId).not.toBe('deveco-00000001')
    h.release()

    const polled = await pollUntilDone((id) => h.callPoll(id), placeholderId)
    // 判重合并 ⇒ 对占位 id 仍报成功（条目即将被删，由 `loginMergedRedirect` 兜住）。
    expect(polled).toEqual({ done: true, success: true })

    // ⚠️ 判重合并跑在**后台任务**里，而 `login.poll` 在凭据一落库时就能凭
    //    「凭据已可读」回成功终态（不必等后台任务）⇒ poll 落定不代表合并已完成。
    //    有界等待占位条目消失，避免把异步时序测成随机红。
    await waitUntilGone(h.pool, placeholderId)

    // 池里只剩既有那一张：占位条目被删、旧卡承接了新凭据。
    const devecoAccounts = h.pool.listAccountsByProvider(DEVECO.id)
    expect(devecoAccounts.map((entry) => entry.id)).toEqual(['deveco-00000001'])
    expect(h.pool.findAccount(placeholderId), '占位条目在合并后必须被删掉').toBeUndefined()
    expect(h.store.values.has(placeholderId)).toBe(false)
    // 旧卡 ref 上现在应是**本次登录**的凭据（新 access 已写进去，不是旧值）。
    const merged = h.store.saved(existingSnapshotRef)
    expect(merged?.access_token).toBe('access-second')
    expect(merged?.user_id).toBe('10000000000000001')
  })

  /**
   * 变异：把 ① 分支里 `catch (error) { const message = await failLogin(id, error) … }`
   * 改成不调 `failLogin` ⇒ 占位条目残留 ⇒ 红在「失败的占位账号还在池里」。
   */
  it('★★ 登录失败 / 超时（result reject）⇒ login.poll 报 done:true, success:false 且带可读文案；占位条目被收掉', async () => {
    // ⚠️ 闸门卡住后台任务：否则 reject 在微任务里就落定，`failLogin` 会抢在
    //    `account.create` 的响应回到这里之前把占位条目删掉（时序随机器而变）。
    const h = await setup({ gate: true, rejectWith: new Error('等待华为账号登录超时（10 分钟内未收到回调）') })

    // 预置一张既有卡片：失败路径绝不能碰它（不可逆破坏的防线）。
    await h.pool.addAccount({
      id: 'deveco-00000001',
      provider: DEVECO.id,
      nickname: '老号',
      enabled: true,
      credentialRef: 'DEVECO_ACCOUNT_00000001',
      refreshable: true,
      createdAt: 1,
    })
    h.store.values.set(
      'DEVECO_ACCOUNT_00000001',
      JSON.stringify({ access_token: 'access-old', jwt: 'jwt-old', user_id: '10000000000000001' }),
    )
    const existingSnapshot = JSON.stringify(h.pool.findAccount('deveco-00000001'))
    const existingCredential = h.store.values.get('DEVECO_ACCOUNT_00000001')

    const created = await h.callCreate()
    expect(created.ok, '超时是后台任务落定后的事，create 本身应当成功').toBe(true)
    const accountId = (created.value as { accountId: string }).accountId
    expect(h.pool.findAccount(accountId), '占位条目必须在 create 返回时就已就位').toBeDefined()
    h.release()

    const polled = await pollUntilDone((id) => h.callPoll(id), accountId)
    expect(polled.done).toBe(true)
    expect(polled.success, '登录超时必须是失败终态').toBe(false)
    // 文案由 `deveco-oauth.ts` 产出、经 `failLogin` 原样透出，可直接展示给用户。
    expect(polled.error).toContain('等待华为账号登录超时')

    // ⚠️ `failLogin` 的 `removeAccount` 是 `void` 起的（不 await）⇒ 有界等待。
    await waitUntilGone(h.pool, accountId)
    expect(h.pool.findAccount(accountId), '失败的占位账号还在池里 ⇒ 幽灵卡片').toBeUndefined()
    expect([...h.store.values.keys()].filter((key) => key !== 'DEVECO_ACCOUNT_00000001' && key.startsWith('DEVECO_ACCOUNT_')))
      .toHaveLength(0)

    // 既有账号与它的凭据一个字节都不能变。
    expect(JSON.stringify(h.pool.findAccount('deveco-00000001')), '失败路径碰了既有账号').toBe(existingSnapshot)
    expect(h.store.values.get('DEVECO_ACCOUNT_00000001'), '失败路径碰了既有账号的凭据').toBe(existingCredential)
  })
})

// ── ④ login.poll 必须能 await 到在途任务 ────────────────────────────────

describe('★ login.poll：deveco 在途登录必须被 await 到（不得落到「凭据缺失 ⇒ done:false」）', () => {
  afterEach(() => { vi.restoreAllMocks() })

  /**
   * 变异：删掉 ④ 的 `|| entry.provider === DEVECO.id` ⇒ `login.poll` 不再去
   * `await magicrewBrowserLoginInFlight` 那一轮，而是落到下面的
   * `if (!resolved) … return { done:false }`（占位条目按定义没有凭据）⇒ poll
   * **立刻**回 `{done:false}` ⇒ 红在「闸门放开前不得落定」。这就是 IKLI7J 同款形态：
   * 前端一路转圈到 5 分钟上限，而卡其实早已建好。
   */
  it('★★ 用户还在浏览器里时，login.poll 挂起等待同一轮任务；放开后拿到它的成功终态', async () => {
    const h = await setup({ gate: true, tokenSet: tokenSet() })
    const created = await h.callCreate()
    const accountId = (created.value as { accountId: string }).accountId

    let settled = false
    const polling = h.callPoll(accountId).then((result) => { settled = true; return result })
    // 让出若干个事件循环拍：若 poll 走的是「凭据缺失 ⇒ done:false」那条腿，
    // 它不依赖任何异步资源，此刻必然已经落定。
    for (let i = 0; i < 20; i += 1) await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
    expect(settled, '登录还在途，login.poll 不得提前回 done:false（前端会转圈到 5 分钟）').toBe(false)

    h.release()
    const polled = await polling
    expect(polled.ok).toBe(true)
    expect(polled.value).toEqual({ done: true, success: true })
  })

  /**
   * 变异：同上。失败腿也必须能 await 到：否则「登录失败的原因永远报不出来」，
   * 客户端只能以自己的 5 分钟超时文案收场。
   */
  it('★★ 在途任务失败时，login.poll 拿到那一轮的失败终态与可读文案（而不是 done:false）', async () => {
    const h = await setup({ gate: true, rejectWith: new Error('用户取消了授权') })
    const created = await h.callCreate()
    const accountId = (created.value as { accountId: string }).accountId

    const polling = h.callPoll(accountId)
    h.release()
    const polled = await polling
    expect(polled.ok).toBe(true)
    // 宿主 `loginFailureMessage` 的既有包装：前缀 + **原样保留** `deveco-oauth.ts`
    // 产出的可读原因 + 可执行后缀。判据钉在「原因没被吞掉」上，而不是整句逐字
    // （后缀文案属宿主通用约定，改它不该让本家守卫变红）。
    const value = polled.value as PollValue
    expect(value.done).toBe(true)
    expect(value.success).toBe(false)
    expect(value.error).toMatch(/^登录失败：用户取消了授权/u)
    expect(value.error).toContain('新建账号')
  })
})

// ── ②③ 收口：sweep 内部名单 + account.list 的触发名单 ───────────────────

describe('★ 幽灵占位收口：sweep 内部名单（②）与 account.list 触发名单（③）都必须含 deveco', () => {
  afterEach(() => { vi.restoreAllMocks() })

  /**
   * 隔离 ③：按 **deveco** 查列表 ⇒ 只有 ③ 含 deveco 时 sweep 才会被触发。
   *
   * 变异：删掉 ③ 的 `|| req.provider === DEVECO.id` ⇒ `account.list {provider:'deveco'}`
   * 根本不调 sweep ⇒ 幽灵卡残留 ⇒ 红在「超时占位必须被收口」。
   */
  it('★★ account.list({provider:"deveco"}) 触发 sweep ⇒ 超时且无凭据的占位条目被收口', async () => {
    const h = await setup()
    await seedOrphanPlaceholder(h.pool, 'deveco-aaaaaaaa')
    fastForwardPastPendingTtl()

    const listed = await h.callList('deveco')
    expect(listed.ok).toBe(true)
    expect(h.pool.findAccount('deveco-aaaaaaaa'), '按 deveco 查列表时 sweep 没被触发 ⇒ 幽灵卡片永久残留').toBeUndefined()
  })

  /**
   * 隔离 ②：按 **magicrew** 查列表（magicrew 恒在 ③ 的名单里，与 deveco 无关）
   * ⇒ sweep 一定被触发，且它扫的是**全池**。此时 deveco 的占位卡能不能被收口，
   * 只取决于 ② 里有没有 deveco。
   *
   * 变异：删掉 ② 的 `&& entry.provider !== DEVECO.id` ⇒ sweep 对 deveco 条目直接
   * `continue` ⇒ 幽灵卡残留 ⇒ 红在「sweep 内部名单漏了 deveco」。
   */
  it('★★ sweep 内部名单含 deveco：由别家面板触发的 sweep 也会收口 deveco 的幽灵占位', async () => {
    const h = await setup()
    await seedOrphanPlaceholder(h.pool, 'deveco-bbbbbbbb')
    fastForwardPastPendingTtl()

    const listed = await h.callList('magicrew')
    expect(listed.ok).toBe(true)
    expect(h.pool.findAccount('deveco-bbbbbbbb'), 'sweep 的内部判据漏了 deveco ⇒ 幽灵卡片永久残留').toBeUndefined()
  })

  /**
   * 反向守卫（不得过度收口）：在途登录的占位条目**不**能被 sweep 删掉。
   *
   * ⚠️ 这条不是 ②③ 的变异守卫（判据 1「有在途任务」本身就会保护它，删掉 ②③
   *    它照样绿），而是为了证明上面两条**不是**靠「sweep 见卡就删」过的。
   */
  it('有在途任务 / 凭据已落库的 deveco 账号绝不被 sweep 收口', async () => {
    const h = await setup({ gate: true, tokenSet: tokenSet() })
    const created = await h.callCreate()
    const inFlightId = (created.value as { accountId: string }).accountId

    // 第二张：已登录成功（凭据在库）的账号。
    const landed = await setup({ tokenSet: tokenSet() })
    const landedId = ((await landed.callCreate()).value as { accountId: string }).accountId
    await pollUntilDone((id) => landed.callPoll(id), landedId)

    fastForwardPastPendingTtl()
    await h.callList('deveco')
    await landed.callList('deveco')

    expect(h.pool.findAccount(inFlightId), '在途登录被 sweep 删掉 ⇒ 用户正常登录反而失败').toBeDefined()
    expect(landed.pool.findAccount(landedId), '有凭据的账号被 sweep 删掉 ⇒ 不可逆').toBeDefined()
    h.release()
  })

  /**
   * 文本补充（与 `magicrew-browser-login.spec.ts` 对两站那条守卫同型）：
   * 四处判据里 deveco 都以 `DEVECO.id` 常量在场（不写字面量、不漏项）。
   *
   * ⚠️ 行为用例已逐处覆盖，这里只锁「四处都引用了同一个常量」这层同源性；
   *    文本判据**不替代**上面的行为断言。
   */
  it('★ 四处同源名单都引用 DEVECO.id（sweep 内部 / account.list 触发 / login.poll 在途 / account.create 分支）', () => {
    const rpcSource = readFileSync(new URL('../../src/jet-hub-rpc.ts', import.meta.url), 'utf8')
    // ② sweep 内部排除项。
    expect(rpcSource).toMatch(/&& entry\.provider !== DEVECO\.id\s*\) continue/u)
    // ③ account.list 的触发名单。
    expect(rpcSource).toMatch(/\|\| req\.provider === DEVECO\.id\s*\) \{\s*await sweepAbandonedMagicrewBrowserLogins\(\)/u)
    // ④ login.poll 在途共享名单。
    expect(rpcSource).toMatch(/\|\| entry\.provider === DEVECO\.id\s*\) \{\s*const shared = magicrewBrowserLoginInFlight\.get/u)
    // ① account.create 的 browser 分支。
    expect(rpcSource).toMatch(/if \(provider === DEVECO\.id && req\.mode === 'browser'\) \{/u)
  })
})
