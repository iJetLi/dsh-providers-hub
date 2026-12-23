import { afterEach, describe, expect, it, vi } from 'vitest'
import { ModelscopeAdapter } from '../../src/modelscope-adapter.js'
import { MODELSCOPE } from '../../src/modelscope-product.js'

const markLimited = vi.fn()
async function run(signal?: AbortSignal) {
  const adapter = new ModelscopeAdapter({
    product: { ...MODELSCOPE, chatHeaderTimeoutMs: 500 },
    slots: async () => [{ id: 'slot', apiKey: 'test' }],
    markLimited,
  })
  for await (const _ of adapter.stream({
    model: 'Qwen/Qwen3.5-27B',
    messages: [{ role: 'user', content: 'test' }],
    signal,
  } as never)) { /* 消费完整响应 */ }
}
function pendingFetch() {
  return vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_, reject) => {
    init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
  }))
}

describe('魔搭等待响应头', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })
  it('上游迟迟不发响应头时中止连接，不记为额度不足', async () => {
    vi.useFakeTimers()
    const mock = pendingFetch()
    vi.stubGlobal('fetch', mock)
    const result = run().catch(e => e)
    await vi.advanceTimersByTimeAsync(500)
    expect(mock.mock.calls[0]?.[1].signal?.aborted).toBe(true)
    expect(await result).toMatchObject({ code: 'TIMEOUT' })
    expect(markLimited).not.toHaveBeenCalled()
  })
  it('保留用户取消原因并清理计时器', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', pendingFetch())
    const controller = new AbortController()
    const result = run(controller.signal).catch(e => e)
    await vi.advanceTimersByTimeAsync(1)
    controller.abort()
    expect(await result).toBe(controller.signal.reason)
    expect(vi.getTimerCount()).toBe(0)
  })
  it('收到响应头后不再用响应头计时器中断流', async () => {
    vi.useFakeTimers()
    const mock = vi.fn(async (_url: string, _init: RequestInit) => new Response(
      'data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } },
    ))
    vi.stubGlobal('fetch', mock)
    await run()
    await vi.advanceTimersByTimeAsync(501)
    expect(mock.mock.calls[0]?.[1].signal?.aborted).toBe(false)
  })
})

describe('魔搭当前没有服务商与限流', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.clearAllMocks()
    vi.useRealTimers()
  })
  it('上游 429 使用 Retry-After 冷却，向调用方返回 429 且不暴露账号', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', vi.fn(async () => new Response('too many requests', {
      status: 429, headers: { 'retry-after': '30' },
    })))
    const err = await run().catch(e => e)
    expect(err.failure.status).toBe(429)
    expect(err.message).not.toContain('slot')
    expect(markLimited).toHaveBeenCalledWith('slot', 'Qwen/Qwen3.5-27B', Date.now() + 30_000)
  })
  it('无供给只冷却当前站点，允许另一个站点同一模型成功', async () => {
    vi.useFakeTimers()
    const mock = vi.fn()
      .mockResolvedValueOnce(new Response('{"message":"Model id : Org/Model , has no provider supported"}', { status: 400 }))
      .mockResolvedValueOnce(new Response('data: {"choices":[{"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } }))
    vi.stubGlobal('fetch', mock)
    const adapter = new ModelscopeAdapter({
      slots: async () => [{ id: 'a', apiKey: 'test' }, { id: 'b', apiKey: 'test', region: 'cn' },
        { id: 'c', apiKey: 'test', region: 'intl' }],
      markLimited,
    })
    for await (const _ of adapter.stream({ model: 'Org/Model', messages: [] } as never)) { /* drain */ }
    expect(mock).toHaveBeenCalledTimes(2)
    expect(mock.mock.calls[1]?.[0]).toContain('modelscope.ai/')
    expect(markLimited.mock.calls).toEqual(['a', 'b'].map(id => [id, 'Org/Model', Date.now() + 900_000]))
  })
  it('Retry-After 为零也能保留 429', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('busy', { status: 429, headers: { 'retry-after': '0' } })))
    await expect(run()).rejects.toMatchObject({ failure: { status: 429 } })
  })
  it('无供给不进入长期下架表，普通 400 不冷却模型', async () => {
    const { isModelGoneError } = await import('../../src/dead-model-store.js')
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response('Model id : Qwen/Qwen3.5-27B , has no provider supported', { status: 400 }))
      .mockResolvedValueOnce(new Response('invalid tools', { status: 400 })))
    const err = await run().catch(e => e)
    expect(err.failure.status).toBe(503)
    expect(isModelGoneError(err)).toBe(false)
    await expect(run()).rejects.toMatchObject({ failure: { status: 400 } })
    expect(markLimited).toHaveBeenCalledTimes(1)
  })
  it('仅该模型冷却时不误报缺少凭据', async () => {
    const adapter = new ModelscopeAdapter({ slots: async model => model ? [] : [{ id: 'a', apiKey: 'test' }] })
    const stream = adapter.stream({ model: 'Org/Model', messages: [] } as never)
    await expect(stream[Symbol.asyncIterator]().next()).rejects.toMatchObject({ failure: { status: 429 } })
  })
})
