/**
 * HTTP 403 JSON `access_rejected`（端点级拒绝）的分类与快速失败守卫（GitHub issue #292）。
 *
 * 真机事实：`llm_utils_chat` 返回 HTTP 403 + `application/json`
 * `{"code":4011,"message":"access_rejected [U002]"}`（48 字节，非 SSE）。
 * 旧链路把它当 `soft-rate`：先 refresh 重发一次、再按 `TRAE_MAX_ROTATE` 换号、
 * 写 60s `modelRateLimits` 冷却，最后抛 `AUTH`（被宿主 UI 吞成「API 密钥无效」）。
 *
 * 全部使用注入 fetch 桩，不发真实网络请求；判据全部落在可观测行为与返回值上。
 */

import { describe, expect, it, vi } from 'vitest'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { TraeAdapter } from '../../src/trae-adapter.js'
import { TRAE } from '../../src/trae-product.js'
import { classifyTraeError, isTraeEndpointRejection, shouldRotateTraeAccount } from '../../src/trae-errors.js'
import { traeCooldownFor } from '../../src/trae-cooldown-table.js'
import { classifyRateLimitFailure } from '../../src/rate-limit-resume.js'
import { normalizeUpstreamFailure, looksLikeMissingModel } from '../../src/openai-gateway/model-errors.js'
import { failureToOpenAiError } from '../../src/openai-gateway/stream.js'

const U002_BODY = '{"code":4011,"message":"access_rejected [U002]"}'

function makeCredential(accessToken = 'AT-1') {
  return {
    access_token: accessToken,
    refresh_token: 'RT',
    expires_at: String(Date.now() + 7_200_000),
    uid: '63138061881770',
    nickname: '测试账号',
    machine_id: 'a'.repeat(32),
    device_id: 'c'.repeat(32),
  }
}

function soloSse(...events: Array<[string, unknown]>): string {
  return events.map(([name, data]) => `event:${name}\ndata:${JSON.stringify(data)}\n\n`).join('')
}

function sseResponse(body: string): Response {
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

const BASIC_OPTIONS = {
  model: 'deepseek-v4.1-flash-1214',
  messages: [{ role: 'user', content: '你好' }],
} as unknown as GenerateOptions

async function drain(adapter: TraeAdapter, options: GenerateOptions = BASIC_OPTIONS): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of adapter.stream(options)) chunks.push(chunk)
  return chunks
}

interface MakeHarnessOptions {
  responses: Array<Response | (() => Response | Promise<Response>)>
  withPool?: boolean
  withModelAccess?: boolean
}

function makeHarness(options: MakeHarnessOptions) {
  const queue = [...options.responses]
  const fetcher = vi.fn(async (_url: string, _init?: RequestInit) => {
    const next = queue.shift()
    if (next === undefined) throw new Error('unexpected extra fetch call')
    return typeof next === 'function' ? await next() : next
  })
  const refresh = vi.fn(async () => {})
  const pool = {
    findAccountIdByCredential: vi.fn(async () => 'trae-acc-1'),
    updateModelRateLimit: vi.fn(async () => {}),
    getAvailableAccount: vi.fn(async () => ({
      entry: { id: 'trae-acc-2', credentialRef: 'TRAE_ACCOUNT_2' },
      credential: makeCredential('AT-2'),
    })),
    disabledModelsFor: () => new Set<string>(),
  }
  const modelAccess = {
    excluded: () => [] as string[],
    reject: vi.fn(),
    isBlocked: () => false,
  }
  const adapter = new TraeAdapter({
    credentialRef: 'TRAE_ACCESS_TOKEN' as never,
    resolveCredential: async () => makeCredential('AT-1'),
    refresh,
    fetchImpl: fetcher as unknown as typeof fetch,
    product: TRAE,
    ...(options.withPool ? { accountPool: pool as never } : {}),
    ...(options.withModelAccess ? { modelAccess: modelAccess as never } : {}),
  })
  return { adapter, fetcher, refresh, pool, modelAccess }
}

