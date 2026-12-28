import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AccountPool } from '../../src/account-pool.js'
import type { BuddyCredential } from '../../src/buddy.js'
import { BuddyAdapter, type BuddyAdapterOptions } from '../../src/buddy-adapter.js'
import { CODEBUDDY, WORKBUDDY, type BuddyProduct } from '../../src/product.js'
import { exerciseFlashAccounts, flash } from '../buddy-flash-conversation.js'

const a = { access_token: 'test-a', refresh_token: '', user_id: 'user-a' }
const b = { access_token: 'test-b', refresh_token: '', user_id: 'user-b' }
const stop = () => new Response('data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
  headers: { 'Content-Type': 'text/event-stream' },
})

beforeEach(() => { vi.stubEnv('BUDDY_STABLE_CONV', undefined) })
afterEach(() => { vi.unstubAllEnvs() })

const uuid = /^[0-9a-f]{12}4[0-9a-f]{3}[89ab][0-9a-f]{15}$/

function probe({
  Adapter = BuddyAdapter, product = CODEBUDDY, resolveCredential = async () => a,
  refresh = async () => { throw new Error('意外刷新') }, accountPool, unauthorized = 0,
}: Partial<Pick<BuddyAdapterOptions, 'product' | 'resolveCredential' | 'refresh' | 'accountPool'>> & {
  Adapter?: typeof BuddyAdapter
  unauthorized?: number
} = {}) {
  const calls: Array<{ id: string | null; request: string | null; body: string }> = []
  const adapter = new Adapter({
    product, accountPool, resolveCredential, refresh,
    credentialRef: credentialRef('BUDDY_ACCESS_TOKEN'),
    fetchImpl: async (_url, init) => {
      const headers = new Headers(init?.headers)
      const id = headers.get('X-Conversation-ID')
      const request = headers.get('X-Conversation-Request-ID')
      expect(id).toMatch(uuid)
      expect(request).toMatch(uuid)
      expect(headers.get('X-Conversation-Message-ID')).toBe(request)
      calls.push({ id, request, body: String(init?.body) })
      if (calls.length <= unauthorized) return new Response('unauthorized', { status: 401 })
      return stop()
    },
  })
  const send = async (sessionId?: string, purpose?: 'conversation' | 'session-title', model = flash) => {
    for await (const chunk of adapter.stream({
      provider: product.id, model, messages: [],
      sessionId: sessionId as GenerateOptions['sessionId'],
      purpose: purpose as GenerateOptions['purpose'],
    })) {
      if (chunk.type === 'finish' && chunk.reason.kind === 'stop') return
    }
    throw new Error('未收到正常结束事件')
  }
  return { calls, send }
}

it('同一账号的会话交错发送仍各自稳定，保留每个请求体的缓存键', async () => {
  const { send, calls } = probe()
  await send('alpha')
  await send('beta')
  await send('alpha', 'conversation')
  expect(calls.map(c => JSON.parse(c.body).prompt_cache_key)).toEqual(['alpha', 'beta', 'alpha'])
  expect(calls[0].id).toBe(calls[2].id)
  expect(calls[0].id).not.toBe(calls[1].id)
  expect(new Set(calls.map(c => c.request)).size).toBe(3)
  for (const c of calls) expect(c.id).not.toBe(c.request)
  const other = probe({ resolveCredential: async () => ({ ...a, user_id: b.user_id }) })
  await other.send('alpha')
  expect(other.calls[0].id).not.toBe(calls[0].id)
})

it('同账号 401 刷新后复用会话头，换号时隔离，三次尝试都刷新请求和消息头', async () => {
  // 不提供 user_id，单独检验账号池 ID。前两次返回 401，第三次换号成功。
  let selected: BuddyCredential = { access_token: 'initial', refresh_token: '' }
  const accountPool: Partial<AccountPool> = {
    findAccountIdByCredential: async () => 'acc-1',
    getAvailableAccount: vi.fn().mockResolvedValueOnce({
      entry: { id: 'acc-2' }, credential: { access_token: 'other', refresh_token: '' },
    }),
  }
  const { send, calls } = probe({
    accountPool: accountPool as AccountPool,
    resolveCredential: async () => selected,
    refresh: async () => { selected = { ...selected, access_token: 'refreshed' } },
    unauthorized: 2,
  })
  await send('alpha')
  expect(calls).toHaveLength(3)
  expect(new Set(calls.map(c => c.body)).size).toBe(1)
  expect(new Set(calls.map(c => c.request)).size).toBe(3)
  expect(calls[0].id).toBe(calls[1].id)
  expect(calls[0].id).not.toBe(calls[2].id)
  for (const c of calls) expect(c.id).not.toBe(c.request)
})

