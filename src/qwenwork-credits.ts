/**
 * QwenWork 三档积分与精确钱包到期建模。
 *
 * 主接口 `GET /api/v1/adapter/user/wallets` 给出三档汇总（`daily_credits` /
 * `monthly_credits` / `longterm_credits` 的 `total_balance`）以及逐钱包明细
 * `active_wallets.wallets[]`（含精确 `balance` 与 `valid_to`）。
 *
 * - 逐钱包明细完整、非分页截断、到期时刻齐全且有效金额之和与三档之和在容差内时，
 *   且有效余额之和与三档之和在浮点噪声容差内对账一致时，才用明细生成带精确
 *   用明细生成带精确 `deductionEndTime` 的包分布（`total` 取明细之和 `activeSum`）；
 *   否则回退三档虚拟包、`total` 取三档之和（两种路径均满足守恒不变量）。
 * - 上游只给当前余额、不给初始总额 ⇒ 所有包一律 `totalKnown: false`。
 * - 辅助接口 `account-context` 仅用于取月度刷新日与企业身份，失败静默降级；
 *   企业配额探测在同一异步分支内尾随发起（短超时），与主接口并发，不串行多等。
 *
 * @module src/qwenwork-credits.ts
 */

import { getChannelFetcher } from './channel-http-client.js'
import type { CreditBalance, CreditPackage } from './credits.js'

/** 与上游 QWENWORK 产品对象结构化兼容的最小接口（避免依赖并行模块）。 */
export interface QwenworkCreditsProductLike {
  readonly id: string
  readonly origin: string
  readonly gatewayBaseUrl: string
  readonly userAgent: string
}

/** 与上游 QwenworkCredential 结构化兼容的最小接口。 */
export interface QwenworkTokenCredentialLike {
  readonly access_token: string
}

const WALLETS_PATH = '/api/v1/adapter/user/wallets'
const ACCOUNT_CONTEXT_PATH = '/api/v1/adapter/user/account-context?include=user,plan,quota,page,data_sharing'
const ENTERPRISE_QUOTA_PATH = '/api/v1/adapter/biz/settings/enterprise/quota'

