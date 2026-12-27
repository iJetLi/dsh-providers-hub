/**
 * QwenWork MaaS 协议序列化与流解析：OpenAI Responses 与 Gemini GenerateContent。
 *
 * 依据：
 * - 参考实现 `ref-qwenwork/src/protocol/drivers/openai-responses.ts`（`/v1/responses`）
 * - 参考实现 `ref-qwenwork/src/protocol/drivers/gemini.ts`（`/v1/contents`）与 `gemini-schema.ts`
 * - Spec `20261224-qwenwork-provider-spec.md`：`POST {maasBaseUrl}/v1/responses` 与 `POST {maasBaseUrl}/v1/contents`
 *
 * 图片块支持约定（JSDoc）：
 * - 标准 `ImageBlock` 携带 `attachment` 引用时，须由适配器先解析为字节再调用 builder：
 *   - 额外字段 `dataUrl`：`"data:image/png;base64,..."` 或裸 base64 字符串（配 `mediaType`）；
 *   - 额外字段 `url`：data URL 或远程 URL（Gemini 侧非 data URL 不支持时抛 LlmError）；
 *   - 额外字段 `data` + `mediaType`/`mimeType`：裸 base64 编码字节。
 * - `offloaded: true` 的折叠图片不读取字节，转为占位文本 `[image offloaded]`；
 * - 仅有 `attachment` 引用而无上述内联字段时抛 `LlmError`（`UNSUPPORTED_CONTENT`），绝不静默丢图。
 */

import {
  ToolCallId,
  type ContentBlock,
  type GenerateOptions,
  type ReplayEnvelope,
  type StreamChunk,
  type TokenUsage,
} from '@deepseek-ai/dsh-llm'
import { LlmError } from './llm-error-compat.js'
import { retryAfterMsFromResponse } from './retry-after.js'
import { createDsmlMarkerNormalizer } from './sse.js'
import { iterateSseFrames } from './zcode-anthropic.js'

/** Gemini 流式端点 path（与模型名无关，模型放在请求体 `model` 字段）。 */
export function geminiStreamPath(): string {
  // 参考实现 gemini.ts 导出 GEMINI_CONTENTS_PATH = '/v1/contents'，注释明确：
  // Upstream endpoint: POST {maasBaseUrl}/v1/contents with { model, stream: true, ... }；
  // 规格 §端点亦规定 POST {maasBaseUrl}/v1/contents，不是 Google 官方的 /v1/models/{model}:streamGenerateContent。
  return '/v1/contents'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function toNonNegInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined
}

function parseJsonRecord(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text)
    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function isParsableJsonObject(text: string): boolean {
  try {
    const parsed: unknown = JSON.parse(text)
    return isRecord(parsed)
  } catch {
    return false
  }
}

function textOfBlocks(content: readonly ContentBlock[] | undefined, sep = ''): string {
  if (!Array.isArray(content)) return ''
  return content
    .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
    .map(b => b.text)
    .join(sep)
}

function collectSystemParts(options: GenerateOptions): { systemTexts: string[]; nonSystem: GenerateOptions['messages'] } {
  const systemTexts: string[] = []
  if (typeof options.system === 'string' && options.system.trim() !== '') {
    systemTexts.push(options.system)
  }
  const nonSystem: GenerateOptions['messages'] = []
  for (const msg of options.messages) {
    if (msg.role === 'system' || msg.role === 'developer') {
      const t = textOfBlocks(msg.content)
      if (t !== '') systemTexts.push(t)
    } else {
      nonSystem.push(msg)
    }
  }
  return { systemTexts, nonSystem }
}

// ────────────────────────── 图片块解析 ──────────────────────────

interface ResolvedImage {
  /** data:image/...;base64,... 形式的完整 data URL（Responses 直接可用）。 */
  dataUrl: string
  mimeType: string
  base64Data: string
  /** 是否为远程 http(s) URL（Gemini 不支持内联时会拒绝）。 */
  remoteUrl?: string
}

function extractInlineImage(rawBlock: unknown): ResolvedImage | undefined {
  if (!isRecord(rawBlock) || rawBlock.type !== 'image') return undefined
  const rawUrl = asNonEmptyString(rawBlock.dataUrl) ?? asNonEmptyString(rawBlock.url)
  if (rawUrl !== undefined) {
    if (rawUrl.startsWith('data:')) {
      const match = /^data:([^;,]*)(?:;[^,]*)?;base64,(.*)$/s.exec(rawUrl)
      if (match !== null) {
        const mimeType = match[1] !== '' ? match[1] : 'image/png'
        return { dataUrl: `data:${mimeType};base64,${match[2]}`, mimeType, base64Data: match[2] }
      }
      const comma = rawUrl.indexOf(',')
      const header = comma >= 0 ? rawUrl.slice(5, comma) : ''
      const mimeType = header.split(';')[0] || 'image/png'
      return { dataUrl: rawUrl, mimeType, base64Data: comma >= 0 ? rawUrl.slice(comma + 1) : '' }
    }
    if (rawUrl.startsWith('http://') || rawUrl.startsWith('https://')) {
      return { dataUrl: rawUrl, mimeType: 'image/png', base64Data: '', remoteUrl: rawUrl }
    }
    const mimeType = asNonEmptyString(rawBlock.mediaType) ?? asNonEmptyString(rawBlock.mimeType) ?? 'image/png'
    return { dataUrl: `data:${mimeType};base64,${rawUrl}`, mimeType, base64Data: rawUrl }
  }
  const rawData = asNonEmptyString(rawBlock.data)
  if (rawData !== undefined) {
    if (rawData.startsWith('data:')) return extractInlineImage({ ...rawBlock, dataUrl: rawData, data: undefined })
    const mimeType = asNonEmptyString(rawBlock.mediaType) ?? asNonEmptyString(rawBlock.mimeType) ?? 'image/png'
    return { dataUrl: `data:${mimeType};base64,${rawData}`, mimeType, base64Data: rawData }
  }
  return undefined
}

function requireInlineImage(rawBlock: unknown): ResolvedImage {
  const resolved = extractInlineImage(rawBlock)
  if (resolved === undefined) {
    throw new LlmError(
      'qwenwork: unresolved image block (only attachment reference present; provide dataUrl/url/data before calling protocol builder)',
      'UNSUPPORTED_CONTENT',
    )
  }
  return resolved
}