it.each([
  ['WorkBuddy', WORKBUDDY, flash, 'alpha', undefined, a.user_id],
  ['其他模型', CODEBUDDY, 'deepseek-v4-flash', 'alpha', undefined, a.user_id],
  ['自动标题', CODEBUDDY, flash, 'alpha', 'session-title', a.user_id],
  ['缺少会话', CODEBUDDY, flash, undefined, undefined, a.user_id],
  ['空白会话', CODEBUDDY, flash, '  ', undefined, a.user_id],
  ['未知账号', CODEBUDDY, flash, 'alpha', undefined, undefined],
] as const)('%s 保留逐请求随机三头', async (_, product, model, session, purpose, user_id) => {
  const { send, calls } = probe({ product, resolveCredential: async () => ({ ...a, user_id }) })
  await send(session, purpose, model)
  await send(session, purpose, model)
  expect(calls).toHaveLength(2)
  for (const c of calls) expect(c.id).toBe(c.request)
  expect(calls[0].id).not.toBe(calls[1].id)
})

async function stableId(Adapter: typeof BuddyAdapter, product: BuddyProduct) {
  const { calls, send } = probe({ Adapter, product })
  await send('same-session')
  await send('same-session')
  expect(calls).toHaveLength(2)
  expect(calls[0].id).toBe(calls[1].id)
  expect(calls[0].request).not.toBe(calls[1].request)
  for (const call of calls) expect(call.id).not.toBe(call.request)
  return calls[0].id
}

it('★ GitHub #234：CODDBUDDY 白名单原样，WORKBUDDY 精确含 hy4.1-flash（不得按同族扩到 hy4flash）', () => {
  expect(CODEBUDDY.sessionConversationModels).toEqual(['deepseek-v4.1-flash'])
  expect(WORKBUDDY.sessionConversationModels).toEqual(['hy4.1-flash'])
  // 本机实测：给 hy4flash 加稳定头会被上游 403 code 11140「request illegal」拦掉
  // ⇒ 这条反例是**有意**钉住的，将来谁想「顺手扩一族」先看 #234 的实测。
  expect(WORKBUDDY.sessionConversationModels).not.toContain('hy4flash')
  expect(WORKBUDDY.sessionConversationModels).not.toContain('hy4flash-free')
})

it('★ GitHub #234：WORKBUDDY 的 hy4.1-flash 走会话稳定头（同会话同账号稳定、跨账号隔离）', async () => {
  const model = 'hy4.1-flash'
  const { calls, send } = probe({ product: WORKBUDDY })
  await send('same-session', undefined, model)
  await send('same-session', undefined, model)
  expect(calls).toHaveLength(2)
  expect(calls[0].id).toBe(calls[1].id)
  expect(calls[0].request).not.toBe(calls[1].request)
  for (const call of calls) expect(call.id).not.toBe(call.request)
  // 跨账号必须隔离（缓存分桶按账号，复用会串味）
  const other = probe({ product: WORKBUDDY, resolveCredential: async () => ({ ...a, user_id: b.user_id }) })
  await other.send('same-session', undefined, model)
  expect(other.calls[0].id).not.toBe(calls[0].id)
  // 换会话必须换头（否则不同对话共用缓存桶）
  const another = probe({ product: WORKBUDDY })
  await another.send('other-session', undefined, model)
  expect(another.calls[0].id).not.toBe(calls[0].id)
})

/**
 * ⚠️⚠️ **白名单必须是「精确 model id / 精确产品」**（2026-12-28 双审 a1029adv 补）。
 *
 * 对抗审计实测：把 `includes(model)` 改成 `startsWith(m)`、或把条件放宽成
 * 「任意产品 + 该 id」时，`buddy-flash-conversation + buddy-adapter + buddy-growth`
 * **409 条全绿** —— 也就是说这两条边界当时**没有任何守卫**。这里把它们钉住：
 *
 * 1. 同族近似 id（`hy4.1-flash-x` / `-legal` / 尾随空格 / 大写 / `hy4flash`）**不得**稳定
 *    —— 本仓实测 `hy4flash` 加稳定头会被上游 `403 code 11140` 拦掉（#234 记录），
 *    任何「顺手扩一族」都会把 403 带回来；
 * 2. **CODEBUDDY 的 `hy4.1-flash` 也不得稳定** —— 白名单是 per-product 配置，
 *    不是「这个 id 就稳定」。
 */
