/**
 * LobsterAI（有道龙虾）LLM 适配器。
 *
 * 骨架取自 `src/buddy-adapter.ts`（本插件已验证的实现），但**协议差异全部重写**：
 * LobsterAI 与腾讯系只在「OpenAI 兼容 + SSE」这一层相同，其余没有一处能照抄。
 *
 * ## 与 `BuddyAdapter` 的关键差异（逐条对应计划文档 §3.5-C）
 *
 * | 项 | 处理 |
 * |---|---|
 * | URL | `${product.apiBase}/api/proxy/v1/chat/completions` |
 * | 请求头 | 只设 `Authorization` / `Content-Type` / `Accept` / `User-Agent` / `X-LobsterAI-Client-*`；**不设**腾讯系归属头 |
 * | `stream` | **恒为 `true`** —— 上游只支持 SSE，`stream:false` 返回 500 |
 * | `tool_choice` | **不适用**：DSH 的 `GenerateOptions` 无该字段，且 body 由本适配器自建，天然不会出现（Go 桥接层要归一化是因为它转发客户端的原始 body） |
 * | `prompt_cache_key` | **不发** —— 那是腾讯后端的前缀缓存机制，此处未实测支持 |
 * | 思考等级 | **不照抄** buddy 的 deepseek 补档逻辑（那是针对腾讯后端实测的）；仅透传 |
 * | 图片 | **不支持**，`inputModalities` 恒为 `['text']` |
 *
 * 可以原样复用的是 `src/sse.ts` 的三个工具函数（`readWithIdleTimeout` /
 * `resolveToolPairing` / `normalizeToolArguments` / `isTruncatedArguments`）——
 * 它们处理的是 **OpenAI 协议层的通用陷阱**，与具体厂商无关。
 */

import { lobsteraiSafeMessage, lobsteraiPaused, lobsteraiRestriction, LobsteraiRestrictionError, stopLobsterai } from './lobsterai-safety.js'
import type { Context } from '@deepseek-ai/cordis'
import { LlmError } from './llm-error-compat.js'
import type { CredentialRef } from '@deepseek-ai/dsh-credentials'
import {
  LlmAdapter, ReasoningEffortId,
} from '@deepseek-ai/dsh-llm'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmModelInfo, LlmProviderInfo, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import type { LobsteraiModelAccess } from './lobsterai-model-access.js'
import { AccountPool } from './account-pool.js'
import { createModelCatalog, isCatalogFreshFor, type CatalogEntry, type ModelCatalog } from './model-catalog.js'
import { RemoteCatalogGate } from './remote-catalog-gate.js'
import { broadcastCatalogChanged } from './catalog-broadcast.js'
import { parseRateLimitError } from './llm-adapter.js'
import {
  LOBSTERAI_CHAT_PATH,
  LOBSTERAI_MODELS_PATH,
  LOBSTERAI_REQUEST_TIMEOUT_MS,
  isLobsteraiExpired,
  lobsteraiChatHeaders,
  lobsteraiKeyfromBody,
  readNumberField,
  readStringField,
  type LobsteraiCredential,
} from './lobsterai.js'
import { LOBSTERAI, type LobsteraiFallbackModel, type LobsteraiProduct } from './lobsterai-product.js'
import { projectRequestImage, type ImageRequestTarget } from './image-budget.js'
import {
  lobsteraiLimitedFreeCandidate,
  nextPromotionEdgeMs,
  promotionBadgeFor,
  promotionRunningAt,
  type ModelPromotion,
} from './model-promotions.js'
import {
  classifyLobsteraiError,
  classifyLobsteraiStreamError,
  recordsLobsteraiRateLimit,
  shouldRotateLobsteraiAccount,
  type LobsteraiErrorKind,
} from './lobsterai-errors.js'
import { normalizeHarnessMessages } from './message-shape.js'
import { createBlankReasoningSuppressor, createDsmlMarkerNormalizer, createReasoningLoopDetector, fixDsmlMarkers, hasUsableToolName, classifyToolArguments, toolArgsInvalidBlocks, toolArgsInvalidIsSoleOutput, isProseTruncatedByStopString, isReasoningLoopGuardEnabled, isTruncatedArguments, normalizeToolArguments, readWithIdleTimeout, reasoningLoopFailure, resolveEmptyResponseReason, resolveToolPairing, splitThinkTaggedContent, stripBareThinkCloseTagIfEnabled, stripCourseLeakFromHistoryContent, stripCourseLeakIfEnabled, toolArgsInvalidFailure } from './sse.js'
import {
  registerAdapterIdempotent,
} from './llm-register-compat.js'
import { reportLedgerAccount } from './token-ledger.js'
import { planSessionTitleThinking } from './session-title.js'
// ⚠️ `detail` 那条腿**只留一份实现**（`openai-compat.ts`）：本仓库 6 份同义的
// `errorDetail` 各写一条判据必然漂移（IKLBSH A1）。
import {
  carriesOffloadedImage,
  OFFLOADED_IMAGE_TEXT,
  TOOL_RESULT_IMAGE_TEXT,
} from './openai-compat.js'
import { readCacheTokenCount } from './cache-token-count.js'

/** 本适配器注册的 provider 路由名（历史常量，等价于 `LOBSTERAI.id`）。 */
export const PROVIDER = 'lobsterai'

/**
 * 思考档位取值 → 展示名。
 *
 * ⚠️ **展示名取自产品侧 `level`，不是 wire 值 `openclawLevel`**：远端把
 * `level: 'max'` 映射到 `openclawLevel: 'xhigh'`，产品侧（IDE）显示的正是
 * **Max**。故本表必须同时登记 `max` 与 `xhigh` 两个键 ——
 * 前者给 `level` 查（正常路径），后者给 `openclawLevel` 查（兼容回退）。
 *
 * **历史缺陷**（Issue #IKHCZF）：早期只用 `openclawLevel` 查表，最强档显示
 * 「XHigh」，与产品侧「Max」不一致，用户按 IDE 的命名找不到对应档位。
 */
const EFFORT_NAMES: Readonly<Record<string, string>> = {
  off: 'Off',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
}

/**
 * 限流重置时间的本地兜底（毫秒，1 小时）。
 *
 * 仅在**解析不出服务端声明的重置时刻**时使用（如纯文本 429）。
 * 取值与 `parseRateLimitError` 内部 JSON 路径下的 fallback 一致，
 * 避免同一场景在不同路径给出不同的冷却时长。
 */
const LOBSTERAI_RATE_LIMIT_FALLBACK_MS = 3_600_000

/**
 * 单次请求最多换几个账号（含首次），对齐 Go 的 `MaxRotate`。
 *
 * Go 在 `server.NewHandler` 中把 `MaxRotate` 默认设为 3（`handler.go:38-40`），
 * 循环写成 `for i := 0; i < h.cfg.MaxRotate; i++`（`handler.go:190`），
 * 注释明写是**防雪崩**：账号池很大时若逐个试完，一次用户请求可能打出
 * N 个上游请求，既放大延迟也放大额度消耗。
 */
const LOBSTERAI_MAX_ROTATE = 3

/**
 * 远端 `thinkingConfig.options[]` 中的一档。
 *
 * **两个字段语义不同，不可混用**：
 * - `level`：**产品侧档位名**（`off`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max`），
 *   用于 UI 展示与 `defaultLevel` 引用；
 * - `openclawLevel`：**发给服务端的 wire 值**（`off`/`minimal`/`low`/`medium`/`high`/`xhigh`
 *   —— **没有 `max`**），即 `reasoning_effort` 的取值。
 *
 * 实测（2026-09-17，真实凭据）：远端把 `level: 'max'` 映射到
 * `openclawLevel: 'xhigh'`。直接发 `reasoning_effort: 'max'` 与不带参数无差异
 * （走服务端默认），发 `'xhigh'` 才真正触发最高档 —— 因此必须用 `openclawLevel`。
 */
export interface LobsteraiThinkingOption {
  /** 产品侧档位名（`defaultLevel` 引用的是这个值）。 */
  level: string
  /** 发给服务端的 `reasoning_effort` 取值。 */
  openclawLevel: string
}

/** 远端 `thinkingConfig`：可选档位与默认档位。 */
export interface LobsteraiThinkingConfig {
  options: readonly LobsteraiThinkingOption[]
  /** 默认档位（产品侧 `level` 值，需再经 `options` 映射成 wire 值）。 */
  defaultLevel: string
}

/**
 * LobsterAI 远端模型条目。
 *
 * 除 `id`/`name` 外，还承载远端下发的**模型参数**（2026-09-17 实测）：
 * `contextWindow`（多数为 1000000）、`supportsImage`、`supportsThinking`、
 * `thinkingConfig`、`requestCapabilities`、`maxTokens`、`description`。
 * 这些是 `listModels` / `resolveModel` 的权威依据，优先于产品兜底表的估值。
 *
 * **可选字段缺失一律留 `undefined`，绝不填 0/false 之类的「假值」**：
 * 「远端说该模型不支持图片」与「远端没说」是两回事，前者可以据此拒绝图片
 * 输入，后者只能保守按不支持处理 —— 填 false 会让将来新增的视觉模型被
 * 静默误判。
 *
 * `runtimeProfile` / `supportsToolCalling` / `agenticReady`
 * 等字段**当前不消费**：它们是 IDE 内置 agent 内核（OpenClaw）的编排概念，
 * 本插件只做 OpenAI 兼容转发，没有对应语义。
 *
 * `costMultiplier` **消费**（2026-09-19 起）：它是计费倍率，展示在模型选择器里。
 */
export interface LobsteraiRemoteModel {
  id: string
  name: string
  /** 上下文窗口（远端权威值；缺失时由兜底表补位）。 */
  contextWindow?: number
  /**
   * 计费倍率（`data.costMultiplier`）。
   *
   * ⚠️ 与 buddy 系的 `credits` **形态完全不同**：本处是**裸数字**（实测 `0.05`），
   * 而 buddy 是字符串 `"x0.05"`。不要共用解析函数。
   */
  costMultiplier?: number
  /**
   * 限免活动**已声明**（`data.limitedFree`，不论此刻开不开）。
   *
   * ⚠️ 与 {@link limitedFreeActive} **不是同义词**（官方客户端 asar @32509033 /
   * @32483752 分得很清）：本字段只决定「这条模型有活动」，客户端拿它配起止算
   * 「下一次刷新时刻」；徽标画不画看的是 `limitedFreeActive`。
   */
  limitedFree?: boolean
  /** 限免**此刻生效**（`data.limitedFreeActive`，取目录那一刻的快照）。 */
  limitedFreeActive?: boolean
  /**
   * 限免起点（`data.limitedFreeStartAt` → epoch 毫秒）。
   *
   * ⚠️ 上游是**字符串**（客户端直接 `Date.parse` 它，@32483752）；本层折成毫秒，
   * 下游不再二次解析。实测 2026-11-17 是 `null`（21/21 无活动），真实格式
   * **尚未取证** ⇒ 只接受 `Date.parse` 能吃的字符串，数字/对象一律按「没给」。
   */
  limitedFreeStartMs?: number
  /** 限免终点（`data.limitedFreeEndAt` → epoch 毫秒；同上，格式未取证）。 */
  limitedFreeEndMs?: number
  /**
   * 上游**下发了**起止，但至少有一个读不懂（非空字符串以外的一切、或 `Date.parse`
   * 出 NaN）。
   *
   * ⚠️ 必须与「没有起止」分开记：前者是「上游说了有窗口，我们不知道是几点」，
   * 后者是「上游只说此刻免费」。合并的后果是**只解析到起点、终点读丢时窗口变成
   * 无上界** —— 活动结束后徽标永远挂着，正是 issue #101 的红线方向
   * （PR #104 的 fail-closed 判据也是为这一格立的）。
   */
  limitedFreeWindowUnreadable?: true
  /**
   * **当前账号能否用这个模型**（`data.accessible`）。
   *
   * ⚠️ 这是**账号级**的事实，不是目录级：实测同一份目录里
   * `qwen4-max` 对未订阅账号是 `false`，而官方客户端（已订阅账号）照常显示它、
   * 也不画任何标记（用户截图 2026-11-17 佐证）⇒ **不得**据它把模型从目录里
   * 隐藏（那会让「订阅后能多用什么」变成不可见，恰恰是促订阅的反面）。
   */
  accessible?: boolean
  /**
   * 订阅专属标记（`data.subscriptionPriority`）。
   *
   * 与 {@link accessible} 同批下发，实测两者在 `subscriptionPriority:true` 的
   * 条目上同时为 `accessible:false`（`qwen4-max` / `kimi-k3.1-pro-highspeed`）。
   * 单独用它**不足以**判定不可用（订阅账号拿到的可能是 `accessible:true`
   * + `subscriptionPriority:true`），故只用于给 `accessible:false` 挑原因文案。
   */
  subscriptionPriority?: boolean
  /**
   * 不可用的原因原文（`data.restrictionHint`，如「该模型仅限有效订阅用户使用」）。
   *
   * ⚠️ 这是**整句营销文案**，直接塞进展示名会撑爆模型选择器 ⇒ 展示名只取
   * 短标签（见 {@link restrictionLabelFor}），整句进 `description`。
   */
  restrictionHint?: string
  /** 是否接受图片输入。 */
  supportsImage?: boolean
  /** 是否支持思考（无 `thinkingConfig` 时无可选档位，仅作展示参考）。 */
  supportsThinking?: boolean
  /** 可选思考档位与默认档位。 */
  thinkingConfig?: LobsteraiThinkingConfig
  /** 该模型声明的请求能力（如 `lobsterai-options-v1`）。 */
  requestCapabilities?: readonly string[]
  /** 单次输出上限。 */
  maxTokens?: number
  /** 远端提供的模型描述（用于模型选择器）。 */
  description?: string
}

/** 产品侧思考档位名的合法取值（远端 `level` 字段）。 */
const THINKING_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
/** wire 侧思考档位的合法取值（远端 `openclawLevel`，**无 `max`**）。 */
const OPENCLAW_THINKING_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh'])

/**
 * 解析 `thinkingConfig`；结构不符时返回 `undefined`（丢弃而非解析出半截数据）。
 *
 * 严格性对齐 IDE 的 `parseModelThinkingConfig`（`modelThinking.js`）：
 * - `options` 必须是非空数组，每项都要有合法的 `level` 与 `openclawLevel`；
 * - 两者的「是否 off」必须一致（避免 `off` 配一个非 off 的 wire 值）；
 * - 不允许重复档位；
 * - `defaultLevel` 必须存在且落在 `options` 里 —— 否则 DSH 会拿一个
 *   不存在的档位去请求，比不声明更糟。
 *
 * 只有 `off` 一档时视为无档位可选（等价于不支持配置思考），返回 `undefined`。
 */
export function parseLobsteraiThinkingConfig(value: unknown): LobsteraiThinkingConfig | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const rawOptions = record.options
  if (!Array.isArray(rawOptions) || rawOptions.length === 0) return undefined

  const options: LobsteraiThinkingOption[] = []
  const seenLevels = new Set<string>()
  const seenWireLevels = new Set<string>()
  for (const raw of rawOptions) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
    const entry = raw as Record<string, unknown>
    const level = typeof entry.level === 'string' ? entry.level : ''
    const openclawLevel = typeof entry.openclawLevel === 'string' ? entry.openclawLevel : ''
    if (!THINKING_LEVELS.has(level) || !OPENCLAW_THINKING_LEVELS.has(openclawLevel)) return undefined
    if (seenLevels.has(level) || seenWireLevels.has(openclawLevel)) return undefined
    if ((level === 'off') !== (openclawLevel === 'off')) return undefined
    seenLevels.add(level)
    seenWireLevels.add(openclawLevel)
    options.push({ level, openclawLevel })
  }
  if (options.length === 1 && options[0]!.level === 'off') return undefined

  const defaultLevel = typeof record.defaultLevel === 'string' ? record.defaultLevel : ''
  if (!seenLevels.has(defaultLevel)) return undefined
  return { options, defaultLevel }
}