/** 把消息 content（含 tool-result 嵌套块）展开为 Responses 多模态 parts：图片不跨块丢失。 */
function buildResponsesInputParts(content: readonly unknown[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  for (const raw of content) {
    if (!isRecord(raw)) continue
    if (raw.type === 'text' && typeof raw.text === 'string' && raw.text !== '') {
      out.push({ type: 'input_text', text: raw.text })
    } else if (raw.type === 'image') {
      if (raw.offloaded === true) {
        out.push({ type: 'input_text', text: '[image offloaded]' })
        continue
      }
      out.push({ type: 'input_image', image_url: requireInlineImage(raw).dataUrl })
    } else if (raw.type === 'tool-result' && Array.isArray(raw.content)) {
      const inner = buildResponsesInputParts(raw.content)
      const images = inner.filter((p) => p.type === 'input_image')
      const texts = inner.filter((p) => p.type === 'input_text')
      out.push(...images, ...texts)
    }
  }
  return out
}

/** 把消息 content（含 tool-result 嵌套块）展开为 Gemini parts。 */
function buildGeminiContentParts(content: readonly unknown[]): GeminiPart[] {
  const out: GeminiPart[] = []
  for (const raw of content) {
    if (!isRecord(raw)) continue
    if (raw.type === 'text' && typeof raw.text === 'string' && raw.text !== '') {
      out.push({ text: raw.text })
    } else if (raw.type === 'image') {
      if (raw.offloaded === true) {
        out.push({ text: '[image offloaded]' })
        continue
      }
      const img = requireInlineImage(raw)
      if (img.remoteUrl !== undefined || img.base64Data === '') {
        throw new LlmError('qwenwork: Gemini inlineData requires inline base64 image data (http URL not supported)', 'UNSUPPORTED_CONTENT')
      }
      out.push({ inlineData: { mimeType: img.mimeType, data: img.base64Data } })
    } else if (raw.type === 'tool-result' && Array.isArray(raw.content)) {
      const inner = buildGeminiContentParts(raw.content)
      const images = inner.filter((p) => p.inlineData !== undefined)
      const others = inner.filter((p) => p.inlineData === undefined)
      out.push(...images, ...others)
    }
  }
  return out
}

/** 收集 role:'tool' 消息里的图片 parts（文本留在 function_call_output / functionResponse，图片单独并入相邻 user 输入）。 */
function collectInlineImagesFromUnknownContent(content: readonly unknown[]): Array<{ dataUrl: string; img: ResolvedImage }> {
  const out: Array<{ dataUrl: string; img: ResolvedImage }> = []
  for (const raw of content) {
    if (!isRecord(raw)) continue
    if (raw.type === 'image') {
      if (raw.offloaded === true) continue
      const img = requireInlineImage(raw)
      out.push({ dataUrl: img.dataUrl, img })
    } else if ((raw.type === 'tool-result' || Array.isArray(raw.content)) && Array.isArray(raw.content)) {
      out.push(...collectInlineImagesFromUnknownContent(raw.content))
    }
  }
  return out
}

// ────────────────────────── Gemini OpenAPI Schema 转换（移植自参考 gemini-schema.ts） ──────────────────────────

function isEmptyObjectSchema(schema: Record<string, unknown>): boolean {
  if (schema.type !== 'object') return false
  const props = schema.properties
  const hasProps = isRecord(props) && Object.keys(props).length > 0
  return !hasProps && schema.additionalProperties === undefined
}

function convertJsonSchemaToGeminiOpenApiSchema(
  schema: unknown,
  isRoot = true,
): Record<string, unknown> | undefined {
  if (schema === null || schema === undefined) return undefined
  if (typeof schema === 'boolean') {
    return { type: 'boolean', properties: {} }
  }
  if (!isRecord(schema)) return undefined

  if (isEmptyObjectSchema(schema)) {
    if (isRoot) return undefined
    return typeof schema.description === 'string' && schema.description !== ''
      ? { type: 'object', description: schema.description }
      : { type: 'object' }
  }

  const out: Record<string, unknown> = {}
  if (typeof schema.description === 'string' && schema.description !== '') {
    out.description = schema.description
  }
  if (Array.isArray(schema.required)) {
    const req = schema.required.filter((item): item is string => typeof item === 'string')
    if (req.length > 0) out.required = req
  }
  if (typeof schema.format === 'string' && schema.format !== '') {
    out.format = schema.format
  }
  if (schema.const !== undefined) {
    out.enum = [schema.const]
  }

  if (Array.isArray(schema.type)) {
    const hasNull = schema.type.includes('null')
    const nonNull = schema.type.filter(
      (item): item is string => typeof item === 'string' && item !== 'null',
    )
    if (nonNull.length === 0) {
      out.type = 'null'
    } else if (nonNull.length === 1) {
      out.type = nonNull[0]
      if (hasNull) out.nullable = true
    } else {
      out.anyOf = nonNull.map(t => ({ type: t }))
      if (hasNull) out.nullable = true
    }
  } else if (typeof schema.type === 'string' && schema.type !== '') {
    out.type = schema.type
  }

  if (Array.isArray(schema.enum)) {
    out.enum = schema.enum
  }

  if (isRecord(schema.properties)) {
    const props: Record<string, unknown> = {}
    for (const [key, val] of Object.entries(schema.properties)) {
      const converted = convertJsonSchemaToGeminiOpenApiSchema(val, false)
      if (converted !== undefined) props[key] = converted
    }
    out.properties = props
  }

  if (schema.items !== undefined) {
    out.items = Array.isArray(schema.items)
      ? schema.items
          .map(item => convertJsonSchemaToGeminiOpenApiSchema(item, false))
          .filter((item): item is Record<string, unknown> => item !== undefined)
      : convertJsonSchemaToGeminiOpenApiSchema(schema.items, false)
  }

  if (Array.isArray(schema.allOf)) {
    const allOf = schema.allOf
      .map(item => convertJsonSchemaToGeminiOpenApiSchema(item, false))
      .filter((item): item is Record<string, unknown> => item !== undefined)
    if (allOf.length > 0) out.allOf = allOf
  }

  if (Array.isArray(schema.anyOf)) {
    const hasNull = schema.anyOf.some(item => isRecord(item) && item.type === 'null')
    const nonNull = schema.anyOf.filter(item => !(isRecord(item) && item.type === 'null'))
    if (hasNull && nonNull.length === 1) {
      const converted = convertJsonSchemaToGeminiOpenApiSchema(nonNull[0], false)
      if (converted !== undefined) {
        out.nullable = true
        Object.assign(out, converted)
      }
    } else {
      const converted = nonNull
        .map(item => convertJsonSchemaToGeminiOpenApiSchema(item, false))
        .filter((item): item is Record<string, unknown> => item !== undefined)
      if (converted.length > 0) {
        out.anyOf = converted
        if (hasNull) out.nullable = true
      }
    }
  }

  if (Array.isArray(schema.oneOf)) {
    const oneOf = schema.oneOf
      .map(item => convertJsonSchemaToGeminiOpenApiSchema(item, false))
      .filter((item): item is Record<string, unknown> => item !== undefined)
    if (oneOf.length > 0) out.oneOf = oneOf
  }

  if (typeof schema.minLength === 'number' && Number.isFinite(schema.minLength)) {
    out.minLength = schema.minLength
  }

  return out
}

// ────────────────────────── OpenAI Responses ──────────────────────────

export function buildQwenworkResponsesBody(
  options: GenerateOptions,
  model: string,
  opts?: { stream?: boolean },
): Record<string, unknown> {
  const { systemTexts, nonSystem } = collectSystemParts(options)
  const input: Array<Record<string, unknown>> = []

  for (const msg of nonSystem) {
    if (msg.role === 'tool') {
      input.push({
        type: 'function_call_output',
        call_id: String(msg.toolCallId),
        output: textOfBlocks(msg.content),
      })
      if (Array.isArray(msg.content)) {
        const imgs = collectInlineImagesFromUnknownContent(msg.content)
        if (imgs.length > 0) {
          input.push({
            type: 'message',
            role: 'user',
            content: imgs.map(({ dataUrl }) => ({ type: 'input_image', image_url: dataUrl })),
          })
        }
      }
      continue
    }
    if (msg.role === 'assistant') {
      let textBuf = ''
      const flushText = (): void => {
        if (textBuf !== '') {
          input.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: textBuf }] })
          textBuf = ''
        }
      }
      for (const block of msg.content) {
        if (block.type === 'text') {
          textBuf += block.text
        } else if (block.type === 'tool-call') {
          flushText()
          input.push({
            type: 'function_call',
            call_id: String(block.id),
            name: block.name,
            arguments: block.arguments,
          })
        }
      }
      flushText()
      continue
    }
    // user / 其他非 system 角色按 user 多模态输入
    const content = buildResponsesInputParts(msg.content)
    if (content.length > 0) {
      input.push({ type: 'message', role: 'user', content })
    }
  }

  const body: Record<string, unknown> = {
    model,
    input,
    stream: opts?.stream ?? true,
    store: false,
  }
  if (systemTexts.length > 0) body.instructions = systemTexts.join('\n\n')
  if (options.tools !== undefined && options.tools.length > 0) {
    body.tools = options.tools.map(tool => ({
      type: 'function',
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    }))
  }
  if (typeof options.maxTokens === 'number' && options.maxTokens > 0) {
    body.max_output_tokens = options.maxTokens
  }
  if (typeof options.temperature === 'number' && Number.isFinite(options.temperature)) {
    body.temperature = options.temperature
  }
  // 对齐参考实现 Responses 转换的 statelessReasoningSummary 路径：reasoningEffort 有值时写 reasoning。
  if (options.reasoningEffort !== undefined) {
    body.reasoning = { effort: options.reasoningEffort, summary: 'auto' }
  }
  return body
}

