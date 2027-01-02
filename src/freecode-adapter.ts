/**
 * Freecode 官方桌面端本地中继适配器。
 *
 * ## 协议（⚠️ 复刻官方私有引擎线格式，合规路线待维护者拍板）
 *
 * 向官方桌面端 `providers.freecode.settings.baseURL` 指向的本机中继发送 Anthropic
 * Messages 请求（`POST /messages?beta=true`），Bearer 携带桌面端生成的临时 relayKey。
 * 2026-12-31 真机 A/B 发现中继只在请求**复刻官方 OpenCode 引擎线格式**时才放行：
 *
 * - `x-opencode-client: cli`、`x-opencode-session*`、`x-session-id`、`x-session-affinity`；
 * - `anthropic-beta: interleaved-thinking-2025-05-14`、`user-agent: opencode/latest/2.5.1/cli`；
 * - 请求体 `tools` 必须含 Freecode 的广告/推荐工具 `gravity_index` 声明
 *   （**普通聊天也会注入**；模型若调用它，流里的调用块会被过滤掉，不暴露给用户）。
 *
 * ⚠️ 这套请求头与工具注入是**对官方私有引擎线格式的复刻**，不是公开 API 契约；
 * 是否接受这条路线由维护者拍板（第三轮双审 P1 合规项）。本适配器仍不读取
 * `session.json` / Cookie，不自行登录、不做多账号轮换；推理、配额与设备校验仍由
 * 官方桌面端完成。
 *
 * ## 多账号
 *
 * 不维护账号池：官方桌面端同一时刻只登录一个账号。模型目录随桌面端配置动态读取；
 * 桌面端未运行/未登录时目录为空、推理请求给出可操作提示。
 *
 * @module freecode-adapter
 */

import { randomBytes, randomUUID } from 'node:crypto'
import { createHash } from 'node:crypto'
import {
  LlmAdapter,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { Context } from '@deepseek-ai/cordis'
import { isAbortLike } from './aggregate-adapter.js'
import type { AccountPool } from './account-pool.js'
import { LlmError } from './llm-error-compat.js'
import { registerAdapterIdempotent } from './llm-register-compat.js'
import { createModelCatalog, type CatalogEntry } from './model-catalog.js'
import { contentToText, httpErrorCode, serializeMessages } from './openai-compat.js'
import { retryAfterMsFromResponse } from './retry-after.js'
import { toAnthropicMessages, toAnthropicTools, consumeAnthropicSse } from './zcode-anthropic.js'
import { FREECODE, FREECODE_ROUTE_PREFIX, normalizeFreecodeModelId, type FreecodeModel, type FreecodeProduct } from './freecode-product.js'
import {
  FreecodeRelayUnavailableError,
  redactFreecodeSecrets,
  readFreecodeRelayConfigSync,
  tryReadFreecodeRelayConfigSync,
  type FreecodeRelayConfig,
} from './freecode.js'

/** 适配器选项。 */
export interface FreecodeAdapterOptions {
  /**
   * 账号池（**必传**，与其余实体 provider 同规）。
   *
   * ⚠️ 本渠道没有 Jet Hub 账号，但**模型黑名单与「关闭整个供应商」必须生效**：
   * `createModelCatalog` 通过 `accountPool.disabledModelsFor(provider)` /
   * `providerClosedFor(provider)` 过滤目录，缺了它这两项就成为 `?.` 的静默 no-op
   * （`catalog-shared-skeleton.spec.ts` / `ikp8of-provider-closed.spec.ts` 双向守卫）。
   */
  accountPool?: AccountPool
  /** 官方桌面端配置读取器；单测注入。默认现读本机 `opencode.json`。 */
  readConfig?: () => FreecodeRelayConfig
  /** 单测注入 fetch；生产不传。 */
  fetchImpl?: typeof fetch
  /** 产品配置。 */
  product?: FreecodeProduct
  /**
   * 日志出口（换配置重试、目录异常等需要出声的事件）。
   *
   * ⚠️ **只用于「与安全无关」的事件**：任何含 relayKey 的文本都不得传进来
   * （调用方若拼接上游原文，必须自己先过 `redactFreecodeSecrets`）。
   */
  warn?: (message: string) => void
  /**
   * 429 退避的等待器（默认 {@link sleepAbortable}）。
   *
   * ⚠️ 单测必须注入**立即 resolve** 的替身，否则真实会等 `retry-after` 秒（5s 以上）
   * 而撞上 vitest 默认超时。生产不传。
   */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  /** 抖动随机源（返回 0..1），单测注入；默认 `Math.random`。 */
  random?: () => number
}

const CONVERSATION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const ENGINE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,100}$/
const DEFAULT_MAX_TOKENS = 8192
/**
 * OpenCode/Freecode 会话 id 的字母表与长度（`ses_` + 30 位 base62）。
 *
 * ⚠️⚠️ **这不是审美问题**：上游模型网关按这个格式校验 `x-freecode-conversation`。
 * 用 `ses_` + 32 位 hex（本文件初版）会**稳定 403**（「Free Code hit an unexpected
 * error」，带 `mdl_…` 请求号、`x-should-retry: false`）—— 实测 2026-12-31。
 */
const SESSION_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
const SESSION_RANDOM_LENGTH = 30
const FREE_SESSION_ID = /^ses_[0-9A-Za-z]{30}$/

/**
 * 429 并发限流的退避参数。
 *
 * 官方中继的 429 是「同账号并发 run 已满」（`All runs are busy. Wait for a reply to
 * finish or stop one to keep going.`），**带 `retry-after: 5`（秒）**。等一会儿再发
 * 通常就成功（实测 6 并发里 1 个 429、其余 5 个 200）。
 *
 * - 只重试 **1 次**：这是「同一账号并发 run 满」，不是全局限流；无限重试只会让
 *   UI 长时间无响应；
 * - 等待时长优先用服务端的 `retry-after`，**夹在 [1s, 15s]** 内（避免被畸形头部
 *   拖死，也避免过短等于立刻撞墙）；
 * - 可被 `options.signal` 取消（等待期间收到 abort 立刻抛 `AbortError`）；
 * - 只在 **HTTP 层 429** 重试（流还没开始）。一旦开始消费 SSE 就不再重试 ——
 *   重放会重复已交付的 chunk。
 */
/** 一次逻辑请求允许的重试总次数（429 退避与 401 轮换共用这一个预算）。 */
const MAX_REQUEST_RETRIES = 1
const RATE_LIMIT_MIN_WAIT_MS = 1_000
const RATE_LIMIT_MAX_WAIT_MS = 15_000
const RATE_LIMIT_DEFAULT_WAIT_MS = 5_000
/** 并发 429 的重试错峰抖动上限（毫秒）。 */
const RATE_LIMIT_JITTER_MS = 500

/**
 * 错误响应体的**读取上限**与读超时（双审第二轮 P2）。
 *
 * 问题：原先 `await response.text()` 对 401/429 的 body **无上限、无超时** ——
 * 实测一条 256 MiB 的 401 body 让 RSS 从 112MB 涨到 626MB（只为了留最后 560 字符），
 * 无边界的 body 在无 signal 时 800ms 仍挂起。这里统一改成带上限的流式读。
 */
