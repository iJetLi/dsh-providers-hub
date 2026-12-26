import { describe, expect, it, vi } from 'vitest'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { LlmError } from '@deepseek-ai/dsh-llm'
import {
  DOUBAO_PROVIDER,
  DOUBAO_RATE_LIMIT_CODE,
  DOUBAO_RATE_LIMIT_COOLDOWN_MS,
  DoubaoAdapter,
  isDoubaoStreamRateLimited,
} from '../../src/doubao-adapter.js'
import { peekLedgerAccount, resetLedgerAccountsForTests } from '../../src/token-ledger.js'

const REF = credentialRef('DOUBAO_ACCOUNT')

function makeSlot(accountId: string) {
  return {
    accountId,
    credential: {
      cookie: `sessionid=sess-${accountId}`,
      device_id: `dev-${accountId}`,
      web_id: `web-${accountId}`,
    },
  }
}

function makeRateLimitStream(code = DOUBAO_RATE_LIMIT_CODE, msg = 'rate limited'): Response {
  const body = `id: 1\nevent: CHUNK_DELTA\ndata: ${JSON.stringify({ code, msg })}\n\n`
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

function makeOkStream(text: string): Response {
  const body = `id: 1\nevent: CHUNK_DELTA\ndata: ${JSON.stringify({ text })}\n\n`
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

async function drainText(stream: AsyncIterable<{ type: string; text?: string }>): Promise<string> {
  let out = ''
  for await (const chunk of stream) {
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') out += chunk.text
  }
  return out
}

describe('豆包流内 710022004 限流归类、换号短退避、冷却与账本归属', () => {
  it('isDoubaoStreamRateLimited 准确识别 710022004 与限流文案，不误伤其他业务码', () => {
    expect(isDoubaoStreamRateLimited({ code: 710022004, message: 'rate limited' })).toBe(true)
    expect(isDoubaoStreamRateLimited({ code: 710022004, message: '' })).toBe(true)
    expect(isDoubaoStreamRateLimited({ code: 999999, message: 'rate limited' })).toBe(true)
    expect(isDoubaoStreamRateLimited({ code: 999999, message: '当前对话人数过多，请稍后再试' })).toBe(true)
    expect(isDoubaoStreamRateLimited({ code: 718013001, message: '会话已失效' })).toBe(false)
    expect(isDoubaoStreamRateLimited({ code: 613020001, message: 'invalid parameter' })).toBe(false)
  })

  it('多账号池：首个账号触发 710022004 时自动换第二个账号成功，且冷却期内后续请求跳过首个账号', async () => {
    let now = 1_000_000
    const calledCookies: string[] = []
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes('brief_list')) {
        return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 })
      }
      const cookie = new Headers(init?.headers).get('Cookie') ?? ''
      calledCookies.push(cookie)
      if (cookie.includes('sess-acc-1')) return makeRateLimitStream()
      return makeOkStream('from-acc-2')
    })

    const adapter = new DoubaoAdapter({
      credentialRef: REF,
      slots: async () => [makeSlot('acc-1'), makeSlot('acc-2')],
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: () => now,
      rateLimitCooldownMs: DOUBAO_RATE_LIMIT_COOLDOWN_MS,
      rateLimitRetryDelayMs: 0,
    })

    resetLedgerAccountsForTests()
    const first = await drainText(adapter.stream({
      model: 'person-deepseek-v4-1-flash-261017',
      messages: [{ role: 'user', content: 'hi' }],
    } as never))
    expect(first).toBe('from-acc-2')
    expect(peekLedgerAccount(DOUBAO_PROVIDER)).toBe('acc-2')
    expect(calledCookies).toEqual(['sessionid=sess-acc-1', 'sessionid=sess-acc-2'])

    now += 10_000
    const second = await drainText(adapter.stream({
      model: 'person-deepseek-v4-1-flash-261017',
      messages: [{ role: 'user', content: 'hi again' }],
    } as never))
    expect(second).toBe('from-acc-2')
    expect(calledCookies).toEqual(['sessionid=sess-acc-1', 'sessionid=sess-acc-2', 'sessionid=sess-acc-2'])
  })

  it('单账号瞬时 710022004：短退避重试一次成功后清除冷却并返回结果', async () => {
    let attempt = 0
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes('brief_list')) {
        return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 })
      }
      attempt += 1
      if (attempt === 1) return makeRateLimitStream()
      return makeOkStream('recovered-after-retry')
    })

    const adapter = new DoubaoAdapter({
      credentialRef: REF,
      slots: async () => [makeSlot('acc-only')],
      fetchImpl: fetchImpl as unknown as typeof fetch,
      rateLimitRetryDelayMs: 0,
    })

    const out = await drainText(adapter.stream({
      model: 'person-deepseek-v4-1-flash-261017',
      messages: [{ role: 'user', content: 'hi' }],
    } as never))
    expect(out).toBe('recovered-after-retry')
    expect(attempt).toBe(2)

    const out2 = await drainText(adapter.stream({
      model: 'person-deepseek-v4-1-flash-261017',
      messages: [{ role: 'user', content: 'next' }],
    } as never))
    expect(out2).toBe('recovered-after-retry')
    expect(attempt).toBe(3)
  })

  it('持续 710022004：重试仍失败时归类为 RATE_LIMIT，冷却期内快速失败不反复轰炸上游，到期后自动恢复', async () => {
    let now = 2_000_000
    let upstreamCalls = 0
    let shouldSucceed = false
    const fetchImpl = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes('brief_list')) {
        return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 })
      }
      upstreamCalls += 1
      return shouldSucceed ? makeOkStream('back-online') : makeRateLimitStream()
    })

    const adapter = new DoubaoAdapter({
      credentialRef: REF,
      slots: async () => [makeSlot('acc-1')],
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: () => now,
      rateLimitCooldownMs: 60_000,
      rateLimitRetryDelayMs: 0,
    })

    let err1: unknown
    try {
      await drainText(adapter.stream({
        model: 'person-deepseek-v4-1-flash-261017',
        messages: [{ role: 'user', content: 'hi' }],
      } as never))
    } catch (e) {
      err1 = e
    }
    expect(err1).toBeInstanceOf(LlmError)
    expect((err1 as LlmError).code).toBe('RATE_LIMIT')
    expect((err1 as Error).message).toContain('710022004')
    expect(upstreamCalls).toBe(2)

    now += 15_000
    let err2: unknown
    try {
      await drainText(adapter.stream({
        model: 'person-deepseek-v4-1-flash-261017',
        messages: [{ role: 'user', content: 'hi2' }],
      } as never))
    } catch (e) {
      err2 = e
    }
    expect(err2).toBeInstanceOf(LlmError)
    expect((err2 as LlmError).code).toBe('RATE_LIMIT')
    expect((err2 as Error).message).toContain('限流冷却中')
    expect(upstreamCalls).toBe(2)

    now += 50_000
    shouldSucceed = true
    const recovered = await drainText(adapter.stream({
      model: 'person-deepseek-v4-1-flash-261017',
      messages: [{ role: 'user', content: 'hi3' }],
    } as never))
    expect(recovered).toBe('back-online')
    expect(upstreamCalls).toBe(3)
  })

  it('不同模型冷却相互隔离：模型 A 冷却不影响同账号调用模型 B', async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = String(init?.body ?? '')
      if (body.includes('person-deepseek-v4-1-flash-261017')) return makeRateLimitStream()
      return makeOkStream('other-model-ok')
    })

    const adapter = new DoubaoAdapter({
      credentialRef: REF,
      slots: async () => [makeSlot('acc-1')],
      fetchImpl: fetchImpl as unknown as typeof fetch,
      rateLimitCooldownMs: 60_000,
      rateLimitRetryDelayMs: 0,
    })

    await expect(drainText(adapter.stream({
      model: 'person-deepseek-v4-1-flash-261017',
      messages: [{ role: 'user', content: 'a' }],
    } as never))).rejects.toMatchObject({ code: 'RATE_LIMIT' })

    const other = await drainText(adapter.stream({
      model: 'person-qwen3-8-flash',
      messages: [{ role: 'user', content: 'b' }],
    } as never))
    expect(other).toBe('other-model-ok')
  })
})