interface MutableBlock {
  index: number
  kind: 'text' | 'reasoning' | 'tool-call'
  text: string
  callId: string
  name: string
  /** 已发给宿主 tool-call-delta 的 arguments 字节长度（避免 name 延迟后补发重复）。 */
  emittedLen: number
  announced: boolean
  closed: boolean
}

class StreamBlockTracker {
  private nextIndex = 0
  private readonly blocks: MutableBlock[] = []
  private openBlock: MutableBlock | undefined

  private nextBlockIndex(): number {
    return this.nextIndex++
  }

  get announcedCount(): number {
    return this.blocks.filter(b => b.announced).length
  }

  createToolBlock(callId: string, name: string): MutableBlock {
    this.closeOpenTextLike()
    const block: MutableBlock = {
      index: this.nextBlockIndex(),
      kind: 'tool-call',
      text: '',
      callId,
      name,
      emittedLen: 0,
      announced: false,
      closed: false,
    }
    this.blocks.push(block)
    return block
  }

  private closeBlock(block: MutableBlock): StreamChunk {
    block.closed = true
    let full: ContentBlock
    if (block.kind === 'text') {
      full = { type: 'text', text: block.text }
    } else if (block.kind === 'reasoning') {
      full = { type: 'reasoning', text: block.text }
    } else {
      full = {
        type: 'tool-call',
        id: ToolCallId(block.callId),
        name: block.name,
        arguments: block.text.trim() !== '' ? block.text : '{}',
      }
    }
    return { type: 'block-end', index: block.index, block: full }
  }

  /** DSML 坏标记流式归一化器（与上游所有正文出口共用 sse.ts 同一实现）。 */
  private readonly dsmlFix = createDsmlMarkerNormalizer()
  private dsmlClosed = false

  private *closeOpenTextLike(): Generator<StreamChunk> {
    const cur = this.openBlock
    if (cur !== undefined && cur.kind === 'text' && !cur.closed) {
      const tail = this.dsmlFix.flush()
      if (tail !== '') {
        if (!cur.announced) { cur.announced = true; yield { type: 'block-start', index: cur.index, blockType: 'text' } }
        cur.text += tail
        yield { type: 'text-delta', index: cur.index, text: tail }
      }
      this.openBlock = undefined
      if (cur.announced) yield this.closeBlock(cur)
      return
    }
    if (cur !== undefined && cur.announced && !cur.closed) {
      this.openBlock = undefined
      yield this.closeBlock(cur)
    }
  }

  /** 流尾兜底 flush：确保未关闭的 text 块中的 DSML 待定缓冲全部下发。 */
  *flushDsml(): Generator<StreamChunk> {
    if (this.dsmlClosed) return
    this.dsmlClosed = true
    yield* this.closeOpenTextLike()
  }

  /** 发射增量事件；类型切换时先闭合当前块再新建块，严格保持流序。 */
  *pushDelta(kind: 'text' | 'reasoning', delta: string): Generator<StreamChunk> {
    if (delta === '') return
    const effectiveDelta = kind === 'text' ? this.dsmlFix.push(delta) : delta
    let block = this.openBlock
    if (block === undefined || block.closed || block.kind !== kind) {
      yield* this.closeOpenTextLike()
      block = {
        index: this.nextBlockIndex(),
        kind,
        text: '',
        callId: '',
        name: '',
        emittedLen: 0,
        announced: false,
        closed: false,
      }
      this.blocks.push(block)
      this.openBlock = block
    }
    if (!block.announced) {
      block.announced = true
      yield { type: 'block-start', index: block.index, blockType: kind }
    }
    block.text += effectiveDelta
    yield kind === 'text'
      ? { type: 'text-delta', index: block.index, text: effectiveDelta }
      : { type: 'reasoning-delta', index: block.index, text: delta }
  }

  *flushToolPending(block: MutableBlock): Generator<StreamChunk> {
    if (!block.announced || block.closed) return
    if (block.text.length > block.emittedLen) {
      const pending = block.text.slice(block.emittedLen)
      block.emittedLen = block.text.length
      yield { type: 'tool-call-delta', index: block.index, id: ToolCallId(block.callId), name: block.name, argumentsDelta: pending }
    }
  }

