/**
 * TeleAgent 积分余额与每日签到。
 *
 * ## 端点（实测 2026-12 本机账号）
 *
 * | 端点 | 返回 |
 * |---|---|
 * | `GET /user/portal/companyStore/userCenter` | `data.current_points_balance`（**字符串**，如 `"16034.51"`）、`data.plan_display_name` |
 * | `GET /user/portal/companyStore/v2/checkDayTask` | `data.daily_task.{claimed_today,daily_claimable_points,total_claim_days,total_claimed_points,button_text,visible}`、`data.activity.activity_title` |
 * | `GET /user/portal/companyStore/checkTask?type=daily_login` | 领取（无文档化响应，领取后重新查状态为准） |
 *
 * ## 口径
 *
 * - 余额缺失 ⇒ 返回 `balance: null` + 原因，**绝不写成 0**（0 是「已用光」）；
 * - 签到状态字段与共享 `CheckinStatus` 同构映射：`claimed_today` → `todayCheckedIn`、
 *   `daily_claimable_points` → `dailyCredit`、`total_claim_days` → `streakDays`、
 *   `total_claimed_points` → `totalCredits`；
 * - 上游没有逐包到期时间 ⇒ `packages: []`，临期折算走「有余额即 NEVER」；
 * - 领取本身先查状态：今日已领直接回 `already-claimed`（不重复打领取接口）。
 *
 * @module teleagent-credits
 */

import type { CheckinStatus, ClaimOutcome, CreditBalance, CreditPackage } from './credits.js'
import { TELEAGENT } from './teleagent-product.js'
import {
  fetchTeleagentJson,
  TeleagentRequestError,
  type TeleagentCredential,
  type TeleagentFetchOptions,
} from './teleagent.js'
import {
  recordTeleagentAccountConcurrency,
  resolveTeleagentMaxConcurrency,
} from './teleagent-traffic-guard.js'

/** 余额结果（与 `ProviderBalanceDetail` 结构兼容）。 */
export interface TeleagentBalanceDetail {
  balance: CreditBalance | null
  error?: string
  extra?: { accountTier?: { label: string; title: string } }
  maxConcurrentTasks?: number
}

/** 签到面板的归一读数。 */
export interface TeleagentCheckinPanel {
  claimed: boolean
  dailyClaimablePoints: number
  totalClaimDays: number
  totalClaimedPoints: number
  buttonText: string
  activityTitle: string
  /** `daily_task` 是否存在且可见（false ⇒ 当前没有可参与的签到活动）。 */
  visible: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function looseNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  const n = Number(trimmed)
  return Number.isFinite(n) ? n : undefined
}

