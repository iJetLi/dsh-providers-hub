/**
 * DevEco Code LLM 适配器（华为 DevEco Studio 内置模型通道）。
 *
 * ## 协议来源 + 实测日期
 *
 * 2026-12-12 本机真机实测（权威记录：`docs/agent-notes/providers-deveco.md`，下文按 `§N` 引用）。
 * 本文件里每条硬编码判据的证据等级都记在注释里，缩写含义：
 *
 * - **【实测】** 本机真机探针跑出来的（探针脚本与原始报文均**不入库**，结论已沉淀进上述笔记）；
 * - **【推断】** 二手实现（`deveco2api` / `dsh-deveco2api`）转述，未经独立抓包；
 * - **【契约】** DSH 宿主契约（`@deepseek-ai/dsh-llm` 的类型/校验逻辑）。
 *
 * ## 职责边界
 *
 * | 关注点 | 位置 |
 * |---|---|
 * | 凭据形状、URL、上游 ID、请求头、目录解析、错误归一、思维链切分、预算夹取、枚举白名单 | `deveco.ts` / `deveco-product.ts`（**核心层，本文件只调用**） |
 * | 请求体与消息序列化 | `deveco-messages.ts` |
 * | **本文件**：会话池、白名单前置校验、SSE 逐帧消费、错误分类与 AUTH 重试、配额换号、图片模态准入、空回复判定、适配器注册 | `deveco-adapter.ts` |
 *
 * ## 本渠道的三条「生死线」（不看这三条就不要动本文件）
 *
 * 1. **会话复用**：上游「新建会话」有独立闸门 ≈5 次/分钟（【实测】第 4 次起
 *    HTTP 200 + 流内 `UserSessionLimitExceeded`），而同一 `Session-Id` 连发 12 次 /
 *    并发 6 次全 200。DSH 一次交互会并发发起多条请求（主回复 + 标题 + 压缩），
 *    「每请求新会话」的朴素实现**第一次交互就会撞闸**，且症状是「空回复」。
 *    ⇒ 本适配器按 DSH 会话池化 `Session-Id` + 稳定绑定 `Chat-Id`，新建会话
 *    串行化并保证最小间隔 `DEVECO.newSessionMinGapMs`。
 * 2. **`response.ok` 没有任何判断力**：上游几乎不用 HTTP 状态码表达业务失败
 *    （【实测】限流 / 未知模型 / 多模态不匹配全都是 **200 + 流内 error 帧**）
 *    ⇒ 必须逐帧找 `error`，并以「是否见到 `[DONE]`」判定流完整性。
 * 3. **未知模型不再静默回落**（【实测】2026-12-12 更正旧材料）：拼错 model 会得到
 *    200 + 流内 `InvalidModel`。但这仍是**事后**报错，且错误文案不含可选列表
 *    ⇒ 请求前按目录白名单挡一次，把「未知模型」变成可读的 `INVALID_REQUEST`。
 *
 * ## 两型 `QUOTA_EXCEEDED`：会话闸**不**换号，配额用尽**要**换号（GitHub #295）
 *
 * 1. **`UserSessionLimitExceeded`（新建上游会话的闸门）** 是**按账号的新会话数**算的，
 *    与模型无关（【实测】同一 `Session-Id` 连发 12 次、并发 6 次全 200；撞闸后冷却
 *    约 40–60 s）：**换账号也救不了**，正确动作是「别再新建会话」（会话池已经在做）
 *    + 60 s 退避。⇒ **不写** `modelRateLimits`、**不换号**；若把它登记成账号级模型
 *    限流，只会让另一个账号被无谓排除，而真正的问题被掩盖。
 * 2. **`QuotaExhausted`（账号 free quota 用尽，HTTP 403 + `type:"QuotaExhausted"`）**
 *    是**账号×模型**维度的额度：换号有效。⇒ 写 `modelRateLimits[当前账号][模型]`
 *    （重置时刻按 UTC+8 解析）并换到池里的下一个号（`tried` 排除，全会话快速失败）。
 *    接线层因此登记 `rateLimit: true` 并接入 `probeById`（「重测/重置」可清标记）。
 *
 * 两种 type 都被映射成同一个宿主失败码 `QUOTA_EXCEEDED`，**区分不靠 message 正则**：
 * `QuotaExhausted` 的 `LlmError.cause` 挂 `DevecoQuotaExhaustedError`（结构化标记）。
 *
 * ## 刻意**不**复用 `consumeOpenAiSse`
 *
 * 共享 SSE 消费器（`openai-compat.ts`）与本渠道的协议差异是**语义级**的，
 * 套用会精确地错掉三处：
 * 1. 它**每帧**都发 `usage` chunk，而上游每帧都带 usage（【实测】非标准）
 *    ⇒ token 记账会重复；
 * 2. 它把「没有 `[DONE]`」归成 `max-tokens` 的正常收尾，而本渠道的要求是
 *    **传输中断必须报错**（`[DONE]` 是实测的正常收尾标志）；
 * 3. 它的错误分支只认通用 OpenAI 形态，不做 DevEco 的
 *    `UserSessionLimitExceeded → QUOTA_EXCEEDED`（不换号）/ `QuotaExhausted →
 *    QUOTA_EXCEEDED`（写标记+换号）/ `InvalidModel → INVALID_REQUEST`
 *    / 裸 `errorCode:4016 → AUTH` 映射（`normalizeDevecoError` 才是唯一判据）。
 *
 * 但**逐帧原语全部复用** `sse.ts`：`readWithIdleTimeout`（空闲超时 + abort）、
 * `resolveEmptyResponseReason`（零块收尾）、`isTruncatedArguments` /
 * `normalizeToolArguments`（工具参数）、`hasUsableToolName` /
 * `collapseRepeatedToolName`（畸形工具名）、`createBlankReasoningSuppressor`
 * （纯空白思考抑制）。**本文件不重写这些判据。**
 *
 * ## 目录：**共享骨架 + 同一份远端目录**（混合式，2026-12-12 迁移）
 *
 * 目录有两位消费者，但只有**一份**读数（`parseDevecoCatalog` 的结果）：
 * - GUI 侧（`listModels` / `resolveModel` / `listAllModels`）委托共享骨架
 *   `createModelCatalog` —— 门控（无已登录账号 / 供应商整体关闭 / 逐模型黑名单）
 *   与三态回填**全部由骨架负责**，本文件不再手写这类判据（各写一份必然漂移，
 *   Gitee IKP8OF 的成因）；
 * - `stream()` 需要目录的**原始字段**（`thinking` / `toolCalls` / `toolChoice` /
 *   `reasoningEfforts` 等，骨架条目只承载 DSH 契约需要的字段）⇒ 继续读同一份
 *   缓存（模块级 TTL 缓存 + 本实例最近一次读到的原始目录）。
 *
 * 骨架的 `loadCatalog` / `syncCatalog` 与 `stream()` 都经由 `catalogFor()` 这
 * **一个**私有入口 ——「拉取 + 解析 + 缓存」只在那里发生，不会出现第二份目录
 * 读数，也不会因此多打一次上游。
 *
 * ## 正文出口已接入 DSML 标记归一化
 *
 * `consumeSse` 的 `text-delta` 是本渠道的正文出口，按全仓硬规则接入
 * `sse.ts` 的 `createDsmlMarkerNormalizer`（跨帧共享同一实例、流尾必须
 * `flush()`，否则标记会被切断或尾部字符丢失）。
 *
 * @module src/deveco-adapter.ts
 */

import {
  CONTEXT_WINDOW_EXCEEDED_CODE,
  LlmAdapter,
  ReasoningEffortId,
  ToolCallId,
  isContextWindowExceededError,
} from '@deepseek-ai/dsh-llm'
import type {
  FinishReason,
  GenerateOptions,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  ModelModality,
  StreamChunk,
  TokenUsage,
} from '@deepseek-ai/dsh-llm'
import type { Context } from '@deepseek-ai/cordis'

import { isAbortLike } from './aggregate-adapter.js'
import { readCacheTokenCount } from './cache-token-count.js'
import { buildDevecoMessages, buildDevecoPayload } from './deveco-messages.js'
import {
  DEVECO,
  DEVECO_FALLBACK_MODELS,
  DEVECO_MIN_THINKING_MAX_TOKENS,
  type DevecoProduct,
} from './deveco-product.js'
import {
  clampDevecoMaxTokens,
  devecoChatId,
  devecoChatUrl,
  devecoErrorStatus,
  devecoExposedModels,
  devecoHeaders,
  devecoMessageId,
  devecoReasoningEffortsOf,
  devecoSessionId,
  isDevecoAuthError,
  normalizeDevecoError,
  parseDevecoCatalog,
  splitDevecoThinking,
  type DevecoCatalog,
  type DevecoCatalogModel,
  type DevecoCredential,
  type DevecoReasoningEffort,
  type DevecoUpstreamError,
} from './deveco.js'
import { LlmError } from './llm-error-compat.js'
import { registerAdapterIdempotent } from './llm-register-compat.js'
import { createModelCatalog, type CatalogEntry, type ModelCatalog } from './model-catalog.js'
import { nextUtc8DayStartMs } from './model-queue.js'
import { collectImages, errorMessage } from './openai-compat.js'
import type { AccountPool } from './account-pool.js'
import {
  collapseRepeatedToolName,
  createBlankReasoningSuppressor,
  createDsmlMarkerNormalizer,
  hasUsableToolName,
  isTruncatedArguments,
  normalizeToolArguments,
  readWithIdleTimeout,
  resolveEmptyResponseReason,
} from './sse.js'

/**
 * 宿主 `inputModalities` 的模态表是 **merge-extensible** 的（`ModelModalityMap` 的
 * 注释原文：「Merge-extensible provider model modality vocabulary」），故本渠道按目录
 * 如实声明第三个模态 `video`。
 *
 * 【实测】目录里 `DeepSeek-V4.1-Flash-1017` 的 `input_modalities` 是
 * `["text","image","video"]`；把它摊平成 `["text","image"]` 属于「静默改写上游声明」，
 * 而宿主对图片只判 `includes('image')`、对未知值不做任何校验
 *（`detachedModalities` 只做数组拷贝）⇒ 多一个 `video` 在运行期是安全的。
 */
declare module '@deepseek-ai/dsh-llm' {
  interface ModelModalityMap {
    /** 视频输入（DevEco 目录的 `input_modalities` 会声明它）。 */
    video: 'video'
  }
}

// ── 常量 ────────────────────────────────────────────────────────────────

/**
 * 目录缓存 TTL（5 分钟）：与 qurwork / qiniu 同档。
 *
 * ⚠️ **目录会变**（【实测】二手材料快照 `GLM-5.1/GLM-5.3/Qwen3_VL` → 本机
 * `DeepSeek-V4.1-Flash-1017/GLM-5.3/Qwen3_5_397B`），故不能永久缓存；但目录端点
 * 与推理共用 Bearer，也不能每次对话都拉。
 */
const DEVECO_CATALOG_TTL_MS = 300_000

/**
 * 目录请求超时（毫秒）。
 *
 * ⚠️ **必须有超时**：`fetchRemoteCatalog` 由接线层注入，忘了带超时就会让
 * `listModels`（首屏）挂在一个不回包的请求上 —— 表现为「模型列表转圈」。
 * 调用方已给了 `signal` 时以它为准（`signal ?? AbortSignal.timeout(...)`）。
 */
const DEVECO_CATALOG_TIMEOUT_MS = 10_000

/**
 * 首帧等待上限（毫秒）。
 *
 * 【实测】首帧 796 ms；取 60 s 与 astudio / magicrew 同档 —— 上游有排队形态
 *（`WaitingInLine`，二手材料记录），卡太紧会把「排队」误报成超时。
 */
const DEVECO_FIRST_TOKEN_TIMEOUT_MS = 60_000

