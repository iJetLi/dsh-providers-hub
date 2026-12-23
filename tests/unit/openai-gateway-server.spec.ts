import { request, createServer } from 'node:http'
import { describe, expect, it } from 'vitest'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { BODY_LIMIT, createOpenAiGateway, primeModelscopeStream } from '../../src/openai-gateway/server.js'
import { DEFAULT_IMAGE_LIMITS } from '../../src/openai-gateway/images.js'

async function freePort(): Promise<number> {
  const server = createServer()
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

function call(port: number, path: string, options: { method?: string; body?: unknown; key?: string } = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1', port, path, method: options.method ?? 'GET',
      headers: {
        ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(options.key === undefined ? {} : { authorization: `Bearer ${options.key}` }),
      },
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', chunk => chunks.push(Buffer.from(chunk)))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    if (options.body !== undefined) req.end(JSON.stringify(options.body))
    else req.end()
  })
}

async function* responseStream(signal?: AbortSignal) {
  if (signal?.aborted) return
  yield { type: 'text-delta' as const, index: 0, text: 'hello' }
  yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
}

/** 吐一帧就挂住，直到 DSH 侧收到 abort 才收尾——用来观察取消是否真的传到底层。 */
async function* hangingStream(signal?: AbortSignal) {
  yield { type: 'text-delta' as const, index: 0, text: 'first' }
  await new Promise<void>((resolve) => {
    if (signal?.aborted) { resolve(); return }
    signal?.addEventListener('abort', () => resolve(), { once: true })
  })
  yield { type: 'finish' as const, reason: { kind: 'aborted' as const } }
}

const ENV = (port: number) => ({ DSH_OPENAI_GATEWAY_PORT: String(port), DSH_OPENAI_GATEWAY_API_KEY: 'test-key' })

/** 正常工作的 runtime 替身；各用例在其上覆盖个别方法。 */
const llm = {
  listProviders: () => [{ id: 'qoder', name: 'Qoder' }],
  listModels: async () => [{ provider: 'qoder', id: 'qfmodel', name: 'Qwen Flash' }],
  resolveModelInfo: async () => ({ provider: 'qoder', id: 'qfmodel', name: 'Qwen Flash' }),
  stream: (options: { signal?: AbortSignal }) => responseStream(options.signal),
}

