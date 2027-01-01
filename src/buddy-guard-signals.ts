/**
 * buddy 失败信号分类（守护唯一的判据来源，单测直接测这里）。
 *
 * ⚠️ 本文件只根据**本地看到的响应报文/状态码**分类，不发任何探测请求。
 *
 * 两条出口，严格互斥：
 * - `free-quota-exhausted`：仅当本次请求的模型是免费模型（调用方用
 *   `BuddyAdapter.isFreeModel(model)` 判定后传入 `modelIsFree`），并且报文是
 *   **额度耗尽**语义（14018 / credit(s) exhausted / 余额|积分|额度 + 耗尽/用尽/不足…）。
 *   只有这一类允许触发账号轮换。
 * - `risk`：其余一切限流/风控信号 —— 频率 429/6004/6000/6005-6008、排队/并发
 *   6020-6022、模型饱和 14003、封禁 11140、渠道校验 11128、付费模型的额度耗尽
 *   （14001/14002/14012-14014/14018，或任何非免费模型上的额度报错）、
 *   **上游明确撤销会话**（HTTP 401 `会话已撤销` / `Session has been revoked`，
 *   见 `www-authenticate.ts` 与本节下方说明）、以及 `isRateLimited` 认识但
 *   不属于上面的任何东西。⇒ 整渠道风控锁定。
 *
 * 设计取舍：无法确认是「免费模型额度耗尽」的限流一律按风险处理（保守）。
 * 上游未公开免费模型日额度的确切码值；`14002` 在仓库历史样本里是「额度限流」
 * （`tests/unit/buddy-adapter.spec.ts` AT1），但同一码也可能表示积分耗尽 ——
 * 两种语义都不属于「频率/并发」类，免费模型上出现时按额度耗尽轮换。
 */

import {
  CREDIT_EXHAUSTED_BUSINESS_CODE,
  RATE_LIMIT_BUSINESS_CODE,
  isCreditExhausted,
  isRateLimited,
  isModelSaturationError,
} from './llm-adapter.js'

/** 账户积分/额度类业务码（非频率、非并发）。14018 是仓库实测的 Credits exhausted。 */
const BALANCE_CODES: ReadonlySet<number> = new Set([14001, 14002, 14012, 14013, 14014, CREDIT_EXHAUSTED_BUSINESS_CODE])
/** 频率/排队/并发类业务码：明确是风险信号。 */
const RISK_CODES: ReadonlySet<number> = new Set([6000, 6004, 6005, 6006, 6007, 6008, 14003, 6020, 6021, 6022])
/** 账号封禁/异常行为。 */
const BAN_PATTERN = /账号存在异常行为|已被限制使用|account\s+(?:has\s+been\s+)?restricted/i
/** 渠道校验类拒绝（conversation id missing 等）。 */
const CHANNEL_PATTERN = /(?:code|"code")\s*[:=]?\s*"?11128(?!\d)|conversation id missing/i
/**
 * 上游明确作废会话（而不是普通过期/无效令牌）。
 *
 * 2027-01-01 补：此前把 HTTP 401/403 一律当「普通认证失败」——不轮换也不锁定。
 * 但 CodeBuddy 网关（APISIX）在会话被撤销时回的是 HTTP 401 **HTML 错误页**，
 * 真正原因只在 `WWW-Authenticate: ... error_description="Session has been revoked,
 * please login again"` 响应头里（`src/www-authenticate.ts` 的说明；2026-12-25
 * 本机两个已启用 buddy 账号的余额查询也实际出现 `HTTP 401，会话已撤销…
 * 服务端说明：Session has been revo…`）。它不是本地令牌自然到期：refresh_token
 * 仍在、未过期，但服务端拒绝该会话，只能重新登录恢复。
 *
 * 单凭这句话无法区分「上游风控强制下线/封禁」与「卡主在别处重登、改密把会话挤掉」，
 * 但两者都说明**上游已对这个账号采取了行动**；按守护的保守原则一律当风险信号：
 * 立即停用全部 buddy 账号并锁定，等人确认并手动解锁，绝不继续拿别的账号并发。
 * 普通过期/`invalid token`（没有撤销语义）仍走普通 AUTH，不锁定也不换号。
 */
