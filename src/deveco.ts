/**
 * DevEco Code（华为 DevEco Studio 内置模型通道）协议核心：凭据、URL、ID、请求头、
 * 模型目录、错误归一、思维链切分与输出预算夹取。
 *
 * ## 协议来源与证据等级（2026-12-12 本机真机实测）
 *
 * 权威记录：`docs/agent-notes/providers-deveco.md`（下文 `§N` 均指它）。
 *
 * - **实测**（本机真机探针多轮验证，结论见上述笔记）：换证链两个 GET、
 *   模型目录结构与暴露列表、推理请求头全集、`chat/completions` 的 SSE 形态、
 *   新会话限流报文、`reasoning_effort` 的 7 值枚举、`tool_choice` 只收字符串枚举、
 *   未知模型被 `InvalidModel` 拒、思维链泄漏形态、`thinking:enabled` 的结构化推理形态、
 *   `finish_reason` 的三种取值。
 * - **推断**（二手实现 `deveco2api` / `dsh-deveco2api`，未经独立抓包）：ID 形状
 *   （与官方 CLI 同源的开源 ID 生成逻辑）、`tempToken` 可能带 `&` 尾巴需先截断、
 *   目录 `output` 是单次输出上限的语义。
 *
 * ## 端点一览（均拼在 `DEVECO.apiBase` 之后）
 *
 * | 用途 | 方法与路径 | 鉴权 |
 * |---|---|---|
 * | 拉起授权页 | `GET /console/DevEcoIDE/apply?port&appid&code` | 无（浏览器） |
 * | tempToken → JWT | `GET /authrouter/auth/api/temptoken/check?tempToken&site=CN&version=1.0.0&appid` | 无（浏览器 UA） |
 * | JWT → accessToken / 续期 | `GET /authrouter/auth/api/jwToken/check` | 头 `jwtToken` + `refresh: false\|true` |
 * | 模型目录 | `GET /codeGenie/modelConfig?localVersion=0&pluginVersion` | Bearer |
 * | 流式对话 | `POST /sse/codeGenie/maas/v2/chat/completions` | Bearer + `Chat-Id` |
 * | 非流式对话 | `POST /sse/codeGenie/maas/v2/no-stream/chat/completions` | 同上 |
 *
 * ## 本模块只做纯函数
 *
 * 零网络、零文件 I/O；`node:crypto` 的 `randomBytes` 只用于生成上游 ID（不读盘）。
 * 登录流程、token 续期、SSE 消费、请求体构造分别在 `deveco-oauth.ts` /
 * `deveco-auth.ts` / `deveco-adapter.ts` / `deveco-messages.ts`。
 *
 * @module src/deveco.ts
 */

import { randomBytes } from 'node:crypto'

import { DEVECO, type DevecoProduct } from './deveco-product.js'

// ── 凭据 ────────────────────────────────────────────────────────────────

/**
 * 落盘在 DSH credentials store 中的 DevEco 账号凭据。
 *
 * ⚠️ 字段名 **必须**是 `access_token`：`AccountPool.findAccountIdByCredential`
 * 对**非 codearts** 的 provider 统一取它作身份标识，改名会让限流记录的账号归属
 * 恒匹配失败且**静默**（重测/重置按钮清不掉任何标记）。
 *
 * 两条令牌的分工（实测）：
 * - `access_token`（136 字符，**不是 JWT**）—— 推理与目录的 Bearer，30 分钟过期；
 * - `jwt`（约 30 天的长期 JWT）—— **换发 access 的唯一材料**，也是「能不能续期」的判据。
 */
export interface DevecoCredential {
  /** 推理/目录请求的 Bearer 令牌（`Authorization: Bearer <access_token>`）。 */
  readonly access_token: string
  /** 长期 JWT（续期用；换证链第 ② 步拿到的裸 JWT 文本）。 */
  readonly jwt?: string
  /** 上游下发的 refreshToken —— 实测为**空字符串**，续期不需要它，保留仅为兼容。 */
  readonly refresh_token?: string
  /**
   * access_token 的过期时刻，**毫秒**（access 无法解析 exp，只能在换发时按
   * `now + 30 分钟` 本地记账）。上游若给秒级，读取侧统一归一（见 `credentialExpiresAtMs`）。
   */
  readonly expires_at?: number
  /** 账号 id（判重与池内对账用；换发的令牌不能当身份）。 */
  readonly user_id?: string
  /** 展示名（实测有值，形如 `demo****`）。 */
  readonly user_name?: string
  /**
   * 是否已实名（实测 `realName=false` 仍可推理 ⇒ **仅提示性状态，不阻断**）。
   *
   * 落库时归一成布尔（上游可能是 bool 也可能是字符串，见 `buildDevecoCredential`）。
   */
  readonly real_name?: boolean
  /** 地区站点（实测 `"1"` = 中国站；只有中国站可用）。 */
  readonly site_id?: string
}

/**
 * 把换证链返回的原始字段整理成可落盘凭据。
 *
 * @param input 换证链产出（camelCase，与上游 `userInfo` 同名）+ 长期 JWT。
 * @returns 缺 `accessToken` 时 `undefined`（**不伪造空凭据**：空白串等于把账号标成
 *          「已登录但永远 401」）。
 */
export function buildDevecoCredential(input: {
  readonly accessToken?: unknown
  readonly jwt?: unknown
  readonly refreshToken?: unknown
  readonly expiresAt?: unknown
  readonly userId?: unknown
  readonly userName?: unknown
  readonly realName?: unknown
  readonly siteId?: unknown
}): DevecoCredential | undefined {
  const accessToken = trimmedString(input.accessToken)
  if (accessToken === undefined) return undefined
  const jwt = trimmedString(input.jwt)
  const refreshToken = trimmedString(input.refreshToken)
  const expiresAt = positiveOrUndefined(input.expiresAt)
  const userId = trimmedString(input.userId)
  const userName = trimmedString(input.userName)
  const siteId = trimmedString(input.siteId)
  // 上游 `realName` 既可能是 bool 也可能是字符串（二手实现在这里用过
  // `String(v).trim().toLowerCase() === 'true'`）；只有明确为真才记 true，
  // 否则记 false —— 「读不到」与「明确 false」都不阻断推理（实测 `false` 可调用）。
  const realName = parseBoolean(input.realName)
  return {
    access_token: accessToken,
    ...jwt === undefined ? {} : { jwt },
    ...refreshToken === undefined ? {} : { refresh_token: refreshToken },
    ...expiresAt === undefined ? {} : { expires_at: expiresAt },
    ...userId === undefined ? {} : { user_id: userId },
    ...userName === undefined ? {} : { user_name: userName },
    ...realName === undefined ? {} : { real_name: realName },
    ...siteId === undefined ? {} : { site_id: siteId },
  }
}