describe('OpenAI gateway HTTP server', () => {
  it('魔搭两个流式入口在首帧前返回 HTTP 错误，成功时首帧只转发一次', async () => {
    const port = await freePort()
    const gateway = createOpenAiGateway({ env: ENV(port), llm: {
      listProviders: () => [{ id: 'modelscope' }],
      listModels: async () => [],
      resolveModelInfo: async () => ({}),
      stream: async function* (options) {
        if (options.model === 'Org/Busy') {
          yield { type: 'finish' as const, reason: { kind: 'error' as const,
            failure: { code: 'QUOTA_EXCEEDED', status: 429, message: 'rate limited' } } }
          return
        }
        if (options.model === 'Org/Down') throw Object.assign(new Error('no provider'), { failure: { status: 503 } })
        yield { type: 'text-delta' as const, index: 0, text: 'first' }
        yield { type: 'finish' as const, reason: { kind: 'stop' as const } }
      },
    } })
    await gateway.start()
    try {
      for (const path of ['/v1/chat/completions', '/v1/responses']) {
        for (const [name, status] of [['Busy', 429], ['Down', 503], ['OK', 200]] as const) {
          const result = await call(port, path, { method: 'POST', key: 'test-key', body: {
            model: 'modelscope/Org/' + name, stream: true,
            ...path === '/v1/responses' ? { input: 'hello' } : { messages: [{ role: 'user', content: 'hello' }] },
          } })
          expect(result.status, result.body).toBe(status)
          if (status !== 200) expect(JSON.parse(result.body).error.message).toBe(name === 'Busy' ? 'rate limited' : 'no provider')
          else expect(result.body.match(/"delta":(?:"first"|\{"content":"first"\})/g)).toHaveLength(1)
        }
      }
    } finally {
      await gateway.close()
    }
  })

  it('两个入口的元信息、生成参数与响应使用目录原名，保留模型内的斜杠', async () => {
    const port = await freePort()
    const calls: string[] = []
    let reads = 0
    const gateway = createOpenAiGateway({ env: ENV(port), llm: {
      listProviders: () => [{ id: 'aggregate' }, { id: 'other' }],
      listModels: async provider => {
        reads++
        return [{ provider, id: 'Org/Qwen4-Max', name: 'test' }]
      },
      resolveModelInfo: async (provider, model) => {
        calls.push(provider + '/' + model)
        return {}
      },
      stream: options => {
        calls.push(options.provider + '/' + options.model)
        return responseStream(options.signal)
      },
    } })
    await gateway.start()
    try {
      for (const path of ['/v1/chat/completions', '/v1/responses']) {
        for (const stream of [false, true]) {
          const result = await call(port, path, { method: 'POST', key: 'test-key', body: {
            model: 'AGGREGATE/org/qwen4-max', stream,
            ...path === '/v1/responses' ? { input: 'hello' } : { messages: [{ role: 'user', content: 'hello' }] },
          } })
          expect(result.status).toBe(200)
          expect(result.body).toContain('"model":"aggregate/Org/Qwen4-Max"')
        }
      }
      expect(calls).toEqual(Array(8).fill('aggregate/Org/Qwen4-Max'))
      expect(reads).toBe(1)
    } finally {
      await gateway.close()
    }
  })

  it('精确命中优先，大小写歧义返回 400 且不发起生成，前缀和目录外名称保持原样', async () => {
    const port = await freePort()
    const calls: string[] = []
    const gateway = createOpenAiGateway({ env: ENV(port), llm: {
      ...llm,
      listModels: async provider => ['Foo', 'foo', 'Bar-pro'].map(id => ({ provider, id, name: id })),
      stream: options => {
        calls.push(options.model)
        return responseStream(options.signal)
      },
    } })
    await gateway.start()
    try {
      const post = (path: string, model: string) => call(port, path, {
        key: 'test-key', method: 'POST', body: {
          model: 'qoder/' + model,
          ...path === '/v1/responses' ? { input: 'hello' } : { messages: [{ role: 'user', content: 'hello' }] },
        },
      })
      // ⚠️ 两个入口**都要**钉（共用 `resolveRoute`）：只测 `/v1/responses` 时，
      // 「`handleChat` 回退到裸 `parseModelRoute`」这种改动不会被发现 —— 而它
      // 正是歧义守卫最容易被单侧删掉的地方。
      for (const path of ['/v1/responses', '/v1/chat/completions']) {
        const ambiguous = await post(path, 'FOO')
        expect(ambiguous.status).toBe(400)
        const error = JSON.parse(ambiguous.body).error
        expect(error.code).toBe('ambiguous_model')
        // ⚠️ `message` 会原样展示给终端用户，而它是整个网关唯一的中文文案
        // （其余 60+ 条全英文）⇒ 必须英文，且必须说清「歧义」这件事。
        expect(error.message).toMatch(/ambiguous/i)
        expect(error.message).not.toMatch(/[\u4e00-\u9fff]/)
      }
      const paths = ['/v1/responses', '/v1/chat/completions']
      for (const path of paths) {
        for (const id of ['Foo', 'foo', 'bar', 'Custom']) expect((await post(path, id)).status).toBe(200)
      }
      expect(calls).toEqual(['Foo', 'foo', 'bar', 'Custom', 'Foo', 'foo', 'bar', 'Custom'])
    } finally {
      await gateway.close()
    }
  })

  /**
   * ★ 隐藏项的大小写归一：**F1 的唯一闸门**。
   *
   * 缺陷形态（实测）：用户用黑名单关掉 `Foo`，目录里只剩可见的 `foo`。
   * `hidden` 若无接线，`demo/Foo` 会被 `matchId` 归一成 `demo/foo` ⇒ **200 且
   * 实际路由到用户没指定的模型**；而 PR 之前（大小写严格相等）这是硬失败
   * （模型不存在 ⇒ 404）。也就是「悄悄换模型」是 PR 引入的行为回退。
   *
   * 判据必须是 `stream` 收到的 `options.model`：它才是真正下发到 DSH 的模型名，
   * 断言响应码或回显都分辨不出 `Foo` 与 `foo`。
   */
  it('★ 被黑名单隐藏的精确项不得被改写成同名可见项（hiddenModelIds 接线闸门）', async () => {
    const port = await freePort()
    const streamed: string[] = []
    const resolved: string[] = []
    const gateway = createOpenAiGateway({
      env: ENV(port),
      hiddenModelIds: provider => (provider === 'demo' ? new Set(['Foo']) : undefined),
      llm: {
        listProviders: () => [{ id: 'demo' }],
        // 目录里只有小写的 foo —— `Foo` 被用户关掉了，各适配器的 listModels 已把它过滤。
        listModels: async provider => [{ provider, id: 'foo', name: 'foo' }],
        resolveModelInfo: async (provider, model) => {
          resolved.push(provider + '/' + model)
          return {}
        },
        stream: options => {
          streamed.push(options.model)
          return responseStream(options.signal)
        },
      },
    })
    await gateway.start()
    try {
      const post = (model: string) => call(port, '/v1/chat/completions', {
        method: 'POST', key: 'test-key',
        body: { model, messages: [{ role: 'user', content: 'hello' }] },
      })
      expect((await post('demo/Foo')).status).toBe(200)
      // 对照一：可见项的精确拼写照旧放行（隐藏项不该把正常路由一起挡掉）。
      expect((await post('demo/foo')).status).toBe(200)
      // 对照二：`FOO` 现在同时命中隐藏的 `Foo` 与可见的 `foo` ⇒ 必须判歧义，
      // 而不是「按目录顺序猜一个」（那正是行为回退的另一种形态）。
      expect((await post('demo/FOO')).status).toBe(400)
      expect(streamed).toEqual(['Foo', 'foo'])
      expect(resolved).toEqual(['demo/Foo', 'demo/foo'])
    } finally {
      await gateway.close()
    }
  })

  /**
   * F2-②：取消落在 `resolveRoute` 的目录读取窗口内 ⇒ 499 `aborted`。
   *
   * 判据只能这样拿：`resolveGatewayModelId` 内部对目录有 2s 上限，取消若发生在
   * 它 await 的那段时间，函数返回后 `signal.aborted` 已为 true ⇒ 必须抛 499
   * （与既有中止语义同形），**绝不能**继续 `parseModelRoute` 去发起生成。
   */
  it('目录读取期间被取消 ⇒ 499 aborted，且不再发起生成', async () => {
    const port = await freePort()
    type Row = { provider: string; id: string; name: string }
    let resolveModels: ((rows: readonly Row[]) => void) | undefined
    let markEntered: (() => void) | undefined = undefined
    const entered = new Promise<void>(resolve => { markEntered = resolve })
    let streamed = 0
    const gateway = createOpenAiGateway({ env: ENV(port), llm: {
      ...llm,
      listProviders: () => [{ id: 'demo' }],
      listModels: () => new Promise<readonly Row[]>((resolve) => {
        markEntered?.()
        resolveModels = resolve
      }),
      stream: options => {
        streamed += 1
        return responseStream(options.signal)
      },
    } })
    await gateway.start()
    const pending = call(port, '/v1/chat/completions', {
      method: 'POST', key: 'test-key',
      body: { model: 'demo/Foo', messages: [{ role: 'user', content: 'hello' }] },
    })
    await entered
    // `close()` 的 abort 是同步生效的（第一个 await 之前就调用了 controller.abort）
    const closing = gateway.close()
    resolveModels!([{ provider: 'demo', id: 'Foo', name: 'Foo' }])
    const result = await pending
    expect(result.status).toBe(499)
    expect(JSON.parse(result.body).error.code).toBe('aborted')
    expect(streamed).toBe(0)
    await closing
  })

  it('serves models and chat completions with bearer authentication', async () => {
    const port = await freePort()
    const gateway = createOpenAiGateway({ llm, home: undefined, env: ENV(port) })
    await gateway.start()
    try {
      expect((await call(port, '/v1/models')).status).toBe(401)
      const models = await call(port, '/v1/models', { key: 'test-key' })
      expect(models.status).toBe(200)
      expect(JSON.parse(models.body).data[0].id).toBe('qoder/qfmodel')

      const response = await call(port, '/v1/chat/completions', {
        method: 'POST', key: 'test-key', body: {
          model: 'qoder/qfmodel', messages: [{ role: 'user', content: 'hello' }], stream: false,
        },
      })
      expect(response.status).toBe(200)
      expect(JSON.parse(response.body).choices[0].message.content).toBe('hello')
    } finally {
      await gateway.close()
    }
  })

  it('passes a safe GLM-5.2 output budget to the DSH runtime', async () => {
    const port = await freePort()
    let actualMaxTokens: number | undefined
    const captureLlm = {
      ...llm,
      resolveModelInfo: async () => ({ provider: 'codearts', id: 'GLM-5.2', name: 'GLM-5.2' }),
      stream: (options: { maxTokens?: number; signal?: AbortSignal }) => {
        actualMaxTokens = options.maxTokens
        return responseStream(options.signal)
      },
    }
    const gateway = createOpenAiGateway({ llm: captureLlm, env: ENV(port) })
    await gateway.start()
    try {
      const result = await call(port, '/v1/chat/completions', {
        method: 'POST', key: 'test-key', body: {
          model: 'codearts/GLM-5.2', messages: [{ role: 'user', content: 'hello' }],
          max_tokens: 128000, reasoning_effort: 'high', stream: false,
        },
      })
      expect(result.status).toBe(200)
      expect(actualMaxTokens).toBe(65536)
    } finally {
      await gateway.close()
    }
  })

  it('returns streaming SSE and completes without aborting a healthy request', async () => {
    let aborted = false
    const abortingLlm = {
      ...llm,
      stream: (options: { signal?: AbortSignal }) => {
        options.signal?.addEventListener('abort', () => { aborted = true }, { once: true })
        return responseStream(options.signal)
      },
    }
    const port = await freePort()
    const gateway = createOpenAiGateway({ llm: abortingLlm, env: ENV(port) })
    await gateway.start()
    try {
      const response = await call(port, '/v1/chat/completions', {
        method: 'POST', key: 'test-key', body: {
          model: 'qoder/qfmodel', messages: [{ role: 'user', content: 'hello' }], stream: true,
        },
      })
      expect(response.status).toBe(200)
      expect(response.body).toContain('data: [DONE]')
    } finally {
      await gateway.close()
    }
    // 正常收尾**不应**触发 abort——这条锁的是「别把正常请求误判成取消」。
    expect(aborted).toBe(false)
  })

  // ⚠️ 上一条曾被命名为 `aborts on client cancellation`，但它只断言「不 abort」，
  // 与名字相反，等于设计文档验收 9（客户端断开后 DSH 收到 abort）**从未被验证**。
  // 下面这条才是真的断开客户端，并等待 abort 传到 DSH 请求。
  it('aborts the DSH request when the client disconnects mid-stream', async () => {
    // 用「事件 promise + 兜底超时」而不是轮询等待：慢机器上轮询会 flake，
    // 而这里真正要断言的是「abort 事件到达」，直接等事件最贴合语义。
    let markAborted: (() => void) | undefined
    const abortReached = new Promise<void>((resolve) => { markAborted = resolve })
    const hangingLlm = {
      ...llm,
      stream: (options: { signal?: AbortSignal }) => {
        options.signal?.addEventListener('abort', () => { markAborted?.() }, { once: true })
        return hangingStream(options.signal)
      },
    }
    const port = await freePort()
    const gateway = createOpenAiGateway({ llm: hangingLlm, env: ENV(port) })
    await gateway.start()
    try {
      await new Promise<void>((resolve) => {
        const req = request({
          host: '127.0.0.1', port, path: '/v1/chat/completions', method: 'POST',
          headers: { 'content-type': 'application/json', authorization: 'Bearer test-key' },
        }, (res) => {
          res.once('data', () => { req.destroy(); resolve() })
        })
        req.on('error', () => resolve())
        req.end(JSON.stringify({
          model: 'qoder/qfmodel', messages: [{ role: 'user', content: 'hello' }], stream: true,
        }))
      })
      const arrived = await Promise.race([
        abortReached.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5000)),
      ])
      expect(arrived).toBe(true)
    } finally {
      await gateway.close()
    }
  })

  it('keeps serving /v1/models when a single provider directory fails', async () => {
    const flakyLlm = {
      ...llm,
      listProviders: () => [{ id: 'qoder' }, { id: 'broken' }],
      listModels: async (provider: string) => {
        if (provider === 'broken') throw new Error('no credentials for broken')
        return [{ provider: 'qoder', id: 'qfmodel', name: 'Qwen Flash' }]
      },
    }
    const port = await freePort()
    const gateway = createOpenAiGateway({ llm: flakyLlm, env: ENV(port) })
    await gateway.start()
    try {
      const response = await call(port, '/v1/models', { key: 'test-key' })
      expect(response.status).toBe(200)
      const ids = JSON.parse(response.body).data.map((m: { id: string }) => m.id)
      expect(ids).toContain('qoder/qfmodel')
      expect(ids.some((id: string) => id.startsWith('broken/'))).toBe(false)
    } finally {
      await gateway.close()
    }
  })

  it('returns 404 (not 502) when the model cannot be resolved', async () => {
    const badResolveLlm = {
      ...llm,
      resolveModelInfo: async () => { throw new Error('unknown provider or model') },
    }
    const port = await freePort()
    const gateway = createOpenAiGateway({ llm: badResolveLlm, env: ENV(port) })
    await gateway.start()
    try {
      const response = await call(port, '/v1/chat/completions', {
        method: 'POST', key: 'test-key', body: {
          model: 'nosuch/nosuch', messages: [{ role: 'user', content: 'hello' }], stream: false,
        },
      })
      expect(response.status).toBe(404)
      expect(JSON.parse(response.body).error.type).toBe('invalid_request_error')
    } finally {
      await gateway.close()
    }
  })
})

