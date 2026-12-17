/**
 * Raccoon Work 认证服务。
 *
 * ## 与其余 provider 的差异
 *
 * | 维度 | raccoon | 对照 |
 * |---|---|---|
 * | 登录 | 微信扫码 + 短信（本地页承载） | Loomy 同型 |
 * | 续期 | **有** `refresh_token` 轮换 | Loomy 没有（恒 false） |
 * | 凭据过期 | JWT `exp` 本地解码 | 比 Loomy 的「登录时刻 + 14 天推算」更准 |
 *
 * ## 两条硬约束（来自 AGENTS.md 的真实缺陷）
 *
 * 1. **`refreshAll` 只按 `refreshable` 过滤，绝不看 `enabled`** ——
 *    停用只影响账号池的自动选号，与「凭据是否需要保持新鲜」无关。
 *    早期按 `enabled` 过滤导致两个停用账号的 refresh_token 被放到失效。
 * 2. **`refreshAccountCredential(refName)` 只读写传入的 ref** ——
 *    账号卡片要刷的是 `RACCOON_ACCOUNT_XXX`，而 `refresh()` 读写默认单凭据 ref。
 *    错配的后果是「刷了另一个凭据」（本插件在 Cline 上踩过同类坑）。
 */

import { Service, type Context } from '@deepseek-ai/cordis'
import { credentialRef, type CredentialRef } from '@deepseek-ai/dsh-credentials'
import type { AccountPool } from './account-pool.js'
import type { ClaimOutcome, CreditBalance } from './credits.js'
import {
  isRaccoonExpired,
  shouldRefreshRaccoon,
  isRaccoonRefreshable,
  raccoonCredentialExpiresAtMs,
  raccoonDisplayName,
  decodeJwtExpMs,
  type RaccoonCredential,
  type RaccoonModelMeta,
} from './raccoon.js'
import {
  claimRaccoonDailyCheckin,
  claimRaccoonLoginReward,
  fetchRaccoonCreditBalance,
  fetchRaccoonOnboardingStatus,
} from './raccoon-credits.js'
import type { RaccoonDiscountInput, RaccoonPromotionInput } from './model-promotions.js'
import {
  fetchRaccoonUserInfo,
  refreshRaccoonCredential,
} from './raccoon-oauth.js'
import { RACCOON, raccoonSupportsImage, type RaccoonProduct } from './raccoon-product.js'
import { ensureRaccoonSessionConfirmed } from './raccoon-iam-confirm.js'
import {
  startRaccoonLoginFlow,
  type StartedRaccoonLoginFlow,
} from './raccoon-login-page.js'
import {
  syncAccountExpiry,
  type ExpiryAccessors,
} from './expiry-sync.js'
import { resolveServiceName, ownAccountPool } from './service-name.js'

/**
 * Raccoon 凭据 → 账号池有效期的提取器。
 *
 * 本 provider 是这套回写的**原产地**：早期它是唯一漏掉回写的实现（用户报障后
 * 修好），现把那份逻辑抽到 `src/expiry-sync.ts` 供九个 provider 共用 ——
 * 留两份必然漂移，故这里改为调用共享实现。
 */
const RACCOON_EXPIRY_ACCESSORS: ExpiryAccessors<RaccoonCredential> = {
  expiresAtOf: raccoonCredentialExpiresAtMs,
  refreshableOf: isRaccoonRefreshable,
  identityOf: (credential) => credential.access_token ?? '',
}

/** 默认凭据 ref 名称（与 `RaccoonProduct.defaultCredentialRef` 一致）。 */
export const RACCOON_CREDENTIAL_REF = 'RACCOON_ACCESS_TOKEN'

/**
 * 续期令牌失效。
 *
 * 单独一个类而不是 `Error`：调用方据此区分「需要重新登录」（终态）
 * 与「暂时性失败」（可重试），分别决定 UI 文案与是否继续重试。
 */
export class RefreshTokenExpiredError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RefreshTokenExpiredError'
  }
}

/** 登录/续期后的结果（与 `LoomyLoginResult` 同构）。 */
export interface RaccoonLoginResult {
  /** 已存储的凭据 JSON 字符串。 */
  access: string
  /** 凭据过期的毫秒时间戳（无法解析时为 0）。 */
  expires: number
  /** 凭据值存储所用的凭据引用。 */
  ref: CredentialRef
  /** 是否可续期（取决于是否存在 refresh_token）。 */
  refreshable: boolean
}