/** 解析已落盘的凭据 JSON；形状不合法返回 `undefined`（不伪造空凭据）。 */
export function parseDevecoCredential(raw: string | undefined | null): DevecoCredential | undefined {
  if (typeof raw !== 'string' || raw.trim().length === 0) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (!isDevecoCredential(parsed)) return undefined
  // 已通过 `isDevecoCredential` 的判据 ⇒ 可以把可选字段逐个宽松读取。
  const record = parsed as unknown as Record<string, unknown>
  const accessToken = trimmedString(record.access_token)
  if (accessToken === undefined) return undefined
  const jwt = trimmedString(record.jwt)
  const refreshToken = trimmedString(record.refresh_token)
  const expiresAt = positiveOrUndefined(record.expires_at)
  const userId = trimmedString(record.user_id)
  const userName = trimmedString(record.user_name)
  const siteId = trimmedString(record.site_id)
  const realName = parseBoolean(record.real_name)
  return {
    access_token: accessToken,
    ...jwt === undefined ? {} : { jwt },
    ...refreshToken === undefined ? {} : { refresh_token: refreshToken },
    ...expiresAt === undefined ? {} : { expires_at: expiresAt },
    ...userId === undefined ? {} : { user_id: userId },
    ...userName === undefined ? {} : { user_name: userName },
    ...realName === undefined ? {} : { real_name: realName },
    ...siteId === undefined ? {} : { site_id: siteId },
  }
}

/** 形状判据：对象且 `access_token` 是非空字符串（**不校验**其它可选字段）。 */
export function isDevecoCredential(value: unknown): value is DevecoCredential {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return typeof record.access_token === 'string' && record.access_token.trim().length > 0
}

/**
 * 读取凭据里的过期时刻（**毫秒**）。
 *
 * ## ⚠️ 秒/毫秒归一**只在这里做一次**
 *
 * access 的过期时刻是我们自己按 `now + 30 分钟` 记的（毫秒）；但历史数据、
 * 备份导入或上游某天改成秒级下发都可能让 `expires_at` 变成 10 位数字。
 * 归一只在**本读取函数**里做，下游（UI、续期调度、过期判定）一律拿这里的结果 ——
 * 每处各乘一次 1000 是最经典的一类「时间变成 3000 年后」缺陷。
 *
 * 判据：`> 1e12` 视为已是毫秒（13 位），否则视为秒（10 位）并 ×1000。
 *
 * @returns 毫秒时间戳；字段缺失/不可解析/非正数时 `undefined`。
 */
export function credentialExpiresAtMs(credential: DevecoCredential | undefined): number | undefined {
  const parsed = positiveOrUndefined(credential?.expires_at)
  if (parsed === undefined) return undefined
  // 秒级（10 位）与毫秒级（13 位）的分界取 1e12。
  return parsed > 1e12 ? parsed : parsed * 1000
}

/**
 * 凭据是否已过期（可提前 `skewMs` 判过期，供「快到期就续」用）。
 *
 * ⚠️ **没有 `expires_at` 时恒返回 `false`（= 未过期）**：把「读不到」判成
 * 「已过期」会让每张账号卡片都显示红色「已过期」并让续期定时器每轮空转。
 * 真正的失效由上游错误反映（`isDevecoAuthError`）。
 *
 * @param now    当前时刻（毫秒），测试注入用。
 * @param skewMs 提前量（毫秒）；`expiresAt - skewMs <= now` 即判过期。
 */
export function isDevecoCredentialExpired(
  credential: DevecoCredential | undefined,
  now: number = Date.now(),
  skewMs = 0,
): boolean {
  const expiresAt = credentialExpiresAtMs(credential)
  if (expiresAt === undefined) return false
  return expiresAt - skewMs <= now
}

/**
 * 凭据是否**具备可续期的材料**（= 有非空长期 `jwt`）。
 *
 * ⚠️ 这个布尔只是**凭据材料的镜像**，绝不能当 `refreshAll` / 调度器的门禁
 * （以读凭据材料本身为准）；`realName` 也不参与这里 —— 实测未实名仍可调用。
 */
export function isDevecoCredentialRefreshable(credential: DevecoCredential | undefined): boolean {
  return trimmedString(credential?.jwt) !== undefined
}

// ── 端点 URL ────────────────────────────────────────────────────────────

/** 换证链第一步（tempToken → 裸 JWT 文本）。 */
const TEMP_TOKEN_CHECK_PATH = '/authrouter/auth/api/temptoken/check'
/** 换证链第二步（JWT → userInfo/accessToken）与续期（`refresh: true`）共用同一个端点。 */
const JWT_CHECK_PATH = '/authrouter/auth/api/jwToken/check'
/** 模型目录。 */
const MODEL_CONFIG_PATH = '/codeGenie/modelConfig'
/** 流式对话。 */
const CHAT_PATH = '/sse/codeGenie/maas/v2/chat/completions'
/** 非流式对话（**独立路径**，不是同路径加参；`stream:false` 打到流式路径会得到 200+流内错误）。 */
const NO_STREAM_CHAT_PATH = '/sse/codeGenie/maas/v2/no-stream/chat/completions'

/**
 * 登录拉起页 URL（浏览器打开）。
 *
 * 三个 query 缺一不可：`port` 是本地回调端口、`appid` 固定 `1008`、
 * `code` 是本次登录的 nonce（32 位 hex，回调必须原样带回，否则本地 server 拒收）。
 */
export function devecoLoginUrl(port: number, nonce: string, product: DevecoProduct = DEVECO): string {
  const query = new URLSearchParams({
    port: String(port),
    appid: product.appId,
    code: nonce,
  })
  return `${product.apiBase}${product.loginApplyPath}?${query.toString()}`
}

/**
 * tempToken 换 JWT 的 URL。
 *
 * ⚠️ `tempToken` 可能带 `&` 尾巴（二手实现实测形态）⇒ 调用方必须先截断到第一个
 * `&` 再交进来；这里仍对它做 URL 编码，双重保险。
 * 响应体是**裸 JWT 文本**（不是 JSON），需要按 `text()` 读。
 */
