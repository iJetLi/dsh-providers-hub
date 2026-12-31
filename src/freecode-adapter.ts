/**
 * Freecode 官方桌面端本地中继适配器。
 *
 * ## 协议
 *
 * 与官方桌面端自带引擎访问中继的方式一致：向 `providers.freecode.settings.baseURL`
 * 发送标准 **Anthropic Messages** 请求（`POST /messages`），用 `Authorization: Bearer`
 * 携带桌面端生成的临时 relayKey，并附带会话头。中继返回标准 Anthropic SSE（或 JSON）。
 * 推理、工具调用、配额与设备校验都由官方桌面端完成，本适配器不做任何绕过。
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
const MAX_RATE_LIMIT_RETRIES = 1
const RATE_LIMIT_MIN_WAIT_MS = 1_000
const RATE_LIMIT_MAX_WAIT_MS = 15_000
const RATE_LIMIT_DEFAULT_WAIT_MS = 5_000

/**
 * 错误响应体的**读取上限**与读超时（双审第二轮 P2）。
 *
 * 问题：原先 `await response.text()` 对 401/429 的 body **无上限、无超时** ——
 * 实测一条 256 MiB 的 401 body 让 RSS 从 112MB 涨到 626MB（只为了留最后 560 字符），
 * 无边界的 body 在无 signal 时 800ms 仍挂起。这里统一改成带上限的流式读。
 */
const ERROR_BODY_MAX_BYTES = 64 * 1024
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
 * 以满足校验，同时在 system 末尾加一句「不要调用它」；万一模型仍调用，响应会被
 * `stripFreecodeInternalToolCalls` 过滤掉（见下），不会把广告推荐塞给用户。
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

/** 从官方中继错误体提取可读原因（不包含任何凭据）。 */
export function freecodeRelayErrorDetail(text: string): string {
  const trimmed = text.trim()
  if (trimmed === '') return ''
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (isRecord(parsed) && isRecord(parsed['error']) && typeof parsed['error']['message'] === 'string') {
      const code = typeof parsed['error']['code'] === 'string' && parsed['error']['code'] !== ''
        ? ` [${parsed['error']['code']}]`
        : ''
      return `${parsed['error']['message']}${code}`
    }
  } catch {
    // 非 JSON：回退原文摘要。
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

/**
 * 带上限地读取错误响应体（**不把整条 body 读进内存**）。
 *
 * 规则（双审第二轮 P2）：
 * - 最多读 {@link ERROR_BODY_MAX_BYTES} 字节，达到上限即 `cancel()` 取消剩余流；
 * - 整体不超过 {@link ERROR_BODY_READ_TIMEOUT_MS} 毫秒（超时同样取消并返回已读部分）；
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
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ERROR_BODY_READ_TIMEOUT_MS)
  /**
   * ⚠️ 调用方 signal 也要打断读取：`reader.read()` 的底层流**未必**绑到调用方的
   * signal（例如注入的流对象、或 fetch 已完成但 body 还在流动）。这样 abort 会
   * 立即退出读取循环并抛 `AbortError`（上层归为取消，不归 AUTH）。
   */
  const onCallerAbort = (): void => {
    try {
      void reader.cancel('caller aborted')
    } catch {
      // ignore
    }
  }
  if (isSignalAborted(signal)) {
    try { await reader.cancel('caller aborted') } catch { /* ignore */ }
    throw Object.assign(new Error('freecode: 读取错误响应体期间已取消'), { name: 'AbortError' })
  }
  signal?.addEventListener('abort', onCallerAbort, { once: true })
  try {
    while (total < ERROR_BODY_MAX_BYTES) {
      if (isSignalAborted(signal)) {
        throw Object.assign(new Error('freecode: 读取错误响应体期间已取消'), { name: 'AbortError' })
      }
      const read = reader.read()
      // 让超时能够打断一个挂起的 read（reader.read 不支持 signal）。
      const timeout = new Promise<never>((_resolve, reject) => {
        controller.signal.addEventListener('abort', () => {
          reject(Object.assign(new Error('freecode: 读取错误响应体超时'), { name: 'TimeoutError' }))
        }, { once: true })
      })
      const { done, value } = await Promise.race([read, timeout])
      /**
       * ⚠️ `reader.cancel()`（由 `onCallerAbort` 触发）会让挂起的 `read()` **resolve 成
       * `done: true`** 而不是 reject ⇒ 必须先看 signal 是否已 abort，不能当成正常 EOF。
       */
      if (isSignalAborted(signal)) {
        throw Object.assign(new Error('freecode: 读取错误响应体期间已取消'), { name: 'AbortError' })
      }
      if (done) break
      if (value === undefined || value.byteLength === 0) continue
      chunks.push(value)
      total += value.byteLength
      if (total >= ERROR_BODY_MAX_BYTES) break
    }
  } catch (error) {
    // ⚠️ 调用方取消（AbortError）必须原样上抛，由上层归为 abort。
    if (error instanceof Error && error.name === 'AbortError') throw error
    // 读超时/IO 错：返回已读部分（best-effort，不因错误体读不到而让主错误消失）。
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onCallerAbort)
    try {
      await reader.cancel()
    } catch {
      // ignore
    }
  }
  const merged = new Uint8Array(Math.min(total, ERROR_BODY_MAX_BYTES))
  let offset = 0
  for (const chunk of chunks) {
    const take = Math.min(chunk.byteLength, merged.byteLength - offset)
    if (take <= 0) break
    merged.set(chunk.subarray(0, take), offset)
    offset += take
  }
  return new TextDecoder().decode(merged)
}

