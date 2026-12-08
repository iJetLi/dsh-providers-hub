/**
 * QuWork 网页登录的**失败路径**守卫（2026-12-08 对抗审计 P1-2）。
 *
 * 审计实测：删掉 `src/qurwork-browser-login.ts` 的 `session.exited` 提前退出，
 * **17 条既有用例全绿** —— 三条失败路径此前是**裸奔**的。
 *
 * 本文件覆盖：
 * 1. **超时** ⇒ `waitForLogin` 返回 `undefined`，且 RPC 层清掉占位账号、
 *    **不碰既有账号**、最终文案是「网页登录未完成（超时或窗口已关闭）」；
 * 2. **关窗**（`session.exited === true`）⇒ **立即**返回：`readSession` 0 次、
 *    `sleep` 0 次（不是等满 240s）；
 * 3. **空 `llmToken`** ⇒ 抛「`llm_token` 为空」的明确错误，而不是当成登录成功；
 * 4. **无浏览器** ⇒ 抛 `BrowserDeploymentError`。
 *
 * ⚠️ 全程离线：假浏览器会话 / 假凭据库，`fetcher` 一被调用就抛错。
 */

import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'

import { AccountPool } from '../../src/account-pool.js'
import { BrowserDeploymentError } from '../../src/chromium-session.js'
import { JET_HUB_API_PATH, registerJetHubRpc } from '../../src/jet-hub-rpc.js'
import { QurworkAuth } from '../../src/qurwork-auth.js'
import {
  createChromiumQurworkLogin,
  type QurworkLoginSession,
} from '../../src/qurwork-browser-login.js'
import type { QurworkChatSession } from '../../src/qurwork.js'

/** 造一个「永不登完的假浏览器会话」。 */
function fakeSession(overrides: Partial<QurworkLoginSession> = {}): QurworkLoginSession {
  return {
    cdp: undefined,
    exited: false,
    start: async () => {},
    dispose: () => {},
    userDataDir: undefined,
    ...overrides,
  }
}

describe('★ P1-2 网页登录：关窗 / 超时', () => {
  it('★★ 关窗（session.exited === true）⇒ 立即返回：readSession 0 次、sleep 0 次', async () => {
    // ⚠️ 本用例的核心判据是 `sleep` 次数，不是返回值 —— 删掉 `session.exited`
    //    提前退出后，`read()` 内部仍会因同一个字段返回 undefined，最终**也**返回
    //    undefined（只是要空转满 240s）。靠返回值判红的话它就是一条恒真的同义反复。
    const readSession = vi.fn(async () => undefined)
    const sleep = vi.fn(async () => {})
    let t = 0
    const logs: string[] = []
    const session = fakeSession({ exited: true })

    const login = await createChromiumQurworkLogin({
      executablePath: 'C:/fake/chrome.exe',
      sessionFactory: async () => session,
      readSession,
      sleep,
      now: () => (t += 1_000),
      log: (message) => { logs.push(message) },
    })

    const startedAt = Date.now()
    const result = await login.waitForLogin(240_000)
    const elapsed = Date.now() - startedAt
    login.close()

    expect(result).toBeUndefined()
    expect(readSession, '关窗后不应再读页面').toHaveBeenCalledTimes(0)
    expect(sleep, '关窗后必须立即退出，不能继续 sleep 到 deadline').toHaveBeenCalledTimes(0)
    expect(elapsed).toBeLessThan(1_000)
    expect(logs.join('\n')).toMatch(/浏览器窗口已关闭/u)
  })

  it('超时 ⇒ 返回 undefined，并给出「等待网页登录超时」', async () => {
    const logs: string[] = []
    let t = 0
    const login = await createChromiumQurworkLogin({
      executablePath: 'C:/fake/chrome.exe',
      sessionFactory: async () => fakeSession(),
      readSession: async () => undefined,
      sleep: async () => {},
      now: () => (t += 1_000),
      log: (message) => { logs.push(message) },
    })
    const result = await login.waitForLogin(5_000)
    login.close()
    expect(result).toBeUndefined()
    expect(logs.join('\n')).toMatch(/等待网页登录超时/u)
  })
})

describe('★ P1-2 网页登录：空 llmToken / 无浏览器', () => {
  it('★★ 空 llmToken ⇒ 抛「llm_token 为空」，不得当成登录成功', async () => {
    const auth = new QurworkAuth(new Context() as never, {
      browserLoginFactory: async () => ({
        close: () => {},
        waitForLogin: async () => ({ accessToken: 'jwt', llmToken: '' }) as QurworkChatSession,
      }),
    })
    // ⚠️ 修前 `buildQurworkCredential` 只判 `=== undefined`，空串会产出
    //    `{ llm_token: '' }` —— 账号「登录成功」但每条推理请求都 401。
    await expect(auth.loginViaBrowser()).rejects.toThrow(/llm_token.*为空/u)
  })

  it('无浏览器 ⇒ 抛 BrowserDeploymentError（browser-not-found）', async () => {
    await expect(createChromiumQurworkLogin({
      resolveBrowser: () => undefined,
      platform: 'linux',
    })).rejects.toMatchObject({
      name: 'BrowserDeploymentError',
      deployKind: 'browser-not-found',
    })
    // 顺带锁住「抛的确实是那个类」。
    await expect(createChromiumQurworkLogin({
      resolveBrowser: () => undefined,
      platform: 'linux',
    })).rejects.toBeInstanceOf(BrowserDeploymentError)
  })
})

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
}