export function devecoTempTokenCheckUrl(
  tempToken: string,
  product: DevecoProduct = DEVECO,
): string {
  const query = new URLSearchParams({
    tempToken,
    site: 'CN',
    version: '1.0.0',
    appid: product.appId,
  })
  return `${product.apiBase}${TEMP_TOKEN_CHECK_PATH}?${query.toString()}`
}

/** JWT 换 accessToken / 续期的 URL（JWT 走**请求头**，见 `devecoJwtCheckHeaders`）。 */
export function devecoJwtCheckUrl(product: DevecoProduct = DEVECO): string {
  return `${product.apiBase}${JWT_CHECK_PATH}`
}

/**
 * 换证/续期请求头。
 *
 * ⚠️ 两个非常规点：JWT 放在**自定义头 `jwtToken`**（不是 `Authorization`），
 * 且用 `refresh` 头切换「换 access」与「续 access」两种语义；
 * UA 必须用浏览器 UA（`DEVECO.browserUserAgent`），**不能**用推理面的 `deveco/0.2.0`。
 *
 * @param refresh `true` = 续期（access 快到期），`false` = 首次换证。
 */
export function devecoJwtCheckHeaders(
  jwtToken: string,
  options: { readonly refresh?: boolean; readonly product?: DevecoProduct } = {},
): Record<string, string> {
  const product = options.product ?? DEVECO
  return {
    refresh: options.refresh === true ? 'true' : 'false',
    jwtToken,
    'User-Agent': product.browserUserAgent,
    'Accept-Language': 'zh-CN',
  }
}

/**
 * 模型目录 URL。
 *
 * ⚠️ `localVersion` 必须恒为 `0`：用真实版本号当增量版本会让服务端认为「同版本
 * 重复请求」并返回**空增量目录**（表现为模型列表突然为空）。
 * `pluginVersion` 实测不敏感（`CLI.0.0.0` / `CLI.0.2.0` / `CLI.0.3.0-stable` 返回同一份目录）。
 */
export function devecoModelConfigUrl(product: DevecoProduct = DEVECO): string {
  const query = new URLSearchParams({
    localVersion: '0',
    pluginVersion: product.pluginVersion,
  })
  return `${product.apiBase}${MODEL_CONFIG_PATH}?${query.toString()}`
}

/** 流式对话 URL。 */
export function devecoChatUrl(product: DevecoProduct = DEVECO): string {
  return `${product.apiBase}${CHAT_PATH}`
}

/** 非流式对话 URL（路径里带 `no-stream` 段）。 */
export function devecoNoStreamChatUrl(product: DevecoProduct = DEVECO): string {
  return `${product.apiBase}${NO_STREAM_CHAT_PATH}`
}

// ── 上游 ID 生成 ────────────────────────────────────────────────────────

/** base62 字母表（大小写敏感；与官方 CLI 的 ID 生成逻辑一致）。 */
const BASE62_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
/** 48 bit 时间戳的 hex 宽度。 */
const TIMESTAMP_HEX_LENGTH = 12
/** base62 随机段宽度（`12 + 14 = 26` = `ses_` / `msg_` 之后的主体长度）。 */
const RANDOM_BASE62_LENGTH = 14

let lastTimestampMs = 0
let counterWithinMs = 0

/** 生成 48 bit 时间戳 hex（同毫秒内自增；`descending` 取反 —— session 用降序）。 */
function timestampHex(direction: 'ascending' | 'descending'): string {
  const timestampMs = Date.now()
  if (timestampMs !== lastTimestampMs) {
    lastTimestampMs = timestampMs
    counterWithinMs = 0
  }
  counterWithinMs += 1
  let value = BigInt(timestampMs) * 0x1000n + BigInt(counterWithinMs)
  if (direction === 'descending') value = ~value
  value &= (1n << 48n) - 1n
  return value.toString(16).padStart(TIMESTAMP_HEX_LENGTH, '0')
}

/** 生成 `length` 位 base62 随机串（每字节取模 62；分布略有偏斜，但与官方同形）。 */
function randomBase62(length: number): string {
  const bytes = randomBytes(length)
  let out = ''
  for (const byte of bytes) out += BASE62_CHARS[byte % 62]
  return out
}

/**
 * 上游会话 ID（`Session-Id` / `x-deveco-session` 的值）。
 *
 * 形状**复刻官方 CLI**（证据：与官方 CLI 同源的开源 ID 生成逻辑；本机探针亦按此形状
 * 打通，见 `docs/agent-notes/providers-deveco.md` §3）：
 * `ses_` + 26 位主体（12 位 48 bit 时间戳 hex + 14 位 base62）= **30 字符**；
 * 时间戳方向为**降序**。这几个上游 ID 头只校验**存在性**（实测 `Chat-Id` 给 8 个
 * 字符也能过），但形状不对会被日志/风控当成非官方客户端 ⇒ 按官方形状生成，不图省事。
 *
 * 📌 会话的生命周期由它承载：**新建 Session-Id 有 ≈5 次/分钟的独立闸门**，
 * 同一 Session-Id 复用则实测 12 连发 / 6 并发全 200 ⇒ 会话池按
 * `DEVECO.sessionTtlMs` 轮换，而不是每请求新开。
 */
export function devecoSessionId(): string {
  return `ses_${timestampHex('descending')}${randomBase62(RANDOM_BASE62_LENGTH)}`
}

/**
 * 单条消息 ID（`x-deveco-request` 的值）。
 *
 * 与 `devecoSessionId` 同一形状规则（`msg_` + 26 位主体 = 30 字符），
 * 但时间戳方向为**升序**；每请求新生成，**不参与**限流。
 */
export function devecoMessageId(): string {
  return `msg_${timestampHex('ascending')}${randomBase62(RANDOM_BASE62_LENGTH)}`
}

/**
 * 会话内通道 ID（`Chat-Id` 的值）。
 *
 * 32 位小写 hex（16 随机字节）。它与 `Session-Id` **稳定绑定**
 * （1 个 Session-Id 对应 1 个 Chat-Id），只有会话轮换时才换新的。
 */
export function devecoChatId(): string {
  return randomBytes(16).toString('hex')
}

// ── 请求头 ──────────────────────────────────────────────────────────────

/** 一次对话请求用的上游 ID 三元组。 */
export interface DevecoRequestIds {
  /** 会话 ID（`devecoSessionId`）。 */
  readonly sessionId: string
  /** 会话内通道 ID（`devecoChatId`）。 */
  readonly chatId: string
  /** 本条消息 ID（`devecoMessageId`）。 */
  readonly messageId: string
}

