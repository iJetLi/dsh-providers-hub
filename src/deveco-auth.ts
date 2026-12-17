/**
 * DevEco Code 认证服务：浏览器登录收口、凭据保管、JWT 续期与账号池对账。
 *
 * ## 协议来源（2026-12-12 本机真机实测）
 *
 * 权威记录：`docs/agent-notes/providers-deveco.md`（下文 `§N` 均指它）。
 *
 * - **实测**（§1 换证链、§2 登录与凭据）：`jwToken/check` 带 `refresh: true`
 *   可把长期 JWT 换成新 `accessToken`（同 JWT 连刷两次拿到两个不同 access，**旧 access
 *   不会被撤销**）；access 约 30 分钟、JWT 约 30 天；`refreshToken` **恒为空串**；
 *   目录端点用 `Authorization: Bearer <access>` 取（不需要 Chat-Id）。
 * - **推断**（二手实现）：JWT 过期时上游回 `200 {status:false}`（HTTP 状态仍 200，
 *   业务失败藏在报文里）⇒ 这是本家「必须重新登录」的**决定性**信号。
 *
 * ## 职责边界
 *
 * | 做 | 不做 |
 * |---|---|
 * | 凭据读/写（`ctx.credentials`） | 宿主名单与占位卡片收口（`src/jet-hub-rpc.ts` 接线负责） |
 * | 续期（JWT 换 access）与失败分类 | 账号池条目的创建/删除策略（除 `loginViaBrowser` 的自建条目） |
 * | 池内 `expiresAt` / `refreshable` 对账 | 推理与 SSE（`src/deveco-adapter.ts`） |
 * | 浏览器登录的落盘收口 | 换证链细节（`src/deveco-oauth.ts`） |
 *
 * 协议纯函数（URL / 请求头 / 凭据解析 / 错误归一 / 目录解析）**全部**来自
 * `src/deveco.ts`，本模块不写第二份实现（本仓红线）。
 *
 * ## 刻意不实现的方法
 *
 * `login` / `logout` / `status` / `checkExpired` 在生产代码里**零调用点**
 * （只有面板将来可能用），`JetHubAuthLike` 只要求 `refreshAccountCredential` /
 * `refreshAll`，卸载路径要求 `stop()`。本模块因此只实现真实契约，不铺预留面。
 *
 * @module src/deveco-auth.ts
 */

import { randomBytes } from 'node:crypto'

import { Service, type Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'

import { AccountPool } from './account-pool.js'
import {
  DEVECO_ACCESS_TOKEN_TTL_MS,
  parseDevecoJsonBody,
  startDevecoLogin,
  type DevecoLoginFlow,
  type DevecoOAuthTokenSet,
} from './deveco-oauth.js'
import { DEVECO, type DevecoProduct } from './deveco-product.js'
import {
  buildDevecoCredential,
  credentialExpiresAtMs,
  devecoAuthHeaders,
  devecoExposedModels,
  devecoJwtCheckHeaders,
  devecoJwtCheckUrl,
  devecoModelConfigUrl,
  isDevecoCredentialRefreshable,
  normalizeDevecoError,
  parseDevecoCatalog,
  parseDevecoCredential,
  type DevecoCredential,
} from './deveco.js'
import { syncAccountExpiry, type ExpiryAccessors } from './expiry-sync.js'
import { isTerminalRefreshFailure, refreshFailureFromResponse } from './refresh-failure.js'
import type { RemoteModel } from './models.js'
import { resolveServiceName, ownAccountPool } from './service-name.js'

/**
 * 单次续期请求的超时（毫秒）。
 *
 * 它只覆盖「JWT 换 access」这一个 GET；续期的调用面是每 30 分钟一轮的后台任务与
 * 用户/适配器按需触发，给 20 秒足够覆盖慢网络，又不会让一次卡死的请求把整轮
 * `refreshAll` 拖到下一个周期。
 */
const DEVECO_RENEW_TIMEOUT_MS = 20_000

/** 模型目录请求的超时（毫秒）；目录是展示用，失败回退兜底表即可。 */
const DEVECO_CATALOG_TIMEOUT_MS = 10_000

/**
 * 续期判据的前置量：**距离过期不足 10 分钟**才真去换 access。
 *
 * ## 为什么本家不能用共享的 lead-time 判据（`REFRESH_LEAD_MS` = 1 小时）
 *
 * access 的有效期只有约 **30 分钟**，而共享判据是「距过期不足 1 小时就刷」——
 * 对 30 分钟的令牌它**恒为真** ⇒ 每轮 `refreshAll` 都会真发一次续期请求，
 * 既白烧上游配额，也把「30 分钟一轮」变成「每次调度都刷」。
 *
 * ## 取舍：本文件自持「剩余 < 10 分钟」判据（策略 ②）
 *
 * 与 `refresh.ts` 的 `RefreshScheduler`（策略 ①：按 `expiresAt - 5 分钟` 精确武装）
 * **二选一，本文件只上 ②**，两套同时上会并发消费同一份 JWT。取 ② 的理由：
 * `refreshAll` 已经是「启动首轮 + 每 30 分钟」的固定节奏（宿主 `wiredRefreshTargets`
 * 驱动），与 access 寿命同阶；再加一个自持定时器只多一条需要回收的生命周期，
 * 对「30 分钟一换」的令牌没有额外收益。
 *
 * 剩余不足 10 分钟时续期：即使本轮续期失败（网络抖动），下一轮（30 分钟后）
 * 仍落在 access 过期之后，靠 401 兜底路径还能再救一次 —— 这个余量是刻意留的。
 */
const DEVECO_RENEW_AHEAD_MS = 10 * 60 * 1000

/** 短 id 的随机字节数（4 字节 ⇒ 8 位 hex，与宿主 `shortId()` 同形）。 */
const DEVECO_SHORT_ID_BYTES = 4

/**
 * 本家自己的「长期 JWT 已失效 / 被拒」终态错误。
 *
 * ## 为什么必须是本文件导出的类，且由调用点注入式抛出
 *
 * 共享模块与各 provider 的终态判据都靠 `instanceof`（`refreshAccountWithReconcile`
 * 的 `makeTerminalError`、各 `refreshAll` 的 catch）。**每家都有自己的同名类**，
 * 跨模块借用别家的类 `instanceof` **恒为 false** ⇒ 账号静默死亡（PR159 首版缺陷）。
 *
 * 判定口径（结构化，不用 message 正则）：
 * - 上游 `jwToken/check` 回 2xx 但 `status !== true`（实测 JWT 过期的形态）；
 * - 上游回 HTTP 401 且报文带结构化认证码（`errorCode: 4016` / `error.code: 401`）；
 * - 凭据里根本没有长期 JWT（续期材料缺失，重试无意义）。
 *
 * ⚠️ **网络失败、5xx、429、408、裸 401/403 一律不是终态**：那些判死的代价是
 * 「账号报废、必须重登」且 `refreshable:false` 是单向门（永不自愈）。
 * 见 `src/refresh-failure.ts` 的模块头。
 */
export class DevecoRefreshTokenExpiredError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RefreshTokenExpiredError'
  }
}