/**
 * 上游「模型不存在」的错误翻译与纠错建议。
 *
 * 背景（实测）：`codearts/GLM-5.3` 会被上游拒绝，而真实 ID 是
 * `codearts/glm-5.3-flash`。此前这条错误以 **502** 离开网关 —— 客户端会把它
 * 当可重试故障白耗额度，且错误里没有任何线索能让人猜到正确拼写。
 *
 * ⚠️ 是「翻成 404」而不是「请求前拦截」：`design.md:76` 要求显式请求仍交给
 * DSH 路由处理（有些 provider 支持目录外的模型），预检会把合法请求一起挡掉。
 */
describe('模型不存在：状态码翻译与纠错建议', () => {
  const CATALOG = {
    listProviders: () => [{ id: 'codearts' }],
    listModels: async () => [
      { id: 'glm-5.3-flash', name: 'GLM-5.3 Flash' },
      { id: 'GLM-5.2', name: 'GLM-5.2' },
    ],
  }

  /** 模拟上游在流里返回「模型未注册」。 */
  function rejectingLlm() {
    return {
      ...llm,
      ...CATALOG,
      stream: () => (async function* () {
        yield {
          type: 'finish' as const,
          reason: {
            kind: 'error' as const,
            failure: {
              code: 'INVALID_REQUEST',
              message: 'codearts: The model is not registered, please request other model',
            },
          },
        }
      })(),
    }
  }

  it('非流式：翻成 404 + invalid_request，而不是会被重试的 502', async () => {
    const port = await freePort()
    const gateway = createOpenAiGateway({ llm: rejectingLlm(), env: ENV(port) })
    await gateway.start()
    try {
      const response = await call(port, '/v1/chat/completions', {
        method: 'POST', key: 'test-key', body: {
          model: 'codearts/totally-wrong', messages: [{ role: 'user', content: 'hi' }], stream: false,
        },
      })
      expect(response.status).toBe(404)
      const error = JSON.parse(response.body).error
      expect(error.type).toBe('invalid_request_error')
      expect(error.code).toBe('model_not_found')
    } finally {
      await gateway.close()
    }
  })

  it('非流式：大小写/少后缀打错时给出正确拼写', async () => {
    const port = await freePort()
    const gateway = createOpenAiGateway({ llm: rejectingLlm(), env: ENV(port) })
    await gateway.start()
    try {
      const response = await call(port, '/v1/chat/completions', {
        method: 'POST', key: 'test-key', body: {
          // 实测的真实误填：大小写不同 + 少了一截后缀
          model: 'codearts/GLM-5.3', messages: [{ role: 'user', content: 'hi' }], stream: false,
        },
      })
      expect(response.status).toBe(404)
      expect(JSON.parse(response.body).error.message).toContain('你是不是想用 codearts/glm-5.3-flash')
    } finally {
      await gateway.close()
    }
  })

  it('流式：错误帧里同样带正确 code 与建议（流已发 200，状态码改不了）', async () => {
    const port = await freePort()
    const gateway = createOpenAiGateway({ llm: rejectingLlm(), env: ENV(port) })
    await gateway.start()
    try {
      const response = await call(port, '/v1/chat/completions', {
        method: 'POST', key: 'test-key', body: {
          model: 'codearts/GLM-5.3', messages: [{ role: 'user', content: 'hi' }], stream: true,
        },
      })
      expect(response.status).toBe(200)
      const frame = response.body.split('\n').find(line => line.startsWith('data: {'))
      const error = JSON.parse(frame!.slice(6)).error
      expect(error.code).toBe('model_not_found')
      expect(error.status).toBe(404)
      expect(error.message).toContain('你是不是想用 codearts/glm-5.3-flash')
    } finally {
      await gateway.close()
    }
  })

  it('⚠️ 目录里没有相近项时不给建议（不硬凑一个误导答案）', async () => {
    const port = await freePort()
    const gateway = createOpenAiGateway({ llm: rejectingLlm(), env: ENV(port) })
    await gateway.start()
    try {
      const response = await call(port, '/v1/chat/completions', {
        method: 'POST', key: 'test-key', body: {
          model: 'codearts/完全不相干的模型', messages: [{ role: 'user', content: 'hi' }], stream: false,
        },
      })
      expect(response.status).toBe(404)
      expect(JSON.parse(response.body).error.message).not.toContain('你是不是想用')
    } finally {
      await gateway.close()
    }
  })

  it('⚠️ 其它上游错误不受影响（不得被误翻译成 404）', async () => {
    const otherLlm = {
      ...llm,
      stream: () => (async function* () {
        yield {
          type: 'finish' as const,
          reason: { kind: 'error' as const, failure: { code: 'SERVER', message: 'upstream exploded' } },
        }
      })(),
    }
    const port = await freePort()
    const gateway = createOpenAiGateway({ llm: otherLlm, env: ENV(port) })
    await gateway.start()
    try {
      const response = await call(port, '/v1/chat/completions', {
        method: 'POST', key: 'test-key', body: {
          model: 'qoder/qfmodel', messages: [{ role: 'user', content: 'hi' }], stream: false,
        },
      })
      // 仍应是 502（可重试的故障），没有被误伤成 404。
      expect(response.status).toBe(502)
    } finally {
      await gateway.close()
    }
  })
})

