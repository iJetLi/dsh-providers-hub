/**
 * QuWork 积分查询的两条**对抗审计 P1**守卫：
 *
 * 1. **P1-1 守卫缺口**：401 → `/api/user/refresh` 换新 `access_token` 后，
 *    `persistCredential` 收到的 JSON 必须**仍含原 `llm_token`**、`access_token`
 *    已换新、其它字段（`access_expires_at` / `user_id` / `phone` / `nickname`）不丢。
 *
 *    审计实测：把 `refreshAccessToken` 的 `return { ...credential, … }`
 *    改成 `return { access_token: record.token, … }`（丢掉展开），
 *    全仓 qurwork 三份 spec + credits self-heal 共 **65 条全绿**。
 *    后果：全池账号在第一次积分 401 刷新后 `llm_token` 被抹掉 ⇒ 推理直接不可用，
 *    用户只能重新登录。⇒ 这条用例必须能在该变异下变红。
 *
 * 2. **P1-3 真实缺陷**：`/api/user/self` 与 `/api/user/refresh` 原先都没有
 *    `AbortSignal`/总超时（对比 `src/credits.ts` 的 `REQUEST_TIMEOUT_MS = 30_000`），
 *    上游静默时受 undici 默认 ~300s 约束，`refreshAccessToken` 再加一次 ⇒
 *    极端可拖 5–10 分钟。用例用一个「永不 resolve、只在 signal abort 时 reject」
 *    的假 fetcher 验证 30s 口径（测试注入 20ms）下**会返回、不挂死**。
 */

import { describe, expect, it } from 'vitest'

import {
  QURWORK_REQUEST_TIMEOUT_MS,
  fetchQurworkBalanceDetailed,
} from '../../src/qurwork-credits.js'
import type { ProviderCallContext } from '../../src/provider-runtime.js'

/** 最小 Response 替身：只提供被测代码用到的 `status` / `text()`。 */
function response(status: number, body: unknown): Response {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  return { status, text: async () => text } as unknown as Response
}

/** 记录每次请求收到的 signal（断言超时是否真的接上了）。 */
interface CallLog {
  readonly url: string
  readonly signal: AbortSignal | null | undefined
}

function callContext(persisted: Array<{ ref: string, value: string }>): ProviderCallContext {
  return {
    resolveCredential: async () => undefined,
    warn: () => {},
    // 只有 `listAccountsByProvider(...).find(id === accountId)` 这一条被用到。
    accountPool: {
      listAccountsByProvider: () => [{ id: 'acc-1', credentialRef: 'QURWORK_ACCOUNT_A' }],
    },
    accountId: 'acc-1',
    persistCredential: async (ref: string, value: string) => {
      persisted.push({ ref, value })
    },
  } as unknown as ProviderCallContext
}

const CREDENTIAL = {
  llm_token: 'sk-keep-me',
  access_token: 'jwt-old',
  access_expires_at: 1_700_000_000_000,
  user_id: 'u-1',
  username: 'alice',
  nickname: '老号',
  phone: '13800138000',
}

const SELF_OK = {
  data: {
    id: 'u-1',
    phone: '13800138000',
    points_entitlement: { total_points: '10.00', permanent_points: '10.00', limited_points: '0.00' },
  },
}

describe('★ P1-1 守卫：401 刷新后必须保留 llm_token 与其它字段', () => {
  it('★★ 刷新写回仍含原 llm_token、access_token 已换新、其它字段不丢', async () => {
    const persisted: Array<{ ref: string, value: string }> = []
    const urls: string[] = []
    let selfCalls = 0

    const fetcher = (async (url: string | URL | Request) => {
      const href = String(url)
      urls.push(href)
      if (href.endsWith('/api/user/refresh')) {
        return response(200, { data: { token: 'jwt-new', expire: 1_800_000_000 } })
      }
      if (!href.endsWith('/api/user/self')) throw new Error(`意外端点：${href}`)
      selfCalls += 1
      return selfCalls === 1 ? response(401, 'unauthorized') : response(200, SELF_OK)
    }) as unknown as typeof fetch

    const detail = await fetchQurworkBalanceDetailed(CREDENTIAL, callContext(persisted), { fetcher })

    expect(detail.balance, '刷新成功后应当读到积分').not.toBeNull()
    expect(urls.filter((u) => u.endsWith('/api/user/refresh')).length).toBe(1)
    expect(persisted.length, '刷新成功后必须落盘一次').toBe(1)

    const saved = JSON.parse(persisted[0]!.value) as Record<string, unknown>
    // ⚠️ 核心判据（变异点）：去掉 `...credential` 后 `llm_token` 会变成 undefined。
    expect(saved.llm_token, '推理材料 llm_token 被刷新路径抹掉了').toBe('sk-keep-me')
    expect(saved.access_token, 'access_token 必须是刷新后的新值').toBe('jwt-new')
    expect(saved.access_expires_at, 'refresh 返回的 expire 必须换算成毫秒并写回').toBe(1_800_000_000_000)
    // 其它字段一个都不能丢（展开丢失时这些也会一起消失）。
    expect(saved.user_id).toBe('u-1')
    expect(saved.username).toBe('alice')
    expect(saved.nickname).toBe('老号')
    expect(saved.phone).toBe('13800138000')
    expect(persisted[0]!.ref).toBe('QURWORK_ACCOUNT_A')
  })
})