const REVOKED_PATTERN = /会话(?:已被?|已经被)?撤销|会话已被作废|会话失效[^\n]{0,6}撤销|session\s+(?:has\s+been|was|is)\s+revoked|revoked\s+session|session\s+revoked/i
/** 「额度/余额/积分」+「耗尽/用尽/不足」的余额语义（不含「频率/速率/并发/请求量」字样）。 */
const BALANCE_PATTERN = /(?:credits?|balance|quota|积分|余额|额度|免费次数|次数)\s*.{0,12}?(?:exhausted|used up|run out|insufficient|depleted)|(?:credits?\s+exhausted|out of credits|no credits)|(?:积分|余额|额度|免费次数|免费额度|次数)\s*.{0,6}?(?:不足|耗尽|用尽|已用完?|用完|已用尽|已达上限|已达今日上限)/i
/** 「免费额度/免费模型/今日免费」限定词。 */
const FREE_SCOPE_PATTERN = /免费|free\s*(?:quota|tier|model|usage|limit)|daily\s*free/i
/** 频率/并发字样：出现即归风险，哪怕同时带「额度」二字（如「请求次数频率超限」）。 */
const FREQUENCY_PATTERN = /频率|速率|并发|请求量|请求数|frequency|rate[\s_-]?limit|too\s+many|concurren|model\s+(?:busy|saturated)|模型繁忙|饱和/i

export type BuddyFailureSignal =
  | { kind: 'free-quota-exhausted'; code?: number; text: string }
  | { kind: 'risk'; label: string; code?: number; text: string }

/** 从 JSON 报文里取业务码（顶层 code 或 error.data.code / error.code / data.code）。 */
export function buddyBusinessCode(body: string): number | undefined {
  const text = body.trim()
  if (text.length === 0) return undefined
  const tryParse = (value: unknown): number | undefined => {
    if (typeof value === 'number' && Number.isInteger(value)) return value
    if (typeof value === 'string' && /^\d{1,8}$/.test(value)) return Number(value)
    return undefined
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    // 非 JSON 或 SSE 行内 JSON：只做有边界的文本匹配。
    const match = /"(?:code|bizCode|errCode|errorCode)"\s*:\s*"?(\d{1,8})"?(?![\d.])/.exec(text)
    return match === null ? undefined : Number(match[1])
  }
  if (parsed === null || typeof parsed !== 'object') return undefined
  const top = parsed as Record<string, unknown>
  const direct = tryParse(top.code) ?? tryParse(top.bizCode) ?? tryParse(top.errCode) ?? tryParse(top.errorCode)
  if (direct !== undefined) return direct
  for (const key of ['error', 'data']) {
    const nested = top[key]
    if (nested === null || typeof nested !== 'object') continue
    const child = nested as Record<string, unknown>
    const found = tryParse(child.code) ?? tryParse(child.bizCode) ?? tryParse(child.errCode)
    if (found !== undefined) return found
    for (const deeper of ['data', 'error']) {
      const inner = child[deeper]
      if (inner === null || typeof inner !== 'object') continue
      const v = inner as Record<string, unknown>
      const n = tryParse(v.code) ?? tryParse(v.bizCode)
      if (n !== undefined) return n
    }
  }
  return undefined
}

function textOf(body: string): string {
  // 报文可能很长（含整段 SSE/堆栈）：只取前 1200 字符用于文本判据。
  return body.slice(0, 1200)
}

/**
 * 把一次失败的响应归类为「免费模型额度耗尽」或「风险信号」。
 *
 * @param input.status HTTP 状态码（流内错误用 200 或上游给的 status）
 * @param input.body 响应原文
 * @param input.modelIsFree 本次请求的模型是否为免费模型（`await adapter.isFreeModel(model)`）
 */
