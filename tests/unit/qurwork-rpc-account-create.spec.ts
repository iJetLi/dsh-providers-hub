/**
 * QuWork 建号分支的**行为级**守卫：`refreshable` 必须恒为 `false` 且不可被改写。
 *
 * 被测源码：`src/jet-hub-rpc.ts` 的 `provider === QURWORK.id && req.mode === 'browser'`
 * 分支（`account.create` 先登记占位条目、后台任务再开浏览器等用户登完）。
 *
 * ## 为什么这一格是红线（事实依据）
 *
 * QuWork 的**模型材料是 `llm_token`，它没有换发端点** —— 只在网页登录响应里
 * 下发一次（见 `src/qurwork.ts` 模块头）。能换新的那个 `access_token`
 * （`/api/user/refresh`）**只服务积分查询**，不是推理材料。
 *
 * ⇒ 把 `refreshable` 写成 `true` 是一个**永不发生的承诺**：
 * - 续期调度会每 30 分钟为一枚无端点可换的令牌空转；
 * - 账号卡片会错误地暗示「令牌会自动续期」，用户不会去重新登录，
 *   直到某天全部请求 401；
 * - 更坏的是 `refreshable` 在本仓多处以「门禁」形状出现（AGENTS.md §4.7 的
 *   单向门事故），一个语义错误的 `true` 会把「该不该续」的判断引到错误分支。
 *
 * ## 为什么需要新用例
 *
 * 实测：把这一行改成 `refreshable: true`，既有 247 条相关用例**全绿**
 * （没有任何用例读过建号分支产出的这个字段）⇒ 不变量此前是**裸奔**的。
 *
 * ## 覆盖三层，缺一即留缺口
 *
 * 1. **占位条目**（用户还在浏览器里）—— 建号返回时就已落池，必须已是 `false`；
 * 2. **登录成功之后** —— 成功路径的 `updateAccount({ nickname })` 不得顺手改写它；
 * 3. **续期/对账之后** —— `refreshAll` / `refreshAccountCredential` 走
 *    `syncAccountExpiry` 且**刻意不提供** `refreshableOf`（Loomy 同型纪律：
 *    没有可续材料的家不碰这个字段），故对账后仍须是 `false`。
 *
 * ⚠️ 全程离线：假浏览器会话、假凭据库、`fetcher` 一被调用就抛错
 * （「建号不该打网络」本身就是一条判据）。
 */

import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'

import { AccountPool } from '../../src/account-pool.js'
import { JET_HUB_API_PATH, registerJetHubRpc } from '../../src/jet-hub-rpc.js'
import { QurworkAuth } from '../../src/qurwork-auth.js'
import type { QurworkChatSession } from '../../src/qurwork.js'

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

/**
 * 造一套最小宿主：真 `AccountPool` + 真 `QurworkAuth`（只替换浏览器与网络）。
 *
 * ⚠️ **绝不起真浏览器、绝不打上游**：`browserLoginFactory` 返回假会话，
 * `fetcher` 直接抛错 —— 建号路径不该有任何网络请求，多打一次就该红。
 */
async function setup(script: {
  session: QurworkChatSession
  /** 卡住假会话（= 用户还在窗口里），用于观察**占位条目**的字段。 */
  gate?: boolean
} = { session: { llmToken: 'sk-qurwork-a', user: { id: 'u-1', phone: '13800138000' } } }) {
  let stored: Record<string, unknown> = { accounts: [], disabledModels: {} }
  const ctxLike = new Context() as never as {
    provide: (name: string, value: unknown) => void
    get: (name: string) => unknown
  }
  const store = new FakeStore()
  ctxLike.provide('credentials', store)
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
    credentials: store,
  } as never)
  ctxLike.provide('accountPool', pool)

  // 「用户还没登完」的闸门：给了就卡住假会话，直到用例 `release()`。
  let releaseGate: () => void = () => {}
  const gate = {
    promise: new Promise<void>((resolve) => { releaseGate = resolve }),
    release: () => { releaseGate() },
  }

  const qurworkAuth = new QurworkAuth(ctxLike as never, {
    browserLoginFactory: async () => ({
      close: () => {},
      waitForLogin: async () => {
        if (script.gate === true) await gate.promise
        return script.session
      },
    }),
    // 建号路径**不该**请求上游；一打就抛（而不是假 200，避免把「不该发生的
    // 请求」测成绿 —— 本仓的假 fetch 纪律）。
    fetcher: (async () => {
      throw new Error('qurwork-rpc-account-create：建号/对账路径不应发起网络请求')
    }) as unknown as typeof fetch,
  })

  let handler: ((req: Request) => Promise<Response>) | undefined
  const credentials = store as unknown as {
    resolve: (ref: unknown) => Promise<{ value: string } | undefined>
    set: (ref: unknown, value: string) => Promise<void>
    unset: (ref: unknown) => Promise<void>
  }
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
  registerJetHubRpc(rpcCtx as never, pool, { qurwork: qurworkAuth } as never)
  if (handler === undefined) throw new Error('RPC handler 未注册')

  const invoke = async (method: string, payload: unknown) => {
    const response = await handler!(new Request('http://localhost/api/jet-hub', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request', rpcId: 'r1', method: 'jet-hub',
        payload: { method, payload },
      }),
    }))
    const body = await response.json() as {
      result: { ok: boolean, value?: unknown, error?: { message: string } }
    }
    return body.result
  }

  return {
    pool,
    store,
    qurworkAuth,
    release: () => { gate.release() },
    callCreate: () => invoke('account.create', { provider: 'qurwork', mode: 'browser' }),
    callPoll: (accountId: string) => invoke('login.poll', { accountId, provider: 'qurwork' }),
  }
}

