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
import { TraeAdapter, estimateTraeInputTokens, estimateTraeMessageTokens, retryAccessRejectedWithNewConversation, summarizeTraeRequestShape, TRAE_LIKELY_CONTEXT_LIMIT_TOKENS } from '../../src/trae-adapter.js'
import { TRAE } from '../../src/trae-product.js'
import { classifyTraeError, isTraeEndpointRejection, shouldRotateTraeAccount } from '../../src/trae-errors.js'
import { traeCooldownFor } from '../../src/trae-cooldown-table.js'
import { classifyRateLimitFailure } from '../../src/rate-limit-resume.js'
import { normalizeUpstreamFailure, looksLikeMissingModel } from '../../src/openai-gateway/model-errors.js'
import { failureToOpenAiError } from '../../src/openai-gateway/stream.js'
import { unseal } from '../../src/trae-agent-task-wire.js'

const U002_BODY = '{"code":4011,"message":"access_rejected [U002]"}'

describe('请求形状摘要（GitHub #303：`[U001]` 无法定位时，报障至少要能带上形状）', () => {
  it('★ 只输出计数/体积，按角色分解，含图片与工具调用条数', () => {
    const shape = summarizeTraeRequestShape({
      messages: [
        { role: 'system', content: 'S' },
        { role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: 'data:...' } }] },
        { role: 'assistant', content: '', tool_calls: [{ id: 'a' }, { id: 'b' }] },
        { role: 'tool', content: 'ok' },
        { role: 'tool', content: 'ok2' },
      ],
      tools: [{ name: 't1' }, { name: 't2' }],
      maxTokens: 64_000,
      reasoningEffort: 'extra_high',
    }, 1024 * 300)
    expect(shape).toContain('msgs=5(')
    expect(shape).toContain('system=1')
    expect(shape).toContain('user=1')
    expect(shape).toContain('assistant=1')
    expect(shape).toContain('tool=2')
    expect(shape).toContain('tools=2')
    expect(shape).toContain('imgs=1')
    expect(shape).toContain('toolCalls=2')
    expect(shape).toContain('body=300KB')
    expect(shape).toContain('maxTokens=64000')
    expect(shape).toContain('effort=extra_high')
  })

  it('★ 绝不泄漏内容：消息正文/工具描述都不进摘要', () => {
    const secret = 'TOP-SECRET-PROMPT-CONTENT'
    const shape = summarizeTraeRequestShape({
      messages: [{ role: 'user', content: secret }],
      tools: [{ name: secret, description: secret }],
    }, secret.length)
    expect(shape).not.toContain(secret)
    expect(shape).toContain('msgs=1')
  })

  it('★ 空请求也能给出形状（不要因为没 messages 就返回空串）', () => {
    expect(summarizeTraeRequestShape({}, 0)).toContain('msgs=0')
    expect(summarizeTraeRequestShape({}, 0)).toContain('tools=0')
  })
})