export function classifyBuddyFailure(input: { status?: number; body: string; modelIsFree: boolean }): BuddyFailureSignal {
  const text = textOf(input.body)
  const code = buddyBusinessCode(text)
  if (code !== undefined && RISK_CODES.has(code)) {
    return { kind: 'risk', label: `限流/并发类业务码 ${code}`, code, text }
  }
  if (BAN_PATTERN.test(text)) {
    return { kind: 'risk', label: code === undefined ? '账号异常行为限制' : `账号异常行为限制（${code}）`, ...(code === undefined ? {} : { code }), text }
  }
  if (CHANNEL_PATTERN.test(text)) {
    return { kind: 'risk', label: code === undefined ? '渠道校验拒绝' : `渠道校验拒绝（${code}）`, ...(code === undefined ? {} : { code }), text }
  }
  if (REVOKED_PATTERN.test(text)) {
    return { kind: 'risk', label: code === undefined ? '上游已撤销该账号的会话（需重新登录）' : `上游已撤销该账号的会话（${code}，需重新登录）`, ...(code === undefined ? {} : { code }), text }
  }
  if (isModelSaturationError(input.status, text)) {
    return { kind: 'risk', label: '模型繁忙/请求量饱和（14003）', ...(code === undefined ? {} : { code }), text }
  }
  const frequency = FREQUENCY_PATTERN.test(text)
  const balanceCode = code !== undefined && BALANCE_CODES.has(code)
  const creditSignal = isCreditExhausted(text)
  const balanceText = BALANCE_PATTERN.test(text)
  if (!frequency && (balanceCode || creditSignal || balanceText)) {
    if (!input.modelIsFree) {
      return { kind: 'risk', label: code === undefined ? '非免费模型的额度耗尽' : `非免费模型的额度耗尽（${code}）`, ...(code === undefined ? {} : { code }), text }
    }
    if (!FREE_SCOPE_PATTERN.test(text) && code !== undefined && BALANCE_CODES.has(code) && code !== CREDIT_EXHAUSTED_BUSINESS_CODE) {
      // 14002 等未在仓库实测为免费日额度的码：仅在免费模型上出现时归额度耗尽（见文件头取舍）。
      return { kind: 'free-quota-exhausted', code, text }
    }
    return { kind: 'free-quota-exhausted', ...(code === undefined ? {} : { code }), text }
  }
  if (frequency || isRateLimited(text, input.status)) {
    return { kind: 'risk', label: code === undefined ? '限流/频率控制' : `限流/频率控制（${code}）`, ...(code === undefined ? {} : { code }), text }
  }
  return { kind: 'risk', label: code === undefined ? '未知限流信号' : `未知限流信号（${code}）`, ...(code === undefined ? {} : { code }), text }
}

/** 报文/响应头描述是否明确表示上游已撤销该账号的会话（不是普通过期）。 */
export function isBuddySessionRevoked(text: string): boolean {
  return REVOKED_PATTERN.test(text)
}

/**
 * 这条报文是否真的带有可识别的限流/风控/额度信号（供流内 `data.error` 等未预先
 * 过滤的入口决定要不要交给守护）。与 `classifyBuddyFailure` 的「最终兜底为 risk」
 * 不同：这里的**未知/普通服务器错误返回 false**，仍按既有语义抛错、不锁渠道。
 */
export function shouldConsultBuddyGuard(input: { status?: number; body: string; modelIsFree: boolean }): boolean {
  const text = textOf(input.body)
  const code = buddyBusinessCode(text)
  if (code !== undefined && (RISK_CODES.has(code) || BALANCE_CODES.has(code))) return true
  if (BAN_PATTERN.test(text) || CHANNEL_PATTERN.test(text) || REVOKED_PATTERN.test(text)) return true
  if (isModelSaturationError(input.status, text)) return true
  if (FREQUENCY_PATTERN.test(text) || isCreditExhausted(text) || BALANCE_PATTERN.test(text)) return true
  return isRateLimited(text, input.status)
}

/** 是否属于「额度耗尽」语义（不看模型是否免费）；用于测试与日志。 */
export function isBuddyBalanceSemantic(body: string): boolean {
  const text = textOf(body)
  const code = buddyBusinessCode(text)
  return (code !== undefined && BALANCE_CODES.has(code)) || isCreditExhausted(text) || BALANCE_PATTERN.test(text)
}

/** 限流业务码常量再导出，便于适配器与测试引用同一份。 */
export { RATE_LIMIT_BUSINESS_CODE }