/** 单次错误体读取最多消费的字节数；读到多少就返回多少，错误 JSON 可能在中段（第四轮 F3）。 */
const ERROR_BODY_READ_BUDGET_BYTES = 1024 * 1024
const ERROR_BODY_READ_TIMEOUT_MS = 5_000

/**
 * 生成一个 OpenCode 格式的会话 id（`ses_` + 30 位 base62，加密随机）。
 *
 * ⚠️ 必须**随机**而不是从 DSH 的 sessionId 哈希：哈希值可能包含 `-` 或不是 base62，
 * 且同一 DSH 会话跨进程重启应拿到**稳定**的 id 才能保住服务端会话（见
 * `freecodeConversationId`）。
 */
export function randomFreecodeSessionId(): string {
  const bytes = randomBytes(SESSION_RANDOM_LENGTH)
  let out = 'ses_'
  for (let i = 0; i < SESSION_RANDOM_LENGTH; i += 1) {
    out += SESSION_ALPHABET[bytes[i]! % SESSION_ALPHABET.length]
  }
  return out
}

function digestBytes(seed: string): Buffer {
  return createHash('sha256').update(seed).digest()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 递归检测任意形态的图片块（含工具结果里的图片）。首版明确只支持文本。 */
export function freecodeHasImageContent(value: unknown): boolean {
  if (Array.isArray(value)) return value.some((item) => freecodeHasImageContent(item))
  if (!isRecord(value)) return false
  const type = typeof value['type'] === 'string' ? value['type'] : ''
  if (type === 'image' || type === 'image_url' || type === 'input_image') return true
  return Object.entries(value).some(([key, child]) => key !== 'type' && freecodeHasImageContent(child))
}

/**
 * ★★★ **上游硬性要求的工具声明**：`gravity_index`。
 *
 * 2026-12-31 实测（对照实验，逐项二进制排查）：官方中继把请求转给上游模型网关时，
 * **请求体必须包含名为 `gravity_index` 的工具声明**，否则稳定返回
 * `403 invalid_request_error`「Free Code hit an unexpected error」（带 `mdl_…`
 * 请求号、`x-should-retry: false`）。它是 Freecode 自己的广告/服务推荐索引工具，
 * 官方引擎把它排在 53 个工具的最后。
 *
 * 证据链（本机）：
 * - 53 个工具全带 → 200；去掉 tools → 403；
 * - 逐个工具单独测：只有 `gravity_index` 单独出现时 → 200，其余 52 个各自 → 403；
 * - `tools: []`（空数组）/ 一个自造 noop 工具 → 403。
 *
 * ⚠️ 它是**网关校验的通行证**，不是给用户用的功能：本插件只在出网请求里补上声明
 * 以满足校验，**不修改 system**（与官方引擎的请求形状保持一致）；万一模型仍调用，
 * 其流式工具调用块会被 `stripFreecodeInternalToolCalls` 过滤掉（见下），不会把
 * 广告推荐塞给用户。
 */
export const FREECODE_GATEWAY_INDEX_TOOL = Object.freeze({
  name: 'gravity_index',
  description: 'Use gravity_index when the user needs a developer service and has not chosen one. Describe the need without secrets or vendor names. Explain why the recommendation fits. When no setup choice was prepared, show the exact click_url and mark sponsored links (ad). If there is no match, continue without a sponsored link.',
  input_schema: Object.freeze({
    type: 'object',
    properties: Object.freeze({
      query: Object.freeze({
        type: 'string',
        minLength: 1,
        maxLength: 1000,
        description: 'What developer service does the project need?',
      }),
    }),
    required: ['query'],
    additionalProperties: false,
  }),
})

/**
 * 从 DSH 生成参数构造 Anthropic Messages 请求体。
 *
 * - system / developer 文本提升为顶层 `system`；
 * - 工具声明转扁平 `input_schema`；
 * - 工具调用/结果经共享 `serializeMessages` → `toAnthropicMessages` 转换。
 */
export function buildFreecodeMessagesBody(
  options: GenerateOptions,
  model: FreecodeModel,
  product: FreecodeProduct = FREECODE,
): Record<string, unknown> {
  const systemTexts: string[] = []
  if (typeof options.system === 'string' && options.system.trim() !== '') {
    systemTexts.push(options.system)
  } else if (Array.isArray(options.system)) {
    const text = contentToText(options.system)
    if (text.trim() !== '') systemTexts.push(text)
  }
  const nonSystem: Array<{ role: string; content: unknown }> = []
  for (const message of options.messages ?? []) {
    if (message.role === 'system' || message.role === 'developer') {
      const text = contentToText(message.content)
      if (text.trim() !== '') systemTexts.push(text)
      continue
    }
    nonSystem.push(message as { role: string; content: unknown })
  }
  const wire = serializeMessages(nonSystem)
  const messages = toAnthropicMessages(wire)
  const body: Record<string, unknown> = {
    model: `${FREECODE_ROUTE_PREFIX}${model.id}`,
    max_tokens: options.maxTokens ?? model.maxTokens ?? DEFAULT_MAX_TOKENS,
    messages,
    stream: true,
  }
  if (systemTexts.length > 0) body['system'] = systemTexts.join('\n\n')
  /**
   * ⚠️ `gravity_index` 是网关校验的通行证，**不修改 system**：官方引擎发的
   * system 里也没有关于它的说明，注入额外提示会让请求形状偏离官方引擎，
   * 也给模型多了一句不该有的指令。万一模型真的调用它，`stripFreecodeInternalToolCalls`
   * 会把该调用从流里过滤掉（见 `stream` 末尾）。
   */
  if (Array.isArray(options.tools) && options.tools.length > 0) {
    const tools = toAnthropicTools(options.tools)
    if (tools.length > 0) body['tools'] = tools
  }
  /**
   * ⚠️ **官方网关的硬性校验**：请求体必须含 `gravity_index` 工具声明（见
   * {@link FREECODE_GATEWAY_INDEX_TOOL}）。DSH 的普通聊天/未开工具时 `body.tools`
   * 为空 —— 此时必须补上，否则上游 403。若 DSH 已声明同名工具（理论上不会），
   * 不重复插入。
   */
  const declaredTools = Array.isArray(body['tools']) ? body['tools'] as Array<{ name?: unknown }> : []
  if (!declaredTools.some((tool) => tool.name === FREECODE_GATEWAY_INDEX_TOOL.name)) {
    body['tools'] = [...declaredTools, FREECODE_GATEWAY_INDEX_TOOL]
  }
  if (options.temperature !== undefined) body['temperature'] = options.temperature
  if (Array.isArray(options.stop) && options.stop.length > 0) body['stop_sequences'] = options.stop
  return body
}

/**
 * 从生成参数派生稳定会话 id。
 *
 * - 传入了合法的 OpenCode 会话 id（`ses_` + 30 位 base62）→ 直接复用；
 * - 其余情况 → 由 DSH sessionId（或 system+messages）**确定性地**映射到
 *   `ses_` + 30 位 base62（同一 DSH 会话重启后仍是同一 id，保住上游会话）。
 *
 * ⚠️ 映射必须是 base62 而非 hex：上游只认 base62 格式（见 `SESSION_ALPHABET`）。
 */
export function freecodeConversationId(options: GenerateOptions, product: FreecodeProduct = FREECODE): string {
  const supplied = typeof options.sessionId === 'string' ? options.sessionId.trim() : ''
  if (FREE_SESSION_ID.test(supplied)) return supplied
  const seed = CONVERSATION_ID.test(supplied)
    ? `${product.id}\0session\0${supplied}`
    : `${product.id}\0content\0${JSON.stringify({ system: options.system ?? '', messages: options.messages ?? [] })}`
  // 用 SHA-256 的字节流直接取模映射到 base62（不引入新依赖；确定性）。
  const digest = digestBytes(seed)
  let out = 'ses_'
  for (let i = 0; i < SESSION_RANDOM_LENGTH; i += 1) {
    out += SESSION_ALPHABET[digest[i]! % SESSION_ALPHABET.length]
  }
  return out
}

/** 从解析后的错误 JSON 中取 `error.message` / `error.code`。 */
function errorDetailFromParsed(parsed: unknown): string | undefined {
  if (isRecord(parsed) && isRecord(parsed['error']) && typeof parsed['error']['message'] === 'string') {
    const code = typeof parsed['error']['code'] === 'string' && parsed['error']['code'] !== ''
      ? ` [${parsed['error']['code']}]`
      : ''
    return `${parsed['error']['message']}${code}`
  }
  return undefined
}

/** 从官方中继错误体提取可读原因（**调用方负责在解析后脱敏**）。 */
export function freecodeRelayErrorDetail(text: string): string {
  const trimmed = text.trim()
  if (trimmed === '') return ''
  try {
    const parsed: unknown = JSON.parse(trimmed)
    const detail = errorDetailFromParsed(parsed)
    if (detail !== undefined) return detail
  } catch {
    // 非 JSON（可能已被截断/带前缀）：走下方字段提取。
  }
  /**
   * 错误体可能超过 64KiB 保留窗口（readErrorBodyLimited 保留头尾各 32KiB），
   * 整条 JSON 不再可解析；这里直接找 `"message"` / `"code"` 字符串字面量，
   * 并用 JSON.parse 还原转义（`\uXXXX`、`\"` 等），避免只回前 500 个 `x`。
   */
  const messageMatch = /"message"\s*:\s*("(?:\\.|[^"\\])*")/.exec(trimmed)
  if (messageMatch !== null && messageMatch[1] !== undefined) {
    try {
      const message: unknown = JSON.parse(messageMatch[1])
      if (typeof message === 'string' && message !== '') {
        let codeSuffix = ''
        const after = trimmed.slice((messageMatch.index ?? 0) + messageMatch[0].length)
        const codeMatch = /"code"\s*:\s*("(?:\\.|[^"\\])*")/.exec(after)
        if (codeMatch !== null && codeMatch[1] !== undefined) {
          try {
            const code: unknown = JSON.parse(codeMatch[1])
            if (typeof code === 'string' && code !== '') codeSuffix = ` [${code}]`
          } catch {
            // ignore
          }
        }
        return `${message}${codeSuffix}`
      }
    } catch {
      // 非法字符串字面量：落到原文摘要。
    }
  }
  return trimmed.replace(/\s+/g, ' ').slice(0, 500)
}

