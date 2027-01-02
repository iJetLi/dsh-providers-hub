/**
 * TeleAgent（天翼 AI）LLM 适配器。
 *
 * ## 协议
 *
 * OpenAI Chat Completions 兼容（SSE），但请求必须带 v1 两轮 HMAC 签名
 * （见 `teleagent-sign.ts`）：请求体**只序列化一次**，同一份字符串既用于签名
 * 也用于实际发送（哈希覆盖真实字节）。
 *
 * ## 目录
 *
 * 共享 `createModelCatalog` 做门控 / 黑名单 / 模态三态。
 *
 * ## 多账号
 *
 * 槽制（与 marvis / modelscope 同形）：`slots()` 由接线层按账号池顺序产出；
 * 本适配器按序换号重试。**认证类 / 限流 / 上游故障只换号、不写冷却标记**
 * （本渠道 registry `rateLimit: false`，没有探测与限流按钮）。400 / 404 / 422
 * 换号无益，直接上抛。已开始产出内容的流不重放。
 *
 * @module teleagent-adapter
 */

import {
  LlmAdapter,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { Context } from '@deepseek-ai/cordis'
import type { AccountPool } from './account-pool.js'
import { isAbortLike } from './aggregate-adapter.js'
import { LlmError } from './llm-error-compat.js'
import { registerAdapterIdempotent } from './llm-register-compat.js'
import { createModelCatalog, type CatalogEntry } from './model-catalog.js'
import { collectImages, consumeOpenAiSse, errorDetail, httpErrorCode, serializeMessages } from './openai-compat.js'
import {
  formatTeleagentModelName,
  isTeleagentFreeModel,
  TELEAGENT,
  TELEAGENT_MODELS,
  type TeleagentModel,
  type TeleagentProduct,
} from './teleagent-product.js'
import { buildTeleagentInferHeaders } from './teleagent-sign.js'
import {
  createTeleagentTrafficGuard,
  isTeleagentAccountBanned40109,
  isTeleagentRiskControl40105,
  isTeleagentSlotBusy,
  teleagentGuardKeyOf,
  type TeleagentTrafficGuard,
} from './teleagent-traffic-guard.js'
import { isTeleagentCredentialExpired, type TeleagentCredential } from './teleagent.js'

/** 一个可用账号槽（接线层已解析好凭据）。 */
export interface TeleagentSlot {
  readonly id: string
  readonly credential: TeleagentCredential
}

/** 适配器选项。 */
export interface TeleagentAdapterOptions {
  /** 单凭据回退 ref（保留与其余适配器同形；生产由 slots 提供凭据）。 */
  credentialRef?: unknown
  /** 取当前可用槽序列（顺序即重试顺序）。 */
  slots: (modelId?: string, sessionId?: string) => Promise<readonly TeleagentSlot[]>
  /** 账号池（门控 / 黑名单 / 关闭意图的唯一数据源；生产必传）。 */
  accountPool?: AccountPool
  /** 换号时的警告出口。 */
  warn?: (message: string) => void
  /** 产品配置；默认 {@link TELEAGENT}。 */
  product?: TeleagentProduct
  /** 单测可注入 fetch；生产不传。 */
  fetchImpl?: typeof fetch
  guard?: TeleagentTrafficGuard
}

/** 从 LlmError 上取 HTTP 状态（失败信息挂在 `failure` 上）。 */
function failureStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const failure = (error as { failure?: { status?: unknown } }).failure
  return typeof failure?.status === 'number' ? failure.status : undefined
}

/** 网关错误码对应的可读提示（旧连接器实测的误导性错误）。 */
export function teleagentErrorHint(text: string): string {
  if (/"?code"?\s*:\s*"?(40103|40104|40101|40301)"?/.test(text)
    || /unsupported sign version|invalid signature/i.test(text)) {
    return '（网关签名校验失败：请确认导入的登录凭据包含与该 token 匹配的 installId / deviceId；仍失败请重新登录）'
  }
  if (isTeleagentAccountBanned40109(text)) {
    return '（账号已被风控封禁：请立即停止请求、等待解封）'
  }
  if (isTeleagentRiskControl40105(text)) {
    return '（触发风控 40105：请立即停止请求并降低频率，避免账号级封禁 40109）'
  }
  return ''
}

function isErrorFinish(reason: string | { kind: string }): boolean {
  return typeof reason === 'string' ? reason === 'error' : reason.kind === 'error'
}

const NON_SSE_BUFFER_LIMIT = 16 * 1024

