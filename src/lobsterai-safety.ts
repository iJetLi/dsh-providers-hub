import { detailFieldText } from './openai-compat.js'
import { LlmError } from './llm-error-compat.js'
import type { AccountPool } from './account-pool.js'

type Pool = Partial<Pick<AccountPool, 'findAccount' | 'markAccountPolicyBlocked' | 'listAccountsByProvider'>>
type Fields = Record<string, unknown>
const record = (value: unknown): Fields =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {}

/**
 * 仅处理业务信封或错误帧。正常生成文本、普通 403 和订阅不足都不能触发停用。
 *
 * ⚠️ 判据（40302 / TEMP_RESTRICTED / BANNED / PERM_RESTRICTED / restrictedUntil /
 *    中文 warning）目前**全部是推断**：全仓没有对应的真机取证与 fixture，
 *    未在真实受限账号上验证过。已知限制见 README「LobsterAI 账号保护」。
 */
export function lobsteraiRestriction(body: unknown): string | undefined {
  const root = record(body)
  const error = record(root.error)
  const row = Object.keys(error).length ? error : root
  const data = record(row.data)
  const rootData = record(root.data)
  const access = record(data.accountAccess ?? rootData.accountAccess ?? row.accountAccess)
  // 本仓的 `parseLobsteraiEnvelope` 是 **`msg` 优先**：服务端既有 `message` 也有 `msg`
  // 形态（外层 root 与 error 行都可能是它），两条都读，否则 `{code:40302,msg:'账号…'}`
  // 会漏判。
  const message = [row.message, row.msg, row === root ? undefined : root.message, root.msg]
    .find((value): value is string => typeof value === 'string' && value.trim().length > 0) ?? ''
  // 业务码既可能在顶层 / error 行，也可能在 `data.code`（信封与 data 两层混用），一并读。
  const codes = [row.code, root.code, data.code, rootData.code]
    .filter(code => code !== undefined && code !== null)
    .map(code => String(code))
  const state = access.state
  const warning = /账号暂时无法使用相关服务|账号已被永久停用|因.{0,20}异常行为.{0,20}账号已被限制使用|账号存在异常行为[，, ]*已被限制使用/.test(message)
  if (!codes.includes('40302') && state !== 'TEMP_RESTRICTED'
    && state !== 'BANNED' && state !== 'PERM_RESTRICTED' && !warning) return undefined

  // 不透传服务端原文。仅接受标有时区的恢复时刻，不按本机时区猜测。
  const raw = access.restrictedUntil
  const match = message.match(/预计于\s*(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)\s*\(UTC([+-]\d\d:\d\d)\)\s*恢复/)
  const iso = typeof raw === 'string' && /(?:Z|[+-]\d\d:\d\d)$/.test(raw)
    ? raw : match ? `${match[1]}T${match[2]}${match[3]}` : ''
  const at = Date.parse(iso)
  const when = Number.isFinite(at) && at > Date.now()
    ? '，预计 ' + new Date(at).toISOString().slice(0, 19).replace('T', ' ') + ' UTC 恢复' : ''
  return 'LobsterAI 账号受限' + when + '。已暂停访问，请通过官方客户端或官网核实。'
}

const SENSITIVE_KEY_PATTERN = 'access_token|refresh_token|accessToken|refreshToken|id_token|token|authorization|cookie|set-cookie|api_key|apiKey|secret|device_secret|deviceSecret|password|passwd|uid|user_id|userId|uuid|openid|unionid|session_id|sessionId|install_id|installId|device_id|deviceId'
const JSON_SENSITIVE_QUOTED_RE = new RegExp(`"(${SENSITIVE_KEY_PATTERN})"\\s*:\\s*"[^"]*"`, 'gi')
const JSON_SENSITIVE_RAW_RE = new RegExp(`"(${SENSITIVE_KEY_PATTERN})"\\s*:\\s*[^,\\s}\\]]+`, 'gi')
const KV_SENSITIVE_RE = new RegExp(`(?<![A-Za-z0-9_-])(${SENSITIVE_KEY_PATTERN})\\s*([:=])\\s*(?:Bearer\\s+[^\\s,;'"&}]+|[^\\s,;'"&}]+)`, 'gi')