/**
 * 从响应中提取模型数组，兼容上游**两种**形状。
 *
 * 这两种形状在真实服务端上都出现过，必须都认：
 *
 * - **单层**（2026-09-17 实测的真实形态）：
 *   `{code:0, message:'success', data:[{modelId,...}]}` —— `data` 直接是数组；
 * - **双层**（`internal/upstream/client.go:254-278` 记录的形态）：
 *   `{code:0, msg:'OK', data:{data:[{modelId,...}]}}` —— 数组嵌在 `data.data`。
 *
 * **刻意不复用 {@link parseLobsteraiEnvelope}**：那个信封要求 `data` 必须是
 * 对象（用于把「凭据失效返回 `data:null`」判成失败，见其注释），而本端点的
 * 真实 `data` 恰恰是**数组**。复用它会让信封恒定返回 `ok:false`，进而使整个
 * 模型列表恒为空数组，适配器再静默回退到静态兜底表 ——
 * 症状就是「远端已上线的新模型在面板里看不到」，且不报任何错。
 *
 * `code !== 0` 或结构不符时返回空数组，由调用方回退兜底目录。
 */
export function readLobsteraiModelArray(body: unknown): readonly unknown[] {
  if (typeof body !== 'object' || body === null) return []
  const record = body as Record<string, unknown>
  if ((readNumberField(record, 'code') ?? -1) !== 0) return []
  const data = record.data
  if (Array.isArray(data)) return data
  if (typeof data === 'object' && data !== null) {
    const nested = (data as Record<string, unknown>).data
    if (Array.isArray(nested)) return nested
  }
  return []
}

/**
 * 读「时刻」字段（`limitedFreeStartAt` / `limitedFreeEndAt`）。
 *
 * 上游给的是**字符串**：官方客户端对同一份数据直接 `Date.parse(value22)`
 * （asar @32483752），所以 ISO 形态是唯一有证据的形态。本层折成 epoch 毫秒，
 * 下游（`model-promotions.ts`）只收数字 —— 两处各 `Date.parse` 一次就是
 * 「一文件两套同义判据」的复发形态。
 *
 * ⚠️ 数字形态**刻意不接受**：`1794931200` 是秒还是毫秒在上游没有依据，
 * 按毫秒读会把 1970 年当成活动窗口，比「没给」更糟（fail-closed）。
 */
function readInstantField(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key]
  if (typeof value !== 'string' || value.length === 0) return undefined
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : undefined
}

/**
 * 布尔字段的**三态**解析：`true` / `false` / `undefined`（未声明或读不懂）。
 *
 * 为什么不用 `typeof value === 'boolean'` 一票否决（PR #113 对抗审计 P2-1）：
 * 远端哪天把布尔发成字符串 `"false"` 或数字 `0`，那种写法会一律落到「未声明」
 * ⇒ `accessible` 变 `undefined` ⇒ {@link restrictionLabelFor} 返回 undefined
 * ⇒ **受限模型在选择器里看起来完全可用**，用户点下去才失败、而失败原因在别处。
 * 这是 fail-open 方向，而本字段的用途（标出「需订阅」）要求 fail-closed。
 *
 * 反向红线仍然是硬的：**读不懂的一律 `undefined`，绝不 `!!value`** ——
 * `!!'false'` 是 `true`，那会把「不可用」读成「可用」，比 fail-open 更糟。
 * 所以这里只认**确定**的六种写法，其余（`{}` / `[]` / `"no"` / `2` / `-1`）留空，
 * 由 e2e 的 `drifted` 探针把「上游改了布尔形态」喊出来。
 */
function readBooleanTriState(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (value === 1) return true
    if (value === 0) return false
    return undefined
  }
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase()
    if (text === 'true' || text === '1') return true
    if (text === 'false' || text === '0') return false
  }
  return undefined
}

/**
 * 该字段是「上游给了值，但我们读不懂」吗（`null` / 缺失 / **空串** = 没给）。
 *
 * ⚠️ 与 {@link readInstantField} **必须同判据**（空串这一格最容易分叉：那边把 `''`
 * 当「没给」返回 undefined，这边若把它当「读不懂」就会把一个空字符串升级成
 * fail-closed，整条活动再也画不出来）。两个函数对「什么叫能解析」的答案一旦分叉，
 * 就会出现「值被当没给、却又被标成读不懂」的缝（腾讯 `validUntil: 'soon'`
 * 曾这么挂到 2030）。
 */
function isUnreadableInstant(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return false
  if (typeof value !== 'string') return true
  return !Number.isFinite(Date.parse(value))
}

/**
 * 解析 `GET /api/models/available` 的响应。
 *
 * 取 `modelId`/`modelName` 与模型参数（见 {@link LobsteraiRemoteModel}）。
 * `provider`/`apiFormat`/`runtimeProfile` 等字段不取：前者是上游内部字段，
 * 后者是 IDE 内置 agent 内核的编排概念，对 OpenAI 兼容转发没有意义。
 *
 * 形状兼容性见 {@link readLobsteraiModelArray}。
 */
export function parseLobsteraiModels(body: unknown): LobsteraiRemoteModel[] {
  const raw = readLobsteraiModelArray(body)
  const models: LobsteraiRemoteModel[] = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue
    const record = item as Record<string, unknown>
    const id = readStringField(record, 'modelId')
    if (id.length === 0) continue
    const name = readStringField(record, 'modelName')
    const model: LobsteraiRemoteModel = { id, name: name.length > 0 ? name : id }

    // 可选字段：只在远端确实给出合法值时才带上（见接口注释的「不编造值」约定）。
    const contextWindow = readNumberField(record, 'contextWindow')
    if (contextWindow !== undefined && contextWindow > 0) model.contextWindow = contextWindow
    const maxTokens = readNumberField(record, 'maxTokens')
    if (maxTokens !== undefined && maxTokens > 0) model.maxTokens = maxTokens
    if (typeof record.supportsImage === 'boolean') model.supportsImage = record.supportsImage
    if (typeof record.supportsThinking === 'boolean') model.supportsThinking = record.supportsThinking
    const thinkingConfig = parseLobsteraiThinkingConfig(record.thinkingConfig)
    if (thinkingConfig !== undefined) model.thinkingConfig = thinkingConfig
    if (Array.isArray(record.requestCapabilities)) {
      const capabilities = record.requestCapabilities.filter((c): c is string => typeof c === 'string')
      if (capabilities.length > 0) model.requestCapabilities = capabilities
    }
    const description = readStringField(record, 'description')
    if (description.length > 0) model.description = description
    // 计费倍率：**裸数字**（实测 0.05 / 1.08 / 20）。与 buddy 系的字符串
    // `"x0.05"` 形态不同，故各自解析。只在为正数时带上（0 在业务上无意义）。
    const costMultiplier = readNumberField(record, 'costMultiplier')
    if (costMultiplier !== undefined && costMultiplier > 0) model.costMultiplier = costMultiplier
    // 限免四件套（2026-11-17 客户端 asar 取证；同日实测 21/21 条目**全未生效**）。
    // ⚠️ 布尔走 {@link readBooleanTriState}（三态）：`typeof === 'boolean'` 一票否决
    // 会把上游某天改发 `"false"` / `0` 的脏值当成「未声明」⇒ 徽标静默消失、
    // 与「今天没活动」同形；e2e 的 `drifted` 探针负责把形态漂移喊出来。
    const limitedFree = readBooleanTriState(record.limitedFree)
    if (limitedFree !== undefined) model.limitedFree = limitedFree
    const limitedFreeActive = readBooleanTriState(record.limitedFreeActive)
    if (limitedFreeActive !== undefined) model.limitedFreeActive = limitedFreeActive
    const limitedFreeStartMs = readInstantField(record, 'limitedFreeStartAt')
    if (limitedFreeStartMs !== undefined) model.limitedFreeStartMs = limitedFreeStartMs
    const limitedFreeEndMs = readInstantField(record, 'limitedFreeEndAt')
    if (limitedFreeEndMs !== undefined) model.limitedFreeEndMs = limitedFreeEndMs
    // ⚠️ 「下发了但读不懂」必须单独记：只解析到起点而把终点读丢，会得到一条
    // **无上界**的窗口 ⇒ 活动结束后徽标永不消失（`promotionWithinAbsoluteWindow`
    // 对缺失的一端不做约束）。判断与 `readInstantField` 共用同一份判据，
    // 不在这里另写一个「什么叫能解析」。
    if (isUnreadableInstant(record.limitedFreeStartAt) || isUnreadableInstant(record.limitedFreeEndAt)) {
      model.limitedFreeWindowUnreadable = true
    }
    // 订阅闸门三件套（2026-11-17 实测下发，此前**全被读丢**）。
    // ⚠️ 布尔走 {@link readBooleanTriState}（三态）。为什么不写成
    // `typeof === 'boolean'`（PR #113 对抗审计 P2-1）：那样上游改发字符串
    // `"false"` 时会落到「未声明」⇒ `restrictionLabelFor` 返回 undefined ⇒
    // **受限模型在选择器里看起来完全可用**，用户点下去才失败、失败原因还在别处。
    // 而 `!!record.accessible` 更糟（`!!'false' === true`，把不可用读成可用）——
    // 两条错路都堵住了才用这个函数：只认 `true/false/1/0/"true"/"false"`。
    const accessible = readBooleanTriState(record.accessible)
    if (accessible !== undefined) model.accessible = accessible
    const subscriptionPriority = readBooleanTriState(record.subscriptionPriority)
    if (subscriptionPriority !== undefined) model.subscriptionPriority = subscriptionPriority
    // ⚠️ 先 `trim()` 再判非空（PR #113 正向审计 P3-3）：纯空白的 hint 不是「有原因」，
    // 否则展示名会多出一个空标签、`description` 会多一条空行。
    const restrictionHint = readStringField(record, 'restrictionHint').trim()
    if (restrictionHint.length > 0) model.restrictionHint = restrictionHint

    models.push(model)
  }
  return models
}

/**
 * 构造模型列表请求的 query 串（keyfrom 身份载荷）。
 *
 * 注意**不含 `refreshToken`** —— `client.go:229-241` 只用了 `KeyfromBody()`
 * 的字段（firstKeyfrom/latestKeyfrom/version/uuid/userId）。
 * 把 refreshToken 放进 query 既是信息泄露（会进服务端访问日志），
 * 也不是该端点的预期输入。
 */
export function buildLobsteraiModelsQuery(
  credential: LobsteraiCredential,
  clientVersion: string,
): string {
  const body = lobsteraiKeyfromBody(credential, clientVersion)
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(body)) {
    if (typeof value === 'string' && value.length > 0) params.set(key, value)
  }
  return params.toString()
}

/** `LobsteraiAdapter` 的构造选项。 */
export interface LobsteraiAdapterOptions {
  credentialRef: CredentialRef
  /** 从凭据存储解析凭据。 */
  resolveCredential: (modelId?: string, sessionId?: string, selection?: { accountId?: string }) => Promise<LobsteraiCredential | undefined>
  /** 静默续期凭据。 */
  refresh: (id: string, previous: LobsteraiCredential) => Promise<LobsteraiCredential | void>
  /** 动态拉取远端模型列表；失败时回退到 `product.fallbackModels`。 */
  fetchRemoteModels?: () => Promise<LobsteraiRemoteModel[]>
  modelAccess?: LobsteraiModelAccess
  /** 解析当前客户端版本号（chat 与模型列表都要带）。 */
  resolveClientVersion?: () => Promise<string>
  fetchImpl?: typeof fetch
  /** 多账号池（用于限流时切换账号）。 */
  accountPool?: AccountPool
  /**
   * 读取图片附件的原始字节（内联为 data URL 用）。
   *
   * 由调用方桥接 `ctx.attachments.readImage(ref)`；未提供时收到图片会报
   * `UNSUPPORTED_CONTENT`（而不是静默丢弃）。
   */
  readImage?: (attachment: unknown) => Promise<{ data: Uint8Array; mediaType: string } | undefined>
  /**
   * 读取图片附件的**请求版本**（按像素预算与字节目标缩放后的字节）。
   *
   * ⚠️ 与 {@link readImage} 的错误契约**相反**：不可用时必须返回 `undefined`
   * 而不是抛错。判据与回退都在共享的 `projectRequestImage` 里。
   *
   * 背景（issue !IKITT9）：LobsterAI 撞的是**请求体体积**（实测 12 张原图能过、
   * 13 张 ≈50 MiB 回 `SERVER code=500`），不是腾讯那道图片 token 预算。
   */
  readImageRequest?: (
    attachment: unknown,
    target: ImageRequestTarget,
  ) => Promise<{ data: Uint8Array; mediaType: string } | undefined>
  /** 产品配置；默认 {@link LOBSTERAI}。 */
  product?: LobsteraiProduct
  /**
   * 时钟（注入以便单测推进目录 TTL；缺省 `Date.now`）。
   *
   * 三个消费点（**同一个钟**，别只改一处）：① 目录新鲜度
   * （`ensureRemoteModels` 的 `isCatalogFreshFor`）；② 限免徽标的「此刻」
   * （`toCatalogEntry` 每条目读一次）；③ `nextPromotionEdgeAt` 的起算时刻。
   *
   * ⚠️ **不用于超时/退避计时** —— 那些仍走真实时钟（与 buddy 不同：它的
   * `catalogGate` 也吃这个时钟，冷却与「距上次尝试 ≥10 秒」都算它）。
   * ⚠️ ②③ 必须同源：两处各读真实时钟，单测里会给出两个「现在」。
   */
  now?: () => number
  /**
   * 远端目录**落地后**的通知回调（issue IKJVTF）。
   *
   * 由 `registerLobsteraiLlm` 注入为 `broadcastCatalogChanged(ctx)`。适配器本身
   * 拿不到 `ctx`，故必须由接线层桥接（与 `readImage` 等回调同一模式）。
   *
   * ⚠️ 必要性：客户端 `ModelCatalogDirectory` 在 `status === 'ready'` 时**短路
   * 返回缓存**，只在宿主事件上 `refresh()`。没有本回调时，冷启动首拉失败
   * 缓存的**兜底表**会永久留在对话框里，远端目录真的落地也不重读。
   */
  onCatalogLoaded?: () => void
}

/** 将消息内容载荷展平为纯文本字符串。 */
function contentToText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block): block is { type: string; text: unknown } =>
      typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'text')
    .map((block) => String(block.text))
    .join('')
}

/**
 * 把 harness 内容块转成 OpenAI 多模态 parts。
 *
 * 图片必须转成 `{type:'image_url', image_url:{url}}` —— 这是服务端**唯一**接受的
 * 形态（2026-09-17 实测）：`{type:'image'}` 与裸 base64 字符串都返回 HTTP 500。
 *
 * 返回 `undefined` 表示「无图」；只要出现过图片块就一定返回数组（即便字节
 * 解析失败也留 `[image unavailable]` 占位符），以免图片被静默吞掉。
 *
 * 与 `collectImages` 对称地**递归**处理 `tool-result` 内层：收集侧是任意深度，
 * 序列化侧若只走一层，深层图片会被收进 refs 却在序列化时静默丢弃。
 */
function userContentParts(
  content: readonly unknown[],
  imageUrls: ReadonlyMap<string, string>,
): Array<Record<string, unknown>> | undefined {
  const parts: Array<Record<string, unknown>> = []
  let hasImage = false
  for (const raw of content) {
    if (typeof raw !== 'object' || raw === null) continue
    const block = raw as {
      type?: unknown
      text?: unknown
      attachment?: { attachmentId?: unknown }
      content?: unknown
    }
    if (block.type === 'text') {
      const text = String(block.text ?? '')
      if (text.length > 0) parts.push({ type: 'text', text })
      continue
    }
    if (block.type === 'image') {
      // ⚠️ 已折叠（image/offload）的图绝不能去查字节：它的字节可能已被截图清理
      // 删除，读盘会抛 ATTACHMENT_NOT_FOUND 让整轮对话失败。改为占位文本下发，
      // 与下方「字节解析不到」的 [image unavailable] 分支**同构**（同一形态已验证）。
      if ((block as { offloaded?: unknown }).offloaded === true) {
        hasImage = true
        parts.push({ type: 'text', text: OFFLOADED_IMAGE_TEXT })
        continue
      }
      hasImage = true
      const url = block.attachment?.attachmentId === undefined
        ? undefined
        : imageUrls.get(String(block.attachment.attachmentId))
      // 解析不到字节时留占位文本，而不是静默吞掉整张图。
      parts.push(url === undefined
        ? { type: 'text', text: '[image unavailable]' }
        : { type: 'image_url', image_url: { url } })
      continue
    }
    if (block.type === 'tool-result' && Array.isArray(block.content)) {
      const inner = userContentParts(block.content, imageUrls)
      if (inner !== undefined) {
        hasImage = true
        parts.push(...inner)
      } else {
        // 内层无图：保留其文本，避免内容丢失。
        const text = contentToText(block.content)
        if (text.length > 0) parts.push({ type: 'text', text })
      }
    }
  }
  return hasImage && parts.length > 0 ? parts : undefined
}