/**
 * `/v1/responses`（OpenAI Responses API）。
 *
 * ⚠️ 两个端点**同时可用**（用户 2026-10-03 的决定）：不做「格式开关」，
 * 客户端用哪套协议由它自己请求的 URL 决定 —— 互斥开关只会让另一个协议的客户端
 * 在切换后突然失效。
 */
describe('Responses API 出口', () => {
  it('非流式：返回 response 对象；鉴权与模型路由与 Chat 路径同一套', async () => {
    const port = await freePort()
    const gateway = createOpenAiGateway({ llm, env: ENV(port) })
    await gateway.start()
    try {
      // 无 key ⇒ 401（同一个鉴权闸门）。
      expect((await call(port, '/v1/responses', {
        method: 'POST', body: { model: 'qoder/qfmodel', input: 'hello' },
      })).status).toBe(401)

      const result = await call(port, '/v1/responses', {
        method: 'POST', key: 'test-key', body: { model: 'qoder/qfmodel', input: 'hello' },
      })
      expect(result.status).toBe(200)
      const parsed = JSON.parse(result.body)
      expect(parsed.object).toBe('response')
      expect(parsed.status).toBe('completed')
      expect(parsed.model).toBe('qoder/qfmodel')
      expect(parsed.output[0].content[0].text).toBe('hello')
    } finally {
      await gateway.close()
    }
  })

  it('流式：给出 Responses 的事件序列，且**不**发 data: [DONE]', async () => {
    const port = await freePort()
    const gateway = createOpenAiGateway({ llm, env: ENV(port) })
    await gateway.start()
    try {
      const response = await call(port, '/v1/responses', {
        method: 'POST', key: 'test-key', body: { model: 'qoder/qfmodel', input: 'hello', stream: true },
      })
      expect(response.status).toBe(200)
      expect(response.body).toContain('event: response.created')
      expect(response.body).toContain('event: response.output_text.delta')
      expect(response.body).toContain('event: response.completed')
      expect(response.body).not.toContain('[DONE]')
    } finally {
      await gateway.close()
    }
  })

  it('max_output_tokens 同样经过 CodeArts 的输出预算钳制（两个端点共用同一份归一化）', async () => {
    const port = await freePort()
    let actualMaxTokens: number | undefined
    const captureLlm = {
      ...llm,
      resolveModelInfo: async () => ({ provider: 'codearts', id: 'GLM-5.2', name: 'GLM-5.2' }),
      stream: (options: { maxTokens?: number; signal?: AbortSignal }) => {
        actualMaxTokens = options.maxTokens
        return responseStream(options.signal)
      },
    }
    const gateway = createOpenAiGateway({ llm: captureLlm, env: ENV(port) })
    await gateway.start()
    try {
      const result = await call(port, '/v1/responses', {
        method: 'POST', key: 'test-key', body: {
          model: 'codearts/GLM-5.2', input: 'hello', max_output_tokens: 128000, stream: false,
        },
      })
      expect(result.status).toBe(200)
      // Chat 端实测 128000 会被上游拒绝，65536 可正常推理 —— 换了协议不能绕过钳制。
      expect(actualMaxTokens).toBe(65536)
    } finally {
      await gateway.close()
    }
  })

  it('⚠️ 语义会变的字段明确回 400（不静默忽略）', async () => {
    const port = await freePort()
    const gateway = createOpenAiGateway({ llm, env: ENV(port) })
    await gateway.start()
    try {
      const result = await call(port, '/v1/responses', {
        method: 'POST', key: 'test-key', body: {
          model: 'qoder/qfmodel', input: 'hello', previous_response_id: 'resp_1',
        },
      })
      expect(result.status).toBe(400)
      expect(JSON.parse(result.body).error.code).toBe('unsupported_parameter')
    } finally {
      await gateway.close()
    }
  })

  it('模型解析不了时同样回 404（不是会被重试的 502）', async () => {
    const port = await freePort()
    const gateway = createOpenAiGateway({
      llm: { ...llm, resolveModelInfo: async () => { throw new Error('unknown provider or model') } },
      env: ENV(port),
    })
    await gateway.start()
    try {
      const result = await call(port, '/v1/responses', {
        method: 'POST', key: 'test-key', body: { model: 'nosuch/nosuch', input: 'hello' },
      })
      expect(result.status).toBe(404)
      expect(JSON.parse(result.body).error.code).toBe('model_not_found')
    } finally {
      await gateway.close()
    }
  })

  /**
   * **真实报障回归**（2026-10-03）：Codex App 接网关后整轮对话失败
   * `tool type namespace is not supported（网关只提供 function 工具）`。
   * namespace 只是分组容器 ⇒ 摊平即可；表达不了的（custom / tool_search）
   * 只丢弃 + 记日志，**绝不能**让请求失败。
   */
  it('★ Codex 的 namespace / custom / tool_search 工具：回 200，子工具摊平后到达上游', async () => {
    const port = await freePort()
    let seenTools: unknown
    const captureLlm = {
      ...llm,
      stream: (options: { tools?: unknown; signal?: AbortSignal }) => {
        seenTools = options.tools
        return responseStream(options.signal)
      },
    }
    const gateway = createOpenAiGateway({ llm: captureLlm, env: ENV(port) })
    await gateway.start()
    try {
      const result = await call(port, '/v1/responses', {
        method: 'POST', key: 'test-key', body: {
          model: 'qoder/qfmodel',
          input: 'hello',
          tools: [
            { type: 'namespace', name: 'mcp__files__', tools: [{ type: 'function', name: 'read', parameters: {} }] },
            { type: 'custom', name: 'apply_patch' },
            { type: 'tool_search' },
          ],
        },
      })
      expect(result.status).toBe(200)
      expect(seenTools).toEqual([{ name: 'mcp__files____read', description: '', parameters: {} }])
    } finally {
      await gateway.close()
    }
  })
})

/**
 * 思考档位的**翻译层 + 可查询**（真实缺陷：CC Switch 的档位表与 provider 私有 id
 * 对不上，用户照着 DSH 界面上的名字填，得到 400 + 整轮不可用）。
 */