/**
 * 最小宿主：真 `AccountPool` + 真 `QurworkAuth`（浏览器替换成 `waitForLogin`
 * 直接返回 `script.session` 的假会话，网络 fetcher 一打就抛）。
 */
async function setup(script: { session: QurworkChatSession | undefined }) {
  let stored: Record<string, unknown> = { accounts: [], disabledModels: {} }
  const ctxLike = new Context() as never as {
    provide: (name: string, value: unknown) => void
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

  const qurworkAuth = new QurworkAuth(ctxLike as never, {
    browserLoginFactory: async () => ({
      close: () => {},
      waitForLogin: async () => script.session,
    }),
    fetcher: (async () => {
      throw new Error('qurwork-login-failures：登录失败路径不应发起网络请求')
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
  // ⚠️ 必须给 officeace 一个**空实现**：`loginCredentialLanded` 会读
  //    `auths.officeace.readCredential`；若 officeace 整个缺席，那次属性读取
  //    是同步 TypeError ⇒ `readFailed = true` ⇒ 判 `'unknown'` ⇒ `failLogin`
  //    走「不删账号」的安全腿（生产里 officeace 恒存在，故这不是要测的分支）。
  registerJetHubRpc(rpcCtx as never, pool, {
    qurwork: qurworkAuth,
    officeace: {},
  } as never)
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
    callCreate: () => invoke('account.create', { provider: 'qurwork', mode: 'browser' }),
    callPoll: (accountId: string) => invoke('login.poll', { accountId, provider: 'qurwork' }),
  }
}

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

describe('★ P1-2 RPC：登录未完成 ⇒ 清占位、不碰既有账号、给出明确文案', () => {
  it('★★ 超时（waitForLogin → undefined）：占位账号与凭据被清，既有账号原封不动', async () => {
    const h = await setup({ session: undefined })

    // 预置一个「既有账号」：失败路径绝不能碰它（这是不可逆破坏的防线）。
    await h.pool.addAccount({
      id: 'existing-1',
      provider: 'qurwork',
      nickname: '老号',
      enabled: true,
      credentialRef: 'QURWORK_ACCOUNT_OLD',
      refreshable: false,
      createdAt: 1,
    })
    const existingCredential = JSON.stringify({ llm_token: 'sk-old', user_id: 'u-old' })
    h.store.values.set('QURWORK_ACCOUNT_OLD', existingCredential)
    const existingSnapshot = JSON.stringify(h.pool.findAccount('existing-1'))

    const created = await h.callCreate()
    expect(created.ok, `account.create 应当成功：${created.error?.message ?? ''}`).toBe(true)
    const accountId = (created.value as { accountId: string }).accountId
    const createdRef = h.pool.findAccount(accountId)?.credentialRef
    expect(createdRef, '占位条目必须在 create 返回时就已就位').toBeDefined()

    const polled = await pollUntilDone((id) => h.callPoll(id), accountId)

    expect(polled.done).toBe(true)
    expect(polled.success, '登录未完成必须是失败终态').toBe(false)
    // 最终文案（用户实际看到的那一句）。
    expect(polled.error).toContain('网页登录未完成（超时或窗口已关闭）')

    // ⚠️ `failLogin` 的 `removeAccount` 是 `void pool.removeAccount(...)`（不 await，
    //    见源码注释「先同步写记录、再异步删条目」）⇒ 终态返回后清理可能还差一小步。
    //    有界等待池条目消失，避免把异步时序测成随机红。
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (h.pool.findAccount(accountId) === undefined) break
      await new Promise<void>((resolve) => { setTimeout(resolve, 5) })
    }

    // ① 本次占位账号必须被清掉（幽灵卡片防线）。
    expect(h.pool.findAccount(accountId), '失败的占位账号还在池里 ⇒ 幽灵卡片').toBeUndefined()
    expect(h.store.values.has(createdRef!), '占位条目的凭据未被清掉').toBe(false)

    // ② 既有账号与它的凭据一个字节都不能变。
    expect(JSON.stringify(h.pool.findAccount('existing-1')), '失败路径碰了既有账号').toBe(existingSnapshot)
    expect(h.store.values.get('QURWORK_ACCOUNT_OLD'), '失败路径碰了既有账号的凭据').toBe(existingCredential)
  })
})