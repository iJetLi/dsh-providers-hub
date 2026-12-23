/**
 * 腾讯 Marvis 的产品常量、静态目录与错误分类。
 *
 * ## 目录与 magpie 插件一致
 *
 * 2026-12-23 起目录对齐 magpie 插件的模型表：11 个文本模型（槽位 id 即展示名），
 * 支持思考的模型声明 `reasoningEfforts: low / high / max`。`marvis-image` 是文生图
 * 模型，不走对话目录。
 *
 * ## 为什么没有远端目录端点
 *
 * 实测 9 个候选端点全部 404（`/v1/models`、`/v3/marvis_get_models`、
 * `/v3/marvis_get_model_list`、`/v3/marvis_models`、`/v1/model/list` …），
 * 且 magpie 自己也只用静态表 ⇒ 目录**只能**静态兜底，不需要远端拉取。
 *
 * @module marvis-product
 */

import { MARVIS_BASE_URL, MARVIS_DEFAULT_CLIENT_VERSION } from './marvis.js'
import { LlmError } from './llm-error-compat.js'
import { retryAfterMsFromRecord } from './retry-after.js'

/** 产品常量。 */
export interface MarvisProduct {
  /** provider id（必须纯小写字母，`provider-registry.spec.ts` 逐条断言）。 */
  readonly id: 'marvis'
  /** 左栏展示名（必须与客户端 `PROVIDERS` 里 `marvis` 的 `label` 逐字一致）。 */
  readonly displayName: string
  /** OpenAI 兼容 base URL（**含 `/v1`**，不带尾斜杠）。 */
  readonly baseUrl: string
  /** 对话端点（拼在 baseUrl 之后）。 */
  readonly chatPath: string
  /** 钱包端点（拼在 baseUrl 之后；与推理**同 host**）。 */
  readonly balancePath: string
  /** 续期端点（拼在 baseUrl 之后）。 */
  readonly refreshPath: string
  /** 等首个 token 的空闲超时（毫秒）。 */
  readonly chatHeaderTimeoutMs: number
  /** 两次 chunk 之间的空闲超时（毫秒）。 */
  readonly chunkTimeoutMs: number
  /** 兜底目录的超时（毫秒）—— 本家无远端目录，保留字段与家族同构。 */
  readonly catalogTimeoutMs: number
  /** 钱包请求超时（毫秒）。 */
  readonly balanceTimeoutMs: number
  /** 默认凭据引用前缀。 */
  readonly defaultCredentialRef: string
}

export const MARVIS: MarvisProduct = {
  id: 'marvis',
  displayName: '腾讯 Marvis',
  baseUrl: MARVIS_BASE_URL,
  chatPath: '/v1/chat/completions',
  balancePath: '/v3/marvis_get_wallet',
  refreshPath: '/marvis_client_login/marvis_refresh_token',
  chatHeaderTimeoutMs: 60_000,
  chunkTimeoutMs: 120_000,
  catalogTimeoutMs: 15_000,
  balanceTimeoutMs: 15_000,
  defaultCredentialRef: 'MARVIS_ACCOUNT_DEFAULT',
}

/** 兜底目录条目。 */
export interface MarvisFallbackModel {
  /** 上游槽位 id（**不是**真实模型 id —— 真实 id 直传会 400）。 */
  readonly id: string
  /** 展示名（与槽位 id 相同）。 */
  readonly name: string
  /** 上下文窗口。 */
  readonly contextWindow: number
  readonly supportsImage: boolean
  /** 思考档位（`low` / `high` / `max`）；省略 = 该模型不支持思考档位。 */
  readonly reasoningEfforts?: readonly string[]
}

/**
 * 默认槽位 id（兼容旧配置「0」的归一出点）。
 */
export const MARVIS_SLOT_ID = 'deepseek-v4-pro-external'

const MARVIS_REASONING_EFFORTS: readonly string[] = ['low', 'high', 'max']

