import { createServer, type Server } from 'node:http'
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

describe('魔搭混合站点失败优先级', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.clearAllMocks()
    vi.useRealTimers()
  })
  it('国内两槽无供给 + 国际站 429：耗尽后保留 429，不被 503 掩盖', async () => {
    vi.useFakeTimers()
    const mock = vi.fn(async (url: string) => String(url).includes('modelscope.ai/')
      ? new Response('too many requests', { status: 429, headers: { 'retry-after': '30' } })
      : new Response('{"message":"Model id : Org/Model , has no provider supported"}', { status: 400 }))
    vi.stubGlobal('fetch', mock)
    const adapter = new ModelscopeAdapter({
      slots: async () => [
        { id: 'cn-a', apiKey: 'test' },
        { id: 'cn-b', apiKey: 'test' },
        { id: 'intl-c', apiKey: 'test', region: 'intl' },
      ],
      markLimited,
    })
    const err = await (async () => {
      for await (const _ of adapter.stream({ model: 'Org/Model', messages: [] } as never)) { /* drain */ }
    })().catch(e => e)
    expect(err.failure.status).toBe(429)
    expect(err.code).toBe('QUOTA_EXCEEDED')
    expect(mock).toHaveBeenCalledTimes(2)
    expect(markLimited.mock.calls).toEqual([
      ['cn-a', 'Org/Model', Date.now() + 900_000],
      ['cn-b', 'Org/Model', Date.now() + 900_000],
      ['intl-c', 'Org/Model', Date.now() + 30_000],
    ])
  })
  it('国际站先 429、国内站随后无供给：仍保留真实 429 而不是 503', async () => {
    vi.useFakeTimers()
    const mock = vi.fn(async (url: string) => String(url).includes('modelscope.ai/')
      ? new Response('too many requests', { status: 429, headers: { 'retry-after': '30' } })
      : new Response('{"message":"Model id : Org/Model , has no provider supported"}', { status: 400 }))
    vi.stubGlobal('fetch', mock)
    const adapter = new ModelscopeAdapter({
      slots: async () => [
        { id: 'intl-c', apiKey: 'test', region: 'intl' },
        { id: 'cn-a', apiKey: 'test' },
        { id: 'cn-b', apiKey: 'test' },
      ],
      markLimited,
    })
    const err = await (async () => {
      for await (const _ of adapter.stream({ model: 'Org/Model', messages: [] } as never)) { /* drain */ }
    })().catch(e => e)
    expect(err.failure.status).toBe(429)
    expect(err.code).toBe('QUOTA_EXCEEDED')
    expect(mock).toHaveBeenCalledTimes(2)
  })
  it('无供给判据读未截断的响应体：300 字符前缀后仍识别并冷却', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', vi.fn(async () => new Response(`${'x'.repeat(400)} has no provider supported`, { status: 400 })))
    const adapter = new ModelscopeAdapter({
      slots: async () => [{ id: 'slot', apiKey: 'test' }],
      markLimited,
    })
    const err = await (async () => {
      for await (const _ of adapter.stream({ model: 'Org/Model', messages: [] } as never)) { /* drain */ }
    })().catch(e => e)
    expect(markLimited).toHaveBeenCalledWith('slot', 'Org/Model', Date.now() + 900_000)
    expect(err.failure.status).toBe(503)
  })
  it('只有 400 才走无供给冷却：422 带同样文案仍按请求错误上抛', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('has no provider supported', { status: 422 })))
    const err = await run().catch(e => e)
    expect(err.code).toBe('BAD_REQUEST')
    expect(err.failure.status).toBe(422)
    expect(markLimited).not.toHaveBeenCalled()
  })
})

describe('魔搭读取响应体的超时', () => {
  let server: Server | undefined
  afterEach(async () => {
    vi.unstubAllGlobals()
    vi.clearAllMocks()
    if (server !== undefined) {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server!.close(() => resolve()))
      server = undefined
    }
  })
  /** 真实 HTTP 上游：立刻发响应头与一段体，但永不结束。 */
  function hanging(status: number, headers: Record<string, string>): Promise<string> {
    return new Promise((resolve) => {
      const srv = createServer((_request, response) => {
        response.writeHead(status, { 'content-type': 'application/json', ...headers })
        response.write('{"message":"started')
      })
      server = srv
      srv.listen(0, '127.0.0.1', () => {
        const address = srv.address()
        resolve(`http://127.0.0.1:${typeof address === 'object' && address !== null ? address.port : 0}/`)
      })
    })
  }
  function adapterFor(url: string): ModelscopeAdapter {
    const realFetch = globalThis.fetch
    vi.stubGlobal('fetch', (_input: string, init: RequestInit) => realFetch(url, init))
    return new ModelscopeAdapter({
      product: { ...MODELSCOPE, chatHeaderTimeoutMs: 120 },
      slots: async () => [{ id: 'slot', apiKey: 'test' }],
      markLimited,
    })
  }
  async function drain(adapter: ModelscopeAdapter): Promise<unknown> {
    try {
      for await (const _ of adapter.stream({ model: 'Qwen/Qwen3.5-27B', messages: [] } as never)) { /* drain */ }
      return undefined
    } catch (error) {
      return error
    }
  }
  it('429 响应头 + 永不结束的错误体：按超时中止而不是永远 pending', async () => {
    const url = await hanging(429, { 'retry-after': '30' })
    const started = Date.now()
    const err = await drain(adapterFor(url))
    expect(Date.now() - started).toBeLessThan(5000)
    expect(err).toMatchObject({ code: 'TIMEOUT', failure: { status: 504 } })
    expect(markLimited).not.toHaveBeenCalled()
  })
  it('200 + 非 SSE content-type + 永不结束的探测体：读取同样超时', async () => {
    const url = await hanging(200, { 'content-type': 'text/html' })
    const started = Date.now()
    const err = await drain(adapterFor(url))
    expect(Date.now() - started).toBeLessThan(5000)
    expect(err).toMatchObject({ code: 'TIMEOUT', failure: { status: 504 }, message: expect.stringContaining('读取上游响应体超时') })
  })
})
