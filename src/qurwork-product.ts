/**
 * QuWork（`quwork.cn`）产品常量与模型兜底表。
 *
 * ## 协议事实（2026-12-08 实测）
 *
 * - 模型网关：`https://llm.quwork.cn/v1`，标准 OpenAI Chat Completions
 *   （`GET /v1/models` 与 `POST /v1/chat/completions` 均 200）。
 * - 鉴权：`Authorization: Bearer sk-…`（账号登录后下发的 `llm_token`）。
 * - 账号接口：`https://llm.rrzu.com`（网页登录、`/api/user/self` 积分）。
 * - 网页登录页：`https://quwork.cn/chat/login`（手机号验证码 / 微信扫码 + 阿里云滑块）。
 *   登录成功后 `localStorage['quwork-chat-auth'].session.llmToken` 即模型令牌。
 *
 * @module src/qurwork-product.ts
 */

/** QuWork 渠道 provider id（`provider-registry.ts` 要求纯小写字母）。 */
export type QurworkProviderId = 'qurwork'

/** QuWork 渠道产品配置（纯数据）。 */
export interface QurworkProduct {
  readonly id: QurworkProviderId
  readonly displayName: string
  /** OpenAI 兼容模型网关。 */
  readonly apiBase: string
  /** 账号/积分 API Origin（与模型网关不同域）。 */
  readonly accountBase: string
  /** 网页登录页（独立可见浏览器窗口打开）。 */
  readonly loginUrl: string
  /** 默认凭据 ref 名。 */
  readonly defaultCredentialRef: string
  /** 账号池 ref 前缀。 */
  readonly refPrefix: string
  /** 首个 token 的等待上限（毫秒）。 */
  readonly chatHeaderTimeoutMs: number
  /** 流式分块之间的等待上限（毫秒）。 */
  readonly chunkTimeoutMs: number
}

/** QuWork 产品常量（唯一真相源）。 */
export const QURWORK: QurworkProduct = {
  id: 'qurwork',
  displayName: 'QuWork',
  apiBase: 'https://llm.quwork.cn/v1',
  accountBase: 'https://llm.rrzu.com',
  loginUrl: 'https://quwork.cn/chat/login',
  defaultCredentialRef: 'QURWORK_ACCOUNT',
  refPrefix: 'QURWORK',
  chatHeaderTimeoutMs: 60_000,
  chunkTimeoutMs: 120_000,
}

/** QuWork 模型条目（远端与兜底共用）。 */
export interface QurworkModelEntry {
  readonly id: string
  readonly name: string
  readonly contextWindow?: number
  readonly maxTokens?: number
  readonly supportsImage?: boolean
  /** 可选思考档位（只有确实支持切换的模型才声明）。 */
  readonly efforts?: readonly string[]
}

/**
 * 已知模型兜底表。
 *
 * 数据来自 QuWork 桌面端远程模型配置（`qurvis-desktop-model-config` v9，2026-12-02）
 * 与本机实测。**未知模型不得虚构窗口/输出上限**（本仓库硬约定）：
 * 远端 `/v1/models` 不下发这些字段时，这里查不到就留空。
 */
export const QURWORK_FALLBACK_MODELS: readonly QurworkModelEntry[] = Object.freeze([
  { id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash', contextWindow: 1_000_000, maxTokens: 384_000, supportsImage: true, efforts: ['off', 'low', 'high', 'max'] },
  { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro', contextWindow: 1_000_000, maxTokens: 384_000, supportsImage: false, efforts: ['off', 'low', 'high', 'max'] },
  { id: 'kimi-k2.7-code', name: 'Kimi-K2.7-Code', contextWindow: 1_000_000, maxTokens: 128_000, supportsImage: false },
  { id: 'kimi-k2.6', name: 'Kimi-K2.6', contextWindow: 1_000_000, maxTokens: 262_144, supportsImage: true },
  { id: 'glm-5.2', name: 'GLM-5.2', contextWindow: 1_000_000, maxTokens: 128_000, supportsImage: false },
  { id: 'glm-5.3-flash', name: 'GLM-5.3 Flash', contextWindow: 1_000_000, maxTokens: 128_000, supportsImage: true },
  { id: 'qwen3.7-plus', name: 'Qwen3.7-Plus', contextWindow: 1_000_000, maxTokens: 128_000, supportsImage: true },
  { id: 'qwen3.8-flash', name: 'Qwen3.8-Flash', contextWindow: 1_000_000, maxTokens: 128_000, supportsImage: true },
  { id: 'qwen3.8-max', name: 'Qwen3.8-Max', contextWindow: 1_000_000, maxTokens: 128_000, supportsImage: false },
  { id: 'MiniMax-M2.5', name: 'MiniMax-M2.5', contextWindow: 1_000_000, maxTokens: 32_768, supportsImage: false },
])

/** 按 id 查兜底模型元数据（大小写不敏感）。 */
export function qurworkFallbackModelOf(id: string): QurworkModelEntry | undefined {
  const needle = id.trim().toLowerCase()
  return QURWORK_FALLBACK_MODELS.find((model) => model.id.toLowerCase() === needle)
}