/** 有界轮询：`login.poll` 对 QuWork 会 `await` 在途任务 ⇒ 一拍即落定。 */
async function pollUntilDone(
  callPoll: (accountId: string) => Promise<{ ok: boolean, value?: unknown, error?: { message: string } }>,
  accountId: string,
): Promise<{ done: boolean, success?: boolean, error?: string }> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const polled = await callPoll(accountId)
    expect(polled.ok, `login.poll 应当成功：${polled.error?.message ?? ''}`).toBe(true)
    const value = polled.value as { done: boolean, success?: boolean, error?: string }
    if (value.done) return value
    await new Promise<void>((resolve) => { setTimeout(resolve, 0) })
  }
  throw new Error('login.poll 在 100 拍内没有落定')
}

describe("★ account.create({ provider: 'qurwork', mode: 'browser' })：refreshable 恒 false", () => {
  it('★★ 占位条目（用户还在浏览器里）就已落池为 refreshable:false', async () => {
    // 闸门卡住假会话 ⇒ 后台任务停在「等用户」，观察到的就是**建号分支**产出的条目。
    const h = await setup({ session: { llmToken: 'sk-qurwork-a' }, gate: true })

    const created = await h.callCreate()
    expect(created.ok, `应当成功：${created.error?.message ?? ''}`).toBe(true)
    const accountId = (created.value as { accountId: string }).accountId

    const entry = h.pool.findAccount(accountId)
    expect(entry, '占位条目必须在 create 返回时就已就位（login.poll 靠它）').toBeDefined()
    expect(entry?.provider).toBe('qurwork')
    expect(entry?.credentialRef).toMatch(/^QURWORK_ACCOUNT_/)
    // ⚠️ 核心判据：`llm_token` 没有换发端点 ⇒ 这里只能是 false。
    //    改成 true 会让调度每 30 分钟空转、并在卡片上承诺一个不存在的续期。
    expect(
      entry?.refreshable,
      'QuWork 的 llm_token 没有换发端点 ⇒ refreshable 必须是诚实标记 false',
    ).toBe(false)
    h.release()
  })

  it('★★ 登录成功后仍为 false（成功路径的 updateAccount 不得改写它）', async () => {
    const h = await setup({
      session: { llmToken: 'sk-qurwork-a', accessToken: 'jwt-a', user: { id: 'u-1', phone: '13800138000' } },
    })

    const created = await h.callCreate()
    const accountId = (created.value as { accountId: string }).accountId
    const polled = await pollUntilDone((id) => h.callPoll(id), accountId)
    expect(polled.success).toBe(true)

    const entry = h.pool.findAccount(accountId)
    expect(entry?.refreshable, '登录成功路径（写昵称）把 refreshable 改写了').toBe(false)
    // 昵称按掩码落库（顺带证明登录结果真的写进去了，不是「什么都没发生」）。
    expect(entry?.nickname).toBe('138****8000')
    expect(h.store.saved(entry!.credentialRef)?.llm_token).toBe('sk-qurwork-a')
  })

  it('★★ 续期/对账（refreshAll + refreshAccountCredential）也不得把它改成 true', async () => {
    const h = await setup({
      session: { llmToken: 'sk-qurwork-a', accessToken: 'jwt-a', user: { id: 'u-1', phone: '13800138000' } },
    })
    const created = await h.callCreate()
    const accountId = (created.value as { accountId: string }).accountId
    await pollUntilDone((id) => h.callPoll(id), accountId)
    const entry = h.pool.findAccount(accountId)!

    // 三条「续期」入口全跑一遍。
    await h.qurworkAuth.refreshAll(h.pool)
    await h.qurworkAuth.refreshAccountCredential(entry.credentialRef, h.pool, entry.id)

    // `QURWORK_EXPIRY_ACCESSORS` **刻意不提供** `refreshableOf` ⇒
    // `syncAccountExpiry` 只同步 expiresAt、绝不碰 refreshable（Loomy 同型纪律）。
    expect(
      h.pool.findAccount(accountId)?.refreshable,
      '没有可续材料的家被共享对账改写成 true ⇒ 「永不发生的承诺」回来了',
    ).toBe(false)
    const status = await h.qurworkAuth.status(h.pool)
    expect(status.refreshable, '面板状态同样必须是诚实的 false').toBe(false)
  })
})