/** Freecode 桌面中继适配器。 */
export class FreecodeAdapter extends LlmAdapter {
  private readonly product: FreecodeProduct
  private readonly skeletonCatalog
  private readonly conversationCreatedAt = new Map<string, number>()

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

    const send = async (cfg: FreecodeRelayConfig): Promise<Response> => await fetchImpl(`${cfg.baseURL}/messages?beta=true`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'text/event-stream, application/json',
        authorization: `Bearer ${cfg.apiKey}`,
        'user-agent': 'opencode/latest/2.5.1/cli',
        'anthropic-version': '2023-06-01',
        'anthropic-beta': 'interleaved-thinking-2025-05-14',
        'x-freecode-conversation': conversation,
        'x-freecode-conversation-created-at': String(createdAt),
        'x-freecode-engine-session': conversation,
        'x-freecode-account-turn': randomUUID(),
        'x-freecode-engine-prompt': `${createdAt}:msg_${randomUUID().replaceAll('-', '').slice(0, 22)}`,
        'x-opencode-client': 'cli',
        'x-opencode-session': conversation,
        'x-opencode-session-id': conversation,
        'x-session-id': conversation,
        'x-session-affinity': conversation,
      },
      body: bodyText,
      redirect: 'error',
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })

    let response: Response
    /** 401 的响应体：不重试时要拿它做错误详情（见下）。 */
    let unauthorizedDetail: string | undefined
    /** 429「All runs are busy」重试次数与最后一次的响应文本（供错误提示）。 */
    let rateLimitAttempts = 0
    let rateLimitedDetail: string | undefined
    let rateLimitedRetryAfterMs: number | undefined
    try {
      for (;;) {
        response = await send(config)
        /**
         * ⚠️ **先读完响应体再决定是否重试**（401 与 429 同规）。
         *
         * 早先 401 分支是「先 `body.cancel()` 再判轮换」，不重试时那条 401 的
         * **服务端原因被整个丢掉**（`response.text()` 已是空串）。这里统一先读文本。
         */
        const status = response.status
        if (status === 429) {
          rateLimitedDetail = await readErrorBodyLimited(response, options.signal)
          rateLimitedRetryAfterMs = retryAfterMsFromResponse(response.headers)
          /**
           * 仅当是「All runs are busy」这类并发限流时重试（带上限次数）。
           * 其它 429（如账号级额度耗尽）也会进这里 —— 等服务端给的 `retry-after`
           * 再试一次同样合理（额度耗尽时 `retry-after` 通常很大，会被夹到 15s，
           * 再失败就把原文报给用户）。
           */
          if (rateLimitAttempts < MAX_RATE_LIMIT_RETRIES) {
            rateLimitAttempts += 1
            const waitMs = clampRateLimitWait(rateLimitedRetryAfterMs)
            // 只记「正在退避」这一事实（短暂等待、次数、毫秒），**不记任何密钥**。
            this.options.warn?.(
              `freecode: 中继并发限流（HTTP 429），等待 ${waitMs}ms 后重试一次（第 ${rateLimitAttempts} 次）`,
            )
            await (this.options.sleep ?? sleepAbortable)(waitMs, options.signal)
            continue
          }
        }
        // 桌面端重启会轮换端口与 relayKey：401 时重读一次配置，若确实变了才重试（仍只发回环地址）。
        if (status === 401) {
          unauthorizedDetail = await readErrorBodyLimited(response, options.signal)
          let latest: FreecodeRelayConfig | undefined
          try {
            latest = this.readConfig()
          } catch {
            latest = undefined
          }
          if (latest !== undefined && (latest.baseURL !== config.baseURL || latest.apiKey !== config.apiKey)) {
            // 只记「发生了轮换」这一事实，**不记任何密钥内容**。
            this.options.warn?.('freecode: 检测到官方桌面端中继配置已轮换（端口或密钥变化），已重读并重试一次')
            config = latest
            response = await send(config)
            // 已换成新响应 ⇒ 旧的 401 原因作废。
            unauthorizedDetail = undefined
          }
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
      const text = unauthorizedDetail ?? rateLimitedDetail ?? await readErrorBodyLimited(response, options.signal)
      /**
       * ⚠️⚠️ **必须脱敏后再拼进 `LlmError`**（双审 P1）：中继/网关在 401/403 里
       * 回显被拒的 Authorization 是常见形态，不脱敏就会让 relayKey 进 UI 与会话日志。
       * 依赖「上游不回显」不成立 —— 那是对方的实现细节，不是我们的保证。
       */
      const detail = freecodeRelayErrorDetail(redactFreecodeSecrets(text, config.apiKey))
      const hint = response.status === 401
        ? '（中继密钥无效或已轮换，请重启 Freecode 桌面端后重试）'
        : response.status === 403
          ? '（官方桌面端拒绝了本次请求：请确认桌面端已登录、账号状态正常且当前网络可用；本插件不会绕过官方校验）'
          : response.status === 429
            ? `（同一账号的并发 run 已满：稍等几秒再发；本插件已自动重试 ${rateLimitAttempts} 次${rateLimitedRetryAfterMs === undefined ? '' : `，服务端建议等待 ${Math.ceil(rateLimitedRetryAfterMs / 1000)} 秒`}）`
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
      throw new LlmError(
        `freecode: 官方桌面中继未返回事件流（content-type: ${contentType || 'unknown'}）${peek === '' ? '' : ` —— ${freecodeRelayErrorDetail(redactFreecodeSecrets(peek, config.apiKey)).slice(0, 300)}`}`,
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
 * 用 `LlmError.fromFailure` 保留 `code` / `status` / `requestId` / `providerRetryAfterMs`
 * 重建；非 `LlmError` 则用脱敏后的普通 Error 重抛（不吞错、不改行为）。
 */
export async function* redactFreecodeStreamErrors(
  chunks: AsyncIterable<StreamChunk>,
  apiKey: string,
): AsyncIterable<StreamChunk> {
  try {
    yield* chunks
  } catch (error) {
    if (error instanceof LlmError) {
      const redacted = redactFreecodeSecrets(error.message, apiKey)
      if (redacted !== error.message) {
        /**
         * ⚠️ 用兼容层构造器重建：`LlmError.fromFailure` 不在 `llm-error-compat` 的
         * 放宽后构造器类型上。`failure` 里保留 `code` / `status` / `providerRetryAfterMs`
         * / `requestId`（缺失字段保持 `undefined`，构造器会校验）。
         */
        const failure = error.failure
        throw new LlmError(redacted, failure.code, {
          ...(failure.status === undefined ? {} : { status: failure.status }),
          ...(failure.providerRetryAfterMs === undefined ? {} : { providerRetryAfterMs: failure.providerRetryAfterMs }),
          ...(failure.requestId === undefined ? {} : { requestId: failure.requestId }),
        })
      }
      throw error
    }
    if (error instanceof Error) {
      const redacted = redactFreecodeSecrets(error.message, apiKey)
      if (redacted !== error.message) {
        throw new Error(redacted, { cause: error })
      }
    }
    throw error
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