/** 收集消息中的图片附件引用（含工具结果内嵌图片），按 attachmentId 去重。 */
function collectImages(content: readonly unknown[], refs: Map<string, unknown>): void {
  for (const raw of content) {
    if (typeof raw !== 'object' || raw === null) continue
    const block = raw as { type?: unknown; attachment?: { attachmentId?: unknown }; content?: unknown }
    if (block.type === 'image' && typeof block.attachment?.attachmentId === 'string') {
      // ⚠️ 已折叠（image/offload）的图只以占位文本下发，字节可能已被清理
      //（computer-use 的截图清理会删除它们）。若仍收集：① 字节已删时读盘抛
      // ATTACHMENT_NOT_FOUND 让整轮失败；② 字节尚存时也会被原样重传，折叠
      // 等于没生效。DSH 官方适配器同此纪律（先 projectOffloadedImages 再读）。
      if ((block as { offloaded?: unknown }).offloaded === true) continue
      refs.set(block.attachment.attachmentId, block.attachment)
      continue
    }
    if (block.type === 'tool-result' && Array.isArray(block.content)) collectImages(block.content, refs)
  }
}

/**
 * 将 harness 对话消息序列化为 OpenAI chat-completions 传输格式。
 *
 * 与 buddy 适配器的差异：这里**不强制** assistant 携带 `reasoning_content`
 * （那是腾讯后端对推理模型的要求，未在 LobsterAI 上实测），
 * 但仍保留其中的**通用协议要求**：
 * - 孤儿工具调用清理（见 `resolveToolPairing` 的说明，后端会 400）；
 * - 正文为空且有 `tool_calls` 时 `content` 必须为 `null`（OpenAI 规范）。
 *
 * 图片：`imageUrls` 为 `undefined` 表示整个请求没有图片；非 undefined
 * （**含空 Map**）时把 user 消息升级为多模态 parts。空 Map 不能降级为
 * undefined —— 那会让「图片存在但字节读取失败」的 `[image unavailable]`
 * 占位符也被跳过，图片静默消失。
 */
export function serializeMessages(
  messages: readonly { role: string; content: unknown }[],
  imageUrls?: ReadonlyMap<string, string>,
): Array<Record<string, unknown>> {
  const wire: Array<Record<string, unknown>> = []
  // OpenAI 兼容协议要求 tool_call 与 tool 结果严格配对：缺任一侧后端都会
  // 以 400 拒绝整个请求，而这条坏历史会被每次请求原样重放 ——
  // 表现为「会话突然报废，此后所有消息都无回复」。发出前剔除可让会话自愈。
  // ⚠️ 先归一化 DSH 0.1.7 的消息形状（见 `message-shape.ts`）：0.1.7 把工具结果
  // 改为一等 `role:'tool'` 消息，不再有 `tool-result` 块。若不归一化，结果 id
  // 集合恒为空 → `resolveToolPairing` 把**全部 tool_calls 剔除**，模型看不到
  // 自己调用过什么，表现为「无工具调用即判对话结束」或「陷入循环思考」。
  const normalized = normalizeHarnessMessages(messages)
  const { keepCallIds, keepResultIds } = resolveToolPairing(normalized)

  // 工具结果内嵌图片（`read_image` 等）不能并入 `role:'tool'` 消息：该角色的
  // content 只能是字符串，且必须紧跟其 assistant tool_call，中间插消息会 400。
  // 但**也不能单独成一条 user 消息**（见 flushToolImages 的实测表）⇒ 挂起，
  // 等下一条 user 消息把它「搭车」带走。
  let pendingToolImages: Array<Record<string, unknown>> = []
  // 含工具结果而被延后的那条 user 消息的内容（排在 `role:'tool'` 之后发出）。
  let pendingOwnParts: Array<Record<string, unknown>> | undefined
  /**
   * 发出挂起的工具结果图片；`own` 是**同一轮要发的那条 user 消息**的内容。
   *
   * ⚠️⚠️ **图片必须与提问同在一条 user 消息里**（Issue IKLIFH，真实报障
   * 「codebuddy hy4 不支持识别图片」，本函数与 buddy 适配器同型）。
   *
   * 实测（2026-10-14，直连 `copilot.tencent.com`，hy4-preview，同一张
   * 1024x768 双色图，问「左右分别什么颜色」）：
   *
   * | wire 形态                                     | 上游行为           |
   * |-----------------------------------------------|--------------------|
   * | 图与提问**同一条** user                        | ✅ 「左白右蓝」    |
   * | 图与提问**同一条**，且前面已存在 tool 消息     | ✅ 「左白右蓝」    |
   * | 图单独一条 user（有提示句），问在下一条       | ❌ 「图像已被过滤」|
   * | 图单独一条 user（**无**提示句），问在下一条   | ❌ 「不支持图片识别」|
   * | 图并入 `role:'tool'` 消息本身                 | ❌ 「不支持读取图片」|
   *
   * ⇒ 触发条件是**图片与提问不在同一条 user 消息**；与提示句无关，也与 hy4 无关
   * （同一张图换 `deepseek-v4-flash` 同样答「已被过滤」，而它远端同样是
   * `supportsImages: true`）。
   *
   * ⚠️ 症状极具误导性：wire 上**确实有图**（抓包可见 `image_url` data URL）、
   * 上游也**不报错**（HTTP 200 + 正常流），只是模型**看不见**并自称
   * 「当前模型不支持图片输入」⇒ 用户会误判成模型能力问题、反复换模型。
   *
   * ⚠️ 无挂图且 `own` 为空时**什么都不发**：凭空造一条 parts 消息会让纯文本
   * 会话被上游 400（反向验证实测）。
   */
  const flushToolImages = (own?: Array<Record<string, unknown>>): void => {
    const ownParts = own ?? []
    if (pendingToolImages.length === 0 && ownParts.length === 0) return
    // 图与提问**同条**：图在前、own 的文本在后（两种顺序实测都能被看到）。
    const ownImages = ownParts.filter((part) => part.type !== 'text')
    const ownText = ownParts.filter((part) => part.type === 'text')
    wire.push({ role: 'user', content: [...pendingToolImages, ...ownImages, ...ownText] })
    pendingToolImages = []
  }

  for (const message of normalized) {
    if (message.role === 'assistant') {
      // 存量自愈：清洗历史里已持久化的行首 `course` / `课` 泄漏
      // （见 `stripCourseLeakFromHistoryContent`）。只清 assistant ——
      // 判据只对模型自己的输出成立，清洗用户输入等于篡改用户的话。
      const content = stripCourseLeakFromHistoryContent(
        message.role,
        Array.isArray(message.content) ? message.content : [],
      )
      const toolCalls = content
        .filter((block): block is { type: string; id: unknown; name: unknown; arguments: unknown } =>
          typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'tool-call')
        .filter(block => keepCallIds.has(String(block.id)))
        .map((block) => ({
          id: String(block.id),
          type: 'function' as const,
          function: { name: String(block.name), arguments: normalizeToolArguments(String(block.arguments)) },
        }))
      const reasoning = content
        .filter((block): block is { type: string; text: unknown } =>
          typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'reasoning')
        .map((block) => String(block.text))
        .join('')
      // ⚠️ `content` 可能是字符串（`Array.isArray` 为 false）⇒ 旧实现会把正文整段丢掉、
      //    只发出空串（既是丢内容，又撞严格上游的「空消息」校验，GitHub #335）。
      const text = typeof message.content === 'string' ? message.content : contentToText(content)
      // 挂起的工具结果图片必须在 assistant 之前发出，否则会漂到这条
      // assistant 之后，与产生它们的工具调用脱节。延后正文一并带上。
      flushToolImages(pendingOwnParts)
      pendingOwnParts = undefined
      /**
       * ⚠️⚠️ 正文与 `tool_calls` **都为空** ⇒ **整条不发**（GitHub #335）。
       *
       * 用户在某轮只流出 reasoning 时点「停止」，历史里会留一条
       * `content=[{type:'reasoning'}]` 的半截 assistant 消息（无正文、无工具调用）。
       * 旧序列化把它发成 `{role:'assistant', content:''}`；严格上游
       * （实测 `kimi-k3.2-flash`，buddy 与 workbuddy 两个入口都复现）回
       * `400 INVALID_REQUEST: 存在空白消息`，而这份脏历史**每轮原样重放**
       * ⇒ 整个会话从此报废（换任何严格上游都会复发）。
       *
       * 丢掉它是安全的：`reasoning` 不会被上游当作上下文回灌，这条消息对
       * 协议层**没有任何信息量**；而塞占位符（`' '`）等于往历史里注入假正文，
       * 污染后续推理 —— 与本仓「不得伪造」的红线冲突。
       *
       * ⚠️ 有 `tool_calls` 但正文为空的那条**必须保留**（下面 `content: null`），
       * 那是 OpenAI 规范里 tool_calls 的正常形态，删掉会破坏配对。
       */
      /**
       * ⚠️ 唯一的例外是「`content` 是非空**字符串**」的 assistant：本层的块提取只认
       * 数组（`Array.isArray` 为 false ⇒ 块列表为空 ⇒ text 为空），这类消息**不能**
       * 按「空正文」丢掉 —— 实测会让 trae 的「历史轮图片不重传」用例变红
       * （当前轮判定依赖 assistant 在历史里的位置）。字符串 content 的空串问题是
       * 另一条线，不在本次修复里扩大改动面。
       */
      // ⚠️ `trim()` 判空：只有空白的正文同样会被严格上游判成空消息。
      if (text.trim().length === 0 && toolCalls.length === 0) continue
      wire.push({
        role: 'assistant',
        // 正文为空且有工具调用时 content 必须为 null（OpenAI 规范）。
        content: text.length === 0 && toolCalls.length > 0 ? null : text,
        ...reasoning.length > 0 ? { reasoning_content: reasoning } : {},
        ...toolCalls.length > 0 ? { tool_calls: toolCalls } : {},
      })
      continue
    }
    if (message.role === 'system') {
      flushToolImages(pendingOwnParts)
      pendingOwnParts = undefined
      wire.push({ role: 'system', content: contentToText(message.content) })
      continue
    }
    // user 角色：工具结果搭载在 harness 用户消息中，展开为独立的 role:'tool' 消息。
    const content = Array.isArray(message.content) ? message.content : []
    const toolResults = content.filter((block): block is { type: string; toolCallId: unknown; content: unknown } =>
      typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'tool-result')
    const text = contentToText(message.content)
    // 工具结果之外的常规内容（含顶层图片）。
    const regular = content.filter((block) =>
      !(typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'tool-result'))
    // ⚠️⚠️ **`carriesOffloadedImage` 这个条件不是等效冗余**（P2-2，独立对抗审计）：
    // 「全部图都被折叠」时 `collectImages` 收不到任何 ref ⇒ `imageUrls` 是
    // `undefined` ⇒ 只看前一个条件就会走纯文本路径，而「折叠图 ⇒ 占位文本」的
    // 分支永远执行不到 ⇒ 图被**无痕丢弃**。判据见 `openai-compat.ts`。
    const parts = imageUrls === undefined && !carriesOffloadedImage(regular)
      ? undefined
      : userContentParts(regular, imageUrls ?? new Map())
    // ⚠️⚠️ **两条互斥分支**（Issue IKLIFH 的落点，与 buddy 适配器同型）：
    //
    // | 本条形态               | 处置                                                |
    // |------------------------|-----------------------------------------------------|
    // | 无工具结果             | **立刻**发出，并把挂起的工具结果图片**搭车**并入本条 |
    // | 含工具结果（deferred） | 本条内容也留到**下一条** user 消息，与挂图合并发出   |
    //
    // ⚠️ 含工具结果时**整条延后**：OpenAI 兼容协议要求 tool 消息**紧跟**其
    // assistant `tool_calls`，中间插任何 user 消息都会 400。
    const deferred = toolResults.length > 0
    // ⚠️ 本条同时是上一条延后内容的「搭车机会」：`pendingOwnParts` 里的正文
    // 必须与本条内容、挂起图片**一起**发出一条。
    //
    // ⚠️⚠️ **无挂图且本条无图时必须保持「字符串」形态**（旧行为逐字节不变）：
    // 纯文本若被包装成 `[{type:'text',…}]`，上游会以 `model_param_invalid` 400
    // 拒收整个请求（实测）。
    const hasImage = parts !== undefined
    const combined: Array<Record<string, unknown>> | undefined = pendingToolImages.length > 0 || hasImage
      ? [
        ...(pendingOwnParts ?? []),
        ...(parts ?? (text.length > 0 ? [{ type: 'text', text }] : [])),
      ]
      : undefined
    pendingOwnParts = undefined
    if (deferred) {
      pendingOwnParts = combined ?? (text.length > 0 ? [{ type: 'text', text }] : undefined)
    } else if (combined !== undefined || toolResults.length === 0) {
      // ⚠️ 核心修复：挂起图片与本条内容**同一条**发出，而非让图片单独成一条。
      flushToolImages(combined)
      if (combined === undefined) wire.push({ role: 'user', content: text })
    }
    for (const result of toolResults) {
      // 丢弃孤儿工具结果：没有对应 assistant tool_call 的结果同样会让后端 400。
      if (!keepResultIds.has(String(result.toolCallId))) continue
      // 内嵌图片挂起到其后的 user 消息；文本留在 tool 消息里。
      let resultText = '(no output)'
      if (
        (imageUrls !== undefined
          || (Array.isArray(result.content) && carriesOffloadedImage(result.content)))
        && Array.isArray(result.content)
      ) {
        /**
         * ★★ 内层「全折叠」也要留占位（2026-12-11 独立对抗审计的残余缺口）。
         *
         * 修前判据只有 `imageUrls !== undefined`；而 `collectImages` 刻意跳过折叠图
         * ⇒ 工具结果里的图**全部**折叠时 `imageUrls` 是 `undefined` ⇒ 内层那条
         * 「折叠 ⇒ 占位文本」的分支（`userContentParts` 的递归）永远执行不到
         * ⇒ 模型收到 `(no output)`（「工具没有输出」），真相是「输出里有一张图被省略」。
         *
         * 与共享实现（`openai-compat.ts` 的 `serializeMessages`）**同口径**：
         * 判据补「内层出现折叠图」，映射表缺省时传空 Map（只有折叠图会用到它）。
         */
        const resultParts = userContentParts(result.content, imageUrls ?? new Map())
        if (resultParts !== undefined) {
          pendingToolImages.push(...resultParts.filter((part) => part.type !== 'text'))
          const joined = resultParts
            .filter((part) => part.type === 'text')
            .map((part) => String(part.text))
            .join('')
          // ⚠️⚠️ **有图无文时绝不能落到 `(no output)`**（Issue IKLSB8，与
          // `openai-compat.ts` 同一处同义修复）。`resultParts !== undefined`
          // 的含义是「该工具结果里有内容」，只是内容**不是文本**；原先只在
          // `joined` 非空时改写 `resultText`，纯图片型工具结果于是保留初值
          // `(no output)` ⇒ 模型答「Read 没有返回内容」，用户误判成模型没有
          // 视觉能力。判据用 `resultParts !== undefined`（**有内容**）而不是
          // 「有图」：`[image unavailable]` 占位符也走这条腿，它同样不是没有输出。
          resultText = joined.length > 0 ? joined : TOOL_RESULT_IMAGE_TEXT
        } else {
          resultText = contentToText(result.content) || '(no output)'
        }
      } else {
        resultText = contentToText(result.content) || '(no output)'
      }
      wire.push({
        role: 'tool',
        tool_call_id: String(result.toolCallId),
        content: resultText,
      })
    }
  // ⚠️⚠️ **这里刻意不 flush**（Issue IKLIFH 的关键时序）：图片此刻刚由上面
    // 的 `pendingToolImages.push` 入队，若在此发出就会**单独成一条** user
    // 消息，而提问在再下一条 ⇒ 上游让模型「看不见」。留给下一条 user 消息搭车。
  }
  // 历史末尾的残留：图片与延后正文**必须同一条**，否则上游看不见。
  flushToolImages(pendingOwnParts)
  pendingOwnParts = undefined
  return wire
}