/**
 * 帧间空闲上限（毫秒）。与 astudio / magicrew 同档（300 s）：
 * 思考模型在一次长推理期间可能长时间不 flush 任何字节。
 */
const DEVECO_CHUNK_TIMEOUT_MS = 300_000

/**
 * 限流冷却（毫秒）= `LlmError.providerRetryAfterMs`。
 *
 * 【实测】撞「新会话」闸门后的冷却约 **40–60 s**（笔记 §3 的复现序列与复核）
 * ⇒ 取上界 60 s，宁可比上游要求多等一会儿，也不要让宿主 15 秒内重试 5 次全部命中外。
 */
const DEVECO_RATE_LIMIT_COOLDOWN_MS = 60_000

/** 非 SSE 响应时拼进错误消息的原文片段上限（字符）。 */
const RAW_SNIPPET_LIMIT = 400

/**
 * 思考档位 id → 展示名。
 *
 * 只做**标签**，顺序与合法性由核心层决定（`DEVECO_REASONING_EFFORT_VALUES` +
 * `devecoReasoningEffortsOf`）；标签口径与 `llm-adapter.ts` 的 `CODEARTS_EFFORT_LABELS` 一致。
 */
const DEVECO_EFFORT_LABELS: Readonly<Record<DevecoReasoningEffort, string>> = Object.freeze({
  none: '关闭思考',
  minimal: '最小',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最大',
})

/**
 * 「只有思考、没有正文」用的错误码。
 *
 * ⚠️ **刻意用非宿主内置码**：宿主默认可重试集合是
 * `[EMPTY_RESPONSE, RATE_LIMIT, SERVER, TIMEOUT, TRANSPORT]`，不含本码 ⇒ 不自动重试。
 * 理由：这是**确定性的预算短缺点**（思考计入 `completion_tokens`，同一 `max_tokens`
 * 必然复现），重试只会白烧一轮额度；文案直接告诉用户「提高 max_tokens / 降低档位」。
 */
const DEVECO_REASONING_ONLY_CODE = 'REASONING_ONLY'

// ── 目录 ────────────────────────────────────────────────────────────────

/** 远端目录拉取器（注入以便单测离线；入参是 Bearer 令牌）。 */
export type DevecoCatalogFetcher = (
  accessToken: string,
  signal?: AbortSignal,
) => Promise<Response>

/** 按账号（或令牌）分桶的目录缓存：不同账号可见模型可能不同。 */
const catalogCache = new Map<string, { at: number, catalog: DevecoCatalog }>()

/** 清空目录缓存（**单测隔离用**：进程级缓存会在用例之间串味）。 */
export function clearDevecoCatalogCache(): void {
  catalogCache.clear()
}

/** 目录缓存的桶键：优先用续期后不变的 `user_id`，否则退化为令牌。 */
function catalogCacheKey(credential: DevecoCredential): string {
  return credential.user_id !== undefined && credential.user_id.length > 0
    ? `user:${credential.user_id}`
    : `token:${credential.access_token}`
}

/**
 * 兜底目录（= 冷启动占位）。
 *
 * ⚠️ **兜底表没有模态字段**（`DEVECO_FALLBACK_MODELS` 只有 id/窗口/输出/思考标记）⇒
 * 冷启动期间所有模型都按**纯文本**声明。方向是安全的：宁可少声明图片能力
 * （用户改用文字描述），也不要把图发给一个「可能不收图」的模型 ——
 * 【实测】非多模态模型收到图会被上游以整条请求拒掉，用户看到的是「整轮失败」。
 */
function fallbackDevecoCatalog(): DevecoCatalog {
  return {
    models: DEVECO_FALLBACK_MODELS.map((model) => ({
      id: model.id,
      contextWindow: model.contextWindow,
      maxOutputTokens: model.maxTokens,
      thinking: model.thinking,
    })),
    blacklist: [],
  }
}

/**
 * 拉远端目录并回退兜底表（**永不抛错**）。
 *
 * 缓存只在**成功**时写入：失败时若缓存一份兜底表，会让「上游恢复后仍拿兜底表」
 * 持续整个 TTL（qurwork 的同类实现踩过这个方向）。
 */
async function loadDevecoCatalog(
  fetchCatalog: DevecoCatalogFetcher | undefined,
  credential: DevecoCredential,
  ttlMs: number,
  signal?: AbortSignal,
): Promise<DevecoCatalog | undefined> {
  if (fetchCatalog === undefined) return undefined
  const key = catalogCacheKey(credential)
  const cached = catalogCache.get(key)
  if (cached !== undefined && ttlMs > 0 && Date.now() - cached.at < ttlMs) return cached.catalog
  try {
    const response = await fetchCatalog(
      credential.access_token,
      signal ?? AbortSignal.timeout(DEVECO_CATALOG_TIMEOUT_MS),
    )
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const catalog = parseDevecoCatalog(await response.json() as unknown)
    if (catalog === undefined || catalog.models.length === 0) throw new Error('目录结构不合法或为空')
    catalogCache.set(key, { at: Date.now(), catalog })
    return catalog
  } catch {
    return undefined
  }
}

// ── 目录投影 ────────────────────────────────────────────────────────────

/**
 * 该模型是否声明了图像/视频输入（= 可以把图发过去）。
 *
 * 【实测】`DeepSeek-V4.1-Flash-1017` 带 data URL 图 → 正常回答（`prompt_tokens`
 * 由 9 涨到 199）；`GLM-5.3` 带图 → 200 + 流内 `BadRequest`（`… is not a multimodal
 * model`）⇒ 准入判据只能来自目录的 `input_modalities`，不能猜。
 */
function devecoSupportsImage(model: DevecoCatalogModel | undefined): boolean {
  const declared = model?.inputModalities ?? []
  return declared.some((modality) => {
    const normalized = modality.trim().toLowerCase()
    return normalized === 'image' || normalized === 'video'
  })
}

/**
 * `listModels` / `resolveModel` 声明的输入模态（**逐模型**）。
 *
 * 规则（按目录，不按模型名硬编码）：
 * - 目录声明了 `image` 或 `video` ⇒ `['text','image','video']`；
 * - 其余（只声明 `text`，或目录根本没给字段）⇒ `['text']`。
 *
 * ⚠️ 第二档是**明确声明不支持**，不是「未知」：本渠道目录是模态的**唯一**来源，
 * 未声明时把图发过去的实测后果是**整条请求被拒**（不是图被忽略）——
 * 明确报不支持可以让宿主在附件准入阶段就拦住，用户看到的是「这个模型不收图」
 * 而不是「整轮对话失败了」。
 */
function devecoInputModalities(model: DevecoCatalogModel | undefined): readonly ModelModality[] {
  return devecoSupportsImage(model) ? ['text', 'image', 'video'] : ['text']
}

/**
 * 该模型的思考档位声明（`resolveModel().reasoning`）。
 *
 * - `thinking_mode` **不是** `on`/`configurable`（即 `off` 或目录缺失）⇒ 不声明档位；
 * - 目录声明的档位与合法枚举取交集（`devecoReasoningEffortsOf`），**按枚举强度序**；
 * - `defaultEffort` 必须落在交集内 —— 指向不存在的档位会让宿主抛
 *   `INVALID_MODEL_REASONING`（整轮起不来），比不声明更糟。
 */
function devecoReasoningInfo(
  model: DevecoCatalogModel | undefined,
): LlmResolvedModelInfo['reasoning'] | undefined {
  if (model === undefined || model.thinking !== true) return undefined
  const efforts = devecoReasoningEffortsOf(model)
  if (efforts.length === 0) return undefined
  const declaredDefault = model.reasoningDefaultEffort?.trim().toLowerCase()
  const defaultEffort = declaredDefault !== undefined
    && efforts.some((effort) => effort === declaredDefault)
    ? declaredDefault as DevecoReasoningEffort
    : undefined
  return {
    efforts: efforts.map((effort) => ({
      id: ReasoningEffortId(effort),
      name: DEVECO_EFFORT_LABELS[effort],
    })),
    ...defaultEffort === undefined ? {} : { defaultEffort: ReasoningEffortId(defaultEffort) },
  }
}

// ── 错误分类 ────────────────────────────────────────────────────────────

/**
 * 归一错误 → 宿主失败码（**唯一的映射表**）。
 *
 * 顺序即语义（每条都踩过才知道要先判，判据本身全部来自 `deveco.ts` 的核心层函数）：
 *
 * 1. `UserSessionLimitExceeded` → `QUOTA_EXCEEDED`。它的 `code` 是字符串 `"403"`
 *    （【实测】），**先按 type 判**；按 code 会落到 403，进而被当成认证失败/无权限，
 *    触发换号甚至重登 —— 而真相只是「新会话建太快」，退避即可。
 * 2. `QuotaExhausted` → `QUOTA_EXCEEDED`（同码、**不同动作**：写 modelRateLimits + 换号）。
 *    同样**先按 type 判**：HTTP 403 的 `code:"403"` 只是额度类型的载体，按 code 会落到
 *    `SERVER`（`devecoErrorStatus` 的 403 不在 RATE_LIMIT 里），于是不记账也不换号
 *    —— GitHub #295 的根因。两种 type 的区分**不靠 message 正则**，靠
 *    {@link DevecoQuotaExhaustedError} 这个挂在 `LlmError.cause` 上的结构化标记。
 * 3. 认证类（裸 `errorCode:4016` / `invalid accessToken` / code 401）→ `AUTH`，
 *    由调用方的 `refresh` 回调续期一次后重试。
 * 4. 上下文超限（宿主共享判据 `isContextWindowExceededError`）→
 *    `CONTEXT_WINDOW_EXCEEDED`（用宿主常量，不写字面量）。
 * 5. `InvalidModel` / `BadRequest` → `INVALID_REQUEST`（请求侧错误，换什么都不该重试）。
 * 6. `ModelServiceError` 与 5xx → 服务器类。
 *
 * ⚠️ `403` **本身不代表认证失败**：本上游用 `code:"403"` 承载限流与未知模型
 *（`devecoErrorStatus` 的注释里有完整理由），故认证判据只认 `isDevecoAuthError`。
 */
export function classifyDevecoFailureCode(error: DevecoUpstreamError | undefined): string {
  if (error === undefined) return 'SERVER'
  if (error.type === 'UserSessionLimitExceeded') return 'QUOTA_EXCEEDED'
  if (error.type === 'QuotaExhausted') return 'QUOTA_EXCEEDED'
  if (isDevecoAuthError(error)) return 'AUTH'
  const detail = [error.type, error.code, error.message]
    .filter((part): part is string => typeof part === 'string' && part.length > 0)
    .join(' ')
  if (isContextWindowExceededError(detail)) return CONTEXT_WINDOW_EXCEEDED_CODE
  if (error.type === 'InvalidModel' || error.type === 'BadRequest') return 'INVALID_REQUEST'
  if (error.type === 'ModelServiceError') return 'SERVER'
  const status = devecoErrorStatus(error)
  if (status === 429) return 'RATE_LIMIT'
  if (status === 400 || status === 422) return 'INVALID_REQUEST'
  // ⚠️ 上游裸网关 HTML 页（如 `status=413` + `<h1>An error occurred.</h1>`，
  //    用户 2026-12-24 实测 deveco/DeepSeek-V4.1-Flash-1017）没有业务码，
  //    `normalizeDevecoError` 只塞进 `code: "413"` 与整段 HTML ⇒ 原先落
  //    `SERVER`（宿主可重试集合），被 `llm-retry` 用同一请求体白重试 5 次。
  //    网关层 HTML 5xx/413 属上游基础设施故障，用 `UPSTREAM` 明确不可重试。
  //     判据用「HTML 网关页」而非所有 5xx：保留业务 JSON 5xx 的 SERVER（可重试）。
  if (status >= 500 && /<html/i.test(error.message)) return 'UPSTREAM'
  if (status === 413 && /<html/i.test(error.message)) return 'UPSTREAM'
  return 'SERVER'
}