/** 只读登录状态。 */
export interface RaccoonLoginStatus {
  configured: boolean
  source?: string
  expiresAt?: number
  refreshable: boolean
  refreshError?: string
}

/** 远端模型条目（已归一）。 */
export interface RaccoonRemoteModel {
  id: string
  /** **已规范化**的展示名（含倍率）。 */
  name: string
  contextWindow: number
  maxTokens: number
  supportsImage: boolean
  /**
   * 上游的计费活动字段（`billing_status` / `billing_discounts` / 倍率）。
   *
   * ⚠️ 这里装的是**未决候选的原料**，不是挑好的徽标：徽标在 `toCatalogEntry`
   * **装配时刻**现算（目录缓存 20 分钟，把「此刻」冻进缓存正是 issue #101 的形态）。
   * ⚠️ 也**不是** `ModelPromotion[]`：构造函数 `raccoonPromotionCandidate` 有五种
   * 丢弃/降级分支需要 `warn`，而本函数（`normalizeRemoteModel`）没有日志出口；
   * 挪到装配层算才能每条坏数据只播一条痕（与 Qoder 的 `promotionWarn` 同做法）。
   */
  promotion?: RaccoonPromotionInput
}

/** `RaccoonAuth` 的构造选项。 */
export interface RaccoonAuthOptions {
  /** 注入的 fetch（测试用）。 */
  fetcher?: typeof fetch
  /** 产品配置；默认 {@link RACCOON}。 */
  product?: RaccoonProduct
  /** 服务名覆盖（默认由产品 id 派生为 `raccoonAuth`）。 */
  serviceName?: string
}

/** 解析凭据 JSON；形状不对返回 undefined（不抛错）。 */
export function parseRaccoonCredential(value: string): RaccoonCredential | undefined {
  try {
    const parsed = JSON.parse(value) as RaccoonCredential
    return typeof parsed === 'object' && parsed !== null && typeof parsed.access_token === 'string'
      ? parsed
      : undefined
  } catch {
    return undefined
  }
}

/**
 * 上游 `billing_discounts[]` → 本模块的 camelCase 形状（**只改名，不解释**）。
 *
 * ⚠️ 三条判据都逐字来自官方客户端的目录解析
 * （`build/electron/main/client/models/hostedModelPresentation.js`，2026-11-11 版 asar）：
 *
 * 1. **丢弃判据**：客户端只保留「`name` 非空 **且** `multiplier` 是有限数」的条目
 *    （`if (!text(item.name) || multiplier === undefined) return []`）。这里同判据：
 *    留一条没有倍率的半截数据只会让下层的「折后价」永远算不出来。
 * 2. **`text()` = trim 后空串视同缺失**：上游实测有 `""` 形态（`billing_status_note`），
 *    空串与「没发这个字段」在展示上必须同义。
 * 3. **只收上游真发过的键**：`active` 只在布尔时收，日期只在字符串时收 —— 这样
 *    「上游发了但类型漂移」不会被悄悄折成 `undefined` 而变成「没声明」。
 *    ⚠️ 例外是 `billing_discounts` 本身：非数组时置 `discountsUnreadable`（见其注释）。
 */
/**
 * 上游 `billing_status` 的归一 —— **全文件唯一实现，两处共用**
 * （`normalizeRemoteModel` 取 `status`；`readRaccoonPromotionInput` 取「未知状态」留痕）。
 *
 * ⚠️⚠️ 为什么必须同源（2026-11-18 双审计 P1，两份审计独立指出同一格）：
 * 原先只有「留痕」那一侧 `trim()`、判 `status` 那一侧不 trim ⇒ `' discount'` /
 * `'discount '` / `'\tdiscount\n'` 出现**两个互相抵消的结论**：留痕侧认为「这是已知
 * 状态」（所以 `statusUnknown` 不填、`warns=0`），判据侧认为「不是这三个值」（所以收成
 * `normal`、chip 不画）⇒ 症状是**活动徽标静默消失且全仓零日志**，正是本 PR 自己要修的
 * 那类形态（issue #101 最难查的一格）。
 *
 * 归一后：空白变体一律认成已知状态（chip 正常画），真正的新状态进 `unknown` 播诊断。
 */
function normalizeBillingStatus(raw: unknown): {
  readonly status: RaccoonModelMeta['status']
  readonly unknown?: string
} {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (text === '' || text === 'normal') return { status: 'normal' }
  if (text === 'discount' || text === 'limited_free') return { status: text }
  return { status: 'normal', unknown: text }
}

