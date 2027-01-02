/**
 * 千问办公（QwenWork）认证服务（国内站 / 国际站各自实例化一个）。
 *
 * - 凭据读写完全走宿主凭据库 `ctx.credentials`（`resolve(credentialRef(ref))` 读取、
 *   `set(credentialRef(ref), JSON.stringify(cred))` 写入、`unset` 删除），与 magicrew/loomy 一致。
 * - 续期只依据凭据本身是否可续（有 `refresh_token`）与是否临期（`shouldRefreshNow`），
 *   **绝不按账号池的 `enabled` / `refreshable` 过滤是否发刷新**（仅同步无 RT 标记）。
 * - 写回前重读凭据库比对 `refresh_token`：若用户在刷新在途期间重新登录写入了新凭据，
 *   放弃本次旧刷新结果，绝不覆盖用户的新登录态。
 */

import { randomBytes } from 'node:crypto'
import { Service, type Context } from '@deepseek-ai/cordis'
import { credentialRef, type CredentialRef } from '@deepseek-ai/dsh-credentials'
import type { AccountPool } from './account-pool.js'
import { getChannelFetcher } from './channel-http-client.js'
import { shouldRefreshNow, syncAccountExpiry, type ExpiryAccessors } from './expiry-sync.js'
import { ownAccountPool, resolveServiceName } from './service-name.js'
import { isTerminalRefreshFailure } from './refresh-failure.js'
import { QWENWORK, type QwenworkProduct } from './qwenwork-product.js'
import {
  fetchQwenworkCatalog,
  isUsableQwenworkCredential,
  parseQwenworkCredential,
  type QwenworkCatalogModel,
  type QwenworkCredential,
} from './qwenwork.js'
import {
  exchangeQwenworkPat,
  importQwenworkDesktopCredential,
  refreshQwenworkCredential,
  startQwenworkLoginFlow,
  type QwenworkLoginFlowHandle,
} from './qwenwork-oauth.js'
import {
  QwenworkMaasSessionBroker,
  type MaasSessionCredential,
} from './qwenwork-maas.js'
declare module '@deepseek-ai/cordis' {
  interface Context {
    /** 千问办公国内站认证服务实例。 */
    qwenworkAuth: QwenworkAuth
    /** 千问办公国际站认证服务实例。 */
    qwenworkintlAuth: QwenworkAuth
  }
}

/** 登录成功后用于落库与回填账号池的可选上下文。 */
export interface QwenworkLoginTargetOptions {
  readonly refName?: string
  readonly accountId?: string
  readonly pool?: AccountPool
  /** 登录句柄启动时的目标 ref 代次快照；不一致或带墓碑时拒绝迟到落库。 */
  readonly expectedGeneration?: number
  /** 透传给底层登录流的开窗函数（默认已自动调起系统浏览器，Task 9 切勿重复开）。 */
  readonly openBrowser?: (url: string) => boolean | Promise<boolean>
}

export interface QwenworkAuthOptions {
  /** 本实例绑定的站点产品配置（必填，保证国内/国际站不串站）。 */
  product: QwenworkProduct
  fetchImpl?: typeof fetch
  fetchForAccount?: (accountId: string) => typeof fetch
  /** 日志告警出口；缺省走 `ctx.logger.warn`（再退回 `console.warn`）。 */
  warnImpl?: (msg: string) => void
  /** 凭据存储替身；缺省使用 `ctx.credentials`。 */
  store?: {
    resolve(ref: CredentialRef): Promise<{ value: string } | undefined>
    set(ref: CredentialRef, value: string): Promise<void>
    unset(ref: CredentialRef): Promise<void>
  }
  /** 测试注入：禁止测试真开浏览器。 */
  openBrowser?: (url: string) => boolean | Promise<boolean>
  /** 测试注入：浏览器登录轮询间隔与超时。 */
  pollIntervalMs?: number
  pollTimeoutMs?: number
  /** 测试注入：桌面导入实现。 */
  importDesktopImpl?: (
    product: QwenworkProduct,
    options?: { fetchImpl?: typeof fetch },
  ) => Promise<{ ok: boolean; credential?: QwenworkCredential; reason?: string }>
  /** 已废弃（定时续期已移除，保留仅为向后兼容调用方传参）。 */
  refreshIntervalMs?: number
}

interface MinimalPoolAccount {
  id: string
  credentialRef?: string
  expiresAt?: number
  refreshable?: boolean
}

/** 账号池有效期对账提取器：只同步 expiresAt（refreshable 由无 RT / 终态分支单独按现值处理）。 */
const QWENWORK_EXPIRY_ACCESSORS: ExpiryAccessors<QwenworkCredential> = {
  expiresAtOf: c => c.expires_at,
  identityOf: c => c.access_token,
}