describe('★ P1-3：两个积分请求都必须有 30s 总超时', () => {
  it('超时常量与 credits.ts 同口径（30s）', () => {
    expect(QURWORK_REQUEST_TIMEOUT_MS).toBe(30_000)
  })

  it('★ fetcher 永不 resolve（/api/user/self）⇒ 注入的短超时后返回 {balance:null,error}，不挂死', async () => {
    const calls: CallLog[] = []
    const persisted: Array<{ ref: string, value: string }> = []
    // 「上游静默」：只有 signal abort 才会让这个 Promise 落定。
    const hangingFetcher = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), signal: init?.signal })
      const signal = init?.signal
      return await new Promise<Response>((_resolve, reject) => {
        if (signal === null || signal === undefined) {
          // 没有 signal 就永远挂着 —— 正是修前形态（用例会以 test timeout 变红）。
          return
        }
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    }) as unknown as typeof fetch

    const startedAt = Date.now()
    const detail = await fetchQurworkBalanceDetailed(CREDENTIAL, callContext(persisted), {
      fetcher: hangingFetcher,
      requestTimeoutMs: 20,
    })
    const elapsed = Date.now() - startedAt

    expect(elapsed, `积分查询在 20ms 超时后仍未返回（实测 ${elapsed}ms）`).toBeLessThan(2_000)
    expect(detail.balance).toBeNull()
    expect(detail.error).toMatch(/积分查询失败/u)
    expect(calls.length).toBe(1)
    expect(calls[0]!.signal, '/api/user/self 请求必须带 AbortSignal').toBeInstanceOf(AbortSignal)
    // 超时路径不该写库（没拿到新 token）。
    expect(persisted).toEqual([])
  })

  it('★ fetcher 永不 resolve（/api/user/refresh）⇒ 也在超时后返回，不挂死', async () => {
    const calls: CallLog[] = []
    const persisted: Array<{ ref: string, value: string }> = []
    let selfCalls = 0
    const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url)
      calls.push({ url: href, signal: init?.signal })
      if (href.endsWith('/api/user/self')) {
        selfCalls += 1
        return response(401, 'expired')
      }
      if (!href.endsWith('/api/user/refresh')) throw new Error(`意外端点：${href}`)
      // refresh 上游静默：只在 signal abort 时落定。
      const signal = init?.signal
      return await new Promise<Response>((_resolve, reject) => {
        if (signal === null || signal === undefined) return
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    }) as unknown as typeof fetch

    const startedAt = Date.now()
    const detail = await fetchQurworkBalanceDetailed(CREDENTIAL, callContext(persisted), {
      fetcher,
      requestTimeoutMs: 20,
    })
    const elapsed = Date.now() - startedAt

    expect(elapsed, `refresh 超时后仍未返回（实测 ${elapsed}ms）`).toBeLessThan(2_000)
    expect(detail.balance).toBeNull()
    expect(detail.error).toBe('网页登录态已过期，请重新登录 QuWork 账号以刷新积分')
    expect(calls.length, 'self + refresh 各一次').toBe(2)
    expect(calls[1]!.url).toMatch(/\/api\/user\/refresh$/u)
    expect(calls[1]!.signal, '/api/user/refresh 请求必须带 AbortSignal').toBeInstanceOf(AbortSignal)
    expect(persisted).toEqual([])
  })
})