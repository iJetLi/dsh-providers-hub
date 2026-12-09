/**
 * QuWork 适配器与网页登录读取逻辑的单测（全部离线）。
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  QurworkAdapter,
  classifyQurworkResponse,
  qurworkRetryAfterMs,
  type QurworkAdapterOptions,
} from '../../src/qurwork-adapter.js'
import { QURWORK } from '../../src/qurwork-product.js'
import {
  QURWORK_SESSION_EXPRESSION,
  createChromiumQurworkLogin,
  readQurworkSessionViaCdp,
  type QurworkLoginSession,
} from '../../src/qurwork-browser-login.js'

function adapter(): QurworkAdapter {
  return new QurworkAdapter({
    slots: async () => [{ id: 'qurwork-1', credential: { llm_token: 'sk-test' } }],
    product: QURWORK,
  })
}

describe('QurworkAdapter 目录', () => {
  it('无远端目录时回退内置兜底表（含 DeepSeek 与思考档位）', async () => {
    const models = await adapter().listModels('qurwork')
    const ids = models.map((m) => m.id)
    expect(ids).toContain('deepseek-flash')
    expect(ids).toContain('glm-5.2')
    const deepseek = models.find((m) => m.id === 'deepseek-flash')
    expect(deepseek?.inputModalities).toEqual(['text', 'image'])
    // ⚠️ `listModels` 的 `contextWindow` 是**附加字段**（不在宿主契约里）；
    //    `resolveModel` 才把它投影成 `context.contextWindow` 并声明思考档位。
    expect((deepseek as { contextWindow?: number } | undefined)?.contextWindow).toBe(1_000_000)
    const resolved = await adapter().resolveModel('qurwork', 'deepseek-flash')
    expect(resolved.context).toEqual({ contextWindow: 1_000_000 })
    expect(resolved.reasoning?.efforts.map((e) => String(e.id))).toEqual(['off', 'low', 'high', 'max'])
  })

  it('listAllModels 同步返回全量目录（黑名单 UI 的数据源）', () => {
    const all = adapter().listAllModels()
    expect(all.length).toBeGreaterThan(5)
    expect(all.every((m) => typeof m.id === 'string' && m.id.length > 0)).toBe(true)
  })

  it('resolveModel 未知模型不编造窗口', async () => {
    const resolved = await adapter().resolveModel('qurwork', 'unknown-model')
    expect(resolved.context).toBeUndefined()
    expect(resolved.reasoning).toBeUndefined()
    expect(resolved.inputModalities).toEqual(['text'])
  })
})

describe('QurworkAdapter 错误分类', () => {
  it('401/403 归认证、402 归额度、429 归限流', () => {
    expect(classifyQurworkResponse(401, 'bad key').kind).toBe('auth')
    expect(classifyQurworkResponse(403, 'forbidden').kind).toBe('auth')
    expect(classifyQurworkResponse(402, 'no quota').kind).toBe('quota')
    expect(classifyQurworkResponse(429, 'slow down').kind).toBe('rate_limit')
  })

  it('上下文超限必须是独立类别（不能落进 invalid_request）', () => {
    expect(classifyQurworkResponse(400, 'maximum context length is 1000000 tokens').kind).toBe('context_window')
    expect(classifyQurworkResponse(400, '上下文长度超出限制').kind).toBe('context_window')
    expect(classifyQurworkResponse(400, 'invalid tools').kind).toBe('invalid_request')
  })

  it('限流冷却优先用服务端 retry-after，且额度类对齐次日零点', () => {
    expect(qurworkRetryAfterMs('rate_limit', 5_000, 1)).toBe(5_000)
    expect(qurworkRetryAfterMs('rate_limit', undefined, 1)).toBe(60_000)
    expect(qurworkRetryAfterMs('quota', undefined, 1, Date.UTC(2026, 0, 1, 16, 0, 0))).toBeGreaterThan(0)
  })
})

describe('QuWork 网页登录读取', () => {
  const sessionJson = JSON.stringify({
    version: 2,
    session: { accessToken: 'jwt', expiresAt: 1, llmToken: 'sk-ok', user: { id: 1 } },
  })

  it('通过 CDP Target.attachToTarget + Runtime.evaluate 读 quwork-chat-auth', async () => {
    const send = vi.fn(async (method: string) => {
      if (method === 'Target.getTargets') {
        return { targetInfos: [{ type: 'page', url: 'https://quwork.cn/chat/login', targetId: 't1' }] }
      }
      if (method === 'Target.attachToTarget') return { sessionId: 's1' }
      if (method === 'Runtime.evaluate') return { result: { value: sessionJson } }
      return {}
    })
    const session = await readQurworkSessionViaCdp({ cdp: { send } })
    expect(session?.llmToken).toBe('sk-ok')
    expect(send).toHaveBeenCalledWith('Runtime.evaluate', expect.objectContaining({
      expression: QURWORK_SESSION_EXPRESSION,
      returnByValue: true,
    }), expect.any(Number), 's1')
  })

  it('页面还没出现 / 表达式返回空串 ⇒ undefined（未完成态，不抛）', async () => {
    const noTarget = await readQurworkSessionViaCdp({
      cdp: { send: async () => ({ targetInfos: [] }) },
    })
    expect(noTarget).toBeUndefined()
    const empty = await readQurworkSessionViaCdp({
      cdp: {
        send: async (method: string) => {
          if (method === 'Target.getTargets') {
            return { targetInfos: [{ type: 'page', url: 'https://quwork.cn/chat/', targetId: 't1' }] }
          }
          if (method === 'Target.attachToTarget') return { sessionId: 's1' }
          return { result: { value: '' } }
        },
      },
    })
    expect(empty).toBeUndefined()
  })

  it('waitForLogin 轮询到 llmToken 后返回会话并收窗', async () => {
    let reads = 0
    const fakeSession: QurworkLoginSession = {
      cdp: undefined,
      exited: false,
      start: async () => {},
      dispose: () => {},
      userDataDir: undefined,
    }
    const login = await createChromiumQurworkLogin({
      executablePath: 'C:/fake/chrome.exe',
      sessionFactory: async () => fakeSession,
      pollIntervalMs: 1,
      sleep: async () => {},
      now: (() => {
        let t = 0
        return () => (t += 10)
      })(),
      readSession: async () => {
        reads += 1
        return reads < 3 ? undefined : { accessToken: 'jwt', llmToken: 'sk-late' }
      },
    })
    const session = await login.waitForLogin(10_000)
    expect(session?.llmToken).toBe('sk-late')
    expect(reads).toBe(3)
    login.close()
  })
})

describe('QurworkAdapter 轮换：类别 → 动作（逐格）', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function streamOptions(): never {
    return {
      provider: 'qurwork',
      model: 'deepseek-flash',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    } as never
  }

  async function drain(stream: AsyncIterable<unknown>): Promise<void> {
    for await (const _chunk of stream) { /* 消费 */ }
  }

  function twoSlotAdapter(overrides: Partial<QurworkAdapterOptions> = {}): QurworkAdapter {
    return new QurworkAdapter({
      slots: async () => [
        { id: 'qurwork-1', credential: { llm_token: 'sk-1' } },
        { id: 'qurwork-2', credential: { llm_token: 'sk-2' } },
      ],
      product: QURWORK,
      ...overrides,
    })
  }

  /** 装一个按 Bearer token 记账的 fetch 替身。 */
  function installFetch(
    make: (token: string, call: number) => Response | Promise<Response>,
  ): string[] {
    const tokens: string[] = []
    vi.stubGlobal('fetch', async (_input: string | URL | Request, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>
      const token = String(headers.Authorization ?? '').replace(/^Bearer\s+/u, '')
      tokens.push(token)
      return await make(token, tokens.length)
    })
    return tokens
  }

  function limitedRecorder(): Array<{ slotId: string; modelId: string; resetAtMs: number }> {
    return []
  }

  it.each([401, 403])('%i 认证失败：只换号，不写模型限流', async (status) => {
    const tokens = installFetch(() => new Response('bad key', { status }))
    const limited = limitedRecorder()
    const warn = vi.fn()
    const adapter = twoSlotAdapter({
      markLimited: async (slotId, modelId, resetAtMs) => { limited.push({ slotId, modelId, resetAtMs }) },
      warn,
    })
    await expect(drain(adapter.stream(streamOptions()))).rejects.toMatchObject({ code: 'AUTH' })
    expect(tokens).toEqual(['sk-1', 'sk-2'])
    expect(limited).toEqual([])
    // 认证类不得落进「server/transport」分支（那条会 warn，且同样不写冷却）。
    expect(warn).not.toHaveBeenCalled()
  })

  it.each([429, 402])('%i 限流/额度：换号并写模型冷却', async (status) => {
    const before = Date.now()
    const tokens = installFetch(() => new Response('limited', {
      status,
      ...(status === 429 ? { headers: { 'retry-after': '7' } } : {}),
    }))
    const limited = limitedRecorder()
    const adapter = twoSlotAdapter({
      markLimited: async (slotId, modelId, resetAtMs) => { limited.push({ slotId, modelId, resetAtMs }) },
    })
    await expect(drain(adapter.stream(streamOptions()))).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' })
    expect(tokens).toEqual(['sk-1', 'sk-2'])
    expect(limited.map((entry) => entry.slotId)).toEqual(['qurwork-1', 'qurwork-2'])
    expect(limited.every((entry) => entry.modelId === 'deepseek-flash')).toBe(true)
    if (status === 429) {
      expect(limited[0]?.resetAtMs).toBeGreaterThanOrEqual(before + 6_000)
      expect(limited[0]?.resetAtMs).toBeLessThanOrEqual(before + 8_000)
    } else {
      expect(limited[0]?.resetAtMs).toBeGreaterThan(before)
    }
  })

  it('400 参数错误：不换号、不写冷却', async () => {
    const tokens = installFetch(() => new Response('invalid tools', { status: 400 }))
    const limited = limitedRecorder()
    const adapter = twoSlotAdapter({
      markLimited: async (slotId, modelId, resetAtMs) => { limited.push({ slotId, modelId, resetAtMs }) },
    })
    await expect(drain(adapter.stream(streamOptions()))).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    expect(tokens).toEqual(['sk-1'])
    expect(limited).toEqual([])
  })

  it('400 上下文超限：不换号、不写冷却', async () => {
    const tokens = installFetch(
      () => new Response('maximum context length is 1000000 tokens', { status: 400 }),
    )
    const limited = limitedRecorder()
    const adapter = twoSlotAdapter({
      markLimited: async (slotId, modelId, resetAtMs) => { limited.push({ slotId, modelId, resetAtMs }) },
    })
    await expect(drain(adapter.stream(streamOptions()))).rejects.toThrow(/上下文超出模型窗口/u)
    expect(tokens).toEqual(['sk-1'])
    expect(limited).toEqual([])
  })

  it('5xx：换号但不写冷却', async () => {
    const tokens = installFetch(() => new Response('boom', { status: 503 }))
    const limited = limitedRecorder()
    const adapter = twoSlotAdapter({
      markLimited: async (slotId, modelId, resetAtMs) => { limited.push({ slotId, modelId, resetAtMs }) },
    })
    await expect(drain(adapter.stream(streamOptions()))).rejects.toMatchObject({ code: 'SERVER' })
    expect(tokens).toEqual(['sk-1', 'sk-2'])
    expect(limited).toEqual([])
  })

  it('传输失败：换号但不写冷却', async () => {
    const tokens = installFetch(() => { throw new Error('network down') })
    const limited = limitedRecorder()
    const adapter = twoSlotAdapter({
      markLimited: async (slotId, modelId, resetAtMs) => { limited.push({ slotId, modelId, resetAtMs }) },
    })
    await expect(drain(adapter.stream(streamOptions()))).rejects.toThrow('network down')
    expect(tokens).toEqual(['sk-1', 'sk-2'])
    expect(limited).toEqual([])
  })

  it('★★ 对话请求头：Content-Type 必须是 application/json，Accept 才是事件流', async () => {
    let captured: Record<string, string> = {}
    vi.stubGlobal('fetch', async (_input: string | URL | Request, init?: RequestInit) => {
      captured = (init?.headers ?? {}) as Record<string, string>
      return new Response('data: [DONE]\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    })

    await drain(twoSlotAdapter().stream(streamOptions()))

    // HTTP 头名大小写不敏感，两个写法都接受。
    const header = (name: string): string | undefined =>
      captured[name] ?? captured[name.toLowerCase()] ?? captured[name.toUpperCase()]
    expect(header('Content-Type')).toBe('application/json')
    expect(header('Accept')).toBe('text/event-stream')
  })
})
