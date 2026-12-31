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

import { createHash, randomUUID } from 'node:crypto'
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
}

const CONVERSATION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const ENGINE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,100}$/
const DEFAULT_MAX_TOKENS = 8192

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
  if (Array.isArray(options.tools) && options.tools.length > 0) {
    const tools = toAnthropicTools(options.tools)
    if (tools.length > 0) body['tools'] = tools
  }
  if (options.temperature !== undefined) body['temperature'] = options.temperature
  if (Array.isArray(options.stop) && options.stop.length > 0) body['stop_sequences'] = options.stop
  return body
}

/** 从生成参数派生稳定会话 id（DSH sessionId 合法时直接复用）。 */
export function freecodeConversationId(options: GenerateOptions, product: FreecodeProduct = FREECODE): string {
  const supplied = typeof options.sessionId === 'string' ? options.sessionId.trim() : ''
  if (CONVERSATION_ID.test(supplied)) {
    return ENGINE_SESSION_ID.test(supplied) ? supplied : `ses_${createHash('sha256').update(supplied).digest('hex').slice(0, 40)}`
  }
  const seed = JSON.stringify({ system: options.system ?? '', messages: options.messages ?? [] })
  return `ses_${createHash('sha256').update(`${product.id}\0${seed}`).digest('hex').slice(0, 40)}`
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

    const send = async (cfg: FreecodeRelayConfig): Promise<Response> => await fetchImpl(`${cfg.baseURL}/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'text/event-stream, application/json',
        authorization: `Bearer ${cfg.apiKey}`,
        'user-agent': 'opencode/latest/2.5.1/cli',
        'anthropic-version': '2023-06-01',
        'x-freecode-conversation': conversation,
        'x-freecode-conversation-created-at': String(createdAt),
        'x-freecode-engine-session': conversation,
        'x-freecode-account-turn': randomUUID(),
        'x-freecode-desktop-funded-catalog': '1',
      },
      body: bodyText,
      redirect: 'error',
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })

    let response: Response
    /**
     * 401 分支必须**先读完响应体再决定是否重试**。
     *
     * ⚠️ 早先写法是「先 `body.cancel()` 再判轮换」，后果是：不重试时那条 401 的
     * **服务端原因被整个丢掉**（`response.text()` 已是空串），用户只看到一句
     * 「中继密钥无效」而看不到上游真正说的话。这里改用局部变量把它留住。
     */
    let unauthorizedDetail: string | undefined
    try {
      response = await send(config)
      // 桌面端重启会轮换端口与 relayKey：401 时重读一次配置，若确实变了才重试（仍只发回环地址）。
      if (response.status === 401) {
        unauthorizedDetail = await response.text().catch(() => '')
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
      const text = unauthorizedDetail ?? await response.text().catch(() => '')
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
          : ''
      throw new LlmError(
        `freecode: 官方桌面中继返回 HTTP ${response.status}${detail === '' ? '' : `：${detail}`}${hint}`,
        httpErrorCode(response.status),
        { status: response.status },
      )
    }
    const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
    if (!contentType.includes('text/event-stream') && !contentType.includes('text/plain')) {
      const peek = await response.text().catch(() => '')
      throw new LlmError(
        `freecode: 官方桌面中继未返回事件流（content-type: ${contentType || 'unknown'}）${peek === '' ? '' : ` —— ${freecodeRelayErrorDetail(redactFreecodeSecrets(peek, config.apiKey)).slice(0, 300)}`}`,
        'SERVER',
        { status: response.status },
      )
    }
    if (response.body === null) throw new LlmError('freecode: 官方桌面中继响应缺少响应体', 'EMPTY_RESPONSE')
    yield* consumeAnthropicSse(response.body, {
      label: 'freecode',
      model: modelId,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      idleTimeoutMs: this.product.requestTimeoutMs,
    })
  }
}

/** 在 `ctx.llm` 上注册 Freecode 路由（幂等）。 */
export function registerFreecodeLlm(ctx: Context, options: FreecodeAdapterOptions = {}): FreecodeAdapter {
  const product = options.product ?? FREECODE
  const adapter = new FreecodeAdapter(options)
  registerAdapterIdempotent(ctx.llm, [product.id], adapter)
  return adapter
}