interface RefreshFlight {
  promise: Promise<void>
  /** 参与本次单飞的所有回写目标（key 为 accountId 或 refName）。 */
  targets: Map<string, { pool?: AccountPool; accountId?: string }>
  /** 首个发起者是否为非强制（lead-time）模式；若有强制调用者加入则需升级。 */
  force: boolean
}

function identityOf(cred: QwenworkCredential | undefined): string | undefined {
  if (!cred) return undefined
  const id = cred.user_id?.trim() || cred.sub?.trim()
  return id || undefined
}

function toQwenworkErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export class QwenworkAuth extends Service {
  /** 本实例绑定的产品配置。 */
  readonly product: QwenworkProduct
  /** 本实例默认读写的凭据 ref（`QWENWORK_ACCESS_TOKEN` / `QWENWORKINTL_ACCESS_TOKEN`）。 */
  readonly credentialRefName: string

  private readonly fetchImpl?: typeof fetch
  private readonly fetchForAccount?: (accountId: string) => typeof fetch
  private readonly warnImpl?: (msg: string) => void
  private readonly storeOverride?: QwenworkAuthOptions['store']
  private readonly openBrowserImpl?: (url: string) => boolean | Promise<boolean>
  private readonly pollIntervalMs?: number
  private readonly pollTimeoutMs?: number
  private readonly importDesktopImpl: NonNullable<QwenworkAuthOptions['importDesktopImpl']>

  /** 同一 ref 的续期在途单飞（并发调用方把各自 pool/accountId 合入 targets 共享结果）。 */
  private readonly inflightRefreshes = new Map<string, RefreshFlight>()
  private stopped = false
  /** 实例活跃标志（仅 stop() 关闭；logout 只按 ref 代次标记，不再永久关闭实例）。 */
  private active = true
  /** 按 ref 记录单调递增的代次：logout 或重新登录落库时递增，阻止旧代次迟到写回。 */
  private readonly refGeneration = new Map<string, number>()
  /** 已删除/登出的 ref 墓碑：阻止删号后迟到的登录或刷新写回；显式新登录可清除。 */
  private readonly revokedRefs = new Set<string>()
  /** 按目标 ref 跟踪在途登录句柄，删号时主动 close 中止轮询。 */
  private readonly loginHandlesByRef = new Map<string, Set<QwenworkLoginFlowHandle>>()
  private readonly maasBrokers = new Map<string, QwenworkMaasSessionBroker>()
  /** 最近一次见到的账号池引用（供 resolveMaasSession(accountId) 按 id 查 credentialRef）。 */
  private lastSeenPool?: AccountPool
  constructor(ctx: Context, options: QwenworkAuthOptions)
  constructor(ctx: Context, options?: QwenworkAuthOptions)
  constructor(ctx: Context, options: QwenworkAuthOptions = { product: QWENWORK }) {
    const product = options.product ?? QWENWORK
    super(ctx, resolveServiceName(ctx, `${product.id}Auth`))
    this.product = product
    this.credentialRefName = product.defaultCredentialRef
    this.fetchImpl = options.fetchImpl
    this.fetchForAccount = options.fetchForAccount
    this.warnImpl = options.warnImpl
    this.storeOverride = options.store
    this.openBrowserImpl = options.openBrowser
    this.pollIntervalMs = options.pollIntervalMs
    this.pollTimeoutMs = options.pollTimeoutMs
    this.importDesktopImpl = options.importDesktopImpl
      ?? ((p, opts) => importQwenworkDesktopCredential(p, opts))
  }

  private warn(message: string): void {
    if (this.warnImpl) {
      this.warnImpl(message)
      return
    }
    const logger = (this.ctx as unknown as { logger?: { warn?: (msg: string) => void } }).logger
    if (typeof logger?.warn === 'function') logger.warn(message)
    else console.warn(message)
  }

  private storeFor(): NonNullable<QwenworkAuthOptions['store']> | undefined {
    if (this.storeOverride) return this.storeOverride
    return (this.ctx as unknown as { credentials?: NonNullable<QwenworkAuthOptions['store']> }).credentials
  }

  private fetcherFor(accountId?: string): typeof fetch {
    if (this.fetchImpl) return this.fetchImpl
    if (this.fetchForAccount) return this.fetchForAccount(accountId ?? '')
    return getChannelFetcher(this.product.id, accountId ?? '')
  }


  /** 当前产品 ref 前缀（用于派生新账号凭据 ref 名）。 */
  private refPrefix(): string {
    return this.product.id === 'qwenworkintl' ? 'QWENWORKINTL' : 'QWENWORK'
  }

  private newCredentialRef(): string {
    return `${this.refPrefix()}_ACCOUNT_${randomBytes(4).toString('hex').toUpperCase()}`
  }

  private currentGeneration(refName: string): number {
    return this.refGeneration.get(refName) ?? 0
  }

  private bumpGeneration(refName: string): void {
    this.refGeneration.set(refName, this.currentGeneration(refName) + 1)
  }

  private isRefWriteBlocked(refName: string, generation: number): boolean {
    return this.stopped || this.currentGeneration(refName) !== generation || this.revokedRefs.has(refName)
  }

  /** 从凭据库读取指定 ref 的凭据；不存在或损坏时返回 undefined。site 兜底为本实例站点。 */
  async currentCredential(refName?: string): Promise<QwenworkCredential | undefined> {
    const name = refName ?? this.credentialRefName
    const store = this.storeFor()
    if (!store) return undefined
    try {
      const resolved = await store.resolve(credentialRef(name))
      if (!resolved) return undefined
      const parsed = parseQwenworkCredential(resolved.value)
      return parsed ? { ...parsed, site: this.product.site } : undefined
    } catch {
      return undefined
    }
  }

  /** 读取库内原始 JSON 对象（保留 target/team_id 等 parse 未显式列出的扩展字段）。 */
  private async rawCredentialRecord(refName: string): Promise<Record<string, unknown>> {
    const store = this.storeFor()
    if (!store) return {}
    try {
      const resolved = await store.resolve(credentialRef(refName))
      if (!resolved) return {}
      const parsed: unknown = JSON.parse(resolved.value)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}
    } catch {
      return {}
    }
  }

  /**
   * 统一落库：以 JSON 字符串形式写入宿主凭据库。
   * 写库前后均检查实例未 stop 且 ref 代次未变（防止 stop/logout 后迟到回写）。
   */
  async saveCredential(refName: string, credential: QwenworkCredential, expectedGeneration?: number): Promise<void> {
    const store = this.storeFor()
    if (!store) throw new Error(`千问办公凭据存储不可用（无法写入 ${refName}）`)
    const gen = expectedGeneration ?? this.currentGeneration(refName)
    if (this.isRefWriteBlocked(refName, gen)) {
      throw new Error(`千问办公凭据 ${refName} 已登出或服务已停止，放弃迟到写入`)
    }
    await store.set(credentialRef(refName), JSON.stringify(credential))
    if (this.isRefWriteBlocked(refName, gen)) {
      throw new Error(`千问办公凭据 ${refName} 写入期间发生登出或服务停止`)
    }
  }

  private async removeCredential(refName: string): Promise<void> {
    const store = this.storeFor()
    if (!store) return
    await store.unset(credentialRef(refName))
  }

  /**
   * 统一登录落库出口（PAT / 桌面导入 / 网页授权共用）：
   * - 代次/墓碑守卫：传入 `expectedGeneration` 时，若当前代次不符或 ref 已被删除/登出则抛错，绝不写库或动池。
   * - 未传 `expectedGeneration`（显式新登录）：清除该 ref 墓碑并 bump 新代次，使旧在途续期失效。
   * - 防跨身份改绑与身份去重：
   *   - 若命中其它卡持有的同一身份（`identityMatch`），写到该卡 ref 并只更新该卡，绝不覆盖传入的 `byId` 卡；
   *   - 否则按 `refName` / `byId.credentialRef` / 派生 ref 选择目标；若该 ref 已被不同身份有效凭据占用且未指定 `byId`，改用独立随机 ref。
   */
  async saveLoginCredential(
    credential: QwenworkCredential,
    options?: QwenworkLoginTargetOptions,
  ): Promise<{ credential: QwenworkCredential; refName: string; accountId?: string }> {
    const pool = options?.pool
    const list = pool ? pool.listAccountsByProvider(this.product.id) : []
    const byId = options?.accountId !== undefined ? list.find(a => a.id === options.accountId) : undefined
    if (byId && options?.refName && byId.credentialRef && byId.credentialRef !== options.refName) {
      throw new Error(`账号 ${byId.id} 已绑定凭据引用 ${byId.credentialRef}，与指定 refName ${options.refName} 不一致`)
    }

    const incomingIdentity = identityOf(credential)
    let identityMatch: (typeof list)[number] | undefined
    if (pool && incomingIdentity) {
      for (const entry of list) {
        if (!entry.credentialRef) continue
        if (byId && entry.id === byId.id) continue
        const stored = await this.currentCredential(entry.credentialRef)
        if (identityOf(stored) === incomingIdentity) {
          identityMatch = entry
          break
        }
      }
    }

    const derivedRef = options?.accountId
      ? `${this.refPrefix()}_ACCOUNT_${options.accountId.replace(/[^A-Za-z0-9_]/g, '_').toUpperCase()}`
      : this.credentialRefName
    let refName = identityMatch?.credentialRef
      ?? options?.refName
      ?? byId?.credentialRef
      ?? derivedRef

    // 未指定 byId 且未命中身份时，若目标 ref 库内已被不同身份凭据占用，改用独立随机 ref，绝不覆盖对方。
    if (!identityMatch && !byId) {
      const occupantIdentity = identityOf(await this.currentCredential(refName))
      if (occupantIdentity && occupantIdentity !== incomingIdentity) {
        refName = this.newCredentialRef()
      }
    }

    if (options?.expectedGeneration !== undefined) {
      const startRef = options.refName
      const entryRefChanged = startRef !== undefined && startRef !== refName
      /**
       * ⚠️⚠️ **代次比较只在「写入目标 = 本次登录起点」时才成立**（2026-12-28，双审 P1 回归）。
       *
       * 真实缺陷：`account.create` 的网页分支**每次都生成新的占位 accountId + 新 ref**，
       * `startLogin` 取的是**新占位 ref** 的代次（0）；而 `identityMatch` 命中
       * 「同一身份的已有卡」时写入目标是**旧卡 ref**（它的代次在首次登录后被
       * `bumpGeneration` 加成 1）⇒ `1 !== 0` ⇒ 抛「账号在登录期间已被删除或登出」，
       * **同进程内对同一身份再点「新建账号」的网页登录必失败**，且报错原因是假的
       * （实测：旧卡 AT 仍是旧值、新 ref 无凭据 → 上层删占位并判失败）。
       *
       * 合并到已有卡这条路只做**迟到校验**：目标 ref 未被墓碑（删除/登出）即可 ——
       * 用 `currentGeneration(targetRef)` 传进去，`isRefWriteBlocked` 就只剩
       * 「服务已停 / 已登出」两个判据。
       */
      if (entryRefChanged) {
        if (this.isRefWriteBlocked(refName, this.currentGeneration(refName))) {
          throw new Error('千问办公账号在登录期间已被删除或登出，放弃迟到凭据写入')
        }
      } else if (this.currentGeneration(refName) !== options.expectedGeneration
        || this.isRefWriteBlocked(refName, options.expectedGeneration)) {
        throw new Error('千问办公账号在登录期间已被删除或登出，放弃迟到凭据写入')
      }
    } else {
      this.revokedRefs.delete(refName)
    }

    this.bumpGeneration(refName)
    this.active = true
    const toSave = { ...credential, site: this.product.site }
    await this.saveCredential(refName, toSave, this.currentGeneration(refName))

    if (pool) {
      try {
        const nicknamePatch = toSave.nickname ? { nickname: toSave.nickname } : {}
        const expiryPatch = {
          expiresAt: toSave.expires_at,
          refreshable: Boolean(toSave.refresh_token),
          ...nicknamePatch,
        }
        const target = identityMatch ?? byId ?? list.find(a => a.credentialRef === refName)
        if (target) {
          await pool.updateAccount(target.id, expiryPatch)
          return { credential: toSave, refName, accountId: target.id }
        }
        const id = options?.accountId ?? `${this.product.id}-${randomBytes(4).toString('hex')}`
        await pool.addAccount({
          id,
          provider: this.product.id,
          nickname: toSave.nickname ?? this.product.displayName,
          enabled: true,
          credentialRef: refName,
          createdAt: Date.now(),
          expiresAt: toSave.expires_at,
          refreshable: Boolean(toSave.refresh_token),
        })
        return { credential: toSave, refName, accountId: id }
      } catch (error) {
        const message = `千问办公登录凭据已落库（${refName}），但更新账号池失败：${toQwenworkErrorMessage(error)}`
        this.warn(`[qwenwork] ${message}`)
        throw new Error(message)
      }
    }
    return { credential: toSave, refName }
  }

  /**
   * 启动浏览器网页授权登录；同步返回 `{ loginUrl, result, close, persisted }`。
   *
   * ⚠️ 内部 `startQwenworkLoginFlow` 已自动调起系统浏览器，调用方切勿再调 `openQwenworkBrowser`。
   * 可用 `options.openBrowser` 显式覆盖本次开窗实现（如测试替身）。
   * `persisted` 与 `result` 在凭据落库且账号池回填完成后才兑现；登录失败、落库失败或登录期间被删号照常 reject。
   */
  startLogin(options?: QwenworkLoginTargetOptions): QwenworkLoginFlowHandle {
    const list = options?.pool ? options.pool.listAccountsByProvider(this.product.id) : []
    const byId = options?.accountId !== undefined ? list.find(a => a.id === options.accountId) : undefined
    const targetRef = options?.refName ?? byId?.credentialRef ?? this.credentialRefName
    const startGen = this.currentGeneration(targetRef)

    const rawHandle = startQwenworkLoginFlow({
      product: this.product,
      fetchImpl: this.fetcherFor(options?.accountId),
      ...(options?.openBrowser || this.openBrowserImpl ? { openBrowser: options?.openBrowser ?? this.openBrowserImpl! } : {}),
      ...(this.pollIntervalMs !== undefined ? { intervalMs: this.pollIntervalMs } : {}),
      ...(this.pollTimeoutMs !== undefined ? { timeoutMs: this.pollTimeoutMs } : {}),
    })

    let handles = this.loginHandlesByRef.get(targetRef)
    if (!handles) {
      handles = new Set<QwenworkLoginFlowHandle>()
      this.loginHandlesByRef.set(targetRef, handles)
    }
    const tracked = handles

    const persisted = rawHandle.result.then(cred => this.saveLoginCredential(cred, { ...options, expectedGeneration: startGen }))
    void persisted.catch(() => {})
    const result = persisted.then(r => r.credential)
    void result.catch(() => {})

    const handle: QwenworkLoginFlowHandle = {
      loginUrl: rawHandle.loginUrl,
      browserOpened: rawHandle.browserOpened,
      close: () => {
        tracked.delete(handle)
        if (tracked.size === 0) this.loginHandlesByRef.delete(targetRef)
        rawHandle.close()
      },
      persisted,
      result,
    }
    tracked.add(handle)
    void persisted.finally(() => {
      tracked.delete(handle)
      if (tracked.size === 0) this.loginHandlesByRef.delete(targetRef)
    }).catch(() => {})
    return handle
  }

  /** 取消指定 ref 下所有在途登录句柄（关闭浏览器轮询），使后续迟到落库一并失败。 */
  cancelPendingLoginsForRef(refName: string): void {
    const handles = this.loginHandlesByRef.get(refName)
    if (!handles) return
    this.loginHandlesByRef.delete(refName)
    for (const h of handles) {
      try {
        h.close()
      } catch {
        // 单个句柄关闭失败不阻断其它句柄取消
      }
    }
    handles.clear()
  }

  /** 删除/登出指定 ref：递增代次、打墓碑、关闭在途登录流并清理凭据库，防止迟到写入复活。 */
  async invalidateRef(refName: string): Promise<void> {
    this.bumpGeneration(refName)
    this.revokedRefs.add(refName)
    this.cancelPendingLoginsForRef(refName)
    await this.removeCredential(refName)
  }

  /**
   * PAT 兑换登录：返回凭据。
   * **不传 options（或不含 refName/pool/accountId）时只返回纯凭据，不落库、不入账号池。**
   * Task 9 推荐顺序：先拿纯凭据 → RPC 层查重 → 再落库入池（或传 options / saveCredential）。
   */
  async loginWithPat(pat: string, options?: QwenworkLoginTargetOptions): Promise<QwenworkCredential> {
    const credential = await exchangeQwenworkPat(this.product, pat, this.fetcherFor(options?.accountId))
    if (options?.refName || options?.pool || options?.accountId) {
      const { credential: saved } = await this.saveLoginCredential(credential, options)
      return saved
    }
    return credential
  }

  /**
   * 导入本机桌面端登录态（失败时抛出可读中文错误）。
   * **不传 options（或不含 refName/pool/accountId）时只返回纯凭据，不落库、不入账号池。**
   * Task 9 推荐顺序：先拿纯凭据 → RPC 层查重 → 再落库入池。
   */
  async importDesktopLogin(options?: QwenworkLoginTargetOptions): Promise<QwenworkCredential> {
    const result = await this.importDesktopImpl(
      this.product,
      { fetchImpl: this.fetcherFor(options?.accountId) },
    )
    if (!result.ok || !result.credential) {
      const reason = result.reason ? `：${result.reason}` : ''
      throw new Error(`千问办公桌面端登录导入失败${reason}，请先打开桌面端登录或改用网页/PAT 登录`)
    }
    if (options && (options.refName || options.pool || options.accountId)) {
      const { credential } = await this.saveLoginCredential(result.credential, options)
      return credential
    }
    return result.credential
  }

  /**
   * 续期指定账号凭据（手动/账号级入口默认强制刷新 `force = true`；`refreshAll` 传 `false` 走临期门控）。
   *
   * 失败契约：除「已 stop / 该 ref 已 logout / 库内 refresh_token 已被并发登录换新且可用」外，
   * 网络错误或上游 401 一律 **throw**（绝不伪造续期成功，否则上游 RPC 会误回 `{ success: true }`）。
   * 同一 ref 并发调用合并为单飞，所有参与者的 (pool, accountId) 都会回填 expiresAt。
   */
  async refreshAccount(refName: string, pool?: AccountPool, accountId?: string, force = true): Promise<void> {
    if (!this.active || this.stopped) return
    if (pool) this.lastSeenPool = pool
    const seedTargets: Array<[string, { pool?: AccountPool; accountId?: string }]> = []
    if (accountId !== undefined) {
      seedTargets.push([`id:${accountId}`, { pool, accountId }])
    } else {
      // 未指定 accountId（单凭据/按 ref 刷新）：把池内当前绑定到该 ref 的条目一并纳入回填目标。
      const matched = pool ? pool.listAccountsByProvider(this.product.id).filter(a => a.credentialRef === refName) : []
      if (pool && matched.length > 0) {
        for (const entry of matched) seedTargets.push([`id:${entry.id}`, { pool, accountId: entry.id }])
      } else {
        seedTargets.push([`ref:${refName}`, { pool, accountId }])
      }
    }

    const existing = this.inflightRefreshes.get(refName)
    if (existing) {
      for (const [key, t] of seedTargets) existing.targets.set(key, t)
      if (force) existing.force = true
      return existing.promise
    }

    const flight: RefreshFlight = { promise: Promise.resolve(), targets: new Map(seedTargets), force }
    flight.promise = this.doRefreshAccount(refName, flight, accountId)
      .then(async expiresAt => {
        if (this.stopped || !this.active) return
        if (expiresAt !== undefined) {
          for (const t of flight.targets.values()) {
            if (!t.pool || t.accountId === undefined) continue
            const entry = t.pool.findAccount(t.accountId)
            if (!entry || entry.credentialRef !== refName) continue
            try {
              await t.pool.updateAccount(t.accountId, { expiresAt })
            } catch (error) {
              this.warn(`[qwenwork] 更新账号 ${t.accountId} expiresAt 失败：${toQwenworkErrorMessage(error)}`)
            }
          }
        } else {
          // 本轮未刷新或放弃写回：仍要用凭据库最新值对账池内可能陈旧的 expiresAt。
          const credential = await this.currentCredential(refName)
          if (!credential) return
          for (const t of flight.targets.values()) {
            if (!t.pool || t.accountId === undefined) continue
            const entry = t.pool.findAccount(t.accountId)
            if (!entry || entry.credentialRef !== refName) continue
            await syncAccountExpiry({
              pool: t.pool,
              provider: this.product.id,
              credential,
              accessors: QWENWORK_EXPIRY_ACCESSORS,
              accountId: t.accountId,
              current: entry,
              tag: `[${this.product.id}]`,
              warn: (message) => this.warn(message),
            })
          }
        }
      })
      .finally(() => {
        if (this.inflightRefreshes.get(refName) === flight) this.inflightRefreshes.delete(refName)
      })
    this.inflightRefreshes.set(refName, flight)
    return flight.promise
  }

  async refreshAccountCredential(refName: string, pool?: AccountPool, accountId?: string): Promise<void> {
    return this.refreshAccount(refName, pool, accountId, true)
  }

  private async doRefreshAccount(refName: string, flight: RefreshFlight, accountId?: string): Promise<number | undefined> {
    const generation = this.currentGeneration(refName)
    const initial = await this.currentCredential(refName)
    if (!initial || this.isRefWriteBlocked(refName, generation)) return undefined

    // 非强制模式（refreshAll / 定时器）未临期不刷；手动 force=true 跳过该门。
    if (!flight.force && !shouldRefreshNow(initial.expires_at)) return undefined

    // 无 refresh_token 时不盲目发刷新：已过期抛可读错误，未过期无需刷；
    // 材料确实缺失 RT 时同步池内 refreshable 标记（比现值，已是 false 不重写）。
    if (!initial.refresh_token) {
      for (const t of flight.targets.values()) {
        if (!t.pool || t.accountId === undefined) continue
        const entry = t.pool.findAccount(t.accountId)
        if (entry && entry.credentialRef === refName && entry.refreshable !== false) {
          try {
            await t.pool.updateAccount(t.accountId, { refreshable: false })
          } catch (poolErr) {
            this.warn(`[qwenwork] 同步无 RT 账号 ${t.accountId} refreshable:false 失败：${toQwenworkErrorMessage(poolErr)}`)
          }
        }
      }
      if (!isUsableQwenworkCredential(initial)) {
        throw new Error(`千问办公凭据 ${refName} 已过期且缺少 refresh_token，请重新登录`)
      }
      return undefined
    }

    const originalRefreshToken = initial.refresh_token
    const originalAccessToken = initial.access_token
    try {
      const next = await refreshQwenworkCredential(this.product, initial, this.fetcherFor(accountId))
      if (!this.active || this.isRefWriteBlocked(refName, generation)) return undefined

      // ⚠️ 写回前再次确认凭据库中的凭据未被外部并发更新（防覆盖用户刚写入的新登录/导入结果）。
      // 千问刷新常不轮换 refresh_token（Spec §2.4），故除 RT 外须比对发起刷新时的 AT：
      // 若库内 AT 已被改成别的值、且又不是本次刷新响应的新 AT，说明外部新登录/导入已更新，放弃旧刷新写回。
      const latestRaw = await this.currentCredential(refName)
      if (
        !latestRaw
        || latestRaw.refresh_token !== originalRefreshToken
        || (latestRaw.access_token !== originalAccessToken && latestRaw.access_token !== next.access_token)
      ) {
        this.warn(`[qwenwork] 跳过 ${refName} 续期写回：凭据库中的凭据已在刷新期间被外部更新`)
        return undefined
      }

      const merged: QwenworkCredential = {
        ...(await this.rawCredentialRecord(refName)),
        ...latestRaw,
        ...next,
        // site 强制为本实例站点（国际站实例读缺 site 字段的库内凭据时也写回 intl）。
        site: this.product.site,
        client_id: latestRaw.client_id || next.client_id || this.product.clientId,
      }
      await this.saveCredential(refName, merged, generation)
      return merged.expires_at
    } catch (error) {
      if (!this.active || this.isRefWriteBlocked(refName, generation)) return undefined
      // 若刷新失败（如 401）但库里已是可用新 token（并发登录自救），视为已成功，不判死。
      const latest = await this.currentCredential(refName)
      if (latest && latest.refresh_token !== originalRefreshToken && isUsableQwenworkCredential(latest)) {
        return undefined
      }
      const message = toQwenworkErrorMessage(error)
      // 终态判据走共享结构化实现（禁 message 正则；401/403/5xx/429 一律非终态）。
      if (isTerminalRefreshFailure(error)) {
        for (const t of flight.targets.values()) {
          if (!t.pool || t.accountId === undefined) continue
          try {
            const entry = t.pool.findAccount(t.accountId)
            if (!entry || entry.credentialRef !== refName || entry.refreshable === false) continue
            await t.pool.updateAccount(t.accountId, { refreshable: false })
          } catch (poolErr) {
            // 池更新失败不掩盖原始续期错误，但记录以便排查
            this.warn(`[qwenwork] 标记 refreshable:false 失败：${toQwenworkErrorMessage(poolErr)}`)
          }
        }
      }
      this.warn(`[qwenwork] 续期 ${refName} 失败：${message}`)
      throw error
    }
  }

  /**
   * 批量续期本 provider 的全部账号：不按 `enabled` / `refreshable` 过滤；
   * 仅跳过无 credentialRef 或库内无凭据/无 refresh_token 的条目；单账号失败不影响其它账号。
   */
  async refreshAll(pool: AccountPool): Promise<void> {
    if (!this.active || this.stopped) return
    const accounts = pool.listAccountsByProvider(this.product.id) as unknown as MinimalPoolAccount[]
    for (const account of accounts) {
      if (this.stopped || !this.active) return
      const refName = account.credentialRef
      if (typeof refName !== 'string' || refName.length === 0) continue
      try {
        await this.refreshAccount(refName, pool, account.id, false)
      } catch (error) {
        this.warn(`[qwenwork] 批量续期账号 ${account.id} 异常：${toQwenworkErrorMessage(error)}`)
      }
    }
  }

  /** 刷新默认单凭据。 */
  async refresh(): Promise<void> {
    await this.refreshAccount(this.credentialRefName)
  }

  /**
   * 读取一份可用凭据：若快过期且可刷新，先触发一次续期后重读；仍不可用则抛错。
   */
  async getUsableCredential(refName: string, accountId?: string): Promise<QwenworkCredential> {
    let cred = await this.currentCredential(refName)
    if (cred && !isUsableQwenworkCredential(cred) && cred.refresh_token) {
      // ⚠️ 必须透传 accountId（PR #311 正向审计）：漏传时 `refreshAccount` 只能按**渠道**取
      //    fetcher ⇒ 用户给这个账号配的「账号级代理」在续期这条窄路径上被静默降级成渠道级。
      await this.refreshAccount(refName, undefined, accountId)
      cred = await this.currentCredential(refName)
    }
    if (!cred || !isUsableQwenworkCredential(cred)) {
      throw new Error(`千问办公凭据 ${refName} 不可用或已过期，请重新登录`)
    }
    return cred
  }

  /** 停止服务并阻止后续在途续期写回。 */
  stop(): void {
    this.stopped = true
    this.active = false
  }

  async logout(options?: { refName?: string }): Promise<void> {
    await this.invalidateRef(options?.refName ?? this.credentialRefName)
  }

  private fallbackCatalog(): QwenworkCatalogModel[] {
    return this.product.fallbackModels.map(m => ({
      id: m.id,
      displayName: m.name,
      protocol: m.protocol,
      contextWindow: m.contextWindow ?? 200_000,
      inputModalities: m.supportsImage ? (['text', 'image'] as const) : (['text'] as const),
      supportsReasoning: m.supportsReasoning ?? false,
      ...(m.rateMultiplier !== undefined ? { rateMultiplier: m.rateMultiplier } : {}),
    }))
  }

  async fetchModels(pool?: AccountPool): Promise<QwenworkCatalogModel[]> {
    let credential: QwenworkCredential | undefined
    let accountId: string | undefined
    if (pool) {
      const first = pool.listAccountsByProvider(this.product.id).find(a => a.credentialRef)
      if (first?.credentialRef) {
        accountId = first.id
        try {
          credential = await this.getUsableCredential(first.credentialRef, accountId)
        } catch {
          credential = await this.currentCredential(first.credentialRef)
        }
      }
    }
    if (!credential) {
      credential = await this.currentCredential(this.credentialRefName)
      if (credential && !isUsableQwenworkCredential(credential) && credential.refresh_token) {
        await this.refresh()
        credential = await this.currentCredential(this.credentialRefName)
      }
    }
    if (!credential || !isUsableQwenworkCredential(credential)) {
      this.warn(`[qwenwork] 无可用凭据拉取模型目录，回退离线目录（${this.product.fallbackModels.length} 个模型）`)
      return this.fallbackCatalog()
    }
    try {
      const remote = await fetchQwenworkCatalog(this.product, credential, this.fetcherFor(accountId))
      if (remote.length > 0) return remote
      this.warn(`[qwenwork] 远端目录为空，回退离线目录`)
    } catch (error) {
      this.warn(`[qwenwork] 拉取远端模型目录失败，回退离线目录：${toQwenworkErrorMessage(error)}`)
    }
    return this.fallbackCatalog()
  }

  private broker(refName: string, accountId?: string): QwenworkMaasSessionBroker {
    const cacheKey = accountId ? `${refName}:${accountId}` : refName
    let broker = this.maasBrokers.get(cacheKey)
    if (!broker) {
      broker = new QwenworkMaasSessionBroker({
        product: this.product,
        getHostToken: async () => {
          const cred = await this.getUsableCredential(refName, accountId)
          return {
            token: cred.access_token,
            accountKey: cred.user_id ?? cred.sub ?? cred.access_token.slice(0, 16),
            endpoint: this.product.gatewayBaseUrl,
          }
        },
        fetchImpl: this.fetcherFor(accountId),
      })
      this.maasBrokers.set(cacheKey, broker)
    }
    return broker
  }

  /**
   * 用 T1 铸造 MaaS T2：传入 `accountId` 时优先读池里该 id 对应条目的 `credentialRef`，
   * 未传或找不到对应条目时回退默认 ref。
   */
  async resolveMaasSession(sessionId?: string, accountId?: string): Promise<MaasSessionCredential> {
    let refName = this.credentialRefName
    if (accountId !== undefined) {
      const pool = this.lastSeenPool ?? ownAccountPool<AccountPool>(this.ctx)
      const entry = pool?.listAccountsByProvider(this.product.id).find(a => a.id === accountId)
      if (entry?.credentialRef) refName = entry.credentialRef
    }
    return this.broker(refName, accountId).resolve(sessionId)
  }

  /** 别名：规格文档中亦写作 `resolveMaasCredential`。 */
  async resolveMaasCredential(sessionId?: string, accountId?: string): Promise<MaasSessionCredential> {
    return this.resolveMaasSession(sessionId, accountId)
  }

  invalidateMaasSession(sessionId?: string, accessToken?: string, accountId?: string): void {
    for (const broker of this.maasBrokers.values()) {
      broker.invalidate(sessionId, accessToken)
    }
  }
}