/**
 * 凭据 → 账号池元数据的提取器（`syncAccountExpiry` 的唯一入口）。
 *
 * ⚠️ `refreshableOf` 判的是**长期 JWT 是否存在**（`isDevecoCredentialRefreshable`），
 * **不是** `refresh_token` 非空 —— 实测本家的 `refreshToken` 恒为空串，
 * 照抄别家「refresh_token 非空」的判据会把**每个**账号标成不可续期，而
 * `refreshable:false` 是单向门（`refreshAll` 与巡检都会跳过它 ⇒ 永不自愈）。
 *
 * ⚠️ **access 过期 ≠ 不可续期**（恰恰相反，那是「该续期」的信号）：判据只看
 * 「有没有可用的续期材料」。JWT 自己也过期时，上游 `jwToken/check` 会回
 * `status:false` —— 那由本文件的终态链路判死，**不**在本地解析 JWT 的 `exp`
 * （凭据层没有 JWT 解析件，另写一份就是第二份实现；且 JWT 剩余寿命无法撤销
 * 已发生的「上游已拒绝」这一事实）。
 *
 * ⚠️ `identityOf` 必须是**裸 `access_token`**：它只服务
 * `AccountPool.findAccountIdByCredential` 的兜底反查（该方法拿它和存盘凭据里的
 * `access_token` 逐字比较）。但 access **每 30 分钟就换一次** ⇒ 反查**必然**失败
 * ⇒ 调用方必须显式传 `accountId`（本文件的每个写池路径都传了）。
 */
const DEVECO_EXPIRY_ACCESSORS: ExpiryAccessors<DevecoCredential> = {
  expiresAtOf: (credential) => credentialExpiresAtMs(credential),
  refreshableOf: (credential) => isDevecoCredentialRefreshable(credential),
  identityOf: (credential) => credential.access_token,
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** DevEco Code（华为内置模型通道）认证服务实例。 */
    devecoAuth: DevecoAuth
  }
}

/** 认证服务构造选项（后两个是单测注入点）。 */
export interface DevecoAuthOptions {
  /** 产品配置（默认 `DEVECO`）。 */
  readonly product?: DevecoProduct
  /** 服务名（默认 `${product.id}Auth` ⇒ `devecoAuth`；单测多实例共存时改它）。 */
  readonly serviceName?: string
  /** 续期 / 目录请求用的 `fetch`（单测注入；默认 `globalThis.fetch`）。 */
  readonly fetcher?: typeof fetch
  /**
   * 登录流工厂（单测注入：完全不起本地回调 server / 浏览器）。
   *
   * 生产默认 `startDevecoLogin`；注入版必须返回同形状的
   * `{ loginUrl, result, close }`，这样「结果落定后落盘」那段逻辑仍走真实代码。
   */
  readonly loginFlowFactory?: (options: {
    timeoutMs?: number
    openBrowser?: boolean
    product: DevecoProduct
    fetcher: typeof fetch
  }) => Promise<DevecoLoginFlow>
}

/** `startLogin` 的入参：目标账号的凭据 ref（登录成功后写它）。 */
export interface DevecoStartLoginOptions {
  /** 凭据 ref 名（形如 `DEVECO_ACCOUNT_XXXXXXXX`，由 `account.create` 现造）。 */
  readonly refName: string
  /** 账号池（提供时登录成功后回写 `expiresAt` / `refreshable` / 昵称）。 */
  readonly pool?: AccountPool
  /** 池内条目 id（**必须传**：access 每 30 分钟换一次，反查必然失败）。 */
  readonly accountId?: string
  /** 等待用户完成的超时（毫秒），默认 10 分钟。 */
  readonly timeoutMs?: number
  /**
   * 是否由登录入口**自己**打开系统默认浏览器（默认 `true`）。
   *
   * ⚠️ 宿主决定改用**无痕独立窗口**时必须传 `false`：否则登录入口先开一个
   *    系统浏览器标签页、宿主再开一个无痕窗口 ⇒ 用户同时看到**两个登录页**。
   *    关掉之后「打开浏览器」这件事完全交给调用方（宿主拉起无痕窗失败时，
   *    再由面板按 `loginUrl` 打开普通窗口或把链接交给用户）。
   */
  readonly openBrowser?: boolean
}