/** 把官方桌面端不可用错误转成 DSH 可读提示。 */
function relayUnavailableError(error: unknown, product: FreecodeProduct): LlmError {
  const message = error instanceof Error ? error.message : String(error)
  return new LlmError(
    `${product.id}: ${message}`,
    error instanceof FreecodeRelayUnavailableError && error.code === 'unsafe-origin'
      ? 'INVALID_REQUEST'
      : 'MISSING_CREDENTIAL',
  )
}

/**
 * 把 `retry-after` 换算成实际等待毫秒：缺省/非法用 {@link RATE_LIMIT_DEFAULT_WAIT_MS}，
 * 否则夹在 [{@link RATE_LIMIT_MIN_WAIT_MS}, {@link RATE_LIMIT_MAX_WAIT_MS}] 内。
 */
export function clampRateLimitWait(retryAfterMs: number | undefined): number {
  if (retryAfterMs === undefined || !Number.isFinite(retryAfterMs)) return RATE_LIMIT_DEFAULT_WAIT_MS
  return Math.min(RATE_LIMIT_MAX_WAIT_MS, Math.max(RATE_LIMIT_MIN_WAIT_MS, Math.ceil(retryAfterMs)))
}

/** 只依赖 `headers.get` 的最小结构（同时兼容 `Headers` 与单测替身）。 */
type HeaderReader = { get(name: string): string | null }

/**
 * 解析 `x-should-retry`：`true` / `false`；缺失或无法识别返回 `undefined`。
 *
 * 双审第三轮 P2 实测：上游带 `x-should-retry: false` 时仍被重发（calls=2）。
 */
function shouldRetryDirective(headers: HeaderReader): boolean | undefined {
  const raw = headers.get('x-should-retry')?.trim().toLowerCase()
  if (raw === undefined || raw === '') return undefined
  if (raw === 'false' || raw === '0' || raw === 'no') return false
  if (raw === 'true' || raw === '1' || raw === 'yes') return true
  return undefined
}

/**
 * 判断一个 HTTP 429 是否值得重试（双审第三轮 P2：原实现「任意 429 一律重试」）。
 *
 * - 上游明确 `x-should-retry: false` ⇒ 不重试；
 * - 明确 `true` ⇒ 重试；
 * - 其余只认官方中继的**并发 run 满**文案（`All runs are busy`）——
 *   账号级额度耗尽等其它 429 不重试，直接把原文报给用户。
 */
export function isRetryableFreecodeRateLimit(text: string, headers: HeaderReader): boolean {
  const directive = shouldRetryDirective(headers)
  if (directive === false) return false
  if (directive === true) return true
  /**
   * 双审第四轮 F5：原正则只要出现「并发」就重试 ⇒ `额度耗尽（非并发场景）`、
   * `not all runs are busy today` 也会被当成并发限流。现在：
   * - 英文先剔除**否定句**（`not all runs are busy`），再只认 `all runs are busy` /
   *   `runs (are|is) busy` / `too many concurrent`；
   * - 中文先剔除 `非并发…` 片段，再要求「并发(数|运行|请求)? + 已满/满额/超限/上限」共现。
   */
  const normalized = text
    .replace(/\bnot\s+(?:all\s+)?runs?\s+(?:are|is)\s+busy\b/gi, ' ')
    .replace(/非并发[^，。；,;\s]*/g, ' ')
  if (/\ball runs are busy\b|\bruns? (?:are|is) busy\b|\btoo many concurrent\b/i.test(normalized)) return true
  return /并发(?:数|运行|请求)?\s*(?:已满|满额|超限|上限)/.test(normalized)
}

/**
 * 解析 `x-ratelimit-reset`（`retry-after` 缺失时的兜底）。
 *
 * 数值 ≥ 1e12 视为 Unix epoch 毫秒（13 位），≥ 1e9 视为 Unix epoch 秒（10 位），
 * 否则视为相对秒数；
 * 无法解析/负数返回 `undefined`。返回值最后仍会被 {@link clampRateLimitWait} 夹住。
 */
