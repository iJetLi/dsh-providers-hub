/**
 * ZCode（智谱 z.ai 免费额度）LLM 适配器。
 *
 * ## 与其它 provider 的共同点
 *
 * 「读凭据 → 直发远端」—— 这一点与 CodeArts / Buddy / Qoder 等**相同**。
 * 用户在 Jet Hub 面板点「添加账号」走插件自己的授权流即可，**不需要安装任何客户端**。
 *
 * ## 与其它 provider 的差异（全部实测）
 *
 * | 维度 | ZCode | 对照 |
 * |---|---|---|
 * | 凭据来源 | **只有插件自己的 OAuth 流程**（⚠ 2026-10-05 起**不再**读取本机 ZCode 客户端数据，见 `zcode.ts` 文件头） | 浏览器登录拿 token |
 * | 协议 | **Anthropic Messages**（非 OpenAI） | 其余多为 OpenAI 兼容 |
 * | 验证前置 | **按需**产出阿里云 captcha（索要时才产，稳态一次约 0.4–0.5 秒） | 无 |
 * | 请求体准入 | **必须带官方身份块**（否则 405 + `3012`） | 无 |
 * | 续期 | 无（静态凭据） | 多数有 refresh_token |
 *
 * ## 三个必须真的做到的点
 *
 * 1. **`system` 必须带官方身份块** —— 缺了上游回 `3012 unusual activity`
 *    （HTTP **405**；实测矩阵见 `zcode-identity.ts`）。且这是**请求体内容**层面的判据，
 *    与 HTTP 头、运行时、请求频率、多轮历史、`tools` 都无关
 *    （2026-10-03 逐项排除，见 README 的「3012」章节）。
 * 2. **首轮 user 消息带 `<system-reminder>` 日期块** —— 官方如此，照发。
 *    ⚠ **但它不是 3012 的判据**（去掉照样 200）；桥侧源码当年称它是
 *    「3012 的最后一个开关」，2026-10-03 实测已推翻。
 * 3. **`tools` 必须真的下发**（转成 Anthropic 的扁平 `input_schema` 形态）——
 *    Qoder 与 TRAE 都因漏发而让模型在正文里臆造 XML 工具调用、harness
 *    认不出 → 任务终止。
 *
 * ## ⚠ captcha 是**按需**索要的；索要时**不能复用**
 *
 * 上游并不每次都校验验证头 —— Task 1 实测：深夜窗口不带验证头连发 **8/8 全
 * HTTP 200**，连**非法** param 也照样 200，`3007` **命中 0 次**。但历史上它
 * 确实强制索要过（官方壳按 `access.mode` 决定是否校验，见
 * `captcha-requirement.ts` 的头注释），所以**别把「按需」写成无条件事实**，
 * 也**别**据此删掉下面两条分支：`3007 → 内部补产重发`、命中记忆后**每轮换
 * 新 param**。
 *
 * 现行路径是**先探后取**：默认不带验证头发一次，被 `3007` 拒了才产出 param，
 * 并按「账号 × 模型」记 2 分钟（策略与 TTL 见 `src/captcha-requirement.ts`，
 * 行为由 `tests/unit/zcode-captcha-lazy.spec.ts` 的行为段锁死；设计文档
 * `docs/superpowers/specs/2026-10-01-zcode-captcha-lazy-mint-design.md`
 * 是**本地**文件、不入库）。不索要时**零成本**，索要时一次产出稳态约 0.4–0.5 秒
 * （中位 426ms / 平均 546ms；含 chromium 冷启动的首发实测 4.2 秒，非常态）。
 *
 * param 本身仍是**一次性**：在索要验证的窗口里，复用同一个会再得 `3007` ——
 * 故「需要验证」的每一轮都重新产出。⚠ 依据是外部仓库 `dsh-free-glm` 记过的
 * 「第二轮修正」坑（见 `AGENTS.md` 的 ZCode 上游节流三件套第三节），
 * **不是**「同一页面重复 mint 必 `F001`」—— 那条是页面 origin 问题（`about:blank`）
 * 的旧结论，已被 `zcode-captcha.ts` 的 `CAPTCHA_PAGE_ORIGIN` 修正推翻，两者无关。
 */