/** `loginViaBrowser` 的入参（全部可省：省掉时自动生成 ref / 账号 id）。 */
export interface DevecoBrowserLoginOptions {
  /** 凭据 ref 名（默认按 `refPrefix` 现造 `DEVECO_ACCOUNT_<8 位 hex 大写>`）。 */
  readonly refName?: string
  /** 账号池（提供时成功后会 `addAccount` / 回写条目）。 */
  readonly pool?: AccountPool
  /** 池内条目 id（默认 `${provider.id}-<8 位 hex>`）。 */
  readonly accountId?: string
  /** 等待用户完成的超时（毫秒），默认 10 分钟。 */
  readonly timeoutMs?: number
}

/**
 * DevEco Code 认证服务。
 *
 * 服务名按 `product.id` 派生（`devecoAuth`），与 `declare module` 的挂载名逐字对齐；
 * 留着 `options.serviceName` 是为让单测能多实例共存（与全仓 18 家同款）。
 */
export class DevecoAuth extends Service {
  readonly product: DevecoProduct
  readonly credentialRefName: string
  private active = true
  private readonly options: DevecoAuthOptions
  private readonly loginFlowFactory: NonNullable<DevecoAuthOptions['loginFlowFactory']>
  /**
   * 每 ref 的**单飞（去重）闸门**。
   *
   * 三条续期入口会并发消费同一份 JWT：① 宿主每 30 分钟的 `refreshAll`（含启动首轮）；
   * ② `account.refresh` RPC；③ 适配器的 401 兜底。DSH 本身还会并发发
   * 「主回复 + 标题 + 压缩」三条请求，所以每次过期边界**必然**撞车。
   *
   * 语义是**去重**而不是排队：命中在飞任务就 `await` 同一份结果，绝不再发第二份
   * 续期请求（`SerialQueue` 只是串行化，并发 N 次仍会发 N 份）。
   *
   * ⚠️ key 用原始 `refName` 实参（`credentialRef()` 只做正则校验、不做归一；
   * 生产三条腿传的都是同一个 `entry.credentialRef` 字符串）。
   */
  private readonly renewInFlight = new Map<string, Promise<DevecoCredential | undefined>>()
  /** 在途登录流（`stop()` 时统一软关闭，避免卸载后还占着回调端口）。 */
  private readonly activeLogins = new Set<DevecoLoginFlow>()

  constructor(ctx: Context, options: DevecoAuthOptions = {}) {
    const product = options.product ?? DEVECO
    super(ctx, resolveServiceName(ctx, options.serviceName ?? `${product.id}Auth`))
    this.product = product
    this.credentialRefName = product.defaultCredentialRef
    this.options = options
    this.loginFlowFactory = options.loginFlowFactory ?? ((params) => startDevecoLogin(params))
  }

  /** 注入的 `fetch`（单测可替换；默认全局）。 */
  private get fetcher(): typeof fetch {
    return this.options.fetcher ?? globalThis.fetch
  }

  // ── 登录 ──────────────────────────────────────────────────────────────

  /**
   * 两步式登录：起本地回调 server 并立即返回登录 URL，随后用 `login.poll`
   * 轮询三态。「用哪个浏览器窗口打开授权页」由**调用方**决定：
   *
   * - 默认（`openBrowser` 省略或为 `true`）：登录入口自己调系统默认浏览器
   *   （`deveco-oauth.ts` 的 `openDevecoBrowser`）；
   * - 传 `openBrowser: false`：入口**不开窗**，由宿主拉起**无痕独立窗口**
   *   （见 `jet-hub-rpc.ts` 的 deveco 建号分支）；拉起失败时面板按 `loginUrl`
   *   打开普通窗口，或（关了「自动打开浏览器」时）把链接交给用户。
   *
   * 返回的 `result` 在**落定前**已经完成凭据落盘与池内对账（`result` resolve 时
   * 「凭据已可读、池内 `expiresAt` 已更新」），调用方可以只等它来收口。
   * 落盘失败会 reject —— 交给宿主的 `failLogin` 去判「凭据是否其实已落库」。
   */
  async startLogin(options: DevecoStartLoginOptions): Promise<DevecoLoginFlow> {
    this.active = true
    const started = await this.createLoginFlow(options.timeoutMs, options.openBrowser)
    /**
     * 落盘收口：`result` 在 resolve **之前**就已经把凭据写进库里并完成池内对账
     * （调用方可以只等它来收口）；失败时原样把原因抛给宿主。
     *
     * ⚠️ `started.close()` 放在 `finally` 里：无论成功、失败还是落盘抛错，
     * 这条登录腿的回调 server 都必须关掉（两步式没有外层 finally）。
     */
    const settle = async (): Promise<DevecoOAuthTokenSet> => {
      try {
        const tokenSet = await started.result
        // 登录是分钟级的：期间插件可能已被停用/卸载。拿到结果后再判一次，
        // 否则已登出的凭据会被这次在途登录「复活」。
        if (!this.active) {
          throw new Error('[deveco] 登录已完成，但插件已停用/卸载，凭据未落盘。请重新登录。')
        }
        const credential = this.credentialOf(tokenSet)
        await this.ctx.credentials
          .set(credentialRef(options.refName), JSON.stringify(credential))
        await this.reconcileAccount(options.pool, options.accountId, credential)
        return tokenSet
      } finally {
        started.close()
      }
    }
    const result = settle()
    // 结果可能在消费者挂上处理器之前就落定 ⇒ 先挂空消费者，避免 unhandledRejection。
    result.catch(() => {})
    this.trackLogin(started, result)
    return { loginUrl: started.loginUrl, result, close: () => { started.close() } }
  }