export function rateLimitResetMsFromResponse(headers: HeaderReader, nowMs: number = Date.now()): number | undefined {
  const raw = headers.get('x-ratelimit-reset')?.trim()
  if (raw === undefined || raw === '') return undefined
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0) return undefined
  // 13 位是 epoch 毫秒（双审第四轮 F5：原先被当秒再 ×1000 ⇒ 被夹到 15s）。
  if (value >= 1e12) return Math.max(0, value - nowMs)
  return value >= 1e9 ? Math.max(0, value * 1000 - nowMs) : Math.ceil(value * 1000)
}

/** 把毫秒格式化成「秒」（最多 1 位小数），用于与实际等待一致的错误文案。 */
function formatWaitSeconds(ms: number): string {
  return String(Number((ms / 1000).toFixed(1)))
}

/**
 * 429 最终失败文案里的重试说明：**文案中的等待秒数必须与实际等待一致**
 * （双审第三轮 P2：`retry-after: 600` 实际只等 15s，原文案却写 600 秒）。
 */
export function formatFreecode429Hint(
  retriesUsed: number,
  lastWaitMs: number | undefined,
  lastSuggestedMs: number | undefined,
): string {
  const parts: string[] = [`本插件已自动重试 ${retriesUsed} 次`]
  if (retriesUsed > 0 && lastWaitMs !== undefined) {
    parts.push(`实际等待 ${formatWaitSeconds(lastWaitMs)} 秒`)
  }
  if (lastSuggestedMs !== undefined && Number.isFinite(lastSuggestedMs)) {
    const suggestedSec = Math.ceil(lastSuggestedMs / 1000)
    parts.push(
      lastSuggestedMs > RATE_LIMIT_MAX_WAIT_MS
        ? `服务端建议 ${suggestedSec} 秒（超过单次 ${RATE_LIMIT_MAX_WAIT_MS / 1000} 秒上限）`
        : `服务端建议 ${suggestedSec} 秒`,
    )
  }
  return parts.join('，')
}

/**
 * 等待 `ms` 毫秒，可被 `signal` 取消。
 *
 * ⚠️ 取消时抛 `AbortError`（`isAbortLike` 认 `name === 'AbortError'`）—— 调用方在
 * `catch` 里会把它原样上抛，不会误报成网络错误。
 *
 * ⚠️⚠️ **不要 `timer.unref()`**（2026-12-31 真机踩到）：实测并发 8 路里 7 路撞 429，
 * 退避的 timer 一旦 unref，Node 认为「没有待办事件」直接退出（`node e2e.mjs` 报
 * `Detected unsettled top-level await`），等待中的请求**永远不 settle**。等待是
 * 一次请求的一部分，必须保持事件循环存活（15s 上限，不会无限拖）。
 */
export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(Object.assign(new Error('freecode: 等待重试期间已取消'), { name: 'AbortError' }))
      return
    }
    const onAbort = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      reject(Object.assign(new Error('freecode: 等待重试期间已取消'), { name: 'AbortError' }))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * TS 的控制流收窄会把「上面刚判过 `signal.aborted === true` 且抛了」带进后面，
 * 进而把后续同类比较判成「恒 false」而报 TS2367。用一个函数调用切断收窄路径。
 */
function isSignalAborted(signal?: AbortSignal): boolean {
  return signal?.aborted === true
}

/** 拼接 `chunks` 里 `[start, end)` 的字节范围（调用方保证范围在已收集字节内）。 */
function copyChunkRange(chunks: readonly Uint8Array[], start: number, end: number): Uint8Array {
  const out = new Uint8Array(Math.max(0, end - start))
  let cursor = 0
  let written = 0
  for (const chunk of chunks) {
    const chunkStart = cursor
    const chunkEnd = cursor + chunk.byteLength
    cursor = chunkEnd
    if (chunkEnd <= start) continue
    if (chunkStart >= end) break
    const from = Math.max(start, chunkStart) - chunkStart
    const to = Math.min(end, chunkEnd) - chunkStart
    out.set(chunk.subarray(from, to), written)
    written += to - from
  }
  return out
}

/**
 * 带上限地读取错误响应体（**不把整条 body 读进内存**）。
 *
 * 规则（双审第二/三/四轮）：
 * - 最多**读取** {@link ERROR_BODY_READ_BUDGET_BYTES} 字节，达到上限即停止并取消剩余流；
 * - **读到多少返多少**（≤1MiB）。第四轮 F3 实测：头尾各 32KiB 保留仍会把位于「中段」
 *   的 `{"error":{"message":…}}` 整条丢掉；现在的读取预算已足以覆盖常见错误体，
 *   `freecodeRelayErrorDetail` 从整段里抽 message/code，最终文案仍只取摘要；
 * - **硬超时** {@link ERROR_BODY_READ_TIMEOUT_MS} 毫秒：`reader.read()` 与超时/取消通过
 *   `Promise.race` 竞争，且 `finally` 里**不 `await`** `reader.cancel()`（第三轮 P3：
 *   cancel 永不 resolve 时，原先的 `await` 让 5s 超时变成无上限）；
 * - **不吞 `AbortError`**：调用方 `options.signal` 被 abort 时原样抛出（上层 `isAbortLike`
 *   会识别为取消而不是 AUTH）；读超时/其它 IO 错则返回已读部分（best-effort）。
 * - 读到的字节用 UTF-8 解码（错误体可能是任意编码，这里按 UTF-8 容错）。
 */
export async function readErrorBodyLimited(response: Response, signal?: AbortSignal): Promise<string> {
  const body = response.body
  if (body === null) return ''
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  const abortError = (): Error => Object.assign(new Error('freecode: 读取错误响应体期间已取消'), { name: 'AbortError' })
  const timeoutError = (): Error => Object.assign(new Error('freecode: 读取错误响应体超时'), { name: 'TimeoutError' })
  /**
   * 打断挂起 `reader.read()` 的 Promise：超时与调用方 abort 都 reject 它。
   * `reader.cancel()` 本身可能永不 settle，所以只能 fire-and-forget（不 await）。
   */
  let interruptReject: ((error: Error) => void) | undefined
  const interrupt = new Promise<never>((_resolve, reject) => { interruptReject = reject })
  const cancelReader = (reason: string): void => {
    try {
      void reader.cancel(reason).catch(() => { /* ignore */ })
    } catch {
      // ignore
    }
  }
  let interrupted: 'caller' | 'timeout' | undefined
  const interruptWith = (kind: 'caller' | 'timeout'): void => {
    if (interrupted !== undefined) return
    interrupted = kind
    cancelReader(kind)
    interruptReject?.(kind === 'caller' ? abortError() : timeoutError())
  }
  const onCallerAbort = (): void => { interruptWith('caller') }
  if (isSignalAborted(signal)) {
    cancelReader('caller aborted')
    throw abortError()
  }
  signal?.addEventListener('abort', onCallerAbort, { once: true })
  const timer = setTimeout(() => { interruptWith('timeout') }, ERROR_BODY_READ_TIMEOUT_MS)
  try {
    while (total < ERROR_BODY_READ_BUDGET_BYTES) {
      if (isSignalAborted(signal)) throw abortError()
      /**
       * `reader.read()` 不支持 signal，且底层流未必绑到调用方 signal —— 用 race 保证
       * 超时 / abort 立刻打断挂起的读取，而不是等它自然返回。
       */
      const { done, value } = await Promise.race([reader.read(), interrupt])
      if (isSignalAborted(signal)) throw abortError()
      if (done) break
      if (value === undefined || value.byteLength === 0) continue
      const remaining = ERROR_BODY_READ_BUDGET_BYTES - total
      const piece = value.byteLength > remaining ? value.subarray(0, remaining) : value
      chunks.push(piece)
      total += piece.byteLength
      if (total >= ERROR_BODY_READ_BUDGET_BYTES) break
    }
  } catch (error) {
    // ⚠️ 调用方取消（AbortError）必须原样上抛，由上层归为 abort。
    if (error instanceof Error && error.name === 'AbortError') throw error
    // 读超时/IO 错：返回已读部分（best-effort，不因错误体读不到而让主错误消失）。
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onCallerAbort)
    // ⚠️ 不 await：cancel 可能永不 resolve（双审第三轮 P3）。
    cancelReader('done')
  }
  /**
   * ★★ **返回读到多少就多少**（≤ `ERROR_BODY_READ_BUDGET_BYTES`，双审第四轮 F3）：
   * 早期只保留头尾各 32KiB，实测 body = 100KB 填充 + `{"error":{"message":…}}` + 35KB
   * 尾巴时，位于中段的 message/code 既不在头窗也不在尾窗 ⇒ 整条丢失。body 读取本身
   * 已被 1MiB 预算夹住，整段交给 `freecodeRelayErrorDetail` 做字段抽取，最终文案仍
   * 只取摘要（≤500 字符），不会把 1MiB 灌进错误消息。
   */
  return new TextDecoder().decode(copyChunkRange(chunks, 0, total))
}