/**
 * 上游把错误放进 **SSE 流内帧**（HTTP 200 + `{error:{message}}`）时抛出的错误。
 *
 * ⚠️ **必须是可识别的独立类型**：换号循环要据此区分「这个账号此刻失败了，
 * 换个号可以重试」与「传输中断 / 用户取消 / 已产出内容后的错误 —— 换号重放
 * 会污染输出」。仅凭 message 文本无法可靠区分。
 *
 * 携带 {@link kind}（已分类）与 {@link detail}（原始 message，用于诊断），
 * 使流内错误与 HTTP 非 2xx 在换号循环里**共享同一套处理**。
 */
class LobsteraiStreamError extends LlmError {
  constructor(
    message: string,
    readonly kind: LobsteraiErrorKind,
    readonly detail: string,
    options?: ErrorOptions,
  ) {
    super(message, kind === 'hard-credit' ? 'QUOTA_EXCEEDED' : 'SERVER', options)
  }
}

/** {@link buildLobsteraiFailure} 的入参。 */
interface LobsteraiFailureInput {
  kind: LobsteraiErrorKind
  status: number
  /** 原始错误体/错误帧 message（诊断用）。 */
  text: string
  model: string
  /** 该失败是否来自流内错误帧（HTTP 200）。 */
  fromStream: boolean
  /** 是否已试遍候选账号（决定文案与错误码）。 */
  exhausted: boolean
}

/**
 * 构造换号循环终止时的最终错误。
 *
 * 三种情形共用（避免三处文案与错误码各自漂移）：
 * 1. **无账号池 / 策略不轮转**：如实报错；
 * 2. **候选耗尽**（池里没有下一个账号，或已达 `MaxRotate` 上限）：
 *    报「所有账号均不可用」并带上**最后一次**的真实原因；
 * 3. **流内错误**：原文是业务 message（如「免费额度已用完，请升级套餐」），
 *    直接呈现，不再套 `errorDetail` 的 JSON 解析（那会原样返回文本，无害但冗余）。
 *
 * ⚠️ 错误码按**最后一次**失败的 kind/status 决定（成组同源）：早期实现把
 * `kind` 留在循环外只算一次，导致「A=402(积分不足) → B=503」时错误码变成
 * SERVER，用户完全看不到真实原因（见 `lobsterai-review-findings.md` S3）。
 */
function buildLobsteraiFailure(input: LobsteraiFailureInput): LlmError {
  const { kind, status, text, model, fromStream, exhausted } = input
  const detail = lobsteraiSafeMessage(text, kind === 'soft-rate' ? '频率限制'
    : kind === 'hard-credit' ? '积分不足' : fromStream ? '上游流式响应错误' : `上游请求失败（HTTP ${status}）`)

  // 额度耗尽是最主要的失败模式，必须用可读文案明确告知（而非泛泛的 HTTP 错误）。
  if (kind === 'hard-credit') {
    const prefix = exhausted
      ? `lobsterai: 模型 ${model} 所有账号均不可用`
      : 'lobsterai: 积分不足'
    return new LlmError(`${prefix}（${detail}）`, 'QUOTA_EXCEEDED', { status })
  }

  if (exhausted) {
    return new LlmError(
      `lobsterai: 模型 ${model} 所有账号均不可用（${detail}）`,
      fromStream ? 'SERVER' : httpErrorCode(status),
      { status },
    )
  }

  return new LlmError(`lobsterai: ${detail}`, fromStream ? 'SERVER' : httpErrorCode(status), { status })
}

/** 将 HTTP 状态码映射为 harness 错误码。 */
function httpErrorCode(status: number): string {
  if (status === 401 || status === 403) return 'AUTH'
  if (status === 429) return 'RATE_LIMIT'
  if (status === 400) return 'INVALID_REQUEST'
  if (status >= 500) return 'SERVER'
  return `HTTP_${status}`
}

/**
 * 判断是否为传输级错误（可重试的 TRANSPORT）。
 *
 * 与 buddy 适配器同源：半开连接与 TCP 重置都会以这些特征出现。
 */
function isTransportError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const message = error.message.toLowerCase()
  if (message.includes('terminated')) return true
  if (error.name.startsWith('UND_ERR_')) return true
  if (message.includes('fetch failed')) return true
  if (message.includes('econnreset') || message.includes('epipe') || message.includes('socket hang up')) return true
  return false
}

/**
 * SSE 空闲超时（毫秒）。
 *
 * 分两阶段：等待首 token 的窗口与两次 chunk 之间的最大静默，均可用环境变量覆盖
 * （便于测试用短超时触发 TIMEOUT 路径）。**每次 `stream()` 调用时读取** ——
 * 模块顶层常量会在 import 时定型，导致测试里设环境变量不生效。
 *
 * 这层保护的必要性：半开 SSE 连接下 `reader.read()` 会永久挂起，
 * adapter 的 generator 永不返回，会话卡死在「运行中」，用户无法恢复。
 */
function resolveFirstTokenTimeoutMs(): number {
  return Number.parseInt(process.env.DSH_LOBSTERAI_SSE_FIRST_TOKEN_TIMEOUT_MS ?? '', 10) || 120_000
}
function resolveChunkTimeoutMs(): number {
  return Number.parseInt(process.env.DSH_LOBSTERAI_SSE_CHUNK_TIMEOUT_MS ?? '', 10) || 120_000
}

/** LobsterAI 模型适配器。使用 Bearer access_token 鉴权，仅支持 SSE。 */
export class LobsteraiAdapter extends LlmAdapter {
  private readonly product: LobsteraiProduct
  private readonly fetchImpl: typeof fetch
  /** 动态模型缓存（首次 listModels 成功后填充）。 */
  private remoteModels: LobsteraiRemoteModel[] | undefined
  /**
   * ⚠️ 上次**成功**读到远端目录的时刻（0 = 从未成功过）。
   *
   * ⚠️ 与 `remoteModels` **并存**、不是替代：`remoteModels` 存「有哪些模型」，
   *    本字段存「何时读到的」。只有 `remoteModels` 时目录**永不刷新**（原行为）。
   */
  private catalogAt = 0
  /**
   * 目录加载闸门：并发去重 + 失败/空结果冷却。
   * 依据见 `src/remote-catalog-gate.ts`（首屏「加载模型巨长」的实测归因）。
   */
  private readonly catalogGate: RemoteCatalogGate
  /**
   * ⚠️ **2026-10-08 Task 7c：三个方法收敛到共享骨架** `createModelCatalog`。
   * 原先 `listModels` / `resolveModel` / `listAllModels` 各写一遍骨架，
   * 现在只剩 `toCatalogEntry`（本家私有形状 + wire/展示名分离的档位）。
   */
  private readonly catalog: ModelCatalog
  /** 远端下发的模型元数据（id → 条目），listModels/resolveModel 共用。 */
  private remoteMeta: ReadonlyMap<string, LobsteraiRemoteModel> = new Map()
  /** 产品级兜底模型索引（`product.fallbackModels` 的 id → 条目）。 */
  private readonly fallbackIndex: ReadonlyMap<string, LobsteraiFallbackModel>
  /**
   * 限免活动候选表（id → 未决候选）。
   *
   * ⚠️ 存的是**未决候选**而不是「此刻的徽标」：徽标必须在 `toCatalogEntry`
   * **现算**（issue #101 的装配时刻判据），否则宿主缓存一次目录读取之后，
   * 活动结束的徽标会挂到进程退出为止。见 docs/agent-notes/promo-badge-issue-101.md。
   */
  private promotionIndex: ReadonlyMap<string, ModelPromotion> = new Map()

  constructor(private readonly options: LobsteraiAdapterOptions) {
    super()
    this.product = options.product ?? LOBSTERAI
    this.fetchImpl = options.fetchImpl ?? fetch
    // 目录落地后通知客户端重读（issue IKJVTF 的缺陷①）。
    this.catalogGate = new RemoteCatalogGate(
      options.onCatalogLoaded === undefined ? {} : { onLoaded: options.onCatalogLoaded },
    )
    this.fallbackIndex = new Map(
      (this.product.fallbackModels ?? []).map((model) => [model.id, model]),
    )
    // ⚠️ 共享骨架（Task 7c）：门控 → 读目录 → 黑名单 → 回填 → 三态。
    this.catalog = createModelCatalog(
      { accountPool: options.accountPool },
      {
        product: this.product,
        loadCatalog: () => this.loadCatalogEntries(),
        syncCatalog: () => this.syncCatalogEntries(),
        /**
         * ★ **强制重拉**（供后台 20 分钟刷新器与「用户改设置」）。
         *
         * ⚠️ 与 `loadCatalog` 的差别：后者内部有 `isCatalogFresh` 判据 ⇒ 新鲜时**不拉**。
         * 本回调要的是「无视新鲜度，强制拉一次」，故先清时刻再调同一个方法 ——
         * **不另写一份拉取逻辑**（那会让两条路的上游行为分叉）。
         */
        refresh: async () => {
          this.catalogAt = 0
          await this.ensureRemoteModels()
        },
        // ⚠️ 未知 id 保守报 `['text']`（见 `inputModalitiesFor`：
        // 「宁可少报能力，也不要报一个服务端不认的模态」）。
        unknownModelInputModalities: () => ['text'] as const,
      },
    )
  }

  /**
   * 描述本适配器拥有的 provider 路由。
   *
   * 对入参做防御性归一化：DSH 会强制校验 `info.id === provider`，而模型设置页
   * 会用该 id 计算 `deriveKeyRef(provider)`（内部调 `provider.toUpperCase()`）。
   * 一旦 provider 不是字符串（上游传入 undefined），直接回退到本产品的 id，
   * 避免 `undefined.toUpperCase is not a function` 在客户端炸开。
   */
  providerInfo(provider: string): LlmProviderInfo {
    const id = typeof provider === 'string' && provider.length > 0 ? provider : this.product.id
    return { id, name: this.product.displayName }
  }

  /**
   * 懒加载远端模型目录（**每 20 分钟**重新拉一次，用户 2026-10-18 的要求）。
   *
   * `listModels` 与 `resolveModel` 共用：`resolveModel` 可能先于 `listModels`
   * 被调用（如直接从历史会话进入），此时同样需要触发一次拉取。
   */
  private async ensureRemoteModels(): Promise<void> {
    const fetchRemote = this.options.fetchRemoteModels
    // ⚠️ `fetchRemote === undefined` 那半边**原样保留** —— 它判的是「有没有远端
    //    可拉」（无凭据/无接线），与新鲜度是两件事。
    if (fetchRemote === undefined) return
    // ⚠️ 判据来源：`isCatalogFresh`（`model-catalog.ts` 的**唯一**实现）。
    // ⚠️ **入口用 `isCatalogFreshFor`**：用户在 Jet Hub 改开关后要**立即**重拉
    //    （规格 §6 的正确性要求，见 `invalidateCatalogCache`）。本方法只有这一处
    //    判据，且它在 gate **之前**（拉不到就用旧值），故整条路径都安全。
    const access = this.options.modelAccess
    const nowMs = this.options.now?.() ?? Date.now()
    if (this.remoteModels !== undefined && !access?.needsRefresh()
      && isCatalogFreshFor(this.product.id, this.catalogAt, nowMs)) {
      return
    }
    // ⚠️ 冷启动全部账号失败时 `merged` 为空 ⇒ `remoteModels` 仍是 undefined，
    //    上面那条早退被短路。若直接交给 catalogGate，重查节奏会落回 gate 的 30s 冷却，
    //    而不是 `access.retryAt` 的 60s 退避（或 40302 的 until）——gate 并不认识
    //    `access.needsRefresh()`。⇒ 这里让 access 的退避同样作用于「尚未有目录」的状态。
    //    ⚠️ 只在池里有账号时约束：账号池为空时接线回落到单凭据 `fetchModels(pool)`，
    //    那条路不归 modelAccess 管（`hasPoolAccounts()` 为 false ⇒ 照常放行）。
    if (this.remoteModels === undefined && access?.hasPoolAccounts() && !access.needsRefresh()) return
    // 闸门：并发去重 + 失败/空结果冷却（依据见 src/remote-catalog-gate.ts）。
    await this.catalogGate.run(async () => {
      const models = await fetchRemote()
      if (models.length === 0) return false
      // ★ 限免候选表与远端目录**同源同换**（**只收有活动的条目**，不制造空候选）。
      // ⚠️ 先算完候选、再一次性落三个字段：中途抛错会让「目录换了、候选还是上
      // 一份」——那时 `toCatalogEntry` 会用旧候选给新条目挂徽标（谁都不会报错）。
      const promotions = new Map<string, ModelPromotion>()
      // ⚠️ 单边窗口（只给起点、或只给终点）必须留一条日志：它的症状与「上游没办活动」
      // 完全同形（都是没有徽标），不留痕就永远诊断不出来。每次成功拉取最多一条，
      // 不按模型刷屏（与下面「起止读不懂」那条同一个闸门）。
      let warnedOneSided = false
      const warnOneSided = (message: string): void => {
        if (warnedOneSided) return
        warnedOneSided = true
        console.warn('[lobsterai] ' + message)
      }
      for (const model of models) {
        const promotion = lobsteraiLimitedFreeCandidate(
          {
            limitedFree: model.limitedFree,
            limitedFreeActive: model.limitedFreeActive,
            validFrom: model.limitedFreeStartMs,
            validUntil: model.limitedFreeEndMs,
            windowUnreadable: model.limitedFreeWindowUnreadable,
          },
          model.id,
          warnOneSided,
        )
        if (promotion !== undefined) promotions.set(model.id, promotion)
      }
      this.remoteModels = models
      this.remoteMeta = new Map(models.map((model) => [model.id, model]))
              /**
         * ★ **落盘（SWR 写盘那一半）** —— 2026-11-20，与 `buddy-adapter` 同款。
         *
         * ⚠️ 本家**只有一个目录来源** ⇒ 「拿到非空目录」即 `complete`
         *（与 `RemoteCatalogGate` 对裸布尔的归一化口径一致：`complete = got`）。
         * 故不需要额外的完整性判据。
         *
         * ⚠️ 只写**非空**目录：空目录若覆盖磁盘上更好的旧缓存，下次启动会更差。
         * 那一层由 `writeCatalogCache` 自己挡（`entries.length === 0` 直接返回 false）。
         */
        this.catalog.rememberForDisk?.(this.syncCatalogEntries())
      this.promotionIndex = promotions
      // ⚠️ 读不懂的起止**必须留一条日志**：这条腿的症状与「上游没办活动」完全同形
      // （都是没有徽标），不留痕就永远诊断不出来（与「目录未声明 maxTokens 时告警一次」
      // 同一条理由）。每次成功拉取最多打一条，不按模型刷屏。
      const unreadable = models.filter((model) => model.limitedFreeWindowUnreadable === true)
      if (unreadable.length > 0) {
        console.warn(
          '[lobsterai] 限免起止无法解析的模型 ' + String(unreadable.length) + ' 个'
          + '（按不动处理，不画徽标、倍率不归零）: ' + unreadable.map((model) => model.id).join(','),
        )
      }
      // ⚠️ **只在成功赋值后**记时刻：失败/空结果不写，否则一次抖动会把上界
      //    刷新掉、下轮还要等满 20 分钟才发现上游没恢复。
      this.catalogAt = this.options.now?.() ?? Date.now()
      return true
    })
  }

  /**
   * 模型接受的输入模态。
   *
   * 远端 `supportsImage` 是权威来源（实测 26 个模型里 19 个为 true）。
   * 远端未声明时**保守报 text**：宁可少报能力（用户改用文本描述），
   * 也不要报一个服务端不认的模态（请求会以 400 失败）。
   */
  private inputModalitiesFor(model: string): readonly ('text' | 'image')[] {
    return this.remoteMeta.get(model)?.supportsImage === true ? ['text', 'image'] : ['text']
  }

  /**
   * 模型的上下文窗口：远端权威值优先，兜底表估值次之。
   *
   * 兜底表统一写 131072，而实测远端多数模型返回 1000000 —— 采信估值会让
   * DSH 在远未用满窗口时就触发上下文压缩。
   */
  private contextWindowFor(model: string): number | undefined {
    return this.remoteMeta.get(model)?.contextWindow ?? this.fallbackIndex.get(model)?.contextWindow
  }

