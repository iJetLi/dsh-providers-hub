/**
 * DevEco Code 配额耗尽换号（GitHub #295，2026-12-24）。
 *
 * ## 实测报文（报障者提供，已核实）
 *
 * `POST /sse/codeGenie/maas/v2/chat/completions` → **HTTP 403 application/json**：
 * `{"error":{"message":"You have used up your free quota for the current cycle
 * (used 100257104 tokens). Your quota will automatically reset at 2026-12-25 00:00:00.
 * For a higher quota, please complete real-name verification.",
 * "type":"QuotaExhausted","code":"403"}}`
 *
 * 修复前 `classifyDevecoFailureCode` 不认 `QuotaExhausted` ⇒ `devecoErrorStatus` 403
 * ⇒ `SERVER` ⇒ 不写 `modelRateLimits`、不换号。
 *
 * ## 两型 `QUOTA_EXCEEDED` 的动作（本组最要紧的不变式）
 *
 * | 上游 type | 写 modelRateLimits | 换号 | 退避 |
 * |---|---|---|---|
 * | `UserSessionLimitExceeded`（新建会话闸） | **不写** | **不换** | `providerRetryAfterMs = 60s` |
 * | `QuotaExhausted`（账号 free quota 用尽） | **写**（account+model） | **换** | 全池耗尽按 resetAt |
 *
 * 两型同码 ⇒ 区分靠 `LlmError.cause` 上的结构化标记（`DevecoQuotaExhaustedError`），
 * 不靠 message 正则。本文件对两型都做正向 + 反向对照。
 *
 * ## 判别力设计
 *
 * - 「换了号」看**第二发的 Authorization token**（只看错误码在修复前后完全一致）；
 * - 池替身与真实 `AccountPool` 同形：**尊重 `exclude` + 按 `modelId` 过滤
 *   `modelRateLimits`（空串短路）**——缺任一条，「漏传 tried / 空 modelId」的
 *   变异就无牙（见 `accio-account-rotation.spec.ts` 的教训）；
 * - `enforceLimits: false` 的池用于证明 **`tried` 排除本身**有效（标记写失败 /
 *   池视图陈旧时仍不会无限循环）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DevecoAdapter,
  DevecoQuotaExhaustedError,
  classifyDevecoFailureCode,
  clearDevecoCatalogCache,
  devecoQuotaResetAtMs,
  devecoQuotaResetAtOf,
  formatDevecoQuotaResetAt,
  isDevecoQuotaExhausted,
} from '../../src/deveco-adapter.js'
import { normalizeDevecoError, type DevecoCredential } from '../../src/deveco.js'
import { DEVECO } from '../../src/deveco-product.js'
import { nextUtc8DayStartMs } from '../../src/model-queue.js'
import { apply } from '../../src/index.js'

// ── fixtures ────────────────────────────────────────────────────────────

const MODEL = 'DeepSeek-V4.1-Flash-1017'

/** 报障原文里的重置时刻 `2026-12-25 00:00:00` 是 **UTC+8 本地时间** ⇒ UTC 2026-12-24T16:00:00Z。 */
const RESET_AT_MS = Date.UTC(2026, 11, 24, 16, 0, 0)

/** 假时钟起点：UTC+8 2026-12-23 16:50（刻意不在「离重置只剩几小时」处，见 resetAt 用例）。 */
const NOW_MS = Date.UTC(2026, 11, 23, 8, 50, 0)

const QUOTA_MESSAGE = 'You have used up your free quota for the current cycle (used 100257104 tokens). '
  + 'Your quota will automatically reset at 2026-12-25 00:00:00. For a higher quota, please complete real-name verification.'