it('★★ 白名单只认「精确 id × 精确产品」：同族近似 id 与 CODEBUDDY 都必须是逐请求随机', async () => {
  const nearIds = ['hy4.1-flash-x', 'hy4.1-flash-legal', 'hy4.1-flash ', 'HY4.1-FLASH', 'hy4flash', 'hy4flash-free']
  for (const model of nearIds) {
    const { calls, send } = probe({ product: WORKBUDDY })
    await send('same-session', undefined, model)
    await send('same-session', undefined, model)
    expect(calls, model).toHaveLength(2)
    expect(calls[0].id, `${model} 不得套用稳定头（会被上游 403/11140 拦）`).not.toBe(calls[1].id)
  }

  // 同一个 id 在 CODEBUDDY 下不得稳定（白名单按产品分别配置）
  const { calls, send } = probe({ product: CODEBUDDY })
  await send('same-session', undefined, 'hy4.1-flash')
  await send('same-session', undefined, 'hy4.1-flash')
  expect(calls[0].id, 'CODEBUDDY 的白名单不含 hy4.1-flash').not.toBe(calls[1].id)
})

it('M1 模块重新求值后同产品、账号、会话换钥，各自模块内稳定', async () => {
  const first = await import('../../src/buddy-adapter.js')
  const id = await stableId(first.BuddyAdapter, CODEBUDDY)
  vi.resetModules()
  const second = await import('../../src/buddy-adapter.js')
  expect(await stableId(second.BuddyAdapter, CODEBUDDY)).not.toBe(id)
})

it('M6 两产品同时启用同一模型时，同账号同会话的稳定头按产品隔离', async () => {
  const enabled = { sessionConversationModels: [flash] }
  const buddy = await stableId(BuddyAdapter, { ...CODEBUDDY, ...enabled })
  const work = await stableId(BuddyAdapter, { ...WORKBUDDY, ...enabled })
  expect(buddy).not.toBe(work)
})

it('BUDDY_STABLE_CONV=0 对已有适配器从下一次发送起生效，恢复时沿用原会话头', async () => {
  const { calls, send } = probe()
  await send('same-session')
  vi.stubEnv('BUDDY_STABLE_CONV', '0')
  await send('same-session')
  await send('same-session')
  vi.stubEnv('BUDDY_STABLE_CONV', '1')
  await send('same-session')
  expect(new Set(calls.map(c => c.request)).size).toBe(4)
  expect(new Set(calls.map(c => c.body)).size).toBe(1)
  expect(calls[0].id).not.toBe(calls[0].request)
  expect(calls[1].id).toBe(calls[1].request)
  expect(calls[2].id).toBe(calls[2].request)
  expect(calls[3].id).toBe(calls[0].id)
})

it('离线跑完整换号流程，A 连发 15 次、B 连发 15 次、回到 A', async () => {
  const used: string[] = []
  const result = await exerciseFlashAccounts(a, b, async (_url, init) => {
    used.push(new Headers(init?.headers).get('Authorization') ?? '')
    return stop()
  })
  expect(result).toEqual({ requests: 31, conversations: 2 })
  expect(used).toEqual([...Array(15).fill('Bearer test-a'), ...Array(15).fill('Bearer test-b'), 'Bearer test-a'])
})

it('第 5 次被拒即中止实测，不继续发请求或换号', async () => {
  let sends = 0
  await expect(exerciseFlashAccounts(a, b, async () => {
    return ++sends === 5 ? new Response('', { status: 400 }) : stop()
  })).rejects.toThrow(/第 5 次发送 HTTP 400/)
  expect(sends).toBe(5)
})

it('实测拒绝同一用户的两份凭据，在首次发送前中止', async () => {
  const transport = vi.fn(async () => stop())
  await expect(exerciseFlashAccounts(a, { ...b, user_id: a.user_id }, transport)).rejects.toThrow(/两个/)
  expect(transport).not.toHaveBeenCalled()
})