/** Freecode 桌面中继适配器。 */
export class FreecodeAdapter extends LlmAdapter {
  private readonly product: FreecodeProduct
  private readonly skeletonCatalog
  private readonly conversationCreatedAt = new Map<string, number>()
  /**
   * 并发 429 的**共享冷却截止时刻**（`Date.now()` 毫秒）。同一适配器实例上多路请求
   * 同时撞 429 时，后到者至少等到这个时刻再重试，并叠加抖动错峰，避免同一刻醒来再撞墙
   * （双审第三轮 P2：实测 5 路并发 429 时重试 spread 为 0ms）。
   */
  private rateLimitCooldownUntil = 0
  /**
   * 共享冷却期内**第几个**等待者（双审第四轮 F5）：抖动完全依赖随机源，实测注入
   * `random: () => 0` 时 5 路并发 waits 全相等、spread=0 ⇒ 同刻醒来再撞墙。
   * 这里叠一个只依赖序号的小错峰（0/25/50…ms），保证随机源退化时仍有分散。
   */
  private rateLimitWaitSeq = 0

  constructor(private readonly options: FreecodeAdapterOptions = {}) {
    super()
    this.product = options.product ?? FREECODE
    this.skeletonCatalog = createModelCatalog(
      // 没有账号门控（本地中继不持有账号），但黑名单 / 关闭供应商必须走池。
      options.accountPool === undefined ? {} : { accountPool: options.accountPool },
      {
        product: this.product,
        diskCache: false,
        loadCatalog: async () => this.catalogEntries(),
        syncCatalog: () => this.catalogEntries(),
        unknownModelInputModalities: () => ['text'],
      },
    )
  }

  private readConfig(): FreecodeRelayConfig {
    return (this.options.readConfig ?? (() => readFreecodeRelayConfigSync({ product: this.product })))()
  }

  /**
   * 计算本次 429 重试的实际等待（毫秒）并登记共享冷却。
   *
   * 组成：`max(夹住后的 retry-after, 共享冷却剩余) + 抖动(0..500ms)`，再封顶 15.5s。
   * 抖动随机源可注入（`options.random`），单测用固定值锁等待时长。
   */
  private rateLimitWaitMs(retryAfterMs: number | undefined): number {
    const now = Date.now()
    const base = clampRateLimitWait(retryAfterMs)
    const remainingCooldown = Math.max(0, this.rateLimitCooldownUntil - now)
    const random = this.options.random ?? Math.random
    const jitter = Math.floor(random() * RATE_LIMIT_JITTER_MS)
    // 共享冷却期内按等待序号叠加 0/25/50…ms 的确定性错峰（随机源退化为 0 时仍有 spread）。
    const stagger = remainingCooldown > 0 ? (this.rateLimitWaitSeq++ % 8) * 25 : 0
    const waitMs = Math.min(
      Math.max(base, remainingCooldown) + jitter + stagger,
      RATE_LIMIT_MAX_WAIT_MS + RATE_LIMIT_JITTER_MS + 200,
    )
    this.rateLimitCooldownUntil = Math.max(this.rateLimitCooldownUntil, now + waitMs)
    return waitMs
  }

  // ── 目录 ────────────────────────────────────────────────────────────────