function readRaccoonPromotionInput(
  entry: Record<string, unknown>,
  status: RaccoonModelMeta['status'],
  statusUnknown: string | undefined,
  baseMultiplier: number,
  effectiveMultiplier: number,
  statusNote: string,
): RaccoonPromotionInput {
  const text = (value: unknown): string | undefined => {
    if (typeof value !== 'string') return undefined
    const trimmed = value.trim()
    return trimmed === '' ? undefined : trimmed
  }
  const finite = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) ? value : undefined
  const raw = entry.billing_discounts
  const unreadable = raw !== undefined && !Array.isArray(raw)
  const discounts: RaccoonDiscountInput[] = []
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) continue
      const record = item as Record<string, unknown>
      const name = text(record.name)
      const multiplier = finite(record.multiplier)
      if (name === undefined || multiplier === undefined) continue
      const startAt = text(record.start_at)
      const endAt = text(record.end_at)
      // ⚠️⚠️「没声明」与「声明了但读不出」必须分开（2026-11-18 对抗审计 P1-②）：
      // 把非字符串一律折成 `undefined`，会让「只有一端可读」的单边窗口逃过下游的
      // fail-closed，于是这条活动变成**永不结束** —— 实测 `end_at` 给 `null` / 数字
      // 时间戳 / `{}` 时，chip 到 2031 年照样画且零 warn。
      const startAtUnreadable = record.start_at !== undefined && startAt === undefined
      const endAtUnreadable = record.end_at !== undefined && endAt === undefined
      const dailyStart = text(record.daily_start)
      const dailyEnd = text(record.daily_end)
      discounts.push({
        name,
        multiplier,
        ...record.active === true ? { active: true } : record.active === false ? { active: false } : {},
        ...startAt === undefined ? {} : { startAt },
        ...endAt === undefined ? {} : { endAt },
        ...startAtUnreadable ? { startAtUnreadable: true as const } : {},
        ...endAtUnreadable ? { endAtUnreadable: true as const } : {},
        ...dailyStart === undefined ? {} : { dailyStart },
        ...dailyEnd === undefined ? {} : { dailyEnd },
      })
    }
  }
  // `statusUnknown` 由 `normalizeBillingStatus` 统一产出（**不在这里再判一遍白名单** ——
  // 两处判据会各带一种 trim 口径，正是空白变体静默消失的成因）。
  return {
    status,
    ...statusUnknown === undefined ? {} : { statusUnknown },
    ...Number.isFinite(baseMultiplier) ? { baseMultiplier } : {},
    ...Number.isFinite(effectiveMultiplier) ? { effectiveMultiplier } : {},
    ...statusNote === '' ? {} : { statusNote },
    ...Array.isArray(raw) ? { discounts } : {},
    ...unreadable ? { discountsUnreadable: true as const } : {},
  }
}

/** 把远端模型条目归一（含展示名）。 */
function normalizeRemoteModel(entry: Record<string, unknown>): RaccoonRemoteModel | undefined {
  const id = typeof entry.name === 'string' ? entry.name.trim() : ''
  if (id.length === 0) return undefined
  // 远端 visible 缺省视为可见（保守：不因字段缺失而隐藏模型）
  if (entry.visible === false) return undefined

  const params = typeof entry.params === 'object' && entry.params !== null
    ? entry.params as Record<string, unknown>
    : {}
  const description = typeof entry.description === 'string' && entry.description.length > 0
    ? entry.description
    : id
  const effective = typeof entry.billing_effective_multiplier === 'number'
    ? entry.billing_effective_multiplier
    : Number.NaN
  const base = typeof entry.billing_multiplier === 'number' ? entry.billing_multiplier : Number.NaN
  // 归一只有一处实现（`normalizeBillingStatus`）：判 `status` 与「未知状态留痕」必须同源。
  const billingStatus = normalizeBillingStatus(entry.billing_status)
  const status: RaccoonModelMeta['status'] = billingStatus.status
  const statusNote = typeof entry.billing_status_note === 'string' ? entry.billing_status_note : ''

  const meta: RaccoonModelMeta = {
    id,
    description,
    effectiveMultiplier: effective,
    baseMultiplier: base,
    status,
    statusNote,
  }

  const readPositiveInt = (value: unknown): number => {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0
  }

  return {
    id,
    name: raccoonDisplayName(meta),
    contextWindow: readPositiveInt(params.context_window ?? entry.context_window),
    maxTokens: readPositiveInt(params.max_tokens),
    // ⚠️ **不看 tags**：`vision` 是客户端「Raccoon-Auto 选模」的偏好标签，
    // 不是服务端能力契约（远端根本没有模态字段，已穷举证实）。判据是
    // 「**默认支持**，只禁 RACCOON_TEXT_ONLY_MODELS 里实测确认的纯文本模型」，
    // 理由与实测证据见 `raccoon-product.ts` 的注释。
    supportsImage: raccoonSupportsImage(id),
    // 计费活动的原料（未决候选），徽标在装配时刻现算 —— 见字段注释。
    promotion: readRaccoonPromotionInput(entry, status, billingStatus.unknown, base, effective, statusNote),
  }
}