import type { Context } from '@deepseek-ai/cordis'
import { LlmError } from './llm-error-compat.js'
import type { CredentialRef } from '@deepseek-ai/dsh-credentials'
import { EMPTY_RESPONSE_CODE, LlmAdapter, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import { AccountPool } from './account-pool.js'
import { createModelCatalog, isCatalogFresh, isCatalogFreshFor, type CatalogEntry, type ModelCatalog } from './model-catalog.js'
import { RemoteCatalogGate } from './remote-catalog-gate.js'
import { broadcastCatalogChanged } from './catalog-broadcast.js'
import { collectImages, serializeMessages } from './openai-compat.js'
import { projectRequestImage, type ImageRequestTarget } from './image-budget.js'
import type { ZcodeCredential } from './zcode.js'
import { ZCODE, type ZcodeFallbackModel, type ZcodeProduct, type ZcodeRemoteModelLike } from './zcode-product.js'
import {
  buildChannelRequest,
  describeChannels,
  resolveChannelFor,
  shouldFallbackToOtherChannel,
  type ZcodeChannel,
} from './zcode-transport.js'
import { zcodeInferenceAppVersion } from './zcode-upstream.js'
import {
  buildZcodeSystemBlocks,
  withCallerSystem,
  withContextPrefix,
} from './zcode-identity.js'
import {
  consumeAnthropicSse,
  toAnthropicMessages,
  toAnthropicTools,
} from './zcode-anthropic.js'
import {
  ZcodeCaptchaBrowser,
  ZCODE_CAPTCHA_FALLBACK,
  requiresCaptchaUpfront,
  type ZcodeCaptchaConfig,
} from './zcode-captcha.js'
import { GateAbortedError, ModelGate } from './model-gate.js'
import { nextUtc8DayStartMs } from './model-queue.js'
import {
  registerAdapterIdempotent,
} from './llm-register-compat.js'
import {
  captchaRequirementKey,
  clearCaptchaRequirement,
  isCaptchaKnownRequired,
  noteCaptchaRequired,
  noteKnownRequiredHit,
  noteProbeFirst,
  noteUpfrontCaptcha,
} from './captcha-requirement.js'
import type { CarrierOutcome } from './captcha-carrier.js'
import {
  describeZcodeRequestShape,
  extractZcodeLogId,
  formatZcodeDiagnostic,
  formatZcodeEdgePageHint,
  formatZcodeUnusualActivityMessage,
  hasZcodeUnusualActivity,
  looksLikeZcodeEsaPage,
  looksLikeZcodeHtmlPage,
  noteZcodeRequestFailed,
  noteZcodeRequestOk,
  noteZcodeRequestSent,
  readZcodeBusinessCodeFromBody,
} from './zcode-diagnostics.js'
import { planSessionTitleThinking } from './session-title.js'
import { sessionBalanceEnabled } from './session-balance.js'

/** 本适配器注册的 provider 路由名（等价于 `ZCODE.id`）。 */
export const PROVIDER = 'zcode'

/** 远端模型条目（已归一）。 */
export type ZcodeRemoteModel = ZcodeRemoteModelLike

/**
 * 思考档位的**展示名**。
 *
 * ⚠ **只用于展示** —— 发给上游的 `id` 必须保持小写（见 `resolveModel`）。
 * 两者混用会让上游认不出档次，是本仓库 qoder 那边记过的同型风险。
 *
 * 上游没提供档位的 i18n 名（`app.asar` 里搜不到，官方 IDE 也直接显示
 * `low`/`high`/`max`），故按用户要求用**首字母大写**：
 * 小写形态在 DSH 的选择器里看着像标识符而不像可选项。
 *
 * 未知档位原样返回（上游加了新档位时不至于显示成空白）。
 */
export function reasoningEffortLabel(id: string): string {
  if (id.length === 0) return id
  return id.charAt(0).toUpperCase() + id.slice(1)
}

/** 兜底表条目转远端形状。 */
function fallbackToRemote(model: ZcodeFallbackModel): ZcodeRemoteModel {
  return {
    id: model.id,
    name: model.name,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    supportsImage: model.supportsImage,
    /**
     * ⚠ **档位必须一起搬** —— 漏了它，`resolveModel()` 就拿不到
     * `reasoningLevels`，思考档位选择器不会出现（用户报障的那个缺陷）。
     */
    ...model.reasoningLevels !== undefined ? { reasoningLevels: model.reasoningLevels } : {},
    ...model.defaultReasoningLevel !== undefined
      ? { defaultReasoningLevel: model.defaultReasoningLevel }
      : {},
  }
}

/**
 * 只放行**安全正整数**。
 *
 * ⚠ 远端是外部输入：`0` / 负数 / `NaN` 会让 DSH 在
 * `defaultMaxTokens` 的硬校验上抛 `INVALID_MODEL_MAX_TOKENS`，
 * **整轮对话起不来**（不是降级，是崩）。
 */
function positiveMaxTokens(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

/**
 * 每次重试的空闲超时**增量**（毫秒）—— 逐字对齐官方 `zcode.cjs` 的 `RRs = 3e4`。
 *
 * 官方算法：`gzr({ baseTimeoutMs, retryNumber }) => baseTimeoutMs + retryNumber * RRs`。
 * 它治的正是 IKJOVB 那个死循环的**后半段**：上游偶发变慢时，重试若仍用同一
 * 阈值，会「次次都被同一道线打死」；逐次放宽给上游喘息空间。
 */
const ZCODE_STREAM_IDLE_RETRY_STEP_MS = 30_000

/**
 * 解析「流式读取空闲超时」，可用 `DSH_ZCODE_SSE_IDLE_TIMEOUT_MS` 覆盖。
 *
 * ⚠ **每次 `stream()` 调用时读取**（与 buddy/cline/trae/qoder 同一约定），
 * 单测靠它注入短超时。
 *
 * ⚠ 不能写成 `parseInt(…) || 默认值`：`0` 是合法值（显式关闭空闲超时），
 * 而 `0` 是 falsy 会被 `||` 静默换回 10 分钟。故用 `??` + 显式比较。
 */
function resolveStreamIdleTimeoutMs(product: ZcodeProduct, retryNumber = 0): number {
  const raw = Number(process.env.DSH_ZCODE_SSE_IDLE_TIMEOUT_MS)
  const base = Number.isFinite(raw)
    ? raw
    : product.streamIdleTimeoutMs
  if (base <= 0) return base
  return base + Math.max(0, Math.floor(retryNumber)) * ZCODE_STREAM_IDLE_RETRY_STEP_MS
}

/** 解析「整轮墙钟上限」，可用 `DSH_ZCODE_REQUEST_TIMEOUT_MS` 覆盖。 */
function resolveRequestTimeoutMs(product: ZcodeProduct): number {
  const raw = Number(process.env.DSH_ZCODE_REQUEST_TIMEOUT_MS)
  return Number.isFinite(raw) ? raw : product.requestTimeoutMs
}

/** `ZcodeAdapter` 的构造选项。 */
export interface ZcodeAdapterOptions {
  /** 单凭据回退 ref（无账号池时）。 */
  credentialRef: CredentialRef
  /** 解析当前可用凭据（第二参是 DSH 会话 id；zcode 用它做账号亲和）。 */
  resolveCredential: (
    modelId?: string,
    sessionId?: string,
    picked?: { accountId?: string },
  ) => Promise<ZcodeCredential | undefined>
  /**
   * 凭据失效时的处理。
   *
   * ⚠ ZCode **不可续期**（凭据是静态的）。这个回调存在只是为了让适配器
   * 与其它 provider 同形；实现应当**重读磁盘凭据**而不是去调 refresh 端点。
   */
  refresh: () => Promise<void>
  /**
   * 产出一个**新鲜**的 captcha param。
   *
   * 由 `index.ts` 注入（它持有 `ZcodeAuth`，能从服务端拉 captcha 配置并
   * 驱动浏览器）。缺省时适配器会自建一个常驻浏览器。
   *
   * ⚠ `options.signal` 必须被**透传**到浏览器侧（`ZcodeCaptchaBrowser.mint`）：
   * captcha 的取页等待与 WebSocket 建连历史上都没有超时，
   * 不透传就等于「用户点停止也停不下来」（真实缺陷，2026-09-29）。
   */
  mintCaptcha?: (options?: { signal?: AbortSignal }) => Promise<string>
  /**
   * ★ 二期内部载体：走**载体链**取 param（内部供给槽优先，等不到才落 chromium）。
   *
   * 与 {@link mintCaptcha} 的差别只有两件事：返回值带上 `source`（`3007` 的归因要看它），
   * 以及内部槽可用时**不碰**外挂浏览器。
   *
   * ⚠ **缺省即整条载体链不参与**（退到 {@link mintCaptcha}）：一期行为逐字不变，
   *   既有适配器测试与「没接 carrier 的调用方」都不受影响。
   */
  mintCaptchaParam?: (options?: { signal?: AbortSignal }) => Promise<CarrierOutcome>
  /**
   * ★ 带着 param 的那一发被上游 `3007` 拒之后的**归因 + 当次回退**通道。
   *
   * 归因规则在载体链那一侧（只有 `source === 'internal'` 才记一次 `internalRejected`）；
   * 本回调**允许抛错**（chromium 退避冷却就是要抛），适配器不吞。
   */
  mintCaptchaAfterRejection?: (
    outcome: CarrierOutcome,
    options?: { signal?: AbortSignal },
  ) => Promise<CarrierOutcome>
  /** captcha 的区域（进 `x-aliyun-captcha-verify-region`）。 */
  captchaRegion?: string
  /** 拉取远端模型目录；缺省用兜底表。 */
  fetchRemoteModels?: () => Promise<ZcodeRemoteModel[]>
  /** 账号池（目录门控与黑名单）。 */
  accountPool?: AccountPool
  /** 产品配置；默认 {@link ZCODE}。 */
  product?: ZcodeProduct
  /** 注入的 fetch（测试用）。 */
  fetchImpl?: typeof fetch
  /**
   * 就绪探测（可注入）。返回 false 时 `listModels` 返回空数组，
   * 让整个 provider 分组隐藏 —— 而不是留一个点不动的条目。
   *
   * 缺省实现 = 「磁盘上有没有可解密的凭据」。
   */
  isReady?: () => Promise<boolean>
  /**
   * 读取图片附件的原始字节（内联为 data URL 用）。
   *
   * ⚠ **图片链路的必需依赖**：DSH 的图片块只带 `attachment:{attachmentId}`，
   * 真正拿字节要经附件服务。缺了它图片会在序列化层变成
   * `[image unavailable]` 占位符（实测：模型回「没有收到任何图片」）。
   */
  readImage?: (attachment: unknown) => Promise<{ data: Uint8Array; mediaType: string } | undefined>
  /**
   * 读取图片附件的**请求版本**（按预算缩放后的字节）。
   *
   * ⚠ 与 {@link readImage} 的错误契约相反：**不可用时要返回 `undefined`**
   * 而不是抛错，适配器据此回退原图。理由与桥接实现见
   * `src/index.ts` 的 `makeReadImageRequest`、`src/image-budget.ts` 的
   * `projectRequestImage`。
   */
  readImageRequest?: (
    ref: unknown,
    target: ImageRequestTarget,
  ) => Promise<{ data: Uint8Array; mediaType: string } | undefined>
  /** 图片像素预算（原图回退前的缩放目标）。 */
  imagePixelBudget?: number
  /** 图片字节上限（请求版本的目标）。 */
  imageMaxBytes?: number
  /**
   * **本次请求实际正在使用的**账号 id（额度受限时标记它）。
   *
   * ⚠ 与 `qoder-adapter.ts` 的同名选项**同因**：必须是「池实际返回的那个账号」，
   * 而不是「池当前的默认账号」—— 一旦切到下一个账号，后者不会跟着变，
   * 用它标记会**反复标记同一个账号**，而新账号从未被标记，
   * 下次取号又把新账号选中，于是两个账号之间来回空转
   * （`qoder-adapter.ts` 的 `switchAccountOnQuota` 注释里记了这条实测）。
   *
   * 由 `index.ts` 在 `resolveCredential` 里记录实际返回的账号并提供。
   */
  currentAccountId?: () => string | undefined
  /**
   * 上游发车闸门（串行 + 按模型间隔）。
   *
   * 缺省时适配器**自建一个**（单实例即可满足「同一时刻一个上游请求」）。
   * 允许注入是为了单测能替换 sleep / clock，让用例毫秒级完成。
   */
  gate?: ModelGate
  /** 等待实现（注入以便单测；仅用于并发限流重试的退避）。 */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  /**
   * 时钟（注入以便单测推进 TTL；缺省 `Date.now`）。
   *
   * ⚠ **原为「只给『先探后取』的需求记忆用」**；2026-10-18 起**目录 TTL 也用它**
   *   （`loadModels()` 的 `isCatalogFresh`）。⚠️ 本家是 A 类四家里**唯一已有 `now` 字段**
   *   的一家，故**复用**它而**不新加第二个** —— 同一语义两个字段就是
   *   「一文件两套同义判据」（本仓库红线）。
   * ⚠ 下半句依然成立、**未改动**：别拿它去做**超时/退避**计时 —— 那些仍走
   * 真实时钟，否则超时行为会随测试注入漂移。
   */
  now?: () => number
  /**
   * 诊断日志（**缺省完全不输出**）。
   *
   * 本选项存在是为了让「先探后取」的前置耗时与 `3007` 分支有出口。
   * ✅ `index.ts` **已经**注入它，形态是 `ctx.logger?.info?.(message)` ——
   * 两级可选链是必需的：宿主某些形态不给 logger，写成点号直调会让**每次成功的
   * 推理**抛一次 TypeError（调用点在 `stream()` 的循环里），观测通道就成了故障源。
   * ⚠ 这条接线由 `tests/unit/zcode-captcha-lazy.spec.ts` 观测段的源码用例守着
   *   （删掉注入、或丢掉可选链，都会让那一条变红）—— 别把本选项的注释改回
   *   「尚未接线」，也别照着那样的说法再「补」一次注入。
   */
  log?: (message: string) => void
  /**
   * 远端目录**落地后**的通知回调（issue IKJVTF）。
   *
   * 由 `registerZcodeLlm` 注入为 `broadcastCatalogChanged(ctx)`。适配器本身
   * 拿不到 `ctx`，故必须由接线层桥接（与 `log` / `readImage` 等回调同一模式）。
   *
   * ⚠️ 必要性：客户端 `ModelCatalogDirectory` 在 `status === 'ready'` 时**短路
   * 返回缓存**，只在宿主事件上 `refresh()`。没有本回调时，冷启动首拉失败
   * 缓存的**兜底表**会永久留在对话框里，远端目录真的落地也不重读。
   */
  onCatalogLoaded?: () => void
}

/** ZCode 模型适配器。 */
export class ZcodeAdapter extends LlmAdapter {
  private readonly product: ZcodeProduct
  private readonly fetchImpl: typeof fetch
  /** 兜底模型索引（id → 条目）。 */
  private readonly fallbackIndex: ReadonlyMap<string, ZcodeFallbackModel>
  private remoteModels: ZcodeRemoteModel[] | undefined
  /**
   * ⚠️ 上次**成功**读到远端目录的时刻（0 = 从未成功过）。
   *
   * ⚠️ 与 `remoteModels` **并存**、不是替代：`remoteModels` 存「有哪些模型」，
   *    本字段存「何时读到的」。两者缺一都会坏：只有 `remoteModels` 则目录永不更新
   *    （现状）；只有 `catalogAt` 则无内容可展示。
   */
  private catalogAt = 0
  /** 目录加载闸门：并发去重 + 失败/空结果冷却（见 `remote-catalog-gate.ts`）。 */
  private readonly catalogGate: RemoteCatalogGate
  /**
   * ⚠️ **2026-10-08 Task 7d：三个方法收敛到共享骨架** `createModelCatalog`。
   * 原先 `listModels` / `resolveModel` / `listAllModels` 各写一遍骨架，
   * 现在只剩 `toCatalogEntry`（本家私有形状 + 档位小写 id/大写名）。
   * ⚠️ `ready()` 门控**留在本家**（`listModels` 里，在骨架门控之前）——
   * 它是本家特有判据（磁盘上有没有可用凭据）。
   */
  private readonly catalog: ModelCatalog
  /** 自建的常驻浏览器（仅当调用方没注入 `mintCaptcha` 时用）。 */
  private captchaBrowser: ZcodeCaptchaBrowser | undefined
  /** captcha 配置缓存（配置很少变，但与凭据一样**不长期缓存**）。 */
  private captchaConfig: ZcodeCaptchaConfig | undefined
  /**
   * 上游发车闸门（串行 + 按模型最小间隔）。
   *
   * ⚠ 必须是**实例字段**（而不是每次请求新建）：闸门靠「共享的尾巴指针」与
   * 「跨请求记住上次发车时刻」生效，每次新建等于没有闸门。
   */
  private readonly gate: ModelGate
  /** 退避等待实现（注入以便单测毫秒级完成）。 */
  private readonly sleepImpl: (ms: number, signal?: AbortSignal) => Promise<void>
  /** 需求记忆的时钟（可注入，默认 `Date.now`）。 */
  private readonly nowImpl: () => number

  constructor(private readonly options: ZcodeAdapterOptions) {
    super()
    this.product = options.product ?? ZCODE
    this.fetchImpl = options.fetchImpl ?? fetch
    this.fallbackIndex = new Map(this.product.fallbackModels.map((model) => [model.id, model]))
    this.gate = options.gate ?? new ModelGate({
      serialize: this.product.serializeUpstream,
      gaps: this.product.modelGapMs,
    })
    this.sleepImpl = options.sleep ?? defaultAdapterSleep
    this.nowImpl = options.now ?? (() => Date.now())
    // 目录落地后通知客户端重读（issue IKJVTF 的缺陷①）。
    this.catalogGate = new RemoteCatalogGate(
      options.onCatalogLoaded === undefined ? {} : { onLoaded: options.onCatalogLoaded },
    )
    // ⚠️ 共享骨架（Task 7d）：门控 → 读目录 → 黑名单 → 回填 → 三态。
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
          await this.loadModels()
        },
        // ⚠️ 未知 id 保守报 `['text']`（见 `inputModalitiesFor`）。
        unknownModelInputModalities: () => ['text'] as const,
      },
    )
  }

  /**
   * 描述本适配器拥有的 provider 路由。
   *
   * 对入参做防御性归一化：DSH 会强制校验 `info.id === provider`，
   * 而模型设置页会用该 id 计算 `deriveKeyRef(provider)`
   * （内部调 `provider.toUpperCase()`）。一旦 provider 不是字符串，
   * 直接回退到本产品的 id。
   */
  providerInfo(provider: string): LlmProviderInfo {
    const id = typeof provider === 'string' && provider.length > 0 ? provider : this.product.id
    return { id, name: this.product.displayName }
  }

  /**
   * 完整目录（**不套黑名单**），带最终展示名。
   *
   * 设置页需要它渲染被关闭的模型 —— 否则那些条目只能凭 `disabledMap` 的 key
   * 补回，而那条路径拿不到展示名，会退化成裸 id
   * （`AGENTS.md` 记过 Raccoon 的同款用户报障）。
   *
   * ⚠️ **2026-10-08 Task 7d**：骨架（含上面这条理由）已上移到共享实现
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

  listAllModels(): readonly { id: string; name: string }[] {
    return this.catalog.listAllModels()
  }

  /**
   * 把本家条目转成共享骨架的中间结构。
   *
   * ⚠️ 本家四处**真实差异**：
   * 1. `contextWindow` / `maxTokens` 都走「远端 → 兜底表」二级查找；
   * 2. `reasoning` 的档位来自上游 `client/configs` 的
   *    `builtinModels[].reasoning.{levels, defaultLevel}`，且
   *    **`id` 必须保持小写**（它是要发给上游的协议值 `output_config.effort`）、
   *    **展示名用大写**（用户要求，DSH 直接渲染 `efforts[].name`）；
   * 3. `inputModalities` 读远端 `supportsImage`（未声明时**保守报 `['text']`**）。
   */
  private toCatalogEntry(
    model: ZcodeRemoteModel,
    fallback: ZcodeFallbackModel | undefined,
  ): CatalogEntry {
    const contextWindow = model.contextWindow ?? fallback?.contextWindow
    const maxTokens = positiveMaxTokens(model.maxTokens ?? fallback?.maxTokens)
    const levels = model.reasoningLevels ?? fallback?.reasoningLevels
    const defaultLevel = model.defaultReasoningLevel ?? fallback?.defaultReasoningLevel
    return {
      id: model.id,
      name: model.name,
      // ⚠️ `resolveModel` 用「远端名 → 兜底名 → 裸 id」三级回退。
      bareName: model.name,
      // ⚠️ 三态：本家条目**总是**带 `supportsImage` 布尔 ⇒ 恒为数组。
      inputModalities: model.supportsImage === true ? ['text', 'image'] : ['text'],
      ...contextWindow !== undefined && contextWindow > 0 ? { contextWindow } : {},
      ...maxTokens !== undefined ? { maxTokens } : {},
      ...levels !== undefined && levels.length > 0
        ? {
            reasoning: {
              /**
               * ⚠ **`id` 必须保持小写**（`low`/`high`/`max`）—— 它是要发给上游的
               * 协议值（`output_config.effort`），官方 `client/configs` 里就是小写。
               * 改成大写会让上游认不出档次（通常静默忽略整个字段）。
               *
               * **展示名**按用户要求用大写（`Low`/`High`/`Max`）：DSH 的选择器
               * 直接渲染 `efforts[].name`（不本地化、不查字典），故给什么显示什么。
               * 小写形态（`max`/`high`/`low`）在 UI 里看着像标识符而不像选项。
               *
               * ⚠ `ReasoningEffortId` 是 branded 类型，必须用构造函数（同 qoder 的写法）。
               */
              efforts: levels.map((id) => ({ id: ReasoningEffortId(id), name: reasoningEffortLabel(id) })),
              ...defaultLevel !== undefined && levels.includes(defaultLevel)
                ? { defaultEffort: ReasoningEffortId(defaultLevel) }
                : {},
            },
          }
        : {},
    }
  }

  private async loadCatalogEntries(): Promise<readonly CatalogEntry[]> {
    const all = await this.loadModels()
    return all.map((model) => this.toCatalogEntry(model, this.fallbackIndex.get(model.id)))
  }

  /**
   * 同步视图（`listAllModels` 用）。
   *
   * ⚠️ **不能** `await loadModels()`（同步契约）—— 读 `remoteModels` 缓存，
   * 未落地时回退兜底表（这正是原实现的语义）。
   */
  private syncCatalogEntries(): readonly CatalogEntry[] {
    const source = this.remoteModels ?? this.product.fallbackModels.map(fallbackToRemote)
    return source.map((model) => this.toCatalogEntry(model, this.fallbackIndex.get(model.id)))
  }

  async listModels(_provider: string): Promise<readonly LlmModelInfo[]> {
    // ⚠ **门控顺序**（本家特有，必须在骨架的门控**之前**）：
    // 未就绪（磁盘上没有可用凭据）时返回 `[]` → DSH 的 buildModelCatalog
    // 把整个 provider 分组隐藏。**必须返回空数组而不能抛错**。
    if (!await this.ready()) return []
    return this.catalog.listModels(_provider)
  }

  /**
   * 解析模型元信息。
   *
   * ⚠️ **`reasoning` 必须声明** —— 否则 DSH 的选择器根本不出现。
   * **真实缺陷**（用户报障）：「使用 zcode 的 glm-5.3-flash 没法选中思考档位，
   * 而 ZCode 自己可以设置」。根因与本仓库 qoder 那次**完全同型**：
   * DSH 的档位选择器**只**从 `resolveModel().reasoning` 渲染
   * （`dsh-client-ui-model-selection`：`reasoning === undefined ? [] : …efforts`），
   * 只声明 `context` 是不够的。该判据现已收敛到 `toCatalogEntry`。
   */
  async resolveModel(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfo> {
    return this.catalog.resolveModel(provider, model, signal)
  }

  /**
   * 取远端模型目录；**失败时不把兜底表写进缓存**。
   *
   * ⚠ 原实现是 `this.remoteModels = fallback; return fallback` —— 把兜底表当成
   * 「已加载」记下，于是一次瞬时失败会让该 provider **整个进程生命周期**都只剩
   * 兜底模型（用户看不到自己的模型，且无从触发重试，只能重启）。
   * 改为：只缓存**真实远端目录**，兜底表每次现算（纯本地、零成本），
   * 并用 {@link RemoteCatalogGate} 的冷却挡住「每模型重试一次」的放大。
   */
  private async loadModels(): Promise<ZcodeRemoteModel[]> {
    // ⚠️⚠️ **两处判据都要改**（方法入口 + gate 后复查）。只改入口的话，
    //    第二次复查会把「刚拉到的」当成陈旧而再拉一次（放大成每轮两次上游请求）。
    //
    // ⚠️ 判据来源：`isCatalogFresh`（`model-catalog.ts` 的**唯一**实现）；聚合
    //    那条缓存短路（`aggregate-adapter.ts` 的 `refreshCatalog`）也走它。
    //    ⚠️ **不是「逐字相同」**：那边另有两处本家没有的前提（`force` 与
    //    `options.catalogTtlMs` 覆盖的 60s TTL），本家用的是 20 分钟默认周期。
    //
    // ⚠️⚠️ **结构与另三家不同**：本家已有 `this.nowImpl`（构造时从 `options.now`
    //    归一而来，`options.now ?? (() => Date.now())`）⇒ 这里**复用 `nowImpl()`**
    //    而不是照抄 loomy 的 `options.now?.() ?? Date.now()`。
    //    两者取值**逐值相同**，但再造一份 `options.now?.() ?? Date.now()` 就是
    //    「同一语义两套写法」，将来改归一方式必漏一处。
    // ⚠️ 第 ① 处（方法入口）用 `isCatalogFreshFor`：用户在 Jet Hub 改开关后要
    //    **立即**重拉（规格 §6 的正确性要求，见 `invalidateCatalogCache`）。
    //    ⚠️ 第 ② 处（gate 之后复查）**刻意仍用 `isCatalogFresh`**：那里问的是
    //    「手上这份旧读数还能不能用」—— 若也判失效，一次失败的拉取会把**完整旧
    //    目录**判成不可用 ⇒ 回落兜底表（子集）⇒ 用户看到「模型反而变少」。
    if (this.remoteModels !== undefined
      && isCatalogFreshFor(this.product.id, this.catalogAt, this.nowImpl())) {
      return this.remoteModels
    }
    const fetchRemote = this.options.fetchRemoteModels
    if (fetchRemote !== undefined) {
      await this.catalogGate.run(async () => {
        const fetched = await fetchRemote()
        if (fetched.length === 0) return false
        this.remoteModels = fetched
        // ⚠️ **只在成功时**记时刻：失败不写，否则一次抖动会把上界刷新掉、
        //    下轮还要等满 20 分钟才发现上游没恢复。
        this.catalogAt = this.nowImpl()
        /**
         * ★ **落盘（SWR 写盘那一半）** —— 2026-11-21。
         *
         * ⚠️ **这是漏接补上的**：2026-11-20 批量给 8 家适配器接
         * `rememberForDisk` 时**漏了本家**（实测 `~/.dsh/cache/model-catalog/`
         * 下只有 buddy / qoder / qodercn / trae 四个文件，zcode 缺失）。
         *
         * ⚠️ 本家**只有一个目录来源**（`fetchRemoteModels` 注入）⇒
         * 「拿到非空目录」即 `complete`，与 `RemoteCatalogGate` 对裸布尔的
         * 归一化口径一致（`complete = got`），故不需要额外完整性判据。
         *
         * ⚠️ 用 `syncCatalogEntries()`：它读刚赋好的 `this.remoteModels`
         *（`catalogEntries()` 是 async 且内部会 `await ensureRemoteModels()`
         * ⇒ 在此处调用会重入闸门）。
         */
        this.catalog.rememberForDisk?.(this.syncCatalogEntries())
        return true
      })
      if (this.remoteModels !== undefined
        && isCatalogFresh(this.catalogAt, this.nowImpl())) {
        return this.remoteModels
      }
    }
    return this.product.fallbackModels.map(fallbackToRemote)
  }

  /** 就绪判据：默认看磁盘上有没有可用凭据。 */
  private async ready(): Promise<boolean> {
    if (this.options.isReady !== undefined) {
      try {
        return await this.options.isReady()
      } catch {
        return false
      }
    }
    try {
      return (await this.options.resolveCredential()) !== undefined
    } catch {
      return false
    }
  }

  /**
   * 兼容 0.1.1-rc.2：新版 `LlmRuntime.prepareCall()` 会调用
   * `registration.adapter.prepareCall(...)`，而本仓库链接的 dsh-llm 副本
   * 基类尚未提供该方法。与其余适配器同款 shim。
   */
  async prepareCall(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<{
    model: LlmResolvedModelInfo
    stream: (options: GenerateOptions) => AsyncIterable<StreamChunk>
  }> {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options: GenerateOptions) => this.stream(options),
    }
  }

  /** 取得 captcha param（注入优先，否则自建常驻浏览器）。 */
  private async mintCaptcha(options: { signal?: AbortSignal } = {}): Promise<string> {
    if (this.options.mintCaptcha !== undefined) return await this.options.mintCaptcha(options)
    if (this.captchaBrowser === undefined) this.captchaBrowser = new ZcodeCaptchaBrowser()
    return await this.captchaBrowser.mint(
      this.captchaConfig ?? ZCODE_CAPTCHA_FALLBACK,
      options,
    )
  }

  /**
   * 取一个 param 并说明**它从哪来**：接了载体链就走载体链，否则退到 {@link mintCaptcha}
   * 并把来源如实记成 `chromium`（`3007` 的归因因此不会错记到内部载体头上）。
   *
   * ⚠ 两条路都**原样上抛**错误：chromium 退避冷却那句「冷却中」是既有语义，
   *   吞掉或退化成「不带 param 再撞一次 `3007`」都是拆护栏。
   */
  private async mintCaptchaParam(options: { signal?: AbortSignal } = {}): Promise<CarrierOutcome> {
    if (this.options.mintCaptchaParam !== undefined) {
      return await this.options.mintCaptchaParam(options)
    }
    return { param: await this.mintCaptcha(options), source: 'chromium' }
  }

  /**
   * 上一发 param 被 `3007` 拒之后的**当次回退**（换一个新的、并让载体链记账）。
   * 没接载体链时与 {@link mintCaptchaParam} 同义（换一个新的 chromium param）。
   */
  private async mintCaptchaAfterRejection(
    outcome: CarrierOutcome,
    options: { signal?: AbortSignal } = {},
  ): Promise<CarrierOutcome> {
    if (this.options.mintCaptchaAfterRejection !== undefined) {
      return await this.options.mintCaptchaAfterRejection(outcome, options)
    }
    return { param: await this.mintCaptcha(options), source: 'chromium' }
  }

  /** 允许外部（`index.ts`）设置服务端下发的 captcha 配置。 */
  setCaptchaConfig(config: ZcodeCaptchaConfig | undefined): void {
    this.captchaConfig = config
  }

  /**
   * ★★ 超时与中断的**作用域**：必须覆盖整轮
   * （captcha 产出 → 请求 → **流式读取**）。
   *
   * ## 为什么必须搬到这一层（真实缺陷，2026-09-29）
   *
   * 旧实现把 `setTimeout(abort)` 与 `removeEventListener('abort')` 放在
   * **`fetch` 的 `finally`** 里 —— 那个 `finally` 在「响应头回来」时**就已执行**，
   * 于是：
   *
   * 1. **流式读取阶段完全没有超时**：`requestTimeoutMs`（180s）形同虚设；
   * 2. **用户中断的通道在流开始之前就被摘掉**：`options.signal` 的 abort
   *    不再转发给 `controller`，`response.body` 的读取永不中止。
   *
   * 两者叠加的后果正是用户报障（本机实测三次、含一次 1018.7 秒）：
   * UI 停在「深度求索中，用时 5分27秒…」不动，模型既不输出思考也不输出正文，
   * **「停止」按钮点了没反应，只能重启宿主**。
   *
   * ⚠ 会话日志里的收尾事件 `step/end` + `turn/end{kind:'interrupted'}` 与
   * `step/start` **同一毫秒** —— 那是 `dsh-session` 的 `openTurnClosers()`
   * 在 repair 时**合成**的（它「复用最后一个真实事件的时间戳」），
   * 真相是这个 turn **从未结束**。排查时别被它误导。
   *
   * ## ⚠⚠️ 但它**不是**推理时限（真实缺陷 IKJOVB）
   *
   * 本方法起的是**整轮墙钟**，只兜「captcha 卡死 / 上游彻底静默」。
   * 「模型长时间大思考」**必须**由**空闲超时**（`streamIdleTimeoutMs`，
   * 每帧续期）来判，否则会出现用户报障的死循环：
   * 思考满 180s → abort → `TIMEOUT`（在 harness 可重试集合内）→ 重试
   * → 又大思考 → 又撞满 ⇒ 永远出不来。
   *
   * ⚠ 官方 ZCode 的对应事实：`resources/glm/zcode.cjs` 默认配置里
   * `modelStream.idleTimeoutMs = 600_000` 而 `network.timeout = 180_000`
   * —— **180s 是普通 API 请求的值，不是推理链路的**。旧实现误抄了后者。
   */
  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const controller = new AbortController()
    const timeoutMs = resolveRequestTimeoutMs(this.product)
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    timer.unref?.()
    // 把调用方的 signal（harness 的用户中断）串进来，作用于**整轮**。
    const onAbort = (): void => controller.abort()
    options.signal?.addEventListener('abort', onAbort, { once: true })
    try {
      yield* this.streamScoped(options, controller, timeoutMs)
    } finally {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
    }
  }

  /**
   * `stream()` 的实际实现。
   *
   * ⚠ `controller` 由调用方传入（而不是在这里新建）：它的 signal 必须同时
   * 管住 **captcha 产出** 与 **SSE 读取**，见 `stream()` 的说明。
   */
  private async *streamScoped(
    options: GenerateOptions,
    controller: AbortController,
    timeoutMs: number,
  ): AsyncIterable<StreamChunk> {
    /**
     * ## 图片：**支持**（曾经误判为不支持，且实现里根本没有图片代码）
     *
     * ### 误判的经过
     *
     * 早期这里有一个「显式拒绝图片」的守卫，理由是「该通道图片链路未验证」。
     * **那是错的** —— 用户实测在 ZCode IDE 里用同一个 `GLM-5.3-Flash`
     * 发图片能**正确理解**（描述出了一张足球截图里的拉拽犯规、红色箭头、
     * bilibili 水印等细节）。
     *
     * ### 更深一层的问题（删掉守卫也不够）
     *
     * 删掉守卫后实测：模型回「我在当前对话中没有收到任何图片」。
     * 根因是**本适配器完全没有图片处理代码** ——
     * 缺了 `collectImages` / `readImage` / `imageUrls` 三件事：
     *
     * ```
     * DSH 的图片块 = { type:'image', attachment:{ attachmentId } }
     *   ├─ collectImages()  收集 attachmentId → ref        ← 我们没做
     *   ├─ readImage(ref)   读原始字节 → data URL          ← 我们没做
     *   └─ imageUrls.set(id, url) 交给 serializeMessages   ← 我们没做
     * ```
     * 缺了它们，`serializeMessages` 拿到的是**空映射**，
     * 于是只产出 `[image unavailable]` 占位符 —— 图片在序列化层就丢了。
     *
     * ### 上游形态（逆向官方 agent `resources/glm/zcode.cjs`）
     *
     * 官方 Anthropic 路径把图片序列化成：
     * ```js
     * { type:"image",
     *   source:{ type:"base64",
     *            media_type: mediaType === "image/*" ? "image/jpeg" : mediaType,
     *            data: <base64> } }
     * ```
     * 与 `zcode-anthropic.ts` 的 `toImageBlock()` 一致。
     */
    const imageRefs = new Map<string, unknown>()
    for (const message of options.messages) {
      if (Array.isArray(message.content)) collectImages(message.content, imageRefs)
    }
    let imageUrls: Map<string, string> | undefined
    if (imageRefs.size > 0) {
      /**
       * ⚠ 能力声明与行为必须一致：`inputModalities` 没报 `image` 的模型
       * 不该收到图片块（DSH 会按播报值决定是否投影成文本占位符）。
       */
      const all = await this.loadModels()
      const entry = all.find((item) => item.id === options.model)
      // ⚠️ 判据**内联在此**（Task 7d：原 `inputModalitiesFor` 已删除）——
      //    它是本家私有的「该 entry 支不支持图片」，骨架不认识 `supportsImage`。
      if (entry?.supportsImage !== true) {
        throw new LlmError(
          `zcode: 模型 "${options.model}" 不支持图片输入`,
          'UNSUPPORTED_CONTENT',
        )
      }
      if (this.options.readImage === undefined) {
        throw new LlmError(
          'zcode: 图片输入需要附件服务（宿主未提供 attachments.readImage）',
          'UNSUPPORTED_CONTENT',
        )
      }
      /**
       * ⚠ 保留**空 Map**（而非降级为 undefined）：图片存在但全部读取失败时，
       * 空 Map 仍会让 `userContentParts` 产出 `[image unavailable]` 占位符 ——
       * 比静默丢图好（模型至少知道"本该有图"）。
       */
      imageUrls = new Map()
      const readImage = this.options.readImage
      for (const [id, ref] of imageRefs) {
        try {
          /**
           * ⚠ 优先用**请求版本**（按字节/像素预算缩放后的）。
           *
           * ZCode 免费通道的请求体没有实测的硬上限，但 base64 后的截图很大
           * （2560×1600 各约 3.9 MB），两张就接近常见网关的 10MB 门槛。
           * `projectRequestImage` 拿不到时**返回 undefined**（不抛错），
           * 此时回退原图 —— 与 raccoon 的同款约定。
           */
          const projected = await projectRequestImage(ref, {
            readImageRequest: this.options.readImageRequest,
            pixelBudget: this.options.imagePixelBudget,
            maxBytes: this.options.imageMaxBytes,
          })
          const image = projected ?? await readImage(ref)
          if (image === undefined) continue
          imageUrls.set(
            id,
            `data:${image.mediaType};base64,${Buffer.from(image.data).toString('base64')}`,
          )
        } catch {
          // 单张图读取失败不影响其余 —— 它会在序列化层变成占位符。
        }
      }
    }

    /**
     * 1. 取凭据（ZCode 恒不「过期」，这个调用是形状对齐）。
     *
     * ⚠ 凭据在下面可能因「额度用尽」被**整体换掉**（切号），故它是 `let`。
     * 同时维护 `tried` 集合与「当前实际使用的账号」—— 两者的语义与必要性
     * 见 {@link ZcodeAdapter.switchAccountOnQuota}。
     */
    const tried = new Set<string>()
    /**
     * ⚠⚠ **取凭据必须排在读 `currentAccountId()` 之前**（2026-10-06 真实故障）。
     *
     * `currentAccountId()` 读的是 `index.ts` 里 `activeZcodeAccountId` 那个 Map，
     * 而它**只在 `resolveCredential` 内部被写入**。原先这里顺序是反的：
     *
     * ```ts
     * let activeAccountId = this.options.currentAccountId?.()   // ← 先读（此刻是空的）
     * let credential = await this.resolveCredentialOrThrow(options)  // ← 后写
     * ```
     *
     * 冷启动（进程刚起 / 该 provider 首次被调用）时 Map 是空的 ⇒
     * `activeAccountId === undefined` ⇒ {@link ZcodeAdapter.switchAccountOnQuota}
     * 里那个守卫整段跳过：**既不标记失败账号、也不把它放进 `tried`** ⇒
     * 池按用户手动顺序返回的第一个候选**正是刚失败的那个** ⇒
     * 这次「切号」切回同一账号、同一份凭据，**白发一发**。
     *
     * ⚠ **代价不是「慢一发」，而是「池里最后一个账号永远取不到」**
     * （2026-10-06 复审实测；三账号池 A/B 额度用尽、C 可用）：
     *
     * | 池 | 修复前 | 修复后 |
     * |---|---|---|
     * | 2 账号（A 用尽、B 可用） | `[A, A, B]` 成功 | `[A, B]` 成功 |
     * | **3 账号（A、B 用尽、C 可用）** | **`[A, A, B]` ⇒ 抛 `QUOTA_EXCEEDED`，C 从未被尝试** | `[A, B, C]` 成功 |
     *
     * 受 `quotaSwitchMax === 2` 限制，一次请求最多 3 发；空转那一发把切号预算
     * 吃掉一格，池里**最后一个账号就再也够不着** —— 用户看到的是
     * 「用完余额一个号就卡死了，不会切下一个号」。⇒ 这是**硬失败**，不是性能问题，
     * 用户报障的措辞是准确的。
     *
     * ⚠ 既有用例全部传常量 `currentAccountId: () => 'acct-A'` ⇒ 天然绕过该缺陷
     * （这正是它此前没被抓到的原因）。回归见
     * `tests/unit/zcode-rotation-coldstart.spec.ts`：忠实复刻 `index.ts` 接线，
     * 含 **3 账号池**（锁「最后一个账号必须被尝试到」）与 **接线契约** 两条 ——
     * 后者是必需的：排除刚失败的账号有**三重冗余**（本行 + `switchAccountOnQuota`
     * 里那次 add + 写进池的 `modelRateLimits`），**单点删除任一处行为断言仍全绿**，
     * 故必须直接断言「首次切号时 `tried` 含失败账号、且标记已写下」。
     */
    const resolved = await this.resolveCredentialOrThrow(options)
    let credential = resolved.credential
    let activeAccountId = resolved.accountId ?? this.options.currentAccountId?.()
    if (activeAccountId !== undefined && activeAccountId.length > 0) tried.add(activeAccountId)

    /**
     * 2. 构造请求体（**Anthropic Messages 格式**）。
     *
     * ⚠ 这一段**只依赖 messages / system / model**，与 captcha、凭据都无关 ——
     * 故提到重试循环**之外**只构建一次，重试与切号时复用同一份 body。
     * 「**需要验证时**每轮必须新产」的只有 captcha 与依赖它的 headers
     * （见下面的双层循环）；不需要验证时一发都不产。
     *
     * ⚠ 三个必须做对的点：
     *   - `system` 是顶层块数组，且第一块必须是官方 `cliPrefix`
     *     （**唯一**的 3012 判据；缺了回 405 + 3012）
     *   - 首轮 user 消息带 `<system-reminder>` 日期块（官方如此，
     *     但实测**不是** 3012 的判据 —— 见 `zcode-identity.ts` 头注释）
     *   - `tools` 是**扁平** `input_schema` 形态（不是 OpenAI 的嵌套 `function`）
     */
    const wire = serializeMessages(options.messages, imageUrls)
    /**
     * ⚠ **`options.system` 不进 `system`，而是注入首轮 user 消息**
     * （2026-10-25 实测修复）：追加成 `system[3]` 会让请求**必然**收到
     * `405 + 3012`，与它多长无关。详见 `zcode-identity.ts` 的
     * `buildZcodeSystemBlocks` 头注释对照实验表。
     */
    const messages = withCallerSystem(
      withContextPrefix(toAnthropicMessages(wire)),
      options.system,
    )
    const system = buildZcodeSystemBlocks({
      cwd: process.cwd(),
      provider: this.product.id,
      model: options.model,
    })

    const body: Record<string, unknown> = {
      model: options.model,
      max_tokens: options.maxTokens ?? 8192,
      system,
      messages,
      stream: true,
    }
    if (options.temperature !== undefined) body.temperature = options.temperature
    if (options.stop !== undefined && options.stop.length > 0) body.stop_sequences = options.stop
    // ⚠ tools 必须真的下发（Anthropic 扁平形态）。
    if (options.tools !== undefined && options.tools.length > 0) {
      const tools = toAnthropicTools(options.tools)
      /**
       * ★ 给**最后一个** tool 打 prompt caching 断点（前缀式缓存 ⇒ 覆盖
       * 「system + 全部 tools」整段）。详见 {@link withToolCacheBreakpoint}
       * 与 `dsh-free-glm` 的 P0-2 实测（24 个工具、19492 字节、零断点）。
       */
      body.tools = this.product.toolCacheBreakpoint === true
        ? withToolCacheBreakpoint(tools)
        : tools
    }
    /**
     * ★ **思考档位下发为 `output_config.effort`**。
     *
     * ⚠ 协议名**不是** `reasoning_effort`（那是我一开始的猜测）。权威依据是
     * 上游 `client/configs` 里每个档位自带的写法：
     *
     * ```json
     * { "path": ["output_config", "effort"], "value": "low" | "high" | "max" }
     * ```
     *
     * 即官方把「怎么表达这个档位」也下发了 —— 照抄即可，不要自己发明字段名。
     *
     * ⚠ 只在**模型确实声明了该档位**时才写：未知档位直接下发可能被上游拒，
     * 而请求体一旦被拒整个推理就失败了（档位只是锦上添花）。
     * 也不发默认值 —— 上游有自己的 `defaultLevel`，我们别去覆盖它。
     */
    const effort = options.reasoningEffort
    /**
     * 会话自动命名（`purpose: 'session-title'`）的思考与预算决策（issue IKKVDH）。
     *
     * DSH 用 **64 token** 发标题请求且**不传 `reasoningEffort`**，而宿主会把
     * 本模型的默认档注入进来（`effective = requested ?? reasoning.defaultEffort`）。
     * ZCode 的档位来自上游 `client/configs`（实测形如 `['low','high','max']`，
     * **没有 `off`/`none`**）⇒ 本家**关不掉**思考，只能走抬预算兜底。
     *
     * ⚠️ 实测佐证（本机 737 会话日志）：zcode 标题成功率仅 **20%**（2 成 / 8 败），
     * 与已修的 lobsterai(21%)、workbuddy(39%) 同量级 ⇒ 确实被 64 token 吃满。
     *
     * ⚠️ `declaredEfforts` **必须与 `reasoningFor` 同源**（都取
     * `entry.reasoningLevels`）—— 若这里另读一份，会出现「UI 声明了关闭档、
     * 请求却把预算抬高」或反过来的分叉（TRAE 的 `supportThinking` 就是一处实例）。
     */
    const titlePlan = planSessionTitleThinking({
      purpose: options.purpose,
      requestedEffort: effort === undefined ? undefined : String(effort),
      declaredEfforts: (await this.loadModels()).find((item) => item.id === options.model)?.reasoningLevels ?? [],
      maxTokens: options.maxTokens,
    })
    if (titlePlan.effort !== undefined && titlePlan.effort.length > 0) {
      const all = await this.loadModels()
      const entry = all.find((item) => item.id === options.model)
      const levels = entry?.reasoningLevels
      if (levels !== undefined && levels.includes(titlePlan.effort)) {
        body.output_config = { effort: titlePlan.effort }
      }
    }
    // ⚠️ 抬预算必须在 `body` 构造**之后**覆盖（见上方的 `max_tokens` 初值）：
    // 那里写的是 `options.maxTokens ?? 8192`，此处按决策结果覆盖。
    if (titlePlan.isTitle && titlePlan.maxTokens !== undefined) {
      body.max_tokens = titlePlan.maxTokens
    }

    /**
     * ⚠ **headers 不在这里构造** —— 它依赖 captcha param，而**需要验证时**
     * captcha 必须**每一轮重试都重新产出**（param 一次性）。故 headers 的构造在下面的
     * 双层循环内、内层循环的第一行之后（见那里的说明）。
     */

    /**
     * ⚠ 超时收尾必须报 `TIMEOUT`，不能退化成「空回复」之类的模糊错误。
     *
     * 触发路径：上游回 200 但**长时间不吐任何数据** → 上一层的 timer 到点
     * `controller.abort()` → `iterateSseFrames` 的 abort 监听 `reader.cancel()`
     * 唤醒挂起的 `read()` → 流以「一帧都没有」结束。若不在这里翻译，
     * 用户看到的就是 `EMPTY_RESPONSE`（说不清是超时还是模型抽风）。
     *
     * ⚠ 判据必须排除**用户中断**：那种情况该原样上抛，
     * 让 harness 归为 aborted（而不是当成可重试的失败）。
     */
    const timedOut = (): boolean =>
      controller.signal.aborted && options.signal?.aborted !== true
    const timeoutError = (cause?: unknown): LlmError =>
      new LlmError(
        `zcode: 请求超时（${timeoutMs}ms 内未完成）—— 上游可能长时间不返回数据`,
        'TIMEOUT',
        cause === undefined ? undefined : { cause: cause as Error },
      )

    /**
     * ===== 双层重试循环（吸收自 `dsh-free-glm`，2026-09-30）=====
     *
     * ## 为什么分两层（两种 429 的处置**完全不同**）
     *
     * 上游的 `429` 有两个语义（详见 {@link isZcodeConcurrencyLimited} /
     * {@link isZcodeQuotaExhausted}）：
     *
     * | 层 | 触发 | 动作 | 依据 |
     * |---|---|---|---|
     * | **内层** | `3009` 并发限流 | 退避后重发（**需要** captcha 时换新 param） | 等一下就能过；旧 param 已消费 |
     * | **外层** | `1005`/`1113` 额度用尽 | **标记该账号 + 换下一个账号** | 确定性错误，重试无意义 |
     * | **外层** | 秒回空（`<3s` + 无内容） | 同上（无权益） | 那边的实测：秒回空 = 实例拿不到该模型的鉴权材料 |
     *
     * ⚠ **需要 captcha 时，重试前必须重新 mint** —— captcha param 是一次性的，
     * 沿用旧的必得 `3007`（那边的注释把这个记为「第二轮修正」的坑）。
     * 本实现把 mint 放在**内层循环的每一轮之内**（只有「需要」的那轮才产），天然满足。
     *
     * ⚠ **以 `emitted` 为闸**：一旦已经向调用方 yield 过内容，
     * 就**不许**再切号/重试 —— 那会让用户看到两份重复输出。
     * HTTP 层错误与「空响应」都发生在任何输出之前，故不受此限。
     */
    for (let quotaRound = 0; ; quotaRound += 1) {
      let response: Response | undefined
      /** 本轮是否因额度用尽而成功切号（决定 continue 外层）。 */
      let switchedAccount = false

      /**
       * 本轮请求内是否已因 3007 被迫改用 captcha（下一轮起必须带）。
       *
       * ⚠ 与进程级的需求记忆**不是重复**：记忆会被同「账号 × 模型」上另一发
       * **先探成功**清掉（`clearCaptchaRequirement` 那条），若只靠记忆，
       * 本请求正在重试的那一发就会突然不带 param 再撞一次 `3007`。
       * 故「本请求内要带」是**局部状态**，跨请求要不要带才问记忆。
       */
      let probeRejected = false
      /**
       * 上一发**带着 param** 被 `3007` 拒时留下的产出结果。
       *
       * 非 undefined 时下一发**不再重新取**，而是把它交回载体链做「归因 + 当次回退」——
       * 那里本来就产一个新的 param，再走一遍普通入口等于**多付一次 mint**
       * （一次上游往返之外还多烧一份设备级验证配额）。
       */
      let rejectedOutcome: CarrierOutcome | undefined
      // ── 内层：并发限流 / 先探后取（需要时每轮一个**新的** captcha）──────
      for (let attempt = 0; ; attempt += 1) {
        /**
         * ★ 「要了才取」（2026-10-01，吸收**外部仓库** `bonus-plan-4-open-zcode`
         * —— 本机另一处 checkout、不在本仓库 —— 的提交 `52b6389`）：
         * 上游**并非每次**都索要验证头（`access.mode=normal` 时官方通道全程零验证）。
         * 故默认**不带**先发一次，只有被 `3007` 拒了才产出 —— 省下的是
         * 「一次 mint 的时间 + 一份设备级验证配额与信誉」。
         *
         * 三个例外仍直接带：命中记忆窗口、本请求内已被拒过、以及额度领取路径
         * （那条在 `zcode-auth.ts` 里，每个 plan 必单独 mint，不经这里）。
         */
        const requirementKey = captchaRequirementKey(activeAccountId, options.model)
        const knownRequired = isCaptchaKnownRequired(requirementKey, this.nowImpl())
        /**
         * ★★ 上游**明确要求**验证 ⇒ 首发直接带，不再走那条**必然**被 `3007` 拒的先探
         * （2026-10-12，依据见 {@link requiresCaptchaUpfront} 与
         * `ZcodeCaptchaConfig.skipModelRequest`）。
         *
         * ## 为什么这是一处真实收益（不是「少发一发」的微优化）
         *
         * 官方 3.14.5 起，`skip_model_request` 是**服务端**下发的开关：
         * - `true`（**当前实测值**）⇒ 推理不校验，我们的先探必然成功、零成本 ⇒ **保持先探**（不改）；
         * - `false` ⇒ 上游**每一次**模型请求都要 captcha，先探那一发**必然**
         *   回 `400 / 3007`，我们再在适配器内部补产重发 ⇒ **每个用户请求
         *   恒多一次往返**（且每次都要走到 `noteCaptchaRequired` 那条日志）。
         *
         * ⚠ 判据本身**不发网络、不碰浏览器**（只读已缓存的 `this.captchaConfig`），
         *   故放在热路径上无成本。
         * ⚠ **只在 `attempt === 0`**：后续 attempt 由既有的
         *   `knownRequired || probeRejected` 驱动 —— 那时 `probeRejected`
         *   已经为真，本判据加进去只会让语义变模糊。
         */
        const upfrontCaptcha = attempt === 0 && requiresCaptchaUpfront(this.captchaConfig)
        /**
         * 计数**只在每个请求的开局那一发**记（`attempt === 0`）：两个计数因此互斥，
         * `probeFirstCount + knownRequiredCount` 恒等于**内层循环的入口数**，
         * 面板上才有意义。
         *
         * ⚠ 它**不等于**「用户请求数」：外层有三条重入路径会再进一次内层，
         * 各自都要在 `attempt === 0` 上记一票 ——
         *   ① 额度用尽切号成功（下面的 `break` → 外层 `switchedAccount` 的 `continue`）；
         *   ② `response.body === null` 的空 body 分支换号后 `continue`；
         *   ③ SSE 消费里「秒回空」分支换号后 `continue`。
         * 故一次用户请求最多贡献 `quotaSwitchMax + 1` 票（当前 2 ⇒ 3）。
         *
         * ⚠ 不要把「本请求内被 `3007` 拒后补产的那一发」算成「命中记忆」——
         * 那条记忆正是**本请求刚写下的**，它没有省掉任何往返（它就是那次往返）；
         * 「命中」的定义是**跨请求**靠记忆少探一次（与 Task 5 写进 stats 的口径一致）。
         */
        if (attempt === 0) {
          if (knownRequired) noteKnownRequiredHit()
          else if (upfrontCaptcha) noteUpfrontCaptcha()
          else noteProbeFirst()
        }

        let captchaParam: string | undefined
        let carrierOutcome: CarrierOutcome | undefined
        let mintMs = 0
        /**
         * ⚠ 推理侧**不再**置起内部载体的需求位（`src/captcha-supply.ts` 的
         *   `captchaDemand`）：需求位只跟着 **claim（领取）** 走。
         *
         * ## 为什么（ZCode 3.14.4 / 2026-09-29 起上游不再对模型请求校验 captcha）
         * - **模型请求**：6 个采样点实测，**不带验证头也是 HTTP 200**（官方 3.14.4
         *   更新说明同口径）⇒ 推理路径自那以后**不会再撞 `3007`**，
         *   `knownRequired` 恒为假、`probeRejected` 恒为假 ⇒ 这里按位重算出来的需求位
         *   **永远是假的**，client 永远不产 param，内部载体等于接了个空壳；
         * - **领取**：`/zcode-plan/billing/claim` **始终强制索要** —— 实测带非法 captcha
         *   与不带 captcha 都回 `400/3007`，且**校验前置于 plan 校验**（连 plan 都不给验）。
         *
         * ⇒ 需求位的唯一正确触发点是 claim 入口的 `try/finally`
         *   （`ZcodeAuth.claimDailyWith`，见该方法注释），它一次同时覆盖
         *   RPC 的「一键领取」与定时自动领取两条路。
         *
         * ⚠ 反向看守：`tests/unit/zcode-carrier-auth.spec.ts` 断言本文件里
         *   **不得**再出现 `setCaptchaDemand` 的调用（注释里连这个拼法都不写）——
         *   在推理路径置位会让 client 在上游根本不索要验证的窗口里空转产出、
         *   白耗**设备级**验证配额（阿里云同设备每小时 150 次，见 `src/captcha-backoff.ts`）。
         */
        if (knownRequired || probeRejected || upfrontCaptcha) {
          // ⚠ 每轮重新产：captcha **一次性**，复用会让上游回 `3007`。
          //   也必须吃 signal：captcha 侧存在**无超时的等待**（见 `zcode-captcha.ts`），
          //   一旦命中就是无输出的永久挂起 —— 与流式读取那条通道同型。
          const mintStartedAt = Date.now()
          // 上一发被拒过 ⇒ 走「归因 + 当次回退」那一腿，不再重新取一次。
          carrierOutcome = rejectedOutcome === undefined
            ? await this.mintCaptchaParam({ signal: controller.signal })
            : await this.mintCaptchaAfterRejection(rejectedOutcome, { signal: controller.signal })
          rejectedOutcome = undefined
          captchaParam = carrierOutcome.param
          /**
           * ⚠ `mintMs` 是**墙上时钟差**（只用于诊断日志），与内部 param 的
           *   `elapsedMs`/年龄口径无关（那三个数的分工见 `src/zcode-auth.ts` 的
           *   `carrier` 字段注释）。它**包含**载体链那至多 1.5 秒的有界等待，
           *   所以「内部命中」这一发的 `mintMs` 可能比 chromium 稳态的 0.4–0.5 秒更大 ——
           *   那不是变慢了，是没启动 chromium。
           */
          mintMs = Date.now() - mintStartedAt
        }

        /**
         * ★ **按通道组装请求**（2026-10-03，ZCode 双通道）。
         *
         * 原来这里恒用 `ZCODE_PLAN_MESSAGES_URL` + `zcode_jwt`，即只有积分通道。
         * 现在按 {@link resolveChannelFor} 选腿：
         * - `start-plan`（积分，**优先**）：`zcode.z.ai` + `zcode_jwt` —— 与原行为逐字一致
         * - `coding-plan`（订阅）：`api.z.ai` + `coding_plan_key_*`
         *
         * ⚠ **captcha 头在 transport 之上叠加**：`buildChannelRequest` 只管端点与
         * 凭据，而 captcha 是**两条通道共用**的可选头（param 一次性，每轮重产）。
         * 这里保持"有 param 就带上"的既有语义。
         */
        const requestChannel = resolveChannelFor(credential, options.model)
        const channelRequest = buildChannelRequest(credential, requestChannel, JSON.stringify(body))
        const headers = {
          ...channelRequest.headers,
          ...(captchaParam === undefined
            ? {}
            : {
              'x-aliyun-captcha-verify-param': captchaParam,
              /**
               * ★ region 必须与**产 param 的那份配置**同源（同型缺陷，与 issue IKJNPS
               * 的领取路径一模一样，这里是第二个实例）。
               *
               * `this.captchaConfig` 由 `index.ts` 的 `resolveZcodeCaptchaConfig()`
               * 在 mint 回调里写入（`setCaptchaConfig`），而 mint **先于**组头发生
               * （上面那两行）⇒ 这里读到的一定是本次 param 用的那份。
               * ⚠ 别只留 `this.options.captchaRegion ?? 'cn'`：那个兜底常量只在
               *   cn 区账号上碰巧正确，非 cn 区（服务端下发 `sgp`）会让每一次
               *   3007 补产重发**必然**再撞一次同一个 `3007`（而重发只有一次机会）。
               */
              'x-aliyun-captcha-verify-region': this.captchaConfig?.region
                ?? this.options.captchaRegion
                ?? 'cn',
            }),
        }

        const upstreamStartedAt = Date.now()
        /**
         * ★ 记「已发出」（Gitee issue IKJI0Y 的可观测诊断）。
         *
         * ⚠ 必须在 `sendUpstream` **之前**记，且用 `upstreamStartedAt`：
         * 否则「距上一条 zcode 请求隔了多久」会把本次自己的排队/mint 等待
         * 算进去，算出一个没有排查价值的大数。
         *
         * ⚠ `activeAccountId` 是**局部可变状态**（切号后会变），与
         * `zcode-adapter.ts` 里额度切号那段是同一条纪律 —— 标记必须记在
         * 真正发出这条请求的账号上，否则切到 B 之后失败会把账记到 A 头上。
         */
        noteZcodeRequestSent(activeAccountId, upstreamStartedAt)
        response = await this.sendUpstream({
          url: channelRequest.url,
          headers,
          body,
          signal: controller.signal,
          userSignal: options.signal,
          timeoutMs,
          model: options.model,
        })
        /**
         * ⚠ 响应头耗时必须在**读首帧之前**取：否则会把读流的耗时算进「响应头」，
         * 日志写成「响应头 4545ms + 首帧 4167ms」（合计超过总时长），纯属误导
         * —— 这条坑来自**外部仓库**那个提交（`52b6389`，不在本仓库）。
         */
        const headersMs = Date.now() - upstreamStartedAt
        if (response.ok) {
          noteZcodeRequestOk(activeAccountId, Date.now())
          if (captchaParam === undefined) {
            // 不带也成功 ⇒ 上游当前不要验证，清掉记忆回到最省路径。
            clearCaptchaRequirement(requirementKey)
          }
          this.options.log?.(
            `zcode: 前置耗时 captcha ${mintMs}ms + 响应头 ${headersMs}ms（${
              captchaParam === undefined
                ? '未带 captcha'
                : `带 captcha·${carrierOutcome?.source === 'internal' ? '内部载体' : 'chromium'}`
            }）`,
          )
          break
        }

        const text = await response.text().catch(() => '')
        noteZcodeRequestFailed(activeAccountId)

        // ① 额度用尽 / 无权益 → **换账号**（不是重试）
        if (isZcodeQuotaExhausted(response.status, text)) {
          if (quotaRound < this.product.quotaSwitchMax) {
            const switched = await this.switchAccountOnQuota(options, tried, activeAccountId)
            if (switched !== undefined) {
              credential = switched.credential
              activeAccountId = switched.accountId
              switchedAccount = true
              break
            }
          }
          /**
           * 无法再切（没有账号池 / 池里没有别的可用账号 / 已切够轮数）——
           * 如实报 `QUOTA_EXCEEDED`。
           *
           * ⚠ 必须是**不可重试**的码：`SERVER` 在 harness 的
           * `DEFAULT_RETRYABLE_CODES` 里，会让「额度已用尽」这种**确定性**
           * 错误被白退避重试 5 次（约 15.5 秒）—— qoder 那边记过同型缺陷。
           */
          throw new LlmError(
            `zcode: ${describeUpstreamError(response.status, text)}`,
            'QUOTA_EXCEEDED',
            { status: response.status },
          )
        }

        // ①′ ★ **额度/资源包用尽 ⇒ 换另一条通道重试一次**（2026-10-03）。
        //
        // 位置在①之后：① 已经**切过账号**或已耗尽切号轮次
        // （`isZcodeQuotaExhausted` 覆盖的码比这里宽），这时换通道
        // （换端点 + 换凭据）比直接报 QUOTA_EXCEEDED 更有价值 ——
        // 积分通道的额度与订阅通道的额度是**两份独立的**。
        //
        // ⚠ 只认 429 + 1005/1113（见 `shouldFallbackToOtherChannel`）：
        // 401/1002（凭据失效）与 3012（风控，重试会加重冷却惩罚）都不换。
        // ⚠ 换腿前先确认**另一条通道真的可用**（`describeChannels`），
        //   否则等于用一个没有凭据的端点再撞一次 401，把一次明确失败变成两次。
        // ⚠ ⚠⚠ 换腿**不重产 captcha**：`captchaParam` 是**一次性**的，
        //   上一发已被上游消费；重发必须**现产新的**。这里保守起见只在
        //   `captchaParam === undefined`（上游当下不索要验证）时换腿 ——
        //   带了 param 的那一发被拒属于另一类问题，走 ③ 的 3007 分支。
        if (
          shouldFallbackToOtherChannel(response.status, text)
          && !switchedAccount
          && captchaParam === undefined
          && attempt < this.product.concurrencyRetryMax
        ) {
          const current: ZcodeChannel = requestChannel
          const other: ZcodeChannel = current === 'start-plan' ? 'coding-plan' : 'start-plan'
          const otherReady = describeChannels(credential).find((i) => i.channel === other)?.available === true
          if (otherReady) {
            this.options.log?.(
              `zcode: ${current} 额度用尽（HTTP ${response.status}）⇒ 换 ${other} 重发一次`,
            )
            const otherRequest = buildChannelRequest(credential, other, JSON.stringify(body))
            const otherResponse = await this.sendUpstream({
              url: otherRequest.url,
              headers: otherRequest.headers,
              body,
              signal: controller.signal,
              userSignal: options.signal,
              timeoutMs,
              model: options.model,
            })
            if (otherResponse.ok) {
              // 换腿成功 ⇒ 把它当作本轮的正式响应继续往下走（读流 / usage）
              response = otherResponse
              break
            }
            // 换腿也失败 ⇒ 落回原有错误处理（用**原**通道的 status/text，
            //   免得把「换腿失败」报成用户看到的那个错误）
            this.options.log?.(
              `zcode: 换 ${other} 仍失败（HTTP ${otherResponse.status}）⇒ 回到 ${current} 的错误处理`,
            )
          }
        }

        // ② 并发限流 → 退避后再试（**不**换账号：换谁都一样撞）
        //   ⚠ 「重试前必须带上新 param」这条一次性规则由上面的分支保证：
        //     **本轮带过 param 时**（命中记忆或本请求内已被 `3007` 拒过），回的
        //     是 `3009` 而不是 `3007`，说明验证那一关没把它拦下，下一轮仍在记忆
        //     窗口内 ⇒ 继续带新 param；若是**先探**那一发（不带 param）撞上 `3009`，
        //     推不出任何验证结论，下一轮仍不带（knownRequired / probeRejected 依旧
        //     为假）—— 3009 与 captcha 无关，白产一个 param 才是错。
        if (
          isZcodeConcurrencyLimited(response.status, text)
          && attempt < this.product.concurrencyRetryMax
        ) {
          const waitMs = zcodeConcurrencyRetryDelayMs(attempt, this.product.concurrencyRetryBaseMs)
          await this.sleepImpl(waitMs, controller.signal)
          continue
        }

        // ③ ★ captcha 被拒（3007）→ **在适配器内部**补产并重发。
        //    绝不能让它走到下面的 throw：`httpErrorCodeForZcode` 把它归
        //    `RATE_LIMIT`（在 harness 可重试集合里），抛出去等于让用户
        //    先看到一次**我们预期到**的失败，再白付一轮退避。
        //
        // ⚠⚠ **这条分支是防御性的，不许因为「3.14.4 起推理不校验了」就删掉**。
        //   现状（2026-09-29 实测）：ZCode 3.14.4 起**模型请求**不再校验 captcha
        //   （6 个采样点：不带验证头也是 HTTP 200，官方更新说明同口径），所以这条
        //   分支在当前版本上走不到。但**上游随时可以再开启校验**，而那时
        //   用户会看到「消息发不出去 + 一次 RATE_LIMIT 退避」—— 正是这条分支
        //   当初要消除的体验。自愈是**当前可见、当前零成本**的保险：
        //   不置需求位（推理侧不再驱动内部载体，见上面那段注释），
        //   但保留「当次补产 + 重发」的既有语义。
        if (
          isZcodeCaptchaRejected(response.status, text)
          && attempt < this.product.concurrencyRetryMax
        ) {
          if (captchaParam === undefined) {
            // 探测被拒 ⇒ 上游确实要验证：记住该「账号×模型」需要它（2 分钟）。
            // ⚠ 只记**需求记忆**（进程内、2 分钟 TTL），不动内部载体的需求位 ——
            //   后者归 claim 路径所有（`ZcodeAuth.claimDailyWith`）。
            noteCaptchaRequired(requirementKey, this.nowImpl())
            this.options.log?.(
              `zcode: 上游要求 captcha（3007）→ 本轮才产出并重发（账号 ${activeAccountId ?? '-'}）`,
            )
          } else {
            // 带着 param 被拒 ⇒ **不在这里**多产一次：把上一次的结果记下来，
            // 下一发的入口会走 `mintCaptchaAfterRejection`（归因 + 当次回退一次做完）。
            rejectedOutcome = carrierOutcome
            this.options.log?.('zcode: captcha 被拒（3007），换新 param 重试')
          }
          probeRejected = true
          continue
        }

        // ④ 其余错误：按既有映射如实抛出（3012 等不可重试类不变）
        /**
         * ★ **只在 `3012` 上附诊断**（Gitee issue IKJI0Y）。
         *
         * ## 为什么只给 3012 加
         *
         * - `3012` 是**唯一一个用户既什么都做不了、又完全看不出原因**的错误：
         *   冷却惩罚不可逆 ⇒ 不可重试；而既有文案只有固定句 + 原始响应，
         *   连「是不是这个账号自身的问题」都无法回答。
         * - 其它码（`3009`/`1005`/`3007`）的文案**本身就说明了原因**，
         *   且都各自有单测钉住措辞 ⇒ 附加诊断只会让那些文案变脏。
         *
         * ## 形态取自「已构造好的 body」而不是常量
         *
         * `body.system` / `body.messages` 就是**即将发出去**的那份（重试与
         * 切号都复用同一份），故诊断到的是**线上形态**。真出现「身份块没进去」
         * 时它会显示 0 字符 —— 而不是显示常量里的 2898 把问题盖住。
         *
         * ⚠ 上面的 {@link noteZcodeRequestFailed} 已经把本次算作一次失败，
         * 故这里诊断到的「失败 N」含本次，这是有意的（用户看到的就是当次）。
         *
         * ⚠⚠ 判据必须用 {@link hasZcodeUnusualActivity}（**全仓唯一口径**），
         * **不能**用裸 `text.includes('3012')` —— 那是本仓库记录过的第三份
         * 未收窄的 3012 判据（`13012` / 边缘页里的 `<title>3012</title>` 都会命中）。
         * 危害虽仅止于「白跑一次诊断」（文案侧已短路，诊断被丢弃），
         * 但它违反「3012 判据必须走词边界 + 语义共现」这条铁律。
         */
        const diagnostic = hasZcodeUnusualActivity(text)
          ? formatZcodeDiagnostic({
            accountId: activeAccountId,
            sentAt: upstreamStartedAt,
            status: response.status,
            shape: describeZcodeRequestShape(body.system, body.messages),
            /**
             * ★ 实际发出的客户端版本（Issue #45）。
             *
             * 3012 的判据是「版本号与身份块**同代**」⇒ 只报身份块字符数不够，
             * 必须把版本一并打出来。取值与真实请求头**同源**
             * （{@link zcodeInferenceAppVersion}），不另写门控。
             */
            appVersion: zcodeInferenceAppVersion(credential),
            /**
             * ★ `logid` —— 上游侧排障的**唯一凭据**（2026-10-12 新增）。
             *
             * ⚠ **双来源**：体优先、头兜底。边缘 HTML 页的体里没有 `logid`，
             *   但头里仍有 `x-request-id`（实测两者值相同，见
             *   {@link extractZcodeLogId}）。
             * ⚠ 取不到时该项整段省略 —— 不编造、也不留空壳。
             */
            logId: extractZcodeLogId(text, response.headers),
            now: Date.now(),
          })
          : undefined
        throw new LlmError(
          `zcode: ${describeUpstreamError(response.status, text, diagnostic)}`,
          httpErrorCodeForZcode(response.status, text),
          { status: response.status },
        )
      }

      if (switchedAccount) continue
      if (response === undefined) {
        // 不可达：内层只可能 break（成功/切号）或 throw。
        throw new LlmError('zcode: 上游请求未发出（内部状态异常）', 'SERVER')
      }
      if (response.body === null) {
        /**
         * ★ 空 body **同样是「额度/权益」的形态之一**（真实缺陷，2026-10-01）。
         *
         * ## 为什么必须在这里也修（原先是个缺口）
         *
         * 「额度用尽」在 wire 上有**两种**表现，我们此前只处理了一种：
         *
         * | 形态 | 走到哪条分支 | 原行为 |
         * |---|---|---|
         * | HTTP 200 + **空 SSE 流**（0 帧） | `consumeAnthropicSse` 的 `!sawAny` | 已被修复覆盖 |
         * | HTTP 200 + **`body === null`** | **本行** | ❌ 抛裸 `EMPTY_RESPONSE`（缺口） |
         *
         * 后者在 `fetch` 的语义里是「响应没有 body 流」（某些网关形态、
         * 或 `Content-Length: 0`）。它**跳过了整个 SSE 消费**，于是
         * 上面那条修复**根本不会被触发** —— 用户仍会看到通用的
         * 「空响应」文案，且错误码仍在可重试集合里（白重试 5 次）。
         *
         * ⚠ 判据与 SSE 层保持一致：**先试换账号**（若还有可用账号），
         * 换不动就如实说「额度已用尽或没有可用权益」并抛 `QUOTA_EXCEEDED`。
         * 这里的空 body 是**立即**返回的（没有「慢回空 = 链路卡住」那种歧义），
         * 故无需耗时判断。
         */
        if (quotaRound < this.product.quotaSwitchMax) {
          const switched = await this.switchAccountOnQuota(options, tried, activeAccountId)
          if (switched !== undefined) {
            credential = switched.credential
            activeAccountId = switched.accountId
            continue
          }
        }
        throw new LlmError(
          zcodeEntitlementErrorMessage(options.model, tried.size),
          'QUOTA_EXCEEDED',
        )
      }

      /**
       * ── SSE 消费 ──────────────────────────────────────────────────────
       *
       * ⚠ signal 必须传进 SSE 消费：它是「读挂起」时唯一能唤醒读取的东西。
       *
       * ⚠⚠️ `idleTimeoutMs` **每帧续期**（真实缺陷 IKJOVB）：它管的是「静默多久
       * 算死」，**不是**整轮时长 —— 官方 ZCode 正是这么做的
       * （`zcode.cjs`：`modelStream.idleTimeoutMs = 6e5`，`Promise.race([it.next(), …])`）。
       * 不传它就会退回「整轮墙钟卡思考」的老形态。
       *
       * ⚠ `quotaRound` 即官方公式里的 `retryNumber`：每轮重发逐次放宽 30s
       * （`baseTimeoutMs + retryNumber * 3e4`），避免上游偶发变慢时被同一阈值
       * 反复打死。
       * ⚠ 这里**不能**用内层的 `attempt` —— SSE 消费点在外层循环作用域内，
       * `attempt` 不在作用域中（写错了会直接 `ReferenceError`）。
       */
      let emitted = false
      const consumeStartedAt = Date.now()
      try {
        for await (const chunk of consumeAnthropicSse(response.body, {
          label: 'zcode',
          model: options.model,
          signal: controller.signal,
          idleTimeoutMs: resolveStreamIdleTimeoutMs(this.product, quotaRound),
        })) {
          emitted = true
          yield chunk
        }
      } catch (error) {
        if (timedOut()) throw timeoutError(error)
        /**
         * ★ **「秒回空」= 该账号对这个模型无权益 / 额度用尽** → 换账号重试。
         *
         * 判据是「**快速**（<3s）+ 内容为空」的**组合**，不是「空」本身 ——
         * 慢回且空说明链路卡住（有权益），换账号解决不了（见
         * {@link ZCODE_FAST_EMPTY_MS} 的实测表）。
         *
         * ⚠ 只在 `emitted === false` 时切：已吐过内容再重来会让用户看到两份输出。
         */
        if (!emitted && isFastEntitlementMiss(error, Date.now() - consumeStartedAt)) {
          // 还有账号可换 → 换号重发（`tried` 保证不会拿回刚失败的账号）。
          if (quotaRound < this.product.quotaSwitchMax) {
            const switched = await this.switchAccountOnQuota(options, tried, activeAccountId)
            if (switched !== undefined) {
              credential = switched.credential
              activeAccountId = switched.accountId
              continue
            }
          }
          /**
           * ★ 换不了账号了（没有池 / 池里没有别的可用账号 / 已切够轮数）——
           * 把**真实原因**如实说出来，而不是把 SSE 消费器那句通用的
           * 「模型返回了空响应」透传出去。
           *
           * ⚠ 同时把错误码从 `EMPTY_RESPONSE` 改成 `QUOTA_EXCEEDED`：
           * 前者**在** harness 的可重试集合里，会让「额度已用尽」这种
           * 确定性错误被白退避重试 5 次（用户截图里的「已重试 (5/5)」）。
           * 详见 {@link zcodeEntitlementErrorMessage} 的说明。
           */
          throw new LlmError(
            zcodeEntitlementErrorMessage(options.model, tried.size),
            'QUOTA_EXCEEDED',
            { cause: error as Error },
          )
        }
        throw error
      }
      if (timedOut()) throw timeoutError()
      break
    }
  }

  /**
   * 取一份可用凭据；两次都拿不到就报明确的「去登录」错误。
   *
   * 抽成方法是因为它现在出现在**切号循环之外**（凭据由循环内的切号逻辑更新），
   * 而「拿不到 → refresh → 再拿」这套顺序必须与既有实现逐字一致。
   */
  private async resolveCredentialOrThrow(
    options: GenerateOptions,
  ): Promise<{ credential: ZcodeCredential; accountId: string | undefined }> {
    /** 本次请求私有的「实际选中账号」出口；不读进程级 Map，避免并发会话串号。 */
    const picked: { accountId?: string } = {}
    let credential = await this.options.resolveCredential(options.model, options.sessionId, picked)
    if (credential === undefined) {
      await this.options.refresh()
      credential = await this.options.resolveCredential(options.model, options.sessionId, picked)
    }
    if (credential === undefined) {
      throw new LlmError(
        'zcode: 没有可用的凭据 —— 请在 Jet Hub 的 ZCode 面板点「添加账号」完成登录'
        + '（本插件只用它自己的授权流程，不会读取本机 ZCode 客户端的登录态）',
        'MISSING_CREDENTIAL',
      )
    }
    return { credential, accountId: picked.accountId }
  }

  /**
   * 把**一次**上游请求经过闸门发出去，并把传输层异常翻译成 harness 的错误类别。
   *
   * ## 为什么必须经过闸门（`this.gate`）
   *
   * 上游 `429 code:3009` 是**并发配额** —— 同一时刻两个请求在飞，必有一个白撞。
   * 闸门还给「同一模型」加最小发车间隔（串行只保证不重叠，不保证有间隔）。
   * 依据与参数见 `model-gate.ts` 与 `zcode-product.ts` 的字段注释。
   *
   * ## ⚠ 闸门**只包这一下 fetch**，不包 captcha
   *
   * captcha 产出（几百毫秒到几秒）必须在闸门外 —— 否则会变成
   * 「排在 N 个请求后面再 mint」，那边的实测是 `mintMs` 从 200-500ms
   * 暴涨到 2500-3100ms。
   */
  private async sendUpstream(input: {
    url: string
    headers: Record<string, string>
    body: Record<string, unknown>
    signal: AbortSignal
    userSignal: AbortSignal | undefined
    timeoutMs: number
    model: string
  }): Promise<Response> {
    const { url, headers, body, signal, userSignal, timeoutMs, model } = input
    try {
      return await this.gate.run(
        model,
        async () => await this.fetchImpl(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal,
        }),
        { signal },
      )
    } catch (error) {
      /**
       * ⚠ 用户中断（无论是等待闸门还是 fetch 本身）**必须原样上抛** ——
       * 让 harness 归为 aborted；把它翻译成 TIMEOUT/TRANSPORT 会让
       * 「用户主动取消」变成「一次可重试的失败」（AGENTS.md 记过这条）。
       */
      if (error instanceof GateAbortedError) throw error
      if (userSignal?.aborted === true) throw error
      /**
       * ⚠ 超时必须归 `TIMEOUT`（它在 harness 的可重试集合里），不能混进
       * `TRANSPORT`：两者语义不同，文案也不该说「传输错误」。
       *
       * ⚠ 这里**不做** `clearTimeout` / `removeEventListener` —— 清理在
       * `stream()` 的 finally（覆盖整轮）。旧实现在 fetch 脚下就清理，
       * 于是流式读取阶段既无超时、也失了中断通道（见 `stream()` 的说明）。
       */
      if (signal.aborted) {
        throw new LlmError(
          `zcode: 请求超时（${timeoutMs}ms 内未完成）—— 上游可能长时间不返回数据`,
          'TIMEOUT',
          { cause: error as Error },
        )
      }
      throw new LlmError(
        `zcode: 请求失败：${error instanceof Error ? error.message : String(error)}`,
        'TRANSPORT',
        { cause: error as Error },
      )
    }
  }

  /**
   * 额度用尽 / 无权益时的**标记 + 换账号**。
   *
   * ## 与 `qoder-adapter.ts` 的同名方法同因同形（差异只在「标记到什么时候」）
   *
   * ⚠ **标记用的「当前账号」必须是调用方传入的 `activeAccountId`**，
   * 不能每次问 `this.options.currentAccountId()` —— 后者是「池当前的默认账号」，
   * 一旦切到下一个账号它**不会跟着变**：用它标记会**再标记一次旧账号**，
   * 而新账号从未被标记，下次取号又把新账号选中，于是在两个账号之间反复空转
   * （qoder 写单测时实测到了这一点：标记记录是 `['acct-A','acct-A']`）。
   *
   * ⚠ **必须把 `tried` 传给 `getAvailableAccount`**：池按用户手动顺序返回候选，
   * 刚失败的那个账号**可能仍排第一**，不排除就会拿回同一个、命中 `tried.has`
   * 而立即放弃切换（换号形同虚设）。
   *
   * ## 标记到什么时候
   *
   * ZCode 的免费额度是**按自然日**结算的（`billing/balance` 的桶带
   * `expires_at`，活动说明为「每日刷新」）。故与 qoder 一致取
   * **UTC+8 当日 24:00** —— 复用 `nextUtc8DayStartMs()`，**不**用
   * `parseRateLimitError` 的「1 小时后」兜底（那会让标记过早失效，
   * 用户 1 小时后再撞一次同样的墙）。
   *
   * ⚠ 只标记**该账号 + 该模型**（`updateModelRateLimit` 的既有语义）：
   * 额度是「账号 + 模型」维度的，同一账号在别的模型上仍可能可用。
   */
  private async switchAccountOnQuota(
    options: GenerateOptions,
    tried: Set<string>,
    activeAccountId: string | undefined,
  ): Promise<{ credential: ZcodeCredential; accountId: string } | undefined> {
    const pool = this.options.accountPool
    if (pool === undefined) return undefined

    if (activeAccountId !== undefined && activeAccountId.length > 0) {
      await pool.updateModelRateLimit(activeAccountId, options.model, nextUtc8DayStartMs())
      tried.add(activeAccountId)
    }

    // ⚠ 生产 `AccountPool` 一定有 `getAvailableAccountForSession`；单测里的
    //    结构化替身可能只实现 `getAvailableAccount`，故保留同语义的回落。
    //    ⚠ 总开关 = **池里的面板开关**（Jet Hub 页头，每次现读）；替身没实现
    //    `sessionBalanceEnabled` 时退回环境变量 `DSH_ZCODE_SESSION_BALANCE`
    //    （默认开）。与 `credential-resolver.ts` ③ 处同一套判据，不会分叉。
    const poolSwitch = typeof pool.sessionBalanceEnabled === 'function'
      ? pool.sessionBalanceEnabled()
      : sessionBalanceEnabled()
    const next = poolSwitch && typeof pool.getAvailableAccountForSession === 'function'
      ? await pool.getAvailableAccountForSession<ZcodeCredential>(
          this.product.id,
          options.model,
          options.sessionId,
          tried,
        )
      : await pool.getAvailableAccount<ZcodeCredential>(this.product.id, options.model, tried)
    if (next === null || next === undefined || tried.has(next.entry.id)) return undefined
    tried.add(next.entry.id)
    return {
      // 池的凭据类型是历史遗留的联合类型；运行时安全性由 provider 过滤保证
      // （查询用 `this.product.id`，取到的必是 zcode 凭据）。
      credential: next.credential,
      accountId: next.entry.id,
    }
  }

  /**
   * 释放自建的浏览器（由 `index.ts` 的 cleanup 调用）。
   *
   * ## ⚠ 这里**不再**放内部载体的需求位（有意为之，不是漏了）
   * 需求位是**进程级**状态，置位点自 2026-09-29 起唯一且只在
   * {@link ZcodeAuth.claimDailyWith} 的 `try/finally`（领取窗口）里 ——
   * **所有权随置位点一起搬走了**，于是清位也归它的 owner：
   * ① 领取窗口结束（`claimDailyWith` 的 `finally`）；
   * ② 进程卸载（`ZcodeAuth.stop()`，同一次 cleanup 里被调用）。
   *
   * 推理侧保留「清位」只会是个**无主的副作用**：它既不持有那个位，也没有任何
   * 窗口需要它来收尾；而留着它等于让「谁在写这个进程级状态」有第三个来源，
   * 下一个人改需求位的落点时更容易漏掉一处。
   * ⚠ 反向看守：`tests/unit/zcode-carrier-auth.spec.ts` 断言本文件里
   *   **不得**出现 `setCaptchaDemand` 的调用（在不需要验证的窗口里驱动 client 产出
   *   = 白耗阿里云「同设备每小时 150 次」的设备级配额）。
   * 归还 webview 租约那半在 client 侧
   * （`plugin-src/client/index.js` 把停止函数挂在 `ctx.effect` 的清理路径上）。
   */
  stop(): void {
    this.captchaBrowser?.dispose()
    this.captchaBrowser = undefined
  }
}