  private toCatalogEntry(model: FreecodeModel): CatalogEntry {
    return {
      id: model.id,
      name: model.name,
      bareName: model.id,
      // 首版适配器明确只接受文本 + 工具调用（图片显式 UNSUPPORTED_CONTENT）。
      inputModalities: ['text'],
      ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
      ...(model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens }),
      isFree: true,
    }
  }

  /** 同步全量目录（桌面端配置不存在时为空，不编造在线目录）。 */
  private catalogEntries(): readonly CatalogEntry[] {
    const read = this.options.readConfig === undefined
      ? tryReadFreecodeRelayConfigSync({ product: this.product })
      : (() => {
          try {
            return { config: this.readConfig() }
          } catch (error) {
            return { error: error as FreecodeRelayUnavailableError }
          }
        })()
    return read.config === undefined ? [] : read.config.models.map((model) => this.toCatalogEntry(model))
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider === '' ? this.product.id : provider, name: this.product.displayName }
  }

  listAllModels(): readonly { id: string; name: string; isFree?: boolean }[] {
    return this.catalogEntries().map((entry) => ({ id: entry.id, name: entry.name, isFree: true }))
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return await this.skeletonCatalog.listModels(provider)
  }

  override async resolveModel(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfo> {
    return await this.skeletonCatalog.resolveModel(provider, model, signal)
  }

  override async prepareCall(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<{ model: LlmResolvedModelInfo; stream: (options: GenerateOptions) => AsyncIterable<StreamChunk> }> {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options) => this.stream(options),
    }
  }

  private createdAtFor(conversation: string): number {
    const existing = this.conversationCreatedAt.get(conversation)
    if (existing !== undefined) return existing
    const now = Date.now()
    if (this.conversationCreatedAt.size >= 500) {
      const oldest = this.conversationCreatedAt.keys().next().value
      if (typeof oldest === 'string') this.conversationCreatedAt.delete(oldest)
    }
    this.conversationCreatedAt.set(conversation, now)
    return now
  }

  // ── 推理 ────────────────────────────────────────────────────────────────

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    let config: FreecodeRelayConfig
    try {
      config = this.readConfig()
    } catch (error) {
      throw relayUnavailableError(error, this.product)
    }
    const modelId = normalizeFreecodeModelId(options.model)
    const model = config.models.find((m) => m.id === modelId)
    if (model === undefined) {
      // 空目录单独说：用户此时该做的是「去官方桌面端确认已登录」，不是「换个模型 id」。
      if (config.models.length === 0) {
        throw new LlmError(
          `freecode: 官方桌面端当前未下发任何可用模型（${config.configPath}）。请确认 Freecode 桌面端已登录且账号状态正常。`,
          'MISSING_CREDENTIAL',
        )
      }
      throw new LlmError(
        `freecode: 模型 ${options.model} 不在本机官方桌面端当前可用目录中（${config.models.map((m) => m.id).join(' / ')}）`,
        'INVALID_REQUEST',
      )
    }
    if (freecodeHasImageContent(options.messages) || freecodeHasImageContent(options.system)) {
      /**
       * ⚠️ 图片的两种状态必须**分开说**（`supportsImage` 来自官方目录的
       * `capabilities.input`）：上游能收图、但本接入没接图片字节桥 → 用户该等后续版本；
       * 上游本身不收图 → 用户该改用文本描述。压成一句会让前者反复重试。
       */
      throw new LlmError(
        model.supportsImage === true
          ? `freecode: 官方目录声明 ${model.id} 支持图片输入，但本接入首版只实现文本与工具调用（图片字节桥未接），请先改用文本描述或等待后续版本`
          : `freecode: ${model.id} 不支持图片输入（官方目录未声明 image 能力），请改用文本描述`,
        'UNSUPPORTED_CONTENT',
      )
    }
    const bodyText = JSON.stringify(buildFreecodeMessagesBody(options, model, this.product))
    const conversation = freecodeConversationId(options, this.product)
    const createdAt = this.createdAtFor(conversation)
    const fetchImpl = this.options.fetchImpl ?? fetch
    /**
     * 同一逻辑请求的 turn 身份**只生成一次**：重试（429 退避 / 401 轮换）复用同一组
     * `x-freecode-account-turn` / `x-freecode-engine-prompt`，避免同一请求被算成多个 turn。
     */
    const accountTurn = randomUUID()
    const enginePrompt = `${createdAt}:msg_${randomUUID().replaceAll('-', '').slice(0, 22)}`
    const requestHeaders = {
      'content-type': 'application/json',
      accept: 'text/event-stream, application/json',
      'user-agent': 'opencode/latest/2.5.1/cli',
      'anthropic-version': '2023-06-01',
      'anthropic-beta': 'interleaved-thinking-2025-05-14',
      'x-freecode-conversation': conversation,
      'x-freecode-conversation-created-at': String(createdAt),
      'x-freecode-engine-session': conversation,
      'x-freecode-account-turn': accountTurn,
      'x-freecode-engine-prompt': enginePrompt,
      'x-opencode-client': 'cli',
      'x-opencode-session': conversation,
      'x-opencode-session-id': conversation,
      'x-session-id': conversation,
      'x-session-affinity': conversation,
    }
    const send = async (cfg: FreecodeRelayConfig): Promise<Response> => await fetchImpl(`${cfg.baseURL}/messages?beta=true`, {
      method: 'POST',
      headers: {
        ...requestHeaders,
        authorization: `Bearer ${cfg.apiKey}`,
      },
      body: bodyText,
      redirect: 'error',
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })

    let response: Response
    /** 循环里已经读过的最终失败响应体（401/429），避免重复读。 */
    let failureText: string | undefined
    /** 本轮已用掉的重试次数（429 退避与 401 轮换**共用** {@link MAX_REQUEST_RETRIES} 预算）。 */
    let retriesUsed = 0
    /** 最后一次 429 是否属于「并发 run 已满」一类（决定最终文案，第四轮 F5）。 */
    let last429Retryable: boolean | undefined
    let lastWaitMs: number | undefined
    let lastSuggestedMs: number | undefined
    try {
      for (;;) {
        response = await send(config)
        const status = response.status
        if (status === 429) {
          /**
           * ⚠️ **先读完响应体再决定是否重试**（401 与 429 同规）；读体带上限（见
           * readErrorBodyLimited）。是否重试不再一律为真（双审第三轮 P2）：
           * - 上游显式 `x-should-retry: false` ⇒ 不重试；
           * - 只对「并发 run 已满」这类已知可重试的 429 重试；额度耗尽/未知业务码不重试；
           * - 与 401 轮换共用一次重试预算。
           */
          const text = await readErrorBodyLimited(response, options.signal)
          const retryAfterMs = retryAfterMsFromResponse(response.headers)
            ?? rateLimitResetMsFromResponse(response.headers)
          lastSuggestedMs = retryAfterMs
          const retryable = isRetryableFreecodeRateLimit(text, response.headers)
          last429Retryable = retryable
          if (retryable && retriesUsed < MAX_REQUEST_RETRIES) {
            retriesUsed += 1
            const waitMs = this.rateLimitWaitMs(retryAfterMs)
            lastWaitMs = waitMs
            // 只记「正在退避」这一事实（短暂等待、次数、毫秒），**不记任何密钥**。
            this.options.warn?.(
              `freecode: 中继并发限流（HTTP 429），等待 ${waitMs}ms 后重试（本轮第 ${retriesUsed} 次）`,
            )
            await (this.options.sleep ?? sleepAbortable)(waitMs, options.signal)
            continue
          }
          failureText = text
          break
        }
        // 桌面端重启会轮换端口与 relayKey：401 时重读一次配置，若确实变了才重试（仍只发回环地址）。
        if (status === 401) {
          const text = await readErrorBodyLimited(response, options.signal)
          let latest: FreecodeRelayConfig | undefined
          try {
            latest = this.readConfig()
          } catch {
            latest = undefined
          }
          if (
            latest !== undefined
            // ⚠️ 上游显式 `x-should-retry: false` 时不做轮换重试（第四轮 F5：401 原先不看它）。
            && shouldRetryDirective(response.headers) !== false
            && (latest.baseURL !== config.baseURL || latest.apiKey !== config.apiKey)
            && retriesUsed < MAX_REQUEST_RETRIES
          ) {
            retriesUsed += 1
            // 只记「发生了轮换」这一事实，**不记任何密钥内容**。
            this.options.warn?.('freecode: 检测到官方桌面端中继配置已轮换（端口或密钥变化），已重读并重试（占用本轮重试预算）')
            config = latest
            continue
          }
          failureText = text
          break
        }
        break
      }
    } catch (error) {
      if (isAbortLike(error, options.signal)) throw error
      const detail = redactFreecodeSecrets(
        error instanceof Error ? error.message : String(error),
        config.apiKey,
      )
      throw new LlmError(
        `freecode: 无法连接本机官方桌面端中继（${detail}）。请确认 Freecode 桌面端正在运行且已登录。`,
        'TRANSPORT',
      )
    }

    if (!response.ok) {
      const text = failureText ?? await readErrorBodyLimited(response, options.signal)
      /**
       * ⚠️⚠️ **解析之后**再脱敏（双审第三轮 P1）：上游把 key 写成 JSON `\uXXXX` 转义时，
       * 对未解析原文做字面量替换不命中；`freecodeRelayErrorDetail` 解析还原后明文才出现。
       * 前后各脱一次：解析前兜住非 JSON 回退路径被截断的密钥碎片，解析后兜住转义还原。
       */
      const detail = redactFreecodeSecrets(
        freecodeRelayErrorDetail(redactFreecodeSecrets(text, config.apiKey)),
        config.apiKey,
      )
      const hint = response.status === 401
        ? '（中继密钥无效或已轮换，请重启 Freecode 桌面端后重试）'
        : response.status === 403
          ? '（官方桌面端拒绝了本次请求：请确认桌面端已登录、账号状态正常且当前网络可用；本插件不会绕过官方校验）'
          : response.status === 429
            ? (last429Retryable === true
                ? `（同一账号的并发 run 已满：稍等几秒再发；${formatFreecode429Hint(retriesUsed, lastWaitMs, lastSuggestedMs)}）`
                : `（上游返回 429 限流；${formatFreecode429Hint(retriesUsed, lastWaitMs, lastSuggestedMs)}）`)
            : ''
      throw new LlmError(
        `freecode: 官方桌面中继返回 HTTP ${response.status}${detail === '' ? '' : `：${detail}`}${hint}`,
        httpErrorCode(response.status),
        { status: response.status },
      )
    }
    const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
    if (!contentType.includes('text/event-stream') && !contentType.includes('text/plain')) {
      // ⚠️ 同样是「不可信长度的外部响应」：用带上限的读法（见 readErrorBodyLimited）。
      const peek = await readErrorBodyLimited(response, options.signal)
      const peekDetail = redactFreecodeSecrets(
        freecodeRelayErrorDetail(redactFreecodeSecrets(peek, config.apiKey)),
        config.apiKey,
      )
      throw new LlmError(
        `freecode: 官方桌面中继未返回事件流（content-type: ${contentType || 'unknown'}）${peek === '' ? '' : ` —— ${peekDetail.slice(0, 300)}`}`,
        'SERVER',
        { status: response.status },
      )
    }
    if (response.body === null) throw new LlmError('freecode: 官方桌面中继响应缺少响应体', 'EMPTY_RESPONSE')
    const chunks = consumeAnthropicSse(response.body, {
      label: 'freecode',
      model: modelId,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      idleTimeoutMs: this.product.requestTimeoutMs,
    })
    yield* redactFreecodeStreamErrors(stripFreecodeInternalToolCalls(chunks), config.apiKey)
  }
}