  /**
   * 模型可选的思考档位。
   *
   * ## `id` 与 `name` 的来源**不同**（这是本方法最容易搞错的地方）
   *
   * - **`id` = `openclawLevel`（wire 值）**：DSH 会把选中的 id 原样写进请求体的
   *   `reasoning_effort`，故必须是服务端认的取值。⚠️ wire 侧**没有 `max`** ——
   *   实测直接发 `reasoning_effort: 'max'` 与不带参数**无差异**（走服务端默认），
   *   发 `'xhigh'` 才真正触发最高档。
   * - **`name` = `level`（产品侧档位名）**：纯展示。远端把 `level: 'max'` 映射到
   *   `openclawLevel: 'xhigh'`，用户在产品侧看到的就是 **Max**。
   *
   * ⚠️ **历史缺陷**（用户报障 / Issue #IKHCZF）：早期用 `openclawLevel` 同时查
   * 展示名表，于是最强档显示成 **XHigh**，与产品侧命名 **Max** 不一致 ——
   * 用户按 IDE 里的「Max」找，界面上却只有「XHigh」。
   * 根因是把「wire 值」与「展示名」当成同一个概念。
   *
   * 无 `thinkingConfig` 的模型不声明 `reasoning`，UI 显示「当前模型未提供推理等级」，
   * 而不是给一个发了也没用的档位。
   */
  private reasoningFor(model: string): LlmResolvedModelInfo['reasoning'] {
    const config = this.remoteMeta.get(model)?.thinkingConfig
    if (config === undefined) return undefined
    // defaultEffort 必须落在 efforts 内：DSH 会拿它直接发请求，
    // 给一个不存在的档位比不给更糟。远端数据不一致时退化为不声明默认值。
    // `defaultLevel` 引用的是**产品侧 level**，故先按 level 找到那一档，再取它的 wire 值。
    const defaultWire = config.options.find((option) => option.level === config.defaultLevel)?.openclawLevel
    return {
      efforts: config.options.map((option) => ({
        id: ReasoningEffortId(option.openclawLevel),
        // 展示名优先用**产品侧 `level`**（含 `max`），再回退到按 wire 值查表。
        // 回退分支只为兼容「上游只给 wire 值」的异常形态，正常不会走到。
        name: EFFORT_NAMES[option.level] ?? EFFORT_NAMES[option.openclawLevel] ?? option.level,
      })),
      ...defaultWire !== undefined
        ? { defaultEffort: ReasoningEffortId(defaultWire) }
        : {},
    }
  }

  /**
   * 静态兜底模型目录。
   *
   * **不做 buddy 那样的「以兜底表为准」裁剪**（`reconcileWithFallback`）：
   * LobsterAI 的远端接口是**权威的**（产品兜底表本身就是从它实测抄来的），
   * 远端可用时应完全采信，兜底只在远端整体失败时顶替。
   *
   * ⚠️ 兜底表**不含 `costMultiplier`**：它是编译期快照，而价格会变；
   * 远端整体失败时拿不到权威倍率，此时**不显示**倍率（不猜）。
   */
  private staticFallbackModels(): readonly LobsteraiRemoteModel[] {
    return this.product.fallbackModels.map((model) => ({
      id: model.id,
      name: model.name,
      contextWindow: model.contextWindow,
    }))
  }

  /**
   * 完整模型目录（**不应用用户黑名单**），含最终展示名（倍率）。
   *
   * 设置页必须渲染被关闭的模型（否则用户无法重新打开），而 `listModels` 会按
   * 黑名单过滤掉它们 —— RPC 层只能凭裸 id 补回，展示名与倍率随之丢失
   * （用户报障：「关闭的就没有显示倍率」）。详见 `model.list` 端点的注释。
   *
   * ⚠️ **2026-10-08 Task 7c**：骨架（含上面这条理由）已上移到共享实现
   * `src/model-catalog.ts`，此处只剩委托。
   */
  /**
   * ★ **后台目录刷新器入口**（`src/index.ts` 的 `refreshOf` 调 `adapter.refresh?.()`）。
   *
   * ⚠️⚠️ 必须由适配器**显式转发** `catalog.refresh`：`ModelCatalog`（`model-catalog.ts`）
   *    上的这个成员**不会**自动变成适配器的成员 —— `pruned()` 的 Proxy 只透传
   *    **适配器自己的**成员（`dead-model-store.ts:748-749`）。
   *    漏转发 ⇒ 刷新器「已武装」却对这家**空转**，且**零日志**（`refreshOf` 返回
   *    `undefined` 时静默跳过 —— `index.ts` 的装配注释写着这件事）。
   *    ⚠️ 与 `options.refresh`（HTTP 401 后的**凭据**重取）**不是同一件事**，
   *    两者同名纯属巧合，**不得合并**。
   */
  /**
   * 手动刷新（Jet Hub `model.list { force: true }` 专用）。
   *
   * ⚠️ 冷却只能在**这里**解除：`RemoteCatalogGate.retryAt` 的 30 秒失败冷却
   * 仍必须保护后台 20 分钟刷新器与普通读取路径，不得把 `reset()` 塞进 `refresh()`。
   *
   * 返回 `true` 仅当这一轮确实拿到了可信的远端目录（`catalogAt !== 0`）。
   * 失败时渠道可能退回编译期兜底子集 ⇒ 调用方不得拿它覆盖聚合快照。
   */
  async refreshForPanel(): Promise<boolean> {
    this.catalogGate.reset()
    await this.refresh()
    return this.catalogAt !== 0
  }

  async refresh(): Promise<void> {
    await this.catalog.refresh?.()
  }

  listAllModels() {
    const blocked = this.options.modelAccess?.blockedLabel()
    return this.catalog.listAllModels().map(model => {
      const accountRestrictions = this.options.modelAccess?.restrictions(model.id)
      if (!accountRestrictions?.length) return model
      const remote = this.remoteMeta.get(model.id)
      const upstream = remote && descriptionWithHint(remote)
      // ⚠️ 不改 `name`：倍率/短标签由 displayNameFor 拼好，聚合按**末尾锚定**解析倍率
      //    （` · x倍率` 被挤出末尾会让倍率变成 Infinity）。全号受限是账号级信息，
      //    整句放 `description`（`model.list` 透传），只**追加**、不覆盖上游原文。
      const reason = blocked === undefined ? '' : `${blocked}，请在官方客户端核实状态，避免连续重试。`
      const description = [upstream, reason].filter((part): part is string => part !== undefined && part.length > 0).join('\n')
      return { ...model, accountRestrictions, ...(description ? { description } : {}) }
    })
  }

  /**
   * 把本家条目转成共享骨架的中间结构。
   *
   * ⚠️ 本家三处**真实差异**：
   * 1. `contextWindow` 远端权威值优先、兜底表估值次之（见 `contextWindowFor`）；
   * 2. `maxTokens` **仅当远端声明时**才带（不编造默认值）；
   * 3. `reasoning` 的 `id` 用 **wire 值 `openclawLevel`**、`name` 用**产品侧
   *    `level`** —— 两者来源不同，是本家最容易搞错的地方（见 `reasoningFor`）。
   */
  private toCatalogEntry(model: LobsteraiRemoteModel): CatalogEntry {
    const contextWindow = this.contextWindowFor(model.id)
    const maxTokens = this.remoteMeta.get(model.id)?.maxTokens
    const reasoning = this.reasoningFor(model.id)
    const description = descriptionWithHint(model)
    // ★ 徽标在**装配时刻**现算（issue #101）：候选表里存的是未决活动，
    // 「此刻画不画」是 now 的纯函数。`undefined` ⇒ 整个 `badge` 键缺席
    // （写 `badge: undefined` 会让「没有活动」与「有活动但此刻不在窗口」同形）。
    //
    // ⚠️⚠️ **倍率与徽标必须共用同一个判据、同一次时钟读数**（本 PR 的自审缺陷）：
    // 原实现「徽标看 `promotionRunningAt`、倍率看 `limitedFreeActive` 快照」，
    // 于是「声明了窗口、快照说没开、此刻在窗口内」会装配出一行自相矛盾的东西 ——
    // chip 说「限时免费」，名字却写着 `x0.05`。这正是本仓反复复发的
    // 「一文件两套同义判据」形态：同一个事实（此刻免不免费）有两个出口。
    // 单次读时钟还挡掉边界那一毫秒的另一个分叉：两次 `Date.now()` 可能落在窗口
    // 两侧，徽标按前一个「此刻」、名字按后一个。
    const nowMs = this.options.now?.() ?? Date.now()
    const promotion = this.promotionIndex.get(model.id)
    const freeNow = promotion !== undefined && promotionRunningAt(promotion, nowMs)
    const badge = promotion === undefined ? undefined : promotionBadgeFor([promotion], nowMs)
    return {
      id: model.id,
      // 倍率与限制标签写进 name（**不是** description）：composer 的模型切换菜单只渲染
      // `name`，description 仅用于 /model 弹窗。见 displayNameFor 的说明。
      name: displayNameFor(model, freeNow),
      // ⚠️ `resolveModel` 用**元数据里的 name**（不带倍率）⇒ 显式提供 `bareName`。
      bareName: this.remoteMeta.get(model.id)?.name
        ?? this.fallbackIndex.get(model.id)?.name
        ?? model.name,
      // ⚠️ 远端 `supportsImage` 权威；未声明时**保守报 `['text']`**（不是省略）
      // —— 见 `inputModalitiesFor`：宁可少报能力，也不要报一个服务端不认的模态。
      inputModalities: this.inputModalitiesFor(model.id),
      ...description !== undefined ? { description } : {},
      ...contextWindow !== undefined ? { contextWindow } : {},
      ...maxTokens !== undefined ? { maxTokens } : {},
      ...reasoning !== undefined ? { reasoning } : {},
      ...badge !== undefined ? { badge } : {},
    }
  }

  /**
   * 候选表里下一个会改变徽标的时刻（epoch 毫秒），没有则 undefined。
   *
   * 供全局活动边界播报器排程（`src/index.ts` 的 `edgeSources`）。限免的起止是
   * **绝对时刻**（上游给 ISO 字符串），客户端的做法正是「算最近边界 + `setTimeout`
   * 重拉一次」（asar @32483752）。没有这条，活动一结束徽标最多再挂一个后台刷新
   * 周期（20 分钟）—— 那是 issue #101 点名的「活动过期而用户仍按优惠期选择」。
   *
   * ⚠️ 时钟与 `toCatalogEntry` **同源**（同一个 `options.now`），否则单测里会出现
   * 两个「现在」。⚠️ **零网络**：只读内存里的候选表。
   */
  nextPromotionEdgeAt(nowMs: number = this.options.now?.() ?? Date.now()): number | undefined {
    if (this.promotionIndex.size === 0) return undefined
    return nextPromotionEdgeMs([...this.promotionIndex.values()], nowMs)
  }

  private async loadCatalogEntries(): Promise<readonly CatalogEntry[]> {
    await this.ensureRemoteModels()
    const source = this.remoteModels ?? this.staticFallbackModels()
    return source.map((model) => this.toCatalogEntry(model))
  }

  /**
   * 同步视图（`listAllModels` 用）。
   *
   * ⚠️ **不能** `await ensureRemoteModels()`（同步契约）—— 读 `remoteModels`
   * 缓存，未落地时回退静态兜底表（这正是原实现的语义）。
   */
  private syncCatalogEntries(): readonly CatalogEntry[] {
    const source = this.remoteModels ?? this.staticFallbackModels()
    return source.map((model) => this.toCatalogEntry(model))
  }

  async listModels(_provider: string): Promise<readonly LlmModelInfo[]> {
    const models = await this.catalog.listModels(_provider)
    const access = this.options.modelAccess
    return access ? models.filter(m => access.permitted(m.id)) : models
  }