  /**
   * 后台跑完一次浏览器登录并**落凭据**（供 `account.create` 分支用）。
   *
   * 成功时：凭据写入 `refName`（默认按 `refPrefix` 现造）；提供了 `pool` 时把账号
   * 写进池（已有该 id 则更新元数据）。失败时抛**可读**错误（超时/取消/换证失败
   * 的文案由 `src/deveco-oauth.ts` 产出，可直接展示给用户）。
   *
   * ⚠️ 占位卡片与「幽灵卡收口」**不在本方法**：那三处同源名单归宿主接线。
   */
  async loginViaBrowser(options: DevecoBrowserLoginOptions = {}): Promise<void> {
    this.active = true
    const refName = options.refName ?? `${this.product.refPrefix}_ACCOUNT_${shortHex().toUpperCase()}`
    const accountId = options.accountId ?? `${this.product.id}-${shortHex()}`
    const started = await this.createLoginFlow(options.timeoutMs)
    try {
      const tokenSet = await started.result
      if (!this.active) {
        throw new Error('[deveco] 登录已完成，但插件已停用/卸载，凭据未落盘。请重新登录。')
      }
      const credential = this.credentialOf(tokenSet)
      // 凭据先落盘：之后任何一步失败都不该让调用方以为「没登录」（凭据在 = 这次登录成了）。
      await this.ctx.credentials.set(credentialRef(refName), JSON.stringify(credential))
      await this.upsertAccount(options.pool, accountId, refName, credential)
    } finally {
      started.close()
    }
  }

  /**
   * 起一次登录流（统一挂上空消费者，避免「结果早于消费者落定」的未处理拒绝）。
   *
   * ⚠️ `openBrowser` **只在显式传入时才下传**：登录入口的默认值是「自己开窗」，
   *    传 `undefined` 与「不传这个字段」必须等价，否则旧的一次性登录入口
   *    （`loginViaBrowser`，不传该参数）会被意外改成不开窗。
   */
  private async createLoginFlow(
    timeoutMs: number | undefined,
    openBrowser?: boolean,
  ): Promise<DevecoLoginFlow> {
    const started = await this.loginFlowFactory({
      product: this.product,
      fetcher: this.fetcher,
      ...timeoutMs === undefined ? {} : { timeoutMs },
      ...openBrowser === undefined ? {} : { openBrowser },
    })
    started.result.catch(() => {})
    return started
  }

  /** 记录在途登录，并在结果落定后移除（`stop()` 据此软关闭回调 server）。 */
  private trackLogin(started: DevecoLoginFlow, result: Promise<unknown>): void {
    this.activeLogins.add(started)
    void result
      .catch(() => {})
      .finally(() => { this.activeLogins.delete(started) })
  }

  /** token set → 落盘凭据（缺 access 时抛可读错误，不伪造空凭据）。 */
  private credentialOf(tokenSet: DevecoOAuthTokenSet): DevecoCredential {
    const credential = buildDevecoCredential({
      accessToken: tokenSet.accessToken,
      jwt: tokenSet.jwtToken,
      refreshToken: undefined,
      expiresAt: tokenSet.expiresAt,
      userId: tokenSet.userId,
      userName: tokenSet.userName,
      realName: tokenSet.realName,
      siteId: tokenSet.siteId,
    })
    if (credential === undefined) {
      throw new Error(
        '[deveco] 登录成功但上游没有下发 accessToken（凭据未落盘）。请重试；'
        + '若反复出现，请确认账号状态正常（未实名/未开通通道不会拦登录，但可能影响调用）。',
      )
    }
    return credential
  }

  // ── 续期（多账号腿：按 ref） ─────────────────────────────────────────────

  /**
   * 按凭据 ref 续期指定账号（`account.refresh` RPC 的唯一入口）。
   *
   * ## 三个参数一个都不能省
   *
   * - `refName`：池内条目自己的 `DEVECO_ACCOUNT_XXX`（**不是**默认 ref）；
   * - `pool` + `accountId`：续期成功后必须把 `expiresAt` 回写池内，而 UI 的
   *   「有效期」读的正是池值。`accountId` 不能靠反查：access 每 30 分钟换一次，
   *   `findAccountIdByCredential` 的逐字比较**必然**失败 ⇒ 界面永远「已过期」
   *   （issue !IKIRTT 的同型缺陷）。
   *
   * 「凭据仍在有效期」时**不烧第二次刷**：只做一次有效期对账就返回
   * （锁内重读语义，见 `renewAccountInner`）。
   */
  async refreshAccountCredential(refName: string, pool?: AccountPool, accountId?: string): Promise<void> {
    await this.renewViaFlight(refName, pool, accountId)
  }

  /**
   * 批量续期 + 对账（启动首轮 + 每 30 分钟，由宿主 `wiredRefreshTargets()` 驱动）。
   *
   * ## 两条过滤铁律（都是真实缺陷）
   *
   * 1. **不看 `enabled`**：停用只影响「自动选号」，与「凭据是否需要保持新鲜」无关。
   *    按 `enabled` 过滤 ⇒ 停用期间 JWT 一路放到过期，用户重新启用后拿到死凭据。
   * 2. **不按池里的 `refreshable` 过滤**：那个布尔是**对账的结果**（本文件每轮写它），
   *    拿它当门禁会把一次瞬时失败固化成**单向门**（永不自愈）。
   *
   * 「本轮不刷」的分支**也不是 `continue`**：必须仍做一次有效期对账
   * （`syncAccountExpiry`），否则存量账号的池值永远无人更正 ⇒ 卡片一直显示「已过期」。
   */
  async refreshAll(pool?: AccountPool): Promise<void> {
    if (pool === undefined) return
    for (const entry of pool.listAccountsByProvider(this.product.id)) {
      try {
        const credential = await this.readCredential(entry.credentialRef)
        if (credential === undefined) {
          // 读不到/解析失败 = 存储或导入问题，**不得**据此写池标记。
          this.ctx.logger?.warn?.(
            `[deveco] 账号 ${entry.id} 的凭据 ${entry.credentialRef} 读不到或形状不对，本轮只记日志、不改池标记`,
          )
          continue
        }
        if (!shouldRenewDevecoCredential(credential)) {
          // 策略 ②：剩余寿命还够 ⇒ 本轮不刷，但**必须**对账（现值一致时不写盘）。
          await syncAccountExpiry({
            pool,
            provider: this.product.id,
            credential,
            accessors: DEVECO_EXPIRY_ACCESSORS,
            accountId: entry.id,
            current: poolCurrentOf(entry),
            tag: '[deveco]',
            warn: (message) => this.ctx.logger?.warn?.(message),
          })
          continue
        }
        await this.renewViaFlight(entry.credentialRef, pool, entry.id)
      } catch (error) {
        if (isDevecoTerminalError(error)) {
          // 终态：JWT 已死（或换季材料缺失）⇒ 标只读标记，提示重新登录。
          // ⚠️ 走到这里说明 `renewAccountInner` 已经重读过磁盘凭据、排除了
          //    「他处已续成功」的情形（见那里的注释）。
          await pool.updateAccount(entry.id, { refreshable: false }).catch(() => {})
          this.ctx.logger?.warn?.(
            `[deveco] 账号 ${entry.id} 的长期 JWT 已失效，已标记为不可续期（需重新登录）：${messageOf(error)}`,
          )
        } else {
          // 非终态（网络/5xx/限流）：什么都不标，下一轮自然重试。
          this.ctx.logger?.warn?.(
            `[deveco] 账号 ${entry.id} 本轮续期失败（将按调度重试）：${messageOf(error)}`,
          )
        }
      }
    }
  }