  *announceTool(block: MutableBlock): Generator<StreamChunk> {
    if (block.closed || block.announced || block.name === '') return
    yield* this.closeOpenTextLike()
    block.announced = true
    yield { type: 'block-start', index: block.index, blockType: 'tool-call' }
    yield* this.flushToolPending(block)
  }

  /** 丢弃从未拿到非空 name 的残缺工具占位（不产出 block-start / block-end，避免伪造工具执行）。 */
  dropUnannouncedToolBlocks(): boolean {
    let dropped = false
    for (const block of this.blocks) {
      if (block.kind === 'tool-call' && !block.announced && !block.closed) {
        block.closed = true
        dropped = true
      }
    }
    return dropped
  }

  hasInvalidAnnouncedToolArgs(): boolean {
    return this.blocks.some(
      b => b.kind === 'tool-call' && b.announced && !isParsableJsonObject(b.text.trim() !== '' ? b.text : '{}'),
    )
  }

  *closeAll(): Generator<StreamChunk> {
    yield* this.flushDsml()
    this.openBlock = undefined
    for (const block of this.blocks) {
      if (!block.announced || block.closed) continue
      yield this.closeBlock(block)
    }
  }
}

interface SsePrecheck {
  body: ReadableStream<Uint8Array>
  getRawSnippet: () => string
}

async function precheckResponse(
  response: Response,
  label: string,
  signal: AbortSignal | undefined,
): Promise<SsePrecheck> {
  if (signal?.aborted) {
    throw new LlmError(`${label}: request aborted`, 'ABORTED')
  }
  if (response.status !== 200) {
    const raw = await response.text().catch(() => '')
    const snippet = raw.trim().slice(0, 400)
    const retryAfterMs = retryAfterMsFromResponse(response.headers)
    throw new LlmError(
      `${label}: HTTP ${response.status}${snippet !== '' ? `: ${snippet}` : ''}`,
      'SERVER',
      { status: response.status, ...(retryAfterMs !== undefined ? { providerRetryAfterMs: retryAfterMs } : {}) },
    )
  }
  if (!response.body) {
    throw new LlmError(`${label}: empty model response body`, 'EMPTY_RESPONSE')
  }
  // 通过 TransformStream 旁路捕获前 400 字符原始字节，便于非 SSE 响应（如 HTML 网关错误页）报错带原文摘要。
  const decoder = new TextDecoder()
  let snippet = ''
  const tap = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (snippet.length < 400) snippet += decoder.decode(chunk, { stream: true })
      controller.enqueue(chunk)
    },
  })
  return { body: response.body.pipeThrough(tap), getRawSnippet: () => snippet.slice(0, 400) }
}

function parseResponsesUsage(raw: unknown): TokenUsage | undefined {
  if (!isRecord(raw)) return undefined
  const inputTotal = toNonNegInt(raw.input_tokens)
  const outputTokens = toNonNegInt(raw.output_tokens)
  if (inputTotal === undefined && outputTokens === undefined) return undefined
  const prompt = inputTotal ?? 0
  const output = outputTokens ?? 0
  const details = isRecord(raw.input_tokens_details) ? raw.input_tokens_details : undefined
  const rawCached = toNonNegInt(details?.cached_tokens) ?? toNonNegInt(raw.cached_tokens) ?? 0
  const cacheRead = Math.min(rawCached, prompt)
  const inputTokens = Math.max(0, prompt - cacheRead)
  const providerTotal = toNonNegInt(raw.total_tokens)
  const sumTotal = prompt + output
  const outTokensDetails = isRecord(raw.output_tokens_details) ? raw.output_tokens_details : undefined
  const reasoningTokens = toNonNegInt(outTokensDetails?.reasoning_tokens)
  return {
    inputTokens,
    outputTokens: output,
    totalTokens: providerTotal !== undefined && providerTotal >= sumTotal ? providerTotal : sumTotal,
    ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
    ...(reasoningTokens !== undefined && reasoningTokens > 0 ? { reasoningTokens: reasoningTokens } : {}),
  }
}

function parseRetryAfterField(err: Record<string, unknown> | undefined): number | undefined {
  if (err === undefined) return undefined
  for (const key of ['retry_after_ms', 'retryAfterMs']) {
    const raw = err[key]
    const n = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw
    if (typeof n === 'number' && Number.isFinite(n) && n > 0) return Math.ceil(n)
  }
  const ra = err['retry_after'] ?? err['retryAfter']
  const n = typeof ra === 'string' && ra.trim() !== '' ? Number(ra) : ra
  if (typeof n === 'number' && Number.isFinite(n) && n > 0) return Math.ceil(n * 1000)
  return undefined
}