/**
 * 兜底目录 —— 与 magpie 插件的模型列表一致（11 个文本模型；`marvis-image` 是文生图
 * 模型，不走对话目录）。
 *
 * ⚠️ 展示名 = 槽位 id（与插件一致）。
 */
export const MARVIS_FALLBACK_MODELS: readonly MarvisFallbackModel[] = [
  {
    id: 'deepseek-v4.1-flash-external',
    name: 'deepseek-v4.1-flash-external',
    contextWindow: 1_000_000,
    supportsImage: true,
    reasoningEfforts: MARVIS_REASONING_EFFORTS,
  },
  {
    id: 'deepseek-v4-pro-external',
    name: 'deepseek-v4-pro-external',
    contextWindow: 1_000_000,
    supportsImage: true,
    reasoningEfforts: MARVIS_REASONING_EFFORTS,
  },
  {
    id: 'deepseek-v4.1-flash-official',
    name: 'deepseek-v4.1-flash-official',
    contextWindow: 1_000_000,
    supportsImage: true,
    reasoningEfforts: MARVIS_REASONING_EFFORTS,
  },
  {
    id: 'hy3-preview-agent-real',
    name: 'hy3-preview-agent-real',
    contextWindow: 1_000_000,
    supportsImage: true,
    reasoningEfforts: MARVIS_REASONING_EFFORTS,
  },
  {
    id: 'hunyuan-turbos-vision',
    name: 'hunyuan-turbos-vision',
    contextWindow: 32_000,
    supportsImage: true,
  },
  {
    id: 'venus-vision-llm',
    name: 'venus-vision-llm',
    contextWindow: 200_000,
    supportsImage: true,
    reasoningEfforts: MARVIS_REASONING_EFFORTS,
  },
  {
    id: 'main-auto',
    name: 'main-auto',
    contextWindow: 200_000,
    supportsImage: true,
    reasoningEfforts: MARVIS_REASONING_EFFORTS,
  },
  {
    id: 'file-auto',
    name: 'file-auto',
    contextWindow: 200_000,
    supportsImage: true,
    reasoningEfforts: MARVIS_REASONING_EFFORTS,
  },
  {
    id: 'computer-auto',
    name: 'computer-auto',
    contextWindow: 200_000,
    supportsImage: true,
    reasoningEfforts: MARVIS_REASONING_EFFORTS,
  },
  {
    id: 'browser-auto',
    name: 'browser-auto',
    contextWindow: 200_000,
    supportsImage: true,
    reasoningEfforts: MARVIS_REASONING_EFFORTS,
  },
  {
    id: 'app-auto',
    name: 'app-auto',
    contextWindow: 200_000,
    supportsImage: true,
    reasoningEfforts: MARVIS_REASONING_EFFORTS,
  },
]

export function findMarvisFallback(modelId: string): MarvisFallbackModel | undefined {
  return MARVIS_FALLBACK_MODELS.find((m) => m.id === modelId)
}

/**
 * 把用户可能持久化过的各种写法归一成槽位 id。
 *
 * ⚠️ 为什么需要它：magpie 早先把**数组下标**写进过配置（`MODEL_ALIASES`
 * 的 `"0".."7"`），而响应体里的 **真实模型 id** 也常被用户直接粘进模型字段
 * ——两者都不是合法槽位。真实 id 直传上游会 400 `4130001 无效模型id`，
 * 但**静默替换成别的模型更糟**（用户以为在跟 A 说话，实际是 B）。
 * 故只归一**确知等价**的写法，其余原样交给上游判错。
 *
 * 保留的两条 legacy alias（大小写不敏感）：
 * - `'0'`：magpie 早期把数组下标写进了配置；
 * - `'deepseek-v4-1-flash-261017'`：响应体里的真实模型 id（上游只认槽位名）。
 *
 * ⚠️ `main-auto` 自 2026-12-23 起是**目录里的真实槽位**（200k 上下文），不再是
 * 旧槽位的别名 —— 存量配置里的 `main-auto` 会落到它自己（见 providers-marvis.md）。
 */