  /**
   * 单飞闸门：命中在飞任务就复用同一份结果，绝不再发第二份续期请求。
   *
   * ⚠️ 复用路径把失败**吞成 `undefined`**（与 `autoclaw-auth.ts:renewViaFlight`
   * 同款）：本次不是由它发起的请求，失败该由发起者向调用方报；否则并发场景下
   * 第二、三个调用方会各报一次同样的错。
   */
  private async renewViaFlight(
    refName: string,
    pool?: AccountPool,
    accountId?: string,
  ): Promise<DevecoCredential | undefined> {
    const existing = this.renewInFlight.get(refName)
    if (existing !== undefined) return existing.catch(() => undefined)
    const task = this.renewAccountInner(refName, pool, accountId)
      .finally(() => { this.renewInFlight.delete(refName) })
    this.renewInFlight.set(refName, task)
    return task
  }

  /**
   * 闸门内部：读凭据 → 判是否需要刷 → 刷 → 落盘 → 回写池。
   *
   * ## 两处「重读」是承重件
   *
   * 1. **锁内重读**：进入本函数时读到的就是**此刻盘上**的凭据。别人刚刷完
   *    （并发腿、另一个进程、IDE 里的 CLI）⇒ 这里的 `expires_at` 已经是新的 ⇒
   *    「剩余寿命还够」分支直接返回，不烧第二次续期。
   * 2. **判终态前重读**：单飞闸门只保证「同一进程内同一把 ref 不并发」，挡不住
   *    「另一条腿刚把凭据换成新的」—— 本路拿旧快照去换 ⇒ 收到 JWT 被拒 ⇒
   *    误以为账号死了（`refreshable:false` 是单向门）。修法：终态时再读一次盘，
   *    若 access 已**不是**本次用的那一份 ⇒「他处已续成功」⇒ 不标死，改用盘上那份。
   */
  private async renewAccountInner(
    refName: string,
    pool?: AccountPool,
    accountId?: string,
  ): Promise<DevecoCredential> {
    const ref = credentialRef(refName)
    const current = await this.readCredential(refName)
    if (current === undefined) {
      throw new Error(
        `[deveco] 凭据 ${refName} 未配置或形状不对（无法解析出 access_token）。`
        + '请在 Jet Hub 的 DevEco Code 面板重新登录。',
      )
    }
    // 卸载后的在途续期必须退出：否则已登出/已停用的凭据会被这次请求「复活」。
    if (!this.active) {
      this.ctx.logger?.warn?.(`[deveco] 插件已停用/卸载，跳过 ${accountId ?? refName} 的本轮续期`)
      return current
    }
    // 锁内重读的落点：「仍在有效期」⇒ 不烧第二次刷，只对账。
    if (!shouldRenewDevecoCredential(current)) {
      await syncAccountExpiry({
        pool,
        provider: this.product.id,
        credential: current,
        accessors: DEVECO_EXPIRY_ACCESSORS,
        ...accountId === undefined ? {} : { accountId },
        tag: '[deveco]',
        warn: (message) => this.ctx.logger?.warn?.(message),
      })
      return current
    }

    let refreshed: DevecoCredential
    try {
      refreshed = await this.renewCredential(current)
    } catch (error) {
      if (!isDevecoTerminalError(error)) throw error
      const after = await this.readCredential(refName)
      const rotatedByOther = after !== undefined && after.access_token !== current.access_token
      if (!rotatedByOther) throw error
      // 他处已续成功：**不得**标死账号，把盘上那份当作本轮结果。
      this.ctx.logger?.warn?.(
        `[deveco] ${accountId ?? refName} 本次续期报「JWT 已失效」，但凭据已被他处轮换`
        + '（并发续期/另一实例）⇒ 不标记为需重登，改用盘上那份新凭据',
      )
      await syncAccountExpiry({
        pool,
        provider: this.product.id,
        credential: after,
        accessors: DEVECO_EXPIRY_ACCESSORS,
        ...accountId === undefined ? {} : { accountId },
        tag: '[deveco]',
        warn: (message) => this.ctx.logger?.warn?.(message),
      })
      return after
    }

    /**
     * 请求落定后可能已被卸载/停用：**不落盘**（否则已登出的凭据被在途续期复活）。
     * 上游不撤销旧 access，所以丢掉这次结果对账号无损。
     */
    if (!this.active) {
      this.ctx.logger?.warn?.(`[deveco] 插件已停用/卸载，丢弃 ${accountId ?? refName} 的本轮续期结果`)
      return current
    }

    /**
     * CAS：续期期间凭据被别人写过（登录 / 另一实例）⇒ **不覆盖**别人的新凭据。
     * 上游实测**不会撤销旧 access**，所以丢掉本次结果不会让账号报废；
     * 反过来覆盖掉「登录刚拿到的长期 JWT」才是真损失。
     */
    const afterRenew = await this.readCredential(refName)
    if (afterRenew !== undefined && afterRenew.access_token !== current.access_token) {
      this.ctx.logger?.warn?.(
        `[deveco] 续期期间凭据已被他处更新（${accountId ?? refName}），本次结果不覆盖`,
      )
      await syncAccountExpiry({
        pool,
        provider: this.product.id,
        credential: afterRenew,
        accessors: DEVECO_EXPIRY_ACCESSORS,
        ...accountId === undefined ? {} : { accountId },
        tag: '[deveco]',
        warn: (message) => this.ctx.logger?.warn?.(message),
      })
      return afterRenew
    }
    await this.ctx.credentials.set(ref, JSON.stringify(refreshed))
    await syncAccountExpiry({
      pool,
      provider: this.product.id,
      credential: refreshed,
      accessors: DEVECO_EXPIRY_ACCESSORS,
      ...accountId === undefined ? {} : { accountId },
      tag: '[deveco]',
      warn: (message) => this.ctx.logger?.warn?.(message),
    })
    return refreshed
  }