function extractErrorMessage(parsed: Record<string, unknown>, fallback: string): { message: string; httpStatus?: number; providerRetryAfterMs?: number } {
  const response = isRecord(parsed.response) ? parsed.response : undefined
  const errCandidate = response?.error ?? parsed.error
  const err = isRecord(errCandidate) ? errCandidate : undefined
  const code = err !== undefined ? toNonNegInt(err.code) : undefined
  const httpStatus = code !== undefined && code >= 100 && code <= 599 ? code : undefined
  const retryAfterMs = parseRetryAfterField(err)
  if (err !== undefined) {
    const msg = asNonEmptyString(err.message) ?? JSON.stringify(errCandidate)
    return { message: msg, ...(httpStatus !== undefined ? { httpStatus } : {}), ...(retryAfterMs !== undefined ? { providerRetryAfterMs: retryAfterMs } : {}) }
  }
  if (typeof errCandidate === 'string' && errCandidate !== '') return { message: errCandidate, ...(retryAfterMs !== undefined ? { providerRetryAfterMs: retryAfterMs } : {}) }
  const msg = asNonEmptyString(parsed.message) ?? fallback
  return { message: msg, ...(httpStatus !== undefined ? { httpStatus } : {}), ...(retryAfterMs !== undefined ? { providerRetryAfterMs: retryAfterMs } : {}) }
}
export async function* consumeQwenworkResponsesSse(
  response: Response,
  opts: { signal?: AbortSignal; label: string; idleTimeoutMs?: number },
): AsyncIterable<StreamChunk> {
  const { label } = opts
  const precheck = await precheckResponse(response, label, opts.signal)
  const { body } = precheck
  const tracker = new StreamBlockTracker()
  const slotByOutputIndex = new Map<number, MutableBlock>()
  const slotByKey = new Map<string, MutableBlock>()

  let nextSyntheticId = 0
  let sawToolCalls = false
  let latestUsage: TokenUsage | undefined
  let finishKind: 'stop' | 'tool-calls' | 'max-tokens' = 'stop'
  let finishSeen = false
  let sawDataFrame = false
  let sawValidEvent = false

  const lookupSlot = (itemId: string | undefined, callId: string | undefined, outputIndex: number | undefined): MutableBlock | undefined =>
    (itemId !== undefined ? slotByKey.get(itemId) : undefined) ??
    (callId !== undefined ? slotByKey.get(callId) : undefined) ??
    (outputIndex !== undefined ? slotByOutputIndex.get(outputIndex) : undefined)

  const indexSlot = (slot: MutableBlock, itemId: string | undefined, callId: string | undefined, outputIndex: number | undefined): void => {
    if (itemId !== undefined) slotByKey.set(itemId, slot)
    if (callId !== undefined) slotByKey.set(callId, slot)
    if (outputIndex !== undefined) slotByOutputIndex.set(outputIndex, slot)
  }

  /** 合并 output_item.done / response.completed.output 中的 function_call 兜底字段并补齐未发增量。 */
  const flushFunctionCallItem = function* (item: Record<string, unknown>, outputIndex: number | undefined): Generator<StreamChunk> {
    if (item.type !== 'function_call') return
    const itemId = asNonEmptyString(item.id)
    const callIdRaw = asNonEmptyString(item.call_id)
    const name = asNonEmptyString(item.name)
    const doneArgs = typeof item.arguments === 'string' ? item.arguments : undefined
    let slot = lookupSlot(itemId, callIdRaw, outputIndex)
    if (slot === undefined) {
      if (name === undefined) return
      sawToolCalls = true
      const id = callIdRaw ?? itemId ?? `call_${nextSyntheticId++}`
      slot = tracker.createToolBlock(id, name)
      indexSlot(slot, itemId, id, outputIndex)
      slot.text = doneArgs !== undefined && doneArgs !== '' ? doneArgs : ''
      yield* tracker.announceTool(slot)
      return
    }
    if (name !== undefined && slot.name === '') slot.name = name
    if (callIdRaw !== undefined && slot.callId.startsWith('item_')) slot.callId = callIdRaw
    indexSlot(slot, itemId, callIdRaw ?? slot.callId, outputIndex)
    // done/completed 的完整 arguments 只在尚未收到增量（或当前拼接不合法）时作兜底，避免重复拼接。
    if (doneArgs !== undefined && doneArgs !== '') {
      if (slot.text === '') {
        slot.text = doneArgs
      } else if (slot.text !== doneArgs && !isParsableJsonObject(slot.text) && isParsableJsonObject(doneArgs)) {
        slot.text = doneArgs
      }
    }
    if (slot.name !== '') {
      sawToolCalls = true
      yield* tracker.announceTool(slot)
    }
  }

  for await (const frame of iterateSseFrames(body, { signal: opts.signal, label, idleTimeoutMs: opts.idleTimeoutMs })) {
    if (opts.signal?.aborted) throw new LlmError(`${label}: request aborted`, 'ABORTED')
    const raw = frame.data.trim()
    if (raw === '') continue
    sawDataFrame = true
    if (raw === '[DONE]') {
      // 部分 Responses 兼容网关只发 [DONE] 不发 response.completed：此时已完整产出工具块应以 tool-calls 收尾而非默认 stop。
      if (sawToolCalls) finishKind = 'tool-calls'
      finishSeen = true
      break
    }
    const parsed = parseJsonRecord(raw)
    if (parsed === undefined) continue
    sawValidEvent = true

    const type = asNonEmptyString(parsed.type) ?? asNonEmptyString(frame.event) ?? ''
    if (type === 'error' || type === 'response.failed' || type === 'response.error') {
      const { message, httpStatus, providerRetryAfterMs } = extractErrorMessage(parsed, `${type} received`)
      throw new LlmError(`${label}: ${message}`, 'SERVER', {
        ...(httpStatus !== undefined ? { status: httpStatus } : {}),
        ...(providerRetryAfterMs !== undefined ? { providerRetryAfterMs } : {}),
      })
    }

    if (type === 'response.output_text.delta') {
      const delta = typeof parsed.delta === 'string' ? parsed.delta : ''
      yield* tracker.pushDelta('text', delta)
      continue
    }
    if (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') {
      const delta = typeof parsed.delta === 'string' ? parsed.delta : ''
      yield* tracker.pushDelta('reasoning', delta)
      continue
    }

    if (type === 'response.output_item.added') {
      const item = isRecord(parsed.item) ? parsed.item : undefined
      if (item?.type === 'function_call') {
        const outputIndex = toNonNegInt(parsed.output_index)
        const itemId = asNonEmptyString(item.id)
        const callIdRaw = asNonEmptyString(item.call_id)
        const existing = lookupSlot(itemId, callIdRaw, outputIndex)
        if (existing !== undefined) {
          const name = asNonEmptyString(item.name)
          if (name !== undefined && existing.name === '') existing.name = name
          if (callIdRaw !== undefined) existing.callId = callIdRaw
          indexSlot(existing, itemId, callIdRaw ?? existing.callId, outputIndex)
          if (existing.name !== '') {
            sawToolCalls = true
            yield* tracker.announceTool(existing)
          }
        } else {
          const itemIdStr = itemId ?? `item_${nextSyntheticId}`
          const callId = callIdRaw ?? itemId ?? `call_${nextSyntheticId++}`
          const name = asNonEmptyString(item.name) ?? ''
          const slot = tracker.createToolBlock(callId, name)
          indexSlot(slot, itemId ?? itemIdStr, callId, outputIndex)
          // 参考 Responses 协议的 output_item.added 语义：output_item.added 不预置 item.arguments，
          // 避免与后续 function_call_arguments.delta 重复拼接；完整参数以 delta 累积、done/completed 兜底。
          if (name !== '') {
            sawToolCalls = true
            yield* tracker.announceTool(slot)
          }
        }
      }
      continue
    }

    if (type === 'response.function_call_arguments.delta') {
      const delta = typeof parsed.delta === 'string' ? parsed.delta : ''
      const itemId = asNonEmptyString(parsed.item_id)
      const callId = asNonEmptyString(parsed.call_id)
      const outputIndex = toNonNegInt(parsed.output_index)
      let slot = lookupSlot(itemId, callId, outputIndex)
      if (slot === undefined) {
        slot = tracker.createToolBlock(callId ?? itemId ?? `call_${nextSyntheticId++}`, '')
        indexSlot(slot, itemId, callId, outputIndex)
      }
      // 无条件累积到 slot.text（即使 name 尚为空），等 name 到位再补发。
      slot.text += delta
      if (slot.name !== '') {
        sawToolCalls = true
        yield* tracker.announceTool(slot)
        if (slot.text.length > slot.emittedLen) {
          const pending = slot.text.slice(slot.emittedLen)
          slot.emittedLen = slot.text.length
          yield { type: 'tool-call-delta', index: slot.index, id: ToolCallId(slot.callId), name: slot.name, argumentsDelta: pending }
        }
      }
      continue
    }

    if (type === 'response.output_item.done') {
      const item = isRecord(parsed.item) ? parsed.item : undefined
      if (item?.type === 'function_call') {
        yield* flushFunctionCallItem(item, toNonNegInt(parsed.output_index))
      }
      continue
    }

    if (type === 'response.completed' || type === 'response.done' || type === 'response.incomplete') {
      const responseRec = isRecord(parsed.response) ? parsed.response : undefined
      if (Array.isArray(responseRec?.output)) {
        for (let i = 0; i < responseRec.output.length; i += 1) {
          const outItem = responseRec.output[i]
          if (isRecord(outItem) && outItem.type === 'function_call') {
            yield* flushFunctionCallItem(outItem, toNonNegInt(outItem.output_index) ?? i)
          }
        }
      }
      const usage = parseResponsesUsage(responseRec?.usage ?? parsed.usage)
      if (usage !== undefined) latestUsage = usage
      const details = isRecord(responseRec?.incomplete_details) ? responseRec.incomplete_details : undefined
      const incompleteReason = asNonEmptyString(details?.reason)
      if (type === 'response.incomplete' && (incompleteReason === 'max_output_tokens' || incompleteReason === 'max_tokens')) {
        finishKind = 'max-tokens'
      } else {
        finishKind = sawToolCalls ? 'tool-calls' : 'stop'
      }
      finishSeen = true
      break
    }
  }

  if (opts.signal?.aborted) throw new LlmError(`${label}: request aborted`, 'ABORTED')
  if (!sawDataFrame) {
    const rawSnippet = precheck.getRawSnippet().trim()
    throw new LlmError(`${label}: response is not a valid SSE stream${rawSnippet !== '' ? `: ${rawSnippet}` : ' (no SSE data frames)'}`, 'MALFORMED_RESPONSE')
  }
  if (!sawValidEvent) {
    // 只有 [DONE]、没有任何有效 JSON 事件且没有任何内容块：视为空响应而非正常 stop。
    if (tracker.announcedCount === 0) {
      throw new LlmError(`${label}: model returned an empty response`, 'EMPTY_RESPONSE')
    }
  }

  const droppedUnnamedTools = tracker.dropUnannouncedToolBlocks()
  yield* tracker.closeAll()
  if (latestUsage !== undefined) yield { type: 'usage', usage: latestUsage }

  let finalKind = finishKind
  if (!finishSeen) {
    // 未收到 response.completed / [DONE] 就 EOF：若有工具或截断风险则标 max-tokens，避免半成品工具被直接执行。
    finalKind = sawToolCalls || droppedUnnamedTools ? 'max-tokens' : finishKind
  }
  if (droppedUnnamedTools || (sawToolCalls && tracker.hasInvalidAnnouncedToolArgs())) {
    finalKind = 'max-tokens'
  }
  if (tracker.announcedCount === 0) {
    throw new LlmError(`${label}: model returned a completed response with no content blocks`, 'EMPTY_RESPONSE')
  }
  yield { type: 'finish', reason: { kind: finalKind } }
}