function looseBoolean(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value === 1 ? true : value === 0 ? false : undefined
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase()
    if (v === 'true' || v === '1') return true
    if (v === 'false' || v === '0') return false
  }
  return undefined
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function roundCredits(value: number): number {
  return Math.round(value * 100) / 100
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 查积分余额（带原因版本）。
 *
 * 余额字段是字符串且可能带小数；缺失或非数字时回 `balance: null` + 原因。
 */
export async function fetchTeleagentBalanceDetailed(
  credential: TeleagentCredential,
  options: TeleagentFetchOptions = {},
): Promise<TeleagentBalanceDetail> {
  try {
    const { data } = await fetchTeleagentJson(credential, TELEAGENT.balancePath, options)
    const record = isRecord(data) ? data : {}
    const raw = looseNumber(
      record.current_points_balance ?? record.currentPointsBalance ?? record.points_balance
        ?? record.balance ?? record.credit ?? record.remaining ?? record.points,
    )
    if (raw === undefined) {
      return {
        balance: null,
        error: 'TeleAgent 未返回积分余额字段（接口可能已变更）—— 这不等于余额为 0，请在官方客户端核对',
      }
    }
    const plan = nonEmptyString(record.plan_display_name)
    const total = roundCredits(raw)
    const maxConcurrentTasks = resolveTeleagentMaxConcurrency(record)
    if (maxConcurrentTasks !== undefined) {
      recordTeleagentAccountConcurrency(credential, maxConcurrentTasks)
    }
    /**
     * ⚠️⚠️ **必须合成一个包**（GitHub #348 双审 P0，2026-12-30）。
     *
     * `teleagentExpiry` 经 `sharedPackageExpiry` 折算，而后者只看 `balance.packages` 里
     * `active && remaining > 0` 的项 —— 这里原来给 `packages: []` ⇒ **恒判 `UNUSABLE`** ⇒
     * `rankCandidates` 把它过滤掉 ⇒ TeleAgent **永远进不了聚合候选**（`AGGREGATE_CHANNELS` /
     * `WIRED_EXPIRY_PROVIDERS` 全白登记，「有余额即 NEVER」是假话）。
     *
     * 上游只给一个积分标量（`current_points_balance`），没有初始总额 ⇒ `totalKnown: false`
     * （面板不并列显示，见 `CreditPackage.totalKnown` 的说明）；`ending` 类字段一律空串。
     * 余额 >0 才有包（0 或负数 ⇒ 没有可用包 ⇒ `UNUSABLE`，与其它家同格）。
     */
    const packages: CreditPackage[] = total > 0
      ? [{
          name: plan ?? 'TeleAgent 积分',
          unit: 'credit',
          remaining: total,
          total,
          totalKnown: false,
          used: 0,
          active: true,
          cycleStartTime: '',
          cycleEndTime: '',
          expiredTime: '',
        }]
      : []
    const balance: CreditBalance = {
      total,
      packages,
      expiredTotal: 0,
    }
    return plan === undefined
      ? {
          balance,
          ...(maxConcurrentTasks === undefined ? {} : { maxConcurrentTasks }),
        }
      : {
          balance,
          extra: { accountTier: { label: plan, title: plan } },
          ...(maxConcurrentTasks === undefined ? {} : { maxConcurrentTasks }),
        }
  } catch (error) {
    return { balance: null, error: errorMessage(error) }
  }
}

/**
 * 只读余额原语（供临期折算 `teleagentExpiry` 使用）。
 * 失败返回 `null`（不伪装成 0）。
 */
export async function fetchTeleagentCreditBalance(
  credential: TeleagentCredential,
  options: TeleagentFetchOptions = {},
): Promise<CreditBalance | null> {
  const result = await fetchTeleagentBalanceDetailed(credential, options)
  return result.balance
}

/** 查签到面板原始读数（失败会抛 `TeleagentRequestError`）。 */
export async function fetchTeleagentCheckinPanel(
  credential: TeleagentCredential,
  options: TeleagentFetchOptions = {},
): Promise<TeleagentCheckinPanel> {
  const { data } = await fetchTeleagentJson(credential, TELEAGENT.dayTaskPath, options)
  const record = isRecord(data) ? data : {}
  const task = isRecord(record.daily_task) ? record.daily_task : undefined
  const activity = isRecord(record.activity) ? record.activity : {}
  return {
    claimed: looseBoolean(task?.claimed_today) ?? false,
    dailyClaimablePoints: looseNumber(task?.daily_claimable_points) ?? 0,
    totalClaimDays: looseNumber(task?.total_claim_days) ?? 0,
    totalClaimedPoints: looseNumber(task?.total_claimed_points) ?? 0,
    buttonText: nonEmptyString(task?.button_text) ?? '',
    activityTitle: nonEmptyString(activity.activity_title) ?? '',
    visible: task !== undefined && looseBoolean(task.visible) !== false,
  }
}

/** 签到状态（映射到共享 `CheckinStatus`）。 */
export async function fetchTeleagentCheckinStatus(
  credential: TeleagentCredential,
  options: TeleagentFetchOptions = {},
): Promise<CheckinStatus | null> {
  const panel = await fetchTeleagentCheckinPanel(credential, options)
  return {
    active: panel.visible,
    todayCheckedIn: panel.claimed,
    /**
     * ⚠️ **上游只给 `total_claim_days`（累计签到天数），没有「连续天数」**（GitHub #348 双审 P3）。
     * 把累计塞进「连续 N 天」是编造读数 —— 照 `codely-credits.ts` 的先例（`check_in_count` 同样
     * 是累计）刻意给 0。
     */
    streakDays: 0,
    dailyCredit: panel.dailyClaimablePoints,
    todayCredit: panel.claimed ? panel.dailyClaimablePoints : 0,
    isStreakDay: false,
    totalCredits: panel.totalClaimedPoints,
    checkinDates: [],
    activityName: panel.activityTitle,
    themeName: '',
    endTime: '',
  }
}

function failed(error: unknown): ClaimOutcome {
  const code = error instanceof TeleagentRequestError && typeof error.code === 'number'
    ? error.code
    : error instanceof TeleagentRequestError && typeof error.status === 'number'
      ? error.status
      : -1
  return { kind: 'failed', code, message: errorMessage(error) }
}

/**
 * 领取每日签到积分。
 *
 * 流程：先查签到状态（已领 ⇒ `already-claimed`，无活动 ⇒ `inactive`）→
 * `GET checkTask?type=daily_login` → 再查状态确认。上游领取接口的响应没有
 * 文档化成功字段，故**以重新查询到的 `claimed_today` 为权威判据**。
 */
export async function claimTeleagentDaily(
  credential: TeleagentCredential,
  options: TeleagentFetchOptions = {},
): Promise<ClaimOutcome> {
  let before: TeleagentCheckinPanel
  try {
    before = await fetchTeleagentCheckinPanel(credential, options)
  } catch (error) {
    return failed(error)
  }
  if (before.claimed) {
    return {
      kind: 'already-claimed',
      message: before.buttonText === '' ? '今日已领取 TeleAgent 每日签到积分' : `今日已领取（${before.buttonText}）`,
    }
  }
  if (!before.visible) {
    return { kind: 'inactive', message: 'TeleAgent 当前没有可领取的每日签到活动' }
  }
  try {
    await fetchTeleagentJson(
      credential,
      `${TELEAGENT.checkTaskPath}?type=${TELEAGENT.dailyLoginType}`,
      { ...options, method: 'GET' },
    )
  } catch (error) {
    return failed(error)
  }
  let after: TeleagentCheckinPanel
  try {
    after = await fetchTeleagentCheckinPanel(credential, options)
  } catch {
    // 领取请求本身已返回成功，只是回查失败：如实视为已领取，不诱导用户重复点。
    return {
      kind: 'claimed',
      credit: before.dailyClaimablePoints,
      streakDays: 0, // ⚠️ 同上：没有连续天数可报；更不得把累计 +1 编成「连续」
      isStreakDay: false,
    }
  }
  if (!after.claimed) {
    return {
      kind: 'failed',
      code: -1,
      message: 'TeleAgent 领取接口已返回，但今日签到状态仍显示未领取，请稍后刷新状态再试',
    }
  }
  const credit = after.dailyClaimablePoints > 0 ? after.dailyClaimablePoints : before.dailyClaimablePoints
  return {
    kind: 'claimed',
    credit,
    streakDays: 0,
    isStreakDay: false,
  }
}