describe('OpenAI gateway 思考档位（翻译层与对照表）', () => {
  it('豆包两份目录与 Chat、Responses 实际下发的档位一致', async () => {
    const port = await freePort()
    const seen: Array<string | undefined> = []
    const row = { provider: 'doubao', id: 'person-qwen4-max', name: 'Qwen' }
    const model = 'doubao/person-qwen4-max'
    const efforts = ['3', '5', '6'].map(id => ({ id, name: id }))
    const gateway = createOpenAiGateway({
      env: ENV(port),
      llm: {
        listProviders: () => [{ id: row.provider }],
        listModels: async () => [row],
        resolveModelInfo: async () => ({ ...row, reasoning: { efforts } }),
        stream: options => {
          seen.push(options.reasoningEffort)
          return responseStream(options.signal)
        },
      },
    })
    await gateway.start()
    try {
      const auth = { key: 'test-key' }
      const models = JSON.parse((await call(port, '/v1/models', auth)).body)
      const table = JSON.parse((await call(port, '/v1/reasoning-efforts', auth)).body)
      expect(models.data[0].reasoning.openai_efforts).toEqual(['low', 'high', 'xhigh'])
      expect(table.data[0]).toMatchObject(models.data[0].reasoning)
      expect(table.data[0].resolutions).toContainEqual({ requested: 'max', outcome: 'mapped', applied: '6' })
      const chat = await call(port, '/v1/chat/completions', {
        ...auth, method: 'POST', body: { model, messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'high' },
      })
      expect(chat.status).toBe(200)
      for (const effort of ['max', '3']) {
        const result = await call(port, '/v1/responses', {
          ...auth, method: 'POST', body: { model, input: 'hi', reasoning: { effort } },
        })
        expect(result.status).toBe(200)
      }
      expect(seen).toEqual(['5', '6', '3'])
    } finally {
      await gateway.close()
    }
  })

  const TRAE = {
    listProviders: () => [{ id: 'trae' }],
    listModels: async () => [{ provider: 'trae', id: 'deepseek-v4.1-flash', name: 'Flash' }],
    resolveModelInfo: async () => ({
      provider: 'trae',
      id: 'deepseek-v4.1-flash',
      name: 'Flash',
      // issue #36：窗口只出现在 resolveModelInfo 的 context 里（listModels 被宿主重建）。
      context: { contextWindow: 1_048_576 },
      reasoning: {
        efforts: [
          { id: 'light', name: 'Light' },
          { id: 'high', name: 'High' },
          { id: 'extra_high', name: 'Extra High' },
        ],
        defaultEffort: 'high',
      },
    }),
    stream: (options: { signal?: AbortSignal }) => responseStream(options.signal),
  }

  it('★ 客户端填的是通用档位名、模型认的是私有 id：请求成功且下发的是私有 id', async () => {
    // CC Switch 里 TRAE 这一行现在填的是 `low, high, xhigh` —— 修好前这三个
    // 里有两个直接 400（整轮失败）。修好后应当照强度落到 light / high / extra_high。
    const port = await freePort()
    const seen: Array<string | undefined> = []
    const captureLlm = {
      ...TRAE,
      stream: (options: { reasoningEffort?: string; signal?: AbortSignal }) => {
        seen.push(options.reasoningEffort)
        return responseStream(options.signal)
      },
    }
    const gateway = createOpenAiGateway({ llm: captureLlm, env: ENV(port) })
    await gateway.start()
    try {
      for (const effort of ['low', 'high', 'xhigh']) {
        const result = await call(port, '/v1/responses', {
          method: 'POST', key: 'test-key', body: { model: 'trae/deepseek-v4.1-flash', input: 'hi', reasoning: { effort } },
        })
        expect(result.status, effort).toBe(200)
      }
      // `none` 则无处可去（TRAE 这模型没有关闭档）→ 不下发该参数，但请求仍然成功。
      const none = await call(port, '/v1/responses', {
        method: 'POST', key: 'test-key', body: { model: 'trae/deepseek-v4.1-flash', input: 'hi', reasoning: { effort: 'none' } },
      })
      expect(none.status).toBe(200)
      expect(seen).toEqual(['light', 'high', 'extra_high', undefined])
    } finally {
      await gateway.close()
    }
  })

  it('★ 完全不认识的档位名仍然 400（拼错不该被静默翻译），且报错带上可用档位', async () => {
    const port = await freePort()
    const gateway = createOpenAiGateway({ llm: { ...TRAE }, env: ENV(port) })
    await gateway.start()
    try {
      const result = await call(port, '/v1/responses', {
        method: 'POST', key: 'test-key', body: { model: 'trae/deepseek-v4.1-flash', input: 'hi', reasoning: { effort: 'banana' } },
      })
      expect(result.status).toBe(400)
      const parsed = JSON.parse(result.body)
      expect(parsed.error.code).toBe('unsupported_reasoning_effort')
      expect(parsed.error.message).toContain('light, high, extra_high')
    } finally {
      await gateway.close()
    }
  })

  it('/v1/models 带上档位视图（工具据此就能填对，不必猜）', async () => {
    const port = await freePort()
    const gateway = createOpenAiGateway({ llm: { ...TRAE }, env: ENV(port) })
    await gateway.start()
    try {
      const models = JSON.parse((await call(port, '/v1/models', { key: 'test-key' })).body)
      expect(models.data[0].context_window).toBe(1_048_576)
      expect(models.data[0].reasoning).toEqual({
        efforts: [
          { id: 'light', name: 'Light', canonical: 'low' },
          { id: 'high', name: 'High', canonical: 'high' },
          { id: 'extra_high', name: 'Extra High', canonical: 'xhigh' },
        ],
        default: 'high',
        openai_efforts: ['low', 'high', 'xhigh'],
      })
    } finally {
      await gateway.close()
    }
  })

  it('★ GET /v1/reasoning-efforts：给出「该填哪几个」与 8 个规范名逐一的结局', async () => {
    const port = await freePort()
    const gateway = createOpenAiGateway({ llm: { ...TRAE }, env: ENV(port) })
    await gateway.start()
    try {
      // 与其它端点同一套鉴权：地址栏直接打开会 401。
      expect((await call(port, '/v1/reasoning-efforts')).status).toBe(401)
      const body = JSON.parse((await call(port, '/v1/reasoning-efforts', { key: 'test-key' })).body)
      expect(body.canonical).toEqual(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'])
      expect(body.data).toHaveLength(1)
      expect(body.data[0].id).toBe('trae/deepseek-v4.1-flash')
      expect(body.data[0].openai_efforts).toEqual(['low', 'high', 'xhigh'])
      const resolution = (requested: string) => body.data[0].resolutions.find((row: { requested: string }) => row.requested === requested)
      expect(resolution('low')).toEqual({ requested: 'low', outcome: 'mapped', applied: 'light' })
      expect(resolution('high')).toEqual({ requested: 'high', outcome: 'exact', applied: 'high' })
      expect(resolution('xhigh')).toEqual({ requested: 'xhigh', outcome: 'mapped', applied: 'extra_high' })
      // TRAE 这模型没有关闭档 → 客户端要 none 时网关不下发该参数。
      expect(resolution('none')).toEqual({ requested: 'none', outcome: 'unexpressible' })
      expect(body.data[0].default).toBe('high')
    } finally {
      await gateway.close()
    }
  })

  it('未声明档位的模型也出现在对照表里（说明「网关不会下发档位」）', async () => {
    const port = await freePort()
    const gateway = createOpenAiGateway({
      llm: {
        ...TRAE,
        resolveModelInfo: async () => ({ provider: 'trae', id: 'deepseek-v4.1-flash', name: 'Flash' }),
      },
      env: ENV(port),
    })
    await gateway.start()
    try {
      const body = JSON.parse((await call(port, '/v1/reasoning-efforts', { key: 'test-key' })).body)
      expect(body.data[0]).toMatchObject({ id: 'trae/deepseek-v4.1-flash', efforts: [], openai_efforts: [] })
      // 8 个规范名全部标记为「不下发」（网关按模型默认走），而不是「无法表达」。
      expect(body.data[0].resolutions.every((row: { outcome: string }) => row.outcome === 'ignored')).toBe(true)
    } finally {
      await gateway.close()
    }
  })
})

/**
 * Issue IKKUBJ：请求体超限时网关曾销毁 socket，那条 413 永远发不出去 ——
 * 客户端只看到连接重置，把「请求过大」伪装成「网络故障」。
 *
 * ⚠️ 这些用例**必须走真实 HTTP 往返**：缺陷本身就在「响应能否写回 socket」这一层，
 * 直接单测 `readJson` 的 reject 是恒绿的（那条 reject 一直是对的，错的是它之后的
 * 那行销毁）。
 */
describe('请求体上限与超限行为（Issue IKKUBJ）', () => {
  /** 恰好 totalBytes 字节、且是合法 JSON 的请求体。 */
  function paddedBody(totalBytes: number): Buffer {
    const prefix = '{"model":"qoder/qfmodel","messages":[{"role":"user","content":"hi"}],"pad":"'
    const suffix = '"}'
    const pad = totalBytes - Buffer.byteLength(prefix) - Buffer.byteLength(suffix)
    if (pad < 0) throw new Error('totalBytes 太小，装不下 JSON 外壳')
    return Buffer.from(prefix + 'A'.repeat(pad) + suffix)
  }

  /**
   * 发原始字节。⚠️ 网关若在写出 413 之前销毁 socket，客户端这里收到的是
   * `ECONNRESET` 并 **reject** —— 用例因此变红，而不是悄悄拿到一个别的状态码。
   */
  function postBytes(port: number, path: string, payload: Buffer): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const req = request({
        host: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: {
          authorization: 'Bearer test-key',
          'content-type': 'application/json',
          'content-length': payload.length,
          connection: 'close',
        },
      }, (res) => {
        const chunks: Buffer[] = []
        res.on('data', chunk => chunks.push(Buffer.from(chunk)))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
      })
      req.on('error', reject)
      req.end(payload)
    })
  }

  const LIMIT = 4096

  it('★ 超限时回 413 + request_too_large，而不是把连接重置掉', async () => {
    const port = await freePort()
    const gateway = createOpenAiGateway({ llm, env: ENV(port), maxBodyBytes: LIMIT })
    await gateway.start()
    try {
      const response = await postBytes(port, '/v1/chat/completions', paddedBody(LIMIT + 1))
      expect(response.status).toBe(413)
      const error = JSON.parse(response.body).error
      expect(error.code).toBe('request_too_large')
      expect(error.type).toBe('invalid_request_error')
      // 排障时不必翻源码：上限值就在错误里。
      expect(error.message).toContain(String(LIMIT))
    } finally {
      await gateway.close()
    }
  })

  it('★ 超出上限很多倍（跨多个 TCP 分片）时同样拿得到 413', async () => {
    const port = await freePort()
    const gateway = createOpenAiGateway({ llm, env: ENV(port), maxBodyBytes: LIMIT })
    await gateway.start()
    try {
      // 128 倍：`size` 要跨多个 `data` 事件累加才判得出超限（单分片就超限是另一条路径）。
      //
      // ⚠️ 本用例**不**锁「超限后是否排空」：把排空换成 `request.pause()` 实测仍然通过
      // —— 413 已经写进发送缓冲区，客户端收到后就停止发送了。排空省的是服务端在响应
      // 之后继续读走垃圾数据的开销，不是可观测行为，故不为它编一条恒绿的守卫。
      const response = await postBytes(port, '/v1/chat/completions', paddedBody(LIMIT * 128))
      expect(response.status).toBe(413)
      expect(JSON.parse(response.body).error.code).toBe('request_too_large')
    } finally {
      await gateway.close()
    }
  })


  /**
   * ★★ **确定性守卫**：413 必须在 `request` 的 `end` 之后才写出（2026-12-13 评审 #194）。
   *
   * ## 为什么必须有这一条
   *
   * 上面那条「超出上限很多倍」是**概率性**守卫：把 `readJson` 改回「中途 reject」
   * 后跑 40 次只红 1 次（实测 39 绿 1 红，失败原文 `read ECONNRESET`）。
   * 概率 2.5~7.5%/次 ⇒ **它绿着不代表修复在**，CI 上很容易漏。
   *
   * ## 判据为什么是「顺序」而不是「结果」
   *
   * 竞态的本质是：服务端在**读到 end 之前**写响应，与对端的 FIN 抢跑。
   * ⇒ 直接断言顺序即可，与内核时序、机器负载无关。
   *
   * 这里用 `createOpenAiGateway` 的 `logger` 之外的可观测点：`ServerResponse.writeHead`
   * 被调用的时刻，与 `IncomingMessage` 的 `end` 事件时刻做比较。两者都在同一进程，
   * 用序号而非墙钟，避免时钟精度问题。
   */
  it('★★ 413 的写出必须晚于服务端 request 的 end 或读取 deadline（确定性，非概率）', async () => {
    const http = await import('node:http')
    const order: string[] = []
    const originalWriteHead = http.ServerResponse.prototype.writeHead
    const originalServerEmit = http.Server.prototype.emit
    const originalSetTimeout = globalThis.setTimeout
    // 本用例请求会很快发完；用一个绝不会在完成前到点的 deadline，
    // 只为能确定性识别「deadline 路径」（区别于「读完才写」）。
    const DEADLINE_MS = 20_000

    // ① 只监听**服务端 request 实例**的 end。
    //    ⚠️ 不能 patch IncomingMessage.prototype.emit（评审 #194）：客户端响应
    //    也是 IncomingMessage，`indexOf('request:end')` 会把客户端那次也数进去
    //    （实测出现两个 request:end）。这里从 http.Server 的 'request' 事件里
    //    拿到服务端 req 引用，只给这一个实例挂 once('end')。
    http.Server.prototype.emit = function patchedServerEmit (
      this: import('node:http').Server,
      event: string | symbol,
      ...rest: unknown[]
    ) {
      if (event === 'request') {
        const serverRequest = rest[0] as import('node:http').IncomingMessage
        serverRequest.once('end', () => order.push('server-request:end'))
      }
      return (originalServerEmit as (...args: unknown[]) => unknown).apply(this, [event, ...rest])
    } as typeof originalServerEmit

    // ② 只在状态码是 413 时记录写出时刻；其余 writeHead 不记（避免 200 噪声）。
    http.ServerResponse.prototype.writeHead = function patchedWriteHead (
      this: import('node:http').ServerResponse,
      statusCode: number,
      ...rest: unknown[]
    ) {
      if (statusCode === 413) order.push('writeHead:413')
      return (originalWriteHead as (...args: unknown[]) => unknown).apply(this, [statusCode, ...rest])
    } as typeof originalWriteHead

    // ③ readJson 用 setTimeout(…, deadlineMs) 设总时长 deadline；包一层只在延迟
    //    恰为该常量时记录，从而能判断「writeHead 是否晚于 deadline」。
    globalThis.setTimeout = function patchedSetTimeout (
      callback: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) {
      if (delay === DEADLINE_MS) {
        return originalSetTimeout(() => {
          order.push('deadline:reached')
          callback(...args)
        }, delay, ...args)
      }
      return originalSetTimeout(callback, delay, ...args)
    } as typeof setTimeout

    const port = await freePort()
    const gateway = createOpenAiGateway({
      llm,
      env: ENV(port),
      maxBodyBytes: LIMIT,
      bodyReadDeadlineMs: DEADLINE_MS,
    })
    try {
      await gateway.start()
      const response = await postBytes(port, '/v1/chat/completions', paddedBody(LIMIT * 128))
      expect(response.status).toBe(413)
      expect(JSON.parse(response.body).error.code).toBe('request_too_large')
      const endAt = order.indexOf('server-request:end')
      const deadlineAt = order.indexOf('deadline:reached')
      const writeAt = order.indexOf('writeHead:413')
      expect(writeAt, '未观测到 413 的写出').toBeGreaterThanOrEqual(0)
      // 两条合法路径：正常发完 ⇒ 写完晚于 end；客户端不发完 ⇒ 晚于 deadline。
      // ⚠️ 仍然禁止「正常发完时中途写」：把 readJson 改回中途 reject 时两者都不满足。
      const afterEnd = endAt >= 0 && writeAt > endAt
      const afterDeadline = deadlineAt >= 0 && writeAt > deadlineAt
      expect(
        afterEnd || afterDeadline,
        `413 只能在服务端 request 的 end 之后或读取 deadline 之后写出`
        + `（实际顺序: ${order.join(' -> ')}）—— `
        + '中途写出会与对端 FIN 抢跑，客户端收到 ECONNRESET',
      ).toBe(true)
    } finally {
      await gateway.close()
      http.ServerResponse.prototype.writeHead = originalWriteHead
      http.Server.prototype.emit = originalServerEmit
      globalThis.setTimeout = originalSetTimeout
    }
  })

  /**
   * ★★ **超限 + 客户端不发完**：读取 deadline 到点仍要回 413（评审 #194 第四版）。
   *
   * 旧行为：`tooLarge` 只等 `request` 的 `end` 才 reject ⇒ 客户端始终不发完时
   * 永远等不到，最长挂到 Node 默认 `requestTimeout`（300s）后静默断链；
   * 而更早的实现此时是**立刻** 413。
   */
  it('★★ 超限但客户端不发完：读取 deadline 到点仍回 413', async () => {
    const http = await import('node:http')
    const DEADLINE_MS = 200
    const port = await freePort()
    const gateway = createOpenAiGateway({
      llm,
      env: ENV(port),
      maxBodyBytes: LIMIT,
      bodyReadDeadlineMs: DEADLINE_MS,
    })
    await gateway.start()
    let req: import('node:http').ClientRequest | undefined
    try {
      const payload = paddedBody(LIMIT * 2)
      const response = await new Promise<{ status: number, body: string }>((resolve, reject) => {
        req = request({
          host: '127.0.0.1',
          port,
          path: '/v1/chat/completions',
          method: 'POST',
          headers: {
            authorization: 'Bearer test-key',
            'content-type': 'application/json',
            // 声明远超上限的长度，但只写一部分且**绝不调用 end()** ⇒ 服务端永远等不到 end。
            'content-length': String(LIMIT * 64),
            connection: 'close',
          },
        }, (res) => {
          const chunks: Buffer[] = []
          res.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
        })
        req.on('error', reject)
        req.write(payload)
      })
      expect(response.status).toBe(413)
      expect(JSON.parse(response.body).error.code).toBe('request_too_large')
    } finally {
      req?.destroy()
      await gateway.close()
    }
  })

  it('恰好等于上限时放行（判据是 > 而不是 >=）', async () => {
    const port = await freePort()
    const gateway = createOpenAiGateway({ llm, env: ENV(port), maxBodyBytes: LIMIT })
    await gateway.start()
    try {
      const response = await postBytes(port, '/v1/chat/completions', paddedBody(LIMIT))
      expect(response.status).toBe(200)
      expect(JSON.parse(response.body).choices[0].message.content).toBe('hello')
    } finally {
      await gateway.close()
    }
  })

  it('⚠️ /v1/responses 共用同一上限（只给一个端点接上限是同类缺陷）', async () => {
    const port = await freePort()
    const gateway = createOpenAiGateway({ llm, env: ENV(port), maxBodyBytes: LIMIT })
    await gateway.start()
    try {
      const response = await postBytes(port, '/v1/responses', paddedBody(LIMIT + 1))
      expect(response.status).toBe(413)
      expect(JSON.parse(response.body).error.code).toBe('request_too_large')
    } finally {
      await gateway.close()
    }
  })

  it('★ keep-alive 窗口覆盖「人读着回复、隔几分钟再追问」（不能是 Node 默认的 5 秒）', async () => {
    const port = await freePort()
    const gateway = createOpenAiGateway({ llm, env: ENV(port) })
    await gateway.start()
    try {
      const header = await new Promise<string>((resolve, reject) => {
        const req = request({
          host: '127.0.0.1', port, path: '/v1/models', method: 'GET',
          headers: { authorization: 'Bearer test-key' },
        }, (res) => {
          res.resume()
          res.on('end', () => resolve(String(res.headers['keep-alive'] ?? '')))
        })
        req.on('error', reject)
        req.end()
      })
      // Node 会把 `server.keepAliveTimeout` 如实写进响应头 —— 外部可观测，
      // 且不设就是 `timeout=5`。
      expect(header).toContain('timeout=120')
    } finally {
      await gateway.close()
    }
  })

  it('★ 上限容得下自家图片声明所能产生的请求体（否则那条声明永不可达）', () => {
    // JSON 里的图片是 base64：每 3 字节原始数据占 4 字节。
    const base64Bytes = (raw: number) => Math.ceil(raw / 3) * 4
    expect(BODY_LIMIT).toBeGreaterThanOrEqual(base64Bytes(DEFAULT_IMAGE_LIMITS.maxMessageImageBytes))
    // 单张声明也必须在门内：图片从来不独占请求体，还要与文本、tools 共处。
    expect(BODY_LIMIT).toBeGreaterThan(base64Bytes(DEFAULT_IMAGE_LIMITS.maxImageBytes))
  })
})