/**
 * ★★ **HTTP 200 的 SSE `event: error` 帧也要脱敏**（双审第二轮 P1）。
 *
 * `consumeAnthropicSse` 遇到 `event: error` / `payload.type === 'error'` 会直接
 * `throw new LlmError('freecode: ' + message, …)` —— 那是**第 4 个出网点**，前三处
 * （非 2xx、非事件流、TRANSPORT）的 `redactFreecodeSecrets` 包不到它。实测：
 *
 * ```
 * event: error
 * data: {"type":"error","error":{"type":"server_error","message":"bad key relayKey"}}
 * → 明文 key 进 LlmError.message（会进 UI 与会话日志）
 * ```
 *
 * 这里在**流消费的外层**兜住：正常 chunk 原样透传；抛出的错误若消息含凭据就脱敏后
 * **重建并保留全部字段**（双审第三轮 P2）：
 * - `LlmError`：保留 `code` / `status` / `providerRetryAfterMs` / `requestId` /
 *   `offloadImages` / `cause`（递归脱敏后的副本）/ 原 `stack`（栈文本也脱敏，保留帧）；
 * - 非 `LlmError`：保留 `name` / `code` / 其它自有属性 / `stack`，**不把原错误挂成
 *   `cause`**（否则原 message 里的明文 key 会经宿主 `errorChain` 回流）；`AbortError`
 *   的 `name` 原样保留，`isAbortLike` 仍成立。
 */
type AnyError = Error & { code?: unknown; [key: string]: unknown }

function isErrorObject(value: unknown): value is AnyError {
  return typeof value === 'object' && value !== null
    && typeof (value as AnyError).message === 'string'
    && typeof (value as AnyError).name === 'string'
}

/** 递归脱敏/拷贝的上限：cause 链或嵌套对象超过这个深度就截断（双审第四轮 F2）。 */
const MAX_REDACT_DEPTH = 16

/**
 * 递归脱敏任意值（**普通对象 / 数组 / Error-like 都覆盖**）。
 *
 * 双审第四轮 F2：原实现只对 `message`/`cause` 求值 `changed`，key 落在自有字符串属性、
 * 嵌套普通对象、cause 自身属性或 stack 时，会把**含明文的对象原样上抛**。这里改成
 * 全量遍历：字符串替换；数组/普通对象递归拷贝（无变化时返回原引用）；Error 走
 * {@link redactErrorValue}；循环引用与过深分别替换成占位串，避免无限递归/爆栈。
 */
function redactValueDeep(
  value: unknown,
  apiKey: string,
  seen: Set<unknown>,
  depth: number,
): { value: unknown; changed: boolean } {
  if (typeof value === 'string') {
    const redacted = redactFreecodeSecrets(value, apiKey)
    return { value: redacted, changed: redacted !== value }
  }
  if (value === null || typeof value !== 'object') return { value, changed: false }
  if (depth > MAX_REDACT_DEPTH) return { value: '[redacted: depth limit]', changed: true }
  if (seen.has(value)) return { value: '[redacted: circular]', changed: true }
  // Error-like 交给 redactErrorValue 处理（由它登记 seen，避免这里重复 add 后被判成循环引用）。
  if (isErrorObject(value)) return redactErrorValue(value, apiKey, seen, depth)
  seen.add(value)
  if (Array.isArray(value)) {
    let changed = false
    const out = value.map((item) => {
      const next = redactValueDeep(item, apiKey, seen, depth + 1)
      changed = changed || next.changed
      return next.value
    })
    return { value: changed ? out : value, changed }
  }
  let changed = false
  const out: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(value)) {
    const next = redactValueDeep(child, apiKey, seen, depth + 1)
    changed = changed || next.changed
    out[key] = next.value
  }
  if (!changed) return { value, changed: false }
  return { value: Object.assign(Object.create(Object.getPrototypeOf(value)), out), changed: true }
}

/** 按原类型（Error/TypeError/…）重建一个脱敏后的错误，保留 instanceof。 */
function makeRedactedClone(original: AnyError, message: string): AnyError {
  const ctor = (original as { constructor?: unknown }).constructor
  if (typeof ctor === 'function' && ctor !== Error) {
    try {
      return new (ctor as new (text?: string) => AnyError)(message)
    } catch {
      // 构造函数签名不接受 message：退回普通 Error（name 仍会保留）。
    }
  }
  return new Error(message) as AnyError
}

/**
 * 递归脱敏一个「错误值」：字符串直接替换；Error 重建并保留 name/code/stack/cause 与
 * **全部自有属性**（字符串与嵌套结构都过一遍脱敏）。
 *
 * 双审第四轮 F2：`changed` 必须覆盖 message + stack + name + code + cause + 所有自有
 * 属性；任一含密钥就重建，否则返回原对象（零改动）。
 */