/**
 * 对话请求头全集（实测可用）。
 *
 * 三个 ID 头的关系：`1 Session-Id : 1 Chat-Id : N x-deveco-request`。
 * **`Chat-Id` 是必需头**（缺它上游回 400 `SSE request missing header:Chat-Id`）；
 * 其余 `x-deveco-*` 用来让请求与官方 CLI 同形。
 *
 * ⚠️ `Content-Type` 恒为 `application/json`（请求体是 JSON），`Accept` 才是
 * 「我接受什么响应」的声明位置：实测值是全通配 `*` 斜杠 `*`。
 * 不要因为「要收 SSE」就把 `Content-Type` 改成 `text/event-stream` —— 本仓库在
 * 其它渠道踩过这个坑（上游读不到 JSON body，`model` 被读成空串，全链路 400）。
 */
export function devecoHeaders(
  credential: DevecoCredential,
  ids: DevecoRequestIds,
  product: DevecoProduct = DEVECO,
): Record<string, string> {
  return {
    Authorization: `Bearer ${credential.access_token}`,
    'Content-Type': 'application/json',
    'Chat-Id': ids.chatId,
    'Session-Id': ids.sessionId,
    'x-deveco-client': product.xDevecoClient,
    'x-deveco-project': product.xDevecoProject,
    'x-deveco-request': ids.messageId,
    'x-deveco-session': ids.sessionId,
    'User-Agent': product.userAgent,
    lang: 'en',
    Accept: '*/*',
  }
}

/**
 * 模型目录请求头（**不需要** `Chat-Id` / `Session-Id`）。
 *
 * 目录是普通 GET：Bearer + JSON 头即可（实测 200）。
 */
export function devecoAuthHeaders(
  credential: DevecoCredential,
  product: DevecoProduct = DEVECO,
): Record<string, string> {
  return {
    Authorization: `Bearer ${credential.access_token}`,
    'Content-Type': 'application/json',
    'User-Agent': product.userAgent,
    Accept: '*/*',
  }
}

// ── 模型目录 ────────────────────────────────────────────────────────────

/**
 * 目录里的一份模型配置（字段名按 DSH 习惯；括号里是上游原始字段名）。
 *
 * ⚠️ **三态纪律**：可选字段 `undefined` = 目录**没声明**，不是「不支持」。
 * 尤其是 `inputModalities`：省略表示未知，写成 `['text']` 才是「明确不支持」，
 * 后者会让图片被静默发不出去（本仓库的经典静默失效格）。
 */
export interface DevecoCatalogModel {
  /** 上游 `model_id`（唯一可信的模型 id，请求体 `model` 用它）。 */
  readonly id: string
  /** 上下文窗口（`context_window`）；目录没给就**不给**，绝不编数字。 */
  readonly contextWindow?: number
  /** 单次输出上限（`output`）。 */
  readonly maxOutputTokens?: number
  /** 是否思考模型（`thinking_mode`：`on` / `configurable` ⇒ true，`off` / `none` ⇒ false，其它 ⇒ 未知）。 */
  readonly thinking?: boolean
  /** 是否支持工具调用（`tool_call_mode === 'tool_calls'`）。 */
  readonly toolCalls?: boolean
  /** 上游要求的 `tool_choice` 默认值（字符串枚举 `none|auto|required`）。 */
  readonly toolChoice?: string
  /** 输入模态（`input_modalities`）；缺省 = 未知。 */
  readonly inputModalities?: readonly string[]
  /** 目录声明的思考档位（`reasoning_effort.level`）。 */
  readonly reasoningEfforts?: readonly string[]
  /** 目录声明的默认思考档位（`reasoning_effort.default`）。 */
  readonly reasoningDefaultEffort?: string
}

/** 解析后的模型目录。 */
export interface DevecoCatalog {
  /** 目录版本（`body.version`，仅观测用）。 */
  readonly version?: number
  /** 目录里的**全部**模型（含被 blacklist 排除的，UI 黑名单需要全量）。 */
  readonly models: readonly DevecoCatalogModel[]
  /** 服务端下发的暴露黑名单（`task_default_model_map.blacklist`，逗号分隔）。 */
  readonly blacklist: readonly string[]
}

/** 目录里一份原始 `model_configs[]` 条目（只列本仓读到的字段）。 */
interface RawDevecoModelConfig {
  readonly model_id?: unknown
  readonly context_window?: unknown
  readonly output?: unknown
  readonly thinking_mode?: unknown
  readonly tool_call_mode?: unknown
  readonly tool_choice?: unknown
  readonly input_modalities?: unknown
  readonly reasoning_effort?: unknown
}

/** 只接受**正整数**；`0` / 负数 / 小数 / 字符串数字一律视为「没有」。 */
function positiveIntOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

/** 非空字符串（trim 后）；其它一律 `undefined`。 */
function trimmedString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

/** 非空且可转正数的值（数字或纯数字串）；其它 `undefined`。 */
function positiveOrUndefined(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : undefined
  const text = trimmedString(value)
  if (text === undefined) return undefined
  if (!/^\d+$/u.test(text)) return undefined
  const parsed = Number(text)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined
}

/** 宽松布尔：`true` / `'true'` / `'1'` / `1` 为真；其余明确为假；缺失为 `undefined`。 */
function parseBoolean(value: unknown): boolean | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value === 1 ? true : value === 0 ? false : undefined
  const text = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (text === 'true' || text === '1') return true
  if (text === 'false' || text === '0' || text === '') return false
  return undefined
}

/** 字符串数组（trim 后过滤空串）；非数组返回 `undefined`。 */
function readStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
}

/**
 * 解析 `reasoning_effort` 字段。
 *
 * 上游下发形态有两种（都实测/有出处）：
 * - 新形态：JSON **字符串** `'{"level":["low","high","max"],"default":"high"}'`；
 * - 旧形态：`level` 直接是数组（可能是 JSON 字符串里的数组，也可能就是数组值）。
 *
 * 解析不出来时**不编档位**（返回空对象）：档位是给 UI 的可选项，编一份
 * 「看起来能选、实则被上游静默忽略」的列表比没有更糟。
 */
