import { isPolicyBlockedAccount } from './account-pool.js'
import { MINIMAX_MODEL_TTL_MS } from './minimax-product.js'
import type { RpcModelListEntry } from './types.js'

type Account = { id: string; credentialRef: string; enabled: boolean; policyBlockedAtMs?: number; modelRateLimits?: Record<string, number> }
type Rule = NonNullable<RpcModelListEntry['accountRestrictions']>[number]
type Restrictions = ReadonlyMap<string, Rule['reason']>
type Snapshot = { ref: string; rules?: Restrictions; until: number; retryAt: number; failed: boolean }

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/** 两站共享上游模型命名空间；缺少整份权限表与成功返回空表含义不同。 */
export function parseMinimaxAccess(body: unknown): Restrictions | undefined {
  const root = object(body)
  const display = object(root?.model_display)
  if (!display) return undefined
  // 对齐官网页的容错：官方 bundle 是 `if (i.base_resp && 0 !== i.base_resp.status_code) throw`
  // ⇒ **缺 base_resp 视为成功**；只有 base_resp 存在且 status_code 非 0 才拒。
  if (root?.base_resp && object(root.base_resp)?.status_code !== 0) return undefined
  const rules = new Map<string, Rule['reason']>()
  for (const [key, value] of Object.entries(display)) {
    if (!key.startsWith('minimax/') || key === 'minimax/') continue
    const state = object(value)?.access_state
    // 官方选择器把 limited 视为可选，只有 upgrade 要求升级。
    if (state === 'upgrade') rules.set(key.slice('minimax/'.length), 'membership')
  }
  return rules
}

export class MinimaxModelAccess {
  private readonly snapshots = new Map<string, Snapshot>()
  private readonly pending = new Map<string, { ref: string; task: Promise<boolean> }>()

  constructor(
    private readonly accounts: () => readonly Account[],
    private readonly load: (ref: string, id: string) => Promise<Restrictions | undefined>,
    private readonly now: () => number = Date.now,
  ) {}

  private enabled() {
    return this.accounts().filter(a => a.enabled && !isPolicyBlockedAccount(a))
  }

  /** 池里确有账号，但没有任何启用且未被策略暂停的账号（发送侧据此给出准确文案）。 */
  hasNoEnabledAccounts(): boolean {
    return this.enabled().length === 0 && this.accounts().length > 0
  }

  private row(a: Account) {
    const row = this.snapshots.get(a.id)
    return row?.ref === a.credentialRef ? row : undefined
  }

  private check(a: Account, force: boolean): Promise<boolean> {
    const old = this.row(a)
    const pending = this.pending.get(a.id)
    if (pending?.ref === a.credentialRef) return pending.task
    if (!force && old && this.now() < old.retryAt) return Promise.resolve(!old.failed)

    const ref = a.credentialRef
    const task: Promise<boolean> = Promise.resolve().then(() => this.load(ref, a.id)).catch(() => undefined)
      .then(rules => {
        if (this.pending.get(a.id)?.task !== task) return false
        const now = this.now()
        // 失败不延长原权限的有效期；没有有效快照时允许尝试，不把网络错误标为会员限制。
        const until = rules ? now + MINIMAX_MODEL_TTL_MS : old?.until ?? 0
        this.snapshots.set(a.id, {
          ref, rules: rules ?? old?.rules, until, failed: !rules,
          retryAt: rules ? until : Math.min(now + 60_000, until > now ? until : Infinity),
        })
        return !!rules
      }).finally(() => {
        if (this.pending.get(a.id)?.task === task) this.pending.delete(a.id)
      })
    this.pending.set(a.id, { ref, task })
    return task
  }

  async refresh(force = false): Promise<boolean> {
    const enabled = this.enabled()
    const ids = new Set(enabled.map(a => a.id))
    for (const id of this.snapshots.keys()) if (!ids.has(id)) this.snapshots.delete(id)
    for (const id of this.pending.keys()) if (!ids.has(id)) this.pending.delete(id)
    let ok = true
    for (let i = 0; i < enabled.length; i += 4) {
      const results = await Promise.all(enabled.slice(i, i + 4).map(a => this.check(a, force)))
      if (results.includes(false)) ok = false
    }
    return ok
  }

  private reason(a: Account, id: string): Rule['reason'] | undefined {
    const row = this.row(a)
    if (!row || !row.rules || this.now() >= row.until) return 'catalog-failed'
    return row.rules.get(id)
  }

  restrictions(id: string): Rule[] {
    return this.enabled().flatMap(a => {
      const reason = this.reason(a, id)
      return reason ? [{ accountId: a.id, reason }] : []
    })
  }

  excluded(id: string): Set<string> {
    return new Set(this.restrictions(id).filter(r => r.reason !== 'catalog-failed').map(r => r.accountId))
  }

  canSend(accountId: string, model: string): boolean {
    if (!accountId) return !this.accounts().length
    const a = this.enabled().find(entry => entry.id === accountId)
    if (!a) return false
    const reason = this.reason(a, model)
    return !reason || reason === 'catalog-failed'
  }

  permitted(id: string, checkCooldown = false): boolean {
    const enabled = this.enabled()
    if (!enabled.length) return !this.accounts().length
    return enabled.some(a => {
      const reason = this.reason(a, id)
      if (reason && reason !== 'catalog-failed') return false
      return !checkCooldown || !(Number(a.modelRateLimits?.[id]) > this.now())
    })
  }
}