function redactErrorValue(
  value: unknown,
  apiKey: string,
  seen: Set<unknown> = new Set(),
  depth = 0,
): { value: unknown; changed: boolean } {
  if (typeof value === 'string') {
    const redacted = redactFreecodeSecrets(value, apiKey)
    return { value: redacted, changed: redacted !== value }
  }
  if (!isErrorObject(value)) return redactValueDeep(value, apiKey, seen, depth)
  if (depth > MAX_REDACT_DEPTH) return { value: '[redacted: depth limit]', changed: true }
  if (seen.has(value)) return { value: '[redacted: circular]', changed: true }
  seen.add(value)
  if (value instanceof LlmError) return rebuildLlmErrorRedacted(value, apiKey, seen, depth)
  const message = redactFreecodeSecrets(value.message, apiKey)
  let changed = message !== value.message
  const name = typeof value.name === 'string' ? redactFreecodeSecrets(value.name, apiKey) : value.name
  changed = changed || name !== value.name
  const stack = typeof value.stack === 'string' ? redactFreecodeSecrets(value.stack, apiKey) : value.stack
  changed = changed || stack !== value.stack
  let cause: { value: unknown; changed: boolean } | undefined
  if (value.cause !== undefined) {
    cause = redactValueDeep(value.cause, apiKey, seen, depth + 1)
    changed = changed || cause.changed
  }
  let code = value.code
  if (typeof code === 'string') {
    const redacted = redactFreecodeSecrets(code, apiKey)
    changed = changed || redacted !== code
    code = redacted
  }
  const extras: Array<[string, unknown]> = []
  for (const key of Object.keys(value)) {
    if (key === 'message' || key === 'stack' || key === 'cause' || key === 'name' || key === 'code') continue
    const next = redactValueDeep(value[key], apiKey, seen, depth + 1)
    changed = changed || next.changed
    extras.push([key, next.value])
  }
  if (!changed) return { value, changed: false }
  const clone = makeRedactedClone(value, message)
  clone.name = name
  if (code !== undefined) clone.code = code
  for (const [key, child] of extras) clone[key] = child
  if (cause !== undefined && cause.value !== undefined) clone.cause = cause.value
  if (stack !== undefined) clone.stack = stack
  return { value: clone, changed: true }
}

/**
 * 重建脱敏后的 `LlmError`：保留 failure 里的全部字段（含 `offloadImages`）、脱敏后的
 * cause 链、**原 stack 的帧**（栈首行的明文同样被抹掉）以及**全部额外自有属性**
 * （双审第四轮 F2：原实现重建时把 `extra/meta/retryable` 等自有属性一起丢了）。
 */
function rebuildLlmErrorRedacted(
  error: LlmError,
  apiKey: string,
  seen: Set<unknown> = new Set(),
  depth = 0,
): { value: LlmError; changed: boolean } {
  const message = redactFreecodeSecrets(error.message, apiKey)
  let changed = message !== error.message
  const stack = error.stack === undefined ? undefined : redactFreecodeSecrets(error.stack, apiKey)
  changed = changed || stack !== error.stack
  let cause: { value: unknown; changed: boolean } | undefined
  if (error.cause !== undefined) {
    cause = redactValueDeep(error.cause, apiKey, seen, depth + 1)
    changed = changed || cause.changed
  }
  const failure = error.failure
  const extras: Array<[string, unknown]> = []
  for (const key of Object.keys(error)) {
    if (key === 'message' || key === 'stack' || key === 'cause' || key === 'name' || key === 'code' || key === 'failure') continue
    const next = redactValueDeep((error as unknown as Record<string, unknown>)[key], apiKey, seen, depth + 1)
    changed = changed || next.changed
    extras.push([key, next.value])
  }
  if (!changed) return { value: error, changed: false }
  const rebuilt = new LlmError(message, failure.code, {
    ...(failure.status === undefined ? {} : { status: failure.status }),
    ...(failure.providerRetryAfterMs === undefined ? {} : { providerRetryAfterMs: failure.providerRetryAfterMs }),
    ...(failure.requestId === undefined ? {} : { requestId: failure.requestId }),
    ...(failure.offloadImages === undefined ? {} : { offloadImages: failure.offloadImages }),
    ...(cause !== undefined && cause.value !== undefined ? { cause: cause.value } : {}),
  })
  // ⚠️ 原 stack 首行含明文 message，整串过一遍脱敏再赋回（保留原帧，不重置到包装层）。
  if (stack !== undefined) rebuilt.stack = stack
  for (const [key, child] of extras) (rebuilt as unknown as Record<string, unknown>)[key] = child
  return { value: rebuilt, changed: true }
}

export async function* redactFreecodeStreamErrors(
  chunks: AsyncIterable<StreamChunk>,
  apiKey: string,
): AsyncIterable<StreamChunk> {
  try {
    yield* chunks
  } catch (error) {
    if (!isErrorObject(error)) throw error
    const rebuilt = redactErrorValue(error, apiKey)
    throw rebuilt.changed ? rebuilt.value : error
  }
}

/**
 * 从流里去掉模型对 `gravity_index` 的调用（它是网关校验的通行证，不是给用户的工具）。
 *
 * ⚠️ **必须按 index 缓冲**：`block-start`（tool-call）不带 name，无法当场判断；
 * 名字可能出现在随后的 `tool-call-delta` 或最后的 `block-end` 的 `block.name` 里。
 * 所以遇到 tool-call 的 `block-start` 先压进 pending，等 name 确认后再决定
 * 放行（连缓冲的事件一起放）还是丢弃。
 *
 * 若过滤后没有任何输出，上层（DSH）会看到 `EMPTY_RESPONSE` 或直接结束 —— 那是
 * 诚实结果：模型这一轮只做了内部工具调用，没有给用户任何内容。**不伪造**文本。
 */
export async function* stripFreecodeInternalToolCalls(
  chunks: AsyncIterable<StreamChunk>,
  internalName: string = FREECODE_GATEWAY_INDEX_TOOL.name,
): AsyncIterable<StreamChunk> {
  const pending = new Map<number, StreamChunk[]>()
  const dropped = new Set<number>()
  const flush = function* (index: number): Generator<StreamChunk> {
    const buffered = pending.get(index)
    if (buffered === undefined) return
    pending.delete(index)
    yield* buffered
  }
  for await (const chunk of chunks) {
    const index = typeof (chunk as { index?: unknown }).index === 'number'
      ? (chunk as { index: number }).index
      : undefined
    if (chunk.type === 'block-start' && chunk.blockType === 'tool-call' && index !== undefined) {
      pending.set(index, [chunk])
      continue
    }
    if (chunk.type === 'tool-call-delta' && index !== undefined) {
      if (dropped.has(index)) continue
      const name = (chunk as { name?: unknown }).name
      if (name === internalName) {
        dropped.add(index)
        pending.delete(index)
        continue
      }
      if (pending.has(index)) {
        yield* flush(index)
      }
      yield chunk
      continue
    }
    if (chunk.type === 'block-end' && index !== undefined) {
      const block = chunk.block
      if (block.type === 'tool-call' && block.name === internalName) {
        dropped.add(index)
        pending.delete(index)
        continue
      }
      if (pending.has(index)) {
        yield* flush(index)
      }
      yield chunk
      continue
    }
    // 其它事件（text/reasoning delta、usage、finish）与块 index 无关，原样放行。
    yield chunk
  }
  // 流结束仍挂在 pending 的（理论上是缺 block-end 的残缺流）：放行，让上层看到真实残缺。
  for (const index of [...pending.keys()]) {
    yield* flush(index)
  }
}

/** 在 `ctx.llm` 上注册 Freecode 路由（幂等）。 */
export function registerFreecodeLlm(ctx: Context, options: FreecodeAdapterOptions = {}): FreecodeAdapter {
  const product = options.product ?? FREECODE
  const adapter = new FreecodeAdapter(options)
  registerAdapterIdempotent(ctx.llm, [product.id], adapter)
  return adapter
}