function parseReasoningEffort(raw: unknown): {
  efforts?: readonly string[]
  defaultEffort?: string
} {
  let value = raw
  if (typeof raw === 'string') {
    const text = raw.trim()
    if (text.length === 0) return {}
    try {
      value = JSON.parse(text)
    } catch {
      return {}
    }
  }
  if (Array.isArray(value)) {
    const efforts = readStringArray(value)
    return efforts === undefined ? {} : { efforts }
  }
  if (typeof value !== 'object' || value === null) return {}
  const record = value as { readonly level?: unknown; readonly default?: unknown }
  const levels = readStringArray(record.level)
  const single = trimmedString(record.level)
  const efforts = levels ?? (single === undefined ? undefined : [single])
  const defaultEffort = trimmedString(record.default)
  return {
    ...efforts === undefined ? {} : { efforts },
    ...defaultEffort === undefined ? {} : { defaultEffort },
  }
}

/** `thinking_mode` → 三态布尔（新枚举值如实记为「未知」，不猜成否定）。 */
function parseThinkingMode(value: unknown): boolean | undefined {
  const mode = trimmedString(value)?.toLowerCase()
  if (mode === undefined) return undefined
  if (mode === 'on' || mode === 'configurable') return true
  if (mode === 'off' || mode === 'none') return false
  return undefined
}

/** `tool_call_mode` → 三态布尔。 */
function parseToolCallMode(value: unknown): boolean | undefined {
  const mode = trimmedString(value)?.toLowerCase()
  if (mode === undefined) return undefined
  if (mode === 'tool_calls') return true
  if (mode === 'none') return false
  return undefined
}

/** 解析单条 `model_configs[]`；缺 `model_id` 时丢弃该条。 */
function parseCatalogModel(raw: unknown): DevecoCatalogModel | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const record = raw as RawDevecoModelConfig
  const id = trimmedString(record.model_id)
  if (id === undefined) return undefined
  const contextWindow = positiveIntOrUndefined(record.context_window)
  const maxOutputTokens = positiveIntOrUndefined(record.output)
  const thinking = parseThinkingMode(record.thinking_mode)
  const toolCalls = parseToolCallMode(record.tool_call_mode)
  const toolChoice = trimmedString(record.tool_choice)
  const inputModalities = readStringArray(record.input_modalities)
  const { efforts, defaultEffort } = parseReasoningEffort(record.reasoning_effort)
  return {
    id,
    ...contextWindow === undefined ? {} : { contextWindow },
    ...maxOutputTokens === undefined ? {} : { maxOutputTokens },
    ...thinking === undefined ? {} : { thinking },
    ...toolCalls === undefined ? {} : { toolCalls },
    ...toolChoice === undefined ? {} : { toolChoice },
    ...inputModalities === undefined ? {} : { inputModalities },
    ...efforts === undefined ? {} : { reasoningEfforts: efforts },
    ...defaultEffort === undefined ? {} : { reasoningDefaultEffort: defaultEffort },
  }
}

/** 解析 `task_default_model_map.blacklist`（逗号分隔字符串；防御性兼容数组形态）。 */
function parseBlacklist(raw: unknown): string[] {
  if (typeof raw !== 'object' || raw === null) return []
  const value = (raw as { readonly blacklist?: unknown }).blacklist
  if (typeof value === 'string') {
    return value
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item.length > 0)
  }
  return readStringArray(value) ?? []
}

/**
 * 解析 `GET /codeGenie/modelConfig` 的响应体。
 *
 * 实测响应形状：`{code:200, success:true, body:{version, inner_models:[{model_configs, task_default_model_map}], outer_models:[]}}`。
 *
 * ## 容错纪律
 *
 * - 只认**结构**：`body.inner_models` 是数组即可解析，不看 `code`/`success`
 *   （业务失败的错误形态交给 `normalizeDevecoError`，这里不重复判）；
 * - 单条模型缺 `context_window` / `output` / 模态就**不给对应字段**，绝不编数字
 *   （`contextWindow` 是自动压缩阈值的分母，编大了压缩几乎不触发、编小了提前压缩）；
 * - 整个 envelope 不合法时返回 `undefined`，调用方据此回退 `DEVECO_FALLBACK_MODELS`。
 */
export function parseDevecoCatalog(payload: unknown): DevecoCatalog | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined
  const body = (payload as { readonly body?: unknown }).body
  if (typeof body !== 'object' || body === null) return undefined
  const bodyRecord = body as { readonly version?: unknown; readonly inner_models?: unknown }
  if (!Array.isArray(bodyRecord.inner_models)) return undefined
  const models: DevecoCatalogModel[] = []
  const blacklist: string[] = []
  const seen = new Set<string>()
  for (const group of bodyRecord.inner_models) {
    if (typeof group !== 'object' || group === null) continue
    const groupRecord = group as { readonly model_configs?: unknown; readonly task_default_model_map?: unknown }
    if (Array.isArray(groupRecord.model_configs)) {
      for (const config of groupRecord.model_configs) {
        const model = parseCatalogModel(config)
        if (model === undefined || seen.has(model.id)) continue
        seen.add(model.id)
        models.push(model)
      }
    }
    for (const id of parseBlacklist(groupRecord.task_default_model_map)) {
      if (!blacklist.includes(id)) blacklist.push(id)
    }
  }
  const version = positiveIntOrUndefined(bodyRecord.version)
  return {
    ...version === undefined ? {} : { version },
    models,
    blacklist,
  }
}

/**
 * 暴露列表 = 目录全部模型 − blacklist。
 *
 * ⚠️ `blacklist` 是「UI 暴露名单/合规名单」，**不是权限闸**（名单里的模型直调
 * 仍可能成功）；本函数只做官方 CLI 同款的展示过滤，越过名单取能力是适配器层的
 * 显式决策。
 */
export function devecoExposedModels(catalog: DevecoCatalog): DevecoCatalogModel[] {
  const blacklisted = new Set(catalog.blacklist)
  return catalog.models.filter((model) => !blacklisted.has(model.id))
}

/**
 * 该模型是否在暴露列表里（**精确匹配**，不做大小写归一）。
 *
 * ⚠️ 这不是「防静默用错模型」的唯一手段，但仍是第一道闸：上游对未知 model 会回
 * `InvalidModel`（HTTP 200 + 流内错误，实测），请求前挡掉能给出可读的 `invalid_request` 文案。
 */
export function isDevecoModelExposed(catalog: DevecoCatalog, modelId: string): boolean {
  return catalog.models.some((model) => model.id === modelId) && !catalog.blacklist.includes(modelId)
}