export function normalizeMarvisModelId(model: string): string {
  const trimmed = model.trim()
  // ⚠️ **大小写不敏感**（2026-11-10 对抗性审计 I6）：`DEEPSEEK-V4-PRO-EXTERNAL`
  //    原样透传会目录未命中 ⇒ 静默退化成「未知模型」（text-only / 无上下文 /
  //    无图片），且**不报错**。
  const lower = trimmed.toLowerCase()
  // 旧持久化写法与新槽位等价，统一迁到 `deepseek-v4-pro-external`（别再原样发给上游）。
  if (lower === '0' || lower === 'deepseek-v4-1-flash-261017') return MARVIS_SLOT_ID
  const known = MARVIS_FALLBACK_MODELS.find((m) => m.id.toLowerCase() === lower)
  if (known) return known.id
  return trimmed
}

/** 错误分类（**语义**，不是 LlmError 码）。 */
export type MarvisErrorKind =
  | 'rate_limit'
  | 'quota'
  | 'auth'
  // ⚠️ 风控单独一类（magpie 映射成 503 risk_blocked）：它**不是**账号态，
  //    写冷却标记会冤枉整个账号池；但也不是用户能自己修的，文案必须原样透出。
  | 'risk'
  | 'server'
  | 'transport'
  | 'invalid_request'
  | 'context_window'
  // 模型侧不可用（无授权 / 不存在）——确定性失败，换号可能有用、重试没用。
  | 'model_unavailable'

export interface MarvisErrorInfo {
  kind: MarvisErrorKind
  /** 服务端要求的等待时长（毫秒）；仅限流类产出。 */
  retryAfterMs?: number
  /** 面向用户的可读描述（**禁止**裸 JSON）。 */
  detail: string
}

/** 从错误体里抽出人可读片段（禁止把整坨 JSON 抛给用户）。 */
function readableDetail(body: string): string {
  const text = body.trim()
  if (text === '') return '（上游未返回错误详情）'
  try {
    const data = JSON.parse(text) as { msg?: unknown; message?: unknown; error?: unknown }
    const nested =
      typeof data.error === 'object' && data.error !== null
        ? (data.error as { message?: unknown }).message
        : data.error
    const parts = [data.msg, data.message, nested].filter(
      (v): v is string => typeof v === 'string' && v.length > 0,
    )
    if (parts.length > 0) return parts.join(' ')
  } catch {
    // 非 JSON：直接截断原文
  }
  return text.length > 500 ? `${text.slice(0, 500)}…` : text
}

/** 从响应体里抽 Marvis 的业务码（`{"code":4100403,...}`）。 */
function businessCodeOf(body: string): number | undefined {
  try {
    const data = JSON.parse(body) as { code?: unknown }
    if (typeof data.code === 'number' && Number.isFinite(data.code)) return data.code
    if (typeof data.code === 'string' && data.code.trim() !== '') {
      const parsed = Number(data.code)
      return Number.isFinite(parsed) ? parsed : undefined
    }
  } catch {
    // 非 JSON
  }
  return undefined
}

/**
 * 把 `marvis: HTTP 400 — {…}` 这类**包装过**的错误消息还原成上游原始响应体。
 *
 * ⚠️ 存在的理由：`streamVia()` 抛 `LlmError` 时把原文拼进了 message，而
 * `classifyMarvisFailure()` 只能拿到 message —— 直接 `JSON.parse(message)`
 * 必然失败（前缀 `marvis: HTTP …— ` 不是 JSON），业务码就丢了。
 */
export function marvisErrorBodyOf(message: string): string {
  const matched = /^marvis: HTTP \d{3} — ([\s\S]*)$/.exec(message)
  return matched?.[1] ?? message
}