  /**
   * 解析模型元信息。
   *
   * ⚠️ 原实现里的三处判据（context / maxTokens / reasoning）现已收敛到
   * `toCatalogEntry`；骨架的 `resolveModel` 只做回填与「不声明未知」。
   */
  async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    return this.catalog.resolveModel(provider, model, signal)
  }

  /**
   * 兼容 0.1.1-rc.2：新版 `LlmRuntime.prepareCall()` 会调用
   * `registration.adapter.prepareCall(...)`，而本仓库链接的 dsh-llm 副本
   * 基类尚未提供该方法，缺少时会在每轮请求开始时抛
   * `registration.adapter.prepareCall is not a function`。
   * 与 `BuddyAdapter` 同款 shim。
   */
  async prepareCall(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<{ model: LlmResolvedModelInfo; stream: (options: GenerateOptions) => AsyncIterable<StreamChunk> }> {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options: GenerateOptions) => this.stream(options),
    }
  }

  /** 解析客户端版本号（未注入时用兜底值）。 */
  private async clientVersion(): Promise<string> {
    if (this.options.resolveClientVersion === undefined) return this.product.fallbackClientVersion
    try {
      return await this.options.resolveClientVersion()
    } catch {
      return this.product.fallbackClientVersion
    }
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    // 远端模型元数据必须在**图片能力判定之前**就位（见下方 inputModalitiesFor）：
    // 它决定该模型是否接受图片，而元数据只能从远端目录拿到。
    await this.ensureRemoteModels()

    // 图片能力按**模型**判定（远端 `supportsImage`），不是按 provider 一刀切：
    // 实测 26 个模型里 19 个支持图片，7 个纯文本。对不支持的模型明确报错
    // 而不是静默丢弃（静默丢弃会让用户以为模型看到了图片）。
    //
    // 注意这里**不能**放宽成「总是接受」：DSH 在 LlmRuntime 里按适配器播报的
    // `inputModalities` 决定要不要把图片投影成文本占位符，声明支持就必须真支持。
    const access = this.options.modelAccess
    if (access && !access.permitted(options.model)) {
      const blocked = access.blockedLabel()
      if (blocked) throw new LlmError('lobsterai: ' + blocked + '，请在官方客户端核实状态，避免连续重试。', 'PERMISSION')
      const rules = access.restrictions(options.model)
      const reason = rules.some(r => r.reason === 'membership') ? '该模型需要有效订阅' : '当前账号不可用'
      throw new LlmError(`lobsterai: ${options.model} ${reason}`, 'PERMISSION')
    }
    const imageRefs = new Map<string, unknown>()
    for (const message of options.messages) {
      if (Array.isArray(message.content)) collectImages(message.content, imageRefs)
    }
    let imageUrls: Map<string, string> | undefined
    if (imageRefs.size > 0) {
      if (!this.inputModalitiesFor(options.model).includes('image')) {
        throw new LlmError(
          `lobsterai: 模型 "${options.model}" 不支持图片输入`,
          'UNSUPPORTED_CONTENT',
        )
      }
      if (this.options.readImage === undefined) {
        throw new LlmError('lobsterai: 图片输入需要附件服务', 'UNSUPPORTED_CONTENT')
      }
      // 保留**空 Map**（而非降级为 undefined）：图片存在但全部读取失败时，
      // 空 Map 仍会让 userContentParts 产出 [image unavailable] 占位符。
      imageUrls = new Map()
      const readImage = this.options.readImage
      for (const [id, ref] of imageRefs) {
        // ⚠️ 先试**请求版本**（缩放），拿不到才发原图 —— 见 projectRequestImage。
        const projected = await projectRequestImage(ref, {
          readImageRequest: this.options.readImageRequest,
          pixelBudget: this.product.imagePixelBudget,
          maxBytes: this.product.imageMaxBytes,
        })
        const image = projected ?? await readImage(ref)
        if (image === undefined) continue
        imageUrls.set(id, `data:${image.mediaType};base64,${Buffer.from(image.data).toString('base64')}`)
      }
    }

    const selection: { accountId?: string } = {}
    let credential = await this.options.resolveCredential(options.model, options.sessionId, selection)
    if (!credential?.access_token) {
      throw new LlmError('lobsterai: no usable credential; log in first', 'MISSING_CREDENTIAL')
    }
    const pool = this.options.accountPool
    let currentAccountId = selection.accountId ?? ''
    if (!currentAccountId && pool) {
      currentAccountId = await pool.findAccountIdByCredential(this.product.id, credential.access_token)
    }
    if (currentAccountId) reportLedgerAccount(this.product.id, currentAccountId)
    const renew = async (previous: LobsteraiCredential) => {
      if (lobsteraiPaused(pool, currentAccountId)) {
        throw new LobsteraiRestrictionError('LobsterAI 账号受限，已暂停访问，请通过官方客户端或官网核实。')
      }
      const next = await this.options.refresh(currentAccountId, previous)
        ?? (currentAccountId ? undefined : await this.options.resolveCredential(options.model, options.sessionId))
      if (!next?.access_token) throw new LlmError('lobsterai: 凭据已失效，请重新登录', 'AUTH')
      return next
    }
    if (isLobsteraiExpired(credential)) credential = await renew(credential)

    // 3. 构造请求体
    const messages = serializeMessages(options.messages, imageUrls)
    if (options.system !== undefined && options.system.length > 0) {
      messages.unshift({ role: 'system', content: options.system })
    }
    const tools = options.tools?.map((tool) => ({
      type: 'function' as const,
      function: { name: tool.name, description: tool.description, parameters: tool.parameters },
    }))
    const bodyObj: Record<string, unknown> = {
      model: options.model,
      messages,
      // **恒为 true**：上游只支持 SSE，stream:false 会返回 500
      // （`client.go:168-195` prepareChatBody 强制改写）。
      stream: true,
    }
    if (tools !== undefined && tools.length > 0) bodyObj.tools = tools
    // 关于 `tool_choice`：Go 桥接层要把它归一化（`""` / `"none"` / `null`
    // 一律删除，见 `client.go:176-189` 的 `prepareChatBody`），那是因为它
    // **转发任意 OpenAI SDK 客户端发来的原始 body**，无法预知里面写了什么。
    //
    // 本适配器是自己构造 body：DSH 的 `GenerateOptions` 根本没有 `toolChoice`
    // 字段（见 dsh-llm 的 types.d.ts），所以 `tool_choice` 天然不会出现 ——
    // 目标状态（字段缺席）已经达成，无需再写一段无效的归一化代码。
    if (options.temperature !== undefined) bodyObj.temperature = options.temperature
    /**
     * 会话自动命名（`purpose: 'session-title'`）的思考与预算决策（issue IKKVDH）。
     *
     * DSH 用 **64 token** 发标题请求且**不传 `reasoningEffort`**，而宿主会把
     * 本模型的默认档注入进来。本家档位来自远端 `thinkingConfig.options[]`
     * （产品侧 `level` 含 `off`，wire 值见 `openclawLevel`）⇒ 声明了 `off`
     * 的模型**关得掉**；没声明的（无 `thinkingConfig`）则只能抬预算兜底。
     *
     * ⚠️ 判据用 **wire 值**（`openclawLevel`），因为下发的是它 ——
     * 与 `reasoningFor` 里 `id` 的取值同源。
     */
    const titlePlan = planSessionTitleThinking({
      purpose: options.purpose,
      requestedEffort: options.reasoningEffort === undefined ? undefined : String(options.reasoningEffort),
      declaredEfforts: (this.remoteMeta.get(options.model)?.thinkingConfig?.options ?? [])
        .map((option) => option.openclawLevel),
      maxTokens: options.maxTokens,
    })
    if (titlePlan.maxTokens !== undefined) bodyObj.max_tokens = titlePlan.maxTokens
    if (options.stop !== undefined && options.stop.length > 0) bodyObj.stop = options.stop
    // 思考等级：仅在调用方显式传入时透传，不主动补档
    // （buddy 那套「deepseek 系必须补档否则不思考」是针对腾讯后端的实测，
    // 未在 LobsterAI 上验证，照搬会造成非法参数 400）。
    //
    // ⚠️ 标题请求改走 `titlePlan.effort`（该模型声明了 `off` 时就是它）。
    if (titlePlan.effort !== undefined) {
      bodyObj.reasoning_effort = titlePlan.effort
    }
    // **不发 prompt_cache_key**：那是腾讯后端的前缀缓存机制，此处未实测支持。
    const body = JSON.stringify(bodyObj)

    const sendChecked = async (current: LobsteraiCredential): Promise<Response> => {
      if (lobsteraiPaused(pool, currentAccountId)) {
        throw new LobsteraiRestrictionError('LobsterAI 账号受限，已暂停访问，请通过官方客户端或官网核实。')
      }
      const result = await this.send(current, body, options)
      if (!result.ok || result.headers.get('content-type')?.includes('application/json')) {
        const raw = await result.clone().text()
        let payload: unknown
        try { payload = JSON.parse(raw) } catch { payload = { message: raw } }
        const reason = lobsteraiRestriction(payload)
        if (reason) await stopLobsterai(pool, currentAccountId, reason)
        // ⚠️ **只有 `lobsteraiRestriction` 命中才「停用 + 不换号」**。
        // 普通 403 / `subscription_required` 是单账号 / 单模型权限（池里别的号
        // 可能有会员）或 WAF/CDN 抖动 —— 恢复旧路径：401/403 先续期一次重试，
        // 仍失败再按 classifyLobsteraiError / shouldRotateLobsteraiAccount 换号。
      }
      return result
    }
    let response = await sendChecked(credential)
    if (!response.ok && (response.status === 401 || response.status === 403)) {
      credential = await renew(credential)
      response = await sendChecked(credential)
    }

    // 5. 统一的重试循环：**HTTP 非 2xx 与流内错误帧都参与换号**。
    //
    // ⚠️ 这是用户报障「一个账号用完出错但没有切换」的**根因**。
    // 额度耗尽是以 **HTTP 200 + SSE 流内错误帧** 表达的（Web 上那句
    // 「lobsterai: 免费额度已用完，请升级套餐」正是 `consumeSse` 里
    // `data.error.message` 的产物），而早期实现把整个换号循环放在
    // `if (!response.ok)` **之内** —— 流内错误在消费阶段才抛出，
    // 根本走不到换号逻辑，于是池里还有可用账号也不会被尝试。
    //
    // 现在两种失败模式共用同一个循环与同一套成组状态（status / kind / text
    // 必须同源），换号、记徽章、上限与错误构造都只有一份实现。
    const tried = new Set<string>(access?.excluded(options.model))
    if (currentAccountId) tried.add(currentAccountId)

    // 当前这次失败的**成组**状态（三者必须同源，见下方说明）。
    let lastStatus = response.status
    let lastKind: LobsteraiErrorKind = 'none'
    let lastText = ''
    /** 本次失败是否来自流内错误帧（决定错误文案与错误码的映射）。 */
    let lastFromStream = false

    for (let attempt = 0; ; attempt++) {
      if (response.ok) {
        // 消费流。**只有在尚未产出任何内容时才允许换号** —— 见下方 catch 的说明。
        let emitted = false
        try {
          for await (const chunk of this.consumeSse(response, options)) {
            emitted = true
            yield chunk
          }
          return
        } catch (error) {
          // 传输/超时错误：如实抛出，由 harness 决定是否重试整个回合（不在这里换号）。
          if (error instanceof LobsteraiRestrictionError) {
            await stopLobsterai(this.options.accountPool, currentAccountId, error.message)
          }
          if (!(error instanceof LobsteraiStreamError)) throw error

          // ⚠️ **已产出内容后绝不能换号**（真实缺陷，2026-09-23 修复）。
          //
          // 换号会重放一次请求，而新的 `consumeSse` 是**全新的生成器** ——
          // 它的 `nextIndex` 从 0 重新开始，于是会**再发一次
          // `block-start(index=0)`**。DSH 对重复块索引是**硬失败**：
          //
          //   `dsh-llm/lib/invariant.js`:
          //     case "block-start":
          //       if (open.has(chunk.index)) fail(`LLM stream repeated block-start index ${chunk.index}`)
          //
          // 也就是说：已产出内容后换号不仅会把两个账号的正文拼在一起，
          // 还会把「额度耗尽」这个可读错误升级成 harness 的 invariant 崩溃 ——
          // 比不换号更糟（用户看到一个与真实原因无关的内部错误）。
          //
          // 此时如实抛出即可：harness 会重试整个回合，而在那次请求里
          // 本账号的失败通常发生在**首帧**（尚未产出内容），可干净换号。
          if (emitted) throw new LlmError(error.message, error.kind === 'hard-credit' ? 'QUOTA_EXCEEDED' : 'SERVER')

          // 流内业务错误（如额度耗尽）且**尚未产出任何内容**：换号重试。
          // 这正是用户报障「一个账号用完出错但没有切换」的修复点 ——
          // 额度耗尽的错误帧是流里的**第一帧**，此前却因为整段换号逻辑
          // 位于 `if (!response.ok)` 之内而完全走不到。
          lastFromStream = true
          lastStatus = response.status
          lastKind = error.kind
          lastText = error.detail
        }
      } else {
        lastFromStream = false
        lastText = await response.text().catch(() => '')
        lastStatus = response.status
        lastKind = classifyLobsteraiError(lastStatus, lastText)
      }

      // 用**本轮**的 kind 判断是否该记徽章：只有 Go 里真正 `Cooldown(...)`
      // 的三类才记（见 `recordsLobsteraiRateLimit` 的说明），且必须记在
      // **真正失败的那个账号**上 —— currentAccountId 在下面会被推进到下一个账号。
      if (lastStatus === 401) throw new LlmError('LobsterAI 登录已失效，请重新登录', 'AUTH', { status: 401 })
      if (currentAccountId && recordsLobsteraiRateLimit(lastKind)) {
        // 两层取值：优先 `parseRateLimitError` 从错误体里抠出**服务端声明的**
        // 重置时刻；抠不到则用本地兜底。两者都要能落地 ——
        // 若在抠不到时直接跳过记录，UI 上就不会出现任何限流标记，
        // 「重测/重置」按钮也就无从操作。
        const parsed = parseRateLimitError(lastText, options.model)
        await this.options.accountPool!.updateModelRateLimit(
          currentAccountId,
          parsed?.modelId ?? options.model,
          // `parseRateLimitError` 内部要求错误体是 JSON（它 `JSON.parse` 取 msg），
          // 而部分上游/网关会用**纯文本** 429。此时它返回 null，这里用
          // 「1 小时后」兜底 —— 与它自己 JSON 路径下的 fallback 同一口径，
          // 也与本插件「标记只是快照、可主动重测」的语义一致。
          parsed?.resetTimeMs ?? Date.now() + LOBSTERAI_RATE_LIMIT_FALLBACK_MS,
        )
      }

      // 无账号池（或策略判定不该轮转）：如实报错，不做换号。
      if (!this.options.accountPool || !shouldRotateLobsteraiAccount(lastKind)) {
        throw buildLobsteraiFailure({
          kind: lastKind, status: lastStatus, text: lastText,
          model: options.model, fromStream: lastFromStream, exhausted: false,
        })
      }

      // 换号次数上限，对齐 Go 的 `MaxRotate`（`handler.go:190` 的
      // `for i := 0; i < h.cfg.MaxRotate; i++`，默认值 3 见
      // `server.NewHandler`）。防雪崩：账号池很大时若逐个试完，
      // 一次用户请求会打出 N 个上游请求，放大延迟与额度消耗。
      //
      // ⚠️ **减 1**：Go 的循环计数**包含首个账号**（它每次迭代都
      // `PickExcluding` 取一个号），而本适配器在进入这个循环**之前**
      // 已经用首个凭据发过一次请求了。若这里不减，总请求数会变成
      // 1 + MaxRotate = 4，比 Go 多一次。
      if (attempt >= LOBSTERAI_MAX_ROTATE - 1) {
        throw buildLobsteraiFailure({
          kind: lastKind, status: lastStatus, text: lastText,
          model: options.model, fromStream: lastFromStream, exhausted: true,
        })
      }

      // 必须把 `tried` 传给池：失败类别为 5xx / 请求错误时**不写限流标记**
      // （它们不是限流，不该留徽章），刚失败的账号仍是池里排序第一，
      // 不排除就会拿回同一个账号、命中下面的 `tried.has` 而**立即 break**
      // —— 换号形同虚设。对齐 Go 的 `PickExcluding(tried)`（`pool.go:131`）。
      for (const id of access?.excluded(options.model) ?? []) tried.add(id)
      const next = await this.options.accountPool.getAvailableAccount<LobsteraiCredential>(
        this.product.id, options.model, tried,
      )
      if (!next || tried.has(next.entry.id)) {
        throw buildLobsteraiFailure({
          kind: lastKind, status: lastStatus, text: lastText,
          model: options.model, fromStream: lastFromStream, exhausted: true,
        })
      }
      tried.add(next.entry.id)
      credential = next.credential
      currentAccountId = next.entry.id
      if (isLobsteraiExpired(credential)) credential = await renew(credential)
      response = await sendChecked(credential)
      if (response.status === 401) {
        credential = await renew(credential)
        response = await sendChecked(credential)
      }
    }
  }

  /** 发起一次 chat 请求；网络失败映射为可重试的 TRANSPORT 错误。 */
  private async send(
    credential: LobsteraiCredential,
    body: string,
    options: GenerateOptions,
  ): Promise<Response> {
    const clientVersion = await this.clientVersion()
    const headers = new Headers(lobsteraiChatHeaders(credential, this.product, clientVersion))
    try {
      return await this.fetchImpl(`${this.product.apiBase}${LOBSTERAI_CHAT_PATH}`, {
        method: 'POST',
        headers,
        body,
        signal: options.signal,
      })
    } catch (error) {
      if (options.signal?.aborted) throw error
      if (isTransportError(error)) {
        throw new LlmError('lobsterai: transport error', 'TRANSPORT')
      }
      throw error
    }
  }

  /**
   * 消费 SSE 响应并产出 `StreamChunk`。
   *
   * 上游返回标准 OpenAI SSE。移植了 Go 侧 `Aggregate` 的三处兼容处理：
   * 1. **容忍 `data:` 后无空格**（`sse.go:37-39` 注释写明「龙虾上游实测无空格」）——
   *    这里靠 `line.slice(5).trim()` 天然兼容两种形态；
   * 2. `reasoning_content` 单独成块（`sse.go:74-76`）；
   * 3. `tool_calls` 按 `index` 合并（首片带 id/name，后续只带 arguments 片段）。
   *
   * 额外保留 buddy 适配器里两条实测得出的防坑规则（与厂商无关，属协议层）：
   * - **`function.name` 只允许非空覆盖**：后续分片带空串 `""`，
   *   直接覆盖会清空已解析出的工具名 → `unknown tool ""`；
   * - **`finish_reason` 映射顺序**：`length` / 中途断流 / 参数残缺一律归为
   *   `max-tokens`，否则 harness 会执行残缺 JSON 参数并污染会话历史。
   */
  private async *consumeSse(
    response: Response,
    options: GenerateOptions,
  ): AsyncIterable<StreamChunk> {
    if (!response.body) throw new LlmError('lobsterai: empty model response body', 'EMPTY_RESPONSE')

    const blocks: Array<{ index: number; kind: 'text' | 'reasoning'; text: string }> = []
    let nextIndex = 0
    /**
     * 思考死循环检测（见 `createReasoningLoopDetector`）。命中后丢弃后续
     * reasoning 增量，收尾时发截断后的 block，并让 finish 报 max-tokens。
     *
     * 与 buddy 同因：`reasoning_tokens` **计入** `completion_tokens`，思考陷入
     * 病态重复就把输出额度烧光、正文零产出，而 `finish` 若是 `stop`，UI 上
     * 完全看不出错误。
     */
    const loopGuard = isReasoningLoopGuardEnabled() ? createReasoningLoopDetector() : undefined
    let loopDetected = false
    /**
     * **正文**死循环检测（**独立实例**，见 `createReasoningLoopDetector`）。
     *
     * 真实缺陷（用户报障，2026-09-25）：唯一活动 session 出现**正文**循环，
     * 而旧实现只在 reasoning 分支调 `observe` → 正文循环完全看不见。
     *
     * ⚠️ 两个实例不可合并：判据看尾部 3000 字符窗口的行去重率，两条通道
     * 混进同一窗口会互相稀释，使守卫双双失效。
     *
     * ⚠️ 语义差异：实测正文循环的工具调用在循环正文**之后**到达且有效，
     * 故正文守卫**只截断文本**，绝不 `reader.cancel()`、绝不改 finish reason。
     */
    const proseLoopGuard = isReasoningLoopGuardEnabled() ? createReasoningLoopDetector() : undefined
    /** DSML 标记归一化器（见 sse.ts）；**每流一实例**，待定缓冲是跨帧状态。 */
    const dsmlFix = createDsmlMarkerNormalizer()
    let proseLoopDetected = false
    // ⚠️ 此处**曾有** `proseHasThinkTag` 门禁变量，2026-09-27 **删除**。
    // 逐帧探测在跨帧时必然漏判（实测二分帧 7/11 漏）→ 收尾不切分 → 标签泄漏。
    // 现改为收尾**无条件**调用 `splitThinkTaggedContent`。
    /**
     * 纯空白思考抑制器（见 `createBlankReasoningSuppressor`）。与 `blocks` /
     * `loopGuard` 同生命周期：**每个 `stream()` 调用建一个实例**。
     *
     * 为什么必须延后建块：`BlockAssembler` 在**没有 `block-end`** 时同样会用
     * `partial.text` 组装出块，故只在出口过滤挡不住空 Think 块 —— 必须从一开始
     * 就不发任何 chunk（与「空名字 tool_call」同型修法）。
     */
    const suppressor = createBlankReasoningSuppressor()
    const toolCalls = new Map<number, {
      index: number
      text: string
      callId?: string
      name?: string
      /** 是否已发过 `block-start`（名字可用的那一刻才发，见下方 tool_calls 分支）。 */
      announced: boolean
    }>()
    const toolOrder: number[] = []
    const toolIds = new Map<number, string>()
    let buffer = ''
    let streamEnded = false
    let finishReason: 'stop' | 'tool_calls' | 'length' | undefined
    /**
     * 是否已通过 `delta.content` 收到过正文。
     *
     * 用途与 Go 的 `gotAnyContent`（`sse.go:72,98`）一致：一旦为 true，
     * 就不再采纳 `message.content` 这条兼容回退路径，避免两种下发形态
     * 同时出现时把内容重复拼接。
     */
    let gotAnyContent = false
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let firstTokenReceived = false

    try {
      for (;;) {
        if (streamEnded) break
        let result
        try {
          const timeoutMs = firstTokenReceived ? resolveChunkTimeoutMs() : resolveFirstTokenTimeoutMs()
          const phase = firstTokenReceived ? 'chunk' : 'first-token'
          result = await readWithIdleTimeout(reader, timeoutMs, 'lobsterai', options.signal, phase)
          if (!result.done) firstTokenReceived = true
        } catch (error) {
          if (options.signal?.aborted) throw error
          if (error instanceof LlmError) throw error
          if (isTransportError(error)) {
            throw new LlmError('lobsterai: sse transport error', 'TRANSPORT')
          }
          throw error
        }
        if (result.done) break
        buffer += decoder.decode(result.value, { stream: true })
        let newline: number
        while ((newline = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, newline).trim()
          buffer = buffer.slice(newline + 1)
          if (!line.startsWith('data:')) continue
          // 兼容 "data: {...}" 与 "data:{...}"（上游实测无空格）。
          const payload = line.slice(5).trim()
          if (payload === '[DONE]') {
            streamEnded = true
            break
          }
          let data: {
            error?: { message?: string }
            choices?: Array<{
              delta?: {
                content?: string
                reasoning_content?: string
                tool_calls?: Array<{
                  index?: number
                  id?: string
                  function?: { name?: string; arguments?: string }
                }>
              }
              /** 有的上游把完整消息放在 message 而非 delta（对齐 sse.go:97-102）。 */
              message?: { content?: string }
              finish_reason?: string
            }>
            usage?: {
              prompt_tokens?: number
              completion_tokens?: number
              prompt_tokens_details?: {
                cached_tokens?: number
                cache_write_tokens?: number
              }
              completion_tokens_details?: { reasoning_tokens?: number }
              prompt_cache_hit_tokens?: number
            }
          }
          try {
            data = JSON.parse(payload)
          } catch {
            continue
          }
          const restriction = lobsteraiRestriction(data)
          if (restriction) throw new LobsteraiRestrictionError(restriction)
          if (data.error !== undefined) {
            // ⚠️ 必须抛**可分类的** `LobsteraiStreamError`：额度耗尽正是以
            // 这个形态下发的（HTTP 200 + `{error:{message:'免费额度已用完，请升级套餐'}}`），
            // 而早期这里抛的是裸 `LlmError`（固定 SERVER），换号循环
            // 既看不到它、也无法判断该不该换号 —— 用户报障
            // 「一个账号用完出错但没有切换」的直接原因。
            const detail = typeof data.error?.message === 'string' ? data.error.message : ''
            throw new LobsteraiStreamError(
              'lobsterai: ' + lobsteraiSafeMessage(detail, '上游流式响应错误'),
              classifyLobsteraiStreamError(detail),
              detail,
            )
          }
          const choice = data.choices?.[0]
          const delta = choice?.delta
          if (typeof choice?.finish_reason === 'string') {
            finishReason = choice.finish_reason as 'stop' | 'tool_calls' | 'length'
          }
          // `message.content` 只是**兼容回退**：有的上游把完整消息放在 message
          // 而非 delta 里（对齐 `sse.go:97-102`）。它与 delta 是**互斥**的两种
          // 下发形态，不能同时采纳 —— 一旦某个 chunk 既有 delta.content 又有
          // message.content，无守卫的 `??` 会把两段都拼进去。
          //
          // Go 用 `&& !gotAnyContent`（`sse.go:98`，标志位在 `sse.go:72`
          // 每次写入 delta.content 时置 true）表达「只要已经收到过正文，
          // 就再也不采纳 message 形态」。这里照搬该语义。
          // 注意 `typeof === 'string'` 而非 `!== undefined`：真实线上形态里
          // 一个模型要么走 content、要么走 reasoning_content，**另一侧恒为
          // `null`**（实测 335 帧中 content=null 有 227 帧）。只判 undefined
          // 会让 `.length` 在 null 上崩溃，表现为「每轮对话第一帧就报
          // Cannot read properties of null」。
          const deltaContent = delta?.content
          const textDelta = typeof deltaContent === 'string' && deltaContent.length > 0
            ? deltaContent
            : (!gotAnyContent && typeof choice?.message?.content === 'string' ? choice.message.content : undefined)
          if (textDelta !== undefined && textDelta.length > 0) {
            if (typeof deltaContent === 'string' && deltaContent.length > 0) gotAnyContent = true
            let block = blocks.find(candidate => candidate.kind === 'text')
            if (block === undefined) {
              block = { index: nextIndex++, kind: 'text', text: '' }
              blocks.push(block)
              yield { type: 'block-start', index: block.index, blockType: 'text' }
            }
            // 正文死循环守卫（见 `proseLoopGuard` 注释）。与思考守卫的差异：
            // 命中后**只停止累积与发射**，绝不 `reader.cancel()`、绝不改
            // finish reason —— 工具调用在循环正文之后到达且有效。
            if (proseLoopGuard !== undefined) {
              if (proseLoopGuard.observe(textDelta)) proseLoopDetected = true
            }
            // ⚠️ **不要在这里逐帧探测 think 标签**（2026-09-27 移除）：
            // 跨帧必然漏判（实测二分帧 7/11 漏）→ 收尾不切分 → 标签泄漏。
            // 改为收尾无条件调用 `splitThinkTaggedContent`。
            if (!proseLoopDetected) {
              // ⚠️ **先归一化再累积**（2026-10-13，见 sse.ts 注释）：坏标记
              //    `<｜｜DSML｜｜` 若不修，宿主解析不了 ⇒ 工具调用当正文。
              const fixedDelta = dsmlFix.push(textDelta)
              block.text += fixedDelta
              if (fixedDelta.length > 0) {
                yield { type: 'text-delta', index: block.index, text: fixedDelta }
              }
            }
          }
          // 同样必须用 `typeof === 'string'`：`reasoning_content` 也会显式返回
          // null（实测 335 帧中 107 帧为 null）。
          if (typeof delta?.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
            // 死循环守卫：命中后不再累积、不再发射。
            //
            // ⚠️ 这里**只跳过发射**：真正的止损（`reader.cancel()` + `break`）在
            // 本 chunk 的行循环**全部处理完之后**、外层 `for (;;)` 末尾执行（见下方
            // ★ 止损块）—— 这样同一 chunk 里已到达的 usage / [DONE] 仍会被处理。
            //
            // ⚠️ 也**不能用 `continue`**（Task 2 审查发现，已独立复现）：它会
            // 连带跳过本帧位于 reasoning 分支**之后**的 `usage`，导致 token
            // 记账静默丢失。故用 `if (!loopDetected)` 守卫分支体。
            if (loopGuard !== undefined) {
              if (loopGuard.observe(delta.reasoning_content)) loopDetected = true
            }
            if (!loopDetected) {
              // 纯空白思考：`emit === undefined` ⇒ 本片一个 chunk 都不发，
              // 于是既不建块、也不消耗 `nextIndex`（见 helper 注释）。
              const emit = suppressor.feed(delta.reasoning_content)
              if (emit !== undefined) {
                let block = blocks.find(candidate => candidate.kind === 'reasoning')
                if (block === undefined) {
                  block = { index: nextIndex++, kind: 'reasoning', text: '' }
                  blocks.push(block)
                  yield { type: 'block-start', index: block.index, blockType: 'reasoning' }
                }
                // ⚠️ **整块回写**（赋值，不是 `+=`）：helper 内部已累积全部文本。
                block.text = suppressor.text()
                yield { type: 'reasoning-delta', index: block.index, text: emit }
              }
            }
          }
          for (const call of delta?.tool_calls ?? []) {
            const wireIndex = call.index ?? 0
            if (typeof call.id === 'string' && call.id.length > 0) toolIds.set(wireIndex, call.id)
            const callId = toolIds.get(wireIndex) ?? `call_${wireIndex}`
            let block = toolCalls.get(wireIndex)
            if (block === undefined) {
              block = { index: nextIndex++, text: '', callId, announced: false }
              toolCalls.set(wireIndex, block)
            }
            block.callId = callId
            // 只允许非空名字覆盖：后续分片带空串 "" 会清空首个分片解析出的工具名，
            // 表现为 `unknown tool ""`。
            if (typeof call.function?.name === 'string' && call.function.name.length > 0) {
              block.name = call.function.name
            }
            const fragment = call.function?.arguments ?? ''
            block.text += fragment
            // ⚠️ **名称为空前不发射任何 chunk**（与 `openai-compat.ts` /
            // `buddy-adapter.ts` 同因同修）。只跳过收尾的 `block-end` 不够 ——
            // `BlockAssembler` 会把没有 block-end 的 partial 也组装成
            // `name:''`，污染会话后让腾讯系端点以 400 code 11133 拒绝之后每一次请求。
            if (!block.announced) {
              if (!hasUsableToolName(block.name)) continue
              block.announced = true
              toolOrder.push(block.index)
              yield { type: 'block-start', index: block.index, blockType: 'tool-call' }
              yield {
                type: 'tool-call-delta',
                index: block.index,
                id: ToolCallId(callId),
                name: block.name!,
                argumentsDelta: block.text,
              }
              continue
            }
            yield {
              type: 'tool-call-delta',
              index: block.index,
              id: ToolCallId(callId),
              ...block.name !== undefined ? { name: block.name } : {},
              argumentsDelta: fragment,
            }
          }
          if (data.usage) {
            const promptTokens = data.usage.prompt_tokens ?? 0
            // 缓存命中字段有多处来源，取首个有值的（与 buddy 侧同口径）。
            const cachedTokens = readCacheTokenCount(data.usage.prompt_tokens_details?.cached_tokens)
              ?? readCacheTokenCount(data.usage.prompt_cache_hit_tokens)
            const cacheWriteTokens = readCacheTokenCount(data.usage.prompt_tokens_details?.cache_write_tokens)
            const reasoningTokens = data.usage.completion_tokens_details?.reasoning_tokens
            // 上游 prompt_tokens 含 cache write，必须从 input 扣除（prompt_tokens_details 是 prompt 的 breakdown）。
            const inputTokens = Math.max(0, promptTokens - (cachedTokens ?? 0) - (cacheWriteTokens ?? 0))
            const outputTokens = data.usage.completion_tokens ?? 0
            yield {
              type: 'usage',
              usage: {
                // inputTokens 只计**未命中缓存**的部分，命中部分单列
                // cacheReadTokens，否则缓存命中率显示会偏大。
                inputTokens,
                outputTokens,
                // DSH normalizeUsage 要求 totalTokens 覆盖互斥的 input/cache/output 总和。
                totalTokens: inputTokens + outputTokens + (cachedTokens ?? 0) + (cacheWriteTokens ?? 0),
                ...cachedTokens !== undefined ? { cacheReadTokens: cachedTokens } : {},
                ...cacheWriteTokens !== undefined && cacheWriteTokens > 0 ? { cacheWriteTokens } : {},
                ...reasoningTokens !== undefined && reasoningTokens > 0 ? { reasoningTokens } : {},
              },
            }
          }
        }
        // ★ 止损（终审 C1）：命中死循环后**中止上游**，否则 128000 token 照烧。
        // 原实现只跳过下行累积/发射，`for (;;)` 仍把流读到底 —— 实测上游
        // 200 帧被读 200 帧（守卫在 ~2304 字符即命中，99.5% 的额度仍被消耗）。
        //
        // ⚠️ 位置：内层行循环**之后**、外层 `for (;;)` 末尾 —— 同一 chunk 里已到达
        // 的 `usage` / `[DONE]` 因此仍会被处理，但命中后**立即**退出，不再读下一块。
        //
        // ⚠️ 只 cancel **reader**，绝不 abort `options.signal`：后者是调用方信号，
        // abort 会被上层报成「用户取消」而非**标记为不完整**的 `max-tokens`
        // （DSH 在 `max-tokens` 时**不自动重试**，由用户/上层决定是否继续）。
        // ⚠️ `.catch(() => {})` 不可省：连接已断时 `cancel()` 会抛错，不吞掉会把
        // 「正常止损」变成一次失败。
        if (loopDetected) {
          await reader.cancel().catch(() => {})
          break
        }
      }
    } finally {
      reader.releaseLock()
    }

    /**
     * 本次响应**实际会发出的 `block-end` 数量**（＝真正落进 assistant 消息的块数）。
     *
     * ⚠️ **不能写成 `blocks.length`**：`blocks` 里可能留着**不会发出**的条目 ——
     * 纯空白思考块（已被 `suppressor` 压制，连 `block-start` 都没发）、
     * 或被清洗成空串的块。用 `blocks.length` 会把「零块响应」误判成「有块」，
     * 于是静默结束的缺陷原样保留。
     *
     * 故此处**在每个 `block-end` 的发射点自增**，与下面三段发射逻辑逐条对齐。
     */
    let blockCount = 0
    /** 本步**最终发出的正文**，供 finish 归类判定「是否被上游停止串截断」。 */
    let emittedProse = ''
    // 按创建顺序关闭每个块
    const textBlock = blocks.find(block => block.kind === 'text')
    for (const index of toolOrder) {
      const block = [...toolCalls.values()].find(candidate => candidate.index === index)!
      blockCount += 1
      yield {
        type: 'block-end',
        index,
        block: {
          type: 'tool-call',
          id: ToolCallId(block.callId ?? ''),
          name: block.name!,
          // 仅把「无参数工具下发的空分片」补成 {}；**残缺参数保持原样**，
          // 由 max-tokens 判定触发重试 —— 把残缺 JSON 补成 {} 会伪造出
          // 合法外观，让 harness 报 missing required property 而非重试。
          arguments: isTruncatedArguments(block.text)
            ? block.text
            : normalizeToolArguments(block.text),
        },
      }
    }
    // ── DSML 归一化收尾：下发待定缓冲 ──（与 openai-compat.ts / buddy 同款）
    {
      const tail = dsmlFix.flush()
      if (tail.length > 0 && !proseLoopDetected) {
        const tailBlock = blocks.find(candidate => candidate.kind === 'text')
        if (tailBlock !== undefined) {
          tailBlock.text += tail
          yield { type: 'text-delta', index: tailBlock.index, text: tail }
        }
      }
    }
    if (textBlock !== undefined) {
      // ── think 标签归位（见 `splitThinkTaggedContent`）──
      // 标签**前**的内心独白 → reasoning 块；标签**后**的真正文 → 本 text 块。
      // 无标签时**逐字节不变**。
      //
      // ⚠️ **必须无条件调用，不得加「先探测有没有标签」的门禁**（2026-09-27 修）：
      // 标签会**跨帧**到达，任何逐帧探测都会漏判（实测二分帧 7/11 漏），
      // 漏了就不切分、标签原样泄漏。无标签时本函数返回 undefined，故普通响应
      // 逐字节不变（仅多一次字符串扫描）。
      let textOut = textBlock.text
      {
        const split = splitThinkTaggedContent(textBlock.text)
        if (split !== undefined) {
          // ⚠️ **必须同时喂 `suppressor`**：收尾以 `suppressor.text()` 为
          // reasoning 块的权威，只改 `blocks` 条目不生效。
          if (split.reasoning !== '') {
            const existing = blocks.find(candidate => candidate.kind === 'reasoning')
            if (existing === undefined) {
              blocks.push({ index: nextIndex++, kind: 'reasoning', text: split.reasoning })
            } else {
              existing.text += split.reasoning
            }
            suppressor.feed(split.reasoning)
          }
          textOut = split.text
        }
      }
      // ── 残留标签**兜底剥离**（见 `stripBareThinkCloseTag`）──
      //
      // ⚠️ **默认关闭**（`DSH_THINK_LEAK_STRIP=1` 才启用）。用户决定（2026-09-27）：
      // > 暂时不需要泄露过滤……**加了过滤可能有思考解析失败但是被过滤我们发现不了。**
      // 即兜底会**掩盖解析层的失败**；当前要让泄漏如实呈现以便观测。
      //
      // ⚠️ **必须在切分之后**：切分负责「解析」，本行只兜底纯标签块。
      //
      // ⚠️ **必须在 hex 切分之后**（顺序不可颠倒）：若放在切分之前，
      // `思考</think:6124c78e></think>` 这类「hex 后跟裸标签」的形态会漏 ——
      // 切分把裸标签留在正文侧，直接泄漏进 UI（审计实测到的真实缺陷）。
      // 放在末尾同时覆盖两种形态：切分产物再剥一次、纯裸标签块（无 hex）也在此剥离。
      textOut = stripBareThinkCloseTagIfEnabled(textOut)
      // 正文死循环截断：只保留循环前的干净前缀。
      // ⚠️ **不改 finish reason**：工具调用仍要被执行。
      const truncated = proseLoopDetected && proseLoopGuard?.cutAt !== undefined
        ? textOut.slice(0, proseLoopGuard.cutAt)
        : textOut
      // 行首 `course` / `课` 泄漏 token 清洗（见 `stripCourseLeak`）。
      // ⚠️ DSML 归一化**整串兜底**（幂等，与 openai-compat.ts 同款）：增量路径
      //    已逐帧修过，这里再过一遍防御跨缓冲边界漏网；block-end 是权威覆盖。
      const cleaned = fixDsmlMarkers(stripCourseLeakIfEnabled(truncated))
      // ⚠️ 归位后正文可能为空串 —— 空块会污染会话，且 DSH 的
      // `EMPTY_RESPONSE` 契约禁止产出空内容块。思考段已归位，故仍有产出。
      if (cleaned !== '') {
        blockCount += 1
        emittedProse = cleaned
        yield { type: 'block-end', index: textBlock.index, block: { type: 'text', text: cleaned } }
      }
    }
    const reasoningBlock = blocks.find(block => block.kind === 'reasoning')
    // ⚠️ 判据收紧为 `trim() !== ''`：纯空白思考不得被算作「有 reasoning 产出」。
    if (reasoningBlock !== undefined && reasoningBlock.text.trim() !== '') {
      // 命中死循环时只保留循环前的干净前缀（`cutAt`）。`block-end` 是
      // **权威覆盖**（已由 `scripts/verify-blockend-override.ts` 实证）：
      // 即便前面已 yield 了全部重复 delta，这里发截断后的 block 即可，无需撤回。
      //
      // ⚠️ 文本以 helper 为权威（`suppressor.text()`），**不用**
      // `reasoningBlock.text` —— 两者累积口径若不一致，以 helper 为准才能
      // 保证落块内容与 wire 一致。
      const suppressedReasoning = suppressor.text()
      const reasoningText = loopDetected && loopGuard?.cutAt !== undefined
        ? suppressedReasoning.slice(0, loopGuard.cutAt)
        : suppressedReasoning
      // 行首 `course` / `课` 泄漏 token 清洗（见 `stripCourseLeak`）。
      const cleanedReasoning = stripCourseLeakIfEnabled(reasoningText)
      if (cleanedReasoning !== '') {
        blockCount += 1
        yield { type: 'block-end', index: reasoningBlock.index, block: { type: 'reasoning', text: cleanedReasoning } }
      }
    }
    // 三种「不完整」都必须报告 max-tokens 而非 tool-calls：
    // - 'length'：被 max_tokens 显式截断；
    // - 未收到 finish_reason：连接被中途掐断，参数必然是半截 JSON；
    // - 参数无法解析：分片丢失（并行工具调用时偶发）。
    // 报告 tool-calls 会让 harness 执行缺参调用并报 schema 错误，
    // 模型收到莫名错误后陷入重试循环；报告 max-tokens 则丢弃并重试，
    // 实测一次即恢复。
    //
    // 另：丢弃了无名 tool-call 且没有留下任何可用调用时，同样报 max-tokens
    // 而非 stop（否则模型本意调工具、harness 却认为「正常答完了」）。
    const argsTruncated = [...toolCalls.values()].some(block => isTruncatedArguments(block.text))
    /**
     * **模型把工具参数写坏**（结构闭合配平但 JSON 非法）—— 与「流被掐断」
     * 分开处置（真实缺陷，Gitee IKQ8Y1；与 `buddy-adapter.ts` 同因同修）。
     *
     * 只收**名字可用**的块：无名块的参数没有意义（它本来就会被丢弃）。
     */
    const invalidArgBlocks = [...toolCalls.values()]
      .filter(block => hasUsableToolName(block.name))
      .map(block => ({ block, kind: classifyToolArguments(block.text) }))
      .filter(entry => entry.kind === 'invalid')
    const droppedUnnamedCalls = [...toolCalls.values()].some(block => !block.announced)
    /**
     * 正文是否被**上游停止串**掐断（见 `isProseTruncatedByStopString`）。
     *
     * 上游把 `</think>` 当停止串：模型在正文里写它（哪怕包在反引号里）就会被
     * 掐断，但仍报 `finish_reason:"stop"` —— 我们据此判「正常答完」会让本轮
     * **没有任何报错就停住**。
     */
    const proseCutByStopString = finishReason === 'stop'
      && toolOrder.length === 0
      && isProseTruncatedByStopString(emittedProse)
    /**
     * 思考死循环是否**是唯一的产出**（无正文、无工具调用）。
     *
     * ⚠️ 与 `buddy-adapter.ts` 同因同修（Gitee !IKIZNK）：只有该步没有可见产出
     * 时才报 `error` —— `error` 路径不落 `assistant/message`，有正文/工具调用时
     * 报它会把可见内容丢掉。实测守卫命中 25 例全部只有思考。
     */
    const reasoningLoopIsSoleOutput = loopDetected
      && emittedProse === ''
      && toolOrder.length === 0
    const reason = reasoningLoopIsSoleOutput
      // 思考死循环且无可见产出：报有分辨力的 error（不能报 max-tokens，
      // UI 会误显示「已达到输出 token 上限」）。
      ? { kind: 'error' as const, failure: reasoningLoopFailure(
          loopGuard?.diagnostics,
          options.maxTokens,
          'reasoning',
        ) }
      : loopDetected
        ? { kind: 'max-tokens' as const }
      // ⚠️ 工具参数写坏有自己的码（Gitee IKQ8Y1）：报 max-tokens 会让 UI 说
      // 「已达到输出 token 上限」（固定 i18n，不读适配器 message）。
      // 门禁：零正文 + 无另一个参数可解析的可用调用。
      : toolArgsInvalidIsSoleOutput(
          invalidArgBlocks.length,
          emittedProse,
          toolCalls.values(),
          finishReason === 'length' || (finishReason === undefined && !streamEnded),
        )
        ? { kind: 'error' as const, failure: toolArgsInvalidFailure(
            toolArgsInvalidBlocks(invalidArgBlocks),
          ) }
      : finishReason === 'length'
        || (finishReason === undefined && toolOrder.length > 0)
        || argsTruncated
        || proseCutByStopString
        || (droppedUnnamedCalls && toolOrder.length === 0)
        ? { kind: 'max-tokens' as const }
        : finishReason === 'tool_calls' || toolOrder.length > 0
          ? { kind: 'tool-calls' as const }
          : { kind: 'stop' as const }
    // 零内容块响应（例如本次只收到过那个被压制的空白 reasoning）否则会以
    // `stop` 收场 —— 那是 DSH `EMPTY_RESPONSE` 契约明令禁止的静默结束。
    // ⚠️ 传入的是**上面已算好的** `reason`（含 loopDetected / length /
    // 无名 tool-call 等全部既存判据）；helper 只在 `kind === 'stop'` 时改写。
    yield { type: 'finish', reason: resolveEmptyResponseReason(reason, blockCount) }
  }
}

