/**
 * `aggregate.activeProvider` 的 **sessionId 透传** —— 端点级用例。
 *
 * ## 为什么需要（2026-12-18 复审）
 *
 * PR #259 给 `aggregate.activeProvider` 增设了 `sessionId` 透传（`jet-hub-rpc.ts`），
 * 但全仓对该透传**只有源码文本断言**（`aggregate-badge.spec.ts`）。按本仓
 * 「漏接一家 = 静默失效」的红线，跨进程边界（HTTP/JSON → endpoint → adapter）
 * 的那一段必须真跑端点：
 *
 * | 变异 | 源码文本断言 | 本文件 |
 * |---|---|---|
 * | endpoint 丢 `sessionId`（只传 canonicalId） | 绿 | 红 |
 * | endpoint 把 `sessionId` 传错位 / 当 canonicalId 用 | 绿 | 红 |
 * | 无 sessionId 时没有回落旧语义 | 绿 | 红 |
 *
 * 复用 `auto-badge-rpc.spec.ts` 的 `makeRpc` 装配（真实 `AccountPool` +
 * `registerJetHubRpc` + 真实 fetch 请求入口）。
 */
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { AccountPool } from '../../src/account-pool.js'
import { JET_HUB_API_PATH, registerJetHubRpc } from '../../src/jet-hub-rpc.js'

class FakeCredentials {
  private store = new Map<string, string>()
  async resolve(ref: string) {
    const value = this.store.get(ref)
    return value === undefined ? undefined : { value, source: 'fake' }
  }
  async describe(ref: string) { return { configured: this.store.has(ref), writable: true, source: 'fake' } }
  async set(ref: string, value: string) { this.store.set(ref, value) }
  async unset(ref: string) { this.store.delete(ref) }
}

function makeRpc(modelAdapters: Record<string, unknown> | undefined) {
  const ctx = new Context()
  ctx.provide('credentials', new FakeCredentials() as never)
  ctx.provide('commands', { register: () => () => {}, definitions: [] } as never)
  ctx.provide('llm', {
    registerConfigurableProviders: () => ({ replace() {} }),
    registerAdapter: () => ({ replace() {} }),
    listModels: async () => [],
  } as never)
  const state: { value: unknown } = { value: undefined }
  ctx.provide('settings', {
    register() {
      return { get: () => state.value, replace: (v: unknown) => { state.value = v } }
    },
    describe() { return [] },
  } as never)

  let handler: ((req: Request) => Promise<Response>) | undefined
  ;(ctx as unknown as Record<string, unknown>).connection = {
    fetch: {
      register: (spec: { path: string; fetch: (req: Request) => Promise<Response> }) => {
        if (spec.path === JET_HUB_API_PATH) handler = spec.fetch
      },
    },
  }
  ;(ctx as unknown as Record<string, unknown>).inject = (_deps: string[], cb: (c: unknown) => void) => cb(ctx)

  const pool = new AccountPool(ctx)
  registerJetHubRpc(
    ctx, pool,
    {
      codearts: {} as never, buddy: {} as never, workbuddy: {} as never, lobsterai: {} as never,
      qoder: {} as never, qodercn: {} as never, trae: {} as never, cline: {} as never,
      loomy: {} as never, raccoon: {} as never, minimax: {} as never, zcode: {} as never,
      gemini: {} as never,
      officeace: {} as never,
    } as never,
    modelAdapters as never,
  )
  const h = handler
  if (h === undefined) throw new Error('endpoint handler 未注册')

  const call = async (method: string, payload: unknown) => {
    const res = await h(new Request('http://localhost/api/jet-hub', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: 'r1', method: 'jet-hub', payload: { method, payload } }),
    }))
    const body = await res.json() as { result: { ok: boolean; value?: { provider?: unknown }; error?: { message: string } } }
    return body.result
  }
  return { call }
}

describe('★ aggregate.activeProvider 端点：sessionId 透传（真跑端点）', () => {
  it('带 sessionId ⇒ 原样传进 adapter.activeProvider(canonicalId, sessionId) 并回会话键结果', async () => {
    const calls: Array<[unknown, unknown]> = []
    const adapter = {
      activeProvider: (canonicalId?: string, sessionId?: string) => {
        calls.push([canonicalId, sessionId])
        // 同一模型：带 sessionId 拿的是该会话的渠道，不带是旧的「按模型键」语义。
        return sessionId === 'session-1' ? 'buddy' : 'codearts'
      },
    }
    const { call } = makeRpc({ aggregate: adapter })

    const result = await call('aggregate.activeProvider', { canonicalId: 'glm-5-3', sessionId: 'session-1' })
    expect(result.ok).toBe(true)
    expect(result.value?.provider, '★ 带 sessionId 必须回会话键结果').toBe('buddy')
    expect(calls[0], '★ 第二参必须是 sessionId（不能丢、不能错位）').toEqual(['glm-5-3', 'session-1'])
  })

  it('不带 sessionId ⇒ 第二参 undefined，回落旧语义（按模型键的结果）', async () => {
    const calls: Array<[unknown, unknown]> = []
    const adapter = {
      activeProvider: (canonicalId?: string, sessionId?: string) => {
        calls.push([canonicalId, sessionId])
        return sessionId === 'session-1' ? 'buddy' : 'codearts'
      },
    }
    const { call } = makeRpc({ aggregate: adapter })

    const result = await call('aggregate.activeProvider', { canonicalId: 'glm-5-3' })
    expect(result.ok).toBe(true)
    expect(result.value?.provider, '★ 不带 sessionId 回落旧语义（codearts）').toBe('codearts')
    expect(calls[0]).toEqual(['glm-5-3', undefined])
  })

  it('sessionId 为空串 ⇒ 当没传（传 undefined，不把空串透给 adapter）', async () => {
    const calls: Array<[unknown, unknown]> = []
    const adapter = {
      activeProvider: (canonicalId?: string, sessionId?: string) => {
        calls.push([canonicalId, sessionId])
        return sessionId === 'session-1' ? 'buddy' : 'codearts'
      },
    }
    const { call } = makeRpc({ aggregate: adapter })

    const result = await call('aggregate.activeProvider', { canonicalId: 'glm-5-3', sessionId: '' })
    expect(result.ok).toBe(true)
    expect(result.value?.provider).toBe('codearts')
    expect(calls[0]).toEqual(['glm-5-3', undefined])
  })
})
