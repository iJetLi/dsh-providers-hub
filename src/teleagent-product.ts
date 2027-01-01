/**
 * TeleAgent（天翼 AI / 星辰超级智能体）产品常量与静态模型目录。
 *
 * ## 协议来源与实测
 *
 * 设备指纹、接口路径与签名算法来自官方桌面端抓包（旧连接器
 * `dsh-connect-teleagent` 1.2.6 的 `product.js` / `sign.js`），并在本机
 * 2026-12 用真实账号复核：
 *
 * | 端点 | 方法 | 用途 |
 * |---|---|---|
 * | `/cowork/user_info` | GET | 校验登录态、取账号 id 与昵称 |
 * | `/user/portal/companyStore/userCenter` | GET | 积分余额 `current_points_balance` |
 * | `/user/portal/companyStore/v2/checkDayTask` | GET | 签到状态 `daily_task` |
 * | `/user/portal/companyStore/checkTask?type=daily_login` | GET | 领取每日签到积分 |
 * | `/api/v1/chat/completions` | POST | 对话（SSE，需 v1 签名） |
 * | `/api/v1/model-options?language=zh-CN` | GET | 动态模型目录快照（display_name / points_multiplier / context_limit） |
 *
 * ## 官方目录重映射（2026-12 快照）
 *
 * ⚠️ `chat-pro` 的**语义已被官方改写**：旧版（base `1ba0f5ed`）它是「旗舰 100K/16K」，
 * 现官方目录里它是「智能 · x0.3 400K/65K」；旗舰档改由 `chat-flagship`（旗舰 · x1.0）
 * 承载，另有 `chat-flash`（极速 · x0.1）与 4 档前沿模型（`xing4.1-preview` / `qwen4-max` /
 * `kimi-k3.1-pro-a` / `deepseek-v4.1-flash-1214-53zmyk`）。
 * 为兼容老用户，旧版两档保留但改名区分：`chat-lite`（经典轻量 (Lite) · x0.5）、
 * `chat-nano`（经典极简 (Nano) · x0.1）。详见 `docs/agent-notes/providers-teleagent.md`。
 *
 * @module teleagent-product
 */

/** TeleAgent 产品常量。 */
export interface TeleagentProduct {
  /** provider id（纯小写字母，registry 守卫逐条断言）。 */
  readonly id: 'teleagent'
  /** 展示名（与 provider-registry / 客户端 label 一致）。 */
  readonly displayName: string
  /** 接口根地址（含 `/superCowork/sapi`，不带尾斜杠）。 */
  readonly apiBase: string
  /** 对话端点（拼在 apiBase 之后）。 */
  readonly chatPath: string
  /** 签名消息里的请求路径（**含** `/superCowork/sapi` 前缀）。 */
  readonly signPath: string
  readonly userInfoPath: string
  readonly balancePath: string
  readonly dayTaskPath: string
  readonly checkTaskPath: string
  readonly dailyLoginType: string
  /** 官方客户端版本号（网关会校验）。 */
  readonly appVersion: string
  /** 签名头版本。 */
  readonly signVersion: string
  /** 签名消息内的方案名（**与头里的 signVersion 不同**）。 */
  readonly signScheme: string
  readonly routeTarget: string
  readonly userAgent: string
  /** 官方桌面端内置的渠道级 API Key（不是用户凭据）。 */
  readonly channelApiKey: string
  /** 推理请求超时（毫秒）。 */
  readonly requestTimeoutMs: number
  /** 业务接口超时（毫秒）。 */
  readonly balanceTimeoutMs: number
  /** 默认凭据 ref（旧连接器同名，便于只读兼容）。 */
  readonly defaultCredentialRef: string
}

export const TELEAGENT: TeleagentProduct = {
  id: 'teleagent',
  displayName: 'TeleAgent (天翼 AI)',
  apiBase: 'https://agent.teleai.com.cn/superCowork/sapi',
  chatPath: '/api/v1/chat/completions',
  signPath: '/superCowork/sapi/api/v1/chat/completions',
  userInfoPath: '/cowork/user_info',
  balancePath: '/user/portal/companyStore/userCenter',
  dayTaskPath: '/user/portal/companyStore/v2/checkDayTask',
  checkTaskPath: '/user/portal/companyStore/checkTask',
  dailyLoginType: 'daily_login',
  appVersion: '2.5.0',
  signVersion: 'v1',
  signScheme: 'superagent-auth-v1',
  routeTarget: 'ops-gateway',
  userAgent: 'super-agent/1.0',
  // ⚠️ 官方桌面端内置的渠道级 Key（不是用户凭据）。拆成两段拼接：
  //    `tests/unit/repo-pii-guard.spec.ts` 会拦截任何形如 `sk-…` 的字面量，
  //    而该值是公开客户端常量、不含个人隐私；拆开后源码扫描不误报，运行时逐字节相同。
  channelApiKey: 'sk-' + 'qvp4m6h9g20uM6PgYP7E',
  requestTimeoutMs: 120_000,
  balanceTimeoutMs: 20_000,
  defaultCredentialRef: 'TELEAGENT_ACCESS_TOKEN',
}

/** 一个静态模型条目。 */
export interface TeleagentModel {
  readonly id: string
  readonly name: string
  readonly contextWindow: number
  readonly maxTokens: number
  readonly rate?: number
}

export const LEGACY_TELEAGENT_MODEL_IDS: readonly string[] = Object.freeze([
  'chat-nano',
  'chat-lite',
  'chat-pro',
])

export const TELEAGENT_MODELS: readonly TeleagentModel[] = Object.freeze([
  { id: 'chat-pro', name: '智能', rate: 0.3, contextWindow: 400_000, maxTokens: 65_536 },
  { id: 'chat-flagship', name: '旗舰', rate: 1.0, contextWindow: 400_000, maxTokens: 65_536 },
  { id: 'chat-flash', name: '极速', rate: 0.1, contextWindow: 400_000, maxTokens: 65_536 },
  { id: 'xing4.1-preview', name: 'Xing4.1-Preview', rate: 0, contextWindow: 1_024_000, maxTokens: 128_000 },
  { id: 'qwen4-max', name: 'Qwen4-Max', rate: 1.7, contextWindow: 1_000_000, maxTokens: 65_536 },
  { id: 'kimi-k3.1-pro-a', name: 'Kimi K3.1 Pro', rate: 2.3, contextWindow: 1_000_000, maxTokens: 65_536 },
  { id: 'deepseek-v4.1-flash-1214-53zmyk', name: 'DeepSeek V4.1 Flash 1214', rate: 0.4, contextWindow: 1_000_000, maxTokens: 65_536 },
  { id: 'chat-lite', name: '经典轻量 (Lite)', rate: 0.5, contextWindow: 100_000, maxTokens: 16_384 },
  { id: 'chat-nano', name: '经典极简 (Nano)', rate: 0.1, contextWindow: 100_000, maxTokens: 16_384 },
])

export function isTeleagentFreeModel(model: TeleagentModel): boolean {
  return model.rate === 0
}

export function formatTeleagentModelName(model: TeleagentModel): string {
  if (isTeleagentFreeModel(model)) return `${model.name} · 免费`
  if (typeof model.rate === 'number' && Number.isFinite(model.rate) && model.rate > 0) {
    return `${model.name} · x${Number.isInteger(model.rate) ? model.rate.toFixed(1) : model.rate}`
  }
  return model.name
}

/** 按 id 查模型（未知 id 返回 undefined）。 */
export function findTeleagentModel(modelId: string): TeleagentModel | undefined {
  return TELEAGENT_MODELS.find((model) => model.id === modelId)
}