/**
 * `QuotaExhausted` 的结构化判据（**只放在 `LlmError.cause` 上**，不塞进 `failure`）。
 *
 * ## 为什么必须结构化
 *
 * `QuotaExhausted` 与 `UserSessionLimitExceeded` 由 {@link classifyDevecoFailureCode}
 * 映射到**同一个**宿主失败码 `QUOTA_EXCEEDED`（宿主只有这一个额度类），但动作相反：
 *
 * | | `UserSessionLimitExceeded`（新会话闸） | `QuotaExhausted`（账号 free quota 用尽） |
 * |---|---|---|
 * | 写 `modelRateLimits` | **不写**（换号救不了这个闸） | **写**（account + model） |
 * | 换号重试 | **不换号** | **换号**（只在尚未 yield 任何 chunk 时） |
 * | 退避 | `providerRetryAfterMs = 60s` | 由换号消耗；全池耗尽时按 resetAt |
 *
 * `LlmErrorOptions` 只允许 `status` / `providerRetryAfterMs` / `requestId` /
 * `offloadImages` / `cause`（见宿主声明；塞未声明字段也进不了 frozen 的 `failure`）。
 * ⇒ 用标准 `ErrorOptions.cause` 带一个可 `instanceof` 的标记对象。**不要**从
 * `message` 正则反推类型：两型的文案都可能改，且模型正文里的普通文字会被误伤。
 */
export class DevecoQuotaExhaustedError extends Error {
  readonly type = 'QuotaExhausted'
  /** 该账号配额的重置时刻（UTC 毫秒；已按 UTC+8 解释并做过「已过去 → 兜底」处理）。 */
  readonly resetAtMs: number

  constructor(detail: string, resetAtMs: number) {
    super(detail)
    this.name = 'DevecoQuotaExhaustedError'
    this.resetAtMs = resetAtMs
  }
}

/** 这条错误是否由 `QuotaExhausted` 产生（= 应当写标记并换号的那一型）。 */
export function isDevecoQuotaExhausted(error: unknown): boolean {
  return typeof error === 'object' && error !== null
    && (error as { cause?: unknown }).cause instanceof DevecoQuotaExhaustedError
}

/** `QuotaExhausted` 错误上的重置时刻（UTC 毫秒）；不是这一型时返回 `undefined`。 */
export function devecoQuotaResetAtOf(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const cause = (error as { cause?: unknown }).cause
  return cause instanceof DevecoQuotaExhaustedError ? cause.resetAtMs : undefined
}

/** 上游配额重置时刻的时区：报文里的 `YYYY-MM-DD HH:mm:ss` **没有时区后缀**，是 UTC+8 本地时间。 */
const DEVECO_QUOTA_UTC_OFFSET_MS = 8 * 60 * 60 * 1000

/**
 * 从 `QuotaExhausted` 文案里取 `reset at <本地时间>`。
 *
 * 实测原文（GitHub #295）：
 * `You have used up your free quota for the current cycle (used 100257104 tokens).`
 * `Your quota will automatically reset at 2026-12-25 00:00:00. For a higher quota, ...`
 *
 * ⚠️ 那个时刻是 **UTC+8 本地时间**（华为账号服务器的时间口径，与
 * `nextUtc8DayStartMs` 的 UTC+8 零点一致）—— 按 UTC 解释会早 8 小时，把
 * 「今天早已重置过」的过期时刻写进 `modelRateLimits`，该账号马上又被选中。
 */
const DEVECO_QUOTA_RESET_PATTERN = /reset\s+at\s+(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?/iu

/**
 * 计算某条 `QuotaExhausted` 应有的 `resetAt`（UTC 毫秒）。
 *
 * - 文案里有**合法且在将来**的 `reset at YYYY-MM-DD HH:mm[:ss]` ⇒ 按 **UTC+8**
 *   解释成 UTC 毫秒（`Date.UTC(…, h, m, s) - 8h`）。
 * - 文案里没有、日期非法（`Date.UTC` 会把 2 月 30 日**滚动**成 3 月 2 日，必须回读
 *   校验）、或解析出的时刻**已过去/等于现在** ⇒ 兜底到「**下一个 UTC+8 当日 24:00**」
 *   （共享 helper `nextUtc8DayStartMs`，绝不写一个过去的标记 —— 那等于没标记）。
 */
export function devecoQuotaResetAtMs(
  error: Pick<DevecoUpstreamError, 'message'> | undefined,
  nowMs: number = Date.now(),
): number {
  const fallback = nextUtc8DayStartMs(nowMs)
  const message = error?.message ?? ''
  const match = DEVECO_QUOTA_RESET_PATTERN.exec(message)
  if (match === null) return fallback
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const hour = Number(match[4])
  const minute = Number(match[5])
  const second = match[6] === undefined ? 0 : Number(match[6])
  const localMs = Date.UTC(year, month - 1, day, hour, minute, second)
  // `Date.UTC` 对越界字段会滚动（2026-02-30 → 2026-03-02），回读逐字段比对才挡得住。
  const check = new Date(localMs)
  if (check.getUTCFullYear() !== year
    || check.getUTCMonth() !== month - 1
    || check.getUTCDate() !== day
    || check.getUTCHours() !== hour
    || check.getUTCMinutes() !== minute
    || check.getUTCSeconds() !== second) {
    return fallback
  }
  const utcMs = localMs - DEVECO_QUOTA_UTC_OFFSET_MS
  if (!Number.isFinite(utcMs) || utcMs <= nowMs) return fallback
  return utcMs
}

/** 把重置时刻格式化成 **UTC+8** 的可读串（`YYYY-MM-DD HH:mm:ss（UTC+8）`，错误文案用）。 */
export function formatDevecoQuotaResetAt(resetAtMs: number): string {
  const shifted = new Date(resetAtMs + DEVECO_QUOTA_UTC_OFFSET_MS)
  return `${shifted.toISOString().slice(0, 19).replace('T', ' ')}（UTC+8）`
}

/**
 * 把一个 SSE 帧识别成上游错误（**识别不出来的帧不做任何假设**）。
 *
 * 上游错误帧有**两种壳**（都实测出现过）：
 * - `data: {"error":{"message","type","code","param":{…}}}` —— 标准 OpenAI 壳；
 * - `data: {"type":"BadRequest","code":"400","param":{"originalMessage":…}}` ——
 *   裸错误对象（笔记 §4「错误帧有两种壳」；报文样例见 §6 图片与 §5 未知模型），
 *   没有 `error` 键。
 *
 * 归一化只走 `normalizeDevecoError` 一份实现：裸对象形态用**再包一层 `{error}`**
 * 的方式复用同一条字段提取路径（不写第二份 `param.originalMessage` 解析）。
 *
 * @param httpStatus 该响应的 HTTP 状态码（上游常用 200 藏错误，仅作 `code` 兜底）。
 */
function devecoFrameError(
  data: Record<string, unknown>,
  event: string | undefined,
  httpStatus: number,
): DevecoUpstreamError | undefined {
  const hasErrorKey = typeof data.error === 'object' && data.error !== null
  const looksLikeError = hasErrorKey
    // `event: error` 帧显式声明了自己是错误（允许 payload 缺 `error` 键）。
    || event === 'error'
    // 裸错误对象：没有 choices / usage，但带 code/message/type/param 之一。
    || (data.choices === undefined && data.usage === undefined
      && (data.code !== undefined || data.message !== undefined
        || data.type !== undefined || data.param !== undefined))
  if (!looksLikeError) return undefined
  const direct = normalizeDevecoError(data, httpStatus)
  if (direct !== undefined) return direct
  const rewrapped = normalizeDevecoError({ error: data }, httpStatus)
  if (rewrapped !== undefined) return rewrapped
  // 兜底：仍要报错，不能把「看起来像错误」的帧静默吞掉。
  return { message: JSON.stringify(data).slice(0, RAW_SNIPPET_LIMIT) }
}

/** 解析错误响应体（JSON 或纯文本），交给核心层归一。 */
function parseErrorPayload(text: string): unknown {
  const trimmed = text.trim()
  if (trimmed.length === 0) return undefined
  try {
    return JSON.parse(trimmed) as unknown
  } catch {
    return trimmed
  }
}

// ── SSE 帧形状（只列本渠道实测出现的字段） ──────────────────────────────

/** 一帧里 `choices[0]` 的增量部分。 */
interface DevecoDelta {
  readonly content?: unknown
  readonly reasoning_content?: unknown
  readonly tool_calls?: unknown
}

/** 一帧的 `choices[0]`。 */
interface DevecoFrameChoice {
  readonly delta?: DevecoDelta
  readonly finish_reason?: unknown
}

/** 一帧里 `delta.tool_calls[]` 的一条增量。 */
interface DevecoToolCallDelta {
  readonly index?: unknown
  readonly id?: unknown
  readonly function?: { readonly name?: unknown, readonly arguments?: unknown }
}

/** 一帧的 `usage`（实测**每帧都带**，只取末帧）。 */
interface DevecoUsageFrame {
  readonly prompt_tokens?: unknown
  readonly completion_tokens?: unknown
  readonly prompt_tokens_details?: { readonly cached_tokens?: unknown }
  readonly completion_tokens_details?: { readonly reasoning_tokens?: unknown }
}

/**
 * 把一帧的 `usage` 映射成宿主 `TokenUsage`。
 *
 * ⚠️ `inputTokens` **只计未命中缓存的部分**：宿主契约里三项互斥
 *（`cacheReadTokens` 单列，billed = input + cacheRead）。上游 `prompt_tokens`
 * 含缓存命中量，【实测】`{prompt_tokens:9, prompt_tokens_details:{cached_tokens:8}}`，
 * 直接当 inputTokens 会让缓存命中率恒为 0。
 */
function readDevecoUsage(raw: unknown): TokenUsage | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const usage = raw as DevecoUsageFrame
  const promptTokens = typeof usage.prompt_tokens === 'number' && Number.isFinite(usage.prompt_tokens)
    ? Math.max(0, Math.trunc(usage.prompt_tokens))
    : 0
  const completionTokens = typeof usage.completion_tokens === 'number' && Number.isFinite(usage.completion_tokens)
    ? Math.max(0, Math.trunc(usage.completion_tokens))
    : 0
  const cachedTokens = readCacheTokenCount(usage.prompt_tokens_details?.cached_tokens)
  const reasoningRaw = usage.completion_tokens_details?.reasoning_tokens
  const reasoningTokens = typeof reasoningRaw === 'number' && Number.isFinite(reasoningRaw) && reasoningRaw > 0
    ? Math.trunc(reasoningRaw)
    : undefined
  return {
    inputTokens: Math.max(0, promptTokens - (cachedTokens ?? 0)),
    outputTokens: completionTokens,
    ...cachedTokens === undefined ? {} : { cacheReadTokens: cachedTokens },
    ...reasoningTokens === undefined ? {} : { reasoningTokens },
  }
}

// ── 会话池 ──────────────────────────────────────────────────────────────

/** 一次请求要用的上游会话三元组里的两个稳定成员（`x-deveco-request` 每请求新生成）。 */
interface DevecoSessionSlot {
  readonly sessionId: string
  readonly chatId: string
}

/** 会话池条目（`at` 是可写的时间戳：命中刷新「最近使用」）。 */
interface DevecoSessionEntry extends DevecoSessionSlot {
  at: number
}

// ── 适配器 ──────────────────────────────────────────────────────────────

