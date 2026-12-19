import { isPolicyBlockedAccount } from './account-pool.js'
import type { LobsteraiRemoteModel } from './lobsterai-adapter.js'
import type { RpcModelListEntry } from './types.js'

type Account = { id: string; enabled: boolean; credentialRef: string; policyBlockedAtMs?: number; modelRateLimits?: Record<string, number> }
type Rule = NonNullable<RpcModelListEntry['accountRestrictions']>[number]
type Snapshot = { ref: string; models: Map<string, LobsteraiRemoteModel> }

/** 一个账号的 accessible 只对该账号有效。目录里保留各号的并集。 */
export class LobsteraiModelAccess {
  private snapshots = new Map<string, Snapshot>()
  private retryAt = Infinity

  constructor(
    private readonly accounts: () => readonly Account[],
    private readonly load: (ref: string, id: string) => Promise<LobsteraiRemoteModel[]>,
  ) {}

  private enabled() {
    return this.accounts().filter(a => a.enabled && !isPolicyBlockedAccount(a))
  }

  needsRefresh(): boolean {
    const accounts = this.enabled()
    return Date.now() >= this.retryAt || accounts.length !== this.snapshots.size
      || accounts.some(a => this.snapshots.get(a.id)?.ref !== a.credentialRef)
  }

  async refresh(): Promise<LobsteraiRemoteModel[]> {
    const accounts = this.enabled()
    const next = new Map<string, Snapshot>()
    const merged = new Map<string, LobsteraiRemoteModel>()
    let failed = false
    for (let i = 0; i < accounts.length; i += 4) {
      const batch = accounts.slice(i, i + 4)
      const results = await Promise.allSettled(batch.map(a => this.load(a.credentialRef, a.id)))
      for (const [index, result] of results.entries()) {
        const account = batch[index]!
        const models = new Map<string, LobsteraiRemoteModel>()
        next.set(account.id, { ref: account.credentialRef, models })
        if (result.status === 'rejected' || !result.value.length) {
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
    return [...merged.values()]
  }

  private reason(account: Account, id: string): Rule['reason'] | undefined {
    const snapshot = this.snapshots.get(account.id)
    if (!snapshot || snapshot.ref !== account.credentialRef || !snapshot.models.size) return 'catalog-failed'
    const model = snapshot.models.get(id)
    if (!model) return 'unavailable'
    if (model.accessible === false) return model.subscriptionPriority === true ? 'membership' : 'unavailable'
    return undefined
  }

  restrictions(id: string): Rule[] {
    return this.enabled().flatMap(a => {
      const reason = this.reason(a, id)
      return reason ? [{ accountId: a.id, reason }] : []
    })
  }

  excluded(id: string): Set<string> {
    // 冷启动时凭据解析器也服务于目录加载和独立探测。推理前由适配器先读目录。
    if (!this.snapshots.size) return new Set()
    return new Set(this.restrictions(id).map(r => r.accountId))
  }

  permitted(id: string, checkCooldown = false): boolean {
    const enabled = this.enabled()
    if (!enabled.length) return !this.accounts().length
    return enabled.some(a => !this.reason(a, id)
      && (!checkCooldown || !(Number(a.modelRateLimits?.[id]) > Date.now())))
  }
}
