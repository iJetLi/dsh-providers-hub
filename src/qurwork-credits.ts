/**
 * QuWork 积分余额（`GET /api/user/self`，`llm.rrzu.com` 域）。
 *
 * ## 口径
 *
 * 上游 `data.points_entitlement`：
 *
 * ```json
 * { "total_points": "107.58", "limited_points": "0.00",
 *   "permanent_points": "107.58", "active_subscription": null }
 * ```
 *
 * - `permanent_points`：长期积分（不会过期）
 * - `limited_points`：限时积分（上游**不给**到期时刻 ⇒ `expiryUnknown`）
 * - `active_subscription`：订阅积分池（带 `remaining_points` / `expires_at`）
 *
 * ⚠️ 三者都只有「当前值」、没有初始总额 ⇒ `totalKnown: false`，
 * 面板不得显示成 `98/98`（本仓库 2026-11-05 的同型报障）。
 *
 * ## access_token 过期怎么办
 *
 * 401 时用旧 access_token 打 `/api/user/refresh` 换新（`{token, expire}`），
 * 更新凭据后重试一次；成功后经 `call.persistCredential` 落盘。**这不影响模型
 * 推理**：`llm_token` 是另一份长期材料，即使积分查不到，对话照常可用。
 *
 * @module src/qurwork-credits.ts
 */

import { getChannelFetcher } from './channel-http-client.js'
import type { CreditBalance, CreditPackage } from './credits.js'
import type { ProviderBalanceDetail, ProviderCallContext } from './provider-runtime.js'
import { QURWORK, type QurworkProduct } from './qurwork-product.js'
import {
  parseQurworkCredential,
  parseQurworkSelf,
  qurworkRefreshUrl,
  qurworkSelfUrl,
  type QurworkCredential,
} from './qurwork.js'

/**
 * 积分查询请求超时（毫秒），与 `credits.ts` 的签到请求**同口径**（30s）。
 *
 * ⚠️ 两个请求（`/api/user/self` 与 `/api/user/refresh`）都必须带它：原先只有
 * `await fetcher(...)` + `response.text()`，上游静默时会被 undici 默认的 ~300s
 * 连接超时拖住；而 `refreshAccessToken` 在第一次超时之后再打一次 ⇒ 极端情况下
 * 一次积分查询可拖 5–10 分钟，面板一直转圈。
 */
export const QURWORK_REQUEST_TIMEOUT_MS = 30_000

/** 可注入依赖（单测禁用真实网络）。 */
export interface QurworkCreditsDeps {
  readonly fetcher?: typeof fetch
  readonly product?: QurworkProduct
  /** 请求超时（毫秒）；缺省 {@link QURWORK_REQUEST_TIMEOUT_MS}（单测注入小值）。 */
  readonly requestTimeoutMs?: number
}

/** 上游带状态码的错误。 */
class QurworkBalanceError extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.name = 'QurworkBalanceError'
    this.status = status
  }
}

function readNumeric(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value.trim())
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

function roundCredits(value: number): number {
  return Math.round(value * 100) / 100
}

/** 组装 `CreditBalance`（导出便于单测）。 */
export function buildQurworkBalance(self: ReturnType<typeof parseQurworkSelf>): CreditBalance | null {
  if (self === undefined) return null
  // ⚠️ 没有任何积分字段 ⇒ 「上游没给」而不是「余额为 0」：0 是「已用光」的语义。
  if (
    self.totalPoints === undefined
    && self.permanentPoints === undefined
    && self.limitedPoints === undefined
    && self.subscription === undefined
  ) {
    return null
  }
  const permanent = self.permanentPoints ?? 0
  const limited = self.limitedPoints ?? 0
  const subscription = self.subscription
  const subscriptionRemaining = subscription?.remainingPoints ?? 0
  const total = self.totalPoints ?? (permanent + limited + subscriptionRemaining)
  const packages: CreditPackage[] = []
  const pushPackage = (pkg: CreditPackage): void => {
    if (pkg.remaining <= 0) return
    packages.push(pkg)
  }
  if (subscription !== undefined && subscriptionRemaining > 0) {
    const expiresAt = subscription.expiresAt !== undefined ? Date.parse(subscription.expiresAt) : Number.NaN
    const hasExpiry = Number.isFinite(expiresAt) && expiresAt > 0
    pushPackage({
      name: subscription.planName !== undefined ? `QuWork ${subscription.planName}` : 'QuWork 订阅积分',
      unit: '积分',
      remaining: roundCredits(subscriptionRemaining),
      total: roundCredits(subscription.totalPoints ?? subscriptionRemaining),
      totalKnown: subscription.totalPoints !== undefined,
      used: roundCredits(subscription.usedPoints ?? 0),
      active: true,
      cycleStartTime: '',
      cycleEndTime: subscription.expiresAt ?? '',
      expiredTime: subscription.expiresAt ?? '',
      ...hasExpiry ? { deductionEndTime: expiresAt } : { expiryUnknown: true },
    })
  }
  if (permanent > 0) {
    pushPackage({
      name: '永久积分',
      unit: '积分',
      remaining: roundCredits(permanent),
      total: roundCredits(permanent),
      totalKnown: false,
      used: 0,
      active: true,
      cycleStartTime: '',
      cycleEndTime: '',
      expiredTime: '',
    })
  }
  if (limited > 0) {
    pushPackage({
      name: '限时积分',
      unit: '积分',
      remaining: roundCredits(limited),
      total: roundCredits(limited),
      totalKnown: false,
      used: 0,
      active: true,
      cycleStartTime: '',
      cycleEndTime: '',
      expiredTime: '',
      // ⚠️ 上游只给聚合标量、不给到期时刻：标「到期未知」，绝不编日期。
      expiryUnknown: true,
    })
  }
  // 订阅池与两个标量桶可能重叠：差额作为「其他积分」补足，保证 sum(remaining) === total。
  const sum = packages.reduce((acc, pkg) => acc + pkg.remaining, 0)
  const residual = roundCredits(total - sum)
  if (residual > 0.01) {
    packages.push({
      name: '其他积分',
      unit: '积分',
      remaining: residual,
      total: residual,
      totalKnown: false,
      used: 0,
      active: true,
      cycleStartTime: '',
      cycleEndTime: '',
      expiredTime: '',
      expiryUnknown: true,
    })
  }
  return { total: roundCredits(total), packages, expiredTotal: 0 }
}