/**
 * 「**秒回空**」= 该账号对这个模型**没有权益**（不是链路故障）。
 *
 * ## 判据（两条同时成立，缺一不可）
 *
 * 1. 错误是 `EMPTY_RESPONSE`（上游 200 但一个内容块都没有）
 * 2. **耗时 < {@link ZCODE_FAST_EMPTY_MS}**（3 秒）
 *
 * ## 依据（`dsh-free-glm` 的实测，2026-09-29）
 *
 * 空回复有两种**成因完全不同**的形态，旧代码混为一谈，于是把用户引向
 * 「重启实例」这个**无效方向**：
 *
 * | 成因 | 耗时 | 壳日志特征 | 正确处置 |
 * |---|---|---|---|
 * | **模型无权益** | **150-200ms** | 从未出现 provider runtime headers 请求 | **换账号 / 换模型** |
 * | 链路卡住 | ≈ 180000ms | `durationMs≈180000, textLength:0` | 重试 / 重启 |
 *
 * 那边实测的原文：`GLM-5.3` 的请求**从未出现**「收到 provider runtime headers
 * 请求」，而 Flash 每次都完整走 —— 即实例拿不到该模型的鉴权材料，
 * **根本没发往上游**，于是立刻回一个空 content。
 *
 * @param error - `consumeAnthropicSse` 抛出的错误。
 * @param elapsedMs - 从开始消费到抛错的耗时。
 */