describe('isTraeEndpointRejection / classifyTraeError 分类矩阵', () => {
  it('★ HTTP 403 + JSON message=access_rejected [U002] 判 access-rejected（含 U001 等变体与大小写）', () => {
    expect(isTraeEndpointRejection(403, U002_BODY)).toBe(true)
    expect(classifyTraeError(403, U002_BODY)).toBe('access-rejected')
    expect(classifyTraeError(403, '{"code":4011,"message":"Access_Rejected [U001]"}')).toBe('access-rejected')
    expect(classifyTraeError(403, '{"code":4011,"message":"access_rejected","plan":"x"}')).toBe('access-rejected')
  })

  it('★ 三个门禁缺一不可：非 403 / 非 JSON / 非 access_rejected 一律不判 access-rejected', () => {
    // 非 403：即使是同名文案也不归类（尚未取证的状态码不扩大）。
    // 401 尤其要锁死：401 + access_rejected 仍须走旧的 refresh 路径，不能被误判成 fast-fail。
    expect(isTraeEndpointRejection(401, U002_BODY)).toBe(false)
    expect(isTraeEndpointRejection(500, U002_BODY)).toBe(false)
    expect(isTraeEndpointRejection(429, U002_BODY)).toBe(false)
    expect(isTraeEndpointRejection(400, U002_BODY)).toBe(false)
    expect(isTraeEndpointRejection(200, U002_BODY)).toBe(false)
    // 429 + access_rejected 仍是真限流（soft-rate），不因同名文案升级成端点拒绝
    expect(classifyTraeError(429, U002_BODY)).toBe('soft-rate')
    expect(classifyTraeError(401, U002_BODY)).not.toBe('access-rejected')
    expect(classifyTraeError(500, U002_BODY)).not.toBe('access-rejected')
    expect(classifyTraeError(500, '{"message":"access_rejected [U002]"}')).toBe('server')
    expect(classifyTraeError(401, '{"message":"access_rejected [U002]"}')).toBe('session-dead')
    // 非 JSON（SSE 文本里碰巧出现 access_rejected 字样、HTML 网关页）
    expect(isTraeEndpointRejection(403, 'event:error\ndata:{"code":4011,"message":"access_rejected"}')).toBe(false)
    expect(isTraeEndpointRejection(403, 'access_rejected [U002]')).toBe(false)
    expect(isTraeEndpointRejection(403, '<html>403 Forbidden</html>')).toBe(false)
    expect(isTraeEndpointRejection(403, 'null')).toBe(false)
    expect(isTraeEndpointRejection(403, '["access_rejected"]')).toBe(false)
    // JSON 但 message 只是裸 4011 / 其它文案
    expect(classifyTraeError(403, '{"code":4011,"message":"rate limited"}')).toBe('soft-rate')
    expect(classifyTraeError(403, '{"code":4011}')).toBe('soft-rate')
    // 普通 403 空体 / HTML 维持既有 client 分类
    expect(classifyTraeError(403, '')).toBe('client')
    expect(classifyTraeError(403, '<html>Forbidden</html>')).toBe('client')
  })

  it('★ msg / error.message 兜底：顶层 message 缺失、为空或被别的字段盖住时仍识别', () => {
    expect(isTraeEndpointRejection(403, '{"code":4011,"msg":"access_rejected [U002]"}')).toBe(true)
    expect(isTraeEndpointRejection(403, '{"code":4011,"error":{"message":"access_rejected [U002]"}}')).toBe(true)
    expect(isTraeEndpointRejection(403, '{"code":4011,"message":"","msg":"access_rejected [U002]"}')).toBe(true)
    expect(isTraeEndpointRejection(403, '{"code":4011,"message":"","msg":"ok","error":{"message":"access_rejected"}}')).toBe(true)
    expect(isTraeEndpointRejection(403, '{"code":4011,"error":{"message":"Access_Rejected [U001]"}}')).toBe(true)
    // 三个字段都没有该标识时仍为 false（兜底不是「任何字段有东西就算」）
    expect(isTraeEndpointRejection(403, '{"code":4011,"message":"","msg":"other"}')).toBe(false)
    expect(isTraeEndpointRejection(403, '{"code":4011,"message":"","error":{"message":"other"}}')).toBe(false)
    expect(isTraeEndpointRejection(403, '{"code":4011,"error":{"message":""}}')).toBe(false)
    expect(isTraeEndpointRejection(403, '{"code":4011,"msg":{"message":"access_rejected"}}')).toBe(false)
  })

  it('★ 4008 或 1005 字样与 access_rejected 同现时也不能写长冷却（端点拒绝优先）', () => {
    const mixed = '{"code":4011,"message":"access_rejected 4008 1005 plan"}'
    expect(classifyTraeError(403, mixed)).toBe('access-rejected')
    expect(traeCooldownFor(classifyTraeError(403, mixed))).toBe(0)
  })

  it('★ 策略函数：不轮换、不记限流、非终态、冷却 0ms', () => {
    expect(shouldRotateTraeAccount('access-rejected')).toBe(false)
    expect(traeCooldownFor('access-rejected')).toBe(0)
  })

  it('★ 历史结论不回归：流内 4011（exceeded the rate limit）与裸 4011 仍是 soft-rate / 60s', () => {
    expect(classifyTraeError(0, '{"code":4011,"message":"exceeded the rate limit"}')).toBe('soft-rate')
    expect(classifyTraeError(429, 'too many requests')).toBe('soft-rate')
    expect(traeCooldownFor(classifyTraeError(429, 'too many requests'))).toBe(60_000)
  })
})