  /**
   * 用长期 JWT 换一个新 access（`jwToken/check` + `refresh: true`）。
   *
   * 实测：同一 JWT 连刷两次会拿到两个**不同**的 access，且旧 access **不会失效**
   * ⇒ 并发续期不会互相踢掉（这也是「单飞只是为了节奏与配额」的原因）。
   *
   * 失败分类（**结构化**，绝不按文案正则）：
   * - 网络失败 / 5xx / 429 / 408 / 裸 401/403 ⇒ 普通 Error（非终态，下一轮重试）；
   * - 2xx + `status !== true`（实测的 JWT 过期形态）、401 + 结构化认证码
   *   （`errorCode: 4016` / `error.code: 401`）、凭据里没有 JWT ⇒
   *   `DevecoRefreshTokenExpiredError`（终态，必须重新登录）。
   */
  private async renewCredential(credential: DevecoCredential): Promise<DevecoCredential> {
    const jwt = credential.jwt?.trim()
    if (jwt === undefined || jwt.length === 0) {
      throw new DevecoRefreshTokenExpiredError(
        '[deveco] 凭据里没有长期 JWT，无法续期 access'
        + '（本家 refreshToken 实测恒为空串，续期只靠 JWT）⇒ 请在 Jet Hub 的 DevEco Code 面板重新登录。',
      )
    }
    let response: Response
    try {
      response = await this.fetcher(devecoJwtCheckUrl(this.product), {
        method: 'GET',
        headers: devecoJwtCheckHeaders(jwt, { refresh: true, product: this.product }),
        signal: AbortSignal.timeout(DEVECO_RENEW_TIMEOUT_MS),
      })
    } catch (error) {
      // 传输层失败：**绝不判终态**（凭据没坏，网络恢复就该自动复活）。
      throw new Error(
        `[deveco] 续期网络失败（账号未标记失效，将按调度重试）：${messageOf(error)}`,
      )
    }
    const text = await response.text().catch(() => '')
    const parsed = parseDevecoJsonBody(text)
    const normalized = normalizeDevecoError(parsed ?? text, response.status)
    const detail = normalized === undefined ? '' : `：${normalized.message}`
    if (!response.ok) {
      /**
       * ⚠️ 结构化认证码要**不带 HTTP 状态**地归一：`normalizeDevecoError(x, status)`
       * 在报文没有 code 时会把 HTTP 状态兜底成 `code`，于是「裸 401 的 HTML 页面」
       * 也会得到一个 `code: '401'` —— 拿它当结构化证据会把 WAF/风控的 401 判成
       * 「JWT 已死」（判错一次就报废账号）。故这里单独归一一次、只认报文自带的行。
       */
      const structuredCode = normalizeDevecoError(parsed)?.code
      if (isDevecoStructuredAuthRejection(response.status, structuredCode)) {
        throw new DevecoRefreshTokenExpiredError(
          `[deveco] 长期 JWT 被上游拒绝（HTTP ${response.status}${detail}）⇒ `
          + 'access 已无法续期，请在 Jet Hub 的 DevEco Code 面板重新登录。',
        )
      }
      // 其余 HTTP 失败交给共享结构化判据（它把 5xx/429/408/401/403 判成非终态）。
      throw refreshFailureFromResponse(
        `[deveco] 续期失败：HTTP ${response.status}${detail}`,
        response.status,
        typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : {},
        'error',
      )
    }
    const record = typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : undefined
    if (record === undefined) {
      throw new Error(
        `[deveco] 续期的响应不是 JSON（HTTP ${response.status}）：${text.slice(0, 200)}`,
      )
    }
    if (record.status !== true) {
      // 实测的 JWT 过期形态：HTTP 仍 200，业务失败只在报文里（status=false/缺失）。
      throw new DevecoRefreshTokenExpiredError(
        `[deveco] 长期 JWT 已被上游拒绝（响应 status 不为 true${detail}）⇒ `
        + 'access 无法续期，请在 Jet Hub 的 DevEco Code 面板重新登录。',
      )
    }
    const userInfo = typeof record.userInfo === 'object' && record.userInfo !== null
      ? record.userInfo as Record<string, unknown>
      : undefined
    const refreshed = buildDevecoCredential({
      accessToken: userInfo?.accessToken,
      // 续期只换 access：JWT 原样保留（上游的 `refreshToken` 恒为空串，不用它）。
      jwt,
      expiresAt: Date.now() + DEVECO_ACCESS_TOKEN_TTL_MS,
      // 身份字段优先取这次响应（上游可能顺带更新），缺了才沿用旧凭据。
      userId: userInfo?.userId ?? credential.user_id,
      userName: userInfo?.name ?? credential.user_name,
      realName: userInfo?.realName ?? credential.real_name,
      siteId: credential.site_id,
    })
    if (refreshed === undefined) {
      // ⚠️ 绝不能把 `undefined` 落盘：那会把一份好凭据覆盖成空壳（只能重登）。
      throw new Error('[deveco] 续期响应缺少 accessToken，凭据未更新（将按调度重试）')
    }
    return refreshed
  }