export function isFastEntitlementMiss(error: unknown, elapsedMs: number): boolean {
  if (!(error instanceof LlmError)) return false
  if (error.code !== EMPTY_RESPONSE_CODE) return false
  return elapsedMs < ZCODE_FAST_EMPTY_MS
}

/**
 * 「秒回空」被判为**权益/额度**问题时的错误文案。
 *
 * ## 为什么必须有这一段（真实缺陷，2026-10-01）
 *
 * **用户报障**：zcode 赠送额度用完之后，界面显示的是
 *
 * > 本轮运行失败　zcode: 模型返回了空响应（无任何 text / thinking / tool 内容）
 * > `EMPTY_RESPONSE`
 *
 * —— 这是 SSE 消费器的**通用**文案，它描述的只是「我们没收到内容」这个现象，
 * **完全没说出真实原因**（额度用尽），用户无从判断该等额度、换模型还是加账号。
 *
 * ## 判据本来就是现成的（这才是最可惜的地方）
 *
 * 「**秒回空** = 该账号对这个模型没有权益（请求根本没送达模型）」
 * 这条判据早就在 {@link isFastEntitlementMiss} 里，依据是那边的实测
 * （150-200ms 空响应 vs 卡住形态的 ≈180000ms）。
 * 但它此前**只用于决定「要不要切号」**，判据本身从未进入文案 ——
 * 于是走到「无法再切号」这一步时，抛出的还是那个通用的裸错误。
 *
 * ## 连带修掉的第二个缺陷：错误码
 *
 * 原先抛 `EMPTY_RESPONSE`，而它**在** harness 的 `DEFAULT_RETRYABLE_CODES`
 * 里 —— 于是「额度已用尽」这种**确定性**错误被白退避重试 5 次
 * （用户截图里的「已重试模型请求 (5/5)」就是它，约 15.5 秒）。
 * 现在抛 `QUOTA_EXCEEDED`（**不在**该集合里）→ 立即失败并给出真实原因。
 *
 * ⚠ 与 `qoder` 那次「110 额度错误落在 `SERVER`」是**同型缺陷**：
 * 用错误码的默认归类代替了对业务语义的判断（`AGENTS.md` 记过该教训）。
 *
 * ## ⚠ 措辞必须诚实：不断言是「额度用尽」还是「无权益」
 *
 * 这两种成因在 wire 上**表现完全相同**（都是秒回空），我们**无法区分**：
 * - 赠送额度用尽（`billing/balance` 的桶为 0）
 * - 该账号对这个模型没有权益（对照那边实测的 `GLM-5.3` 从未拿到鉴权材料）
 *
 * 故文案写「额度已用尽或该模型无可用权益」，并给出**两种都能解决**的建议 ——
 * 不编造一个我们其实没验证过的结论。
 *
 * @param model - 请求的模型 id（用户据此决定换哪个）。
 * @param attemptedAccounts - 本次已尝试过的账号数（>1 时才提，否则误导）。
 */