describe('GitHub #303：超长输入 + access_rejected ⇒ 归上下文超限（宿主压缩重试）', () => {
  it('★ 实测窗限（本机复现记录）：400/480KB 通过、512KB 起被拒 ⇒ 判据取 110k', () => {
    expect(TRAE_LIKELY_CONTEXT_LIMIT_TOKENS).toBe(110_000)
    // 480KB 文本 ≈120k token：判据必须**低于**它，否则这段真实可用区会被误判成溢出
    expect(estimateTraeInputTokens({ messages: [{ role: 'user', content: 'x'.repeat(480 * 1024) }] }))
      .toBeGreaterThan(TRAE_LIKELY_CONTEXT_LIMIT_TOKENS)
    // 100KB 文本 ≈25k token：远低于判据
    expect(estimateTraeInputTokens({ messages: [{ role: 'user', content: 'x'.repeat(100 * 1024) }] }))
      .toBeLessThan(TRAE_LIKELY_CONTEXT_LIMIT_TOKENS)
  })

  /**
   * ⚠️⚠️ **中文必须按字计**（2026-12-27，同 IL4INH 那类缺陷）。
   *
   * 旧实现是纯 `chars / 4`：12 万**中文**字（≈真实 12 万 token、早过闸门）会被估成
   * **3 万** ⇒ 低于阈值 ⇒ 上游的 `[U001]` 被归成 `INVALID_REQUEST`（终态、不压缩），
   * 而正确处置是 `CONTEXT_WINDOW_EXCEEDED`（宿主压一次再试）。
   * 上面 400/480/512KB 的标定是 **ASCII**，对中文闸门本应更早触发。
   */
  it('★★ 中文按 1 token/字：12 万中文字必须越过闸门（旧 chars/4 只估 3 万）', () => {
    const chinese = '一'.repeat(120_000)
    expect(estimateTraeMessageTokens({ messages: [{ role: 'user', content: chinese }] }))
      .toBeGreaterThanOrEqual(TRAE_LIKELY_CONTEXT_LIMIT_TOKENS)
    // ASCII 行为必须**基本不变**（480KB = 491,520 字符 ⇒ 122,880 + 角色开销 1，与既有标定一致）
    const ascii = estimateTraeMessageTokens({ messages: [{ role: 'user', content: 'x'.repeat(480 * 1024) }] })
    expect(ascii).toBe(122_880 + 1)
  })

  /**
   * ⚠️⚠️ **行为级对照（2026-12-28 双审 a1029pos 要求补）**：
   * 上面的用例只断言 `estimateTraeMessageTokens()` 的**返回值**，不锁**调用点**；
   * 既有的行为级用例又只覆盖 ASCII（`'x'.repeat(560*1024)`）。这里补中文这一格：
   * 同样 403 `access_rejected [U001]`，**中文超长**必须同样归 `CONTEXT_WINDOW_EXCEEDED`。
   */
  it('★★ 中文超长 + 403 access_rejected [U001] ⇒ CONTEXT_WINDOW_EXCEEDED（行为级）', async () => {
    const h = makeHarness({
      responses: [() => jsonResponse('{"code":4011,"message":"access_rejected [U001]"}', 403)],
    })
    const error = await drain(h.adapter, {
      model: 'deepseek-v4.1-flash-1214',
      // 12 万中文字：保守口径估算 ≈ 120k token ≥ 110k 阈值
      messages: [{ role: 'user', content: '一'.repeat(120_000) }],
    } as unknown as GenerateOptions)
      .then(() => undefined)
      .catch((e: unknown) => e as { code?: string, message?: string })
    expect(error, '必须抛错').toBeDefined()
    expect(error!.code, '中文超长必须归 CONTEXT_WINDOW_EXCEEDED（不是终态 INVALID_REQUEST）')
      .toBe('CONTEXT_WINDOW_EXCEEDED')
  })

  /**
   * ⚠️⚠️ **`[U002]` 不得被改判成超窗**（对抗审计 a1029adv 抓到的真回归，2026-12-28）。
   *
   * `[U002]` 是「账号×端点准入」（#329 实测：最小 body、0 工具、4 账号×4 模型全 403），
   * 与请求规模无关。原闸门只看 `access_rejected`、不分 U 码 ⇒ **长中文会话**会被估
   * ≥110k 改判 `CONTEXT_WINDOW_EXCEEDED` ⇒ 宿主播**无谓的溢出压缩并重试**，
   * 用户看到的原因也变成假的「上下文太长」。
   */
  /**
   * ⚠️️ **本条口径被 2026-12-29 的实测推翻，已反转**（GitHub #329，报障者 `@li5387-lang`）：
   * `[U002]` 里**也有一道规模闸门** —— `available_tool_list` 补到 16 项后，prompt
   * 515,473 字节 → 200、515,481 字节 → 403 `[U002]`（≈128k token）。
   * 所以「U002 只可能是准入」是错的：**中文超长的 U002 必须仍归超窗**，否则宿主播不来压缩。
   * 反向约束见下一条（小 prompt 的 U002 必须仍是 INVALID_REQUEST）。
   */
  it('★★ 中文超长 + 403 access_rejected [U002] ⇒ CONTEXT_WINDOW_EXCEEDED（U002 也有规模闸门）', async () => {
    const h = makeHarness({
      responses: [() => jsonResponse('{"code":4011,"message":"access_rejected [U002]"}', 403)],
    })
    const error = await drain(h.adapter, {
      model: 'deepseek-v4.1-flash-1214',
      messages: [{ role: 'user', content: '一'.repeat(120_000) }],
    } as unknown as GenerateOptions)
      .then(() => undefined)
      .catch((e: unknown) => e as { code?: string })
    expect(error, '必须抛错').toBeDefined()
    expect(error!.code, '[U002] 也能由规模闸门给出（约 128k token）').toBe('CONTEXT_WINDOW_EXCEEDED')
  })

  it('★ 不带 U 码的 access_rejected + 超长 ⇒ 同样按规模处理（不看 U 码）', async () => {
    const h = makeHarness({
      responses: [() => jsonResponse('{"code":4011,"message":"access_rejected"}', 403)],
    })
    const error = await drain(h.adapter, {
      model: 'deepseek-v4.1-flash-1214',
      messages: [{ role: 'user', content: '一'.repeat(120_000) }],
    } as unknown as GenerateOptions)
      .then(() => undefined)
      .catch((e: unknown) => e as { code?: string })
    expect(error!.code, '不上 U 码也必须按规模处理').toBe('CONTEXT_WINDOW_EXCEEDED')
  })

  it('★ 对照：中文未达阈值时 403 access_rejected 仍归 INVALID_REQUEST（不得误拦）', async () => {
    const h = makeHarness({
      responses: [() => jsonResponse('{"code":4011,"message":"access_rejected [U001]"}', 403)],
    })
    const error = await drain(h.adapter, {
      model: 'deepseek-v4.1-flash-1214',
      messages: [{ role: 'user', content: '一'.repeat(1_000) }],
    } as unknown as GenerateOptions)
      .then(() => undefined)
      .catch((e: unknown) => e as { code?: string, message?: string })
    expect(error, '必须抛错').toBeDefined()
    expect(error!.code).not.toBe('CONTEXT_WINDOW_EXCEEDED')
  })

  /**
   * ⚠️ 反向约束：**小 prompt 的 `[U002]` 不得被误报成超窗**。
   * `[U002]` 的两道闸门里，工具槽位那道（`available_tool_list` < 10）与规模无关；
   * 若把小 prompt 也判成 `CONTEXT_WINDOW_EXCEEDED`，宿主会去做无谓压缩并重试。
   */
  it('★ 小 prompt + 403 access_rejected [U002] ⇒ 仍 INVALID_REQUEST（不得因 U002 就谎报超窗）', async () => {
    const h = makeHarness({
      responses: [() => jsonResponse('{"code":4011,"message":"access_rejected [U002]"}', 403)],
    })
    const error = await drain(h.adapter, {
      model: 'deepseek-v4.1-flash-1214',
      messages: [{ role: 'user', content: '你好' }],
    } as unknown as GenerateOptions)
      .then(() => undefined)
      .catch((e: unknown) => e as { code?: string })
    expect(error, '必须抛错').toBeDefined()
    expect(error!.code, '短请求的准入拒绝不是超窗').toBe('INVALID_REQUEST')
  })

  it('★★ 闸门只看 messages：tools 再大也不算（2026-12-27 三次对照修正）', () => {
    /**
     * 实测（本机，真实 CN 账号）：
     * - 480KB 文本 + **600KB tools**（body 4385KB）→ **200**；
     * - 1000KB tools + messages 只 'hi'（≈256k token）→ **200**；
     * - 但 **512KB 文本**（body 只有 3421KB）→ **403**。
     * ⇒ 闸门是 **messages/query 文本长度**，不是 body 体积、也不是总 token。
     *
     * `estimateTraeInputTokens` 仍然把 tools 算进去（用于**形状摘要**，那里需要总规模）；
     * 但**判「是否上下文超限」必须用 messages-only**，否则「工具很多、消息很少」的会话
     * 会把一次真正的端点拒绝误判成超限、触发无谓压缩。
     */
    const messages = [{ role: 'user', content: 'x'.repeat(400 * 1024) }]
    const tools = Array.from({ length: 400 }, (_, i) => ({
      name: 'tool_' + i, description: 'd'.repeat(1000), parameters: { type: 'object', properties: {} },
    }))
    expect(estimateTraeInputTokens({ messages, tools })).toBeGreaterThan(estimateTraeMessageTokens({ messages }))
    // 工具再大也不改变「messages-only」的结论
    expect(estimateTraeMessageTokens({ messages, tools } as never))
      .toBe(estimateTraeMessageTokens({ messages }))
  })

  it('★★ 超长输入 + 403 access_rejected ⇒ CONTEXT_WINDOW_EXCEEDED（不是终态 INVALID_REQUEST）', async () => {
    /**
     * 判据来自 #303 的实测：187k token 的长会话、以及本机 512KB 文本，都被上游
     * `403 access_rejected [U001]` 拒掉；而宿主只在 `CONTEXT_WINDOW_EXCEEDED` 上
     * 触发溢出压缩并重试（`dsh-compaction-basic` 的 request-error listener 按码分流）。
     * 判成 INVALID_REQUEST ⇒ 用户只能手动开新会话。
     */
    const h = makeHarness({
      responses: [() => jsonResponse('{"code":4011,"message":"access_rejected [U001]"}', 403)],
    })
    const error = await drain(h.adapter, {
      model: 'deepseek-v4.1-flash-1214',
      messages: [{ role: 'user', content: 'x'.repeat(560 * 1024) }],
    } as unknown as GenerateOptions)
      .then(() => undefined)
      .catch((e: unknown) => e as { code?: string, message?: string })
    expect(error, '这条必须抛错（否则下面两行是空断言）').toBeDefined()
    expect(error!.code).toBe('CONTEXT_WINDOW_EXCEEDED')
    expect(error!.message).toContain('480KB')
    expect(error!.message).toContain('access_rejected')
    // 仍是端点拒绝 ⇒ 不刷新 token、不换号、不写冷却（#292 三条铁律不变）
    expect(h.fetcher).toHaveBeenCalledTimes(1)
    expect(h.refresh).not.toHaveBeenCalled()
    expect(h.pool.getAvailableAccount).not.toHaveBeenCalled()
    expect(h.pool.updateModelRateLimit).not.toHaveBeenCalled()
  })

  it('★★ 反向：短输入 + 403 access_rejected 仍必须是 INVALID_REQUEST（不能放宽这条闸）', async () => {
    const h = makeHarness({
      responses: [() => jsonResponse('{"code":4011,"message":"access_rejected [U001]"}', 403)],
    })
    const error = await drain(h.adapter).then(() => undefined).catch((e: unknown) => e as { code?: string })
    expect(error, '这条必须抛错').toBeDefined()
    expect(error!.code).toBe('INVALID_REQUEST')
  })
})