// ────────────────────────── Gemini GenerateContent ──────────────────────────

type GeminiPart = Record<string, unknown>

function parseJsonObjectSafe(raw: string): Record<string, unknown> {
  return parseJsonRecord(raw) ?? {}
}

/** 从 message.source.replayState（ReplayEnvelope.response 或裸 protocol payload）提取 Gemini 回放 parts。 */
function extractGeminiReplayParts(replayState: unknown): GeminiPart[] | undefined {
  if (!isRecord(replayState)) return undefined
  const payload = isRecord(replayState.response) ? replayState.response : replayState
  if (payload.protocol !== 'gemini' || !Array.isArray(payload.parts) || payload.parts.length === 0) return undefined
  const parts: GeminiPart[] = []
  for (const item of payload.parts) {
    if (!isRecord(item)) continue
    if (typeof item.text === 'string') {
      const sig = asNonEmptyString(item.thoughtSignature)
      parts.push({
        text: item.text,
        ...(item.thought === true ? { thought: true } : {}),
        ...(sig !== undefined ? { thoughtSignature: sig } : {}),
      })
    } else if (isRecord(item.functionCall)) {
      const name = asNonEmptyString(item.functionCall.name)
      if (name === undefined) continue
      const id = asNonEmptyString(item.functionCall.id)
      const args = isRecord(item.functionCall.args) ? { ...item.functionCall.args } : {}
      const sig = asNonEmptyString(item.thoughtSignature)
      parts.push({
        functionCall: {
          ...(id !== undefined ? { id } : {}),
          name,
          args,
        },
        ...(sig !== undefined ? { thoughtSignature: sig } : {}),
      })
    }
  }
  return parts.length > 0 ? parts : undefined
}

/**
 * 移植自参考实现的 buildThinkingConfig。
 * `isReasoning`：参考由目录推理标记传入；本模块入参无该字段，当 `options.reasoningEffort` 显式给出或
 * 模型名属于 gemini 系（gemini-2.5* / gemini-3* 等）时视为推理模型——此时缺省 effort 在参考映射表里
 * default 分支为 `includeThoughts: true`（2.5 为 thinkingBudget 16000，3+ 为 thinkingLevel 'high'）。
 */
function buildGeminiThinkingConfig(
  model: string,
  isReasoning: boolean,
  effort: string | undefined,
): Record<string, unknown> | undefined {
  if (!isReasoning) return undefined
  const isGemini25 = model.toLowerCase().includes('2.5')

  if (isGemini25) {
    switch (effort) {
      case 'none':
        return { includeThoughts: false, thinkingBudget: 0 }
      case 'minimal':
      case 'low':
        return { includeThoughts: true, thinkingBudget: 4096 }
      case 'medium':
        return { includeThoughts: true, thinkingBudget: 8192 }
      case 'xhigh':
      case 'max':
        return { includeThoughts: true, thinkingBudget: 24576 }
      default:
        return { includeThoughts: true, thinkingBudget: 16000 }
    }
  }

  // Gemini 3+（thinkingLevel: 'minimal' | 'low' | 'medium' | 'high'）
  switch (effort) {
    case 'none':
      return { includeThoughts: false, thinkingLevel: 'minimal' }
    case 'minimal':
      return { includeThoughts: true, thinkingLevel: 'minimal' }
    case 'low':
      return { includeThoughts: true, thinkingLevel: 'low' }
    case 'medium':
      return { includeThoughts: true, thinkingLevel: 'medium' }
    default:
      return { includeThoughts: true, thinkingLevel: 'high' }
  }
}