function inspectRiskStream(body: ReadableStream<Uint8Array>, check: (payload: string) => void): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder()
  let pending = ''
  let sawAnySseLine = false
  let nonSseBuffer = ''

  function inspectLine(raw: string): void {
    const line = raw.trim()
    if (line === '') return
    if (/^(?:data|event|id|retry)?:/.test(line)) {
      sawAnySseLine = true
      if (line.startsWith('data:')) {
        const payload = line.slice(5).trim()
        if (payload !== '' && payload !== '[DONE]') check(payload)
      }
    } else if (!sawAnySseLine) {
      const available = NON_SSE_BUFFER_LIMIT - Buffer.byteLength(nonSseBuffer)
      if (available <= 0) return
      const part = (nonSseBuffer === '' ? '' : '\n') + line
      if (Buffer.byteLength(part) <= available) {
        nonSseBuffer += part
      } else {
        const bytes = Buffer.alloc(available)
        const written = bytes.write(part)
        nonSseBuffer += bytes.toString('utf8', 0, written)
      }
      check(nonSseBuffer)
    }
  }

  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      const lines = (pending + decoder.decode(chunk, { stream: true })).split(/[\r\n]/)
      pending = lines.pop() ?? ''
      if (pending.length > NON_SSE_BUFFER_LIMIT && !pending.trimStart().startsWith('data:')) {
        pending = pending.slice(0, NON_SSE_BUFFER_LIMIT)
      }
      try {
        for (const line of lines) inspectLine(line)
        controller.enqueue(chunk)
      } catch (error) {
        controller.error(error)
      }
    },
    flush(controller) {
      try {
        inspectLine(pending + decoder.decode())
        if (!sawAnySseLine && nonSseBuffer.trim() !== '') check(nonSseBuffer)
      } catch (error) {
        controller.error(error)
      }
    },
  }))
}

/** TeleAgent 适配器。 */
export class TeleagentAdapter extends LlmAdapter {
  private readonly product: TeleagentProduct
  private readonly skeletonCatalog
  private readonly trafficGuard: TeleagentTrafficGuard

  constructor(private readonly options: TeleagentAdapterOptions) {
    super()
    this.product = options.product ?? TELEAGENT
    this.trafficGuard = options.guard ?? createTeleagentTrafficGuard()
    this.skeletonCatalog = createModelCatalog(
      this.options.accountPool === undefined ? {} : { accountPool: this.options.accountPool },
      {
        product: this.product,
        loadCatalog: () => this.loadCatalogEntries(),
        syncCatalog: () => this.catalogEntries(),
        // 未知 id：保守省略（三态中的「未知」，交给宿主判断），不臆造能力。
      },
    )
  }

  // ── 目录 ────────────────────────────────────────────────────────────────

  private toCatalogEntry(model: TeleagentModel): CatalogEntry {
    const isFree = isTeleagentFreeModel(model)
    return {
      id: model.id,
      name: formatTeleagentModelName(model),
      bareName: model.name,
      inputModalities: ['text'],
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      ...(isFree ? { isFree: true } : {}),
    }
  }

  private catalogEntries(): readonly CatalogEntry[] {
    return TELEAGENT_MODELS.map((model) => this.toCatalogEntry(model))
  }

