/**
 * DevEco Code 的 chat 请求体构造（`POST /sse/codeGenie/maas/v2/chat/completions`）。
 *
 * ## 协议来源与实测日期
 *
 * 2026-12-12 本机真机实测（权威记录 `docs/agent-notes/providers-deveco.md`，下文 `§N` 均指它；
 * 探针脚本与原始报文不入库，结论已沉淀进笔记）。实测请求体形状**逐字**是：
 *
 * ```
 * {model, messages:[{role,content}], max_tokens, stream:true,
 *  stream_options:{include_usage:true}}
 * ```
 *
 * ## 字段清单：实测必需 / 实测会 400 / 实测可省
 *
 * | 字段 | 状态 | 依据 |
 * |---|---|---|
 * | `model` | **必需** | 上游对未知/拼错的 model **不再静默回落**，回 200 + 流内 `InvalidModel`（§5）⇒ 值必须是目录里的 `model_id`，白名单校验在适配器层 |
 * | `messages` | **必需** | 实测形态 `{role, content}`；`content` 为字符串或 OpenAI 多模态数组（`text` + `image_url`） |
 * | `max_tokens` | 实发 | 缺失时上游用模型默认；超目录 `output` 时**不返回 400**，而是 200 + `ModelServiceError`（文案误导成 overloaded，§4）⇒ 必须本地夹取（`clampDevecoMaxTokens`） |
 * | `stream` | **必需 `true`** | 本适配器只走流式端点；把 `stream:false` 打到流式路径会得到 200 + 流内 `argument stream is false`（§4）。非流式端点在这层不做 |
 * | `stream_options.include_usage` | **可省** | 实测**不带**该字段时每帧仍然带 `usage`（§1）⇒ 发它只为与官方 CLI 同形，消费侧不依赖它 |
 * | `tools` | 可选 | OpenAI function tool 原样透传（`{type:'function',function:{name,description,parameters}}`）；实测 `tools` + `tool_choice:"auto"` 正常出 `finish_reason:"tool_calls"`（§5） |
 * | `tool_choice` | 可选 | **只接受字符串枚举** `none|auto|required`；**对象形态 HTTP 400**（Java 反序列化错，§5）⇒ 一律经 `normalizeDevecoToolChoice` 归一 |
 * | `thinking` | 可选 | 只有 `{type:'enabled'}` 才拿到结构化 `delta.reasoning_content`；不传则推理被裸写进 `content`（§6） |
 * | `reasoning_effort` | 可选 | 合法值 6 档 + `none`（共 7 个白名单）；**`off` 会得到 200 + 流内 `BadRequest`**（§6）⇒ 经 `normalizeDevecoReasoningEffort` 归一，非法值**整个字段不发** |
 * | `temperature` / `top_p` / `stop` / `seed` | **刻意不发** | 二手实现声称可透传，但**本机从未实测**；而上游是严格的 Java 反序列化（对象形态 `tool_choice` 直接 400 就是证据，§5）⇒ 未验证的字段一律不发，避免「每个请求都 400」这一整类故障 |
 *
 * ## 职责边界
 *
 * 本模块只产出 **wire 请求体**，三件事各自复用既有共享实现、**不另写第二份**：
 *
 * | 关注点 | 复用来源 |
 * |---|---|
 * | 消息归一化（0.1.7 的 `role:'tool'`/`'developer'` 归一、工具配对剔除、图片 parts 提升） | `openai-compat.ts` 的 `serializeMessages` |
 * | `system` 折进 `messages[]`（顶层 `system` 会被忽略） | `system-prompt-fold.ts` 的 `foldSystemIntoMessages` |
 * | 工具包装与 JSON Schema 规范化 | `qiniu-messages.ts` 的 `buildQiniuTools` |
 * | 枚举、预算夹取 | `deveco.ts` 的 `normalizeDevecoToolChoice` / `normalizeDevecoReasoningEffort` / `clampDevecoMaxTokens` |
 *
 * 网络、会话池、SSE 消费、错误映射都在 `deveco-adapter.ts`；本模块**零网络、零状态**。
 *
 * @module src/deveco-messages.ts
 */

import { buildQiniuTools, type QiniuHarnessTool } from './qiniu-messages.js'
import { serializeMessages } from './openai-compat.js'
import { foldSystemIntoMessages } from './system-prompt-fold.js'
import {
  clampDevecoMaxTokens,
  normalizeDevecoReasoningEffort,
  normalizeDevecoToolChoice,
  type DevecoCatalogModel,
} from './deveco.js'

/** DSH 递进来的工具 schema（与 `GenerateOptions.tools` 同形）。 */
export type DevecoHarnessTool = QiniuHarnessTool

/**
 * 上游 assistant 历史里**不**下发的字段。
 *
 * `serializeMessages` 会把历史里的 reasoning 块重新贴成 assistant 消息的
 * `reasoning_content`。本渠道的实测请求体只有 `{role, content}`（单轮，未含历史），
 * 而 `reasoning_content` 在 DeepSeek **原生 API** 里是「请求侧不支持的字段」——
 * 传了会被 400 拒收。DevEco 后端的 Java 反序列化同样严格（`tool_choice` 对象形态
 * 直接 400 就是旁证）⇒ 在无法实测的前提下**不发**：它是可省的思考回显，
 * 不是对话内容，剥掉不会改变模型看到的历史语义。
 *
 * ⚠️ **这不是「消息序列化的第二份实现」**：结构、工具配对、图片提升全部仍由
 * `serializeMessages` 决定，这里只删一个语义可选的字段。
 */
