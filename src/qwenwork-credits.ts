/**
 * QwenWork 三档积分与精确钱包到期建模。
 *
 * 主接口 `GET /api/v1/adapter/user/wallets` 给出三档汇总（`daily_credits` /
 * `monthly_credits` / `longterm_credits` 的 `total_balance`）以及逐钱包明细
 * `active_wallets.wallets[]`（含精确 `balance` 与 `valid_to`）。
 *
 * - 逐钱包明细完整、非分页截断、到期时刻齐全且有效金额之和与三档之和在容差内时，
 *   且有效余额之和与三档之和（或三档扣除已过期钱包后的差额）在容差内对账一致时，
 *   才用明细生成带精确 `deductionEndTime` 的活跃包分布（`total` 取活跃明细之和 `activeSum`）；
 *   否则回退三档虚拟包：若三档已扣过过期余额（`|activeSum - tierTotal| <= 容差`）则不再重复扣减，
 *   否则按已过期金额保守扣减并夹紧到三档之和（`total` 取扣减后金额，满足守恒不变量）。
 * - 上游只给当前余额、不给初始总额 ⇒ 所有包一律 `totalKnown: false`。
 * - 辅助接口 `account-context` 仅在需要回退三档包时懒加载，用于取月度刷新参考日，
 *   失败静默降级；主路径（明细直接可用）只请求 `wallets`，不发任何辅助请求。
 *
 * @module src/qwenwork-credits.ts
 */

import { getChannelFetcher } from './channel-http-client.js'
import type { CreditBalance, CreditPackage } from './credits.js'
import { qwenworkGatewayHeaders } from './qwenwork.js'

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

/** 每日登录赠送积分「已到账」判据门槛（issue #363 主理人拍板：每日赠送池余额 >= 100）。 */
export const QWENWORK_DAILY_GRANT_MIN = 100

/** 每日登录赠送已到账文案（issue #363 主理人拍板原文）。 */
export const QWENWORK_DAILY_GRANT_CREDITED_NOTE = '今日登录赠送已到账 ✓'

/** 每日登录赠送未到账文案（issue #363 主理人拍板原文）。 */
export const QWENWORK_DAILY_GRANT_PENDING_NOTE = '今日登录赠送未到账（登录或 00:00 服务端补发）'

/** 纯判据：每日赠送池余额 >= 门槛返回已到账文案，否则返回未到账文案。 */
export function qwenworkDailyGrantNoteOf(dailyBalance: number): string {
  return dailyBalance >= QWENWORK_DAILY_GRANT_MIN ? QWENWORK_DAILY_GRANT_CREDITED_NOTE : QWENWORK_DAILY_GRANT_PENDING_NOTE
}

/**
 * 只读查询每日赠送积分池余额并给出到账判据（供签到收尾 afterClaimNote 复用）。
 * 只发 1 次 GET wallets（超时 8s），任何异常或非 ok 一律返回 undefined，绝不抛错。
 * 签名：product 在前、credential 在后（对齐 fetchQwenworkBalanceDetailed）。
 */
export async function fetchQwenworkDailyGrantNote(
  product: QwenworkCreditsProductLike,
  credential: QwenworkTokenCredentialLike,
  fetcher?: typeof fetch,
): Promise<string | undefined> {
  try {
    const doFetch = fetcher ?? getChannelFetcher(product.id, '')
    if (typeof credential?.access_token !== 'string' || credential.access_token.length === 0) return undefined
    const baseUrl = product.gatewayBaseUrl.replace(/\/+$/, '')
    const result = await requestJson(baseUrl + WALLETS_PATH, product, credential, doFetch, 8000)
    const parsed = readWalletsEnvelope(result)
    if (parsed.error !== undefined || !parsed.data) return undefined
    const dailyRaw = asRecord(parsed.data.daily_credits)?.total_balance
    if (!isFiniteNumber(dailyRaw)) return undefined
    return qwenworkDailyGrantNoteOf(dailyRaw)
  } catch {
    return undefined
  }
}

