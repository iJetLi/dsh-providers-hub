/**
 * DevEco 适配器单测（全部离线）。
 *
 * 覆盖的三层（+ 两条全仓硬守卫的本地回归）：
 * 1. **目录投影**：`listModels` / `resolveModel` 的窗口、输出上限、模态、思考档位；
 * 2. **协议语义**：模型白名单、错误映射（200 藏错误 / 裸 `errorCode` / SSE error 帧）、
 *    SSE 逐帧规则（`id:` 行、空 `data:` 帧、末帧 usage、`[DONE]` 完整性）；
 * 3. **本渠道的生死线**：会话池（复用 / TTL / 新建最小间隔）、思考开关、图片模态准入、
 *    「只有思考没有正文」的空回复；
 * 4. **共享目录骨架接线**：门控（无账号 / 供应商关闭）、用户黑名单、`listAllModels`
 *    的同步全量视图 —— 判据打在**行为**上，不靠源码文本；
 * 5. **DSML 标记归一化**：正文出口的坏标记（双竖线）跨帧到达也被清洗、流尾不丢字符。
 *
 * 权威依据：`docs/agent-notes/providers-deveco.md`（2026-12-12 本机真机实测的沉淀记录）。
 * ⚠️ 本文件**不发任何网络请求**：`fetch` 由 `vi.stubGlobal` 替身接管，
 * 目录由注入的 `fetchRemoteCatalog` 提供，时钟/等待由注入的 `now`/`sleep` 控制
 *（新建会话的最小间隔是 12 s —— 真等会把整个套件拖慢，且会让用例随机器变慢而超时）。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  DevecoAdapter,
  classifyDevecoFailureCode,
  clearDevecoCatalogCache,
  type DevecoAdapterOptions,
} from '../../src/deveco-adapter.js'
import { AccountPool } from '../../src/account-pool.js'
import { DEVECO, DEVECO_FALLBACK_MODELS, DEVECO_MIN_THINKING_MAX_TOKENS } from '../../src/deveco-product.js'
import { normalizeDevecoError } from '../../src/deveco.js'

// ── fixtures ────────────────────────────────────────────────────────────

/**
 * 目录 fixture：形状逐字照抄 2026-12-12 实测的 `GET /codeGenie/modelConfig`
 *（3 个模型 / 目录版本 19 / blacklist 命中 Qwen ⇒ **暴露 2 个**）。
 *
 * ⚠️ 别改成「更干净」的形状：这组字段名与取值正是实测产物
 *（`reasoning_effort` 是 JSON **字符串**、`input_modalities` 逐模型不同），
 * 改了就失去回归价值。
 */
const MODEL_CONFIG_FIXTURE = {
  code: 200,
  success: true,
  body: {
    version: 19,
    inner_models: [
      {
        protocol: 'openai',
        group_name: 'mep',
        group_name_cn: 'mep',
        model_configs: [
          {
            id: 0,
            output: 131_072,
            model_id: 'DeepSeek-V4.1-Flash-1017',
            thinking_mode: 'on',
            input_modalities: ['text', 'image', 'video'],
            context_window: 1_048_576,
            reasoning_effort: '{"level":["low","high","max"],"default":"high"}',
            tool_choice: 'required',
            tool_call_mode: 'tool_calls',
          },
          {
            id: 1,
            output: 32_000,
            model_id: 'GLM-5.3',
            thinking_mode: 'on',
            input_modalities: ['text'],
            context_window: 170_000,
            reasoning_effort: '{"level":["low","high","max"],"default":"high"}',
            tool_choice: 'required',
            tool_call_mode: 'tool_calls',
          },
          {
            id: 2,
            output: 8_192,
            model_id: 'Qwen3_5_397B_A17B_w8a8_single',
            thinking_mode: 'configurable',
            input_modalities: ['text', 'image'],
            context_window: 32_768,
            tool_choice: 'none',
            tool_call_mode: 'none',
          },
        ],
        task_default_model_map: {
          ui_verification: 'Qwen3_5_397B_A17B_w8a8_single',
          blacklist: 'Qwen3_5_397B_A17B_w8a8_single',
          small_model: 'DeepSeek-V4.1-Flash-1017',
        },
      },
    ],
    outer_models: [],
  },
} as const