/**
 * Raccoon Work 认证服务。
 *
 * 登录走**本地页承载**的三条路径（见 `raccoon-login-page.ts`）：**浏览器授权**
 * （默认 Tab；扫码确认页 `/login/mp` 自 2026-11-04 起全 404）、扫码、短信。
 * 续期走 `refresh_token` 轮换（与 Loomy 不同）。
 */
export class RaccoonAuth extends Service {
  /** 本实例所属的产品配置。 */
  readonly product: RaccoonProduct
  /** 本实例默认读写的凭据 ref 名称。 */
  readonly credentialRefName: string

  /** 最近一次续期失败的原因（供 `status()` 暴露给 UI）。 */
  private lastRefreshError: string | undefined

  constructor(ctx: Context, private readonly options: RaccoonAuthOptions = {}) {
    const product = options.product ?? RACCOON
    super(ctx, resolveServiceName(ctx, options.serviceName ?? `${product.id}Auth`))
    this.product = product
    this.credentialRefName = this.product.defaultCredentialRef
  }

  /** 注入的 fetch（测试用）；默认为全局 fetch。 */
  private get fetchImpl(): typeof fetch {
    return this.options.fetcher ?? fetch
  }

  /**
   * 启动登录（微信扫码 + 短信双路径）。
   *
   * 起本地服务器承载弹窗页，**立即返回 `loginUrl`** —— 与其余 provider 的
   * 「两步式」契约一致（`window.open` 只在用户手势窗口内有效，
   * 不能等流程跑完再返回）。
   */
  async startLogin(): Promise<StartedRaccoonLoginFlow> {
    return startRaccoonLoginFlow({
      product: this.product,
      ...this.options.fetcher === undefined ? {} : { fetcher: this.options.fetcher },
    })
  }

  /**
   * 把登录结果落盘成凭据。
   *
   * 与 `startLogin` 分开：流程编排（本地服务器 + 轮询 + 表单）在
   * `raccoon-login-page.ts` 里，本方法只负责「补全用户信息 + 写凭据 +
   * 静默领取一次性登录奖励」。
   */
  async persistLogin(
    credential: RaccoonCredential,
    flowOptions: { refName?: string } = {},
  ): Promise<RaccoonLoginResult> {
    const refName = flowOptions.refName ?? this.credentialRefName

    // 尽力补全用户信息（id / 昵称 / 身份 / 手机号）：失败不影响登录。
    let enriched: RaccoonCredential = credential
    if (
      credential.nickname === undefined
      || credential.user_id === undefined
      || credential.phone === undefined
    ) {
      const info = await fetchRaccoonUserInfo(this.product, credential, this.fetchImpl)
      enriched = {
        ...credential,
        ...info.userId !== undefined && credential.user_id === undefined ? { user_id: info.userId } : {},
        ...info.nickname !== undefined && credential.nickname === undefined ? { nickname: info.nickname } : {},
        ...info.officeIdentity !== undefined && credential.office_identity === undefined
          ? { office_identity: info.officeIdentity } : {},
        // ⚠️ 手机号专门为**多账号消歧**而存：远端的 `name` 是自动生成的默认名
        //（实测 `账号 A`；昵称已脱敏，原为真实账号），微信扫码不回传微信昵称，
        // 故多个账号会重名。
        ...info.phone !== undefined && credential.phone === undefined ? { phone: info.phone } : {},
      }
    }

    const ref = credentialRef(refName)
    await this.ctx.credentials.set(ref, JSON.stringify(enriched))
    this.lastRefreshError = undefined

    // 尽力领取**一次性**登录奖励（3000 分）。幂等：已领过返回 granted:false。
    // 失败不影响登录成功 —— 登录已经完成了，不能因为积分接口抖动而报错。
    try {
      await claimRaccoonLoginReward(this.product, enriched, this.fetchImpl)
    } catch (error) {
      this.ctx.logger?.warn?.(
        `[raccoon] 登录后领取登录奖励失败（不影响登录）：${error instanceof Error ? error.message : String(error)}`,
      )
    }

    return {
      access: JSON.stringify(enriched),
      expires: decodeJwtExpMs(enriched.access_token) ?? 0,
      ref,
      refreshable: isRaccoonRefreshable(enriched),
    }
  }