export function lobsteraiSafeMessage(text: unknown, fallback: string, maxLength = 160): string {
  if (typeof text !== 'string') return fallback
  const trimmed = text.trim()
  if (!trimmed) return fallback
  if (/^\s*<!doctype\s+html\b|<\s*html\b|<\s*body\b|<\s*head\b/i.test(trimmed)) return fallback

  let source = trimmed
  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const data = parsed as Fields
        const err = record(data.error)
        const parts: string[] = []
        if (typeof data.code === 'number' || typeof data.code === 'string') parts.push(`code=${String(data.code)}`)
        if (typeof err.message === 'string' && err.message.trim()) parts.push(err.message.trim())
        else if (typeof data.error === 'string' && data.error.trim()) parts.push(data.error.trim())
        if (typeof data.message === 'string' && data.message.trim()) parts.push(data.message.trim())
        if (typeof data.msg === 'string' && data.msg.trim()) parts.push(data.msg.trim())
        // ⚠️ 旧 `errorDetail` 用 `detailFieldText` 同时认字符串 `detail` 与嵌套
        // `detail.message`；这里必须走同一份实现，只认字符串会丢掉嵌套形态。
        const detail = detailFieldText(data)
        if (detail !== undefined && detail.trim()) parts.push(detail.trim())
        if (parts.length === 0) return fallback
        source = parts.join(' ')
      }
    } catch {
      return fallback
    }
  }

  let sanitized = source
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, '[REDACTED_TOKEN]')
    .replace(JSON_SENSITIVE_QUOTED_RE, '"$1":"[REDACTED]"')
    .replace(JSON_SENSITIVE_RAW_RE, '"$1":"[REDACTED]"')
    .replace(KV_SENSITIVE_RE, '$1$2[REDACTED]')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]')
    .replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, '[REDACTED_PHONE]')
    .replace(/(?<![A-Za-z0-9_-])[A-Za-z0-9_=-]{32,}(?![A-Za-z0-9_-])/g, '[REDACTED]')
    .trim()

  if (!sanitized) return fallback
  if (sanitized.length > maxLength) sanitized = sanitized.slice(0, maxLength) + '…'
  return sanitized
}

export function lobsteraiMembershipRequired(body: unknown): boolean {
  const root = record(body)
  const row = record(root.error)
  const code = row.code ?? root.code
  const message = row.message ?? row.msg ?? root.message ?? root.msg
  return code === 'subscription_required' || code === 'membership_required'
    || (typeof message === 'string' && /会员专享|仅限会员|需(?:要)?升级(?:会员|套餐)|订阅不足|subscription required/i.test(message)
      && !/额度已用完|积分不足/.test(message))
}

export class LobsteraiRestrictionError extends LlmError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, 'PERMISSION', options)
  }
}

/**
 * 该 LobsterAI 账号是否因**上游账号受限**而暂停访问。
 *
 * 只看 `policyBlockedAtMs` —— **绝不再看 `enabled`**：`enabled === false` 是用户
 * 手动停用，只该影响自动选号；这类账号仍要能查余额 / 签到 / 重测 / 后台续期
 * （AGENTS §4.2：续期绝不看 enabled）。
 *
 * 没有 id 时（单凭据回退、或凭据未能匹配到池条目）**不能**因为「池里有账号」
 * 就一律暂停 —— 只有池里**每个**账号都被上游标成受限时才暂停；否则无从归属，
 * 按未暂停处理。
 */
export function lobsteraiPaused(pool?: Pool, id?: string): boolean {
  if (!id) {
    const accounts = pool?.listAccountsByProvider?.('lobsterai') ?? []
    return accounts.length > 0 && accounts.every(account => !!account.policyBlockedAtMs)
  }
  if (!pool?.findAccount) return false
  const entry = pool.findAccount(id)
  return !entry || (!!entry.provider && entry.provider !== 'lobsterai') || !!entry.policyBlockedAtMs
}

export async function stopLobsterai(pool: Pool | undefined, id: string | undefined, reason: string): Promise<never> {
  try {
    if (id) await pool?.markAccountPolicyBlocked?.(id, reason)
  } catch (error) {
    throw new LobsteraiRestrictionError(reason + ' 账号状态未能保存，请手动停用。', { cause: error })
  }
  throw new LobsteraiRestrictionError(reason)
}

/** 只包装目录、积分及签到的 JSON 请求，推理流另行识别错误帧。 */
export function guardedLobsteraiFetch(pool?: Pool, id?: string, fetcher: typeof fetch = fetch): typeof fetch {
  return (async (input, init) => {
    if (lobsteraiPaused(pool, id)) throw new LobsteraiRestrictionError('LobsterAI 账号受限，已暂停访问，请通过官方客户端或官网核实。')
    const response = await fetcher(input, init)
    const payload = await response.clone().json().catch(() => null)
    const reason = lobsteraiRestriction(payload)
    if (reason) return stopLobsterai(pool, id, reason)
    return response
  }) as typeof fetch
}