// ── 错误归一 ────────────────────────────────────────────────────────────

/**
 * 归一后的上游错误。
 *
 * `code` 一律存**字符串**（上游 `error.code` / `errorCode` 可能是字符串也可能是数字）；
 * 语义映射由 `devecoErrorStatus` 负责，**不要**按 `code` 直接当 HTTP 状态用
 * （限流报文的 `code` 是 `"403"`，按它映射会得到 403 而不是 429）。
 */
export interface DevecoUpstreamError {
  /** 面向用户/日志的可读文案（已合并 `error.param.originalMessage`）。 */
  readonly message: string
  /** 上游错误类型（`BadRequest` / `UserSessionLimitExceeded` / `InvalidModel` …）。 */
  readonly type?: string
  /** 上游错误码，**字符串**（如 `"400"` / `"403"` / `"4016"`）。 */
  readonly code?: string
  /** 原始报文（排查用；调用方不必展示）。 */
  readonly raw?: unknown
}

/**
 * 把上游错误报文归一成 `DevecoUpstreamError`。
 *
 * DevEco **几乎不用 HTTP 状态码表达业务失败**，实测到的形态有四种：
 *
 * 1. **HTTP 4xx/5xx + `{error:{…}}`**：缺头（400 `BadRequest`）、模型服务错等；
 * 2. **HTTP 200 + 裸 `{errorCode, errorMsg}`**：access 失效（`errorCode: 4016`）——
 *    这是「非流式接口的过期形态」，`content-type` 是 `application/json`；
 * 3. **HTTP 200 + SSE 帧内 `{error:{…}}`**（`event: error` 或 `data: {"error":…}` 帧，
 *    前面可能夹空 `data:` 帧，**没有 `[DONE]`**）：新会话限流、未知模型、参数校验、
 *    多模态不匹配等；
 * 4. **HTTP 4xx + 顶层 `{message:…}`（没有 `error` 键）**：Java 反序列化报错
 *    （实测 `tool_choice` 传对象形态时就是这种），`content-type: application/json`。
 *
 * ## 文案合并（必须）
 *
 * 实测的 200+error 报文里，`error.message` 往往是**通用话术**
 * （「Request failed. Please switch models and retry…」），真正原因在
 * `error.param.originalMessage`（如「…is not a multimodal model」、
 * 「Input should be 'none','minimal',…」）⇒ 本函数把两者拼进 `message`，
 * 否则用户只会看到一句没有信息量的通用报错。
 *
 * @param input      解析后的报文；也接受**原始文本**（非 JSON 的错误体）。
 * @param httpStatus 该次响应的 HTTP 状态码。上游几乎不用状态码表达业务失败，
 *                   但**纯 HTTP 4xx/5xx 且报文体没有 `code`** 时它是唯一线索
 *                   （例如上面第 4 种形态）；传了才会用它兜底 `code`。
 * @returns 无法识别时 `undefined`（调用方按 502 / transport 处理）。
 */
export function normalizeDevecoError(
  input: unknown,
  httpStatus?: number,
): DevecoUpstreamError | undefined {
  const fallbackCode = httpStatus !== undefined && Number.isInteger(httpStatus)
    && httpStatus >= 400 && httpStatus <= 599
    ? String(httpStatus)
    : undefined

  // 形态：调用方只拿到了原始文本（非 JSON 错误体）。
  if (typeof input === 'string') {
    const message = input.trim()
    if (message.length === 0) return undefined
    return {
      message,
      ...fallbackCode === undefined ? {} : { code: fallbackCode },
      raw: input,
    }
  }
  if (typeof input !== 'object' || input === null) return undefined
  const record = input as Record<string, unknown>

  // 形态 1 / 3：{error:{message,type,code,param:{originalMessage}}}。
  if (typeof record.error === 'object' && record.error !== null) {
    return fromErrorBody(record.error as Record<string, unknown>, input, fallbackCode)
  }

  // 形态 2：裸 {errorCode, errorMsg}（200 + application/json 的过期形态）。
  const errorCode = record.errorCode
  if (typeof errorCode === 'string' || typeof errorCode === 'number') {
    const code = String(errorCode)
    const message = trimmedString(record.errorMsg) ?? `errorCode ${code}`
    const type = trimmedString(record.type)
    return {
      message,
      ...type === undefined ? {} : { type },
      code,
      raw: input,
    }
  }

  // 形态 4：顶层 {message,…}（没有 error 键）。
  const message = trimmedString(record.message)
  if (message !== undefined) {
    const type = trimmedString(record.type)
    const code = trimmedString(record.code) ?? fallbackCode
    return {
      message,
      ...type === undefined ? {} : { type },
      ...code === undefined ? {} : { code },
      raw: input,
    }
  }

  return undefined
}

/** 从 `{error:{…}}` 里提取归一错误（形态 1 / 3 共用）。 */
function fromErrorBody(
  errorBody: Record<string, unknown>,
  raw: unknown,
  fallbackCode: string | undefined,
): DevecoUpstreamError {
  const message = trimmedString(errorBody.message)
  const type = trimmedString(errorBody.type)
  const code = trimmedString(errorBody.code) ?? fallbackCode
  const param = typeof errorBody.param === 'object' && errorBody.param !== null
    ? errorBody.param as Record<string, unknown>
    : undefined
  const originalMessage = trimmedString(param?.originalMessage)
  const parts: string[] = []
  if (message !== undefined) parts.push(message)
  if (originalMessage !== undefined && (message === undefined || !message.includes(originalMessage))) {
    parts.push(originalMessage)
  }
  return {
    message: parts.length > 0 ? parts.join(' ') : type ?? 'deveco: 上游未给出错误文案',
    ...type === undefined ? {} : { type },
    ...code === undefined ? {} : { code },
    raw,
  }
}

/**
 * 把归一错误映射成一个**对宿主有意义**的 HTTP 状态码。
 *
 * ## 顺序即语义（两条都踩过才知道要先判）
 *
 * 1. `type === 'UserSessionLimitExceeded'` → **429**。限流报文的 `code` 是 `"403"`，
 *    按 code 映射会得到 403（认证/无权限），而正确语义是「限流、退避后重试」。
 * 2. `type === 'InvalidModel'` → **400**（请求侧错误）。未知/已下线模型的 `code`
 *    也是 `"403"`，**不能**当认证失败（那会触发换号/重登，而真正该做的是让用户
 *    重新选模型）。
 * 3. 其余：`code` 能 parse 且落在 400–599 就用原码（`BadRequest` 的 `"400"`、
 *    限流以外的真实 5xx 等）。
 * 4. 都不满足 → **502**（上游语义不明，按网关错误处理；裸 `errorCode: 4016`
 *    没有 `error.type/code`，走这一条，并由 `isDevecoAuthError` 标成认证类）。
 */