export function zcodeEntitlementErrorMessage(model: string, attemptedAccounts: number): string {
  const tried = attemptedAccounts > 1 ? `；已尝试 ${attemptedAccounts} 个账号` : ''
  return (
    `zcode: 账号在模型 "${model}" 上的额度已用尽或没有可用权益` +
    `（上游返回 200 但没有任何内容，请求未送达模型）${tried}。` +
    '请等待免费额度重置（按自然日结算）、改用其它模型，' +
    '或在 Jet Hub 的 ZCode 面板添加账号。'
  )
}

/** 适配器默认的退避等待（可被 signal 中断）。 */
async function defaultAdapterSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return
  await new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new LlmError('zcode: 退避等待期间请求已取消', 'TRANSPORT'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    if (signal?.aborted === true) {
      onAbort()
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * 上游「并发限流」的业务码。
 *
 * 实测形态（`dsh-free-glm` 抓到，`bench/CAPABILITY-REPORT.md` 有原始拒绝体）：
 * ```json
 * HTTP 429 {"code":3009,"msg":"model concurrency limit exceeded"}
 * ```
 *
 * ⚠ 它与 `1005` 都走 HTTP 429，**只看状态码分不清**（那边的注释原话：
 * 「429 的语义藏在 `{"code":1005}` 里」）。
 */
export const ZCODE_CONCURRENCY_CODE = '3009'

/**
 * 「秒回空」的耗时阈值（毫秒）—— 判据是「**快速**返回 + 内容为空」的组合。
 *
 * 依据（`dsh-free-glm/src/adapter.ts` 的 `EMPTY_REPLY_FAST_MS` 家族，
 * 实测 2026-09-29）：空回复有**两种成因完全不同**的形态：
 *
 * | 成因 | 耗时 | 处置 |
 * |---|---|---|
 * | **模型/账号无权益**（实例拿不到该模型的鉴权材料，根本没发上游） | **150-200ms** | 换账号 / 换模型 |
 * | 链路卡住（上游静默直到超时） | ≈ 超时上限（180s） | 重试 / 排查链路 |
 *
 * 取 3000ms：远高于实测的 200ms，又远低于卡住形态 —— 两者不会混淆。
 */
export const ZCODE_FAST_EMPTY_MS = 3_000

/**
 * 判断是否是**并发限流**（`3009`）—— 「等一下就能过」，故**重试**，
 * 且**不切账号**（换账号也一样撞，白白标记掉一个可用账号）。
 */
export function isZcodeConcurrencyLimited(status: number, body: string): boolean {
  if (looksLikeZcodeHtmlPage(body)) return false
  // ★ 风控短路（issue #85）：3012 正文里的 `3009` 不是并发限流。
  if (hasZcodeUnusualActivity(body)) return false
  if (status !== 429) {
    // 少数情况下上游用 200/403 包裹限流体，故正文命中同样认。
    if (!body.includes(ZCODE_CONCURRENCY_CODE)) return false
  }
  return body.includes(ZCODE_CONCURRENCY_CODE) || /concurrency\s+limit/i.test(body)
}

/**
 * 判断是否是**额度用尽**（确定性错误：等到账期重置才可能恢复）。
 *
 * 两个码都要认：
 * - `1005` `exceed quota limit` —— 免费额度通道的**额度用尽**
 * - `1113` `余额不足或无可用资源包` —— ultra/coding-plan 侧的余额不足
 *
 * ⚠ **必须排除 `3009`**：并发限流同样返回 429，但它「等一下就能过」，
 * 若被归到这里就会把账号错标成「当日用尽」（误伤一个完全可用的账号，
 * 与 `qoder` 那次「把 rate_limit 当成 billing」是同一类错误）。
 *
 * ⚠⚠⚠ **必须排除边缘/CDN 的 HTML 错误页**（真实缺陷，2026-10-07 实测）：
 * 本函数下游会 `switchAccountOnQuota()` ⇒ **写 `modelRateLimits` 到次日 0 点**。
 * 而 `body.includes('1005')` 是**裸子串**匹配，边缘页里出现 `1005` 完全正常
 * （`<title>1005</title>`、`width:1005px`、某个 hash 值）——
 * 实测 3 账号池边缘故障：连换两个号，两个**完全可用**的账号被封到次日，
 * 而用户只是遇到了一次网络抖动。这比文案难看严重得多：**误封可用账号**。
 * ⇒ HTML 判据必须在**分类之前**短路（判据见 {@link looksLikeZcodeHtmlPage}）。
 */
export function isZcodeQuotaExhausted(status: number, body: string): boolean {
  if (looksLikeZcodeHtmlPage(body)) return false
  /**
   * ★★★ **风控（3012）必须短路这三条判据**（issue #85，2026-11-24）。
   *
   * ## 缺陷
   *
   * `3012` 的响应正文里**完全可能**出现 `1005` / `3009` / `3007`：
   *
   * - 领取路径的真实 plan_id 就是 `zcode-v3-start-plan-trust-1005`；
   * - `logid` 常含数字串；
   * - 上游的 `detail` 字段也可能带这些数字。
   *
   * 于是三条判据会命中，而它们各自驱动一条**有害**的动作：
   *
   * | 判据 | 命中后做什么 | 危害 |
   * |---|---|---|
   * | 额度 | `switchAccountOnQuota` 换号 | **把池里可用号逐个撞一遍并各写一条「到次日 0 点」的限流标记**（实测 2026-11-13 三个号全被烧）|
   * | 并发 | 退避后 `continue` | **对风控请求重发** |
   * | captcha | 补产 captcha 后重发 | 白烧阿里云「同设备每小时 150 次」的设备级配额 |
   *
   * 而本仓笔记与代码注释都已确立：**「对 405 重试不只是无用，是有害的」**
   * （见本文件「405 恒不可重试」那段）。这三条判据正好绕过了那句话。
   *
   * ## 修法
   *
   * 与既有的 `looksLikeZcodeHtmlPage` 短路**同轴**：风控一律先返回 `false`。
   * 顺序：**HTML 边缘页 → 风控 → 各自的真实判据**。
   */
  if (hasZcodeUnusualActivity(body)) return false
  if (isZcodeConcurrencyLimited(status, body)) return false
  if (body.includes('1113') || body.includes('余额不足')) return true
  if (body.includes('1005')) return true
  // 文案兜底：`1005` 这个码值由服务端下发，若上游改用别的码值表达同一语义，
  // 只认码会漏判。关键词**必须窄** —— `quota`/`balance` 之类泛词会误伤
  // 模型正文里恰好讨论「额度」的内容（与 qoder 的 `looksLikeBillingError` 同因）。
  return /exceed\s+quota\s+limit|quota\s+(?:has\s+been\s+)?exhausted/i.test(body)
}

/**
 * 判断是否是 **captcha 校验失败**（`3007`）——「换个新 param 就能过」。
 *
 * ## 为什么单独抽出来（2026-10-01）
 * 它是「先探后取」的**触发条件**：不带验证头的请求被判 `3007` 时，适配器要在
 * **内部**补产并重发（见 `stream()` 的分支 ③），而不是把它抛给 harness ——
 * 后者会让用户先看到一次可见失败，而这次失败是我们**预期到**的探测代价。
 *
 * ⚠ **不判 HTTP 状态码**：`httpErrorCodeForZcode()` 现在就是按正文里的 `3007`
 * 归类的（`RATE_LIMIT`），与 `isZcodeConcurrencyLimited` 允许「非 429 包裹」同理 ——
 * 网关换个状态码包裹同一业务码时，判据不能跟着漏。
 */
export function isZcodeCaptchaRejected(status: number, body: string): boolean {
  void status
  // ⚠ HTML 边缘页必须豁免：否则边缘页里一个 `3007` 数字就会让适配器去
  // **补产 captcha 并重发**（`stream()` 的分支 ③），而边缘拦截下重发必然
  // 还是边缘页 —— 白烧一次浏览器验证（阿里云「同设备每小时 150 次」的
  // 设备级配额），且把一次明确的网络故障变成一次慢吞吞的内部重试。
  if (looksLikeZcodeHtmlPage(body)) return false
  // ★ 风控短路（issue #85）：3012 正文里的 `3007` 不是 captcha 校验失败 ——
  //   否则会补产 captcha 并重发，白烧设备级配额。
  if (hasZcodeUnusualActivity(body)) return false
  return body.includes('3007') || /captcha\s+verify\s+failed/i.test(body)
}

/**
 * 并发限流重试的退避时长（**线性**：base、2×base、…）。
 *
 * 参数依据（`dsh-free-glm` 的实测）：退避起点从 900ms 提到 **1500ms** ——
 * 实测 900ms 的重试**仍然撞 429**，说明并发窗口比 900ms 长。
 * 重试 2 次，最坏总等待 ≈ 1500 + 3000 = 4.5 秒（用户可接受）。
 *
 * @param attempt - 已失败次数（0 表示第一次失败后的等待）。
 */
export function zcodeConcurrencyRetryDelayMs(attempt: number, baseMs: number): number {
  const base = baseMs > 0 ? baseMs : 1_500
  return base * (Math.max(0, Math.floor(attempt)) + 1)
}

/**
 * 给工具表的**最后一个**工具打 prompt caching 断点。
 *
 * ## 为什么只打一个（这是 Anthropic 缓存的语义，不是省事）
 *
 * Anthropic 的 prompt caching 是**前缀式**的：某个位置上的
 * `cache_control` 断点覆盖「**该断点之前的所有内容**」（system + 它之前的全部 tools）。
 * 故只在最后一个 tool 上打一个点，就等于把「system + 全部 tools」整段纳入缓存，
 * **不必逐个打**（而逐个打会撞上「最多 4 个断点」的上限，见下）。
 *
 * ## 真实缺陷（本仓库此前缺失，证据来自 dsh-free-glm 的 P0-2）
 *
 * 那边 dump 出的实际请求里：
 * ```
 * system blocks:  len=42 cc=True / len=2856 cc=True / len=2836 cc=True
 * tools[0] keys:  name, description, input_schema   ← 无 cache_control
 * ```
 * **24 个工具、19492 字节，一个断点都没有** —— 每步请求全量重算这段 prefill。
 *
 * 本仓库同样缺（`toAnthropicTools` 从不产出 `cache_control`），且我们还有个
 * 放大器：`system` 里含调用方（DSH）的完整规范。⇒ 这条对**每一步**都有效，
 * 是端到端耗时的主要可优化项之一。
 *
 * ## ⚠ 断点预算
 *
 * Anthropic 单请求最多 **4 个** `cache_control` 断点。`zcode-identity.ts` 的
 * system 块当前是「每块都打」（3-4 个）—— 已贴近上限。若上游因超限报错，
 * 把 system 收敛成「只在最后一块打断点」（那样仍覆盖全部 system 块），
 * 再把预算留给这里的 tools 断点。
 *
 * @param tools - 转换后的 Anthropic 工具数组（**不修改入参**）。
 */
export function withToolCacheBreakpoint<T extends object>(
  tools: readonly T[],
): (T | (T & { cache_control: { type: 'ephemeral' } }))[] {
  if (tools.length === 0) return []
  return tools.map((tool, index) =>
    index === tools.length - 1
      ? { ...tool, cache_control: { type: 'ephemeral' as const } }
      : tool,
  )
}

/**
 * 把上游错误翻成人能看懂的一句话。
 *
 * ## 两个业务码要单独说清，因为它们的**处理方式完全不同**：
 * - `3007` = captcha 校验失败（**可重试**：换个新 param 即可）
 * - `3012` = 风控拦截（**不要重试**：有账号冷却惩罚，重复触发会升级封禁）
 *
 * ## `3012` 会附带一行**可观测诊断**（Gitee issue IKJI0Y）
 *
 * 3012 是唯一一个「用户什么都做不了、又完全看不出原因」的错误：冷却惩罚
 * 不可逆，而既有文案只有固定句 + 原始响应。issue 的原话是
 * 「目前唯一能确认的是身份块字符数这一项，而它恰好是正常的」——
 * 即诊断信息缺到连**排除法**都做不了。
 *
 * ⇒ `diagnostic` 由调用方（`stream()`）组装，内容见
 * {@link formatZcodeDiagnostic}：**只含账号序号、进程内计数、间隔、
 * 实测身份块字符数、日期块有无**，**不含任何凭据**。
 * 未提供时行为与原来逐字一致（单测直接调用本函数的用例不受影响）。
 *
 * ## ⚠ 非 JSON 且形如 HTML 时（边缘 CDN 错误页）
 *
 * 实测拿到的是 `text/html`，正文是阿里云 ESA 的错误页（issue IKJRM4），
 * 原先走 `trimmed.slice(0, 200)` ⇒ 把 CSS 选择器当错误文案倒给用户。
 * 现由 {@link looksLikeZcodeHtmlPage}（形态）+ {@link formatZcodeEdgePageHint}（文案）
 * 处理，两者都在 `zcode-diagnostics.ts` —— 与领取侧 `zcode-upstream.ts`
 * **共用同一份**，任何一侧改判据都必须同步另一侧。
 *
 * ⚠⚠ **判据侧与文案侧必须同时改**（PR #78 的教训）：该 PR 只换了文案侧的
 * `suffix`，而下游 `isZcodeQuotaExhausted` / `httpErrorCodeForZcode` 一行没动 ——
 * 边缘页里一个 `1005` 就会换号并把账号封到次日，而文案正写着「更换账号无效」。
 */
export function describeUpstreamError(
  status: number,
  body: string,
  diagnostic?: string,
): string {
  const trimmed = body.trim()
  let code: unknown
  let message: unknown
  try {
    const parsed = JSON.parse(trimmed) as { code?: unknown; msg?: unknown; message?: unknown }
    code = parsed.code
    message = parsed.msg ?? parsed.message
  } catch {
    // 非 JSON：原样截断。
  }

  /**
   * ⚠ **非 JSON 且形如 HTML ⇒ 是边缘/CDN 页，不是业务错误**（2026-10-06 实测）。
   *
   * 背景：实测拿到 405 + `text/html`，正文是阿里云 ESA 的错误页
   * （`<!doctypehtml>…<title>405</title>…`，含 `data-spm` 特征）。
   * 原实现走 `trimmed.slice(0, 200)`兜底 ⇒ **把 CSS 选择器当错误文案倒给用户**：
   *
   *   HTTP 405：<!doctypehtml><html lang="zh-cn">…<style>a,body,div,h2,html,p{m
   *
   * 与会话日志里的报错**逐字一致**（`session-de28317b`，2026-10-07 00:10）。
   *
   * 为什么必须单独判：
   * 1. HTML 页里没有任何业务信息，`slice(0,200)` 截出来的是 CSS/标签噪声，
   *    用户读完不知道发生了什么；
   * 2. 边缘拦截是**上游侧故障**（或路径被规则拦），与「额度」「凭据」
   *    完全不同 —— 归错方向会让用户去充值/重新登录，白跑一趟；
   * 3. 边缘页会随 CDN 配置变化，把前200 字符原样展示等于把**不稳定的内容**
   *    写进错误文案，将来无法复现。
   *
   * ⇒ 单独识别并给出「上游/网络层」口径的提示；同时保留一个短前缀便于排查。
   *
   * ⚠⚠⚠ **判据复用 {@link looksLikeZcodeHtmlPage}**，且**必须在所有业务分支
   * 之前短路**（PR #78 的教训，初版只换 suffix 造成两个真缺陷）：
   *
   * ① **401 自相矛盾**：`code === 1002 || status === 401` 分支会把 suffix 拼到
   *    「凭据失效…删除该账号后重新添加登录」之后，于是同一条消息既让用户
   *    删号重登、又说「更换账号无效」—— **互斥指令**。实测该分支
   *    `calls=1, marks=[]`：删号纯属白跑，用户会真去删掉一个健康凭据。
   * ② **业务码被页面里的数字劫持**：HTML 页里出现 `1005` / `3009` / `3007` /
   *    `3012`（CSS 值、`<title>`、hash）时，下面每一条 `trimmed.includes(...)`
   *    都会命中 ⇒ 报成「额度用尽 / 并发限流 / captcha 失败 / 风控」，
   *    **与「更换账号无效」正面对撞**，且会把账号封到次日。
   *
   * ⇒ 边缘页**不是业务层错误**，它不该进入任何业务分支的前缀。
   *
   * ⚠⚠⚠ **但正文里的业务码/风控语义绝不短路**（2026-10-07 两轮实测打出的回归）：
   * 上游确有**以标签开头、却不是边缘页**的报文：
   *
   * ```
   * {"code":3012,...}                                        ← 合法 JSON，有权威码
   * <h1>Error 3012</h1>upstream connect timeout              ← 非法 JSON，但正文带 3012
   * <h1>Error 3012</h1> request has been blocked due to unusual activity.
   * ```
   *
   * 无条件短路会把它们从「**别重试**」（有冷却惩罚）降级成「**稍后重试**」——
   * 两个用户动作**完全相反**，且反复重试会把 30 分钟冷却推成 24 小时。
   *
   * ⇒ 判据必须与 {@link hasZcodeUnusualActivity} 的**优先级约定同轴**：
   * **有权威业务码 ⇒ 只信码；无码但有风控语义 ⇒ 也不是页面**。
   */
  if (
    code === undefined
    && !hasZcodeUnusualActivity(trimmed)
    && looksLikeZcodeHtmlPage(trimmed)
  ) {
    /**
     * ★ **`405` 要说清「不会重试」**（2026-10-25，issue IKQ4B4）。
     *
     * 归类侧（{@link httpErrorCodeForZcode}）已把 405 单开成
     * `PERMISSION_DENIED`（**不在** `DEFAULT_RETRYABLE_CODES` 里）
     * ⇒ harness **不会**再重试。若文案仍走 {@link formatZcodeEdgePageHint}
     * 那句「建议稍后重试」，就是**归类与文案分叉** —— 用户按文案等了、
     * 重试了，什么都不会发生（本机实测「重试了 3 个 5 次都没用」）。
     *
     * ⚠ 这正是本仓库记录过的家族形态：`IKLBSH`（`AUTH` 吞 message）、
     *   `!IKIZNK`（思考死循环复用 `max-tokens`）—— **文案本身就是出路**的
     *   错误，码与文案必须同轴。
     *
     * ⚠⚠ **ESA 专属措辞让位**：`formatZcodeEdgePageHint` 里的「边缘CDN」
     *   是 ESA 页（带 `data-spm` 特征）的专属词，守卫
     *   「ESA 分支与通用分支必须可区分」钉住「普通 405 页不得含边缘CDN」。
     *   故这里**刻意不含**那个词 —— 405 的风控口径是**所有** 405 页共用的，
     *   把它写成 ESA 专属会让非 ESA 的 405 页退化成通用分支。
     *   （两条 405 文案守卫的诉求同时满足：既说「未到达 + 更换账号无效」，
     *     又不冒充 ESA。）
     *
     * ⚠ 只覆盖 **405**：其它状态码的边缘页仍是「上游/网络层」口径
     *   （5xx 瞬断确实该稍后重试，2026-10-07 那次修复的正面价值在这里保留）。
     */
    if (status === 405 && !looksLikeZcodeEsaPage(trimmed)) {
      return (
        `HTTP 405：上游风控拦截（请求未到达 ZCode 服务端，返回的是 HTML 错误页）——` +
        `该错误**不会自动重试**：405 在 ZCode 是风控拦截的专属状态码，` +
        `重试会加重账号冷却惩罚（30 分钟起，反复触发升级到 24 小时乃至停用）。` +
        `**更换账号无效**（与账号余额、凭据有效性无关），请更换出口网络或稍后再试。` +
        `${extractZcodeLogId(trimmed, undefined) !== undefined
          ? ` logid：${extractZcodeLogId(trimmed, undefined)}`
          : ''}`
      )
    }
    return `HTTP ${status}：${formatZcodeEdgePageHint(trimmed, status)}`
  }

  const suffix = typeof message === 'string' && message.length > 0
    ? message
    : trimmed.slice(0, 200)

  /**
   * ⚠ 两个**限流/额度**码要单独说清，因为用户该做的事完全不同：
   * - `3009` 并发限流：**等一下再试**（我们已经退避重试过，仍失败说明窗口更长）
   * - `1005` 额度用尽：等额度重置或**换账号**（重试无意义）
   *
   * 🔴 **并发文案的判定必须先于 1005 码分支**（2026-10-06 凌晨真实故障）：
   * 上游会把并发限流的文案装进额度码下发——实测
   * `429 + {"code":1005,"msg":"user concurrency limit exceeded"}`。按码先判
   * 会报「额度用尽——请等待额度重置或更换账号」，而 msg 明说等一下就能过，
   * **建议全错**。故：正文含并发文案 ⇒ 一律按并发报（无论 code 是 3009 还是 1005）。
   */
  /**
   * ★★★ **风控文案必须排在 `3009` / `1005` / `3007` 三条之前**（issue #85，2026-11-24）。
   *
   * 旧顺序是「`3009` → `1005` → `3007` → 风控」⇒ 一个 3012 会被说成
   * 「并发限流」/「额度用尽」/「captcha 校验失败」，**三条建议全是错的**：
   * 用户照文案去「等额度」「重试」，而风控的正确动作是**换身份块/换账号**。
   *
   * 而且 `1005` 那条还会建议「换账号」—— 实测三个号就是被这个循环烧掉的
   *（见 {@link isZcodeQuotaExhausted} 新增的注释）。
   *
   * ⚠ 与归类轴（{@link httpErrorCodeForZcode}）和三条 `is*` 判据**同轴**：
   *    风控一律先于业务码。
   */
  if (hasZcodeUnusualActivity(trimmed)) {
    /**
     * ★ 文案走**共用实现**（Gitee issue IKJOQB）—— 判据与措辞都只在
     * {@link formatZcodeUnusualActivityMessage} 里有一份。
     *
     * ⚠ 传的是**裸诊断**（`diagnostic`），不是 `本机诊断：…` 那种拼好的行 ——
     * 前缀由共用函数自己加。
     * ⚠ 不传 `subject` ⇒ 首句与历史输出**逐字一致**
     * （`上游风控拦截（3012 unusual activity）。`），既有单测不受影响。
     * ⚠ 判据用 `hasZcodeUnusualActivity`（**先信解析出的 `code`**，无码时才看
     *   正文且要求风控语义共现）——原先的 `trimmed.includes('3012')` 会把
     *   `13012` / `plan-3012-trust` 一并命中。
     */
    return formatZcodeUnusualActivityMessage({ diagnostic, rawResponse: suffix })
  }
  if (code === 3009 || trimmed.includes('3009') || isZcodeConcurrencyLimited(status, trimmed)) {
    return (
      `上游并发限流（model concurrency limit exceeded）——` +
      `已按退避重试仍未通过，请稍后重试。原始响应：${suffix}`
    )
  }
  if (code === 1005 || trimmed.includes('1005')) {
    return (
      `额度用尽（1005 exceed quota limit）——` +
      `该账号在这个模型上的免费额度已用完，请等待额度重置或更换账号。原始响应：${suffix}`
    )
  }
  if (code === 3007 || trimmed.includes('3007')) {
    return `阿里云 captcha 校验失败（3007）。请重试；若持续失败，检查浏览器是否可用。`
  }
  if (code === 1002 || status === 401) {
    // ⚠ 必须指向 Jet Hub 而不是官方客户端：凭据只有插件自己会写
    //   （`~/.zcode/v2/credentials.json` 那条回退路已于 2026-10-05 删除），
    //   让用户「去官方客户端重新登录」会把他引到一个**完全无效**的操作上。
    return `凭据失效（${status}）。请在 Jet Hub 的 ZCode 面板删除该账号后重新添加登录。${suffix}`
  }
  return `HTTP ${status}：${suffix}`
}

/**
 * 把上游错误码映射到 harness 的错误类别。
 *
 * ⚠ 映射决定了**会不会被自动重试**（harness 的 `DEFAULT_RETRYABLE_CODES`
 * 是 `[EMPTY_RESPONSE, RATE_LIMIT, SERVER, TIMEOUT, TRANSPORT]`）：
 *
 * | 上游 | 映射 | 会被重试吗 | 理由 |
 * |---|---|---|---|
 * | `3007` captcha | `RATE_LIMIT` | **是** | 换新 param 就能过，值得重试 |
 * | **并发文案**（装在任意码里） | `RATE_LIMIT` | **是** | 等一下就能过（2026-10-06 事故） |
 * | `3012` 风控 | `PERMISSION` | **否** | 有账号冷却惩罚，重试会加重 |
 * | `1002`/401 | `AUTH` | 否 | 需用户重新登录 |
 * | `1113` 余额 / `1005` 额度 | `QUOTA_EXCEEDED` | **否** | 确定性错误（等重置/充值） |
 * | 其余 5xx | `SERVER` | 是 | 暂时性 |
 *
 * ## ⚠⚠ `3012` 的判据必须与文案侧**同一份**（真实缺陷，2026-10-05 审计打出）
 *
 * 此前本函数用裸 `trimmed.includes('3012')`，而同一个文件里
 * {@link describeUpstreamError} 当时已改用收窄的 helper —— **只改了一半**。
 * 后果：正文含 `13012` 的**瞬断 5xx** 被归成 `PERMISSION`，而
 * `PERMISSION` **不在** harness 的 `DEFAULT_RETRYABLE_CODES` 里
 * ⇒ 本该自愈的重试被**放弃**。实测：
 *
 * ```
 * httpErrorCodeForZcode(500, 'upstream error 13012')      = PERMISSION  ← 错
 * httpErrorCodeForZcode(503, 'backend 13012 unavailable') = PERMISSION  ← 错
 * httpErrorCodeForZcode(503, 'backend unavailable')       = SERVER      ← 对
 * ```
 *
 * ⇒ 改用 {@link hasZcodeUnusualActivity}：它**先信解析出的 `code`**
 * （`{"code":3012}` 仍是 `PERMISSION`，故本函数的既有语义不变），
 * 无码时才看正文且要求风控语义共现。
 */
export function httpErrorCodeForZcode(status: number, body: string): string {
  const trimmed = body.trim()
  /**
   * ⚠⚠⚠ **HTML 边缘页必须最先短路**（2026-10-07 实测，本函数是「只改了一半」
   * 的**第二次复发** —— 上一轮是 3012，详见本函数头部注释）。
   *
   * 下面是**一串裸子串判据**（`3007` / `1113` / `余额不足` / `1005`），而边缘页里
   * 出现这些数字是**完全正常**的（`<title>1005</title>`、`width:1005px`）。
   * 实测危害：
   *
   * | 输入 | 未短路时 | 正确 |
   * |---|---|---|
   * | `500` + 含 `1005` 的边缘页 | `QUOTA_EXCEEDED`（**不可重试**） | `SERVER`（可退避重试 5 次）|
   * | `429` + 含 `1005` 的边缘页 | `QUOTA_EXCEEDED`（不可重试） | `SERVER` |
   * | `429` + 含 `3007` 的边缘页 | `RATE_LIMIT`（触发补产 captcha 重发）| `SERVER` |
   *
   * 第一行最严重：一个**本该被自动退避重试 5 次的瞬断 5xx**，因为错误页里有个
   * `1005` 就被标成不可重试 ⇒ 用户只看到一次失败，故障期变成全面不可用。
   *
   * ⚠ 取 `SERVER` 的理由：它**在** harness 的 `DEFAULT_RETRYABLE_CODES` 里，
   * 与文案「建议稍后重试」一致；而边缘故障本质是**暂时性**的。
   *
   * ⚠⚠ **但正文里的业务码/风控语义绝不短路**（2026-10-07 两轮实测打出的回归）：
   * 本函数原先无条件短路，会把带业务码的报文（**不是**边缘页）
   * 从 `PERMISSION`（**别重试**，有冷却惩罚）降级成 `SERVER`（**稍后重试**）
   * ⇒ 反复重试会把 30 分钟冷却推成 24 小时。
   *
   * ⇒ 与 {@link describeUpstreamError} 的短路条件**保持同一句**（同源同批维护）：
   * 「有权威码 ⇒ 只信码；无码但有风控语义 ⇒ 也不是页面」。
   * ⚠ 这两处条件必须一致 —— 分叉就是又一次「只改了一半」。
   */
  /**
   * ★ **`405` 恒不可重试**（2026-10-25，Gitee issue IKQ4B4 + 本机实测）。
   *
   * ## 位置：必须在 HTML 短路**之前**，但在「有权威业务码」**之后**
   *
   * 两个邻位都不能错：
   * - 放在 HTML 短路**之后** ⇒ 405 最常见的形态就是边缘 HTML 页
   *   （`<title>405</title>`，无码无语义），那一格会先返回 `SERVER`
   *   ⇒ 本格永不可达（初版正是这么放的，5 条用例实测全红）；
   * - 放在业务码解析**之前** ⇒ `{"code":1005}` + 405 会被误判成
   *   `PERMISSION`，而它本该是 `QUOTA_EXCEEDED`（真实回归，
   *   本仓库「只改了一半」陷阱的又一次现身 —— 实测 1 条用例红）。
   *
   * ⇒ 判据与 {@link hasZcodeUnusualActivity} 的优先级约定同轴：
   *   **有权威码 ⇒ 只信码；无码 ⇒ 405 才是风控**。
   *
   * ⚠⚠ 第三个邻位：**码不能取 `PERMISSION`**（那会破坏一条仓库铁律）。
   * `tests/unit/zcode-claim-3012.spec.ts` 有一条等价守卫：
   * 「`httpErrorCodeForZcode(...) === 'PERMISSION'` ⟺
   *   `hasZcodeUnusualActivity(...)`」—— 它钉的是「PERMISSION 就是风控」。
   * 而 405 的边缘页**没有风控语义**（`hasZcodeUnusualActivity` 判 false）
   * ⇒ 归 `PERMISSION` 会让这条守卫红，且语义上也是冒名
   *   （用户看到的是风控文案，实际是链路拦截）。
   *
   * ⇒ 取 **`PERMISSION_DENIED`**：与 `cline-adapter` 的地域限制、
   *   `buddy-adapter` 的渠道校验同口径 —— 都是「账号/链路级拦截、
   *   不可重试、但不冒充具体某一种上游错误」。它**不在**
   *   harness 的 `DEFAULT_RETRYABLE_CODES` 里 ⇒ 不会白重试，正是目的。
   */
  if (
    readZcodeBusinessCodeFromBody(trimmed) === undefined
    && !hasZcodeUnusualActivity(trimmed)
    && status === 405
  ) {
    return 'PERMISSION_DENIED'
  }
  if (
    readZcodeBusinessCodeFromBody(trimmed) === undefined
    && !hasZcodeUnusualActivity(trimmed)
    && looksLikeZcodeHtmlPage(trimmed)
  ) return 'SERVER'
  // 🔴 并发文案**先于**额度码判定：上游曾把并发限流装进 1005 码下发
  // （429 + {"code":1005,"msg":"user concurrency limit exceeded"}，2026-10-06），
  // 按码先判会让一个「等一下就能过」的瞬态错误被报成不可重试的「额度用尽」。
  /**
   * ★★★ **风控必须排在两条裸子串判据之前**（issue #85）。
   *
   * 旧顺序是「并发 → `3007` → 风控」⇒ 3012 正文里带 `3009` / `3007` 时会被归成
   * `RATE_LIMIT`，而它在宿主 `DEFAULT_RETRYABLE_CODES` 里 ⇒ **harness 白退避重试 5 次**。
   *
   * 本条与本文件「405 恒不可重试」那句注释同轴：风控是**确定性拒绝**，
   * 任何「等一下再试」的分类都是错的。
   */
  if (hasZcodeUnusualActivity(trimmed)) return 'PERMISSION'
  if (isZcodeConcurrencyLimited(status, trimmed)) return 'RATE_LIMIT'
  if (trimmed.includes('3007')) return 'RATE_LIMIT'
  if (trimmed.includes('1113') || trimmed.includes('余额不足') || trimmed.includes('1005')) {
    return 'QUOTA_EXCEEDED'
  }
  if (status === 401 || trimmed.includes('1002')) return 'AUTH'
  if (status === 429) return 'RATE_LIMIT'
  if (status >= 500) return 'SERVER'
  if (status === 400) return 'INVALID_REQUEST'
  // ⚠ `405` 已在函数**开头**单开（见那里的长注释）—— 这里不能再放一份，
  //   否则是「同一语义两处判据」（本仓库红线），且开头那格会让这格永不可达。
  return 'SERVER'
}

/**
 * 在 `ctx.llm` 上注册 zcode provider 路由与适配器。
 *
 * 返回适配器实例：Jet Hub「显示列表」需要 `listAllModels()`
 * （不受黑名单影响、带最终展示名）。`ctx.llm` 不透传自定义方法，
 * 故须由调用方持有引用并在 `index.ts` 的 `modelAdapters` 里登记。
 */
export function registerZcodeLlm(ctx: Context, options: ZcodeAdapterOptions): ZcodeAdapter {
  const product = options.product ?? ZCODE
  const adapter = new ZcodeAdapter({
    ...options,
    // ⚠️ 注入**唯一**的广播实现（`src/catalog-broadcast.ts`），不要在这里
    // 另写一份 emit —— 两份实现必然漂移（issue IKJVTF 的缺陷① 就是「十处全漏」）。
    onCatalogLoaded: () => broadcastCatalogChanged(ctx),
  })
  registerAdapterIdempotent(ctx.llm, [product.id], adapter)
  return adapter
}
