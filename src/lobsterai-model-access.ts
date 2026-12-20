import { isPolicyBlockedAccount } from './account-pool.js'
import type { LobsteraiRemoteModel } from './lobsterai-adapter.js'
import type { RpcModelListEntry } from './types.js'

type Account = { id: string; enabled: boolean; credentialRef: string; policyBlockedAtMs?: number; modelRateLimits?: Record<string, number> }
type Rule = NonNullable<RpcModelListEntry['accountRestrictions']>[number]
type Block = { retryAt: number; until?: number }
type Snapshot = { ref: string; models: Map<string, LobsteraiRemoteModel>; block?: Block }

/** 只识别模型目录明确返回的账号限制，不记录响应原文。 */
export function lobsteraiCatalogBlock(status: number, body: unknown): Block | undefined {
  if (status !== 403) return undefined
  const envelope = body as { code?: unknown; data?: { accountAccess?: { restrictedUntil?: unknown } } } | null
  const access = envelope?.data?.accountAccess
  if (String(envelope?.code) !== '40302' || !access || typeof access !== 'object') return undefined
  const until = typeof access.restrictedUntil === 'string' ? Date.parse(access.restrictedUntil) : NaN
  if (Number.isFinite(until)) {
    // 明确的恢复时间已过期 ⇒ 不再当作受限（返回 undefined），由下一次正常目录请求重试。
    // 不能回退成 +20min 退避：上游若反复回同一个过期时间戳，每次刷新都会再续 20 分钟，
    // 可能无限期挡住已经到期的用户。
    return until > Date.now() ? { until, retryAt: until } : undefined
  }
  // 没有可用的恢复时间（缺字段 / 无法解析）⇒ 只作短期退避，不伪造恢复时刻。
  return { retryAt: Date.now() + 20 * 60_000 }
}

/** 一个账号的 accessible 只对该账号有效。目录里保留各号的并集。 */
export class LobsteraiModelAccess {
  private snapshots = new Map<string, Snapshot>()
  private retryAt = Infinity

  constructor(
    private readonly accounts: () => readonly Account[],
    private readonly load: (ref: string, id: string) => Promise<LobsteraiRemoteModel[] | Block>,
  ) {}

  private enabled() {
    return this.accounts().filter(a => a.enabled && !isPolicyBlockedAccount(a))
  }

  needsRefresh(): boolean {
    const accounts = this.enabled()
    return Date.now() >= this.retryAt || accounts.length !== this.snapshots.size
      || accounts.some(a => this.snapshots.get(a.id)?.ref !== a.credentialRef)
  }

  /**
   * 账号池里是否有账号（不论启用与否）。
   *
   * 目录接线在**账号池为空**时回落到单凭据 `fetchModels(pool)`（见 `src/index.ts`），
   * 那条路不归本类管；只有池里有账号时，`needsRefresh()` 的退避才可作为「别重查」
   * 的依据（冷启动全失败时尤其如此，见 `ensureRemoteModels`）。
   */
  hasPoolAccounts(): boolean {
    return this.accounts().length > 0
  }

  async refresh(): Promise<LobsteraiRemoteModel[]> {
    const accounts = this.enabled()
    const next = new Map<string, Snapshot>()
    const merged = new Map<string, LobsteraiRemoteModel>()
    let failed = false
    for (let i = 0; i < accounts.length; i += 4) {
      const batch = accounts.slice(i, i + 4)
      const results = await Promise.allSettled(batch.map(async a => {
        const row = this.snapshots.get(a.id)
        if (row?.ref === a.credentialRef && row.block && row.block.retryAt > Date.now()) return row.block
        return this.load(a.credentialRef, a.id)
      }))
      for (const [index, result] of results.entries()) {
        const account = batch[index]!
        const models = new Map<string, LobsteraiRemoteModel>()
        next.set(account.id, { ref: account.credentialRef, models })
        if (result.status === 'fulfilled' && !Array.isArray(result.value)) {
          next.set(account.id, { ref: account.credentialRef, models, block: result.value })
          continue
        }
        if (result.status === 'rejected' || !Array.isArray(result.value) || !result.value.length) {
          failed = true
          continue
        }
        for (const model of result.value) {
          models.set(model.id, model)
          const previous = merged.get(model.id)
          if (!previous || (previous.accessible === false && model.accessible !== false)) merged.set(model.id, model)
        }
      }
    }
    this.snapshots = next
    this.retryAt = failed ? Date.now() + 60_000 : Infinity
    for (const row of next.values()) if (row.block) this.retryAt = Math.min(this.retryAt, row.block.retryAt)
    return [...merged.values()]
  }

  private reason(account: Account, id: string): Rule['reason'] | undefined {
    const snapshot = this.snapshots.get(account.id)
    if (!snapshot || snapshot.ref !== account.credentialRef) return 'catalog-failed'
    if (snapshot.block) return 'unavailable'
    if (!snapshot.models.size) return 'catalog-failed'
    const model = snapshot.models.get(id)
    if (!model) return 'unavailable'
    if (model.accessible === false) return model.subscriptionPriority === true ? 'membership' : 'unavailable'
    return undefined
  }

  /** 部分账号受限时，不把其恢复时间误标成整个渠道的恢复时间。 */
  blockedLabel(): string | undefined {
    const accounts = this.enabled()
    if (!accounts.length) return undefined
    let earliest = Infinity
    for (const a of accounts) {
      const row = this.snapshots.get(a.id)
      if (row?.ref !== a.credentialRef || !row.block) return undefined
      // ⚠️ 没有 `until` 的账号不参与最早恢复时刻：`?? 0` 会让 min 恒为 0，
      //    把其它账号明确给出的恢复时间一起抹掉。
      if (row.block.until !== undefined) earliest = Math.min(earliest, row.block.until)
    }
    return Number.isFinite(earliest) && earliest > Date.now()
      ? '账号受限，预计 ' + new Date(earliest).toISOString().slice(0, 19).replace('T', ' ') + ' UTC 恢复'
      : '账号受限'
  }

  restrictions(id: string): Rule[] {
    return this.enabled().flatMap(a => {
      const reason = this.reason(a, id)
      return reason ? [{ accountId: a.id, reason }] : []
    })
  }

  excluded(id: string): Set<string> {
    // 与 #269 TRAE 同口径：明确受限才排除；目录读取失败 / 尚未读到（catalog-failed）
    // 是「未知 ≠ 否定」，fail-open（照常尝试）。冷启动尚无快照时同样如此。
    return new Set(this.restrictions(id).filter(r => r.reason !== 'catalog-failed').map(r => r.accountId))
  }

  permitted(id: string, checkCooldown = false): boolean {
    const enabled = this.enabled()
    if (!enabled.length) return !this.accounts().length
    return enabled.some(a => {
      const reason = this.reason(a, id)
      // 目录读取失败（catalog-failed）不是否定：与 #269 TRAE 的 permitted 同口径放行。
      if (reason !== undefined && reason !== 'catalog-failed') return false
      return !checkCooldown || !(Number(a.modelRateLimits?.[id]) > Date.now())
    })
  }
}