describe('GitHub #303 可选恢复：access_rejected 换全新 conversation 重试一次（默认关）', () => {
  const ENV_KEY = 'DSH_TRAE_RETRY_ACCESS_REJECTED_NEW_CONVERSATION'

  it('★ 开关解析：1 / true / yes 才开（与 DSH_TRAE_ROTATE_MACHINE_ID 同风格）', () => {
    expect(retryAccessRejectedWithNewConversation({})).toBe(false)
    expect(retryAccessRejectedWithNewConversation({ [ENV_KEY]: '' })).toBe(false)
    expect(retryAccessRejectedWithNewConversation({ [ENV_KEY]: '0' })).toBe(false)
    expect(retryAccessRejectedWithNewConversation({ [ENV_KEY]: 'no' })).toBe(false)
    expect(retryAccessRejectedWithNewConversation({ [ENV_KEY]: '1' })).toBe(true)
    expect(retryAccessRejectedWithNewConversation({ [ENV_KEY]: 'true' })).toBe(true)
    expect(retryAccessRejectedWithNewConversation({ [ENV_KEY]: ' YES ' })).toBe(true)
  })

  it('★ 默认关：#292 的「只应有 1 次上游请求」契约不变', async () => {
    const h = makeHarness({ responses: [() => jsonResponse(U002_BODY, 403)] })
    await expect(drain(h.adapter)).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    expect(h.fetcher, '默认关时绝不能多发一次').toHaveBeenCalledTimes(1)
  })

  it('★ 打开后：403 → 换新 conversation 重发一次 → 200 出字；两次 conversation_id 必须不同', async () => {
    const seen: Array<{ conversation: string, session: string }> = []
    const bodies: string[] = []
    const h = makeHarness({
      responses: [
        () => jsonResponse('{"code":4011,"message":"access_rejected [U001]"}', 403),
        () => sseResponse(soloSse(['output', { response: '换会话恢复' }], ['done', { finish_reason: 'stop' }])),
      ],
      onRequest: (body, headers) => {
        bodies.push(body)
        const decoded = JSON.parse(unseal(body, headers['x-request-pin'], headers['x-requested-at'])) as Record<string, string>
        seen.push({ conversation: String(decoded.conversation_id), session: String(decoded.session_id) })
      },
    })
    process.env[ENV_KEY] = '1'
    try {
      const chunks = await drain(h.adapter)
      expect(chunks.some(c => c.type === 'text-delta' && c.text.includes('换会话恢复'))).toBe(true)
    } finally {
      delete process.env[ENV_KEY]
    }
    expect(h.fetcher, '重试一次 = 共 2 次上游请求').toHaveBeenCalledTimes(2)
    expect(seen).toHaveLength(2)
    expect(seen[1]!.conversation, '重试必须换一个全新 conversation_id').not.toBe(seen[0]!.conversation)
    expect(seen[1]!.session).not.toBe(seen[0]!.session)
    // #292 三条铁律一条不动：不刷新 token、不换号、不写冷却
    expect(h.refresh).not.toHaveBeenCalled()
    expect(h.pool.getAvailableAccount).not.toHaveBeenCalled()
    expect(h.pool.updateModelRateLimit).not.toHaveBeenCalled()
  })

  it('★ 打开后两次都 403：仍抛 access-rejected，只 2 次请求，且不刷新/不换号/不写冷却', async () => {
    const h = makeHarness({
      withPool: true,
      responses: [
        () => jsonResponse('{"code":4011,"message":"access_rejected [U001]"}', 403),
        () => jsonResponse('{"code":4011,"message":"access_rejected [U001]"}', 403),
      ],
    })
    process.env[ENV_KEY] = '1'
    let caught: { code?: string, failure?: { status?: number } } | undefined
    try {
      await drain(h.adapter).catch((error: { code?: string, failure?: { status?: number } }) => { caught = error })
    } finally {
      delete process.env[ENV_KEY]
    }
    expect(caught?.code).toBe('INVALID_REQUEST')
    expect(caught?.failure?.status).toBe(422)
    expect(h.fetcher).toHaveBeenCalledTimes(2)
    expect(h.refresh).not.toHaveBeenCalled()
    expect(h.pool.getAvailableAccount).not.toHaveBeenCalled()
    expect(h.pool.updateModelRateLimit).not.toHaveBeenCalled()
  })
})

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