export function devecoErrorStatus(error: DevecoUpstreamError | undefined): number {
  if (error === undefined) return 502
  if (error.type === 'UserSessionLimitExceeded') return 429
  if (error.type === 'InvalidModel') return 400
  const parsed = error.code === undefined ? Number.NaN : Number(error.code)
  if (Number.isInteger(parsed) && parsed >= 400 && parsed <= 599) return parsed
  return 502
}

/**
 * 是否是**认证类**错误（应触发刷新 access / 重新登录，而**不是**换号冷却）。
 *
 * 判据（按可核对程度排序）：
 * - 裸形态的 `errorCode: 4016`（实测：access 失效/伪造）；
 * - 文案含 `invalid accessToken`（实测原文 `invalid accessToken.`）；
 * - `type` 里带 `auth` 字样（`AUTH` 类）；
 * - `code` 归一后恰为 HTTP 401（HTTP 层直接回 401 的兜底）。
 *
 * ⚠️ **`403` 本身不代表认证失败**：本上游用 `code: "403"` 承载限流与未知模型，
 * 故这里**不**按 403 判认证。
 */
export function isDevecoAuthError(error: DevecoUpstreamError | undefined): boolean {
  if (error === undefined) return false
  if (error.code === '4016' || error.code === '401') return true
  if (/invalid\s*access\s*token/iu.test(error.message)) return true
  if (error.type !== undefined && /auth/iu.test(error.type)) return true
  return false
}

// ── 思维链切分 ──────────────────────────────────────────────────────────

/** 上游可能混进 `content` 的思维链标签。 */
const THINK_OPEN_TAG = '<think>'
const THINK_CLOSE_TAG = '</think>'

/** 思维链切分结果。 */
export interface DevecoThinkingSplit {
  /** 结构化思考（`</think>` 之前 / `<think>` 之后的推理文本）。 */
  readonly reasoning: string
  /** 正文（应展示给用户的部分）。 */
  readonly text: string
  /** 是否真的命中过标签。 */
  readonly hasTag: boolean
}

/**
 * 把混在 `content` 里的内联思维链切成 `{reasoning, text}`。
 *
 * ## 背景（实测）
 *
 * 推荐路径是请求时带 `thinking: { type: "enabled" }`：上游会把推理放进
 * `delta.reasoning_content`，`content` 只出正文，且**没有标签**。但如果**不传**
 * `thinking`，模型会把英文内心推理直接写进 `content`，并在末尾用 `</think>`
 * 收尾（实测 GLM-5.3：`content` 里混着「The user is asking in Chinese…」再跟
 * `</think>` 与正文）。本函数是**未启用结构化思考时的兜底**。
 *
 * ## 四种形态（`docs/agent-notes/providers-deveco.md` §6；规则照抄 TS 参考实现，行为已用真实报文核对）
 *
 * | 形态 | 切分 |
 * |---|---|
 * | 有 `</think>` | 之前（trim）→ `reasoning`；之后（trim）→ `text` |
 * | 只有未闭合的 `<think>` | 之前（trim）→ `text`；之后（trim）→ `reasoning` |
 * | 无标签 | 整段 → `text`（**零修剪**，避免改坏正常正文） |
 * | 结构化 `reasoning_content` + 内联标签同时存在 | **由调用方丢弃内联**，只保留结构化推理 + 内联切出的正文 |
 *
 * ⚠️ 最后一条规则**不在本函数里实现**：本函数只负责「如实切分」，是否丢弃
 * 内联推理取决于调用方有没有拿到结构化 `reasoning_content`（本函数看不到它）。
 * 调用方判定顺序：有结构化推理 ⇒ 用结构化推理 + `splitDevecoThinking().text`；
 * 否则才用 `splitDevecoThinking().reasoning`。
 *
 * ⚠️ 形态「无标签」**不等价于**「正文」：实测不传 `thinking` 时会出现**整段都是
 * 英文内心推理、没有任何标签**的响应（`finish_reason: "length"`）——
 * 这种没有任何可检测标记的情况，本函数只能整段当正文（宁可不剥，也不丢内容）。
 */
export function splitDevecoThinking(content: string): DevecoThinkingSplit {
  const closeIndex = content.indexOf(THINK_CLOSE_TAG)
  if (closeIndex >= 0) {
    const head = content.slice(0, closeIndex)
    const text = content.slice(closeIndex + THINK_CLOSE_TAG.length).trim()
    // 完整 `…<think>推理</think>正文` 时，`<think>` 之前的正文里可能出现开标签，
    // 它属于标签本身而不是推理内容 ⇒ 去掉它再 trim。
    const reasoning = stripLeadingOpenTag(head).trim()
    return { reasoning, text, hasTag: true }
  }
  const openIndex = content.indexOf(THINK_OPEN_TAG)
  if (openIndex >= 0) {
    return {
      reasoning: content.slice(openIndex + THINK_OPEN_TAG.length).trim(),
      text: content.slice(0, openIndex).trim(),
      hasTag: true,
    }
  }
  // 无标签：整段正文，零修剪（不改变上游原文）。
  return { reasoning: '', text: content, hasTag: false }
}

/** 去掉推理段开头的一个 `<think>`（大小写不敏感、允许前导空白）。 */
function stripLeadingOpenTag(value: string): string {
  const leading = value.trimStart()
  if (leading.toLowerCase().startsWith(THINK_OPEN_TAG)) {
    return leading.slice(THINK_OPEN_TAG.length)
  }
  return value
}

// ── 请求体里的枚举与预算 ────────────────────────────────────────────────

/**
 * `reasoning_effort` 的合法枚举（**7 个，实测**）。
 *
 * 2026-12-12 实测：传 `off` 会得到 HTTP 200 + SSE error 帧 ——
 * `{"type":"BadRequest","code":"400","param":{"originalMessage":"… Input should be
 * 'none','minimal','low','medium','high','xhigh' or 'max' …"}}`
 * ⇒ **`off` 不是合法值**，绝不能透传；未知值也一律**不传该字段**。
 */
export const DEVECO_REASONING_EFFORT_VALUES = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const