/**
 * 生成模型选择器里显示的名字：`模型名 · x0.05`。
 *
 * ⚠️ **倍率必须写进 `name` 而不是 `description`**：composer 的模型切换菜单
 * 只渲染 `name`（见 dsh-client-ui-model-selection 的 ModelSelect：
 * `children: model.name`），`description` 仅用于 `/model` 弹窗。用户报障
 * 「消耗倍率没有显示在切换模型列表的后面」正是因为早期版本放在了
 * `description`。
 *
 * 安全性：`name` **纯属展示** —— DSH 的选择与持久化只用 `id`
 * （`selectionOf` 返回 `model: model.id`），故附加价格不会污染会话。
 *
 * 形态差异：本 provider 的 `costMultiplier` 是**裸数字**（`0.05`），
 * 展示时补 `x` 前缀（buddy 系远端给的字符串本身已带 `x`）。
 */
function displayNameFor(model: LobsteraiRemoteModel, freeNow: boolean): string {
  // 空名字（上游整串都是控制符/空白）不许出现在展示串里 ⇒ 回落 id，否则会拼出
  // `' · 需订阅 · x0.71'` 这种前导分隔符。
  const base = sanitizeDisplayName(model.name)
  const parts: string[] = [base.length > 0 ? base : model.id]
  const restriction = restrictionLabelFor(model)
  if (restriction !== undefined) parts.push(restriction)
  // 限免生效时倍率**按 0 展示**，判据逐字来自官方客户端：
  // `const costMultiplier = model.limitedFreeActive ? 0 : readPositiveNumber(...)`
  // （asar @107483653），客户端画的是 `x0.00`。不改的话模型明明免费、界面还写
  // `x0.05` —— 用户按原价估算成本，正是 issue #101 的同一形态。
  //
  // ⚠️⚠️ `freeNow` 由**调用方**按 `promotionRunningAt` 算好传进来，**不在这里**
  // 再读一次 `limitedFreeActive`：那样徽标（窗口判据）与倍率（快照判据）会分叉，
  // 窗口内、快照却仍为 false 时装配出「限时免费 + x0.05」的矛盾行；反过来
  // 「快照 true、窗口已过」会继续写 `x0`（夸大上游优惠 = issue #101 红线方向）。
  // 方向刻意定为**窗口优先于快照**：快照会过期，窗口是此刻的纯函数。
  if (freeNow) parts.push('x0')
  else if (model.costMultiplier !== undefined) parts.push(`x${model.costMultiplier}`)
  return parts.join(' · ')
}