  /** 只读登录状态。 */
  async status(): Promise<RaccoonLoginStatus> {
    const credential = await this.resolveDefaultCredential()
    if (credential === undefined) return { configured: false, refreshable: false }
    const expiresAt = decodeJwtExpMs(credential.access_token)
    return {
      configured: true,
      source: this.credentialRefName,
      ...expiresAt === undefined ? {} : { expiresAt },
      refreshable: isRaccoonRefreshable(credential),
      ...this.lastRefreshError === undefined ? {} : { refreshError: this.lastRefreshError },
    }
  }

  /** 解析默认 ref 的凭据。 */
  private async resolveDefaultCredential(): Promise<RaccoonCredential | undefined> {
    try {
      const resolved = await this.ctx.credentials.resolve(credentialRef(this.credentialRefName))
      return resolved === undefined ? undefined : parseRaccoonCredential(resolved.value)
    } catch {
      return undefined
    }
  }

  /**
   * 续期默认单凭据。
   *
   * @throws {RefreshTokenExpiredError} refresh_token 失效（需重新登录）。
   */
  async refresh(): Promise<void> {
    const credential = await this.resolveDefaultCredential()
    if (credential === undefined) throw new RefreshTokenExpiredError('凭据未配置，请先登录')
    if (!isRaccoonRefreshable(credential)) {
      throw new RefreshTokenExpiredError('凭据缺少 refresh_token，请重新登录')
    }
    try {
      const next = await refreshRaccoonCredential(this.product, credential, this.fetchImpl)
      await this.ctx.credentials.set(credentialRef(this.credentialRefName), JSON.stringify(next))
      this.lastRefreshError = undefined
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.lastRefreshError = message
      if (message.includes('重新登录')) throw new RefreshTokenExpiredError(message)
      throw error
    }
  }