function jsonResponse(body: string, status: number): Response {
  return new Response(body, { status, headers: { 'content-type': 'application/json' } })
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
  /** 每次请求回调（拿 body 与已规范化的头，用于断言 conversation_id 是否变了）。 */
  onRequest?: (body: string, headers: Record<string, string>) => void
}

function makeHarness(options: MakeHarnessOptions) {
  const queue = [...options.responses]
  const fetcher = vi.fn(async (_url: string, _init?: RequestInit) => {
    const next = queue.shift()
    if (next === undefined) throw new Error('unexpected extra fetch call')
    if (options.onRequest !== undefined) {
      const headers: Record<string, string> = {}
      const raw = _init?.headers
      if (raw !== undefined) {
        for (const [k, v] of raw instanceof Headers ? raw.entries() : Object.entries(raw as Record<string, string>)) {
          headers[k] = String(v)
        }
        // 大小写归一：调用方用 X-Request-Pin 这种写法
        for (const [k, v] of Object.entries({ ...headers })) {
          headers[k.toLowerCase()] = v
        }
      }
      options.onRequest(String(_init?.body ?? ''), headers)
    }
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
       *
       * ⚠️ GitHub #329（2026-12-27）又推翻「形状校验」这个**单一因果断言**：
       * 最新 master（已发全两颗头）上，**0 工具 / 最小 body / 4 账号 × 4 模型全部 403 [U002]**，
       * 而同一账号打非 chat 端点仍正常回业务错 ⇒ 不是形状、不是版本、不是体积。
       * ⇒ 现在只陈述事实（准入拒绝 + 与凭证无关 + 与规模无关），并**明确禁止**
       *   「请求形状校验」这种会把人引去改工具数的措辞。
       */
      expect(message).not.toContain('请升级到包含此修复的插件版本')
      expect(message).toContain('准入拒绝')
      expect(message, '新文案必须点出真正的两道闸门').toContain('available_tool_list')
      expect(message).toContain('128k token')
      expect(message, '不得再断言「形状校验」是成因').not.toContain('请求形状校验')
      expect(message).toContain('插件版本')
      /**
       * GitHub #303：`access_rejected` 必须带**形状摘要**（`[U001]` 只在长会话真实请求上出现，
       * 本机最小/大 body/125 工具/图片/带工具历史的对照全部 200 ⇒ 没有摘要第二次也定位不了）。
       * 同时锁死「摘要里不得出现凭据字段名」——body 的 `extra.auth_token` 就是 token。
       */
      expect(message).toContain('请求形状：')
      expect(message).toMatch(/msgs=\d+/)
      expect(message).toMatch(/tools=\d+/)
      expect(message).toMatch(/body=\d+KB/)
      expect(message).not.toContain('auth_token')
      expect(message).not.toContain('Bearer')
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

/**
 * ⚠️⚠️ **不要建议「换出口」**（GitHub #329 报障者实测）：
 * 同一账号同一模型、同一份请求体，**只换网络出口**（国内 IPv6 → 另一运营商/另一省份 IPv4）
 * 结果**一字不差**；而同一出口只把 JWT 换成无效值，上游回 **401 / code 1001**
 * ⇒ 这条 403 在鉴权之后，属「该账号 × 该端点」的准入判定。
 * 同时他明确说：我们发的 `X-Request-Id` 上游**不回显**，能对账的只有
 * `x-tt-logid` / `x-dsa-trace-id` / `x-dsa-origin-status` ⇒ 这三个必须进文案。
 */
describe('access_rejected 文案：给出真正有效的动作与对账头（GitHub #329）', () => {
  it('★★ 必须附上游对账头（x-tt-logid / x-dsa-trace-id / x-dsa-origin-status）', async () => {
    const response = new Response(U002_BODY, {
      status: 403,
      headers: {
        'content-type': 'application/json',
        'x-tt-logid': '202612270945462BB601E2B2D3599CD966',
        'x-dsa-trace-id': '17983359464922d6091a9cad14345193db3dab2cb1',
        'x-dsa-origin-status': '403',
      },
    })
    const { adapter } = makeHarness({ responses: [response] })
    const caught = await drain(adapter).then(() => undefined).catch((error: unknown) => error)
    const message = String((caught as Error).message)
    expect(message).toContain('x-tt-logid=202612270945462BB601E2B2D3599CD966')
    expect(message).toContain('x-dsa-trace-id=17983359464922d6091a9cad14345193db3dab2cb1')
    expect(message).toContain('x-dsa-origin-status=403')
    // 不能把这个头当成「同一个网关实例」的判据（报障者明确说过每次不同）
    expect(message).not.toContain('x-tt-trace-host')
  })

  it('★★ 不得再建议「换出口」（已被实测推翻），且必须给出两条真动作', async () => {
    const { adapter } = makeHarness({
      responses: [new Response(U002_BODY, { status: 403, headers: { 'content-type': 'application/json' } })],
    })
    const caught = await drain(adapter).then(() => undefined).catch((error: unknown) => error)
    const message = String((caught as Error).message)
    // ⚠️ 允许**陈述**「只换出口/换 IP 结果一致」这条事实，但**不许**把它当建议
    expect(message, '不得再把「换出口」当建议（已被实测推翻）').not.toContain('先隔一段时间或换出口')
    expect(message).not.toContain('先换出口')
    expect(message, '换号已被实测证明无效').toContain('换账号通常也没有用')
    /**
     * ⚠️⚠️ **2026-12-29 口径更新（GitHub #329 报障者单变量实测）**：
     * 旧文案把「换一个 trae 账号 / 等上游恢复」当**建议**，而实测证明真正的闸门是
     * ① `available_tool_list` ≥10 项、② prompt < 约 128k token —— 两条都可自查/可动作。
     * 所以旧建议必须**从文案里删掉**，改为这两条真动作 + 索要对账头。
     */
    expect(message, '旧建议「换账号」必须移除').not.toContain('换一个 trae 账号')
    expect(message, '旧建议「等上游恢复」必须移除').not.toContain('等上游恢复')
    expect(message, '必须给出闸门①（工具槽位）').toContain('available_tool_list')
    expect(message, '必须给出闸门②（128k token）').toContain('128k token')
    expect(message, '必须索要对账头').toContain('x-tt-logid')
  })
})

/**
 * ⚠️⚠️ **两条 CDN 链路的可对账头集合不同**（GitHub #329 报障者第三次实测）：
 * 火山链路给 `x-dsa-trace-id` / `x-dsa-origin-status`；阿里链路（`server: Tengine`）
 * **一个 `x-dsa-*` 都没有**，只有 `x-tt-logid` / `x-tt-trace-id` /
 * `x-alicdn-da-ups-status: endOs,0,403` / `server-timing: …origin;dur=43`（源站 43ms 拒绝）。
 * ⇒ 白名单两种都收，且**缺失任何一个都是正常情况**（不走异常分支）。
 */
describe('access_rejected 对账头：阿里链路（无 x-dsa-*）同样要能对账', () => {
  it('★★ 只有 x-alicdn / server-timing / x-tt-logid 时也必须拼进文案（不得因缺 x-dsa-* 而整串为空）', async () => {
    const response = new Response(U002_BODY, {
      status: 403,
      headers: {
        'content-type': 'application/json',
        server: 'Tengine',
        'server-timing': 'inner; dur=16, cdn-cache;desc=MISS,edge;dur=0,origin;dur=43',
        'x-alicdn-da-ups-status': 'endOs,0,403',
        'x-tt-logid': '2026122711121847B871AD27EFBDDB32A6',
        'x-tt-trace-id': '00-26122711121847B871AD27EFBDDB32A6-702B31784DAFD0DC-00',
      },
    })
    const { adapter } = makeHarness({ responses: [response] })
    const caught = await drain(adapter).then(() => undefined).catch((error: unknown) => error)
    const message = String((caught as Error).message)
    expect(message).toContain('上游对账头：')
    expect(message).toContain('x-tt-logid=2026122711121847B871AD27EFBDDB32A6')
    expect(message).toContain('x-alicdn-da-ups-status=endOs,0,403')
    expect(message).toContain('server-timing=')
    expect(message).toContain('server=Tengine')
    expect(message, '缺 x-dsa-* 不是异常').not.toContain('x-dsa-trace-id=undefined')
    expect(message).not.toContain('x-dsa-origin-status=undefined')
  })

  it('★ 一个对账头都没有时应当整段省略（不出现空的「上游对账头：。」）', async () => {
    const { adapter } = makeHarness({
      responses: [new Response(U002_BODY, { status: 403, headers: { 'content-type': 'application/json' } })],
    })
    const caught = await drain(adapter).then(() => undefined).catch((error: unknown) => error)
    expect(String((caught as Error).message)).not.toContain('上游对账头：')
  })
})