/** 构造一份「只有给定 model_configs」的目录（黑名单可选）。 */
function catalogOf(
  modelConfigs: readonly Record<string, unknown>[],
  blacklist = '',
): unknown {
  return {
    code: 200,
    success: true,
    body: {
      version: 19,
      inner_models: [{
        protocol: 'openai',
        group_name: 'mep',
        model_configs: modelConfigs,
        task_default_model_map: blacklist.length > 0 ? { blacklist } : {},
      }],
      outer_models: [],
    },
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function catalogResponse(): Response {
  return jsonResponse(MODEL_CONFIG_FIXTURE)
}

/**
 * 拼一帧 SSE。
 *
 * ⚠️ 刻意**总是带 `id: N` 行**：上游实测每帧前都有自增序号，而严格 SSE 解析器
 * 若把「行首不是 `data:`」当成帧结束就会丢掉所有内容 —— 本文件的帧形状就是要
 * 锁住「忽略 `id:`/`event:`、只认 `data:`」这一条。
 */
function sseFrame(data: unknown, options: { id?: number, event?: string } = {}): string {
  const lines: string[] = []
  if (options.id !== undefined) lines.push(`id: ${options.id}`)
  if (options.event !== undefined) lines.push(`event: ${options.event}`)
  lines.push(`data: ${typeof data === 'string' ? data : JSON.stringify(data)}`)
  return `${lines.join('\n')}\n\n`
}

function sseResponse(frames: readonly string[], status = 200): Response {
  return new Response(frames.join(''), {
    status,
    headers: { 'content-type': 'text/event-stream' },
  })
}

/** 一帧最小正文增量 / 收尾帧 / `[DONE]`（绝大多数用例的公共骨架）。 */
function chatFrames(text = '你好', finish = 'stop'): string[] {
  return [
    sseFrame({ choices: [{ index: 0, delta: { content: text }, finish_reason: null }] }, { id: 1 }),
    sseFrame({ choices: [{ index: 0, delta: {}, finish_reason: finish }] }, { id: 2 }),
    sseFrame('[DONE]'),
  ]
}

interface CapturedRequest {
  url: string
  headers: Record<string, string>
  body: Record<string, unknown>
}

/** 装一个 `fetch` 替身并记录每次请求（含解出来的 JSON body）。 */
function stubFetch(
  make: (request: CapturedRequest, call: number) => Response | Promise<Response>,
): CapturedRequest[] {
  const captured: CapturedRequest[] = []
  vi.stubGlobal('fetch', async (input: unknown, init?: RequestInit) => {
    const request: CapturedRequest = {
      url: String(input),
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === 'string'
        ? JSON.parse(init.body) as Record<string, unknown>
        : {},
    }
    captured.push(request)
    return await make(request, captured.length)
  })
  return captured
}

/** 假时钟 + 假 sleep（`sleep` 自己推进时钟，**绝不真等**）。 */
function fakeClock(start = 1_000_000): {
  now: () => number
  sleep: (ms: number) => Promise<void>
  advance: (ms: number) => void
  sleeps: number[]
} {
  let current = start
  const sleeps: number[] = []
  return {
    now: () => current,
    sleep: async (ms: number) => {
      sleeps.push(ms)
      current += ms
    },
    advance: (ms: number) => { current += ms },
    sleeps,
  }
}

function adapterOf(overrides: Partial<DevecoAdapterOptions> = {}): DevecoAdapter {
  const clock = overrides.now === undefined && overrides.sleep === undefined ? fakeClock() : undefined
  return new DevecoAdapter({
    resolveCredential: async () => ({ access_token: 'access-token-1', user_id: '100000000000000001' }),
    fetchRemoteCatalog: async () => catalogResponse(),
    ...clock === undefined ? {} : { now: clock.now, sleep: clock.sleep },
    ...overrides,
  })
}

/** 默认账号池文档里的那条「已登录且启用」的 DevEco 账号。 */
const POOL_ACCOUNT = {
  id: 'deveco-account-1',
  provider: 'deveco',
  nickname: 'deveco',
  enabled: true,
  credentialRef: 'DEVECO_ACCOUNT_1',
  createdAt: 1,
  refreshable: true,
} as const

/**
 * 造一个**真实** `AccountPool`（`stored` 就是「磁盘」，整体替换语义与生产一致）。
 *
 * ⚠️ 目录门控（`providerCatalogVisible`）会调 `hasEnabledLoggedInAccount`，它要求
 * **凭据能解析出来**（只看「有条目」会让「已登出」也被当成有账号）⇒ 必须同时给
 * 账号条目与凭据。凭据解析器返回 `{ value: <JSON 字符串> }` —— `AccountPool` 内部
 * 会 `JSON.parse`，返回裸对象会被它吞成 `undefined`（本仓库记录过的假绿形态）。
 */
function makeAccountPool(overrides: {
  accounts?: readonly Record<string, unknown>[]
  disabledModels?: Record<string, Record<string, boolean>>
  providerClosed?: Record<string, boolean>
} = {}): AccountPool {
  const stored: Record<string, unknown> = {
    accounts: overrides.accounts ?? [POOL_ACCOUNT],
    disabledModels: overrides.disabledModels ?? {},
    providerClosed: overrides.providerClosed ?? {},
  }
  return new AccountPool({
    get: (key: string) => key === 'settings'
      ? {
          register: () => ({
            get: () => stored,
            replace: async (value: Record<string, unknown>) => {
              for (const k of Object.keys(stored)) delete stored[k]
              Object.assign(stored, value)
            },
          }),
        }
      : undefined,
    logger: { warn: () => {}, info: () => {} },
    credentials: {
      describe: async () => ({ configured: true, writable: true }),
      resolve: async (ref: string | { id?: string }) => {
        const id = typeof ref === 'string' ? ref : ref?.id
        return id === 'DEVECO_ACCOUNT_1'
          ? { value: JSON.stringify({ access_token: 'stub-access', user_id: '100000000000000001' }) }
          : undefined
      },
      set: async () => {},
      unset: async () => {},
    },
  } as never)
}

/** `GenerateOptions` 的最小形状（宽松构造，断言只关心传输层）。 */
function streamOptions(overrides: Record<string, unknown> = {}): never {
  return {
    provider: 'deveco',
    model: 'DeepSeek-V4.1-Flash-1017',
    messages: [{ role: 'user', content: [{ type: 'text', text: '只回复两个字：你好' }] }],
    ...overrides,
  } as never
}

/** 把一条流抽干（正常结束用例）。 */
async function collect(stream: AsyncIterable<unknown>): Promise<Array<Record<string, unknown>>> {
  const chunks: Array<Record<string, unknown>> = []
  for await (const chunk of stream) chunks.push(chunk as Record<string, unknown>)
  return chunks
}

/** 抽干并返回抛出的错误（异常用例：断言 `code` / `message` / `failure`）。 */
async function failureOf(stream: AsyncIterable<unknown>): Promise<{
  code?: string
  message?: string
  failure?: { code?: string, status?: number, providerRetryAfterMs?: number }
}> {
  try {
    await collect(stream)
  } catch (error) {
    return error as { code?: string, message?: string, failure?: { code?: string } }
  }
  throw new Error('期望流以错误结束，但它正常收尾了')
}

function chunkTypes(chunks: readonly Record<string, unknown>[]): string[] {
  return chunks.map((chunk) => String(chunk.type))
}

beforeEach(() => {
  // 目录缓存是**进程级**的：不清理会让上一条用例的目录串到这一条。
  clearDevecoCatalogCache()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

// ── 目录投影 ────────────────────────────────────────────────────────────

describe('DevecoAdapter 目录投影', () => {
  it('远端目录成功：只暴露 blacklist 之外的模型，模态逐模型声明', async () => {
    const models = await adapterOf().listModels('deveco')
    expect(models.map((model) => model.id)).toEqual(['DeepSeek-V4.1-Flash-1017', 'GLM-5.3'])
    // ⚠️ blacklist 里的 Qwen 不得出现在暴露列表（官方 CLI 的展示过滤），
    // 但目录里仍然有它（`resolveModel` 走暴露列表，故也查不到）。
    expect(models.some((model) => model.id === 'Qwen3_5_397B_A17B_w8a8_single')).toBe(false)
    const deepseek = models.find((model) => model.id === 'DeepSeek-V4.1-Flash-1017')
    // 【实测】目录声明 ["text","image","video"]，且真机确认收 data URL 图。
    expect(deepseek?.inputModalities).toEqual(['text', 'image', 'video'])
    expect(deepseek?.provider).toBe('deveco')
    expect(deepseek?.name).toBe('DeepSeek-V4.1-Flash-1017')
    // 【实测】GLM-5.3 只声明 ["text"]，带图会被上游整条拒掉 ⇒ 必须是明确的不支持。
    expect(models.find((model) => model.id === 'GLM-5.3')?.inputModalities).toEqual(['text'])
  })

  it('远端目录失败：回退兜底表（冷启动占位，模态按纯文本声明）', async () => {
    const models = await adapterOf({
      fetchRemoteCatalog: async () => {
        throw new Error('network down')
      },
    }).listModels('deveco')
    expect(models.map((model) => model.id)).toEqual(DEVECO_FALLBACK_MODELS.map((model) => model.id))
    // ⚠️ 兜底表没有模态字段 ⇒ 冷启动期间统一纯文本。这是**已知的能力损失**，
    // 方向是安全的：宁可少声明图片，也不要把图发给可能不收图的模型。
    expect(models.every((model) => (model.inputModalities ?? []).join(',') === 'text')).toBe(true)
  })

  it('resolveModel：窗口与输出上限只从目录取', async () => {
    const resolved = await adapterOf().resolveModel('deveco', 'DeepSeek-V4.1-Flash-1017')
    expect(resolved.provider).toBe('deveco')
    expect(resolved.id).toBe('DeepSeek-V4.1-Flash-1017')
    expect(resolved.context).toEqual({ contextWindow: 1_048_576 })
    expect(resolved.defaultMaxTokens).toBe(131_072)
    // 思考档位 = 目录声明 ∩ 合法枚举（按枚举强度序），默认档来自目录 `default`。
    expect(resolved.reasoning?.efforts.map((effort) => String(effort.id))).toEqual(['low', 'high', 'max'])
    expect(String(resolved.reasoning?.defaultEffort)).toBe('high')
  })

  it('resolveModel：目录缺窗口时**不得编 0**（也不得编输出上限）', async () => {
    const adapter = adapterOf({
      fetchRemoteCatalog: async () => jsonResponse(catalogOf([
        // 上游某天可能不再下发这两个字段；此时必须「不声明」，不能给 0/假数字。
        { model_id: 'GLM-5.3', thinking_mode: 'on' },
      ])),
    })
    const resolved = await adapter.resolveModel('deveco', 'GLM-5.3')
    expect(resolved.context).toBeUndefined()
    expect(resolved.defaultMaxTokens).toBeUndefined()
    // 目录没有 reasoning_effort 声明 ⇒ 不声明档位（不给「看起来能选」的假选择器）。
    expect(resolved.reasoning).toBeUndefined()
  })

  it('resolveModel：thinking_mode 非 on/configurable 的模型不给思考档位', async () => {
    const adapter = adapterOf({
      fetchRemoteCatalog: async () => jsonResponse(catalogOf([
        {
          model_id: 'plain-text-model',
          context_window: 8_192,
          output: 4_096,
          thinking_mode: 'off',
          // 即便声明了档位，非思考模型也不该给选择器。
          reasoning_effort: '{"level":["low","high"],"default":"high"}',
        },
      ])),
    })
    const resolved = await adapter.resolveModel('deveco', 'plain-text-model')
    expect(resolved.context).toEqual({ contextWindow: 8_192 })
    expect(resolved.reasoning).toBeUndefined()
  })

  it('模型白名单：目录外的模型被前置拒绝，文案里列出可选模型', async () => {
    // 白名单校验发生在发请求之前 ⇒ 这个用例里 fetch 一次都不该被调用。
    const captured = stubFetch(() => sseResponse([sseFrame('[DONE]')]))
    const error = await failureOf(adapterOf().stream(streamOptions({ model: 'GLM-5.3-typo' })))
    expect(error.code).toBe('INVALID_REQUEST')
    expect(error.message).toContain('GLM-5.3')
    expect(error.message).toContain('DeepSeek-V4.1-Flash-1017')
    expect(captured).toHaveLength(0)
  })
})

// ── 请求体 ──────────────────────────────────────────────────────────────

describe('DevecoAdapter 请求体', () => {
  it('stream 恒 true、max_tokens 按目录 output 夹取、Content-Type 是 JSON 而非事件流', async () => {
    const captured = stubFetch(() => sseResponse(chatFrames()))
    await collect(adapterOf().stream(streamOptions({ maxTokens: 999_999 })))
    const request = captured[0]
    expect(request.body.stream).toBe(true)
    // 【实测】超目录 output 不返回 400，而是 200 + 流内 ModelServiceError ⇒ 必须本地夹取。
    expect(request.body.max_tokens).toBe(131_072)
    // 宿主 UA/WAF 相关头不在这里断言；只锁「请求体是 JSON」这一条（写成事件流会全链路 400）。
    expect(request.headers['Content-Type']).toBe('application/json')
    expect(request.headers.Accept).toBe('*/*')
    // system 必须折进 messages[]（顶层 system 会被网关忽略）。
    const messages = request.body.messages as Array<Record<string, unknown>>
    expect(messages[0]?.role).toBe('user')
  })

  it('system 折成第一条 messages 成员', async () => {
    const captured = stubFetch(() => sseResponse(chatFrames()))
    await collect(adapterOf().stream(streamOptions({ system: '你是测试助手' })))
    const messages = captured[0].body.messages as Array<Record<string, unknown>>
    expect(messages[0]).toEqual({ role: 'system', content: '你是测试助手' })
    expect(messages[1]?.role).toBe('user')
  })

  it('tools 走 OpenAI function 包装；缺省 tool_choice 归一成 auto', async () => {
    const captured = stubFetch(() => sseResponse(chatFrames()))
    await collect(adapterOf().stream(streamOptions({
      tools: [{ name: 'read', description: '读文件', parameters: { type: 'object', properties: {} } }],
    })))
    const tools = captured[0].body.tools as Array<Record<string, unknown>>
    expect(tools).toHaveLength(1)
    expect(tools[0]).toMatchObject({ type: 'function', function: { name: 'read' } })
    const fn = tools[0].function as Record<string, unknown>
    expect(fn.parameters).toMatchObject({ type: 'object' })
    // 实测可用的形态就是 tools + tool_choice:"auto"；`GenerateOptions` 没有 tool_choice，
    // 故缺省归一成 auto（见下一条：对象形态必须降级成 required，否则上游 HTTP 400）。
    expect(captured[0].body.tool_choice).toBe('auto')
  })

  it('buildDevecoPayload：tool_choice 对象形态降级成 required（实测对象形态会 HTTP 400）', async () => {
    const { buildDevecoPayload } = await import('../../src/deveco-messages.js')
    const payload = buildDevecoPayload({
      model: 'GLM-5.3',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ name: 'read', description: '读文件', parameters: { type: 'object' } }],
      toolChoice: { type: 'function', function: { name: 'read' } },
    })
    expect(payload.tool_choice).toBe('required')
    // 预算：目录缺省的模型用兜底上限（8192）且不低于地板 128。
    expect(payload.max_tokens).toBe(8_192)
    expect(payload.stream).toBe(true)
  })
})

// ── 错误映射 ────────────────────────────────────────────────────────────

describe('DevecoAdapter 错误映射', () => {
  it('分类表：限流先按 type 判，"403" 不得被读成认证失败', () => {
    // 【实测】限流报文的 code 是字符串 "403"，语义却是限流 ⇒ 必须先判 type。
    expect(classifyDevecoFailureCode(normalizeDevecoError({
      error: {
        message: 'New session request rate exceeded. Please retry later or set up a custom model.',
        type: 'UserSessionLimitExceeded',
        code: '403',
      },
    }, 200))).toBe('QUOTA_EXCEEDED')
    expect(classifyDevecoFailureCode(normalizeDevecoError({
      error: { message: 'unknown model', type: 'InvalidModel', code: '403' },
    }, 200))).toBe('INVALID_REQUEST')
    expect(classifyDevecoFailureCode(normalizeDevecoError({
      error: { message: 'invalid accessToken.', code: '4016' },
    }, 200))).toBe('AUTH')
    expect(classifyDevecoFailureCode(undefined)).toBe('SERVER')
  })

  it('★ 上游裸网关 HTML 页（413 / 5xx）⇒ UPSTREAM，不让宿主白重试 5 次', () => {
    const html = '<!DOCTYPE html> <html> <head> <title>Error</title> </head> <body> <h1>An error occurred.</h1> </body> </html>'
    expect(classifyDevecoFailureCode(normalizeDevecoError(html, 413))).toBe('UPSTREAM')
    expect(classifyDevecoFailureCode(normalizeDevecoError(html, 503))).toBe('UPSTREAM')
    // 非 HTML 的 5xx 文本（如 "boom"）保持 SERVER，不误伤既有语义
    expect(classifyDevecoFailureCode(normalizeDevecoError('boom', 503))).toBe('SERVER')
    // 仍是 JSON 业务 5xx（ModelServiceError）时保持 SERVER，不误伤
    expect(classifyDevecoFailureCode(normalizeDevecoError({
      error: { message: 'model service error', type: 'ModelServiceError' },
    }, 500))).toBe('SERVER')
  })

  it('★★ UserSessionLimitExceeded（200 + 流内 error）⇒ QUOTA_EXCEEDED，不是 AUTH/403', async () => {
    stubFetch(() => sseResponse([
      sseFrame({
        error: {
          message: 'New session request rate exceeded. Please retry later or set up a custom model.',
          type: 'UserSessionLimitExceeded',
          code: '403',
        },
      }),
    ]))
    const error = await failureOf(adapterOf().stream(streamOptions()))
    expect(error.code).toBe('QUOTA_EXCEEDED')
    // 反向断言：这条报文**绝不能**落到认证失败（那会触发换号/重登，而真相是退避即可）。
    expect(error.code).not.toBe('AUTH')
    // 上游是 200，故不该上报 HTTP 状态（上报 403 会让 UI 显示「无权限」）。
    expect(error.failure?.status).toBeUndefined()
    // 冷却 60 s 经 providerRetryAfterMs 冒泡（【实测】40–60 s 闸门）。
    expect(error.failure?.providerRetryAfterMs).toBe(60_000)
  })

  it('InvalidModel（200 + 流内 error）⇒ INVALID_REQUEST', async () => {
    stubFetch(() => sseResponse([
      sseFrame({ error: { message: 'model not found', type: 'InvalidModel', code: '403' } }),
    ]))
    const error = await failureOf(adapterOf().stream(streamOptions()))
    expect(error.code).toBe('INVALID_REQUEST')
    expect(error.code).not.toBe('AUTH')
    expect(error.message).toContain('model not found')
  })

  it('裸 errorCode:4016（200 + application/json）⇒ AUTH 且刷新一次后重试成功', async () => {
    let credential = { access_token: 'access-old', user_id: '100000000000000001' }
    const refreshCalls: string[] = []
    const captured = stubFetch((request) => {
      if (request.headers.Authorization === 'Bearer access-old') {
        return jsonResponse({ errorCode: 4016, errorMsg: 'invalid accessToken.', session: {}, id: 'x' })
      }
      return sseResponse(chatFrames('好'))
    })
    const chunks = await collect(adapterOf({
      resolveCredential: async () => credential,
      refresh: async () => {
        refreshCalls.push('refreshed')
        credential = { access_token: 'access-new', user_id: '100000000000000001' }
      },
    }).stream(streamOptions()))
    expect(refreshCalls).toHaveLength(1)
    expect(captured).toHaveLength(2)
    expect(captured[0]?.headers.Authorization).toBe('Bearer access-old')
    expect(captured[1]?.headers.Authorization).toBe('Bearer access-new')
    expect(chunks.some((chunk) => chunk.type === 'text-delta' && chunk.text === '好')).toBe(true)
  })

  it('HTTP 400 + 顶层 message（无 error 键）⇒ INVALID_REQUEST 且保留 400 状态', async () => {
    stubFetch(() => jsonResponse({
      message: 'Cannot deserialize value of type ToolChoiceMode from Object value',
    }, 400))
    const error = await failureOf(adapterOf().stream(streamOptions()))
    expect(error.code).toBe('INVALID_REQUEST')
    expect(error.failure?.status).toBe(400)
  })

  it('HTTP 5xx ⇒ 服务器类', async () => {
    stubFetch(() => new Response('boom', { status: 503 }))
    const error = await failureOf(adapterOf().stream(streamOptions()))
    expect(error.code).toBe('SERVER')
    expect(error.failure?.status).toBe(503)
  })
})

// ── SSE 消费 ────────────────────────────────────────────────────────────

describe('DevecoAdapter SSE 消费', () => {
  it('id: 行被忽略、空 data: 帧跳过、usage 只取末帧且先于 finish', async () => {
    const frames = [
      sseFrame({
        choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
        usage: { prompt_tokens: 9, completion_tokens: 1, total_tokens: 10 },
      }, { id: 1 }),
      // 空 data 帧（限流场景实测出现过）：不能让它炸掉 JSON 解析。
      'data: \n\n',
      sseFrame({
        choices: [{ index: 0, delta: { content: '你好' }, finish_reason: null }],
        usage: { prompt_tokens: 500, completion_tokens: 2, total_tokens: 502 },
      }, { id: 2 }),
      sseFrame({
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        // 末帧：与前面两帧刻意不同 ⇒ 断言只采纳这一份（累加会翻倍）。
        usage: {
          prompt_tokens: 1_234,
          completion_tokens: 7,
          total_tokens: 1_241,
          prompt_tokens_details: { cached_tokens: 1_000 },
          completion_tokens_details: { reasoning_tokens: 5 },
        },
      }, { id: 3 }),
      sseFrame('[DONE]'),
    ]
    stubFetch(() => sseResponse(frames))
    const chunks = await collect(adapterOf().stream(streamOptions()))

    // `id:` 行不影响解析：正文恰好一次「你好」。
    const textDeltas = chunks.filter((chunk) => chunk.type === 'text-delta')
    expect(textDeltas.map((chunk) => chunk.text)).toEqual(['你好'])

    const usages = chunks.filter((chunk) => chunk.type === 'usage')
    expect(usages).toHaveLength(1)
    expect(usages[0]?.usage).toEqual({
      inputTokens: 234, // 1234 − 1000 命中缓存（宿主契约：三项互斥）
      outputTokens: 7,
      cacheReadTokens: 1_000,
      reasoningTokens: 5,
    })
    const usageAt = chunkTypes(chunks).indexOf('usage')
    const finishAt = chunkTypes(chunks).indexOf('finish')
    expect(usageAt).toBeGreaterThan(-1)
    expect(finishAt).toBeGreaterThan(usageAt)

    const finish = chunks[finishAt] as { reason?: { kind?: string } }
    expect(finish.reason?.kind).toBe('stop')
    // 正常收尾要有 block-start / text-delta / block-end 三段（顺序见宿主契约）。
    expect(chunkTypes(chunks).slice(0, 3)).toEqual(['block-start', 'text-delta', 'block-end'])
  })

  it('未见 [DONE] ⇒ 传输中断必须报错（不得当成正常结束）', async () => {
    stubFetch(() => sseResponse([
      sseFrame({ choices: [{ index: 0, delta: { content: '半句话' }, finish_reason: null }] }, { id: 1 }),
    ]))
    const error = await failureOf(adapterOf().stream(streamOptions()))
    expect(error.code).toBe('TRANSPORT')
    expect(error.message).toContain('[DONE]')
  })

  it('event: error 帧（裸错误对象、无 error 键）也当错误', async () => {
    stubFetch(() => sseResponse([
      sseFrame({ message: 'upstream exploded', type: 'ModelServiceError', code: '403' }, { event: 'error' }),
    ]))
    const error = await failureOf(adapterOf().stream(streamOptions()))
    expect(error.code).toBe('SERVER')
    expect(error.message).toContain('upstream exploded')
  })

  it('★ 孤立的 event: error（其后没有 data:）不得串到下一帧上（帧边界清掉待定事件）', async () => {
    // 形态：上游先发了一行 `event: error` 就断在该帧里（没有 data: 行），
    // 随后下一帧是一个**完全正常**的正文帧。
    // 若 `event:` 残留到下一帧，这个正常帧会被按 error 事件解析 ⇒ 一次成功的回复被判成失败。
    stubFetch(() => sseResponse([
      'event: error\n\n',
      ...chatFrames('正常回复'),
    ]))
    const chunks = await collect(adapterOf().stream(streamOptions()))
    expect(chunks.some((chunk) => chunk.type === 'text-delta' && chunk.text === '正常回复')).toBe(true)
    expect(chunks.at(-1)?.type).toBe('finish')
  })

  it('tool_calls 按 index 累积 arguments 字符串，block-end 里保持原始 JSON', async () => {
    const frames = [
      sseFrame({
        choices: [{
          index: 0,
          delta: {
            tool_calls: [{
              index: 0,
              id: 'call_1',
              type: 'function',
              function: { name: 'read', arguments: '{"pa' },
            }],
          },
          finish_reason: null,
        }],
      }, { id: 1 }),
      sseFrame({
        choices: [{
          index: 0,
          delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"/a"}' } }] },
          finish_reason: null,
        }],
      }, { id: 2 }),
      sseFrame({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }, { id: 3 }),
      sseFrame('[DONE]'),
    ]
    stubFetch(() => sseResponse(frames))
    const chunks = await collect(adapterOf().stream(streamOptions({ maxTokens: 600 })))
    const toolDelta = chunks.find((chunk) => chunk.type === 'tool-call-delta')
    expect(toolDelta).toMatchObject({ id: 'call_1', name: 'read', argumentsDelta: '{"pa' })
    const toolEnd = chunks.find(
      (chunk) => chunk.type === 'block-end'
        && (chunk.block as { type?: string } | undefined)?.type === 'tool-call',
    )
    expect((toolEnd?.block as { arguments?: string } | undefined)?.arguments).toBe('{"path":"/a"}')
    const finish = chunks.find((chunk) => chunk.type === 'finish') as { reason?: { kind?: string } }
    expect(finish.reason?.kind).toBe('tool-calls')
  })

  it('finish_reason=length ⇒ 宿主 FinishReason 是 max-tokens', async () => {
    stubFetch(() => sseResponse([
      sseFrame({ choices: [{ index: 0, delta: { content: '说了一半' }, finish_reason: null }] }, { id: 1 }),
      sseFrame({ choices: [{ index: 0, delta: {}, finish_reason: 'length' }] }, { id: 2 }),
      sseFrame('[DONE]'),
    ]))
    const chunks = await collect(adapterOf().stream(streamOptions({ maxTokens: 600 })))
    const finish = chunks.find((chunk) => chunk.type === 'finish') as { reason?: { kind?: string } }
    expect(finish.reason?.kind).toBe('max-tokens')
  })

  it('abort：已取消的 signal 不得产出任何帧', async () => {
    stubFetch(() => sseResponse(chatFrames()))
    const controller = new AbortController()
    controller.abort()
    const chunks: Array<Record<string, unknown>> = []
    await expect((async () => {
      for await (const chunk of adapterOf().stream(streamOptions({ signal: controller.signal }))) {
        chunks.push(chunk as Record<string, unknown>)
      }
    })()).rejects.toBeTruthy()
    expect(chunks).toHaveLength(0)
  })

  it('名字不可用的 tool-call 被丢弃，且本步报 max-tokens（不得报 tool-calls 空执行）', async () => {
    const frames = [
      sseFrame({
        choices: [{
          index: 0,
          delta: { tool_calls: [{ index: 0, id: 'call_x', type: 'function', function: { arguments: '{}' } }] },
          finish_reason: null,
        }],
      }, { id: 1 }),
      sseFrame({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }, { id: 2 }),
      sseFrame('[DONE]'),
    ]
    stubFetch(() => sseResponse(frames))
    const chunks = await collect(adapterOf().stream(streamOptions({ maxTokens: 600 })))
    // 名字空 ⇒ 一个 tool-call chunk 都不发（否则宿主会执行 `unknown tool ""` 并持久化坏块）。
    expect(chunks.some((chunk) => chunk.type === 'tool-call-delta')).toBe(false)
    const finish = chunks.find((chunk) => chunk.type === 'finish') as { reason?: { kind?: string } }
    expect(finish.reason?.kind).toBe('max-tokens')
  })

  it('finish=stop 且三者全空 ⇒ 收尾是 EMPTY_RESPONSE（复用共享判据）', async () => {
    stubFetch(() => sseResponse([
      sseFrame({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }, { id: 1 }),
      sseFrame('[DONE]'),
    ]))
    const chunks = await collect(adapterOf().stream(streamOptions()))
    const finish = chunks.find((chunk) => chunk.type === 'finish') as {
      reason?: { kind?: string, failure?: { code?: string } }
    }
    expect(finish.reason?.kind).toBe('error')
    expect(finish.reason?.failure?.code).toBe('EMPTY_RESPONSE')
  })
})

// ── 会话池 ──────────────────────────────────────────────────────────────

describe('DevecoAdapter 会话池', () => {
  it('★★★ 同一 DSH 会话复用同一上游 Session-Id，Chat-Id 稳定绑定；x-deveco-request 每请求新生成', async () => {
    const captured = stubFetch(() => sseResponse(chatFrames()))
    const adapter = adapterOf()
    await collect(adapter.stream(streamOptions({ sessionId: 'dsh-session-1' })))
    await collect(adapter.stream(streamOptions({ sessionId: 'dsh-session-1' })))
    await collect(adapter.stream(streamOptions({ sessionId: 'dsh-session-2' })))

    expect(captured).toHaveLength(3)
    expect(captured[1]?.headers['Session-Id']).toBe(captured[0]?.headers['Session-Id'])
    // 1 Session-Id : 1 Chat-Id : N x-deveco-request
    expect(captured[1]?.headers['Chat-Id']).toBe(captured[0]?.headers['Chat-Id'])
    expect(captured[2]?.headers['Session-Id']).not.toBe(captured[0]?.headers['Session-Id'])
    expect(captured[2]?.headers['Chat-Id']).not.toBe(captured[0]?.headers['Chat-Id'])
    expect(captured[1]?.headers['x-deveco-request']).not.toBe(captured[0]?.headers['x-deveco-request'])
    // 上游 ID 形状照官方 CLI（`ses_` 前缀），会话头两处一致。
    expect(captured[0]?.headers['Session-Id']).toMatch(/^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/u)
    expect(captured[0]?.headers['x-deveco-session']).toBe(captured[0]?.headers['Session-Id'])
  })

  it('没有 sessionId 时退化为账号级单会话（连续两次复用同一个）', async () => {
    const captured = stubFetch(() => sseResponse(chatFrames()))
    const adapter = adapterOf()
    await collect(adapter.stream(streamOptions()))
    await collect(adapter.stream(streamOptions()))
    expect(captured[1]?.headers['Session-Id']).toBe(captured[0]?.headers['Session-Id'])
    // 账号级会话与某个 DSH 会话的会话池不共享（键不同）。
    await collect(adapter.stream(streamOptions({ sessionId: 'dsh-session-1' })))
    expect(captured[2]?.headers['Session-Id']).not.toBe(captured[0]?.headers['Session-Id'])
  })

  it('新建会话之间必须等够最小间隔（注入假 sleep，绝不再真的等 12 s）', async () => {
    const captured = stubFetch(() => sseResponse(chatFrames()))
    const clock = fakeClock(0)
    const adapter = adapterOf({ now: clock.now, sleep: clock.sleep })
    await collect(adapter.stream(streamOptions({ sessionId: 'dsh-a' })))
    // 第一个会话：没有前序，不需要等待。
    expect(clock.sleeps).toEqual([])
    await collect(adapter.stream(streamOptions({ sessionId: 'dsh-b' })))
    // 第二个会话：正好等一个闸门间隔（12 s ≈ 5 次/分钟）。
    expect(clock.sleeps).toEqual([DEVECO.newSessionMinGapMs])
    expect(captured[1]?.headers['Session-Id']).not.toBe(captured[0]?.headers['Session-Id'])
  })

  it('会话 TTL 到期后轮换新的 Session-Id', async () => {
    const captured = stubFetch(() => sseResponse(chatFrames()))
    const clock = fakeClock(0)
    const adapter = adapterOf({ now: clock.now, sleep: clock.sleep })
    await collect(adapter.stream(streamOptions({ sessionId: 'dsh-a' })))
    // 推进超过 TTL（+1 ms 避开边界）⇒ 下一次必须新建上游会话。
    clock.advance(DEVECO.sessionTtlMs + 1)
    await collect(adapter.stream(streamOptions({ sessionId: 'dsh-a' })))
    expect(captured[1]?.headers['Session-Id']).not.toBe(captured[0]?.headers['Session-Id'])
  })
})

// ── 思考开关 ────────────────────────────────────────────────────────────

describe('DevecoAdapter 思考开关', () => {
  it('预算 < 512 不发 thinking；≥ 512 发 {type:"enabled"}；非法档位整条不发', async () => {
    const captured = stubFetch(() => sseResponse(chatFrames()))
    const adapter = adapterOf()
    await collect(adapter.stream(streamOptions({ maxTokens: DEVECO_MIN_THINKING_MAX_TOKENS - 1 })))
    expect(captured[0]?.body.thinking).toBeUndefined()
    await collect(adapter.stream(streamOptions({
      maxTokens: DEVECO_MIN_THINKING_MAX_TOKENS,
      reasoningEffort: 'high',
    })))
    expect(captured[1]?.body.thinking).toEqual({ type: 'enabled' })
    expect(captured[1]?.body.reasoning_effort).toBe('high')
    // `off` 是**非法值**（实测 200 + BadRequest）⇒ 整个字段不发。
    await collect(adapter.stream(streamOptions({ maxTokens: 600, reasoningEffort: 'off' })))
    expect(captured[2]?.body.reasoning_effort).toBeUndefined()
    // 目录没声明的档位（如 medium）同样整条不发。
    await collect(adapter.stream(streamOptions({ maxTokens: 600, reasoningEffort: 'medium' })))
    expect(captured[3]?.body.reasoning_effort).toBeUndefined()
  })
})

// ── 图片模态准入 ────────────────────────────────────────────────────────

describe('DevecoAdapter 图片准入', () => {
  const imageMessages = [{
    role: 'user',
    content: [
      { type: 'text', text: '这是什么颜色？' },
      { type: 'image', attachment: { attachmentId: 'att-1' } },
    ],
  }]

  it('★★ 非多模态模型收到图片 ⇒ UNSUPPORTED_CONTENT（请求根本不发）', async () => {
    const captured = stubFetch(() => sseResponse(chatFrames()))
    const error = await failureOf(adapterOf({
      readImage: async () => ({ data: Uint8Array.from([1, 2, 3]), mediaType: 'image/png' }),
    }).stream(streamOptions({ model: 'GLM-5.3', messages: imageMessages })))
    expect(error.code).toBe('UNSUPPORTED_CONTENT')
    expect(captured).toHaveLength(0)
  })

  it('tool-result 内嵌图片同样被递归扫到（漏掉就是「图被静默丢掉」）', async () => {
    const captured = stubFetch(() => sseResponse(chatFrames()))
    const error = await failureOf(adapterOf({
      readImage: async () => ({ data: Uint8Array.from([1, 2, 3]), mediaType: 'image/png' }),
    }).stream(streamOptions({
      model: 'GLM-5.3',
      messages: [
        { role: 'user', content: [{ type: 'text', text: '看工具截图' }] },
        {
          role: 'user',
          content: [{
            type: 'tool-result',
            toolCallId: 'call_1',
            content: [
              { type: 'text', text: '截图如下' },
              { type: 'image', attachment: { attachmentId: 'att-inner' } },
            ],
          }],
        },
      ],
    })))
    expect(error.code).toBe('UNSUPPORTED_CONTENT')
    expect(captured).toHaveLength(0)
  })

  it('多模态模型（DeepSeek）收到图片 ⇒ 透传 image_url（data URL）', async () => {
    const bytes = Uint8Array.from([137, 80, 78, 71])
    const captured = stubFetch(() => sseResponse(chatFrames('白色')))
    const chunks = await collect(adapterOf({
      readImage: async () => ({ data: bytes, mediaType: 'image/png' }),
    }).stream(streamOptions({ messages: imageMessages })))
    const messages = captured[0]?.body.messages as Array<Record<string, unknown>>
    const parts = messages.flatMap((message) =>
      Array.isArray(message.content) ? message.content as Array<Record<string, unknown>> : [])
    const imagePart = parts.find((part) => part.type === 'image_url')
    expect(imagePart).toEqual({
      type: 'image_url',
      image_url: { url: `data:image/png;base64,${Buffer.from(bytes).toString('base64')}` },
    })
    expect(chunks.some((chunk) => chunk.type === 'text-delta')).toBe(true)
  })
})

// ── 空回复 ──────────────────────────────────────────────────────────────

describe('DevecoAdapter 空回复', () => {
  it('finish=length + 正文空 + reasoning 非空 ⇒ 抛可读错误（提示提高 max_tokens）', async () => {
    stubFetch(() => sseResponse([
      sseFrame({
        choices: [{ index: 0, delta: { reasoning_content: '让我想想这个问题的答案…' }, finish_reason: null }],
      }, { id: 1 }),
      sseFrame({
        choices: [{ index: 0, delta: {}, finish_reason: 'length' }],
        usage: { prompt_tokens: 9, completion_tokens: 600 },
      }, { id: 2 }),
      sseFrame('[DONE]'),
    ]))
    const error = await failureOf(adapterOf().stream(streamOptions({ maxTokens: 600 })))
    expect(error.code).toBe('REASONING_ONLY')
    expect(error.message).toContain('max_tokens')
    expect(error.message).toContain('思考')
  })
})

// ── 共享目录骨架接线 ────────────────────────────────────────────────────

describe('DevecoAdapter 共享目录骨架接线', () => {
  it('用户关闭的模型从 listModels 消失（骨架黑名单过滤），其余仍在', async () => {
    // 对照组：没关任何模型 ⇒ 远端目录的暴露列表两条都在。
    const open = await adapterOf({ accountPool: makeAccountPool() }).listModels('deveco')
    expect(open.map((model) => model.id)).toEqual(['DeepSeek-V4.1-Flash-1017', 'GLM-5.3'])

    const filtered = await adapterOf({
      accountPool: makeAccountPool({ disabledModels: { deveco: { 'GLM-5.3': true } } }),
    }).listModels('deveco')
    expect(filtered.map((model) => model.id)).toEqual(['DeepSeek-V4.1-Flash-1017'])
  })

  it('供应商整体关闭 ⇒ 目录为空（骨架的意图判据，不靠目录快照里的黑名单）', async () => {
    // ⚠️ 每条空数组断言都带对照组：否则「目录本就为空」会让本用例假绿。
    const open = await adapterOf({ accountPool: makeAccountPool() }).listModels('deveco')
    expect(open.length).toBeGreaterThan(0)

    const closed = await adapterOf({
      accountPool: makeAccountPool({ providerClosed: { deveco: true } }),
    }).listModels('deveco')
    expect(closed).toEqual([])
  })

  it('没有已登录账号 ⇒ 目录为空（骨架门控；对照组有账号时非空）', async () => {
    const open = await adapterOf({ accountPool: makeAccountPool() }).listModels('deveco')
    expect(open.length).toBeGreaterThan(0)

    // 账号条目与凭据都不存在 ⇒ `providerCatalogVisible` 判「没有已登录账号」。
    const anonymous = await adapterOf({
      accountPool: makeAccountPool({ accounts: [] }),
    }).listModels('deveco')
    expect(anonymous).toEqual([])
  })

  it('listAllModels：**同步**、冷缓存非空、有缓存时摊平全量且不受用户黑名单影响', async () => {
    // 冷缓存（全新适配器、还没读过远端）⇒ 兜底表，**不得为空**（否则设置页
    // 会把整个 provider 误判成「已关闭」）。
    const coldAdapter = adapterOf()
    const cold = coldAdapter.listAllModels()
    expect(cold).not.toBeInstanceOf(Promise)
    expect(cold.map((model) => model.id)).toEqual(DEVECO_FALLBACK_MODELS.map((model) => model.id))

    // 有远端缓存：远端目录 3 条（含服务端 blacklist 的 Qwen ⇒ 暴露 2 条），
    // 再关掉 GLM ⇒ `listModels` 只剩 1 条；但 `listAllModels` 是设置页的
    // 「显示列表」，**必须**仍列出被关掉的那条（否则用户永远无法重新打开它）。
    const adapter = adapterOf({
      accountPool: makeAccountPool({ disabledModels: { deveco: { 'GLM-5.3': true } } }),
    })
    const listed = await adapter.listModels('deveco')
    expect(listed.map((model) => model.id)).toEqual(['DeepSeek-V4.1-Flash-1017'])
    const all = adapter.listAllModels()
    expect(all).not.toBeInstanceOf(Promise)
    expect(all.map((model) => model.id)).toEqual(['DeepSeek-V4.1-Flash-1017', 'GLM-5.3'])
  })

  it('骨架与 stream 共用同一份目录读数（远端目录只拉一次，不出现第二份拉取）', async () => {
    let catalogFetches = 0
    const adapter = adapterOf({
      accountPool: makeAccountPool(),
      fetchRemoteCatalog: async () => {
        catalogFetches += 1
        return catalogResponse()
      },
    })
    stubFetch(() => sseResponse(chatFrames()))
    await adapter.listModels('deveco')
    await adapter.resolveModel('deveco', 'GLM-5.3')
    await collect(adapter.stream(streamOptions()))
    // 三条路径（骨架目录 / 骨架解析 / 推理）都经 `catalogFor()` 那一份 TTL 缓存。
    expect(catalogFetches).toBe(1)
  })
})

// ── DSML 标记归一化 ─────────────────────────────────────────────────────

/** 全角竖线 U+FF5C —— DSML 标记的定界符（用转义写，避免肉眼把双竖线看混）。 */
const PIPE = '\uFF5C'

describe('DevecoAdapter DSML 标记归一化', () => {
  it('正文里的双竖线 DSML 标记跨帧到达也被归一化（text-delta 已清洗）', async () => {
    stubFetch(() => sseResponse([
      // 坏标记被上游**切在两帧中间**：逐帧 replace 会各自只见半截模式。
      sseFrame({
        choices: [{ index: 0, delta: { content: `先看看。<${PIPE}${PIPE}DS` }, finish_reason: null }],
      }, { id: 1 }),
      sseFrame({
        choices: [{ index: 0, delta: { content: `ML${PIPE}${PIPE}invoke name="read">` }, finish_reason: null }],
      }, { id: 2 }),
      sseFrame({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }, { id: 3 }),
      sseFrame('[DONE]'),
    ]))
    const chunks = await collect(adapterOf().stream(streamOptions()))
    const textDeltas = chunks.filter((chunk) => chunk.type === 'text-delta')
    const joined = textDeltas.map((chunk) => String(chunk.text)).join('')
    // 归一化后的形状：单竖线开/闭标签。
    expect(joined).toBe(`先看看。<${PIPE}DSML${PIPE}invoke name="read">`)
    // 反向断言：任何一帧里都不得残留双竖线。
    expect(joined).not.toContain(`${PIPE}${PIPE}`)
    // `block-end` 是权威覆盖 —— 它里面的文本同样必须是清洗后的。
    const textEnd = chunks.find(
      (chunk) => chunk.type === 'block-end'
        && (chunk.block as { type?: string } | undefined)?.type === 'text',
    )
    expect((textEnd?.block as { text?: string } | undefined)?.text).toBe(joined)
  })

  it('★ 流尾可能构成标记前缀的字符经 flush 下发（不丢尾部字符）', async () => {
    stubFetch(() => sseResponse([
      // 结尾的 `<｜` 会被归一化器扣住（可能是坏标记的前半截）⇒ 必须靠 flush 放行。
      sseFrame({
        choices: [{ index: 0, delta: { content: `结束<${PIPE}` }, finish_reason: null }],
      }, { id: 1 }),
      sseFrame({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }, { id: 2 }),
      sseFrame('[DONE]'),
    ]))
    const chunks = await collect(adapterOf().stream(streamOptions()))
    const textDeltas = chunks.filter((chunk) => chunk.type === 'text-delta')
    expect(textDeltas.map((chunk) => String(chunk.text)).join('')).toBe(`结束<${PIPE}`)
    // 必然是「已放行部分 + flush 的尾巴」两帧：证明扣住的字符是延迟、不是丢失。
    expect(textDeltas).toHaveLength(2)
  })
})