/** 请求超时（毫秒），与上游积分查询 30s 口径一致。 */
const REQUEST_TIMEOUT_MS = 30_000
/** 企业配额辅助探测超时（毫秒）：非主余额依赖，用较短超时快速失败。 */
const ENTERPRISE_PROBE_TIMEOUT_MS = 8_000

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function finiteOrZero(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function parseTimeMs(value: unknown): number | undefined {
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : undefined
}

function gatewayHeaders(
  product: QwenworkCreditsProductLike,
  credential: QwenworkTokenCredentialLike,
): Record<string, string> {
  return {
    Authorization: 'Bearer ' + credential.access_token,
    'User-Agent': product.userAgent,
    'x-client-source': 'desktop',
    'x-mule-language': 'zh-CN',
  }
}

interface RawJsonResponse {
  readonly ok: boolean
  readonly status: number
  readonly body: Record<string, unknown> | undefined
}

async function requestJson(
  url: string,
  product: QwenworkCreditsProductLike,
  credential: QwenworkTokenCredentialLike,
  fetcher: typeof fetch,
  timeoutMs: number = REQUEST_TIMEOUT_MS,
): Promise<RawJsonResponse> {
  const response = await fetcher(url, {
    method: 'GET',
    headers: gatewayHeaders(product, credential),
    signal: AbortSignal.timeout(timeoutMs),
  })
  let body: Record<string, unknown> | undefined
  try {
    body = asRecord(await response.json())
  } catch {
    body = undefined
  }
  return { ok: response.ok, status: response.status, body }
}

function isInvalidTokenCode(code: unknown): boolean {
  return typeof code === 'string' && /invalid_token|unauthorized|token_expired/i.test(code)
}

function extractMessage(body: Record<string, unknown> | undefined): string {
  if (!body) return ''
  for (const key of ['message', 'error_description', 'error', 'msg'] as const) {
    const value = body[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return ''
}

/** 解析主接口响应；失败返回可直接展示的中文 error。 */
function readWalletsEnvelope(result: RawJsonResponse): { data?: Record<string, unknown>; error?: string } {
  const code = result.body?.code
  if (!result.ok || code !== 'ok') {
    const detail = [
      code !== undefined ? '业务码 ' + String(code) : '',
      extractMessage(result.body),
    ].filter(Boolean).join('：')
    const suffix = detail ? '，' + detail : ''
    if (result.status === 401 || result.status === 403 || isInvalidTokenCode(code)) {
      return { error: 'QwenWork 凭据已失效，请重新登录：HTTP ' + result.status + suffix }
    }
    return { error: '查询 QwenWork 积分失败：HTTP ' + result.status + suffix }
  }
  const data = asRecord(result.body?.data)
  if (!data) return { error: '查询 QwenWork 积分失败：响应缺少 data 字段' }
  return { data }
}

function basePackage(
  name: string,
  amount: number,
  active: boolean,
): CreditPackage {
  // active: false 的包保留真实 remaining（对齐 src/credits.ts 的 parseCreditBalanceBody 汇总口径），
  // total 只累加 active 包，expiredTotal 汇总非 active 包的 remaining。
  return {
    name,
    unit: 'credits',
    remaining: amount,
    total: amount,
    totalKnown: false,
    used: 0,
    active,
    cycleStartTime: '',
    cycleEndTime: '',
    expiredTime: '',
  }
}

function buildTierFallbackPackages(
  tiers: Array<{ label: string; value: unknown; kind: 'daily' | 'monthly' | 'longterm' }>,
  monthlyRefreshMs: number | undefined,
  now: number,
): CreditPackage[] {
  const packages: CreditPackage[] = []
  for (const tier of tiers) {
    // 原本缺失或非有限数字的档位跳过，不生成「月度积分 0」之类的假包。
    if (!isFiniteNumber(tier.value)) continue
    const pkg = basePackage(tier.label, tier.value, true)
    // ⚠️ 上游 credit-expiry.js 分桶事实：没有 deductionEndTime 的包一律进 permanent 桶，
    // expiryUnknown: true 只附加「到期未知」子量、不改桶归属（展示层显示「到期未知」）。
    // ⚠️ 聚合侧的已知取舍（与 marvis / agnescode **同格且已被用户接受**）：
    //   `qwenworkExpiry` 复用 `sharedPackageExpiry`，该原语**不看** expiryUnknown ——
    //   只有 expiryUnknown、没有 deductionEndTime 的包会被折算成 `NEVER`（= 可用、无临期，
    //   排最后、不剔除），而不是剔除或按某个预计时刻提前排序。
    //   代价：这批额度真正烧光时不会被提前剔出轮换，会失败一次再换号；
    //   收益：不把「到期未知」误判成「不可用」，也不编造一个到期日。
    //   该口径由 `tests/unit/qwenwork-credits.spec.ts` 的 expiryUnknown 用例锁定。
    if (tier.kind === 'daily') {
      // 每日积分会按日过期，但三档聚合值没有精确作废时刻：标到期未知，绝不瞎编零点。
      pkg.expiryUnknown = true
    } else if (tier.kind === 'monthly') {
      // 依据：account-context 的 plan.next_refresh_date 是月度套餐下次刷新参考时刻；
      // 仅在它晚于当前时间时才作为参考到期时间使用，否则视为无可靠日期并标 expiryUnknown。
      if (monthlyRefreshMs !== undefined && monthlyRefreshMs > now) {
        pkg.deductionEndTime = monthlyRefreshMs
      } else {
        pkg.expiryUnknown = true
      }
    } else {
      // 长期档真机钱包实测也有约 90 天到期（valid_to），并非真永久；
      // 三档聚合拿不到逐笔到期时刻，故同样标 expiryUnknown。
      pkg.expiryUnknown = true
    }
    packages.push(pkg)
  }
  return packages
}

function buildBalanceFromWallets(
  data: Record<string, unknown>,
  monthlyRefreshMs: number | undefined,
  now: number,
): CreditBalance | null {
  const dailyRaw = asRecord(data.daily_credits)?.total_balance
  const monthlyRaw = asRecord(data.monthly_credits)?.total_balance
  const longtermRaw = asRecord(data.longterm_credits)?.total_balance
  if (![dailyRaw, monthlyRaw, longtermRaw].some(isFiniteNumber)) return null

  const tierTotal = finiteOrZero(dailyRaw) + finiteOrZero(monthlyRaw) + finiteOrZero(longtermRaw)
  // 容差仅覆盖浮点累加噪声，避免小额余额（如 0.4）被容差 1 吞成假 0 或放行虚高明细。
  const tolerance = Math.max(0.01, tierTotal * 1e-4)

  const activeWallets = asRecord(data.active_wallets)
  const rawWallets = Array.isArray(activeWallets?.wallets) ? activeWallets.wallets : undefined
  // 分页元数据：active_wallets.total 是钱包条数总数（fixture 中为 3，对应 3 条钱包）。
  // 若服务端报告总数大于本页实际返回条数，说明分页截断，明细不完整，直接回退。
  const reportedTotal = activeWallets?.total
  const truncated = rawWallets !== undefined
    && isFiniteNumber(reportedTotal)
    && reportedTotal > rawWallets.length

  if (rawWallets && !truncated) {
    const packages: CreditPackage[] = []
    let detailTrusted = true
    let expiredSum = 0

    for (const item of rawWallets) {
      const record = asRecord(item)
      // P1-3：非对象条目或 balance 非有限数字 ⇒ 明细结构损坏，不信任整份明细。
      if (!record || !isFiniteNumber(record.balance)) {
        detailTrusted = false
        break
      }
      const balance = record.balance
      if (balance <= 0) continue
      // P1-4：千问办公所有钱包都有明确 valid_to；正余额却拿不到有效日期 ⇒ 明细到期信息不完整。
      const endMs = parseTimeMs(record.valid_to)
      if (endMs === undefined) {
        detailTrusted = false
        break
      }
      const isActive = endMs > now
      const pkg = basePackage('积分钱包 ' + (packages.length + 1), balance, isActive)
      pkg.deductionEndTime = endMs
      packages.push(pkg)
      if (!isActive) expiredSum += balance
    }

    const activePackages = packages.filter((p) => p.active && p.remaining > 0)
    const activeSum = activePackages.reduce((s, p) => s + p.remaining, 0)
    const nonEmptyOk = tierTotal <= 0 || activePackages.length > 0

    // 明细与三档差值在容差内（上游小数四舍五入 / 浮点舍入）时，以明细钱包精确金额 activeSum
    // 作为 total，保证 active 包 remaining 之和 === balance.total 严格守恒；超出容差才回退三档虚拟包。
    if (detailTrusted && nonEmptyOk && Math.abs(activeSum - tierTotal) <= tolerance) {
      return { total: activeSum, packages, expiredTotal: expiredSum }
    }
  }

  const packages = buildTierFallbackPackages(
    [
      { label: '每日积分', value: dailyRaw, kind: 'daily' },
      { label: '月度积分', value: monthlyRaw, kind: 'monthly' },
      { label: '长期积分', value: longtermRaw, kind: 'longterm' },
    ],
    monthlyRefreshMs,
    now,
  )
  return { total: tierTotal, packages, expiredTotal: 0 }
}

/**
 * 查询 QwenWork 积分余额（带三档与逐钱包精确到期时间）。
 *
 * @param product - QWENWORK 产品配置（结构化兼容）。
 * @param credential - 含 `access_token` 的登录凭据。
 * @param fetcher - 可选自定义 fetch（单测注入 mock）。
 * @param accountId - 可选账号 ID（供默认渠道 fetcher 做账号代理隔离）。
 */
export async function fetchQwenworkBalanceDetailed(
  product: QwenworkCreditsProductLike,
  credential: QwenworkTokenCredentialLike,
  fetcher?: typeof fetch,
  accountId?: string,
): Promise<{ balance: CreditBalance | null; error?: string }> {
  const doFetch = fetcher ?? getChannelFetcher(product.id, accountId ?? '')
  if (typeof credential?.access_token !== 'string' || credential.access_token.length === 0) {
    return { balance: null, error: 'QwenWork 凭据已失效，请重新登录：缺少 access_token' }
  }

  const baseUrl = product.gatewayBaseUrl.replace(/\/+$/, '')
  // 辅助分支与主接口并发发起；若识别为企业身份，在同一分支内尾随探测企业配额（短超时）。
  const fetchContextAndProbeEnterprise = async (): Promise<number | undefined> => {
    const ctxResult = await requestJson(baseUrl + ACCOUNT_CONTEXT_PATH, product, credential, doFetch)
    if (!ctxResult.ok || ctxResult.body?.code !== 'ok') return undefined
    const plan = asRecord(asRecord(ctxResult.body.data)?.plan)
    if (plan?.is_personal_version === false) {
      try {
        await requestJson(
          baseUrl + ENTERPRISE_QUOTA_PATH,
          product,
          credential,
          doFetch,
          ENTERPRISE_PROBE_TIMEOUT_MS,
        )
      } catch {
        // 企业配额探测失败静默忽略，不影响主余额
      }
    }
    return parseTimeMs(plan?.next_refresh_date)
  }

  const [walletsResult, contextResult] = await Promise.allSettled([
    requestJson(baseUrl + WALLETS_PATH, product, credential, doFetch),
    fetchContextAndProbeEnterprise(),
  ])

  if (walletsResult.status === 'rejected') {
    const reason = walletsResult.reason instanceof Error ? walletsResult.reason.message : String(walletsResult.reason)
    return { balance: null, error: '查询 QwenWork 积分失败：' + reason }
  }

  const parsedWallets = readWalletsEnvelope(walletsResult.value)
  if (parsedWallets.error !== undefined || !parsedWallets.data) {
    return { balance: null, error: parsedWallets.error ?? '查询 QwenWork 积分失败' }
  }

  // 辅助接口失败一律降级忽略，仅取 plan.next_refresh_date。
  const monthlyRefreshMs = contextResult.status === 'fulfilled' ? contextResult.value : undefined

  const balance = buildBalanceFromWallets(parsedWallets.data, monthlyRefreshMs, Date.now())
  if (!balance) {
    return { balance: null, error: '查询 QwenWork 积分失败：响应缺少三档积分余额字段' }
  }
  return { balance }
}