function msStream(chunks: readonly StreamChunk[], onClose?: () => void): AsyncIterable<StreamChunk> {
  return (async function* () {
    try {
      for (const chunk of chunks) yield chunk
    } finally {
      onClose?.()
    }
  })()
}

const msText = (text: string): StreamChunk => ({ type: 'text-delta', index: 0, text })
const msFinishError = (failure: Record<string, unknown>): StreamChunk => ({
  type: 'finish',
  reason: { kind: 'error', failure } as never,
})

describe('魔搭流式预读 primeModelscopeStream（首帧守卫）', () => {
  it('空流：502 empty_response，type=server_error', async () => {
    await expect(primeModelscopeStream(msStream([]))).rejects.toMatchObject({
      status: 502, type: 'server_error', code: 'empty_response',
    })
  })

  it('首帧 finish(error) 透传 message/code，type 恒为 server_error，并收尾底层迭代器', async () => {
    let closed = 0
    const stream = msStream([msFinishError({ message: 'rate limited', code: 'QUOTA_EXCEEDED', status: 429 })], () => { closed++ })
    await expect(primeModelscopeStream(stream)).rejects.toMatchObject({
      message: 'rate limited', code: 'QUOTA_EXCEEDED', status: 429, type: 'server_error',
    })
    expect(closed).toBe(1)
  })

  it('首帧 finish(error) 的上游 status 统一归一：非法/非 4xx-5xx → 502，401/403 → 502', async () => {
    const cases: readonly (readonly [unknown, number])[] = [
      [undefined, 502], [200, 502], [110, 502], [401, 502], [403, 502], [99, 502], [600, 502],
      [400, 400], [422, 422], [429, 429], [500, 500], [503, 503], [599, 599],
    ]
    for (const [upstream, expected] of cases) {
      const failure = { message: 'm', code: 'upstream_custom', ...upstream === undefined ? {} : { status: upstream } }
      await expect(primeModelscopeStream(msStream([msFinishError(failure)]))).rejects.toMatchObject({
        message: 'm', code: 'upstream_custom', status: expected, type: 'server_error',
      })
    }
  })

  it('首帧 finish(aborted) 同样在发 SSE 头之前抛错，并收尾底层迭代器', async () => {
    let closed = 0
    const aborted = { type: 'finish', reason: { kind: 'aborted', failure: { message: 'stopped', code: 'ABORTED' } } } as StreamChunk
    await expect(primeModelscopeStream(msStream([aborted], () => { closed++ }))).rejects.toMatchObject({
      message: 'stopped', code: 'ABORTED', status: 502, type: 'server_error',
    })
    expect(closed).toBe(1)
  })

  it('多帧按原顺序逐帧只产出一次，读完收尾一次', async () => {
    let closed = 0
    const chunks: StreamChunk[] = [msText('first'), msText('second'), msText('third'), { type: 'finish', reason: { kind: 'stop' } }]
    const out: StreamChunk[] = []
    for await (const chunk of await primeModelscopeStream(msStream(chunks, () => { closed++ }))) out.push(chunk)
    expect(out).toHaveLength(chunks.length)
    out.forEach((chunk, i) => expect(chunk).toBe(chunks[i]))
    expect(closed).toBe(1)
  })

  it('消费方提前 break 会回到底层 iterator.return', async () => {
    let closed = 0
    const primed = await primeModelscopeStream(msStream([msText('a'), msText('b'), msText('c')], () => { closed++ }))
    const seen: StreamChunk[] = []
    for await (const chunk of primed) {
      seen.push(chunk)
      if (seen.length === 2) break
    }
    expect(seen).toHaveLength(2)
    expect(closed).toBe(1)
  })

  it('首帧之后的错误帧原样交给下游 SSE（预读只拦首帧前/首帧即终态的失败）', async () => {
    const chunks: StreamChunk[] = [msText('first'), msFinishError({ message: 'late failure', code: 'QUOTA_EXCEEDED', status: 429 })]
    const out: StreamChunk[] = []
    for await (const chunk of await primeModelscopeStream(msStream(chunks))) out.push(chunk)
    expect(out).toHaveLength(2)
    out.forEach((chunk, i) => expect(chunk).toBe(chunks[i]))
  })
})