  // ── 模型目录 ────────────────────────────────────────────────────────────

  /**
   * 拉取远端模型目录，返回**暴露列表**（`blacklist` 过滤后）。
   *
   * 取凭据的顺序：池里任一有凭据的账号（`enabled` 优先）→ 默认 ref。目录只是展示用，
   * 不该因为「账号停用了」就让模型列表整块消失；任一账号成功即返回。
   *
   * **任何失败都返回 `[]`、绝不抛**：适配器据此回退 `DEVECO_FALLBACK_MODELS`。
   * 解析失败要 `warn`（否则用户只会看到「模型突然变少了」而找不到原因）。
   */
  async fetchModels(pool?: AccountPool): Promise<RemoteModel[]> {
    try {
      for (const candidate of await this.catalogCredentialCandidates(pool)) {
        try {
          const response = await this.fetcher(devecoModelConfigUrl(this.product), {
            method: 'GET',
            headers: devecoAuthHeaders(candidate.credential, this.product),
            signal: AbortSignal.timeout(DEVECO_CATALOG_TIMEOUT_MS),
          })
          const text = await response.text().catch(() => '')
          if (!response.ok) {
            const normalized = normalizeDevecoError(parseDevecoJsonBody(text) ?? text, response.status)
            this.ctx.logger?.warn?.(
              `[deveco] 账号 ${candidate.label} 拉取模型目录失败：HTTP ${response.status}`
              + `${normalized === undefined ? '' : `：${normalized.message}`}（继续尝试下一个凭据）`,
            )
            continue
          }
          const catalog = parseDevecoCatalog(parseDevecoJsonBody(text))
          if (catalog === undefined) {
            this.ctx.logger?.warn?.(
              `[deveco] 账号 ${candidate.label} 的模型目录解析失败（形状不对），回退兜底表`,
            )
            continue
          }
          const exposed = devecoExposedModels(catalog)
          if (exposed.length === 0) {
            this.ctx.logger?.warn?.(
              `[deveco] 模型目录为空（version=${catalog.version ?? '未知'}），回退兜底表`,
            )
            continue
          }
          return exposed.map((model) => ({
            id: model.id,
            // 目录里没有展示名 ⇒ 用上游 model_id 本身（编一个「友好名」会与真实 id 脱节）。
            name: model.id,
            ...model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow },
          }))
        } catch (error) {
          this.ctx.logger?.warn?.(
            `[deveco] 账号 ${candidate.label} 拉取模型目录异常（继续尝试下一个凭据）：${messageOf(error)}`,
          )
        }
      }
    } catch (error) {
      this.ctx.logger?.warn?.(`[deveco] 拉取模型目录失败，回退兜底表：${messageOf(error)}`)
    }
    return []
  }

  /** 目录请求的凭据候选：池内（enabled 优先）→ 默认 ref。读不到就跳过并 warn。 */
  private async catalogCredentialCandidates(
    pool: AccountPool | undefined,
  ): Promise<{ label: string; credential: DevecoCredential }[]> {
    const candidates: { label: string; credential: DevecoCredential }[] = []
    if (pool !== undefined) {
      const entries = pool.listAccountsByProvider(this.product.id)
      // `enabled` 只影响优先级，不参与取舍：停用账号的凭据照样能读目录。
      for (const entry of [...entries.filter((item) => item.enabled), ...entries.filter((item) => !item.enabled)]) {
        const credential = await this.readCredential(entry.credentialRef)
        if (credential !== undefined) candidates.push({ label: entry.id, credential })
      }
    }
    const fallback = await this.readCredential(this.credentialRefName)
    if (fallback !== undefined) candidates.push({ label: this.credentialRefName, credential: fallback })
    return candidates
  }

  // ── 账号池 / 凭据 ───────────────────────────────────────────────────────

  /**
   * 登录成功后的池内回写：只更新元数据，**不**新建条目
   * （占位条目由宿主 `account.create` 先登记，本方法只负责把真名/有效期填进去）。
   *
   * 失败只 warn：此刻凭据已经落盘，昵称写不进去不能报成「登录失败」。
   */
  private async reconcileAccount(
    pool: AccountPool | undefined,
    accountId: string | undefined,
    credential: DevecoCredential,
  ): Promise<void> {
    if (pool === undefined) return
    await syncAccountExpiry({
      pool,
      provider: this.product.id,
      credential,
      accessors: DEVECO_EXPIRY_ACCESSORS,
      ...accountId === undefined ? {} : { accountId },
      tag: '[deveco]',
      warn: (message) => this.ctx.logger?.warn?.(message),
    })
    if (accountId === undefined) return
    try {
      await pool.updateAccount(accountId, { nickname: this.nicknameOf(credential) })
    } catch (error) {
      this.ctx.logger?.warn?.(
        `[deveco] 登录成功但回写账号 ${accountId} 的昵称失败（不影响使用）：${messageOf(error)}`,
      )
    }
  }

  /**
   * `loginViaBrowser` 的池内落点：没有该 id 就 `addAccount`，有就更新元数据。
   *
   * ⚠️ 凭据此刻**已经在库里** ⇒ 这里任何失败都只 warn：把它抛出去会让调用方
   * 以为「登录失败」而重新登录（而账号其实已经可以用了）。
   */
  private async upsertAccount(
    pool: AccountPool | undefined,
    accountId: string,
    refName: string,
    credential: DevecoCredential,
  ): Promise<void> {
    if (pool === undefined) return
    const now = Date.now()
    const expiresAt = credentialExpiresAtMs(credential)
    const refreshable = isDevecoCredentialRefreshable(credential)
    try {
      const existing = pool.listAccountsByProvider(this.product.id).find((entry) => entry.id === accountId)
      if (existing !== undefined) {
        await pool.updateAccount(accountId, {
          nickname: this.nicknameOf(credential),
          refreshable,
          ...expiresAt === undefined ? {} : { expiresAt },
        })
        return
      }
      await pool.addAccount({
        id: accountId,
        provider: this.product.id,
        nickname: this.nicknameOf(credential),
        enabled: true,
        credentialRef: refName,
        refreshable,
        ...expiresAt === undefined ? {} : { expiresAt },
        createdAt: now,
      })
    } catch (error) {
      this.ctx.logger?.warn?.(
        `[deveco] 登录成功但账号池回填失败（凭据已落盘，不影响使用）：${messageOf(error)}`,
      )
    }
  }

  /** 账号展示名：上游昵称 → userId → 产品名（都不编造）。 */
  private nicknameOf(credential: DevecoCredential): string {
    return credential.user_name ?? credential.user_id ?? this.product.displayName
  }

  /**
   * 读一个 ref 下的凭据。
   *
   * 三段式（与 `qurwork-auth.ts` 同款）：`credentialRef()` 语法校验 → `resolve`
   * 失败与「未配置」分开 → `parse` 校验形状（残缺 JSON 会让 UI 弹「账号已添加」，
   * 而一发请求就报凭据无效）。
   */
  private async readCredential(refName: string): Promise<DevecoCredential | undefined> {
    const ref = credentialRef(refName)
    const resolved = await this.ctx.credentials.resolve(ref).catch(() => undefined)
    if (resolved === undefined) return undefined
    return parseDevecoCredential(resolved.value)
  }

  /**
   * 卸载钩子（`src/index.ts` 的 `ctx.effect` 逐实例点名调用）。
   *
   * ⚠️ 必须存在：缺了它，卸载路径会在 `xxx.stop is not a function` 崩；且
   * 在途登录的回调 server 会继续占着端口。`stop()` **幂等**。
   */
  stop(): void {
    this.active = false
    for (const flow of this.activeLogins) {
      try {
        flow.close()
      } catch {
        // 关闭失败不影响卸载（server 会随进程/句柄回收）。
      }
    }
    this.activeLogins.clear()
    this.renewInFlight.clear()
  }
}