function stripAssistantReasoningContent(message: Record<string, unknown>): Record<string, unknown> {
  if (!('reasoning_content' in message)) return message
  const next = { ...message }
  delete next.reasoning_content
  return next
}

/**
 * 把 harness 消息序列化成 DevEco 的 `messages[]`。
 *
 * 复用 `serializeMessages` 的**全部**既有规则（工具配对剔除、工具结果内嵌图片
 * 提升为独立 user 消息、已折叠图片占位文本、`image_url` 块原样透传），
 * 只在其结果上剥掉 assistant 的 `reasoning_content`（见上）。
 *
 * @param messages harness 的 `GenerateOptions.messages`。
 * @param imageUrls 附件 id → data URL 的映射；`undefined` 表示本次请求没有图片。
 *        ⚠️ 传**空 Map** 不等于「无图」—— 那会让「字节读取失败的 `[image unavailable]`
 *        占位符」也走不到多模态分支（`serializeMessages` 的既有语义）。
 */
export function buildDevecoMessages(
  messages: readonly { role: string, content: unknown }[],
  imageUrls?: ReadonlyMap<string, string>,
): Array<Record<string, unknown>> {
  return serializeMessages(messages, imageUrls).map(stripAssistantReasoningContent)
}

/** {@link buildDevecoPayload} 的入参。 */
export interface DevecoPayloadInput {
  /** 目录里的 `model_id`（白名单校验由适配器前置完成）。 */
  model: string
  /** 已序列化的消息（{@link buildDevecoMessages} 的产物，或任意 OpenAI 形状 wire 消息）。 */
  messages: ReadonlyArray<Record<string, unknown>>
  /** harness 的顶层系统提示词；非空时折成**第一条** `messages[]` 成员。 */
  system?: string
  /** harness 工具 schema（`GenerateOptions.tools`）；空/缺省时**整个 `tools` 字段不发**。 */
  tools?: readonly DevecoHarnessTool[]
  /**
   * 工具选择策略（`GenerateOptions` 里**没有**这个字段，本渠道也没有可映射的来源）。
   * 保留入参是为了让调用方在「必须调工具」的场景显式下发；缺省归一成 `auto`
   * （= 上游缺省行为，实测正常）。
   */
  toolChoice?: unknown
  /** 思考档位（DSH 的 `reasoningEffort`）；归一失败/非法值 ⇒ **整个字段不发**。 */
  reasoningEffort?: unknown
  /** 调用方期望的输出预算（未夹取）。 */
  maxTokens?: number
  /**
   * 该模型在目录里的元数据。
   *
   * ⚠️ **它是「按目录夹取」与「按模型白名单档位」的唯一依据**：缺省时
   * `max_tokens` 会夹到 `DEVECO_DEFAULT_MAX_OUTPUT_TOKENS` 兜底上限，
   * 且 `reasoning_effort` 只按全局白名单判（不按模型声明）。
   */
  catalogModel?: DevecoCatalogModel
  /**
   * 是否下发 `thinking: {type:'enabled'}`。
   *
   * 决策点在适配器层（模型 `thinking_mode` + 本次输出预算 ≥ `DEVECO_MIN_THINKING_MAX_TOKENS`），
   * 本模块只负责把它翻译成 wire 字段 —— 判据只有一份，不在这里重复。
   */
  thinking?: boolean
  /** 是否流式；缺省 `true`（本适配器只走流式端点）。 */
  stream?: boolean
}

/**
 * 构造一次 DevEco chat 请求的完整 body。
 *
 * 契约细节（每条都有实测出处，见模块头表格）：
 * - `max_tokens` 恒为夹取后的**正整数**：`clampDevecoMaxTokens` 保证 ≥128 且 ≤目录 `output`；
 * - `tools` **只在非空时下发**：空数组的语义未实测，宁可不发；
 * - `tool_choice` **只在带工具时下发**（无工具时该字段无意义，且对象形态会让上游 400）；
 * - `thinking` / `reasoning_effort` 都是「要么给合法值、要么整个字段不发」，
 *   绝不出现 `undefined` / `off` 这类会在流里变成错误的取值。
 */
export function buildDevecoPayload(input: DevecoPayloadInput): Record<string, unknown> {
  // 工具包装（`type:'function'` + JSON Schema 规范化）复用 qiniu 的既有实现：
  // 两家在这一层逐字节同形，而「DSH 扁平 schema 原样透传 ⇒ 每个带工具的请求都 400」
  // 是本仓真实事故（见 qiniu-messages.ts 模块头）。
  const tools = buildQiniuTools(input.tools)
  const reasoningEffort = normalizeDevecoReasoningEffort(input.reasoningEffort, input.catalogModel)
  const payload: Record<string, unknown> = {
    model: input.model,
    // ⚠️ 顶层 `system` 不被上游读取（这类 OpenAI 兼容网关的既有结论），必须折进
    // `messages[]`；空串/纯空白等价于「没给」，由 foldSystemIntoMessages 处理。
    messages: foldSystemIntoMessages(input.messages, input.system),
    max_tokens: clampDevecoMaxTokens(input.maxTokens, input.catalogModel?.maxOutputTokens),
    stream: input.stream ?? true,
    // 实测可省（每帧本来就带 usage），发它只为与官方 CLI 的请求同形。
    stream_options: { include_usage: true },
  }
  if (tools.length > 0) {
    payload.tools = tools
    payload.tool_choice = normalizeDevecoToolChoice(input.toolChoice)
  }
  if (input.thinking === true) payload.thinking = { type: 'enabled' }
  if (reasoningEffort !== undefined) payload.reasoning_effort = reasoningEffort
  return payload
}