describe('魔搭流式入口的预读守卫（HTTP 行为）', () => {
  async function withModelscopeGateway(
    stream: (options: { model: string }) => AsyncIterable<StreamChunk>,
    run: (port: number) => Promise<void>,
  ): Promise<void> {
    const port = await freePort()
    const gateway = createOpenAiGateway({ env: ENV(port), llm: {
      listProviders: () => [{ id: 'modelscope' }],
      listModels: async () => [],
      resolveModelInfo: async () => ({}),
      stream: options => stream(options),
    } })
    await gateway.start()
    try { await run(port) } finally { await gateway.close() }
  }
  const paths = ['/v1/chat/completions', '/v1/responses'] as const
  const bodyFor = (path: string, model: string) => ({
    model: 'modelscope/' + model, stream: true,
    ...path === '/v1/responses' ? { input: 'hello' } : { messages: [{ role: 'user', content: 'hello' }] },
  })
  const post = (port: number, path: string, model: string) => call(port, path, {
    method: 'POST', key: 'test-key', body: bodyFor(path, model),
  })

  it('空流在 chat 与 responses 两个入口都返回 502 empty_response', async () => {
    await withModelscopeGateway(async function* () { /* 空流 */ }, async (port) => {
      for (const path of paths) {
        const result = await post(port, path, 'Org/Empty')
        expect(result.status, result.body).toBe(502)
        expect(JSON.parse(result.body).error).toMatchObject({ code: 'empty_response', type: 'server_error' })
      }
    })
  })

  it('首帧即错误：缺 status → 502、status 200 → 502、401/403 → 502，code 与 type 正确', async () => {
    const failureOf = (model: string): Record<string, unknown> => {
      if (model === 'Org/NoStatus') return { message: 'no status', code: 'CUSTOM_CODE' }
      if (model === 'Org/Status200') return { message: 'weird 200', code: 'CUSTOM_CODE', status: 200 }
      if (model === 'Org/Status401') return { message: 'bad key', code: 'AUTH', status: 401 }
      return { message: 'bad key', code: 'AUTH', status: 403 }
    }
    await withModelscopeGateway(async function* (options) {
      yield msFinishError(failureOf(options.model))
    }, async (port) => {
      for (const path of paths) {
        for (const model of ['Org/NoStatus', 'Org/Status200', 'Org/Status401', 'Org/Status403']) {
          const result = await post(port, path, model)
          expect(result.status, result.body).toBe(502)
          const error = JSON.parse(result.body).error
          expect(error.type).toBe('server_error')
          expect(error.code).toBe(model === 'Org/NoStatus' || model === 'Org/Status200' ? 'CUSTOM_CODE' : 'AUTH')
        }
      }
    })
  })

  it('正常多帧：两个入口每个 delta 恰好出现一次（不丢不重）', async () => {
    await withModelscopeGateway(async function* () {
      yield msText('first')
      yield msText('second')
      yield { type: 'finish', reason: { kind: 'stop' } }
    }, async (port) => {
      for (const path of paths) {
        const result = await post(port, path, 'Org/Multi')
        expect(result.status, result.body).toBe(200)
        // 只数真正的文本增量帧：responses 的 done/completed 事件会带回全文（正常协议行为）。
        const delta = (text: string) => path === '/v1/responses' ? `"delta":"${text}"` : `"content":"${text}"`
        expect(result.body.split(delta('first')).length - 1, result.body).toBe(1)
        expect(result.body.split(delta('second')).length - 1, result.body).toBe(1)
        expect(result.body.indexOf(delta('first'))).toBeLessThan(result.body.indexOf(delta('second')))
      }
    })
  })

  it('首帧已输出后发生错误仍走 SSE（HTTP 200 + 错误事件），不退回 JSON', async () => {
    await withModelscopeGateway(async function* () {
      yield msText('first')
      yield msFinishError({ message: 'late failure', code: 'QUOTA_EXCEEDED', status: 429 })
    }, async (port) => {
      for (const path of paths) {
        const result = await post(port, path, 'Org/Late')
        expect(result.status, result.body).toBe(200)
        expect(result.body).toContain('first')
        expect(result.body).toContain('late failure')
        if (path === '/v1/responses') expect(result.body).toContain('response.failed')
        else expect(result.body).toContain('data: [DONE]')
      }
    })
  })
})