  /** 没有任何可用账号 ⇒ 空目录（隐藏整家 provider）。 */
  private async loadCatalogEntries(): Promise<readonly CatalogEntry[]> {
    const slots = await this.options.slots()
    if (slots.length === 0) return []
    return this.catalogEntries()
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider === '' ? this.product.id : provider, name: this.product.displayName }
  }

  /** 同步全量目录（不套黑名单；`listAllModels` 契约要求同步）。 */
  listAllModels(): readonly { id: string; name: string; isFree?: boolean }[] {
    return this.catalogEntries().map((entry) => ({
      id: entry.id,
      name: entry.name,
      ...(entry.isFree === true ? { isFree: true } : {}),
    }))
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

  // ── 推理 ────────────────────────────────────────────────────────────────

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const slots = await this.options.slots(options.model, options.sessionId)
    if (slots.length === 0) {
      throw new LlmError(
        'teleagent: 没有可用账号。请在 Jet Hub 的 TeleAgent 面板点「新建账号」→「导入本机已有登录」或粘贴 token。',
        'MISSING_CREDENTIAL',
      )
    }

    let lastError: unknown
    let pendingSlots = slots
    let deadlineMs: number | undefined
    while (pendingSlots.length > 0) {
      const busySlots: TeleagentSlot[] = []
      for (const slot of pendingSlots) {
        let delivered = false
        try {
          for await (const chunk of this.streamVia(slot, options)) {
            delivered = true
            yield chunk
          }
          return
        } catch (error) {
          if (delivered) throw error
          if (isAbortLike(error, options.signal)) throw error
          const status = failureStatus(error)
          if (status === 400 || status === 404 || status === 422) throw error
          if (isTeleagentSlotBusy(error)) busySlots.push(slot)
          lastError = error
          const detail = error instanceof Error ? error.message : String(error)
          const action = deadlineMs === undefined ? '请求' : '短等重试'
          this.options.warn?.(`teleagent: 账号 ${slot.id} ${action}失败，换下一个账号：${detail.slice(0, 300)}`)
        }
      }
      if (busySlots.length === 0 || this.trafficGuard.busyWaitMs <= 0) break
      if (deadlineMs === undefined) {
        if (busySlots.length !== slots.length) break
        deadlineMs = this.trafficGuard.nowMs() + this.trafficGuard.busyWaitMs
      }
      const remainingMs = deadlineMs - this.trafficGuard.nowMs()
      if (remainingMs <= 0) break
      const busyKeys = busySlots.map((slot) => teleagentGuardKeyOf(slot.id, slot.credential))
      const woke = await this.trafficGuard.waitForAnyRelease(busyKeys, options.signal, remainingMs)
      if (!woke) break
      pendingSlots = busySlots
    }
    throw lastError instanceof Error ? lastError : new LlmError(String(lastError), 'SERVER')
  }

  private throwIfRiskPayload(
    text: string,
    status: number,
    guardKey: string,
    accessToken: string,
    prefix: string,
  ): void {
    if (isTeleagentAccountBanned40109(text)) {
      this.trafficGuard.recordAccountBanned40109(guardKey, accessToken)
      throw new LlmError(`${prefix}${teleagentErrorHint(text)}`, 'PERMISSION_DENIED', { status })
    }
    if (isTeleagentRiskControl40105(text)) {
      this.trafficGuard.recordRiskControl40105(guardKey)
      throw new LlmError(`${prefix}${teleagentErrorHint(text)}`, 'RATE_LIMIT', { status })
    }
  }

  /** 指定槽发一次请求（轮换循环的复用单元）。 */
  protected async *streamVia(slot: TeleagentSlot, options: GenerateOptions): AsyncIterable<StreamChunk> {
    const credential = slot.credential
    if (isTeleagentCredentialExpired(credential)) {
      throw new LlmError(
        'teleagent: 登录已过期（约 30 天有效），请在 Jet Hub 的 TeleAgent 面板重新导入或粘贴 token',
        'AUTH',
      )
    }
    // 仅文本 + 工具调用：有图片直接明确报错，不静默丢弃（旧连接器是丢成占位符）。
    const imageRefs = new Map<string, unknown>()
    for (const message of options.messages ?? []) {
      if (Array.isArray(message.content)) collectImages(message.content, imageRefs)
    }
    /**
     * ⚠️ `collectImages` 只认 `{type:'image', attachment:{attachmentId}}` 这种 DSH 附件块
     * （GitHub #348 双审 P2，2026-12-30）。但**内联图片块**（`{type:'image_url', image_url:{url}}` /
     * `input_image` / 已 offloaded 的 `{type:'image'}`）不会进 `imageRefs` —— 旧判据漏掉它们，
     * 于是会**原样把图片块发给纯文本模型**（或静默发占位文本），与「明确报错」的承诺不符。
     * 这里独立再扫一遍：只要 content 里出现任何图片形态的块就拒。
     */
    const hasInlineImage = (options.messages ?? []).some((message) => {
      if (!Array.isArray(message.content)) return false
      return (message.content as ReadonlyArray<Record<string, unknown>>).some((block) => {
        if (typeof block !== 'object' || block === null) return false
        const type = typeof block.type === 'string' ? block.type : ''
        return type === 'image_url' || type === 'input_image' || type === 'image'
      })
    })
    if (imageRefs.size > 0 || hasInlineImage) {
      throw new LlmError('teleagent: TeleAgent 模型不支持图片输入（仅支持文本与工具调用）', 'UNSUPPORTED_CONTENT')
    }

    const messages = serializeMessages(
      options.messages as readonly { role: string; content: unknown }[],
      undefined,
    )
    if (options.system !== undefined && options.system.length > 0) {
      messages.unshift({ role: 'system', content: options.system })
    }
    const tools = options.tools?.map((tool) => ({
      type: 'function',
      function: { name: tool.name, description: tool.description, parameters: tool.parameters },
    }))
    const body: Record<string, unknown> = {
      model: options.model,
      messages,
      stream: true,
    }
    if (tools !== undefined && tools.length > 0) body.tools = tools
    if (options.maxTokens !== undefined) body.max_tokens = options.maxTokens
    if (options.temperature !== undefined) body.temperature = options.temperature
    if (options.stop !== undefined && options.stop.length > 0) body.stop = options.stop

    // ⚠️ 只序列化一次：这个字符串既用于签名哈希，也用于实际发送。
    const bodyText = JSON.stringify(body)
    const guardKey = teleagentGuardKeyOf(slot.id, credential)
    const lease = await this.trafficGuard.acquire({
      accountId: slot.id,
      credential,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
    try {
      const headers = buildTeleagentInferHeaders({
        credential,
        body: bodyText,
        method: 'POST',
        signPath: this.product.signPath,
      })
      const fetchImpl = this.options.fetchImpl ?? fetch
      let response: Response
      try {
        response = await fetchImpl(this.product.apiBase + this.product.chatPath, {
          method: 'POST',
          headers,
          body: bodyText,
          signal: options.signal ?? AbortSignal.timeout(this.product.requestTimeoutMs),
        })
      } catch (error) {
        if (isAbortLike(error, options.signal)) throw error
        const detail = error instanceof Error ? error.message : String(error)
        throw new LlmError(`teleagent: 请求失败：${detail}`, 'TRANSPORT')
      }

      if (!response.ok) {
        const text = await response.text().catch(() => '')
        const prefix = `teleagent: HTTP ${response.status}${text === '' ? '' : ` — ${errorDetail(text).slice(0, 500)}`}`
        this.throwIfRiskPayload(text, response.status, guardKey, credential.access_token, prefix)
        const code = response.status === 402 ? 'QUOTA_EXCEEDED' : httpErrorCode(response.status)
        throw new LlmError(
          `${prefix}${teleagentErrorHint(text)}`,
          code,
          { status: response.status },
        )
      }
      const contentType = response.headers.get('content-type')?.trim().toLowerCase() ?? ''
      if (contentType !== '' && !contentType.includes('text/event-stream') && !contentType.includes('text/plain')) {
        const peek = await response.text().catch(() => '')
        const riskPrefix = `teleagent: 上游返回风控/封禁响应（HTTP ${response.status}）${peek === '' ? '' : ` — ${errorDetail(peek).slice(0, 500)}`}`
        this.throwIfRiskPayload(peek, response.status, guardKey, credential.access_token, riskPrefix)
        throw new LlmError(
          `teleagent: 上游未返回事件流（content-type: ${contentType}）`
          + `${peek === '' ? '' : ` —— 服务端原文：${peek.slice(0, 200)}`}`,
          'SERVER',
          { status: response.status },
        )
      }
      let detectedRiskError: LlmError | undefined
      const checkPayload = (payload: string): void => {
        try {
          this.throwIfRiskPayload(
            payload, response.status, guardKey, credential.access_token,
            `teleagent: 上游返回风控/封禁响应（HTTP ${response.status}）`,
          )
        } catch (error) {
          if (error instanceof LlmError) detectedRiskError = error
          throw error
        }
      }
      let wrappedResponse = response
      if (response.body === null) {
        checkPayload(await response.text().catch(() => ''))
      } else {
        wrappedResponse = new Response(inspectRiskStream(response.body, checkPayload), {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        })
      }
      let sawValidContent = false
      let sawFinishError = false
      try {
        for await (const chunk of consumeOpenAiSse(
          wrappedResponse,
          options.signal !== undefined ? { signal: options.signal } : {},
          {
            label: 'teleagent',
            firstTokenTimeoutMs: this.product.requestTimeoutMs,
            chunkTimeoutMs: this.product.requestTimeoutMs,
            ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
          },
        )) {
          if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta' || chunk.type === 'tool-call-delta'
            || chunk.type === 'block-start' || chunk.type === 'block-end') sawValidContent = true
          if (chunk.type === 'finish' && isErrorFinish(chunk.reason)) sawFinishError = true
          yield chunk
        }
        if (detectedRiskError !== undefined) throw detectedRiskError
        options.signal?.throwIfAborted()
        if (sawValidContent && !sawFinishError) lease.markSuccess()
        else lease.markStreamFailure()
      } catch (error) {
        if (detectedRiskError !== undefined) throw detectedRiskError
        if (!isAbortLike(error, options.signal)) lease.markStreamFailure()
        throw error
      } finally {
        void wrappedResponse.body?.cancel().catch(() => {})
      }
    } finally {
      lease.release()
    }
  }
}

/** 在 `ctx.llm` 上注册 TeleAgent 路由（幂等）。 */
export function registerTeleagentLlm(ctx: Context, options: TeleagentAdapterOptions): TeleagentAdapter {
  const product = options.product ?? TELEAGENT
  const adapter = new TeleagentAdapter(options)
  registerAdapterIdempotent(ctx.llm, [product.id], adapter)
  return adapter
}