/**
 * 展示用名字的**消毒**：剥控制字符与双向控制符、折叠空白、限长 80。
 *
 * 为什么必须做（PR #113 对抗审计 P2-3）：`name` 是上游字符串，而我们把它与
 * 「· x倍率」「· 需订阅」这些**自己拼的**标签放在同一行 ⇒ 上游名字里只要出现
 * `· 需订阅`，用户就无法分辨那是模型名还是我们的标签（伪造面）；10 KB 的名字
 * 会撑爆选择器；换行与 RTL override（`U+202E`）能把整行读反。
 *
 * ⚠️ 只动**展示**：`id` 与 `bareName` 仍走原值（DSH 的选择与持久化只用 `id`，
 * `selectionOf` 返回 `model.id`）⇒ 消毒不会污染会话或路由。
 */
function sanitizeDisplayName(raw: string): string {
  const collapsed = raw
    // ① 控制字符（含换行 / 制表）**换成空格**而不是删掉：上游若给
    //    `'Weird\nName'`，删掉会拼成 `'WeirdName'`（凭空造出一个词）。
    //    换空格后由 ② 折叠，语义只会变宽松、不会粘连。
    .replace(/[\u0000-\u001f\u007f-\u009f]/gu, ' ')
    // ② 零宽 / 双向控制符直接删（它们本来就不占视觉位置，换成空格反而多一个空格）。
    .replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim()
  return collapsed.length <= 80 ? collapsed : `${collapsed.slice(0, 79)}\u2026`
}

/**
 * 远端条目的「不可用」短标签（`undefined` = 当前账号可用）。
 *
 * 判据来源只有 `accessible === false` 这一格 —— **不解析 `restrictionHint` 的中文
 * 文案**（那是营销文案，改一个字判据就失效）。原因文案的挑选才用
 * `subscriptionPriority`：这样「订阅专享」与「其它不可用」不会混成一句话，
 * 也不会对已订阅账号误报「需订阅」（那种账号拿到的是 `accessible:true`）。
 *
 * ⚠️ `subscriptionPriority === true ⇒ '需订阅'` 是**共现观察，不是独立取证**
 * （PR #113 对抗审计 P1-1）：实测样本只有 21 条，其中 2 条受限模型恰好同时
 * `subscriptionPriority:true`，而官方 asar 里没有这条映射。若上游该字段的真实
 * 语义是「优先展示」而不是「订阅专享」，这句标签就整体错。当前保留，理由：
 * ①只在 `accessible === false` 时才用到它（不会误标可用模型）；②`'不可用'`
 * 兜底仍在。取证方式是把**已订阅**账号的同一份目录拿来对比这两个字段。
 */
export function restrictionLabelFor(model: LobsteraiRemoteModel): string | undefined {
  if (model.accessible !== false) return undefined
  return model.subscriptionPriority === true ? '需订阅' : '不可用'
}

/**
 * `/model` 弹窗里的描述：远端原文 + （若有）不可用原因。
 *
 * ⚠️ 只**追加**，不改写远端原文 —— 那一句是上游营销文案（例如
 * `qwen4-max` 的「限时四折，截至时间 2026-11-30 23:59:59」，前面还带一串
 * `U+3164` 填充字符），改了就失去取证价值。
 *
 * ⚠️ 两侧都先 `trim()` 再判空（PR #113 正向审计 P3-2/P3-3）：上游 `description`
 * 以换行结尾是常态，直接拼接会在弹窗里多出一条空行；`restrictionHint` 是纯空白
 * 时也不该算「有原因」。
 */
function descriptionWithHint(model: LobsteraiRemoteModel): string | undefined {
  const text = model.description?.trim()
  const hint = model.restrictionHint?.trim()
  const hasText = text !== undefined && text.length > 0
  const hasHint = hint !== undefined && hint.length > 0
  if (!hasHint) return hasText ? text : model.description
  if (!hasText) return hint
  return `${text}\n${hint}`
}

/**
 * 在 `ctx.llm` 上注册 LobsterAI provider 路由与适配器。
 *
 * 路由名与展示名由产品配置驱动，得到 `lobsterai`。
 *
 * ⚠️ 刻意**不**向 DSH 声明可配置 provider（`registerConfigurableProviders`）——
 * 详见 `llm-register-compat.ts` 模块头。
 */
export function registerLobsteraiLlm(ctx: Context, options: LobsteraiAdapterOptions): LobsteraiAdapter {
  const product = options.product ?? LOBSTERAI
  const adapter = new LobsteraiAdapter({
    ...options,
    // ⚠️ 注入**唯一**的广播实现（`src/catalog-broadcast.ts`），不要在这里
    // 另写一份 emit —— 两份实现必然漂移（issue IKJVTF 的缺陷① 就是「十处全漏」）。
    onCatalogLoaded: () => broadcastCatalogChanged(ctx),
  })
  registerAdapterIdempotent(ctx.llm, [product.id], adapter)
  // 返回实例：Jet Hub「显示列表」需要 `listAllModels()`（不受黑名单影响、
  // 带最终展示名/倍率）。`ctx.llm` 不透传自定义方法，须由调用方持有引用。
  return adapter
}

/** 构造远端模型列表请求的完整 URL（供 auth 服务与测试复用）。 */
export function buildLobsteraiModelsUrl(
  product: LobsteraiProduct,
  credential: LobsteraiCredential,
  clientVersion: string,
): string {
  const query = buildLobsteraiModelsQuery(credential, clientVersion)
  const base = `${product.apiBase}${LOBSTERAI_MODELS_PATH}`
  return query.length > 0 ? `${base}?${query}` : base
}

/** 模型列表请求超时（与其它控制面请求一致）。 */
export const LOBSTERAI_MODELS_TIMEOUT_MS = LOBSTERAI_REQUEST_TIMEOUT_MS