  /**
   * 续期**指定 ref**（RPC `account.refresh` / 定时器）。
   *
   * ⚠️ 只读写传入的 ref，**不碰**默认单凭据 ref —— 账号池里的是
   * `RACCOON_ACCOUNT_XXX`，用 `refresh()` 会刷错凭据。
   * ⚠️ **不触碰** `lastRefreshError`：那属于单凭据路径，
   * 被多账号操作污染会让 UI 显示错误的失效提示。
   *
   * ⚠️ **必须把新过期时间写回账号池**（真实缺陷，用户报障）：
   * 只更新凭据、不更新账号池，会让 Jet Hub 一直显示「已过期」——
   * 因为 UI 读的是账号池的 `expiresAt`，而它停留在续期前的旧值。
   * 实测该账号的 JWT `exp` 已是 15:09（有效），账号池却是 12:02（已过期），
   * **相差 3.1 小时**，UI 显示「已过期」但发消息完全正常。
   *
   * @param pool 账号池；提供时会把新 `expiresAt` / `refreshable` 写回。
   * @param accountId 账号 id。**调用方已知时请显式传入** ——
   *   否则只能按凭据内容反查（`findAccountIdByCredential` 遍历账号、
   *   逐个解析凭据比对，代价高且需要账号池具备凭据访问能力）。
   */
  async refreshAccountCredential(
    refName: string,
    pool?: AccountPool,
    accountId?: string,
  ): Promise<void> {
    const ref = credentialRef(refName)
    const resolved = await this.ctx.credentials.resolve(ref)
    if (!resolved) throw new Error('凭据未配置')
    const credential = parseRaccoonCredential(resolved.value)
    if (!credential) throw new Error('凭据解析失败')
    if (!isRaccoonRefreshable(credential)) {
      throw new RefreshTokenExpiredError('凭据缺少 refresh_token，请重新登录')
    }
    try {
      const next = await refreshRaccoonCredential(this.product, credential, this.fetchImpl)
      await this.ctx.credentials.set(ref, JSON.stringify(next))
      await syncAccountExpiry({
        pool,
        provider: this.product.id,
        credential: next,
        accessors: RACCOON_EXPIRY_ACCESSORS,
        accountId,
        tag: '[raccoon]',
        warn: (message) => this.ctx.logger?.warn?.(message),
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (message.includes('重新登录')) throw new RefreshTokenExpiredError(message)
      throw error
    }
  }

  /**
   * 说明：原先这里有一份私有的 `syncAccountExpiry`（把续期后的过期时间写回
   * 账号池，失败只记日志不上抛）。它已被抽到 `src/expiry-sync.ts` 成为九个
   * provider 共用的实现 —— 三条硬规矩（失败不反噬、优先用调用方的 accountId、
   * 反查要传**凭据内容**而非 ref 名）都随之外移并记在那份文件的注释里。
   */

  /**
   * 批量续期本产品的账号。
   *
   * ⚠️ **只按 `refreshable` 过滤，不看 `enabled`**：停用只影响账号池的
   * 自动选号，与「凭据是否需要保持新鲜」无关。早期按 `enabled` 过滤导致
   * 两个停用账号的 refresh_token 在停用期间被放到失效（真实缺陷，见 AGENTS.md）。
   *
   * 单账号失败不影响其他账号（且**必须留日志**：曾完全静默的实现
   * 让「续期永远失败但 UI 显示可续期」无法排查）。
   */
  async refreshAll(pool: AccountPool): Promise<void> {
    const accounts = await pool.listAccounts(this.product.id)
    for (const entry of accounts) {
      // ⚠️ 判据只看 refreshable
      if (!entry.refreshable) continue

      const resolved = await this.ctx.credentials.resolve(credentialRef(entry.credentialRef))
      if (!resolved) continue
      const credential = parseRaccoonCredential(resolved.value)
      if (credential === undefined) continue

      // ⚠️ **凭据仍在有效期内时也要校正账号池的 `expiresAt`**（真实缺陷的完整修法）：
      //
      // 早期版本续期后不回写账号池，于是账号池停留在旧值（已过期），
      // 而 UI 读的正是账号池 → 一直显示「已过期」但功能完全正常。
      // 修复「续期时回写」之后，**存量账号**仍然是坏的：它们的凭据
      // 早已续期成功（JWT exp 在未来），故这里的判据为 false、
      // 这条 `continue` 会**永远跳过它们** —— 账号池的值再也无人更正。
      //
      // 故这里主动比对：凭据的过期时间与账号池记录**不一致**时以凭据为准回写。
      // 判据用「不一致」而不是「账号池已过期」：后者会漏掉「账号池值偏小但
      // 尚未过期」的情形（同样会让 UI 显示错误的剩余时间）。
      //
      /**
       * ⚠️⚠️ **判据从「已过期才刷」改成「按剩余寿命比例提前刷」**（GitHub issue #219）。
       *
       * 旧注释断言「raccoon 的 access_token 寿命约 3 小时」—— **实测是 720h（30 天）**，
       * 且 `access_token` 与 `refresh_token` 的 `iat`/`exp` **完全一致、同时到期**。
       * 于是「已过期才刷」在结构上**永远赶不上**：
       * 30 天里恒 false（一次都没刷过）→ 到期那一刻才刷 → refresh 同时过期 → `401 / 200003`
       * ⇒ 用户侧「用满 30 天必然要重登」，且无任何提前报错。
       *
       * 现判据见 `shouldRefreshRaccoon`：`now >= exp - 寿命 × 20%`
       * （720h ⇒ 提前约 6 天），并夹在上下限之间。
       */
      if (!shouldRefreshRaccoon(credential)) {
        const actual = raccoonCredentialExpiresAtMs(credential)
        // 容忍 1 秒误差（毫秒时间戳来自 JWT 的秒级 exp，换算后可能有舍入）
        if (actual !== undefined && Math.abs((entry.expiresAt ?? 0) - actual) > 1000) {
          try {
            await pool.updateAccount(entry.id, { expiresAt: actual })
            this.ctx.logger?.info?.(
              `[raccoon] 已校正账号 ${entry.id} 的有效期显示`
              + `（账号池 ${entry.expiresAt === undefined ? '无' : new Date(entry.expiresAt).toISOString()}`
              + ` → ${new Date(actual).toISOString()}）`,
            )
          } catch (error) {
            this.ctx.logger?.warn?.(
              `[raccoon] 校正账号 ${entry.id} 的有效期失败（不影响使用）：`
              + `${error instanceof Error ? error.message : String(error)}`,
            )
          }
        }
        continue
      }

      try {
        // ⚠️ 必须传 `pool` + `entry.id`：否则续期后不回写 `expiresAt`，
        // UI 会一直显示「已过期」（真实缺陷，见方法注释）。
        await this.refreshAccountCredential(entry.credentialRef, pool, entry.id)
      } catch (error) {
        if (error instanceof RefreshTokenExpiredError) {
          this.ctx.logger?.warn?.(`[raccoon] 账号 ${entry.id} 的 refresh_token 已失效，需重新登录`)
        } else {
          this.ctx.logger?.warn?.(
            `[raccoon] 账号 ${entry.id} 续期失败：${error instanceof Error ? error.message : String(error)}`,
          )
        }
      }
    }
  }

  /** 登出：清除默认单凭据。 */
  async logout(): Promise<void> {
    await this.ctx.credentials.unset(credentialRef(this.credentialRefName))
    this.lastRefreshError = undefined
  }

  /**
   * 拉取远端模型目录。
   *
   * ⚠️ 失败时返回**空数组**：适配器据此回退兜底表。
   * 让模型目录失败不抛错，是为了不让整个 provider 在模型选择器里报错。
   */
  async fetchModels(pool?: AccountPool): Promise<RaccoonRemoteModel[]> {
    const credential = await this.resolveForFetchModels(pool)
    if (credential === undefined) return []

    // ★ IAM 业务会话确认（issue #147）：不确认 ⇒ model_catalog 回 200901 ⇒
    //   模型目录恒空 ⇒ 用户选不到模型。忽略返回值（尽力前置）。
    await ensureRaccoonSessionConfirmed(this.product, credential, this.fetchImpl)
    try {
      const response = await this.fetchImpl(
        `${this.product.apiBase}${this.product.llmApiPrefix}/model_catalog`,
        {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${credential.access_token}`,
            'X-Org-Code': credential.office_identity ?? '',
            'X-Raccoon-Language': 'zh',
          },
          signal: AbortSignal.timeout(20_000),
        },
      )
      if (!response.ok) return []
      const payload = await response.json() as unknown
      return parseRaccoonModelCatalog(payload)
    } catch {
      return []
    }
  }

  /** 取一个可用凭据（先账号池，再默认 ref）。 */
  private async resolveForFetchModels(pool?: AccountPool): Promise<RaccoonCredential | undefined> {
    if (pool !== undefined) {
      try {
        // ⚠️ 返回类型是 `| null`（不是 undefined）—— 判空必须用 `!= null` 或显式 null。
        const available = await pool.getAvailableAccount<RaccoonCredential>(this.product.id, '')
        if (available !== null && available !== undefined) {
          const credential = available.credential
          if (typeof credential?.access_token === 'string') return credential
        }
      } catch {
        // 落到默认 ref
      }
    }
    return this.resolveDefaultCredential()
  }

  /** 查询积分余额（供 Jet Hub 账号卡片）。 */
  async fetchCreditBalance(credential: RaccoonCredential): Promise<CreditBalance | null> {
    return fetchRaccoonCreditBalance(this.product, credential, this.fetchImpl)
  }

  /** 领取一次性登录奖励。 */
  async claimLoginReward(credential: RaccoonCredential): Promise<ClaimOutcome> {
    return claimRaccoonLoginReward(this.product, credential, this.fetchImpl)
  }

  /**
   * 每日签到（办公端 `setting_info` 结算触发器 + 余额差核对）。
   *
   * ⚠️ 走实例方法而不是让 `provider-credits` 直接调自由函数：这样注入的
   * `fetchImpl`（测试替身 / 代理）不会被绕过，与余额查询同一条口径。
   */
  async claimDailyCheckin(credential: RaccoonCredential): Promise<ClaimOutcome> {
    return claimRaccoonDailyCheckin(this.product, credential, this.fetchImpl)
  }

  /** 查询一次性登录奖励是否已领。 */
  async fetchOnboardingStatus(
    credential: RaccoonCredential,
  ): Promise<{ claimed: boolean; points: number }> {
    return fetchRaccoonOnboardingStatus(this.product, credential, this.fetchImpl)
  }

  /**
   * 一次性修复**老账号**的昵称与凭据字段（启动时调用）。
   *
   * ## 为什么需要它
   *
   * 早期实现有两处不足，导致**已登录的账号不会自动更正**：
   *
   * 1. 账号昵称直接用了服务端的 `name`（实测 `账号 A`，昵称已脱敏、原为真实账号
   *    —— 它是服务端
   *    **自动生成的默认名**，注册第二个账号时会重名、无法区分）；
   * 2. 凭据里**没有存 `phone`**（后来才发现 `user_info.phone` 可用于消歧）。
   *
   * 光改代码只影响**新登录**的账号，老账号的昵称/凭据仍是旧值。
   * 故这里主动补一次：读凭据 → 缺 `phone` 就拉一次 `user_info` 补上 →
   * 用 `buildRaccoonNickname` 重算昵称并写回账号池。
   *
   * ## 语义约束
   *
   * - **幂等**：昵称已是目标形态时不写（避免每次启动都落盘）。
   * - **失败不阻塞启动**：单个账号失败只记日志，抛错由调用方 catch。
   * - **不发写请求**：只调只读的 `user_info`，不碰积分领取端点。
   * - `buildNickname` 由调用方注入（它依赖 `jet-hub-rpc` 里的纯函数，
   *   而那个模块依赖本模块 —— 注入避免循环依赖）。
   *
   * @returns 被修复的账号 id 列表（供日志）。
   */
  async repairAccountNicknames(
    pool: import('./account-pool.js').AccountPool,
    buildNickname: (
      credential: Pick<RaccoonCredential, 'nickname' | 'phone' | 'user_id'>,
      fallbackId: string,
    ) => string,
  ): Promise<string[]> {
    const repaired: string[] = []
    let entries: Awaited<ReturnType<typeof pool.listAccounts>>
    try {
      entries = await pool.listAccounts(this.product.id)
    } catch {
      return repaired
    }

    for (const entry of entries) {
      try {
        const ref = credentialRef(entry.credentialRef)
        const resolved = await this.ctx.credentials.resolve(ref)
        if (!resolved) continue
        const credential = parseRaccoonCredential(resolved.value)
        if (credential === undefined) continue

        // 缺 phone（或 user_id/nickname）时补一次 user_info（只读）。
        let next = credential
        if (credential.phone === undefined || credential.user_id === undefined) {
          const info = await fetchRaccoonUserInfo(this.product, credential, this.fetchImpl)
          const patched: RaccoonCredential = {
            ...credential,
            ...info.phone !== undefined && credential.phone === undefined ? { phone: info.phone } : {},
            ...info.userId !== undefined && credential.user_id === undefined ? { user_id: info.userId } : {},
            ...info.nickname !== undefined && credential.nickname === undefined
              ? { nickname: info.nickname } : {},
            ...info.officeIdentity !== undefined && credential.office_identity === undefined
              ? { office_identity: info.officeIdentity } : {},
          }
          const changed = JSON.stringify(patched) !== JSON.stringify(credential)
          if (changed) {
            await this.ctx.credentials.set(ref, JSON.stringify(patched))
            next = patched
          }
        }

        const target = buildNickname(next, entry.id)
        // ⚠️ 只在**确实变化**时写账号池：否则每次启动都落盘一次
        //（`updateAccount` 是整体 replace，会触发一次文档写）。
        if (target !== entry.nickname) {
          await pool.updateAccount(entry.id, { nickname: target })
          repaired.push(entry.id)
        }
      } catch (error) {
        this.ctx.logger?.warn?.(
          `[raccoon] 修复账号 ${entry.id} 的昵称失败（不影响使用）：`
          + `${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
    return repaired
  }
}

/**
 * 解析 `GET /model_catalog` 响应。
 *
 * 只取 `categories[].type === 'chat'` 的那个分类（实测只有一个），
 * 过滤 `visible === false`，并用 `raccoonDisplayName` 生成含倍率的展示名。
 */
export function parseRaccoonModelCatalog(payload: unknown): RaccoonRemoteModel[] {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return []
  const root = payload as Record<string, unknown>
  if (root.code !== 0) return []
  const data = typeof root.data === 'object' && root.data !== null && !Array.isArray(root.data)
    ? root.data as Record<string, unknown>
    : undefined
  if (data === undefined) return []

  const categories = Array.isArray(data.categories) ? data.categories : []
  const chat = categories.find((c) => {
    return typeof c === 'object' && c !== null && !Array.isArray(c)
      && (c as Record<string, unknown>).type === 'chat'
  })
  if (chat === undefined) return []

  const models = Array.isArray((chat as Record<string, unknown>).models)
    ? (chat as Record<string, unknown>).models as unknown[]
    : []

  const seen = new Set<string>()
  const out: RaccoonRemoteModel[] = []
  for (const raw of models) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue
    const model = normalizeRemoteModel(raw as Record<string, unknown>)
    if (model === undefined || seen.has(model.id)) continue
    seen.add(model.id)
    out.push(model)
  }
  return out
}
