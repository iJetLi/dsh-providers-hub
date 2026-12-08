/**
 * QuWork 适配器与网页登录读取逻辑的单测（全部离线）。
 */

import { describe, expect, it, vi } from 'vitest'

import { QurworkAdapter, classifyQurworkResponse, qurworkRetryAfterMs } from '../../src/qurwork-adapter.js'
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