export function buildQwenworkGeminiBody(options: GenerateOptions, model: string): Record<string, unknown> {
  const { systemTexts, nonSystem } = collectSystemParts(options)
  const contents: Array<{ role: 'user' | 'model'; parts: GeminiPart[] }> = []
  const toolNameById = new Map<string, string>()

  // 只有「含 functionResponse 且其余仅为内联图」的 parts 才算工具结果；
  // 纯图 user（仅 inlineData）绝不能被误判成工具结果而与相邻 user 合并导致跨消息串图。
  const isToolResponseOnly = (parts: GeminiPart[]): boolean =>
    parts.length > 0
    && parts.some((part) => part.functionResponse !== undefined)
    && parts.every((part) => part.functionResponse !== undefined || part.inlineData !== undefined)
  const pushRole = (role: 'user' | 'model', parts: GeminiPart[]): void => {
    if (parts.length === 0) return
    const prev = contents[contents.length - 1]
    // user 消息只有「纯工具结果」才合并（并行工具调用需紧密相邻）；含正文/图片的相邻 user 各自成条，绝不跨消息串图。
    const mergeable = prev !== undefined && prev.role === role &&
      (role === 'model' || (isToolResponseOnly(prev.parts) && isToolResponseOnly(parts)))
    if (mergeable) {
      prev.parts.push(...parts)
    } else {
      contents.push({ role, parts: [...parts] })
    }
  }

  for (const msg of nonSystem) {
    if (msg.role === 'tool') {
      const callId = String(msg.toolCallId)
      const name = toolNameById.get(callId) ?? 'tool'
      const texts: string[] = []
      for (const part of msg.content) {
        if (part.type === 'text' && part.text !== '') texts.push(part.text)
      }
      const isError = msg.isError === true
      const content = texts.length > 0
        ? texts.join('\n')
        : isError ? 'Tool execution failed.' : 'Tool executed successfully.'
      const toolParts: GeminiPart[] = [{
        functionResponse: {
          ...(callId !== '' ? { id: callId } : {}),
          name,
          response: { name, content, ...(isError ? { isError: true } : {}) },
        },
      }]
      if (Array.isArray(msg.content)) {
        for (const { img } of collectInlineImagesFromUnknownContent(msg.content)) {
          if (img.remoteUrl !== undefined || img.base64Data === '') {
            throw new LlmError('qwenwork: Gemini inlineData requires inline base64 image data (http URL not supported)', 'UNSUPPORTED_CONTENT')
          }
          toolParts.push({ inlineData: { mimeType: img.mimeType, data: img.base64Data } })
        }
      }
      pushRole('user', toolParts)
      continue
    }
    if (msg.role === 'assistant') {
      for (const block of msg.content) {
        if (block.type === 'tool-call') {
          const id = String(block.id)
          if (id !== '' && block.name !== '') toolNameById.set(id, block.name)
        }
      }
      const replayState = isRecord(msg.source) && msg.source.kind === 'model' ? msg.source.replayState : undefined
      const replayed = extractGeminiReplayParts(replayState)
      if (replayed !== undefined) {
        for (const part of replayed) {
          const fc = part.functionCall
          if (isRecord(fc) && typeof fc.id === 'string' && fc.id !== '' && typeof fc.name === 'string') {
            toolNameById.set(fc.id, fc.name)
          }
        }
        pushRole('model', replayed)
        continue
      }
      const parts: GeminiPart[] = []
      for (const block of msg.content) {
        if (block.type === 'text' && block.text !== '') {
          parts.push({ text: block.text })
        } else if (block.type === 'tool-call') {
          const id = String(block.id)
          parts.push({
            functionCall: {
              ...(id !== '' ? { id } : {}),
              name: block.name,
              args: parseJsonObjectSafe(block.arguments),
            },
          })
        }
      }
      pushRole('model', parts)
      continue
    }
    pushRole('user', buildGeminiContentParts(msg.content))
  }

  const generationConfig: Record<string, unknown> = {}
  if (typeof options.maxTokens === 'number' && options.maxTokens > 0) generationConfig.maxOutputTokens = options.maxTokens
  if (typeof options.temperature === 'number' && Number.isFinite(options.temperature)) generationConfig.temperature = options.temperature
  if (Array.isArray(options.stop) && options.stop.length > 0) generationConfig.stopSequences = [...options.stop]
  const isReasoning = options.reasoningEffort !== undefined || /gemini-(2\.5|3)/i.test(model)
  const thinkingConfig = buildGeminiThinkingConfig(model, isReasoning, options.reasoningEffort)
  if (thinkingConfig !== undefined) generationConfig.thinkingConfig = thinkingConfig

  const body: Record<string, unknown> = {
    model,
    stream: true,
    contents,
  }
  if (systemTexts.length > 0) body.systemInstruction = { parts: [{ text: systemTexts.join('\n\n') }] }
  if (Object.keys(generationConfig).length > 0) body.generationConfig = generationConfig
  if (options.tools !== undefined && options.tools.length > 0) {
    body.tools = [{
      functionDeclarations: options.tools.map(tool => {
        const parameters = convertJsonSchemaToGeminiOpenApiSchema(tool.parameters, true)
        return {
          name: tool.name,
          description: tool.description,
          ...(parameters !== undefined ? { parameters } : {}),
        }
      }),
    }]
  }
  return body
}

function parseGeminiUsage(raw: unknown): TokenUsage | undefined {
  if (!isRecord(raw)) return undefined
  const promptTotal = toNonNegInt(raw.promptTokenCount)
  const candidates = toNonNegInt(raw.candidatesTokenCount)
  const thoughts = toNonNegInt(raw.thoughtsTokenCount)
  const cached = toNonNegInt(raw.cachedContentTokenCount)
  const total = toNonNegInt(raw.totalTokenCount)
  if (promptTotal === undefined && candidates === undefined && thoughts === undefined && total === undefined) return undefined
  const prompt = promptTotal ?? 0
  const cacheRead = Math.min(cached ?? 0, prompt)
  const inputTokens = Math.max(0, prompt - cacheRead)
  const outputTokens = (candidates ?? 0) + (thoughts ?? 0)
  const computedSum = inputTokens + cacheRead + outputTokens
  return {
    inputTokens,
    outputTokens,
    totalTokens: total !== undefined && total >= computedSum ? total : Math.max(total ?? 0, computedSum),
    ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
    ...(thoughts !== undefined && thoughts > 0 ? { reasoningTokens: thoughts } : {}),
  }
}