/** 适配器选项（凭据解析 / 多账号取号由调用方注入，**适配器不直接读 ctx.credentials**）。 */
export interface DevecoAdapterOptions {
  /** 凭据 ref（原样透传，仅用于日志/调试；解析由 `resolveCredential` 负责）。 */
  readonly credentialRef?: unknown
  /**
   * 取当前可用账号的凭据（多账号轮换/取号的**唯一入口**）。
   *
   * 返回 `undefined` 表示「没有已登录账号」⇒ `stream()` 抛 `MISSING_CREDENTIAL`；
   * `listModels` / `resolveModel` 则回退兜底目录（**目录读取永不因没账号而抛错**）。
   *
   * ⚠️ `modelId` 必须由适配器传下来（`options.model`）并原样交给
   * `pool.getAvailableAccount(id, modelId ?? '')`：它是**模型级**限流过滤的判据。
   * 传空串会让池的 `modelRateLimits[modelId]` 过滤整体短路（`account-pool.ts` 的
   * `if (modelId.length === 0) return true`）⇒ 刚写下的配额标记下次选号看不到，
   * 该账号会立刻又被选中（GitHub #295 的第二处根因）。
   */
  readonly resolveCredential: (request: {
    readonly provider: string
    /** 本次推理的模型 id；**目录路径不传**（目录读取与模型无关，也不该因此消耗限流状态）。 */
    readonly modelId?: string
    readonly signal?: AbortSignal
  }) => Promise<DevecoCredential | undefined>
  /**
   * AUTH 类错误时的续期回调（刷新并落盘，**返回新凭据不是本回调的职责**）。
   *
   * ⚠️ 只在上游回认证类错误时调用**一次**；调用后适配器会**重新**走
   * `resolveCredential` 取号（续期与取号是两件事，合在一起会让多账号场景取到别的号）。
   */
  readonly refresh?: (request: {
    readonly provider: string
    readonly signal?: AbortSignal
  }) => Promise<void>
  /** 远端模型目录拉取（缺省时直接用 `DEVECO_FALLBACK_MODELS` 兜底目录）。 */
  readonly fetchRemoteCatalog?: DevecoCatalogFetcher
  /** 读附件字节（图片经 data URL 透传；缺省时带图的请求直接 `UNSUPPORTED_CONTENT`）。 */
  readonly readImage?: (ref: unknown) => Promise<{ data: Uint8Array, mediaType: string } | undefined>
  /** 账号池（只用于骨架的门控与黑名单过滤：目录可见性 / 供应商关闭 / 逐模型关闭；不参与取号）。 */
  readonly accountPool?: AccountPool
  readonly product?: DevecoProduct
  /** 告警出口（续期失败等**非致命**问题；不得影响推理）。 */
  readonly warn?: (message: string) => void
  /** 时钟（单测注入；默认 `Date.now`）。 */
  readonly now?: () => number
  /** 等待实现（单测注入假 sleep，避免真的等 12 s）。 */
  readonly sleep?: (ms: number) => Promise<void>
}

/** {@link DevecoAdapter.stream} 内部一次尝试的入参。 */
interface DevecoStreamAttempt {
  readonly credential: DevecoCredential
  readonly session: DevecoSessionSlot
  readonly payload: Record<string, unknown>
  readonly model: DevecoCatalogModel
  readonly maxTokens: number
  readonly thinkingEnabled: boolean
  readonly options: GenerateOptions
}

/**
 * DevEco Code 的 LLM 适配器。
 *
 * 覆写 `providerInfo` / `listModels` / `listAllModels` / `resolveModel` / `stream`；
 * 目录三件套委托共享骨架（`model-catalog.ts`），`stream` 读同一份目录缓存的原始字段。
 * `prepareCall` 沿用宿主默认实现（`{model: resolveModel(...), stream: (o) => this.stream(o)}`）——
 * 本适配器的模型元数据与 dispatch 不绑定「一代连接」，没有 qurwork 那种
 * 「设置改动后元数据与端点错配」的面。
 */
export class DevecoAdapter extends LlmAdapter {
  private readonly product: DevecoProduct
  /** 共享目录骨架（GUI 目录 / 门控 / 三态回填的唯一实现）。 */
  private readonly skeletonCatalog: ModelCatalog
  /**
   * 最近一次读到的**原始**目录（`parseDevecoCatalog` 的结果）。
   *
   * `stream()` 要的是骨架条目承载不了的原始字段（`thinking` / `toolCalls` /
   * `toolChoice` / `reasoningEfforts`），故原始形状留在适配器内部；它与骨架
   * 的 `loadCatalog` / `syncCatalog` **同源**（都由 {@link catalogFor} 落地），
   * 不是第二份目录读数。
   */
  private lastCatalog?: DevecoCatalog
  /** DSH 会话 id（或账号级单会话）→ 上游会话。 */
  private readonly sessions = new Map<string, DevecoSessionEntry>()
  /** 新建会话的串行链（**同进程内排队**，绝不并发新建）。 */
  private createChain: Promise<void> = Promise.resolve()
  /** 上次新建上游会话的时刻（毫秒）；用于最小间隔闸门。 */
  private lastSessionCreatedAt: number | undefined

  constructor(private readonly options: DevecoAdapterOptions) {
    super()
    this.product = options.product ?? DEVECO
    this.skeletonCatalog = createModelCatalog(
      /**
       * ⚠️ deps 里必须是**真实**账号池：骨架的逐模型黑名单过滤与「供应商整体
       * 关闭」都从它读（`?.` 遇到 undefined 会静默 no-op ⇒ 用户关了模型照样
       * 可选、关了供应商也不生效，且零报错零日志 —— Gitee IKP8OF 的形态）。
       *
       * 本字段保持**可选**只是为了单测 / headless 场景（此时
       * `providerCatalogVisible` 的既有语义是「视为可见」）；**接线层保证传池**：
       * 生产实例由 `src/index.ts` 的 deveco 接线按真实账号池构造。
       */
      options.accountPool === undefined ? {} : { accountPool: options.accountPool },
      {
        product: this.product,
        // 目录只有一份来源：与 `stream()` 共用 `catalogFor()` 的「拉取 + 解析 + 缓存」。
        loadCatalog: () => this.loadCatalogEntries(),
        syncCatalog: () => this.syncCatalogEntries(),
        // 目录外的模型 id 保守报「仅文本」（与迁移前一致：未知模型不编窗口 / 档位）。
        unknownModelInputModalities: () => ['text'],
      },
    )
  }

  override providerInfo(provider: string): LlmProviderInfo {
    const id = typeof provider === 'string' && provider.length > 0 ? provider : this.product.id
    // 显示名取产品常量（**不写字面量**）：它同时是账号默认昵称与错误文案的来源。
    return { id, name: this.product.displayName }
  }

  /**
   * 暴露列表**委托共享骨架**（`model-catalog.ts`）。
   *
   * 骨架负责三条门控，本文件**不再手写**（各写一份必然漂移）：
   * - `providerCatalogVisible`：没有已登录账号 ⇒ 返回 `[]`（**不抛错**）；
   * - `providerClosedFor`：用户整体关闭供应商 ⇒ 返回 `[]`（覆盖「关闭之后
   *   目录才变长」的新 id —— 只按黑名单过滤会漏掉它们，Gitee IKP8OF）；
   * - `disabledModelsFor`：逐模型黑名单过滤。
   *
   * ⚠️ 目录只有一处来源：骨架的 `loadCatalog` 与 `stream()` 共用
   * {@link catalogFor} 那一份「拉取 + 解析 + 缓存」读数，不出现第二份目录。
   */
  override async listModels(_provider: string): Promise<readonly LlmModelInfo[]> {
    return await this.skeletonCatalog.listModels(_provider)
  }

  /**
   * 同步全量目录（Jet Hub 设置页的模型开关用它渲染**可开关的**模型）。
   *
   * 契约要求**同步**（`ModelCatalogSource.listAllModels` 是必需同步成员，
   * 设置页渲染路径同步调用它；改成 async 会得到 `all is not iterable`）。
   *
   * ## 「全量」的边界
   *
   * = **服务端暴露列表**（`devecoExposedModels`）的全量，**不套用户黑名单**
   * （用户要能看到被关掉的模型并重新打开）。⚠️ 刻意**不**把服务端
   * `task_default_model_map.blacklist` 里的 id 列出来：那是服务端的暴露/合规
   * 名单，列出来用户也无法启用（`stream()` 的前置白名单会拒、`resolveModel`
   * 也不给元数据），只会变成一个按了没反应的开关。
   *
   * 冷缓存（还没读过远端目录）⇒ 回退 `DEVECO_FALLBACK_MODELS` 的 id/name，
   * **不得返回空数组**：设置页按 `total > 0 && disabled === total` 判「已关闭」，
   * 空数组会把整个 provider 误显示成关闭（`aggregate` 的既有缺陷史）。
   */
  listAllModels(): readonly { id: string, name: string }[] {
    return this.skeletonCatalog.listAllModels()
  }

  /**
   * 解析单个模型的元数据（**先取骨架解析结果**）。
   *
   * 窗口 / 输出上限 / 模态 / 思考档位 / 默认输出上限的**权威来源仍是远端目录**：
   * 骨架的 `loadCatalog` 回调喂给它的就是同一份 `parseDevecoCatalog` 结果，
   * 故这里不需要、也**不得**再编一份。
   *
   * ⚠️ 骨架**不编窗口**：目录缺 `context_window` ⇒ 条目不声明 `contextWindow`
   * ⇒ 解析结果里没有 `context`（写 0 会让宿主抛 `INVALID_MODEL_CONTEXT`，
   * 编一个假窗口会让自动压缩阈值失去分母）。
   * ⚠️ 未知模型 id **不抛错**（宿主契约：exact-route 解析独立于目录、不校验路由）；
   * 骨架按 `unknownModelInputModalities` 报「仅文本」，与迁移前一致。
   */
  override async resolveModel(
    provider: string,
    model: string,
    _signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfo> {
    const providerId = typeof provider === 'string' && provider.length > 0 ? provider : this.product.id
    const id = model.trim().length > 0 ? model.trim() : model
    return await this.skeletonCatalog.resolveModel(providerId, id)
  }

  /**
   * 骨架 `loadCatalog`：把「远端目录 ?? 兜底目录」投影成骨架条目。
   *
   * ⚠️ 只做 `devecoExposedModels`（服务端暴露列表）；用户黑名单由骨架过滤。
   */
  private async loadCatalogEntries(): Promise<readonly CatalogEntry[]> {
    const catalog = await this.catalog()
    return devecoExposedModels(catalog).map((model) => this.toCatalogEntry(model))
  }

  /**
   * 骨架 `syncCatalog`：**同步**全量视图（`listAllModels()` 用）。
   *
   * 优先用最近一次读到的原始目录（可能来自 `listModels` / `resolveModel` /
   * `stream()` 任一路径），否则回退兜底表 —— 纯内存读，零网络。
   */
  private syncCatalogEntries(): readonly CatalogEntry[] {
    const catalog = this.lastCatalog ?? fallbackDevecoCatalog()
    return devecoExposedModels(catalog).map((model) => this.toCatalogEntry(model))
  }

  /**
   * 私有目录形状 → 骨架条目（**唯一**投影点）。
   *
   * 三态纪律在这里落实：目录缺字段 ⇒ 省略对应字段（`contextWindow` / `maxTokens`
   * / `reasoning`），绝不填 0 或编档位。
   */
  private toCatalogEntry(model: DevecoCatalogModel): CatalogEntry {
    const reasoning = devecoReasoningInfo(model)
    return {
      id: model.id,
      // 上游没有独立展示名（目录里的 `model_id` 既是 id 也是人类可读名）。
      name: model.id,
      /**
       * ⚠️ 类型桥：骨架的 `CatalogEntry.inputModalities` 只列 `text` / `image`，
       * 而本渠道按目录**如实**声明第三个模态 `video`（模块头的 merge-extensible
       * 扩展正是为此声明的）。骨架运行期是**原样透传**该数组，故这里只做一次
       * 类型断言、不改数据；摊平成 `text`/`image` 属于静默改写上游声明。
       */
      inputModalities: devecoInputModalities(model) as unknown as CatalogEntry['inputModalities'],
      ...model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow },
      ...model.maxOutputTokens === undefined ? {} : { maxTokens: model.maxOutputTokens },
      ...reasoning === undefined ? {} : { reasoning },
    }
  }