async function readJson(
  url: string,
  init: RequestInit,
  fetcher: typeof fetch,
  timeoutMs: number,
): Promise<{ status: number, json: unknown, text: string }> {
  // ⚠️ 超时必须自己持有（`AbortSignal.timeout` 的返回值即可），不要指望
  //    undici 的默认连接超时 —— 它按 ~300s 计，对面板是不可接受的。
  const response = await fetcher(url, {
    ...init,
    signal: init.signal ?? AbortSignal.timeout(timeoutMs),
  })
  const text = await response.text().catch(() => '')
  let json: unknown
  try {
    json = text.length > 0 ? JSON.parse(text) : undefined
  } catch {
    json = undefined
  }
  return { status: response.status, json, text }
}

/** 刷新 access_token；失败返回 `undefined`（不抛，由调用方给用户文案）。 */
async function refreshAccessToken(
  credential: QurworkCredential,
  product: QurworkProduct,
  fetcher: typeof fetch,
  timeoutMs: number,
): Promise<QurworkCredential | undefined> {
  if (credential.access_token === undefined) return undefined
  try {
    const result = await readJson(qurworkRefreshUrl(product), {
      method: 'GET',
      headers: { Authorization: `Bearer ${credential.access_token}` },
    }, fetcher, timeoutMs)
    if (result.status !== 200) return undefined
    const data = (result.json as { data?: unknown } | null)?.data
    if (typeof data !== 'object' || data === null) return undefined
    const record = data as Record<string, unknown>
    if (typeof record.token !== 'string' || record.token.length === 0) return undefined
    const expire = readNumeric(record.expire)
    return {
      ...credential,
      access_token: record.token,
      ...expire === undefined ? {} : { access_expires_at: expire * 1000 },
    }
  } catch {
    return undefined
  }
}

/**
 * 查询 QuWork 积分（带失败原因）。
 *
 * `credential` 是凭据 JSON 或已解析对象；`call.accountId` / `call.accountPool`
 * 用于把刷新后的 access_token 写回**同一个账号**的 ref。
 */
export async function fetchQurworkBalanceDetailed(
  credential: unknown,
  call: ProviderCallContext,
  deps: QurworkCreditsDeps = {},
): Promise<ProviderBalanceDetail> {
  const product = deps.product ?? QURWORK
  const timeoutMs = deps.requestTimeoutMs ?? QURWORK_REQUEST_TIMEOUT_MS
  const fetcher = deps.fetcher
    ?? getChannelFetcher(product.id, call.accountId ?? '')
  const parsed = typeof credential === 'string'
    ? parseQurworkCredential(credential)
    : parseQurworkCredential(JSON.stringify(credential ?? {}))
  if (parsed === undefined) {
    return { balance: null, error: '凭据不可用或不是合法的 QuWork 凭据' }
  }
  if (parsed.access_token === undefined) {
    return {
      balance: null,
      error: '缺少网页登录态（access_token），无法查询积分；请重新登录 QuWork 账号',
    }
  }
  let current = parsed
  const requestSelf = async (): Promise<{ status: number, json: unknown, text: string }> =>
    await readJson(qurworkSelfUrl(product), {
      headers: { Authorization: `Bearer ${current.access_token ?? ''}` },
    }, fetcher, timeoutMs)
  try {
    let result = await requestSelf()
    if (result.status === 401) {
      const refreshed = await refreshAccessToken(current, product, fetcher, timeoutMs)
      if (refreshed === undefined) {
        return { balance: null, error: '网页登录态已过期，请重新登录 QuWork 账号以刷新积分' }
      }
      current = refreshed
      const refName = call.accountId === undefined
        ? undefined
        : call.accountPool.listAccountsByProvider(product.id)
            .find((entry) => entry.id === call.accountId)?.credentialRef
      if (refName !== undefined && call.persistCredential !== undefined) {
        try {
          await call.persistCredential(refName, JSON.stringify(current))
        } catch {
          // 落盘失败不影响本次读数；下次再刷一次即可。
        }
      }
      result = await requestSelf()
    }
    if (result.status !== 200) {
      throw new QurworkBalanceError(`账号接口 HTTP ${result.status} ${result.text.slice(0, 200)}`, result.status)
    }
    const self = parseQurworkSelf(result.json)
    if (self === undefined) return { balance: null, error: '积分查询失败（上游未返回 user 数据）' }
    const balance = buildQurworkBalance(self)
    if (balance === null) return { balance: null, error: '积分查询失败（上游未返回积分字段）' }
    return { balance }
  } catch (error) {
    const status = error instanceof QurworkBalanceError ? error.status : 0
    if (status === 401 || status === 403) {
      return { balance: null, error: '网页登录态已失效，请重新登录 QuWork 账号' }
    }
    return {
      balance: null,
      error: `积分查询失败：${error instanceof Error ? error.message : String(error)}`,
    }
  }
}