/**
 * 上游「参数类 400」里**瞬时抖动**的业务码（换号 / 重发能翻盘的那种）。
 *
 * ⚠️ 真机实证（2026-11-17）：同一个会话三次被
 * `HTTP 400 {"code":3000101,"msg":"invalid parameter"}` 打断
 * （09:39:56 / 09:44:00 / 09:49:28，都在前一步刚成功之后、约 1 秒即被拒），
 * 事后**同一 body** 重放：11 个账号 11/11 全 200；同号连发 30 条 30/30 全 200。
 * 即报文本身合法，这是上游侧的随机校验失败 —— 与「真的非法参数」在报文上
 * 不可区分，只能靠「换号 + 重发」自救，绝不能像 `4130001` 那样一口咬死。
 */
const TRANSIENT_INVALID_PARAMETER_CODES: readonly number[] = [3000101]

/** 该错误是否属于「上游瞬时参数抖动」（值得换号重发）。 */
export function isTransientMarvisInvalidParameter(message: string): boolean {
  const code = businessCodeOf(marvisErrorBodyOf(message))
  return code !== undefined && TRANSIENT_INVALID_PARAMETER_CODES.includes(code)
}

/**
 * 把一次失败的 HTTP 响应归类为语义化错误。
 *
 * ## ⚠️ 顺序即优先级（每一条都来自真机实测）
 *
 * 1. **上下文超限**（按报文关键词）——必须最先，否则 `exceed` 会被 quota 抢走、
 *    `throttl` 会被 rate_limit 抢走 ⇒ 用户只是发了一条超长消息，
 *    却把整个账号封到次日零点（本仓 loomy/modelscope 同型事故）。
 * 2. **业务码 4100403 / HTTP 401 ⇒ auth**：它可能以 **HTTP 200** 下发
 *    （实测如此）⇒ 只看状态码会漏判。
 * 3. **业务码 4100404 / HTTP 403 ⇒ risk**：风控，不是账号态。
 * 4. 429 / 限流文案 ⇒ rate_limit（`retry-after` 原样保留，`0` 合法）。
 * 5. 402 / 额度文案 ⇒ quota。
 * 6. **业务码 4130001（无效模型id）/ 4100402 / HTTP 404 ⇒ model_unavailable**
 *    ——必须排在 400 之前，否则「该账号没开通这个模型」会被当成「用户的请求写错了」
 *    而永不换号。
 * 7. 400 / 422 ⇒ invalid_request。
 * 8. status 0 / 传输层文案 ⇒ transport。
 * 9. >= 500（含 `5104002` RPC 报错）⇒ server。
 */