/**
 * 本轮是否值得为这份凭据发一次续期请求（策略 ②，见 `DEVECO_RENEW_AHEAD_MS`）。
 *
 * 读**凭据材料**本身（不读池里的 `refreshable`/`expiresAt`）：池值可能陈旧，
 * 而凭据是权威值，读它不花网络也不花额度。
 *
 * - 读不到 `expires_at`（历史凭据/导入凭据）⇒ 视为需要刷（无法判定时宁可刷一次）；
 * - 距过期 > 10 分钟 ⇒ 不刷（只对账）。
 */
function shouldRenewDevecoCredential(credential: DevecoCredential, nowMs = Date.now()): boolean {
  const expiresAt = credentialExpiresAtMs(credential)
  if (expiresAt === undefined) return true
  return expiresAt - nowMs <= DEVECO_RENEW_AHEAD_MS
}

/**
 * 终态判据：本家注入式类 **或** 共享结构化判据。
 *
 * ⚠️ **禁止** message 正则：`expired` / `revoked` 这类宽词在 5xx 报文、限流文案、
 * 证书错误里都会出现，判错一次就把健康账号标死（`src/refresh-failure.ts` 的模块头
 * 记着三处实测打穿）。
 */
function isDevecoTerminalError(error: unknown): boolean {
  return error instanceof DevecoRefreshTokenExpiredError || isTerminalRefreshFailure(error)
}

/**
 * 是否是「结构化认证拒绝」：只有 `401` + 结构化认证码（`4016` / `401`）才算。
 *
 * 取这么窄的理由（`src/refresh-failure.ts` 的方向性取舍）：裸 401/403 在真实世界里
 * 更常见于 WAF / 风控 / 代理拒绝，不说明**这把 JWT** 死了；判错的代价是账号报废。
 * 而带 `errorCode: 4016`（实测的「access/凭据无效」业务码）的 401 是上游**明确**
 * 说「你给的凭据不被接受」，可信度高。
 */
function isDevecoStructuredAuthRejection(status: number, code: string | undefined): boolean {
  if (status !== 401) return false
  return code === '4016' || code === '401'
}

/** 池内现值（供 `syncAccountExpiry` 做「变了才写盘」的短路）。 */
function poolCurrentOf(entry: {
  expiresAt?: number
  refreshable: boolean
}): { expiresAt?: number; refreshable?: boolean } {
  return {
    ...entry.expiresAt === undefined ? {} : { expiresAt: entry.expiresAt },
    refreshable: entry.refreshable,
  }
}

/**
 * 8 位小写 hex 短 ID（与宿主 `account.create` 的 `shortId()` 同形）。
 *
 * ⚠️ 宿主的 `shortId()` 是 `src/jet-hub-rpc.ts` 的**模块私有**函数（不导出），
 * 故这里复刻同一形状（4 字节 hex）而不是「另造一种 id」：账号 ref 必须保持
 * `${refPrefix}_ACCOUNT_<8 位 hex 大写>` 形态，才能被
 * `src/jet-hub-store.ts` 的 ref 前缀表反推回 provider（该表漏项的后果是
 * `state.json` 损坏后账号静默消失）。
 */
function shortHex(): string {
  const bytes = randomBytes(DEVECO_SHORT_ID_BYTES)
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** 错误 → 文案（日志用，永不抛）。 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