  /** 取一份目录（远端成功用远端，否则兜底表；**永不抛错**）。 */
  private async catalog(signal?: AbortSignal): Promise<DevecoCatalog> {
    return await this.catalogFor(await this.tryResolveCredential(this.product.id, signal), signal)
  }

  /**
   * 「拉取 + 解析 + 缓存」的**唯一**私有入口 —— 骨架的 `loadCatalog` 与 `stream()`
   * 都经过它（本文件里不存在第二份目录读数，也不会因此多打一次上游）。
   *
   * ⚠️ 推理路径必须走这个重载（而不是再调一次 {@link catalog}）：多账号池的
   * `resolveCredential` 可能带「取下一个可用号」的副作用，一次 `stream()` 里调两次
   * 会让**目录来自 A 号、推理走 B 号**（窗口/模态可能不同，且 A 号被无谓地消耗一次）。
   *
   * 读到（或回退到）的原始目录会记在 {@link lastCatalog}，供同步视图
   * `listAllModels()` 在不重复拉取的前提下使用。
   */
  private async catalogFor(
    credential: DevecoCredential | undefined,
    signal?: AbortSignal,
  ): Promise<DevecoCatalog> {
    const catalog = credential === undefined
      ? fallbackDevecoCatalog()
      : await loadDevecoCatalog(
        this.options.fetchRemoteCatalog,
        credential,
        DEVECO_CATALOG_TTL_MS,
        signal,
      ) ?? fallbackDevecoCatalog()
    this.lastCatalog = catalog
    return catalog
  }

  /** 取凭据但**不抛错**（目录路径用：没账号也要能返回兜底目录）。 */
  private async tryResolveCredential(
    provider: string,
    signal?: AbortSignal,
    modelId?: string,
  ): Promise<DevecoCredential | undefined> {
    try {
      return await this.options.resolveCredential({
        provider,
        ...modelId === undefined ? {} : { modelId },
        ...signal === undefined ? {} : { signal },
      })
    } catch {
      return undefined
    }
  }

  /**
   * 取凭据，缺失即抛 `MISSING_CREDENTIAL`（推理路径用）。
   *
   * ⚠️ `modelId` **必须**是本次请求的模型：它决定池按 `modelRateLimits[modelId]`
   * 过滤候选（见 {@link DevecoAdapterOptions.resolveCredential}）。AUTH 之后重新
   * 取号也一样传 —— 中途可能已有别的并发请求写下了该模型的限流标记。
   */
  private async requireCredential(
    provider: string,
    signal?: AbortSignal,
    modelId?: string,
  ): Promise<DevecoCredential> {
    let credential: DevecoCredential | undefined
    try {
      credential = await this.options.resolveCredential({
        provider,
        ...modelId === undefined ? {} : { modelId },
        ...signal === undefined ? {} : { signal },
      })
    } catch (error) {
      if (signal?.aborted === true || isAbortLike(error, signal)) throw error
      throw new LlmError(
        `deveco: 读取账号凭据失败（${errorMessage(error)}）`,
        'MISSING_CREDENTIAL',
      )
    }
    if (credential === undefined) {
      throw new LlmError(
        'deveco: 没有可用账号。请在 Jet Hub 的 DevEco 面板完成华为账号登录'
        + '（浏览器授权，回调落在本机 127.0.0.1）。',
        'MISSING_CREDENTIAL',
      )
    }
    return credential
  }

  /**
   * 流式对话（**唯一必需方法**）。
   *
   * 顺序刻意如下（每步都有实测依据）：
   *
   * 1. 取凭据（没账号 ⇒ `MISSING_CREDENTIAL`）；
   * 2. 读目录并**前置校验模型白名单**（未知模型上游回 200+`InvalidModel`，事后报错
   *    既没有可选列表、也浪费一次新会话额度）；
   * 3. 图片模态准入（非多模态模型带图，上游会**整条请求**拒掉）；
   * 4. 从会话池取上游 `Session-Id` / `Chat-Id`（见模块头「生死线 1」）；
   * 5. 构造请求体（`deveco-messages.ts`），决定是否开结构化思考；
   * 6. 发请求 → 消费 SSE；AUTH 类错误刷新一次后重试（**只在还没发出任何 chunk 时**）；
   * 7. `QuotaExhausted`（账号 free quota 用尽，GitHub #295）⇒ 写 `modelRateLimits`
   *    并**换号**重试（同样只在还没发出任何 chunk 时）。
   *
   * ## 两型 `QUOTA_EXCEEDED` 的动作必须分开（不能合流）
   *
   * | 上游 type | 写 modelRateLimits | 换号 | 说明 |
   * |---|---|---|---|
   * | `UserSessionLimitExceeded` | **不写** | **不换** | 新建会话闸；换号救不了该闸（§3/§4） |
   * | `QuotaExhausted` | **写**（account+model） | **换** | 账号 free quota 用尽（§4）；只在 !delivered 时 |
   *
   * 区分靠 `LlmError.cause` 上 `DevecoQuotaExhaustedError` 这个结构化标记
   *（见 `isDevecoQuotaExhausted` / `devecoQuotaResetAtOf`），**不靠 message 正则**。
   *
   * ## 换号的边界（逐条都有实测依据）
   *
   * - `tried` 是**本轮已试过的账号 id 集合**（跨迭代保留，只增不减）：传给
   *   `pool.getAvailableAccount(id, model, tried)` 做排除，池里没有未试过的号就
   *   立刻抛「所有账号额度已用尽」—— **绝不无限循环**。每号最多试一次。
   * - 每次换号后**重新 `acquireSession`**：`Session-Id` 的闸按账号算，且会话键
   *   现在含账号身份（见 {@link acquireSession}）⇒ 不会拿 A 号的 `Session-Id`
   *   配 B 号的 token。
   * - `updateModelRateLimit` 的写盘失败**绝不掐断换号**（先记账、再换号；记账
   *   失败只 warn）：记账是「下次别选它」，换号是「本次还能不能成」。
   * - 已 yield 任何 chunk 之后出错 ⇒ **不换号、不重放**（同 AUTH 的 `delivered` 纪律）。
   */
  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const provider = typeof options.provider === 'string' && options.provider.length > 0
      ? options.provider
      : this.product.id
    const requestedModel = options.model.trim()
    // ⚠️ 初次取号就必须把模型传下去：模型级限流（modelRateLimits）是「账号×模型」的；
    //    `pool.getAvailableAccount(id, '')` 会让过滤短路 ⇒ 被标记的号又被选回来。
    let credential = await this.requireCredential(provider, options.signal, requestedModel)

    // 复用**同一份**凭据取目录（见 `catalogFor` 的说明：不能重新取号）。
    const catalog = await this.catalogFor(credential, options.signal)
    const exposed = devecoExposedModels(catalog)
    const entry = exposed.find((candidate) => candidate.id === requestedModel)
    if (entry === undefined) {
      const available = exposed.map((candidate) => candidate.id)
      throw new LlmError(
        `deveco: 模型 "${options.model}" 不在当前可用目录里`
        + `（可选：${available.length > 0 ? available.join('、') : '无'}）。`
        + '请检查模型 id 拼写，或在 Jet Hub 的 DevEco 面板刷新模型目录后再选。',
        'INVALID_REQUEST',
      )
    }