export function classifyMarvisError(
  status: number,
  body: string,
  headers?: Readonly<Record<string, string>>,
): MarvisErrorInfo {
  const retryAfterMs = retryAfterMsFromRecord(headers)
  const detail = readableDetail(body)
  const lower = body.toLowerCase()
  const code = businessCodeOf(body)

  // ① 上下文超限（文本判据，先于一切）
  if (
    lower.includes('context length')
    || lower.includes('context window')
    || (lower.includes('context') && lower.includes('limit'))
    || lower.includes('context_length_exceeded')
    || lower.includes('reduce the length')
    || lower.includes('too many tokens')
    || lower.includes('input tokens exceed')
  ) {
    return { kind: 'context_window', detail }
  }

  // ② 认证（业务码先于状态码：实测可能 HTTP 200）
  if (code === 4100403 || status === 401) return { kind: 'auth', detail }

  /**
   * ③ 风控 / uskey 门禁（4100404 实测是 403；不按文案抢判，避免「登录」二字把风控误判成 auth）
   *
   * ★★★ **`4100404` 是 `uskey` 门禁，不是普通风控**（GitHub #225 报障者实证 + 本仓
   * `docs/agent-notes/providers-marvis.md` 的「2026-11-18：`uskey` 门禁生效」一节）：
   *
   * - 本渠道对「uskey / qimei36 不合法」的请求回 403 / 4100404，与内容、头、账号、`scene`
   *   全部无关（2026-11-18 实测对所有非官方进程 403）；
   * - 2026-12-23 起本插件用纯 JS 实现 uskey 出票（`src/marvis-uskey.ts`）与 qimei36 申请
   *   （`src/marvis-qimei.ts`），按本次请求的 busInfo 现签；11-18 记录的「524 字符 /
   *   392 字节 / 不可离线复刻」是当时另一种形态/版本（旧报障实测），**不是**本实现
   *   （504 字符 / 376 字节，前缀 `CsDVDCER`）—— 该结论已随纯 JS 复刻落地而过时，
   *   详见 `docs/agent-notes/providers-marvis.md` 的 2026-12-23 一节；
   * - 即便现在能自己出票，4100404 仍**不是**账号/网络问题：换号、换 IP、重登、换 TLS 栈
   *   都无效；先查 qimei36 / uskey 是否过期（qimei36 必须现申请立刻用）或客户端版本 / 头形状漂移。
   *
   * ⇒ 失败文案必须给出**正确指引**，否则用户会在这四件事上白费大量时间
   *   （#225 的报障者就为此做了 11 组实验）。
   */
  if (code === 4100404 || status === 403) {
    const gate = code === 4100404
      ? '（上游 uskey 门禁：QIMEI 设备证明（qimei36 + uskey），本插件已内置现签实现；仍失败时换号/换 IP/重登/换 TLS 栈均无效，请更新插件版本或稍后再试）'
      : ''
    return { kind: 'risk', detail: `${detail}${gate}` }
  }

  // ④ 限流
  if (
    status === 429
    || lower.includes('too many requests')
    || lower.includes('rate limit')
    || lower.includes('throttl')
  ) {
    return { kind: 'rate_limit', ...(retryAfterMs === undefined ? {} : { retryAfterMs }), detail }
  }

  // ⑤ 额度
  if (
    status === 402
    || lower.includes('insufficient')
    || lower.includes('quota')
    || lower.includes('exceed')
    || lower.includes('balance')
  ) {
    return { kind: 'quota', ...(retryAfterMs === undefined ? {} : { retryAfterMs }), detail }
  }

  // ⑥ 模型侧不可用（必须在 400 之前）
  if (code === 4130001 || code === 4100402 || status === 404) {
    return { kind: 'model_unavailable', detail }
  }

  // ⑦ 请求非法
  if (status === 400 || status === 422) return { kind: 'invalid_request', detail }

  // ⑧ 传输层
  if (
    status === 0
    || lower.includes('fetch failed')
    || lower.includes('terminated')
    || lower.includes('econnreset')
    || lower.includes('socket hang up')
    || lower.includes('getaddrinfo')
    || lower.includes('econnrefused')
  ) {
    return { kind: 'transport', detail }
  }

  // ⑨ 服务端（含 5104002）
  return { kind: 'server', detail }
}

/**
 * 语义分类 → 宿主 `LlmError.code`。
 *
 * ⚠️ 额度/限流/认证必须用**字面量**：harness 的 `QUOTA_EXCEEDED_CODE`
 * 字面值是 `'QUOTA'`，客户端会据此把 message 换成固定文案
 * ⇒ 用错字面量会让「额度用尽」被渲染成别的错误（Issue IKJVCW）。
 */
export function marvisErrorKindCode(kind: MarvisErrorKind): string {
  switch (kind) {
    case 'auth':
      return 'AUTH'
    case 'risk':
      // 风控的报文本身就是**唯一出路**（换网络环境），不能被 AUTH 的通用
      // 文案吞掉 —— 用 PERMISSION 让原文透出。
      return 'PERMISSION'
    case 'rate_limit':
      return 'RATE_LIMIT'
    case 'quota':
      return 'QUOTA_EXCEEDED'
    case 'context_window':
      return 'CONTEXT_WINDOW_EXCEEDED'
    case 'invalid_request':
    case 'model_unavailable':
      // 确定性失败：重试 5 次只会拿到同一个 400。
      return 'BAD_REQUEST'
    case 'transport':
      return 'TRANSPORT'
    case 'server':
      return 'SERVER'
  }
}