describe('TraeAdapter.stream 端点级拒绝快速失败（issue #292）', () => {
  for (const withPool of [false, true]) {
    it(`★★ 有/无账号池（withPool=${withPool}）：只发 1 次上游请求、不刷新 token、不换号、不写冷却、不报 AUTH`, async () => {
      const h = makeHarness({
        withPool,
        withModelAccess: true,
        responses: [new Response(U002_BODY, { status: 403, headers: { 'content-type': 'application/json' } })],
      })

      const error = await drain(h.adapter).then(() => undefined, (e: unknown) => e) as Record<string, unknown>
      expect(error).toBeInstanceOf(Error)
      const failure = (error.failure ?? {}) as Record<string, unknown>
      const code = String(error.code ?? failure.code)
      const status = Number(failure.status)

      // 核心行为断言（与实现写法无关）：
      expect(h.fetcher, '端点拒绝不该有第二次请求（既不 refresh 重发，也不换号重发）').toHaveBeenCalledTimes(1)
      expect(h.refresh, '端点拒绝与 token 过期无关，绝不能调 refresh').not.toHaveBeenCalled()
      expect(h.pool.getAvailableAccount, '不能换下一个账号').not.toHaveBeenCalled()
      expect(h.pool.updateModelRateLimit, '不能写 modelRateLimits 冷却').not.toHaveBeenCalled()
      expect(h.modelAccess.reject, '不能调 modelAccess.reject').not.toHaveBeenCalled()

      // 错误码与文案契约：
      expect(code).not.toBe('AUTH')
      expect(code).not.toBe('RATE_LIMIT')
      expect(code).not.toBe('QUOTA_EXCEEDED')
      expect(code).toBe('INVALID_REQUEST')
      expect(status).toBe(422)
      expect(status).not.toBe(429)
      const message = String(error.message)
      expect(message).toContain('access_rejected')
      expect(message).toContain('U002')
      expect(message).toContain('4011')
      // M8：不能只断言「没有旧词」—— 必须正向锁住「重登无效」这句，并禁止出现字面 AUTH
      expect(message).toContain('刷新或重新登录不会恢复')
      /**
       * GitHub #301：尾句**不得再提「升级」**。12-26 那轮是上游新增 SDK 请求头校验
       * （缺 `X-Helios` / `X-Medusa`），报障者本来就是最新版，被这句引去反复升级/重登。
       * 现在必须指向「请求形状变更 + 反馈三样」。
       */
      expect(message).not.toContain('请升级到包含此修复的插件版本')
      expect(message).toContain('请求形状校验')
      expect(message).toContain('插件版本')
      // ⚠️ 不要断言 `toContain('模型')`：message 里恒有「模型 <name>」⇒ 恒真（正向审计指出）
      expect(message).toContain('发生时间')
      expect(message).toContain('反馈到仓库 issue')
      expect(message).not.toContain('AUTH')
      expect(message).not.toContain('官方客户端对话协议')
      // 文案本身要能在宿主 UI 显示出来（不被 failureMessage 替换），且不能触发自动续跑正则：
      expect(classifyRateLimitFailure({ code, status, message })).toBeUndefined()
      expect(looksLikeMissingModel(message)).toBe(false)
      expect(message).not.toMatch(/API 密钥无效|请登录/)
      // 网关出口也不得把 422 改成 404 model_not_found 或变成可重试 5xx：
      const gw = failureToOpenAiError(error)
      const norm = normalizeUpstreamFailure({ status: gw.status, type: 'server_error', code, message })
      expect(gw.status).toBe(422)
      expect(gw.body.error.type).toBe('server_error')
      expect(gw.body.error.code).toBe('INVALID_REQUEST')
      expect(norm.status).toBe(422)
      expect(norm.type).toBe('server_error')
      expect(norm.code).toBe('INVALID_REQUEST')
    })
  }

  it('★★ 非池路径（401/403 通用兜底抛错前）也不会落入旧的 httpErrorCode(403)→AUTH', async () => {
    const h = makeHarness({
      withPool: false,
      responses: [new Response(U002_BODY, { status: 403 })],
    })
    const error = await drain(h.adapter).then(() => undefined, (e: unknown) => e) as Record<string, unknown>
    expect(String(error.code)).not.toBe('AUTH')
    expect(h.fetcher).toHaveBeenCalledTimes(1)
  })

  it('★ 对照组①：普通 HTTP 401 仍然 refresh 重发一次（不被端点拒绝误判拦截）', async () => {
    const h = makeHarness({
      responses: [
        new Response('{"code":401,"message":"token expired"}', { status: 401 }),
        sseResponse(soloSse(['output', { response: '恢复成功' }], ['done', { finish_reason: 'stop' }])),
      ],
    })
    const chunks = await drain(h.adapter)
    expect(h.fetcher).toHaveBeenCalledTimes(2)
    expect(h.refresh).toHaveBeenCalledTimes(1)
    expect(chunks.some(c => c.type === 'text-delta' && c.text.includes('恢复成功'))).toBe(true)
  })

  it('★ 对照组②：HTTP 403 但 body 是裸 {"code":4011}（无 access_rejected）仍按 soft-rate 走 refresh + 换号 + 60s 冷却', async () => {
    const h = makeHarness({
      withPool: true,
      responses: [
        new Response('{"code":4011}', { status: 403 }),
        new Response('{"code":4011}', { status: 403 }),
        sseResponse(soloSse(['output', { response: '二号机成功' }], ['done', { finish_reason: 'stop' }])),
      ],
    })
    const chunks = await drain(h.adapter)
    expect(h.fetcher).toHaveBeenCalledTimes(3)
    expect(h.refresh).toHaveBeenCalledTimes(1)
    expect(h.pool.updateModelRateLimit).toHaveBeenCalledTimes(1)
    const [accId, modelId, until] = h.pool.updateModelRateLimit.mock.calls[0] as unknown as [string, string, number]
    expect(accId).toBe('trae-acc-1')
    expect(modelId).toBe(BASIC_OPTIONS.model)
    expect(until - Date.now()).toBeGreaterThan(50_000)
    expect(until - Date.now()).toBeLessThanOrEqual(60_000)
    expect(chunks.some(c => c.type === 'text-delta' && c.text.includes('二号机成功'))).toBe(true)
  })

  it('★ 对照组③：HTTP 200 流内 event:error 4011（exceeded the rate limit）仍走换号 + 60s 冷却', async () => {
    const h = makeHarness({
      withPool: true,
      responses: [
        sseResponse(soloSse(['error', { code: 4011, message: "We're sorry, your requests have exceeded the rate limit. Please wait and try again later." }])),
        sseResponse(soloSse(['output', { response: '流内换号成功' }], ['done', { finish_reason: 'stop' }])),
      ],
    })
    const chunks = await drain(h.adapter)
    expect(h.fetcher).toHaveBeenCalledTimes(2)
    expect(h.refresh).not.toHaveBeenCalled()
    expect(h.pool.updateModelRateLimit).toHaveBeenCalledTimes(1)
    expect(chunks.some(c => c.type === 'text-delta' && c.text.includes('流内换号成功'))).toBe(true)
  })
})