    const imageUrls = await this.resolveImages(entry, options)
    const messages = buildDevecoMessages(
      options.messages as readonly { role: string, content: unknown }[],
      imageUrls,
    )
    // ⚠️ `let`：换号（QuotaExhausted）与 AUTH 重取号后都必须重新取会话（见 catch）。
    let session = await this.acquireSession(credential, options.sessionId)
    // ⚠️ 预算夹取在这里先算一次：思考开关的判据是「本次真实输出预算 ≥ 512」，
    // 用未夹取的请求值判会误开思考（用户给 100000 而目录想 32000 时，夹取后仍 ≥512，
    // 这个方向无害；真正有害的是反过来：用户给 200 却因为目录上限大而误判）。
    const maxTokens = clampDevecoMaxTokens(options.maxTokens, entry.maxOutputTokens)
    /**
     * 是否主动开**结构化思考**。
     *
     * 【实测】传 `thinking:{type:'enabled'}` ⇒ 推理进 `delta.reasoning_content`、
     * `content` 只出正文、流里**没有** `</think>`；不传 ⇒ 推理被裸写进 `content`
     * （GLM-5.3 实测 1298 字符内心独白直接当正文）。但思考**同样计入
     * `completion_tokens`**：【实测】max_tokens=16 时复现 `finish=length` + 正文空
     * ⇒ 小预算请求（标题/压缩）必须不传，否则「想了很久、一个字没回」。
     */
    const thinkingEnabled = entry.thinking === true && maxTokens >= DEVECO_MIN_THINKING_MAX_TOKENS
    const payload = buildDevecoPayload({
      model: entry.id,
      messages,
      ...options.system !== undefined ? { system: options.system } : {},
      ...options.tools !== undefined ? { tools: options.tools } : {},
      ...options.reasoningEffort !== undefined
        ? { reasoningEffort: String(options.reasoningEffort) }
        : {},
      ...options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens },
      catalogModel: entry,
      thinking: thinkingEnabled,
    })

    let refreshed = false
    /**
     * 本轮请求**已试过的账号 id**（`tried`）—— 换号时传给
     * `pool.getAvailableAccount(…, tried)` 排除。
     *
     * ⚠️ 必须**跨迭代保留、只增不减**：每次迭代新建会让池在两个号之间来回
     * 无限循环（qoder 踩过）；换到的下一号马上 `add`，否则池可能把它再给一次。
     */
    const tried = new Set<string>()
    /**
     * 当前凭据对应的账号 id（写 `modelRateLimits` 用）。
     *
     * `resolveCredential` 只返回凭据、不带 id ⇒ 初次用
     * `pool.findAccountIdByCredential(id, credential.access_token)` 反查
     * （非 codearts 的 provider 比对 `access_token`，本渠道凭据字段名正因此
     * 必须是 `access_token`，见 `deveco.ts` 的 `DevecoCredential` 头注）。
     * 换号时直接用 `next.entry.id`（**比再反查更可靠**：那正是池刚交给我们的号）。
     * 反查为空（例如回退到默认单凭据 ref / 账号被停用）⇒ 不知道记给谁，
     * 这一轮**只换号、不记账**（见下方）。
     */
    let currentAccountId = ''
    if (this.options.accountPool !== undefined) {
      try {
        currentAccountId = await this.options.accountPool.findAccountIdByCredential(
          this.product.id, credential.access_token,
        )
      } catch { /* 反查失败不影响请求：只是这一轮不能写限流标记 */ }
    }
    if (currentAccountId.length > 0) tried.add(currentAccountId)
    /**
     * 本轮见过的 `QuotaExhausted` 重置时刻（取**最早**的那个给「全池耗尽」的
     * 错误用：所有账号都满额时，最早解禁的号决定用户何时该再试）。
     */
    let earliestQuotaResetAtMs: number | undefined
    for (;;) {
      let delivered = false
      try {
        for await (const chunk of this.streamAttempt({
          credential,
          session,
          payload,
          model: entry,
          maxTokens,
          thinkingEnabled,
          options,
        })) {
          delivered = true
          yield chunk
        }
        return
      } catch (error) {
        if (options.signal?.aborted === true || isAbortLike(error, options.signal)) throw error
        const code = error instanceof LlmError ? error.failure?.code : undefined
        // ⚠️ 只在**还没发出任何 chunk** 时重试：已经流出去的内容不能重放，
        // 重试会造成「同一段回答出现两遍 + 工具调用可能被执行两次」。
        if (code === 'AUTH' && !refreshed && !delivered && this.options.refresh !== undefined) {
          refreshed = true
          try {
            await this.options.refresh({
              provider,
              ...options.signal === undefined ? {} : { signal: options.signal },
            })
          } catch (refreshError) {
            // 续期失败**不吞掉原始 AUTH 错误**：用户需要看到「凭据失效」这个事实。
            this.options.warn?.(`[deveco] 凭据续期失败，保留原始认证错误：${errorMessage(refreshError)}`)
            throw error
          }
          try {
            credential = await this.requireCredential(provider, options.signal, requestedModel)
            // ⚠️ AUTH 重取号可能拿到**另一个**账号（resolveCredential 是池的
            //    「下一个可用号」）⇒ 会话必须跟着走（键含账号身份，见 acquireSession）。
            session = await this.acquireSession(credential, options.sessionId)
            /**
             * ⚠️ 顺手把 `currentAccountId` 也对齐到新凭据（同初始取号的反查）。
             * 不对齐的后果：之后真撞 `QuotaExhausted` 会把标记记到**旧账号**头上
             * （错账），且 `tried` 漏掉新号 ⇒ 池可能把新号再给一次。
             * 反查为空 ⇒ 清空（不能留着旧 id 继续用错账）；这一轮就不记账。
             */
            currentAccountId = ''
            if (this.options.accountPool !== undefined) {
              try {
                currentAccountId = await this.options.accountPool.findAccountIdByCredential(
                  this.product.id, credential.access_token,
                )
              } catch { /* 反查失败不影响请求：只是这一轮不能写限流标记 */ }
            }
            if (currentAccountId.length > 0) tried.add(currentAccountId)
          } catch {
            throw error
          }
          continue
        }
        /**
         * `QuotaExhausted`（账号 free quota 用尽）：与 `UserSessionLimitExceeded`
         * 同码 `QUOTA_EXCEEDED`，但**要写标记 + 换号**。只认结构化 cause，
         * 绝不让 `UserSessionLimitExceeded` 落进这一段（它的 `cause` 是 undefined）。
         */
        const quotaResetAtMs = devecoQuotaResetAtOf(error)
        if (quotaResetAtMs !== undefined) {
          if (earliestQuotaResetAtMs === undefined || quotaResetAtMs < earliestQuotaResetAtMs) {
            earliestQuotaResetAtMs = quotaResetAtMs
          }
          if (currentAccountId.length > 0 && this.options.accountPool !== undefined) {
            /**
             * ⚠️ 用 **`requestedModel`（已 trim）**而不是原始 `options.model`：
             * `updateModelRateLimit` 落库前会 trim，而 `getAvailableAccount` 的
             * `modelRateLimits[modelId]` 过滤是**精确匹配** ⇒ 带空格的模型 id
             * 会写出一个永不命中的键（`account-pool.ts` 的脏键事故同型）。
             */
            try {
              await this.options.accountPool.updateModelRateLimit(
                currentAccountId, requestedModel, quotaResetAtMs,
              )
            } catch (markError) {
              // 记账失败**绝不能掐断换号**（accio 对抗审计 P2-1 同型）。
              this.options.warn?.(
                `[deveco] 写入限流标记失败（账号 ${currentAccountId} / 模型 ${requestedModel}），`
                + `仍继续换号：${errorMessage(markError)}`,
              )
            }
          }
          /**
           * ⚠️ 只有**还没 yield 任何 chunk** 才换号重试：已流出去的内容不能重放
           *（会造成「同一段回答出现两遍 + 工具调用可能被执行两次」）。
           * 此时只记下标记（若账号 id 可知），原错误照常上抛。
           */
          if (!delivered && this.options.accountPool !== undefined) {
            // 先把自己（本轮刚失败的那个号）放进排除集，再去池里取下一号。
            if (currentAccountId.length > 0) tried.add(currentAccountId)
            let next: { entry: { id: string }, credential: DevecoCredential } | null = null
            try {
              next = await this.options.accountPool.getAvailableAccount<DevecoCredential>(
                this.product.id, requestedModel, tried,
              )
            } catch (poolError) {
              // 池读盘失败 ⇒ 降级为「无下一号」，保留 QUOTA_EXCEEDED 语义（别冒裸 Error）。
              this.options.warn?.(`[deveco] 从账号池取下一个账号失败：${errorMessage(poolError)}`)
              next = null
            }
            /**
             * 终止判据（防无限循环）：
             * ① 池说没有候选（所有未试账号都受限/停用/不存在）；
             * ② 池返回的 id 已在 `tried` 里（池没尊重 exclude 的坏实现）；
             * ③ `currentAccountId` 未知时，池把**同一份凭据**又递回来（它没被
             *    限流标记过滤掉，因为这一轮根本没法记账）。
             */
            if (next === null
              || tried.has(next.entry.id)
              || (currentAccountId.length === 0
                && next.credential.access_token === credential.access_token)) {
              throw this.quotaExhaustedError(earliestQuotaResetAtMs)
            }
            tried.add(next.entry.id)
            currentAccountId = next.entry.id
            credential = next.credential
            // ⚠️ 会话与账号绑定：必须重新取（键含账号身份，不会复用旧号的 Session-Id）。
            session = await this.acquireSession(credential, options.sessionId)
            continue
          }
        }
        throw error
      }
    }
  }

  /** 单次尝试：发请求 + 消费 SSE（重试由 {@link stream} 负责）。 */
  private async *streamAttempt(attempt: DevecoStreamAttempt): AsyncIterable<StreamChunk> {
    const { credential, session, payload, model, maxTokens, thinkingEnabled, options } = attempt
    // `x-deveco-request` **每请求新生成**（实测它不参与限流；会话与消息是两个维度）。
    const headers = devecoHeaders(credential, {
      sessionId: session.sessionId,
      chatId: session.chatId,
      messageId: devecoMessageId(),
    }, this.product)
    let response: Response
    try {
      response = await fetch(devecoChatUrl(this.product), {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        ...options.signal === undefined ? {} : { signal: options.signal },
      })
    } catch (error) {
      if (options.signal?.aborted === true || isAbortLike(error, options.signal)) throw error
      throw new LlmError(
        `deveco: 请求上游失败（${errorMessage(error)}）`,
        'TRANSPORT',
        { ...error instanceof Error ? { cause: error } : {} },
      )
    }
    const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
    /**
     * 错误形态 A/B 的入口：**HTTP 状态码 + `application/json`**。
     *
     * ⚠️ 上游的失败几乎都用「200 + 流内 error」表达（形态 C），而形态 A/B 是
     * 「真的走了 HTTP 错误 / 回了裸 JSON 错误体」——这两类必须在这里就分流，
     * 否则会把一段 JSON 当 SSE 解析（表现为「没有任何报错就结束」）。
     */
    if (!response.ok || contentType.includes('application/json')) {
      const text = await response.text().catch(() => '')
      throw this.upstreamError(text, response.status)
    }
    if (response.body === null) {
      throw new LlmError('deveco: 上游返回了空响应体', 'EMPTY_RESPONSE', { status: response.status })
    }
    yield* this.consumeSse(model, maxTokens, thinkingEnabled, response, options)
  }

  /**
   * 消费一帧帧 SSE 并产出 `StreamChunk`。
   *
   * 逐帧规则（【实测】，与标准 OpenAI SSE 的四处差异都在这里落实）：
   * - 帧前有 `id: N` 行、可能有 `event:` 行 ⇒ **只认 `data:` 行**（`event: error` 除外）；
   * - 每帧都带 `usage` ⇒ **只取末帧**（累加会翻倍）；
   * - 空 `data:` 帧（限流场景出现过）⇒ 跳过，否则 JSON 解析炸；
   * - `[DONE]` 才是正常收尾 ⇒ 没见到它就是传输中断，必须报错。
   */
  private async *consumeSse(
    model: DevecoCatalogModel,
    maxTokens: number,
    thinkingEnabled: boolean,
    response: Response,
    options: GenerateOptions,
  ): AsyncIterable<StreamChunk> {
    const body = response.body
    if (body === null) throw new LlmError('deveco: 上游返回了空响应体', 'EMPTY_RESPONSE')
    const reader = body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let rawSnippet = ''
    let pendingEvent: string | undefined
    let sawDataFrame = false
    let sawDone = false
    let upstreamFinish: string | undefined
    let lastUsage: TokenUsage | undefined
    let firstTokenReceived = false
    let nextIndex = 0
    let blockCount = 0
    const textBlock = { index: -1, text: '' }
    const reasoningBlock = { index: -1, text: '' }
    /** 纯空白思考抑制器（共享件）：整块空白就一个 chunk 都不发，避免落成空 Think 块。 */
    const reasoningSuppressor = createBlankReasoningSuppressor()
    /**
     * 正文出口的 DSML 标记归一化器（共享件 `sse.ts`）。
     *
     * ⚠️ **整个流共用一个实例**（它跨帧持有待定缓冲）：标记会被上游切成任意
     * 片段（`<｜` + `｜DSML｜` + `｜invoke…`），每帧新建会把半截模式直接放出去，
     * 反而比不归一化更糟。流正常收尾时必须 `flush()`（尾部可能构成标记前缀，
     * 扣住的字符不发就会丢）。
     */
    const dsmlFix = createDsmlMarkerNormalizer()
    /** 工具块：上游按 `index` 累积参数**字符串**（本层不 parse）。 */
    const toolCalls = new Map<number, {
      index: number
      callId: string
      name?: string
      args: string
      announced: boolean
    }>()
    const toolOrder: number[] = []
    /** 未启用结构化思考时的正文缓冲（见 {@link flushTextBuffer} 的理由）。 */
    let textBuffer = ''
    let textMode: 'buffering' | 'passthrough' = thinkingEnabled ? 'passthrough' : 'buffering'

    /**
     * 正文出口（**本文件唯一**的 `text-delta` 发射点）。
     *
     * ⚠️ DSML 标记归一化在这里做：上游模型偶尔把协议标记写成双竖线
     * `<｜｜DSML｜｜invoke …>`（宿主解析器不认 ⇒ 工具调用整段当正文显示）。
     * 归一化**必须在块累积之前**——`textBlock.text` 是 `block-end` 的权威文本，
     * 先累积未清洗的标记会让坏标记随 `block-end` 落盘。
     */
    function* emitText(delta: string): Generator<StreamChunk> {
      const fixed = dsmlFix.push(delta)
      if (fixed.length === 0) return
      if (textBlock.index < 0) {
        textBlock.index = nextIndex++
        yield { type: 'block-start', index: textBlock.index, blockType: 'text' }
      }
      textBlock.text += fixed
      yield { type: 'text-delta', index: textBlock.index, text: fixed }
    }

    function* emitReasoning(delta: string): Generator<StreamChunk> {
      if (delta.length === 0) return
      const emit = reasoningSuppressor.feed(delta)
      if (emit === undefined) return
      if (reasoningBlock.index < 0) {
        reasoningBlock.index = nextIndex++
        yield { type: 'block-start', index: reasoningBlock.index, blockType: 'reasoning' }
      }
      reasoningBlock.text = reasoningSuppressor.text()
      yield { type: 'reasoning-delta', index: reasoningBlock.index, text: emit }
    }

    /**
     * 放行未启用结构化思考时缓冲的正文。
     *
     * ## 为什么要缓冲（而不是逐帧直发）
     *
     * 【实测】不传 `thinking` 时，模型把内心推理裸写进 `content`，末尾用 `</think>`
     * 闭合。标签**必然跨帧**到达（上游可切成任意片段），逐帧探测必然漏判；
     * 而一旦漏判，推理已经作为**正文**流给用户了 —— 收尾的 `block-end` 只能修
     * 落盘的块内容，收不回已经显示的那段。
     *
     * ⇒ 该形态下把正文攒起来，见到闭合标签再一次性切分（`splitDevecoThinking`），
     * 之后转入直通模式。代价是**仅小预算/非思考模型请求**多一次缓冲延迟 ——
     * 那条路径本来就是标题/压缩这类非用户可见的短请求。
     */
    function* flushTextBuffer(): Generator<StreamChunk> {
      const buffered = textBuffer
      textBuffer = ''
      if (buffered.length === 0) return
      const split = splitDevecoThinking(buffered)
      if (split.hasTag) {
        if (split.reasoning.length > 0) yield* emitReasoning(split.reasoning)
        if (split.text.length > 0) yield* emitText(split.text)
        return
      }
      // 无标签：整段正文，**零修剪**（不改变上游原文）。
      yield* emitText(buffered)
    }

    function* onTextDelta(delta: string): Generator<StreamChunk> {
      if (delta.length === 0) return
      if (textMode === 'passthrough') {
        yield* emitText(delta)
        return
      }
      textBuffer += delta
      if (!textBuffer.includes('</think>')) return
      textMode = 'passthrough'
      yield* flushTextBuffer()
    }

    function* onToolCallDeltas(calls: readonly unknown[]): Generator<StreamChunk> {
      for (const raw of calls) {
        if (typeof raw !== 'object' || raw === null) continue
        const call = raw as DevecoToolCallDelta
        const wireIndex = typeof call.index === 'number' && Number.isInteger(call.index) && call.index >= 0
          ? call.index
          : 0
        let state = toolCalls.get(wireIndex)
        if (state === undefined) {
          // ⚠️ 块序号与 wire index **分离**：wire index 是上游的数组下标，
          // 块序号必须与 text/reasoning 块共用同一个递增空间。
          state = { index: nextIndex++, callId: `call_${wireIndex}`, args: '', announced: false }
          toolCalls.set(wireIndex, state)
        }
        if (typeof call.id === 'string' && call.id.length > 0) state.callId = call.id
        // 只允许**非空**名字覆盖：后续分片带空串会把已解析的工具名清成 `unknown tool ""`。
        if (typeof call.function?.name === 'string' && call.function.name.length > 0) {
          state.name = collapseRepeatedToolName(call.function.name)
        }
        const fragment = typeof call.function?.arguments === 'string' ? call.function.arguments : ''
        state.args += fragment
        if (!state.announced) {
          // 名字可用之前**一个 chunk 都不发**（否则宿主会为它建一个空名字块，
          // 该坏块会被持久化并让后续会话 400 —— openai-compat 的既有教训）。
          if (!hasUsableToolName(state.name)) continue
          state.announced = true
          toolOrder.push(state.index)
          yield { type: 'block-start', index: state.index, blockType: 'tool-call' }
          yield {
            type: 'tool-call-delta',
            index: state.index,
            id: ToolCallId(state.callId),
            name: state.name,
            argumentsDelta: state.args,
          }
          continue
        }
        yield {
          type: 'tool-call-delta',
          index: state.index,
          id: ToolCallId(state.callId),
          ...state.name === undefined ? {} : { name: state.name },
          argumentsDelta: fragment,
        }
      }
    }

    try {
      for (;;) {
        options.signal?.throwIfAborted()
        let result: { done: boolean, value: Uint8Array | undefined }
        try {
          result = await readWithIdleTimeout(
            reader,
            firstTokenReceived ? DEVECO_CHUNK_TIMEOUT_MS : DEVECO_FIRST_TOKEN_TIMEOUT_MS,
            'deveco',
            options.signal,
            firstTokenReceived ? 'chunk' : 'first-token',
          )
        } catch (error) {
          if (options.signal?.aborted === true || isAbortLike(error, options.signal)) throw error
          if (error instanceof LlmError) throw error
          throw new LlmError(
            `deveco: 读取事件流失败（${errorMessage(error)}）`,
            'TRANSPORT',
            { ...error instanceof Error ? { cause: error } : {} },
          )
        }
        if (result.done) break
        firstTokenReceived = true
        const decoded = decoder.decode(result.value, { stream: true })
        if (rawSnippet.length < RAW_SNIPPET_LIMIT) {
          rawSnippet = (rawSnippet + decoded).slice(0, RAW_SNIPPET_LIMIT)
        }
        buffer += decoded
        for (;;) {
          const newline = buffer.indexOf('\n')
          if (newline < 0) break
          const line = buffer.slice(0, newline).replace(/\r$/u, '').trim()
          buffer = buffer.slice(newline + 1)
          if (line.length === 0) {
            // 空行 = SSE 的**帧边界**：`event:` 行只对紧随其后的 `data:` 行生效。
            // 上一帧只有 `event: error` 而没有 `data:`（上游半途断流）时，
            // 不在这里清掉的话它会「串」到下一帧上，把一个正常帧按 error 事件解析。
            pendingEvent = undefined
            continue
          }
          if (line.startsWith(':')) continue
          if (line.startsWith('event:')) {
            pendingEvent = line.slice('event:'.length).trim()
            continue
          }
          // ⚠️ `id: N` 是上游每帧前的自增序号（实测），**必须忽略**；
          // 其余未知字段行一律忽略，绝不因为「行首不是 data:」就当作帧结束。
          if (!line.startsWith('data:')) continue
          const payloadText = line.slice('data:'.length).trim()
          const event = pendingEvent
          pendingEvent = undefined
          sawDataFrame = true
          // 空 `data:` 帧：实测在限流场景出现过，直接跳过（否则 JSON.parse 炸）。
          if (payloadText.length === 0) continue
          if (payloadText === '[DONE]') {
            sawDone = true
            break
          }
          let data: Record<string, unknown>
          try {
            data = JSON.parse(payloadText) as Record<string, unknown>
          } catch {
            // 半截 JSON 只可能是连接被掐断；交给收尾的「未见 [DONE]」判定报错。
            continue
          }
          const frameError = devecoFrameError(data, event, response.status)
          if (frameError !== undefined) throw this.upstreamErrorFromFrame(frameError, response.status)
          const choices = Array.isArray(data.choices) ? data.choices as DevecoFrameChoice[] : []
          const choice = choices[0]
          if (typeof choice?.finish_reason === 'string') upstreamFinish = choice.finish_reason
          const delta = choice?.delta
          if (typeof delta?.content === 'string') yield* onTextDelta(delta.content)
          if (typeof delta?.reasoning_content === 'string') yield* emitReasoning(delta.reasoning_content)
          if (Array.isArray(delta?.tool_calls)) yield* onToolCallDeltas(delta.tool_calls)
          // usage：**末帧覆盖**（上游每帧都带；累加会翻倍）。
          if (data.usage !== undefined) {
            const usage = readDevecoUsage(data.usage)
            if (usage !== undefined) lastUsage = usage
          }
        }
        if (sawDone) break
      }
    } finally {
      reader.releaseLock()
    }

    // ── 流完整性 ────────────────────────────────────────────────────────
    // 「一个 data: 帧都没有」不是「SSE 没发完」，而是「响应根本不是 SSE」
    // （网关/WAF 直接回了一段 HTML/JSON）⇒ 必须带上原文片段，否则用户只看到一次
    // 没有原因的失败。
    if (!sawDataFrame) {
      const snippet = rawSnippet.trim()
      throw new LlmError(
        `deveco: 上游未返回事件流（没有任何 data: 帧）${snippet.length === 0 ? '' : `，原文片段：${snippet}`}`,
        'SERVER',
      )
    }
    if (!sawDone) {
      throw new LlmError(
        'deveco: 事件流在 [DONE] 之前结束（传输中断，响应不完整）——'
        + '请重试；若反复出现，检查本机到 cn.devecostudio.huawei.com 的网络。',
        'TRANSPORT',
      )
    }

    // ── 收尾：按需放行缓冲正文 ──────────────────────────────────────────
    // 未启用结构化思考且至死没有 `</think>` ⇒ 整段就是正文（宁可不剥，也不丢内容）。
    if (textMode === 'buffering') yield* flushTextBuffer()

    /**
     * DSML 待定尾巴：归一化器会把「可能构成坏标记前缀」的最后几个字符扣住
     * （`<｜` / `DSML｜` 等），流正常结束必须 `flush()` 下发，否则尾部字符丢失。
     * 这段也是正文 ⇒ 补一个 `text-delta` 并计入块文本（`block-end` 是权威覆盖）。
     */
    const dsmlTail = dsmlFix.flush()
    if (dsmlTail.length > 0) {
      if (textBlock.index < 0) {
        textBlock.index = nextIndex++
        yield { type: 'block-start', index: textBlock.index, blockType: 'text' }
      }
      textBlock.text += dsmlTail
      yield { type: 'text-delta', index: textBlock.index, text: dsmlTail }
    }

    // ── 块收尾（`block-end` 是权威覆盖，见宿主 BlockAssembler） ─────────
    for (const index of toolOrder) {
      const state = [...toolCalls.values()].find((candidate) => candidate.index === index)
      if (state === undefined) continue
      blockCount += 1
      yield {
        type: 'block-end',
        index,
        block: {
          type: 'tool-call',
          id: ToolCallId(state.callId),
          name: state.name ?? '',
          // ⚠️ 残缺参数**保持原样**（不补 `{}`）：补成合法外观会让宿主报 schema 错误
          // 而不是重试；空参数片则由 `normalizeToolArguments` 归一成 `{}`（无参工具）。
          arguments: isTruncatedArguments(state.args) ? state.args : normalizeToolArguments(state.args),
        },
      }
    }
    if (textBlock.index >= 0) {
      blockCount += 1
      yield { type: 'block-end', index: textBlock.index, block: { type: 'text', text: textBlock.text } }
    }
    if (reasoningBlock.index >= 0 && reasoningBlock.text.trim() !== '') {
      blockCount += 1
      yield {
        type: 'block-end',
        index: reasoningBlock.index,
        block: { type: 'reasoning', text: reasoningBlock.text },
      }
    }

    // ── usage：**只发一次、且在 finish 之前**（宿主契约） ───────────────
    if (lastUsage !== undefined) yield { type: 'usage', usage: lastUsage }

    // ── 空回复判定 ──────────────────────────────────────────────────────
    const textEmpty = textBlock.text.trim().length === 0
    const reasoningEmpty = reasoningBlock.text.trim().length === 0
    const announcedTools = [...toolCalls.values()].filter((state) => state.announced)
    /**
     * 是否丢弃过**名称不可用**的 tool-call（上游偶发只给 `index`+`arguments`、不给
     * `function.name`）。丢弃它们是对的（名字为空会被执行成 `unknown tool ""`，且该坏块
     * 会被持久化让后续会话 400），但不能因此**静默地以 `stop`/`tool-calls` 收场** ——
     * 模型本意要调工具，宿主却认为「答完了」或「执行一个都不存在的调用」。
     * ⇒ 与 `openai-compat` 同策：本步报 `max-tokens`（不完整、可重试）。
     */
    const droppedUnnamedCalls = [...toolCalls.values()].some((state) => !state.announced)
    const truncatedArgs = announcedTools.some((state) => isTruncatedArguments(state.args))
    /**
     * 「只有思考、没有正文」（【实测】max_tokens=16 时复现：`finish=length` +
     * `content` 空 + `reasoning_content` 非空）。
     *
     * 这不是「退化完成」，而是**预算被思考吃满** ⇒ 必须给可读文案 + 确定性失败
     * （非宿主可重试码），而不是让用户对着一句「模型没有回答」反复点重试。
     */
    if (upstreamFinish === 'length' && textEmpty && !reasoningEmpty && announcedTools.length === 0) {
      throw new LlmError(
        `deveco: 模型只产出了思考内容、正文为空（finish=length，输出预算 ${maxTokens} tokens `
        + '被思考吃满）。请提高 max_tokens 或降低思考档位后重试。',
        DEVECO_REASONING_ONLY_CODE,
      )
    }
    const reason: FinishReason = upstreamFinish === 'length'
      || truncatedArgs
      || (droppedUnnamedCalls && announcedTools.length === 0)
      ? { kind: 'max-tokens' }
      : upstreamFinish === 'tool_calls' || announcedTools.length > 0
        ? { kind: 'tool-calls' }
        : { kind: 'stop' }
    // 零块 + stop ⇒ 宿主 EMPTY_RESPONSE（复用共享判据，不自己造码）。
    yield { type: 'finish', reason: resolveEmptyResponseReason(reason, blockCount) }
  }

  /**
   * 从会话池取上游会话。
   *
   * 键的语义（对应笔记 §3 的「1 Session-Id : 1 Chat-Id : N x-deveco-request」）：
   * - 有 DSH `sessionId` ⇒ **按 DSH 会话 × 账号**归键（同一会话内所有请求共享上游会话）；
   * - 没有 ⇒ **账号级单会话**（按账号身份归键）。
   *
   * ⚠️ **键必须含账号身份**（GitHub #295 顺手补的已知缺口，旧实现
   * `session:${dshSessionId}` 不含账号）：`Session-Id` 的新建闸是**按账号**算的，
   * 换号后拿 A 号的 `Session-Id` 配 B 号的 token 会让 B 号继续落在 A 号的会话上
   * —— 既是 A 号的新会话额度被白白占用，也可能在 B 号上触发上游的跨账号校验。
   * 账号身份取 `user_id`（续期不改变它；同号 refresh 后仍复用同一上游会话）；
   * 缺 `user_id` 时退回 `access_token`（至少不会跨号复用 —— token 全串不同）。
   *
   * TTL = `DEVECO.sessionTtlMs`：过期才轮换，避免「每请求新会话」撞 ≈5 次/分钟闸门。
   */
  private async acquireSession(
    credential: DevecoCredential,
    dshSessionId: unknown,
  ): Promise<DevecoSessionSlot> {
    const accountIdentity = credential.user_id !== undefined && credential.user_id.length > 0
      ? `user:${credential.user_id}`
      : `token:${credential.access_token}`
    const sessionKey = typeof dshSessionId === 'string' && dshSessionId.length > 0
      ? `session:${dshSessionId}|${accountIdentity}`
      : `account|${accountIdentity}`
    const now = this.nowMs()
    const cached = this.sessions.get(sessionKey)
    if (cached !== undefined && now - cached.at < this.product.sessionTtlMs) {
      // 命中即刷新「最近使用」，让连续对话始终落在同一个上游会话里。
      cached.at = now
      return { sessionId: cached.sessionId, chatId: cached.chatId }
    }
    return await this.createSession(sessionKey)
  }

  /**
   * 新建上游会话（**互斥 + 最小间隔**）。
   *
   * ## 为什么必须串行
   *
   * 【实测】新建会话闸门 ≈5 次/分钟，第 4 次起就是 200 + `UserSessionLimitExceeded`。
   * DSH 一次交互会**并发**发起主回复 / 标题 / 压缩三条请求；若它们同时判定
   * 「缓存过期」并各自新建，就是三次新会话额度一起烧掉，随后整轮全部空回复。
   * 排队 + 双检（排队期间别人建好了就直接复用）把这类并发塌缩成一次新建。
   *
   * ## 为什么还要最小间隔
   *
   * 多个 DSH 会话同时开场（或进程刚重启）时，即便串行也会连续新建。
   * `DEVECO.newSessionMinGapMs`（12 s ≈ 5 次/分钟）贴着实测闸门留余量。
   * 等待用注入的 `sleep`（单测不真等 12 s）。
   */
  private async createSession(sessionKey: string): Promise<DevecoSessionSlot> {
    const run = this.createChain.then(async (): Promise<DevecoSessionSlot> => {
      // 双检：排队期间同一键可能已被前一个请求建好。
      const now = this.nowMs()
      const cached = this.sessions.get(sessionKey)
      if (cached !== undefined && now - cached.at < this.product.sessionTtlMs) {
        cached.at = now
        return { sessionId: cached.sessionId, chatId: cached.chatId }
      }
      const gap = this.lastSessionCreatedAt === undefined
        ? 0
        : this.product.newSessionMinGapMs - (now - this.lastSessionCreatedAt)
      if (gap > 0) await this.sleepMs(gap)
      // 上游 ID 形状照官方 CLI：`ses_`＋降序时间戳＋base62；`Chat-Id` 是 32 位小写 hex，
      // 与 Session-Id **稳定绑定**（换会话才换 Chat-Id）。
      const slot: DevecoSessionSlot = { sessionId: devecoSessionId(), chatId: devecoChatId() }
      this.lastSessionCreatedAt = this.nowMs()
      this.sessions.set(sessionKey, { ...slot, at: this.lastSessionCreatedAt })
      this.pruneSessions()
      return slot
    })
    // 串行链**不传播失败**：一次新建失败不能把后续排队者全带崩。
    this.createChain = run.then(() => undefined, () => undefined)
    return await run
  }

  /** 清掉过期会话（TTL 轮换后的残留；避免按 DSH 会话 id 无限增长）。 */
  private pruneSessions(): void {
    const now = this.nowMs()
    for (const [key, entry] of this.sessions) {
      if (now - entry.at >= this.product.sessionTtlMs) this.sessions.delete(key)
    }
  }

  /**
   * 图片准入 + 附件读取（data URL 透传）。
   *
   * - **递归**收集附件引用（`collectImages` 会下钻 `tool-result` 内层）；
   * - 非多模态模型（目录未声明 image/video）⇒ `UNSUPPORTED_CONTENT`：
   *   【实测】`GLM-5.3` 带图会收到 200 + 流内 `BadRequest`（`… is not a multimodal
   *   model`）—— 那是**整条请求**被拒，用户看到的是「整轮失败」而不是「图被忽略」；
   * - 多模态模型 ⇒ 读字节拼 data URL 透传（【实测】data URL 被接受，`prompt_tokens`
   *   由 9 涨到 199，证明图片真实计入）。
   *
   * ⚠️ 返回 `undefined` 表示「本次请求没有图片」；空 Map 不等于无图（见
   * `buildDevecoMessages` 的说明）。
   */
  private async resolveImages(
    model: DevecoCatalogModel,
    options: GenerateOptions,
  ): Promise<ReadonlyMap<string, string> | undefined> {
    const refs = new Map<string, unknown>()
    for (const message of options.messages) {
      if (Array.isArray(message.content)) collectImages(message.content, refs)
    }
    if (refs.size === 0) return undefined
    if (!devecoSupportsImage(model)) {
      const declared = model.inputModalities ?? []
      throw new LlmError(
        `deveco: 模型 "${model.id}" 不支持图片输入`
        + `（目录 input_modalities = [${declared.join(', ') || '空'}]）——`
        + '请切换到支持图片的模型（例如目录里声明了 image 的模型）后重发。',
        'UNSUPPORTED_CONTENT',
      )
    }
    if (this.options.readImage === undefined) {
      throw new LlmError(
        'deveco: 图片输入需要附件服务（未注入 readImage），无法把附件转成上游可接收的形态。',
        'UNSUPPORTED_CONTENT',
      )
    }
    const readImage = this.options.readImage
    const out = new Map<string, string>()
    for (const [attachmentId, ref] of refs) {
      const image = await readImage(ref)
      if (image === undefined) continue
      out.set(attachmentId, `data:${image.mediaType};base64,${Buffer.from(image.data).toString('base64')}`)
    }
    return out
  }

  /** 归一后的上游错误 → `LlmError`（限流带上 60 s 冷却提示）。 */
  private upstreamError(text: string, httpStatus: number): LlmError {
    const normalized = normalizeDevecoError(parseErrorPayload(text), httpStatus)
    const detail = normalized?.message !== undefined && normalized.message.length > 0
      ? normalized.message
      : text.trim().length > 0 ? text.trim().slice(0, 300) : `HTTP ${httpStatus}`
    return this.toLlmError(detail, classifyDevecoFailureCode(normalized), httpStatus, normalized)
  }

  /** SSE 帧内错误 → `LlmError`（与 {@link upstreamError} 共用同一个组装点）。 */
  private upstreamErrorFromFrame(error: DevecoUpstreamError, httpStatus: number): LlmError {
    return this.toLlmError(error.message, classifyDevecoFailureCode(error), httpStatus, error)
  }

  /**
   * `LlmError` 的唯一组装点（`status` / `providerRetryAfterMs` / `cause` 的口径只写在这里）。
   *
   * ⚠️ `QuotaExhausted` 时把 `{resetAtMs}` 放进 `cause`（标准的 `ErrorOptions.cause`）：
   * `LlmErrorOptions` **没有**可放业务 marker 的字段（只有 status / providerRetryAfterMs /
   * requestId / offloadImages / cause），而两种 `QUOTA_EXCEEDED` 的动作相反 ⇒
   * stream 的 catch 靠 `devecoQuotaResetAtOf(error)` 认这一型（见
   * {@link DevecoQuotaExhaustedError}）。
   */
  private toLlmError(
    detail: string,
    code: string,
    httpStatus: number,
    upstream?: DevecoUpstreamError,
  ): LlmError {
    const quotaExhausted = upstream?.type === 'QuotaExhausted'
    const resetAtMs = quotaExhausted === true ? devecoQuotaResetAtMs(upstream, this.nowMs()) : undefined
    return new LlmError(`deveco: ${detail}`, code, {
      // ⚠️ 上游常用 200 藏错误（形态 C）⇒ 只有真正的 HTTP 错误码才作为 status 上报。
      ...httpStatus >= 400 && httpStatus <= 599 ? { status: httpStatus } : {},
      // 限流：给宿主一个明确的退避时长（60 s），别让它 15 秒内重试 5 次全部命中外。
      ...code === 'QUOTA_EXCEEDED' ? { providerRetryAfterMs: DEVECO_RATE_LIMIT_COOLDOWN_MS } : {},
      // 仅 `QuotaExhausted` 带这个结构化标记（`UserSessionLimitExceeded` 刻意不带）。
      ...resetAtMs === undefined ? {} : {
        cause: new DevecoQuotaExhaustedError(detail, resetAtMs),
      },
    })
  }

  /**
   * 「所有账号额度已用尽」的清晰错误（快速失败，不再无限重试）。
   *
   * `providerRetryAfterMs` = 距最早重置时刻的毫秒数（至少 1；resetAt 必在未来）——
   * 让宿主在配额真正重置之前别再立刻重试，而不是按 `QUOTA_EXCEEDED` 的 60 s 冷却。
   */
  private quotaExhaustedError(resetAtMs: number): LlmError {
    const now = this.nowMs()
    return new LlmError(
      `deveco: 所有账号额度已用尽（配额将在 ${formatDevecoQuotaResetAt(resetAtMs)} 重置）`,
      'QUOTA_EXCEEDED',
      { providerRetryAfterMs: Math.max(1, resetAtMs - now) },
    )
  }

  private nowMs(): number {
    return this.options.now === undefined ? Date.now() : this.options.now()
  }

  private async sleepMs(ms: number): Promise<void> {
    if (this.options.sleep !== undefined) {
      await this.options.sleep(ms)
      return
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms)
      // 不拦进程退出：这是请求路径上的等待，进程真要退出时不该被它拖住。
      timer.unref?.()
    })
  }
}

/**
 * 在 `ctx.llm` 上注册 deveco 路由（幂等，走共享的 `registerAdapterIdempotent`）。
 *
 * ⚠️ **必须返回适配器实例**：`src/index.ts` 的 `modelAdapters` 表要拿它做
 * `pruned(...)` 包装（已失效模型剔除）与目录刷新接线。
 */
export function registerDevecoLlm(
  ctx: Context,
  options: DevecoAdapterOptions,
): DevecoAdapter {
  const product = options.product ?? DEVECO
  const adapter = new DevecoAdapter(options)
  registerAdapterIdempotent(ctx.llm, [product.id], adapter)
  return adapter
}
