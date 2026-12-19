import { LlmError } from './llm-error-compat.js'
import type { AccountPool } from './account-pool.js'

type Pool = Partial<Pick<AccountPool, 'findAccount' | 'markAccountPolicyBlocked' | 'listAccountsByProvider'>>
type Fields = Record<string, unknown>
const record = (value: unknown): Fields =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {}

/** 仅处理业务信封或错误帧。正常生成文本、普通 403 和订阅不足都不能触发停用。 */
export function lobsteraiRestriction(body: unknown): string | undefined {
  const root = record(body)
  const error = record(root.error)
  const row = Object.keys(error).length ? error : root
  const access = record(record(row.data).accountAccess ?? record(root.data).accountAccess ?? row.accountAccess)
  const message = typeof row.message === 'string' ? row.message : ''
  const state = access.state
  const warning = /账号暂时无法使用相关服务|账号已被永久停用|因.{0,20}异常行为.{0,20}账号已被限制使用|账号存在异常行为[，, ]*已被限制使用/.test(message)
  if (String(row.code ?? root.code) !== '40302' && state !== 'TEMP_RESTRICTED'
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
        if (typeof data.detail === 'string' && data.detail.trim()) parts.push(data.detail.trim())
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
  const message = row.message ?? root.message ?? root.msg
  return code === 'subscription_required' || code === 'membership_required'
    || (typeof message === 'string' && /会员专享|仅限会员|需(?:要)?升级(?:会员|套餐)|订阅不足|subscription required/i.test(message)
      && !/额度已用完|积分不足/.test(message))
}

export class LobsteraiRestrictionError extends LlmError {
  constructor(message: string) {
    super(message, 'PERMISSION')
  }
}

export function lobsteraiPaused(pool?: Pool, id?: string): boolean {
  if (!id) return !!pool?.listAccountsByProvider?.('lobsterai').length
  if (!pool?.findAccount) return false
  const entry = pool.findAccount(id)
  return !entry || (!!entry.provider && entry.provider !== 'lobsterai') || entry.enabled === false || !!entry.policyBlockedAtMs
}

export async function stopLobsterai(pool: Pool | undefined, id: string | undefined, reason: string): Promise<never> {
  try {
    if (id) await pool?.markAccountPolicyBlocked?.(id, reason)
  } catch {
    throw new LobsteraiRestrictionError(reason + ' 账号状态未能保存，请手动停用。')
  }
  throw new LobsteraiRestrictionError(reason)
}

/** 只包装目录、积分及签到的 JSON 请求，推理流另行识别错误帧。 */
export function guardedLobsteraiFetch(pool?: Pool, id?: string, fetcher: typeof fetch = fetch): typeof fetch {
  return (async (input, init) => {
    if (lobsteraiPaused(pool, id)) throw new LobsteraiRestrictionError('LobsterAI 账号已停用')
    const response = await fetcher(input, init)
    const payload = await response.clone().json().catch(() => null)
    const reason = lobsteraiRestriction(payload)
    if (reason) return stopLobsterai(pool, id, reason)
    return response
  }) as typeof fetch
}
