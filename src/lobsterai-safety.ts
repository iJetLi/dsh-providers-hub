import { LlmError } from './llm-error-compat.js'
import type { AccountPool } from './account-pool.js'

type Pool = Partial<Pick<AccountPool, 'findAccount' | 'markAccountPolicyBlocked'>>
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

export class LobsteraiRestrictionError extends LlmError {
  constructor(message: string) {
    super(message, 'PERMISSION')
  }
}

export function lobsteraiPaused(pool?: Pool, id?: string): boolean {
  if (!id || !pool?.findAccount) return false
  const entry = pool.findAccount(id)
  return !entry || entry.enabled === false || !!entry.policyBlockedAtMs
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
    const reason = lobsteraiRestriction(await response.clone().json().catch(() => null))
    if (reason) return stopLobsterai(pool, id, reason)
    return response
  }) as typeof fetch
}