/** 请求超时（毫秒），与上游积分查询 30s 口径一致。 */
const REQUEST_TIMEOUT_MS = 30_000
 /** 辅助接口（account-context）超时（毫秒）。 */
const CONTEXT_TIMEOUT_MS = 8_000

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

/** 无时区日期时间（YYYY-MM-DD HH:mm:ss 或 T 分隔）：上游部分字段不带偏移，需显式按东八区解析。 */
const LOCAL_DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?$/

function parseTimeMs(value: unknown): number | undefined {
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const trimmed = value.trim()
  const local = LOCAL_DATETIME_RE.exec(trimmed)
  if (local) {
    // 无 Z / ±HH:mm 后缀 ⇒ 按 +08:00（东八区）解析，避免在非 UTC+8 机器上偏移 8 小时。
    const frac = (local[7] ?? '0').padEnd(3, '0').slice(0, 3)
    const ms = Date.parse(
      local[1] + '-' + local[2] + '-' + local[3] + 'T' + local[4] + ':' + local[5] + ':' + (local[6] ?? '00') + '.' + frac + '+08:00',
    )
    return Number.isFinite(ms) ? ms : undefined
  }
  const ms = Date.parse(trimmed)
  return Number.isFinite(ms) ? ms : undefined
}

/** 钱包记录里可能携带的档位标识字段（真机样本缺省；兼容上游补充字段时用于回退继承到期时间）。 */
const TIER_FIELD_KEYS = ['period_type', 'periodType', 'wallet_type', 'walletType', 'credit_type', 'creditType', 'bucket', 'type', 'kind'] as const

function walletTierOf(record: Record<string, unknown>): 'daily' | 'monthly' | 'longterm' | undefined {
  for (const key of TIER_FIELD_KEYS) {
    const v = record[key]
    if (typeof v !== 'string') continue
    const s = v.toLowerCase()
    if (s.includes('daily') || s === 'day') return 'daily'
    if (s.includes('monthly') || s.includes('month')) return 'monthly'
    if (s.includes('longterm') || s.includes('long_term') || s.includes('long-term') || s.includes('permanent')) return 'longterm'
  }
  return undefined
}

