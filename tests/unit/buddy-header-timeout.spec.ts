import { LlmError } from '@deepseek-ai/dsh-llm'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { afterEach, describe, expect, it } from 'vitest'
import { BUDDY_DEFAULT_HEADER_TIMEOUT_MS, BuddyAdapter, DEFAULT_MODEL } from '../../src/buddy-adapter.js'
import type { BuddyCredential } from '../../src/buddy.js'
import { WORKBUDDY } from '../../src/product.js'

const CREDENTIAL_REF = credentialRef('WORKBUDDY_ACCESS_TOKEN')
const PREV_HEADER_TIMEOUT = process.env.DSH_BUDDY_HEADER_TIMEOUT_MS

function makeCredential(): BuddyCredential {
  return {
    access_token: 'AT',
    refresh_token: 'RT',
    expires_at: String(Date.now() + 7_200_000),
    token_type: 'Bearer',
    scope: '',
    domain: 'www.workbuddy.ai',
  }
}

function makeAdapter(fetchImpl: typeof fetch): BuddyAdapter {
  return new BuddyAdapter({
    product: WORKBUDDY,
    credentialRef: CREDENTIAL_REF,
    resolveCredential: async () => makeCredential(),
    refresh: async () => {},
    fetchImpl,
  })
}

async function drain(stream: AsyncIterable<unknown>): Promise<unknown[]> {
  const chunks: unknown[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

afterEach(() => {
  if (PREV_HEADER_TIMEOUT === undefined) delete process.env.DSH_BUDDY_HEADER_TIMEOUT_MS
  else process.env.DSH_BUDDY_HEADER_TIMEOUT_MS = PREV_HEADER_TIMEOUT
})

describe('BuddyAdapter 响应头阶段超时', () => {
  it('默认响应头超时为 240s（兼顾大上下文长首字与外部客户端 300s 超时）', () => {
    expect(BUDDY_DEFAULT_HEADER_TIMEOUT_MS).toBe(240_000)
  })

  it('上游挂起不返回响应头时按预算触发 TIMEOUT 而不是无限等待或误报取消', async () => {
    process.env.DSH_BUDDY_HEADER_TIMEOUT_MS = '60'
    let signalAborted = false
    const adapter = makeAdapter((_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        signalAborted = true
        reject(new DOMException('The operation was aborted', 'AbortError'))
      }, { once: true })
    }))

    const userController = new AbortController()
    let caught: unknown
    try {
      await drain(adapter.stream({
        model: DEFAULT_MODEL,
        messages: [],
        signal: userController.signal,
      } as never))
    } catch (error) {
      caught = error
    }

    expect(signalAborted).toBe(true)
    expect(userController.signal.aborted).toBe(false)
    expect(caught).toBeInstanceOf(LlmError)
    expect((caught as LlmError).code).toBe('TIMEOUT')
    expect((caught as Error).message).toContain('workbuddy: 等待响应头超时')
  })

  it('调用方主动中止时原样透传取消而不是误报为响应头超时', async () => {
    /**
     * ⚠️ 对抗审计 M4：这条原来只断言「错误的**形状**是 AbortError」——
     * 把 `AbortSignal.any([options.signal, headerController.signal])` 改成只用
     * `headerController.signal`（**用户取消到不了网络**）时**依然全绿**，
     * 只是白等满了 5s 头预算才 reject。生产默认预算 240s ⇒ 点 Stop 后最多再挂 240s。
     * ⇒ 必须同时断言「**耗时**」与「取消确实到达 fetcher」。
     */
    process.env.DSH_BUDDY_HEADER_TIMEOUT_MS = '5000'
    let fetcherSignalAbortedAt = 0
    const adapter = makeAdapter((_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        fetcherSignalAbortedAt = Date.now()
        reject(new DOMException('The operation was aborted', 'AbortError'))
      }, { once: true })
    }))

    const userController = new AbortController()
    const startedAt = Date.now()
    setTimeout(() => userController.abort(), 30)

    let caught: unknown
    try {
      await drain(adapter.stream({
        model: DEFAULT_MODEL,
        messages: [],
        signal: userController.signal,
      } as never))
    } catch (error) {
      caught = error
    }

    const elapsed = Date.now() - startedAt
    expect(userController.signal.aborted).toBe(true)
    expect(caught).not.toBeInstanceOf(LlmError)
    expect((caught as Error).name).toBe('AbortError')
    // 取消必须**真的到达网络**（M4 的判据）：
    expect(fetcherSignalAbortedAt, 'fetcher 的 signal 根本没被 abort ⇒ 用户取消没有传下去').toBeGreaterThan(0)
    expect(fetcherSignalAbortedAt - startedAt, '取消到网络的延迟应在数十毫秒内').toBeLessThan(500)
    // 并且**不能**是等满了 5s 头预算才结束
    expect(elapsed, '这段耗时说明它等的是头预算、不是用户取消').toBeLessThan(1_000)
  })

  it('拿到响应头后清理头阶段定时器，不会误杀耗时超过头预算的长 SSE 流', async () => {
    process.env.DSH_BUDDY_HEADER_TIMEOUT_MS = '60'
    const adapter = makeAdapter(async (_input, init) => {
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          const enc = new TextEncoder()
          controller.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"part1"}}]}\n\n'))
          await new Promise((resolve) => setTimeout(resolve, 110))
          if (init?.signal?.aborted) {
            controller.error(new DOMException('aborted', 'AbortError'))
            return
          }
          controller.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"part2"},"finish_reason":"stop"}]}\n\n'))
          controller.enqueue(enc.encode('data: [DONE]\n\n'))
          controller.close()
        },
      })
      return new Response(stream, { status: 200 })
    })

    const chunks = await drain(adapter.stream({
      model: DEFAULT_MODEL,
      messages: [],
      signal: new AbortController().signal,
    } as never))

    const text = chunks
      .filter((c): c is { type: 'text-delta'; text: string } => (c as { type?: string }).type === 'text-delta')
      .map((c) => c.text)
      .join('')
    expect(text).toBe('part1part2')
  })
})
