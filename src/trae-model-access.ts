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

/**
 * 一条 1005 拒绝的授权依据快照。
 *
 * 上游 1005 的常见形态是**目录仍声明该账号在这个模型的 identity_list 里**，
 * 所以「刷新后仍允许」不能证明权限已经变了；只有拒绝时记下的 identity /
 * 白名单与新快照确实不同、且新依据仍允许这个账号，才值得提前清除。
 */
type Rejection = {
  until: number
  identity?: number
  allowed?: readonly number[]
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
  private readonly rejected = new Map<string, Map<string, Rejection>>()
  private retryAt = Infinity

  constructor(private readonly sources: Sources) {}

  private enabled() {
    return this.sources.accounts().filter(a => a.enabled && !isPolicyBlockedAccount(a))
  }

  private incompleteSnapshot(snapshot: Snapshot): boolean {
    if (!snapshot.models.size) return true
    for (const model of snapshot.models.values()) {
      if (model.allowedIdentities && snapshot.identity === undefined) return true
    }
    return false
  }

  needsRefresh(): boolean {
    const accounts = this.enabled()
    if (accounts.length !== this.snapshots.size) return true
    let anyIncomplete = false
    for (const account of accounts) {
      const snapshot = this.snapshots.get(account.id)
      if (!snapshot || snapshot.ref !== account.credentialRef) return true
      if (this.incompleteSnapshot(snapshot)) anyIncomplete = true
    }
    // 目录不完整只按退避重试不完整的账号；正常账号的快照不参与 60s 轮询。
    return anyIncomplete && Date.now() >= this.retryAt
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
    const now = Date.now()
    const previous = this.snapshots
    const sameSet = accounts.length === previous.size
      && accounts.every(a => previous.get(a.id)?.ref === a.credentialRef)
    // 只有「账号集合没变、ref 没变、只是不完整账号的退避到点」才走局部重试；
    // 手动 / 周期全量刷新仍重读所有账号（凭据内容可能在同一 ref 下续期或换身份）。
    const retryOnly = sameSet && now >= this.retryAt
      && [...previous.values()].some(snapshot => this.incompleteSnapshot(snapshot))
    const next = new Map<string, Snapshot>()
    const pending: Account[] = []
    for (const account of accounts) {
      const old = previous.get(account.id)
      if (old && old.ref === account.credentialRef && retryOnly && !this.incompleteSnapshot(old)) {
        next.set(account.id, old)
      } else {
        pending.push(account)
      }
    }
    // 限制并发，同时保持手动账号顺序。优先使用有权限的账号返回的倍率、名称和通道。
    for (let i = 0; i < pending.length; i += 4) {
      const batch = pending.slice(i, i + 4)
      const snapshots = await Promise.all(batch.map(a => this.read(a)))
      for (const [index, snapshot] of snapshots.entries()) {
        const account = batch[index]!
        next.set(account.id, snapshot)
      }
    }
    const merged = new Map<string, TraeRemoteModel>()
    const allowed = new Set<string>()
    let incomplete = false
    for (const account of accounts) {
      const snapshot = next.get(account.id)!
      if (this.incompleteSnapshot(snapshot)) incomplete = true
      for (const model of snapshot.models.values()) {
        const usable = !model.allowedIdentities || (snapshot.identity !== undefined && model.allowedIdentities.includes(snapshot.identity))
        if (!merged.has(model.id) || (usable && !allowed.has(model.id))) merged.set(model.id, model)
        if (usable) allowed.add(model.id)
      }
    }
    for (const [id, denials] of this.rejected) {
      const row = next.get(id)
      if (!row || row.ref !== previous.get(id)?.ref) {
        this.rejected.delete(id)
        continue
      }
      for (const [model, rejection] of denials) {
        if (rejection.until <= now) {
          denials.delete(model)
          continue
        }
        const item = row.models.get(model)
        // 目录读取失败 / 该模型不在新目录里：不能当成「已放开」，保留拒绝到 TTL。
        if (!item) continue
        const currentAllowed = item.allowedIdentities
        if (currentAllowed === undefined) {
          // 之前有明确白名单（现在放开），或两次都确认了 identity 且确实变了，
          // 才算授权依据变化。身份查询失败得到 undefined 不能当成「变了」。
          const identityChanged = rejection.identity !== undefined
            && row.identity !== undefined && rejection.identity !== row.identity
          if (rejection.allowed !== undefined || identityChanged) denials.delete(model)
          continue
        }
        const currentIdentity = row.identity
        if (currentIdentity === undefined) continue
        const allowedChanged = rejection.allowed === undefined
          || rejection.allowed.length !== currentAllowed.length
          || rejection.allowed.some(id => !currentAllowed.includes(id))
        const basisChanged = rejection.identity !== currentIdentity || allowedChanged
        // 同内容刷新（identity 与白名单都没变）不清；依据变了且新依据仍允许才清。
        if (basisChanged && currentAllowed.includes(currentIdentity)) denials.delete(model)
      }
      if (denials.size === 0) this.rejected.delete(id)
    }
    this.snapshots = next
    this.retryAt = incomplete ? Date.now() + 60_000 : Infinity
    return [...merged.values()]
  }

  /** 1005 是套餐拒绝。独立记忆，避免污染普通限流和手动开关。 */
  reject(accountId: string, model: string, until: number): void {
    const denials = this.rejected.get(accountId) ?? new Map<string, Rejection>()
    const row = this.snapshots.get(accountId)
    const allowed = row?.models.get(model)?.allowedIdentities
    denials.set(model, {
      until,
      ...(row?.identity === undefined ? {} : { identity: row.identity }),
      ...(allowed === undefined ? {} : { allowed: [...allowed] }),
    })
    this.rejected.set(accountId, denials)
  }

  private reason(account: Account, model: string): Rule['reason'] | undefined {
    const row = this.snapshots.get(account.id)
    if (row && row.ref !== account.credentialRef) return undefined
    if ((this.rejected.get(account.id)?.get(model)?.until ?? 0) > Date.now()) return 'membership'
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

  /**
   * 当前挡住这个模型的账号是否至少有一个只是普通模型限流（429/冷却）在生效。
   * 有这类账号时，早抛提示应说「稍后重试」，不能因为池里同时存在会员受限账号
   * 就一律报「请检查会员权限」。
   */
  blockedByRateLimit(model: string): boolean {
    const now = Date.now()
    let rateLimited = false
    for (const account of this.enabled()) {
      const reason = this.reason(account, model)
      if (reason === 'membership' || reason === 'unavailable') continue
      const until = account.modelRateLimits?.[model]
      if (typeof until === 'number' && Number.isFinite(until) && until > now) {
        rateLimited = true
        continue
      }
      return false
    }
    return rateLimited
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