export async function* consumeQwenworkGeminiSse(
  response: Response,
  opts: { signal?: AbortSignal; label: string; idleTimeoutMs?: number },
): AsyncIterable<StreamChunk> {
  const { label } = opts
  const precheck = await precheckResponse(response, label, opts.signal)
  const { body } = precheck
  const tracker = new StreamBlockTracker()
  let nextToolSlot = 0
  let hasToolCalls = false
  let producedContent = false
  let latestUsage: TokenUsage | undefined
  let finishKind: 'stop' | 'tool-calls' | 'max-tokens' | undefined
  let rawFinishSeen = false
  let sawDataFrame = false
  let sawValidEvent = false
  let sawDoneMarker = false

  // 收集带 thoughtSignature 的原始 parts（thought 文本 + functionCall），用于下一轮 Gemini 请求回放签名。
  const replayParts: GeminiPart[] = []
  let hasThoughtSignature = false
  const appendTextReplay = (text: string, thought: boolean, signature: string | undefined): void => {
    if (signature !== undefined) hasThoughtSignature = true
    const prev = replayParts[replayParts.length - 1]
    if (
      prev !== undefined &&
      typeof prev.text === 'string' &&
      Boolean(prev.thought) === thought &&
      (signature === undefined || prev.thoughtSignature === undefined || prev.thoughtSignature === signature)
    ) {
      prev.text += text
      if (signature !== undefined) prev.thoughtSignature = signature
      return
    }
    if (text !== '' || signature !== undefined) {
      replayParts.push({
        text,
        ...(thought ? { thought: true } : {}),
        ...(signature !== undefined ? { thoughtSignature: signature } : {}),
      })
    }
  }

  for await (const frame of iterateSseFrames(body, { signal: opts.signal, label, idleTimeoutMs: opts.idleTimeoutMs })) {
    if (opts.signal?.aborted) throw new LlmError(`${label}: request aborted`, 'ABORTED')
    const raw = frame.data.trim()
    if (raw === '') continue
    sawDataFrame = true
    if (raw === '[DONE]') {
      sawDoneMarker = true
      break
    }
    const parsed = parseJsonRecord(raw)
    if (parsed === undefined) continue
    sawValidEvent = true

    if (parsed.error !== undefined) {
      const { message, httpStatus, providerRetryAfterMs } = extractErrorMessage({ error: parsed.error }, 'Gemini upstream stream error')
      throw new LlmError(`${label}: ${message}`, 'SERVER', {
        ...(httpStatus !== undefined ? { status: httpStatus } : {}),
        ...(providerRetryAfterMs !== undefined ? { providerRetryAfterMs } : {}),
      })
    }

    const usage = parseGeminiUsage(parsed.usageMetadata)
    if (usage !== undefined) latestUsage = usage

    const candidates = Array.isArray(parsed.candidates) ? parsed.candidates : []
    const first = candidates.length > 0 && isRecord(candidates[0]) ? candidates[0] : undefined
    if (first !== undefined) {
      const content = isRecord(first.content) ? first.content : undefined
      const parts = content !== undefined && Array.isArray(content.parts) ? content.parts : []
      for (const rawPart of parts) {
        if (!isRecord(rawPart)) continue
        const signature = asNonEmptyString(rawPart.thoughtSignature)
        if (typeof rawPart.text === 'string') {
          const isThought = rawPart.thought === true
          appendTextReplay(rawPart.text, isThought, signature)
          if (rawPart.text.length > 0) {
            producedContent = true
            yield* tracker.pushDelta(isThought ? 'reasoning' : 'text', rawPart.text)
          }
          continue
        }
        if (isRecord(rawPart.functionCall)) {
          const fc = rawPart.functionCall
          const name = asNonEmptyString(fc.name)
          if (name === undefined) continue
          const slotIndex = nextToolSlot++
          const id = asNonEmptyString(fc.id) ?? `gemini_call_${slotIndex}`
          const argsJson = typeof fc.args === 'string'
            ? (fc.args !== '' ? fc.args : '{}')
            : JSON.stringify(isRecord(fc.args) ? fc.args : {})
          const argsObj = isRecord(fc.args) ? { ...fc.args } : parseJsonObjectSafe(argsJson)
          if (signature !== undefined) hasThoughtSignature = true
          replayParts.push({
            functionCall: { id, name, args: argsObj },
            ...(signature !== undefined ? { thoughtSignature: signature } : {}),
          })
          hasToolCalls = true
          producedContent = true
          const block = tracker.createToolBlock(id, name)
          yield* tracker.announceTool(block)
          block.text += argsJson
          block.emittedLen = block.text.length
          yield { type: 'tool-call-delta', index: block.index, id: ToolCallId(id), name, argumentsDelta: argsJson }
        }
      }
      const rawFinish = asNonEmptyString(first.finishReason)
      if (rawFinish !== undefined) {
        if (rawFinish === 'MALFORMED_FUNCTION_CALL' && !hasToolCalls && !producedContent) {
          const msg = asNonEmptyString(first.finishMessage) ?? 'Gemini returned MALFORMED_FUNCTION_CALL'
          throw new LlmError(`${label}: ${msg}`, 'MALFORMED_FUNCTION_CALL')
        }
        rawFinishSeen = true
        finishKind = rawFinish === 'MAX_TOKENS' ? 'max-tokens' : hasToolCalls ? 'tool-calls' : 'stop'
      }
    }
  }

  if (opts.signal?.aborted) throw new LlmError(`${label}: request aborted`, 'ABORTED')
  if (!sawDataFrame || (!sawValidEvent && !sawDoneMarker && tracker.announcedCount === 0)) {
    const rawSnippet = precheck.getRawSnippet().trim()
    throw new LlmError(`${label}: response is not a valid Gemini SSE stream${rawSnippet !== '' ? `: ${rawSnippet}` : ' (no SSE data frames)'}`, 'MALFORMED_RESPONSE')
  }

  tracker.dropUnannouncedToolBlocks()
  if (tracker.announcedCount === 0) {
    throw new LlmError(`${label}: model returned a completed response with no content blocks`, 'EMPTY_RESPONSE')
  }

  yield* tracker.closeAll()
  if (latestUsage !== undefined) yield { type: 'usage', usage: latestUsage }

  // 未见 finishReason 就 EOF，或工具参数不是合法 JSON（提前断流）：报 max-tokens 防止误执行不完整工具。
  let finalKind: 'stop' | 'tool-calls' | 'max-tokens' = finishKind ?? (hasToolCalls ? 'tool-calls' : 'stop')
  if ((!rawFinishSeen && finalKind !== 'max-tokens') || (hasToolCalls && tracker.hasInvalidAnnouncedToolArgs())) {
    finalKind = 'max-tokens'
  }

  const replayState: ReplayEnvelope | undefined =
    hasThoughtSignature && replayParts.length > 0
      ? { response: { protocol: 'gemini', parts: replayParts } }
      : undefined

  yield {
    type: 'finish',
    reason: { kind: finalKind },
    ...(replayState !== undefined ? { replayState } : {}),
  }
}