/** 实测报文（HTTP 403 application/json）。 */
function quotaBody(): unknown {
  return { error: { message: QUOTA_MESSAGE, type: 'QuotaExhausted', code: '403' } }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function quota403(): Response {
  return jsonResponse(quotaBody(), 403)
}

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

/** 目录 fixture（2 个模型；与生产目录同一形状）。 */
function catalogResponse(): Response {
  return jsonResponse({
    code: 200,
    success: true,
    body: {
      version: 19,
      inner_models: [{
        protocol: 'openai',
        group_name: 'mep',
        model_configs: [
          {
            model_id: MODEL,
            context_window: 1_048_576,
            output: 131_072,
            thinking_mode: 'on',
            input_modalities: ['text', 'image'],
            tool_choice: 'required',
            tool_call_mode: 'tool_calls',
          },
          {
            model_id: 'GLM-5.3',
            context_window: 170_000,
            output: 32_000,
            thinking_mode: 'on',
            input_modalities: ['text'],
          },
        ],
        task_default_model_map: { blacklist: '' },
      }],
      outer_models: [],
    },
  })
}

/** 正常出字的一轮 SSE（text-delta + stop + [DONE]）。 */
function successResponse(text = '切换成功'): Response {
  return sseResponse([
    sseFrame({ choices: [{ index: 0, delta: { content: text }, finish_reason: null }] }, { id: 1 }),
    sseFrame({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }, { id: 2 }),
    sseFrame('[DONE]'),
  ])
}

/** HTTP 200 + SSE 流内 `UserSessionLimitExceeded`（新建会话闸的既有实测形态）。 */
function sessionLimitFrameResponse(): Response {
  return sseResponse([
    sseFrame({
      error: {
        message: 'New session request rate exceeded. Please retry later or set up a custom model.',
        type: 'UserSessionLimitExceeded',
        code: '403',
      },
    }, { id: 1 }),
  ])
}

/** 已经吐出正文 chunk 后，同一流里再报 `QuotaExhausted`。 */
function midStreamQuotaResponse(): Response {
  return sseResponse([
    sseFrame({ choices: [{ index: 0, delta: { content: '前半段' }, finish_reason: null }] }, { id: 1 }),
    sseFrame({ error: { message: QUOTA_MESSAGE, type: 'QuotaExhausted', code: '403' } }, { id: 2 }),
  ])
}

interface TestAccount {
  readonly id: string
  readonly token: string
  readonly userId: string
}

const ACCT1: TestAccount = { id: 'deveco-account-1', token: 'access-token-1', userId: 'user-1' }
const ACCT2: TestAccount = { id: 'deveco-account-2', token: 'access-token-2', userId: 'user-2' }

interface Clock {
  now: () => number
  sleep: (ms: number) => Promise<void>
  advance: (ms: number) => void
  sleeps: number[]
}

function makeClock(start = NOW_MS): Clock {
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

interface PickRecord {
  provider: string
  modelId: string
  /** `null` = 没传 exclude（`resolveCredential` 的初次取号就是这种）。 */
  exclude: string[] | null
}

interface MarkRecord {
  accountId: string
  modelId: string
  resetAtMs: number
}

/**
 * 与真实 `AccountPool` 同形的池替身。
 *
 * ⚠️ **两条腿都必须实现**（否则对应变异无牙）：
 * ① 尊重 `exclude`（`tried` 靠它生效）；
 * ② 按 `modelId` 过滤 `modelRateLimits`，`modelId === ''` 短路（真实池的
 *    `if (modelId.length === 0) return true`）。
 */
function makePool(
  accounts: readonly TestAccount[],
  options: { enforceLimits?: boolean, now: () => number } = { now: () => NOW_MS },
): { pool: never, picks: PickRecord[], marks: MarkRecord[], limits: Map<string, Record<string, number>> } {
  const enforceLimits = options.enforceLimits !== false
  const picks: PickRecord[] = []
  const marks: MarkRecord[] = []
  const limits = new Map<string, Record<string, number>>()
  const pool = {
    findAccountIdByCredential: async (provider: string, token: string): Promise<string> =>
      provider === 'deveco' ? (accounts.find((account) => account.token === token)?.id ?? '') : '',
    updateModelRateLimit: async (accountId: string, modelId: string, resetAtMs: number): Promise<void> => {
      marks.push({ accountId, modelId, resetAtMs })
      limits.set(accountId, { ...(limits.get(accountId) ?? {}), [modelId]: resetAtMs })
    },
    getAvailableAccount: async (
      provider: string,
      modelId: string,
      exclude?: ReadonlySet<string>,
    ): Promise<{ entry: { id: string }, credential: DevecoCredential } | null> => {
      picks.push({ provider, modelId, exclude: exclude === undefined ? null : [...exclude] })
      for (const account of accounts) {
        if (exclude?.has(account.id) === true) continue
        if (enforceLimits && modelId.length > 0) {
          const until = limits.get(account.id)?.[modelId]
          if (until !== undefined && until > options.now()) continue
        }
        return {
          entry: { id: account.id },
          credential: { access_token: account.token, user_id: account.userId },
        }
      }
      return null
    },
  }
  return { pool: pool as never, picks, marks, limits }
}

interface FetchRecord {
  authorization: string
  sessionId: string
  chatId: string
  requestId: string
  body: Record<string, unknown>
}

interface HarnessOptions {
  accounts?: readonly TestAccount[]
  responses: Array<Response | ((call: number) => Response)>
  enforceLimits?: boolean
  refresh?: (request: { provider: string, signal?: AbortSignal }) => Promise<void>
}

function harness(options: HarnessOptions): {
  adapter: DevecoAdapter
  clock: Clock
  fetchCalls: FetchRecord[]
  resolveRequests: Array<{ provider: string, modelId?: string }>
  picks: PickRecord[]
  marks: MarkRecord[]
  limits: Map<string, Record<string, number>>
} {
  const accounts = options.accounts ?? [ACCT1, ACCT2]
  const clock = makeClock()
  const { pool, picks, marks, limits } = makePool(accounts, { enforceLimits: options.enforceLimits, now: clock.now })
  const fetchCalls: FetchRecord[] = []
  const queue = [...options.responses]
  vi.stubGlobal('fetch', async (input: unknown, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>
    fetchCalls.push({
      authorization: headers.Authorization ?? '',
      sessionId: headers['Session-Id'] ?? '',
      chatId: headers['Chat-Id'] ?? '',
      requestId: headers['x-deveco-request'] ?? '',
      body: typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {},
    })
    const next = queue.shift()
    if (next === undefined) throw new Error(`unexpected fetch call #${fetchCalls.length}（疑似无限换号）`)
    return typeof next === 'function' ? next(fetchCalls.length) : next
  })
  const resolveRequests: Array<{ provider: string, modelId?: string }> = []
  const adapter = new DevecoAdapter({
    // 模拟 index.ts 接线：`getAvailableAccount(DEVECO.id, request.modelId ?? '')`
    resolveCredential: async (request) => {
      resolveRequests.push({
        provider: request.provider,
        ...request.modelId === undefined ? {} : { modelId: request.modelId },
      })
      const picked = await (pool as unknown as {
        getAvailableAccount: (p: string, m: string) => Promise<{ credential: DevecoCredential } | null>
      }).getAvailableAccount('deveco', request.modelId ?? '')
      return picked?.credential
    },
    refresh: options.refresh ?? (async () => {}),
    accountPool: pool,
    fetchRemoteCatalog: async () => catalogResponse(),
    now: clock.now,
    sleep: clock.sleep,
  })
  return { adapter, clock, fetchCalls, resolveRequests, picks, marks, limits }
}

/** `GenerateOptions` 的最小形状（宽松构造，断言只关心传输层）。 */
function streamOptions(overrides: Record<string, unknown> = {}): never {
  return {
    provider: 'deveco',
    model: MODEL,
    messages: [{ role: 'user', content: [{ type: 'text', text: '只回复两个字：你好' }] }],
    ...overrides,
  } as never
}

interface RunResult {
  chunks: Array<Record<string, unknown>>
  error: unknown
}

async function run(adapter: DevecoAdapter, options: Record<string, unknown> = {}): Promise<RunResult> {
  const chunks: Array<Record<string, unknown>> = []
  try {
    for await (const chunk of adapter.stream(streamOptions(options))) {
      chunks.push(chunk as Record<string, unknown>)
    }
    return { chunks, error: undefined }
  } catch (error) {
    return { chunks, error }
  }
}

function failureOf(error: unknown): { code?: string, message?: string, failure?: { code?: string, status?: number, providerRetryAfterMs?: number } } {
  return error as { code?: string, message?: string, failure?: { code?: string } }
}

beforeEach(() => {
  clearDevecoCatalogCache()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

// ── 分类 + resetAt（纯函数） ─────────────────────────────────────────────

describe('Deveco QuotaExhausted 分类（GitHub #295）', () => {
  it('classifyDevecoFailureCode({type:"QuotaExhausted",code:"403",...}) → QUOTA_EXCEEDED', () => {
    const error = normalizeDevecoError(quotaBody(), 403)
    expect(error?.type).toBe('QuotaExhausted')
    expect(classifyDevecoFailureCode(error)).toBe('QUOTA_EXCEEDED')
    // 反向对照：旧行为里 `UserSessionLimitExceeded` 仍是 QUOTA_EXCEEDED（同码不同动作）。
    expect(classifyDevecoFailureCode(normalizeDevecoError({
      error: {
        message: 'New session request rate exceeded.',
        type: 'UserSessionLimitExceeded',
        code: '403',
      },
    }, 200))).toBe('QUOTA_EXCEEDED')
  })

  it('没有 type 的 403 不得被顺手归成 QUOTA_EXCEEDED（分类只认 type，不认状态码/宽文案）', () => {
    // 一旦按 403 或 message 关键字判额度，任意 403（认证/权限）都会变成换号 + 写标记。
    expect(classifyDevecoFailureCode(normalizeDevecoError({
      error: { message: 'permission denied', code: '403' },
    }, 403))).toBe('SERVER')
    expect(classifyDevecoFailureCode(normalizeDevecoError({
      error: { message: 'quota', code: '403' },
    }, 403))).toBe('SERVER')
  })

  it('resetAt 按 UTC+8 解释：2026-12-25 00:00:00 ⇒ 2026-12-24T16:00:00Z（不是 UTC 的 12-25T00:00Z）', () => {
    const resetAt = devecoQuotaResetAtMs({ message: QUOTA_MESSAGE }, NOW_MS)
    expect(resetAt).toBe(RESET_AT_MS)
    expect(resetAt).not.toBe(Date.UTC(2026, 11, 25, 0, 0, 0))
    // 与「下一个 UTC+8 当日 24:00」不是同一个时刻（NOW 在 12-23，重置在 12-25）——
    // 这样「永远走兜底」的实现会被下面这条区分出来。
    expect(resetAt).not.toBe(nextUtc8DayStartMs(NOW_MS))
    expect(formatDevecoQuotaResetAt(resetAt)).toBe('2026-12-25 00:00:00（UTC+8）')
  })

  it('resetAt 解析不到 / 已过去 / 非法日期 ⇒ 兜底到下一个 UTC+8 当日 24:00', () => {
    const fallback = nextUtc8DayStartMs(NOW_MS)
    expect(devecoQuotaResetAtMs({ message: 'quota is gone' }, NOW_MS)).toBe(fallback)
    expect(devecoQuotaResetAtMs(undefined, NOW_MS)).toBe(fallback)
    // 已经过去（早于 NOW）⇒ 不能写一个过去的标记（等于没标记）。
    expect(devecoQuotaResetAtMs({ message: 'reset at 2026-12-20 00:00:00' }, NOW_MS)).toBe(fallback)
    // 恰好等于 NOW ⇒ 也是过去（resetAt 必须严格 > now）。
    expect(devecoQuotaResetAtMs({ message: 'reset at 2026-12-23 16:50:00' }, NOW_MS)).toBe(fallback)
    // Date.UTC 会把 2026-02-30 滚成 03-02 ⇒ 必须回读校验、退回兜底。
    expect(devecoQuotaResetAtMs({ message: 'reset at 2026-02-30 00:00:00' }, NOW_MS)).toBe(fallback)
  })
})

// ── UserSessionLimitExceeded：既有行为不变 ───────────────────────────────

describe('UserSessionLimitExceeded 仍然不写 modelRateLimits、不换号', () => {
  it('流内 UserSessionLimitExceeded：不写标记、不发第二次请求、providerRetryAfterMs=60s', async () => {
    const h = harness({ responses: [sessionLimitFrameResponse(), successResponse()] })
    const { chunks, error } = await run(h.adapter, { sessionId: 'dsh-session-1' })
    const failure = failureOf(error)
    expect(failure.code).toBe('QUOTA_EXCEEDED')
    expect(failure.failure?.providerRetryAfterMs).toBe(60_000)
    // 结构化判据必须**不认**这一型（否则 stream 会走 QuotaExhausted 的换号分支）。
    expect(isDevecoQuotaExhausted(error)).toBe(false)
    expect(devecoQuotaResetAtOf(error)).toBeUndefined()
    // 只发了一次（没有换号重试），而且用的是 A 号 token。
    expect(h.fetchCalls).toHaveLength(1)
    expect(h.fetchCalls[0]?.authorization).toBe('Bearer access-token-1')
    // 不写标记；没有一次带 exclude 的换号取号（初次的 resolveCredential 取号不算）。
    expect(h.marks).toEqual([])
    expect(h.picks.filter((pick) => pick.exclude !== null)).toEqual([])
    expect(chunks).toEqual([])
  })
})

// ── QuotaExhausted：写标记 + 换号 + 重新取会话 ─────────────────────────

describe('QuotaExhausted：写 modelRateLimits 并换号（GitHub #295）', () => {
  it('★ 1 号 HTTP 403 QuotaExhausted ⇒ 写 acct1 标记 + tried 含 acct1 + 换到 acct2 成功出字', async () => {
    const h = harness({ responses: [quota403(), successResponse('切换成功')] })
    const { chunks, error } = await run(h.adapter, { sessionId: 'dsh-session-1' })
    expect(error).toBeUndefined()
    expect(chunks.some((chunk) => chunk.type === 'text-delta' && chunk.text === '切换成功')).toBe(true)

    // 真正「换了号」的判据：第二发的 Bearer token 是 acct2 的。
    expect(h.fetchCalls).toHaveLength(2)
    expect(h.fetchCalls[0]?.authorization).toBe('Bearer access-token-1')
    expect(h.fetchCalls[1]?.authorization).toBe('Bearer access-token-2')

    // 写标记：账号=acct1、模型=请求模型、resetAt=UTC+8 解析出的时刻。
    expect(h.marks).toEqual([{
      accountId: 'deveco-account-1',
      modelId: MODEL,
      resetAtMs: RESET_AT_MS,
    }])

    // 初次取号（resolveCredential）带 model；紧接着的换号取号也带 model，且 tried 含 acct1。
    expect(h.resolveRequests).toEqual([{ provider: 'deveco', modelId: MODEL }])
    const rotationPick = h.picks.find((pick) => pick.exclude !== null)
    expect(rotationPick).toBeDefined()
    expect(rotationPick?.modelId).toBe(MODEL)
    expect(rotationPick?.exclude).toEqual(['deveco-account-1'])

    // ⚠️ 换号后**必须重新取会话**：不能拿 A 号的 Session-Id 配 B 号 token。
    expect(h.fetchCalls[0]?.sessionId).toMatch(/^ses_/u)
    expect(h.fetchCalls[1]?.sessionId).toMatch(/^ses_/u)
    expect(h.fetchCalls[1]?.sessionId).not.toBe(h.fetchCalls[0]?.sessionId)
    expect(h.fetchCalls[1]?.chatId).not.toBe(h.fetchCalls[0]?.chatId)
    // x-deveco-request 本来就是每请求新的，不能拿它当「换了会话」的判据。
    expect(h.fetchCalls[1]?.requestId).not.toBe(h.fetchCalls[0]?.requestId)
  })

  it('★ 全池耗尽：两次请求后快速失败，错误文案清晰且带 resetAt / 退避时长', async () => {
    const h = harness({ responses: [quota403(), quota403(), successResponse()] })
    const { chunks, error } = await run(h.adapter, { sessionId: 'dsh-session-1' })
    const failure = failureOf(error)
    expect(failure.code).toBe('QUOTA_EXCEEDED')
    expect(failure.message).toContain('所有账号额度已用尽')
    expect(failure.message).toContain('2026-12-25 00:00:00')
    expect(failure.message).toContain('UTC+8')
    // 退避到最早的重置时刻（不是固定的 60s）。
    expect(failure.failure?.providerRetryAfterMs).toBe(RESET_AT_MS - h.clock.now())
    expect(failure.failure?.providerRetryAfterMs).toBeGreaterThan(60_000)

    // 每个号只试一次：不会无限循环。
    expect(h.fetchCalls).toHaveLength(2)
    expect(h.fetchCalls.map((call) => call.authorization)).toEqual([
      'Bearer access-token-1', 'Bearer access-token-2',
    ])
    expect(chunks).toEqual([])

    // 两个号都被记账（末号不能漏记 —— 否则下次请求又选中它）。
    expect(h.marks).toEqual([
      { accountId: 'deveco-account-1', modelId: MODEL, resetAtMs: RESET_AT_MS },
      { accountId: 'deveco-account-2', modelId: MODEL, resetAtMs: RESET_AT_MS },
    ])
    // 换号取号的 tried 单调增长：先 {acct1}，再 {acct1, acct2}。
    const rotations = h.picks.filter((pick) => pick.exclude !== null)
    expect(rotations).toHaveLength(2)
    expect(rotations[0]?.exclude).toEqual(['deveco-account-1'])
    expect(new Set(rotations[1]?.exclude)).toEqual(new Set(['deveco-account-1', 'deveco-account-2']))
  })

  it('★ tried 排除本身有效：池没按 modelRateLimits 过滤（标记写失败/池视图陈旧）也不反复重试', async () => {
    // `enforceLimits: false` 模拟「刚写的标记对下一次选号还不可见」。
    // 只有 tried 排除能让它换到 acct2、并在第二号后终止。
    const h = harness({ enforceLimits: false, responses: [quota403(), quota403(), successResponse()] })
    const { error } = await run(h.adapter, { sessionId: 'dsh-session-1' })
    expect(failureOf(error).code).toBe('QUOTA_EXCEEDED')
    expect(h.fetchCalls).toHaveLength(2)
    expect(h.fetchCalls.map((call) => call.authorization)).toEqual([
      'Bearer access-token-1', 'Bearer access-token-2',
    ])
    const rotations = h.picks.filter((pick) => pick.exclude !== null)
    expect(rotations[0]?.exclude).toContain('deveco-account-1')
    expect(rotations[1]?.exclude).toEqual(expect.arrayContaining(['deveco-account-1', 'deveco-account-2']))
  })

  it('★ 已经 yield 了 chunk 之后才报 QuotaExhausted ⇒ 不换号、不重放', async () => {
    const h = harness({ responses: [midStreamQuotaResponse(), successResponse('重放就会看到这句')] })
    const { chunks, error } = await run(h.adapter, { sessionId: 'dsh-session-1' })
    expect(failureOf(error).code).toBe('QUOTA_EXCEEDED')
    expect(isDevecoQuotaExhausted(error)).toBe(true)
    // 已产出的内容原样保留，但**只发了一次请求**（没有拿 B 号重放）。
    expect(chunks.some((chunk) => chunk.type === 'text-delta' && chunk.text === '前半段')).toBe(true)
    expect(h.fetchCalls).toHaveLength(1)
    expect(h.fetchCalls[0]?.authorization).toBe('Bearer access-token-1')
    // 原错误原样上抛（60s 冷却仍由原来的 QUOTA_EXCEEDED 口径提供）。
    expect(failureOf(error).failure?.providerRetryAfterMs).toBe(60_000)
    // 标记仍可写（账号确实用尽了）——但没有任何换号取号。
    expect(h.marks).toHaveLength(1)
    expect(h.marks[0]?.accountId).toBe('deveco-account-1')
    expect(h.picks.filter((pick) => pick.exclude !== null)).toEqual([])
  })

  it('SSE 帧内 QuotaExhausted（200 + 流内 error，尚未出 chunk）同样走换号', async () => {
    const h = harness({ responses: [sseResponse([
      sseFrame({ error: { message: QUOTA_MESSAGE, type: 'QuotaExhausted', code: '403' } }, { id: 1 }),
    ]), successResponse('帧内也能换号')] })
    const { chunks, error } = await run(h.adapter, { sessionId: 'dsh-session-1' })
    expect(error).toBeUndefined()
    expect(h.fetchCalls).toHaveLength(2)
    expect(h.fetchCalls[1]?.authorization).toBe('Bearer access-token-2')
    expect(h.marks).toHaveLength(1)
    expect(chunks.some((chunk) => chunk.type === 'text-delta' && chunk.text === '帧内也能换号')).toBe(true)
  })

  it('AUTH 重取号换到另一个账号后：currentAccountId / tried 同步更新（配额标记记到新号，不记旧号）', async () => {
    const clock = makeClock()
    const { pool, marks, picks } = makePool([ACCT1, ACCT2], { now: clock.now })
    const credentials: DevecoCredential[] = [
      { access_token: 'access-token-1', user_id: 'user-1' },
      { access_token: 'access-token-2', user_id: 'user-2' },
    ]
    let resolveCount = 0
    let fetchCount = 0
    vi.stubGlobal('fetch', async () => {
      fetchCount += 1
      if (fetchCount === 1) return jsonResponse({ errorCode: 4016, errorMsg: 'invalid accessToken.' })
      if (fetchCount === 2) return quota403()
      return successResponse()
    })
    const adapter = new DevecoAdapter({
      resolveCredential: async () => credentials[Math.min(resolveCount++, 1)],
      refresh: async () => {},
      accountPool: pool,
      fetchRemoteCatalog: async () => catalogResponse(),
      now: clock.now,
      sleep: clock.sleep,
    })
    const { error } = await run(adapter, { sessionId: 'dsh-session-1' })
    expect(failureOf(error).code).toBe('QUOTA_EXCEEDED')
    // 第一次 AUTH → 重取号换成 acct2；第二次 acct2 报配额 ⇒ 池里已无未试号。
    expect(fetchCount).toBe(2)
    expect(resolveCount).toBe(2)
    expect(marks.map((mark) => mark.accountId)).toEqual(['deveco-account-2'])
    expect(marks[0]?.modelId).toBe(MODEL)
    // 换号取号的 tried 必须已经含 acct2（AUTH 重取号后的新号也不能被再选一次）。
    const rotations = picks.filter((pick) => pick.exclude !== null)
    expect(rotations).toHaveLength(1)
    expect(rotations[0]?.exclude).toEqual(expect.arrayContaining(['deveco-account-1', 'deveco-account-2']))
  })
})

// ── 初次取号传 model（适配器层） ────────────────────────────────────────

describe('初次取号必须把 model 传下去（GitHub #295 第二处根因）', () => {
  it('resolveCredential 的请求带 modelId=options.model；目录路径不带 modelId', async () => {
    const h = harness({ responses: [successResponse()] })
    await run(h.adapter, { model: 'GLM-5.3' })
    expect(h.resolveRequests[0]).toEqual({ provider: 'deveco', modelId: 'GLM-5.3' })
    expect(h.picks[0]?.modelId).toBe('GLM-5.3')

    // 目录读取（listModels）走 `catalog()` 的取号：不传 modelId（与模型无关，
    // 且不能因为传错模型而把目录路径的可用性绑死）。
    const seen: Array<string | undefined> = []
    const directoryAdapter = new DevecoAdapter({
      resolveCredential: async (request) => {
        seen.push(request.modelId)
        return { access_token: 'token-1', user_id: 'user-1' }
      },
      fetchRemoteCatalog: async () => catalogResponse(),
      now: () => NOW_MS,
      sleep: async () => {},
    })
    await directoryAdapter.listModels('deveco')
    expect(seen.every((modelId) => modelId === undefined)).toBe(true)
  })
})

// ── 宿主层：真实 apply() 出来的 resolveCredential 按 model 过滤 ──────────

describe('宿主层：apply() 的 deveco resolveCredential 真把 modelId 交给池', () => {
  class FakeCredentials {
    private store = new Map<string, string>()
    private key(ref: unknown): string { return typeof ref === 'string' ? ref : String(ref) }
    async resolve(ref: unknown) {
      const value = this.store.get(this.key(ref))
      return value === undefined ? undefined : { value, source: 'fake' }
    }
    async describe(ref: unknown) {
      const configured = this.store.has(this.key(ref))
      return { configured, source: configured ? 'fake' : undefined, writable: true }
    }
    async set(ref: unknown, value: string) { this.store.set(this.key(ref), value) }
    async unset(ref: unknown) { this.store.delete(this.key(ref)) }
  }
  class FakeCommands {
    register(): () => void { return () => {} }
  }
  class FakeLlm {
    readonly adapterByProvider = new Map<string, unknown>()
    registerConfigurableProviders(): { replace: () => void } { return { replace: () => {} } }
    registerAdapter(providers: string[], adapter: unknown): { replace: () => void } {
      for (const provider of providers) this.adapterByProvider.set(provider, adapter)
      return { replace: () => {} }
    }
  }
  interface TestCtx {
    accountPool: { addAccount(entry: Record<string, unknown>): Promise<void> }
    credentials: FakeCredentials
    llm: FakeLlm
    provide(name: string, value: unknown): void
  }
  const dirs: string[] = []

  function boot(): TestCtx {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-deveco295-'))
    dirs.push(dir)
    process.env.DSH_JET_HUB_STATE_DIR = dir
    const ctx = new Context() as unknown as TestCtx
    ctx.provide('credentials', new FakeCredentials() as never)
    ctx.provide('commands', new FakeCommands() as never)
    ctx.provide('llm', new FakeLlm() as never)
    apply(ctx as never)
    return ctx
  }

  beforeEach(() => {
    vi.stubGlobal('fetch', async () => { throw new Error('单测不发网络') })
  })
  afterEach(() => {
    vi.unstubAllGlobals()
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
    dirs.length = 0
  })

  async function addAccount(ctx: TestCtx, modelRateLimits?: Record<string, number>): Promise<string> {
    const id = `acct_deveco_${Math.random().toString(36).slice(2, 8).replace(/[^a-z0-9]/g, '')}`
    const ref = `DEVECO_ACCOUNT_${id.toUpperCase()}`
    await ctx.accountPool.addAccount({
      id,
      provider: 'deveco',
      nickname: id,
      enabled: true,
      credentialRef: ref,
      createdAt: 0,
      refreshable: true,
      ...modelRateLimits === undefined ? {} : { modelRateLimits },
    })
    await ctx.credentials.set(
      credentialRef(ref),
      JSON.stringify({ access_token: `tok-${id}`, expires_at: Date.now() + 3_600_000, user_id: `u-${id}` }),
    )
    return id
  }

  async function resolveWithModel(ctx: TestCtx, modelId: string): Promise<unknown> {
    const adapter = ctx.llm.adapterByProvider.get('deveco') as {
      options?: { resolveCredential?: (request: { provider: string, modelId?: string }) => Promise<unknown> }
    } | undefined
    const fn = adapter?.options?.resolveCredential
    if (typeof fn !== 'function') throw new Error('deveco 没有顶层 resolveCredential')
    try {
      return await fn({ provider: 'deveco', modelId })
    } catch {
      return undefined
    }
  }

  it('唯一账号被该模型限流 ⇒ 真实闭包取不到它（漏传 modelId 就会把它交出来）', async () => {
    const ctx = boot()
    const id = await addAccount(ctx, { [MODEL]: Date.now() + 3_600_000 })
    const returned = await resolveWithModel(ctx, MODEL)
    expect(returned, `被限流的账号 ${id} 仍被返回 ⇒ 初次取号没把 modelId 交给池`).toBeUndefined()
  })

  it('阳性对照：账号未受限 ⇒ 同一个闭包返回它的凭据', async () => {
    const ctx = boot()
    const id = await addAccount(ctx)
    const returned = await resolveWithModel(ctx, MODEL) as { access_token?: string } | undefined
    expect(returned).toBeDefined()
    expect(returned?.access_token).toBe(`tok-${id}`)
  })
})
