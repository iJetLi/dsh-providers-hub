import type { AccountPool } from './account-pool.js'

export type CheckinTargetPool = Pick<AccountPool, 'providerClosedFor' | 'listAccounts'>

/**
 * 计算「全部签到」的目标渠道。
 *
 * 默认（onlyOpenProviders=false）保持旧行为：仅去重，不看供应商开关或账号启用态。
 * opt-in 打开后才收窄为「供应商未关闭 + 至少一个启用账号」；它是**渠道级门槛**，
 * 不改变 claimAll 内部「停用账号仍可签到攒积分」的逐账号语义。
 */
export async function selectCheckinProviders(
  pool: CheckinTargetPool,
  candidates: readonly string[],
  onlyOpenProviders: boolean,
  warn?: (message: string) => void,
): Promise<string[]> {
  if (!Array.isArray(candidates) || candidates.some((id) => typeof id !== 'string' || id.length === 0)) {
    throw new Error('providers 必须是字符串数组')
  }
  const unique = [...new Set(candidates)]
  if (!onlyOpenProviders) return unique
  const selected: string[] = []
  for (const provider of unique) {
    if (pool.providerClosedFor(provider)) continue
    let accounts
    try {
      accounts = await pool.listAccounts(provider)
    } catch (error) {
      warn?.(`[jet-hub] 签到目标：读取 ${provider} 账号失败，本次跳过: ${String(error)}`)
      continue
    }
    if (accounts.some((entry) => entry.enabled !== false)) selected.push(provider)
  }
  return selected
}
