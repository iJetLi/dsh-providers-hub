import { isTraeModelCallable, type TraeCredential, type TraeRemoteModel } from './trae.js'
import { isPolicyBlockedAccount } from './account-pool.js'
import type { RpcModelListEntry } from './types.js'

type Account = { id: string; credentialRef: string; enabled: boolean; policyBlockedAtMs?: number; modelRateLimits?: Record<string, number> }
type Rule = NonNullable<RpcModelListEntry['accountRestrictions']>[number]
type Snapshot = {
  ref: string
  models: Map<string, TraeRemoteModel>
  identity?: number
}

interface Sources {
  accounts(): readonly Account[]
  credential(ref: string): Promise<TraeCredential | undefined>
  catalog(credential: TraeCredential, id: string): Promise<TraeRemoteModel[]>
  payIdentity(credential: TraeCredential, id: string): Promise<number | undefined>
}

/** 每次目录刷新生成一份快照。只在内存保留模型、身份编号和账号引用，不缓存凭据。 */
export class TraeModelAccess {
  private snapshots = new Map<string, Snapshot>()
  private readonly rejected = new Map<string, Map<string, number>>()
  private retryAt = Infinity

  constructor(private readonly sources: Sources) {}

  private enabled() {
    return this.sources.accounts().filter(a => a.enabled && !isPolicyBlockedAccount(a))
  }

  needsRefresh(): boolean {
    const accounts = this.enabled()
    return Date.now() >= this.retryAt || accounts.length !== this.snapshots.size
      || accounts.some(a => this.snapshots.get(a.id)?.ref !== a.credentialRef)
  }

  private async read(account: Account): Promise<Snapshot> {
    const snapshot: Snapshot = { ref: account.credentialRef, models: new Map() }
    try {
      const credential = await this.sources.credential(account.credentialRef)
      if (!credential?.access_token) return snapshot
      const models = await this.sources.catalog(credential, account.id)
      for (const model of models) {
        if (isTraeModelCallable(model) && !model.isHidden) snapshot.models.set(model.id, model)
      }
      if (models.some(m => m.allowedIdentities)) {
        snapshot.identity = await this.sources.payIdentity(credential, account.id)
      }
    } catch {
      // 只影响本账号。身份服务故障不能把免费档或会员档当成默认值。
    }
    return snapshot
  }

  async refresh(): Promise<TraeRemoteModel[]> {
    const accounts = this.enabled()
    const next = new Map<string, Snapshot>()
    const merged = new Map<string, TraeRemoteModel>()
    let incomplete = false
    // 限制并发，同时保持手动账号顺序。优先使用有权限的账号返回的倍率、名称和通道。
    const allowed = new Set<string>()
    for (let i = 0; i < accounts.length; i += 4) {
      const batch = accounts.slice(i, i + 4)
      const snapshots = await Promise.all(batch.map(a => this.read(a)))
      for (const [index, snapshot] of snapshots.entries()) {
        const account = batch[index]!
        next.set(account.id, snapshot)
        if (!snapshot.models.size) incomplete = true
        for (const model of snapshot.models.values()) {
          const unknown = model.allowedIdentities && snapshot.identity === undefined
          if (unknown) incomplete = true
          const usable = !model.allowedIdentities || (snapshot.identity !== undefined && model.allowedIdentities.includes(snapshot.identity))
          if (!merged.has(model.id) || (usable && !allowed.has(model.id))) merged.set(model.id, model)
          if (usable) allowed.add(model.id)
        }
      }
    }
    for (const [id, denials] of this.rejected) {
      const row = next.get(id)
      if (!row || row.ref !== this.snapshots.get(id)?.ref) this.rejected.delete(id)
      else for (const [model, until] of denials) {
        // 只有新的明确授权才能提前撤销 1005，缺字段和查询失败都不行。
        if (until <= Date.now() || (row.identity !== undefined && row.models.get(model)?.allowedIdentities?.includes(row.identity))) {
          denials.delete(model)
        }
      }
    }
    this.snapshots = next
    this.retryAt = incomplete ? Date.now() + 60_000 : Infinity
    return [...merged.values()]
  }

  /** 1005 是套餐拒绝。独立记忆，避免污染普通限流和手动开关。 */
  reject(accountId: string, model: string, until: number): void {
    const denials = this.rejected.get(accountId) ?? new Map<string, number>()
    denials.set(model, until)
    this.rejected.set(accountId, denials)
  }

  private reason(account: Account, model: string): Rule['reason'] | undefined {
    const row = this.snapshots.get(account.id)
    if (row && row.ref !== account.credentialRef) return undefined
    if ((this.rejected.get(account.id)?.get(model) ?? 0) > Date.now()) return 'membership'
    if (!row) return undefined
    if (!row.models.size) return 'catalog-failed'
    const item = row.models.get(model)
    if (!item) return 'unavailable'
    if (!item.allowedIdentities) return undefined
    if (row.identity === undefined) return 'catalog-failed'
    return item.allowedIdentities.includes(row.identity) ? undefined : 'membership'
  }

  restrictions(model: string): Rule[] {
    return this.enabled().flatMap(account => {
      const reason = this.reason(account, model)
      return reason ? [{ accountId: account.id, reason }] : []
    })
  }

  excluded(model: string): Set<string> {
    return new Set(this.restrictions(model).filter(r => r.reason !== 'catalog-failed').map(r => r.accountId))
  }

  /** 目录只过滤权限。正常限流仍由账号池在派发时判断，过期即可恢复。 */
  permitted(model: string): boolean {
    const accounts = this.enabled()
    return !accounts.length || accounts.some(a => {
      const reason = this.reason(a, model)
      return !reason || reason === 'catalog-failed'
    })
  }

  /** 目录失败时仍可尝试。若有明确受限账号，不能靠另一枚正在冷却的账号进入聚合。 */
  routable(model: string): boolean {
    const accounts = this.enabled()
    const now = Date.now()
    return !accounts.length || accounts.some(account => {
      const reason = this.reason(account, model)
      if (reason && reason !== 'catalog-failed') return false
      const until = account.modelRateLimits?.[model]
      return typeof until !== 'number' || !Number.isFinite(until) || until <= now
    })
  }
}