type TierEnds = { daily?: number; monthly?: number; longterm?: number }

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
    headers: qwenworkGatewayHeaders(product, credential.access_token),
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
  tierMaxEnds?: TierEnds,
): CreditPackage[] {
  const packages: CreditPackage[] = []
  for (const tier of tiers) {
    // 原本缺失或非有限数字的档位跳过，不生成「月度积分 0」之类的假包。
    if (!isFiniteNumber(tier.value)) continue
    const pkg = basePackage(tier.label, tier.value, true)
    // 回退三档包时，若明细能读到该档位非过期钱包的最大 deductionEndTime，
    // 继承该到期时间（不标 expiryUnknown），避免有明确到期信息的额度被折算成 NEVER；
    // 读不到（真机钱包无档位字段）或该档位已无活跃钱包时才保持原回退语义。
    const inheritedEnd = tierMaxEnds?.[tier.kind]
    if (inheritedEnd !== undefined && inheritedEnd > now) {
      pkg.deductionEndTime = inheritedEnd
      packages.push(pkg)
      continue
    }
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

interface WalletScanResult {
  readonly tiers: Array<{ label: string; value: unknown; kind: 'daily' | 'monthly' | 'longterm' }>
  readonly tierTotal: number
  readonly activePackages: CreditPackage[]
  readonly packages: CreditPackage[]
  readonly activeSum: number
  readonly expiredSum: number
  /** 每日赠送档（daily_credits）余额原值（有限数值时才有），供赠送到账附注判据使用。 */
  readonly dailyBalance?: number
  /** 各档位非过期钱包的最大 deductionEndTime（仅当钱包记录带可识别档位字段时可得）。 */
  readonly tierMaxEnds: TierEnds
  /** 明细可信且对账在容差内（直接路径命中）；否则回退三档包。 */
  readonly directHit: boolean
  readonly detailTrusted: boolean
  readonly truncated: boolean
  readonly nonEmptyOk: boolean
}

/**
 * 扫描逐钱包明细：分离**未过期活跃包**（`active: true`）与**已过期正余额钱包**。
 *
 * ⚠️ 已过期钱包的行为在两条路径上**不同**（双审 P2 指出注释原先与实现不符，2026-12-28 更正）：
 * - `detailTrusted === true` 的**直接路径**：过期包会以 `active:false` 的形式留在返回的
 *   `packages` 里（界面要能看到「已过期」），可用额度只累加 active；
 * - `detailTrusted === false` 的**回退路径**：只把 `expiredSum` 作为扣减项，
 *   不进 packages。
 *
 * 口径对齐（C-L1）：`directHit` 同时接受「三档已扣过期」与「三档含过期」两种上游口径；
 * 回退路径与之同口径——三档已扣过期（`|activeSum - tierTotal| <= tolerance`）时不再扣 `expiredSum`，
 * 否则按「三档含过期/未对账」保守扣减并把扣减量夹紧到 `tierTotal`，避免重复扣减。
 */
function scanWallets(data: Record<string, unknown>, now: number): WalletScanResult | null {
  const dailyRaw = asRecord(data.daily_credits)?.total_balance
  const monthlyRaw = asRecord(data.monthly_credits)?.total_balance
  const longtermRaw = asRecord(data.longterm_credits)?.total_balance
  if (![dailyRaw, monthlyRaw, longtermRaw].some(isFiniteNumber)) return null

  const tiers = [
    { label: '每日积分', value: dailyRaw, kind: 'daily' as const },
    { label: '月度积分', value: monthlyRaw, kind: 'monthly' as const },
    { label: '长期积分', value: longtermRaw, kind: 'longterm' as const },
  ]
  const tierTotal = finiteOrZero(dailyRaw) + finiteOrZero(monthlyRaw) + finiteOrZero(longtermRaw)
  const activeWallets = asRecord(data.active_wallets)
  const rawWallets = Array.isArray(activeWallets?.wallets) ? activeWallets.wallets : undefined
  const reportedTotal = activeWallets?.total
  const truncated = rawWallets !== undefined
    && isFiniteNumber(reportedTotal)
    && reportedTotal > rawWallets.length

  const activePackages: CreditPackage[] = []
  const allPackages: CreditPackage[] = []
  const tierMaxEnds: TierEnds = {}
  let expiredSum = 0
  let detailTrusted = rawWallets !== undefined && !truncated

  if (rawWallets) {
    for (const item of rawWallets) {
      const record = asRecord(item)
      if (!record || !isFiniteNumber(record.balance)) {
        detailTrusted = false
        continue
      }
      const balance = record.balance
      if (balance <= 0) continue
      const endMs = parseTimeMs(record.valid_to)
      if (endMs === undefined) {
        detailTrusted = false
        continue
      }
      if (endMs > now) {
        const pkg = basePackage('积分钱包 ' + (allPackages.length + 1), balance, true)
        pkg.deductionEndTime = endMs
        activePackages.push(pkg)
        allPackages.push(pkg)
        const tierKind = walletTierOf(record)
        if (tierKind !== undefined) {
          const prev = tierMaxEnds[tierKind]
          if (prev === undefined || endMs > prev) tierMaxEnds[tierKind] = endMs
        }
      } else {
        expiredSum += balance
        // 已过期钱包保留为 active:false 的失效包（保留真实 remaining，供展示与对账），
        // 绝不进入 activePackages，也不会被三档虚拟包复活成 active:true。
        const pkg = basePackage('积分钱包 ' + (allPackages.length + 1), balance, false)
        pkg.deductionEndTime = endMs
        allPackages.push(pkg)
      }
    }
  }

  const activeSum = activePackages.reduce((s, p) => s + p.remaining, 0)
  const nonEmptyOk = tierTotal <= 0 || activePackages.length > 0
  const tolerance = Math.max(0.01, tierTotal * 1e-4)
  const directHit = detailTrusted
    && !truncated
    && nonEmptyOk
    && (Math.abs(activeSum - tierTotal) <= tolerance
      || Math.abs(activeSum + expiredSum - tierTotal) <= tolerance)
  return { tiers, tierTotal, activePackages, packages: allPackages, activeSum, expiredSum, dailyBalance: isFiniteNumber(dailyRaw) ? dailyRaw : undefined, tierMaxEnds, directHit, detailTrusted, truncated, nonEmptyOk }
}

function buildFallbackBalance(
  scan: WalletScanResult,
  monthlyRefreshMs: number | undefined,
  now: number,
): CreditBalance {
  const { tiers, tierTotal, expiredSum, activeSum, tierMaxEnds } = scan
  const packages = buildTierFallbackPackages(tiers, monthlyRefreshMs, now, tierMaxEnds)
  // C-L1：与 directHit 同口径。三档本身已扣除过期钱包（|activeSum - tierTotal| <= tolerance）时
  // 不能再扣一次 expiredSum；仅当三档含过期或对账不成立时才按 expiredSum 保守扣减（夹紧到 tierTotal）。
  const tolerance = Math.max(0.01, tierTotal * 1e-4)
  const tierExcludesExpired = Math.abs(activeSum - tierTotal) <= tolerance
  const usableTotal = expiredSum > 0 && !tierExcludesExpired
    ? Math.max(0, tierTotal - Math.min(expiredSum, tierTotal))
    : tierTotal
  if (expiredSum > 0 && usableTotal < tierTotal && packages.length > 0) {
    const originalSum = packages.reduce((s, p) => s + p.remaining, 0)
    let running = 0
    packages.forEach((p, i) => {
      const next = i === packages.length - 1
        ? Math.max(0, usableTotal - running)
        : originalSum > 0
          ? Math.max(0, (p.remaining * usableTotal) / originalSum)
          : 0
      p.remaining = next
      p.total = next
      running += next
    })
  }
  return { total: usableTotal, packages, expiredTotal: expiredSum }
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
  let walletsResponse: RawJsonResponse
  try {
    walletsResponse = await requestJson(baseUrl + WALLETS_PATH, product, credential, doFetch)
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    return { balance: null, error: '查询 QwenWork 积分失败：' + reason }
  }

  const parsedWallets = readWalletsEnvelope(walletsResponse)
  if (parsedWallets.error !== undefined || !parsedWallets.data) {
    return { balance: null, error: parsedWallets.error ?? '查询 QwenWork 积分失败' }
  }

  const now = Date.now()
  const scan = scanWallets(parsedWallets.data, now)
  if (!scan) {
    return { balance: null, error: '查询 QwenWork 积分失败：响应缺少三档积分余额字段' }
  }

  // 每日赠送池余额缺失/非法按 0 处理（< 100 走未到账文案，与按主理人原文的判据一致）。
  const dailyGrantNote = qwenworkDailyGrantNoteOf(scan.dailyBalance ?? 0)
  const grantExtra = { dailyGrantNote }

  if (scan.directHit) {
    return {
      balance: {
        total: scan.activeSum,
        packages: scan.packages,
        expiredTotal: scan.expiredSum,
        ...grantExtra,
      },
    }
  }

  // 回退三档包需要月度刷新参考日期，才懒加载 account-context（失败静默降级，超时 8s）。
  // 企业配额探测（enterprise/quota）结果从无消费方，已彻底移除以免多暴露请求面。
  const fetchMonthlyRefreshMs = async (): Promise<number | undefined> => {
    try {
      const ctxResult = await requestJson(baseUrl + ACCOUNT_CONTEXT_PATH, product, credential, doFetch, CONTEXT_TIMEOUT_MS)
      if (!ctxResult.ok || ctxResult.body?.code !== 'ok') return undefined
      const plan = asRecord(asRecord(ctxResult.body.data)?.plan)
      return parseTimeMs(plan?.next_refresh_date)
    } catch {
      return undefined
    }
  }
  const monthlyRefreshMs = await fetchMonthlyRefreshMs()
  return { balance: { ...buildFallbackBalance(scan, monthlyRefreshMs, now), ...grantExtra } }
}