/** 合法思考档位（与上面的白名单同源）。 */
export type DevecoReasoningEffort = (typeof DEVECO_REASONING_EFFORT_VALUES)[number]

/** 是否是一个合法档位（**`off` 不在其中**）。 */
function isDevecoReasoningEffort(value: string): value is DevecoReasoningEffort {
  return (DEVECO_REASONING_EFFORT_VALUES as readonly string[]).includes(value)
}

/**
 * 该模型**可用**的思考档位 = 目录声明 ∩ 合法枚举（按枚举顺序）。
 *
 * 目录只声明了实际支持的子集（实测两个暴露模型都是 `["low","high","max"]`，
 * 默认 `high`），而合法枚举有 7 个 —— 两者取交集才是「既能被上游接受、
 * 又真的对该模型生效」的集合。目录没声明时返回空数组（= 不声明档位）。
 */
export function devecoReasoningEffortsOf(
  model: DevecoCatalogModel | undefined,
): DevecoReasoningEffort[] {
  const declared = model?.reasoningEfforts
  if (declared === undefined || declared.length === 0) return []
  const set = new Set(declared.map((item) => item.trim().toLowerCase()))
  return DEVECO_REASONING_EFFORT_VALUES.filter((value) => set.has(value))
}

/**
 * 把请求里的思考档位归一成**可上线**的值。
 *
 * 规则（2026-12-12 实测定案）：
 * - 不是字符串 / 空串 / 不在白名单（含 `off`）⇒ `undefined`（**不传该字段**）；
 * - 模型声明了档位时，必须是声明集合里的值；否则 `undefined`
 *   （硬塞一个未被声明的档位会被上游静默忽略，或按模型行为变成 4xx）；
 * - 模型没声明档位时退回白名单判据（仍不传 `off`）。
 */
export function normalizeDevecoReasoningEffort(
  requested: unknown,
  model?: DevecoCatalogModel,
): DevecoReasoningEffort | undefined {
  if (typeof requested !== 'string') return undefined
  const value = requested.trim().toLowerCase()
  if (!isDevecoReasoningEffort(value)) return undefined
  const declared = devecoReasoningEffortsOf(model)
  const allowed: readonly string[] = declared.length > 0 ? declared : DEVECO_REASONING_EFFORT_VALUES
  return allowed.includes(value) ? value : undefined
}

/**
 * `tool_choice` 的合法枚举（上游**只接受字符串**）。
 *
 * 2026-12-12 实测：传 OpenAI 对象形态 `{type:"function",function:{name}}` 会得到
 * **HTTP 400 + `application/json`** 的 Java 反序列化错误
 * （`Cannot deserialize value of type …ToolChoiceMode from Object value`）。
 * 正确做法是在本地归一成字符串枚举。
 */
export const DEVECO_TOOL_CHOICE_VALUES = ['none', 'auto', 'required'] as const

/** 合法的 `tool_choice` 字符串。 */
export type DevecoToolChoice = (typeof DEVECO_TOOL_CHOICE_VALUES)[number]

/**
 * 把请求里的 `tool_choice` 归一成上游接受的字符串枚举。
 *
 * - 合法字符串原样（大小写归一）；
 * - **对象形态 → `'required'`**：OpenAI 对象形态的语义就是「必须调用指定函数」，
 *   上游没有「指定某个函数」的字符串枚举，退化成 `required` 是唯一无损映射；
 * - 其它未知值 / 缺省 → `'auto'`（上游缺省行为）。
 */
export function normalizeDevecoToolChoice(value: unknown): DevecoToolChoice {
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase()
    if (text === 'none' || text === 'auto' || text === 'required') return text
    return 'auto'
  }
  if (typeof value === 'object' && value !== null) return 'required'
  return 'auto'
}

/**
 * `max_tokens` 的地板值（实测：低于 128 时思考模型会把预算吃满、正文为空）。
 */
export const DEVECO_MIN_MAX_TOKENS = 128

/**
 * 目录**没给** `output` 时用的兜底输出上限。
 *
 * ⚠️ 它**不是**硬顶：真上限来自目录的 `output`（实测
 * `DeepSeek-V4.1-Flash-1017 = 131072`、`GLM-5.3 = 32000`）。只有目录缺
 * `output`（远端目录不可用、兜底表也没收录的模型）时才用它兜底。
 */
export const DEVECO_DEFAULT_MAX_OUTPUT_TOKENS = 8192

/**
 * 把请求的 `max_tokens` 夹进「目录上限」与「地板」之间。
 *
 * 规则：`max(128, min(请求值 ?? 上限, 上限))`；上限 = 目录 `output`，
 * 目录没给时用 `DEVECO_DEFAULT_MAX_OUTPUT_TOKENS` 兜底。
 *
 * ## 为什么必须本地夹取（实测）
 *
 * 超过目录 `output` 时上游**不会**回 400：实测 GLM-5.3 返回 **HTTP 200 +
 * `ModelServiceError`**（文案还误导成「overloaded」）⇒ 不夹取的话，用户会看到
 * 一个像是「网关过载」的假故障，而且可能被当作可重试错误反复重试。
 *
 * ## ⚠️ 不要照抄参考实现的夹取公式
 *
 * 二手 TS 实现写的是 `Math.max(请求值, 128, min(目录上限, 8192))` —— 这是**真缺陷**：
 * 请求值比上限大时 `Math.max` 会把它抬回去，结果**反而突破目录上限**
 * （二手 TS 参考实现的已知缺陷，登记在 `docs/agent-notes/providers-deveco.md` §4）。正确形状是「先取小、再抬到地板」：
 * `min(请求值 ?? 上限, 上限)`，然后 `max(地板, …)`。另外「硬顶 8192」也不该有：
 * 目录说 131072 就允许到 131072。
 *
 * @param requested      调用方想要的输出预算（可缺省；非法值按缺省处理）。
 * @param modelMaxOutput 目录 `output`（可缺省；缺省时用 8192 兜底）。
 */
export function clampDevecoMaxTokens(
  requested: number | undefined,
  modelMaxOutput: number | undefined,
): number {
  const cap = positiveIntOrUndefined(modelMaxOutput) ?? DEVECO_DEFAULT_MAX_OUTPUT_TOKENS
  const wanted = positiveIntOrUndefined(requested) ?? cap
  return Math.max(DEVECO_MIN_MAX_TOKENS, Math.min(wanted, cap))
}