describe('双审补齐：refresh / rotate 之后才出现的 access_rejected，以及 message 变体', () => {
  it('★★ P1：首响应 401 → refresh → 第二发 403 access_rejected：仍快速失败，不换号/不写冷却', async () => {
    const h = makeHarness({
      withPool: true,
      withModelAccess: true,
      responses: [
        new Response('{"code":401,"message":"token expired"}', { status: 401 }),
        new Response(U002_BODY, { status: 403, headers: { 'content-type': 'application/json' } }),
      ],
    })

    const error = await drain(h.adapter).then(() => undefined, (e: unknown) => e) as Record<string, unknown>
    const failure = (error.failure ?? {}) as Record<string, unknown>
    expect(h.fetcher).toHaveBeenCalledTimes(2)
    expect(h.refresh).toHaveBeenCalledTimes(1)
    expect(h.pool.getAvailableAccount, 'refresh 后重发的 403 必须直接抛错，不能再换号').not.toHaveBeenCalled()
    expect(h.pool.updateModelRateLimit, '端点拒绝不能给任何账号写冷却').not.toHaveBeenCalled()
    expect(h.modelAccess.reject).not.toHaveBeenCalled()
    expect(String(error.code ?? failure.code)).toBe('INVALID_REQUEST')
    expect(Number(failure.status)).toBe(422)
    expect(String(error.message)).toContain('access_rejected')
    expect(String(error.message)).toContain('U002')
  })

  it('★★ P2：首响应 429 → rotate → 第二发 403 access_rejected：只为首个 429 写 1 次冷却，随后快速失败', async () => {
    const h = makeHarness({
      withPool: true,
      responses: [
        new Response('too many requests', { status: 429 }),
        new Response(U002_BODY, { status: 403, headers: { 'content-type': 'application/json' } }),
      ],
    })

    const error = await drain(h.adapter).then(() => undefined, (e: unknown) => e) as Record<string, unknown>
    const failure = (error.failure ?? {}) as Record<string, unknown>
    expect(h.fetcher).toHaveBeenCalledTimes(2)
    expect(h.refresh).not.toHaveBeenCalled()
    expect(h.pool.getAvailableAccount, '429 换号一次后，403 端点拒绝不能再换第二个号').toHaveBeenCalledTimes(1)
    expect(h.pool.updateModelRateLimit, '只有首个 429 账号写冷却，403 不再写任何冷却').toHaveBeenCalledTimes(1)
    expect(String(error.code ?? failure.code)).toBe('INVALID_REQUEST')
    expect(Number(failure.status)).toBe(422)
    expect(String(error.message)).toContain('access_rejected')
  })

  it('★ 401 + access_rejected 文本不得 fast-fail：仍走 refresh 重发并恢复成功', async () => {
    const h = makeHarness({
      responses: [
        new Response(U002_BODY, { status: 401, headers: { 'content-type': 'application/json' } }),
        sseResponse(soloSse(['output', { response: '401 恢复成功' }], ['done', { finish_reason: 'stop' }])),
      ],
    })
    const chunks = await drain(h.adapter)
    expect(h.fetcher).toHaveBeenCalledTimes(2)
    expect(h.refresh).toHaveBeenCalledTimes(1)
    expect(chunks.some(c => c.type === 'text-delta' && c.text.includes('401 恢复成功'))).toBe(true)
  })

  for (const [name, body] of [
    ['msg', '{"code":4011,"msg":"access_rejected [U002]"}'],
    ['error.message 嵌套', '{"code":4011,"error":{"message":"access_rejected [U002]"}}'],
    ['message 为空但 msg 有', '{"code":4011,"message":"","msg":"access_rejected [U002]"}'],
  ] as const) {
    it(`★★ ${name} 变体经 adapter 同样快速失败，且最终文案保留 access_rejected [U002]`, async () => {
      const h = makeHarness({
        withPool: true,
        withModelAccess: true,
        responses: [new Response(body, { status: 403, headers: { 'content-type': 'application/json' } })],
      })
      const error = await drain(h.adapter).then(() => undefined, (e: unknown) => e) as Record<string, unknown>
      const failure = (error.failure ?? {}) as Record<string, unknown>
      expect(h.fetcher).toHaveBeenCalledTimes(1)
      expect(h.refresh).not.toHaveBeenCalled()
      expect(h.pool.getAvailableAccount).not.toHaveBeenCalled()
      expect(h.pool.updateModelRateLimit).not.toHaveBeenCalled()
      expect(String(error.code ?? failure.code)).toBe('INVALID_REQUEST')
      expect(Number(failure.status)).toBe(422)
      expect(String(error.message)).toContain('access_rejected')
      expect(String(error.message)).toContain('U002')
    })
  }

  it('★ P9：401 → refresh → resolveCredential 为空：抛 AUTH 且 status 仍是原始 401（不是 200）', async () => {
    let resolveCalls = 0
    const fetcher = vi.fn(async () => new Response('{"code":401,"message":"token expired"}', { status: 401 }))
    const refresh = vi.fn(async () => {})
    const adapter = new TraeAdapter({
      credentialRef: 'TRAE_ACCESS_TOKEN' as never,
      resolveCredential: async () => (++resolveCalls === 1 ? makeCredential('AT-1') : undefined) as never,
      refresh,
      fetchImpl: fetcher as unknown as typeof fetch,
      product: TRAE,
    })
    const error = await drain(adapter).then(() => undefined, (e: unknown) => e) as Record<string, unknown>
    const failure = (error.failure ?? {}) as Record<string, unknown>
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(String(error.code)).toBe('AUTH')
    expect(Number(failure.status)).toBe(401)
  })
})
