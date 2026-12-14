import { DEVECO, type DevecoProduct } from './deveco-product.js'
import { channelFetch } from './channel-http-client.js'
import { devecoAuthHeaders, devecoChatId, type DevecoCredential } from './deveco.js'
import type { CreditBalance, CreditPackage } from './credits.js'

/** 查询 DevEco 积分余额的网络超时。 */
export const DEVECO_CREDITS_TIMEOUT_MS = 15_000

/** DevEco Code 内置积分查询的第一方客户端路径；它不是公开承诺的 API。 */
export const DEVECO_CREDIT_QUERY_PATH = '/codeGenie/credit/query'

/** 未启用积分时的旧 token 配额窗口端点（第一方客户端的回退目标）。 */
export const DEVECO_USAGE_QUOTA_PATH = '/sse/codeGenie/queryUsageQuota'

export interface DevecoCreditBalanceResult {
  balance: CreditBalance | null
  error?: string
}

interface ParsedCreditResponse {
  availableCredit?: number
  totalUsedCredit?: number
  totalGrantedCredit?: number
  error?: string
}

interface QuotaWindow {
  name: string
  used: number
  limit: number
  /** 上游给的窗口重置时刻（`nextResetTime`），没有就不填。 */
  nextResetTime?: string
}

interface ParsedQuotaResponse {
  windows?: QuotaWindow[]
  error?: string
}

function finiteAmount(value: unknown): number | undefined {
  if (typeof value !== 'number' && typeof value !== 'string') return undefined
  if (typeof value === 'string' && value.trim() === '') return undefined
  const amount = Number(value)
  return Number.isFinite(amount) && amount >= 0 ? amount : undefined
}

function parseCreditResponse(input: unknown): ParsedCreditResponse {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { error: '响应不是对象' }
  }
  const body = input as Record<string, unknown>
  if (body.code !== undefined && body.code !== 200) {
    return {
      error: typeof body.message === 'string' && body.message.trim() !== ''
        ? body.message.trim()
        : `服务端业务码异常：${String(body.code)}`,
    }
  }
  if (typeof body.data !== 'object' || body.data === null || Array.isArray(body.data)) {
    return { error: '响应缺少 data 对象' }
  }
  const data = body.data as Record<string, unknown>
  const availableCredit = finiteAmount(data.availableCredit)
  if (availableCredit === undefined) return { error: '响应缺少有效的 availableCredit 积分余额' }
  return {
    availableCredit,
    totalUsedCredit: finiteAmount(data.totalUsedCredit),
    totalGrantedCredit: finiteAmount(data.totalGrantedCredit),
  }
}

function toCreditBalance(parsed: ParsedCreditResponse): CreditBalance | undefined {
  if (parsed.availableCredit === undefined) return undefined
  const balance = parsed.availableCredit
  const totalGranted = parsed.totalGrantedCredit
  const totalUsed = parsed.totalUsedCredit
  const totalKnown = totalGranted !== undefined && totalGranted >= balance
  const pkg: CreditPackage = {
    name: 'Credits',
    unit: 'credit',
    remaining: balance,
    total: totalKnown ? totalGranted : balance,
    ...(totalKnown
      ? { totalKnown: true }
      : { totalKnown: false }),
    used: totalUsed ?? 0,
    active: true,
    cycleStartTime: '',
    cycleEndTime: '',
    expiredTime: '',
  }
  return { total: balance, packages: [pkg], expiredTotal: 0 }
}

/**
 * 解析一个配额窗口（`userHourly` / `userWeekly` / `userMonthly`）。
 *
 * schema 按社区适配器读到的口径：窗口形如
 * `{ enabled: boolean, usage: Record<model, { used, total }>, nextResetTime? }`，
 * **逐模型**给出 used / total —— 窗口级数值要把 usage 求和（多模型账号下
 * 逐模型配额各自独立，求和才是「这个窗口还剩多少」的诚实口径）。
 * `enabled: false` 的窗口整体跳过（未启用的窗口不参与配额展示）。
 */
function parseQuotaWindow(
  window: Record<string, unknown>,
  name: string,
): QuotaWindow | undefined {
  if (window.enabled !== undefined && window.enabled !== true) return undefined
  if (typeof window.usage !== 'object' || window.usage === null || Array.isArray(window.usage)) {
    return undefined
  }
  let usedSum = 0
  let totalSum = 0
  let anyUsage = false
  for (const entry of Object.values(window.usage as Record<string, unknown>)) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const usage = entry as Record<string, unknown>
    const used = finiteAmount(usage.used)
    const total = finiteAmount(usage.total)
    if (used === undefined || total === undefined) continue
    usedSum += used
    totalSum += total
    anyUsage = true
  }
  if (!anyUsage || totalSum <= 0) return undefined
  const nextResetTime = typeof window.nextResetTime === 'string' && window.nextResetTime.trim() !== ''
    ? window.nextResetTime
    : undefined
  return { name, used: usedSum, limit: totalSum, ...(nextResetTime !== undefined ? { nextResetTime } : {}) }
}

function parseQuotaResponse(input: unknown): ParsedQuotaResponse {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { error: '配额响应不是对象' }
  }
  const body = input as Record<string, unknown>
  if (body.code !== undefined && body.code !== 200) {
    const message = typeof body.message === 'string' && body.message.trim() !== ''
      ? body.message.trim()
      : `服务端业务码异常：${String(body.code)}`
    return { error: message }
  }
  if (typeof body.data !== 'object' || body.data === null || Array.isArray(body.data)) {
    return { error: '配额响应缺少 data 对象' }
  }
  const data = body.data as Record<string, unknown>
  const windows: QuotaWindow[] = []
  if (typeof data.userHourly === 'object' && data.userHourly !== null) {
    const w = parseQuotaWindow(data.userHourly as Record<string, unknown>, '本小时')
    if (w !== undefined) windows.push(w)
  }
  if (typeof data.userWeekly === 'object' && data.userWeekly !== null) {
    const w = parseQuotaWindow(data.userWeekly as Record<string, unknown>, '本周')
    if (w !== undefined) windows.push(w)
  }
  if (typeof data.userMonthly === 'object' && data.userMonthly !== null) {
    const w = parseQuotaWindow(data.userMonthly as Record<string, unknown>, '本月')
    if (w !== undefined) windows.push(w)
  }
  if (windows.length === 0) {
    return { error: '配额响应缺少有效的 userHourly / userWeekly / userMonthly 窗口' }
  }
  return { windows }
}

function quotaBalance(windows: QuotaWindow[]): CreditBalance {
  const packages: CreditPackage[] = windows.map((w) => ({
    name: `${w.name} Token 配额`,
    unit: 'token',
    remaining: w.limit - w.used,
    total: w.limit,
    totalKnown: true,
    used: w.used,
    active: true,
    cycleStartTime: '',
    cycleEndTime: w.nextResetTime ?? '',
    expiredTime: '',
  }))
  // 各窗口是同一消耗的不同粒度计数，取最宽窗口做总数，避免把多个窗口相加
  // 成数倍配额。
  const widest = windows.reduce((acc, w) => (w.limit > acc.limit ? w : acc))
  return { total: widest.limit - widest.used, packages, expiredTotal: 0 }
}

/**
 * 是否按第一方客户端的行为回退到 token 配额窗口。
 *
 * 触发条件来自第一方提交的用法：积分未启用（409，实测也会以 HTTP 200 +
 * `code: 409` 的信封形态出现）、未部署（404/501）或网关边缘拒绝（401，含
 * 业务码 124002）。其余状态（如 5xx）不动 —— 那是上游故障，回退只会把
 * 故障藏起来。
 */
function shouldFallbackToQuota(
  httpStatus: number,
  body: Record<string, unknown> | undefined,
): boolean {
  if (httpStatus === 404 || httpStatus === 501) return true
  const code = readUpstreamCode(body)
  if (httpStatus === 409) return true
  if (httpStatus === 200 && code === 409) return true
  if (httpStatus === 401) return code === undefined || code === 124002 || code === '124002'
  return false
}

/**
 * 查询 DevEco Code 账号剩余额度。
 *
 * 主路径读第一方客户端新增的 `/codeGenie/credit/query`；当上游表明积分未启用
 * （409）、端点未部署（404/501）或网关边缘拒绝（401/124002）时，按第一方
 * 客户端的同款行为回退到旧 token 配额窗口（`/sse/codeGenie/queryUsageQuota`，
 * 每小时/每周/每月三窗）。两条路径都不会把接口不可用误报成 0。协议与 schema
 * 仍可能随客户端/服务端迭代变化。
 */
export async function fetchDevecoCreditBalance(
  credential: DevecoCredential,
  product: DevecoProduct = DEVECO,
  fetcher: typeof fetch = (url: string | URL | Request, init?: RequestInit) => {
    if (url instanceof Request) throw new TypeError('DevEco 积分查询不支持 Request 形态的 URL')
    return channelFetch(product.id, '', url, init)
  },
): Promise<DevecoCreditBalanceResult> {
  if (typeof credential?.access_token !== 'string' || credential.access_token.trim() === '') {
    return { balance: null, error: 'DevEco 凭据缺少 access_token' }
  }
  const requestJson = async (
    url: string,
    headers: Record<string, string>,
  ): Promise<{ status: number, json: unknown, response: Response }> => {
    const response = await fetcher(url, {
      method: 'POST',
      headers,
      signal: AbortSignal.timeout(DEVECO_CREDITS_TIMEOUT_MS),
    })
    let json: unknown
    try {
      json = await response.json()
    } catch {
      json = undefined
    }
    return { status: response.status, json, response }
  }
  const creditHeaders = (): Record<string, string> => ({
    ...devecoAuthHeaders(credential, product),
    lang: 'cn',
    'Content-Type': 'application/json;charset=UTF-8',
  })

  let credit: { status: number, json: unknown, response: Response }
  try {
    credit = await requestJson(`${product.apiBase}${DEVECO_CREDIT_QUERY_PATH}`, creditHeaders())
  } catch (error) {
    return {
      balance: null,
      error: `DevEco 积分查询网络失败：${error instanceof Error ? error.message : String(error)}`,
    }
  }
  const creditBody = typeof credit.json === 'object' && credit.json !== null
    ? credit.json as Record<string, unknown>
    : undefined
  if (shouldFallbackToQuota(credit.status, creditBody)) {
    let quota: { status: number, json: unknown, response: Response }
    try {
      // ⚠️ 配额端点在 `/sse/` 网关下：与对话路径同因，**必带 Chat-Id**
      // （实测缺它回 HTTP 400，body 的 param.originalMessage 写着
      // "SSE request missing header:Chat-Id"）。
      quota = await requestJson(`${product.apiBase}${DEVECO_USAGE_QUOTA_PATH}`, {
        ...devecoAuthHeaders(credential, product),
        'Chat-Id': devecoChatId(),
        lang: 'cn',
        'Content-Type': 'application/json;charset=UTF-8',
      })
    } catch (error) {
      return {
        balance: null,
        error: `DevEco 配额查询网络失败：${error instanceof Error ? error.message : String(error)}`,
      }
    }
    if (!quota.response.ok) {
      const quotaBody = typeof quota.json === 'object' && quota.json !== null
        ? quota.json as Record<string, unknown>
        : undefined
      const message = readUpstreamErrorMessage(quotaBody)
      return {
        balance: null,
        error: `DevEco 积分未启用（HTTP ${credit.status}），配额查询也失败（HTTP ${quota.status}）：${message}`,
      }
    }
    const parsedQuota = parseQuotaResponse(quota.json)
    if (parsedQuota.error !== undefined) {
      return {
        balance: null,
        error: `DevEco 积分未启用（HTTP ${credit.status}），配额响应无效：${parsedQuota.error}`,
      }
    }
    return { balance: quotaBalance(parsedQuota.windows ?? []) }
  }

  const parsed = parseCreditResponse(credit.json)
  if (!credit.response.ok) {
    const detail = creditBody?.message
    const message = typeof detail === 'string' && detail.trim() !== ''
      ? detail.trim()
      : parsed.error ?? '上游请求失败'
    return {
      balance: null,
      error: `DevEco 积分查询失败（HTTP ${credit.status}）：${message}`,
    }
  }
  if (parsed.error !== undefined) return { balance: null, error: parsed.error }
  const balance = toCreditBalance(parsed)
  return balance === undefined
    ? { balance: null, error: 'DevEco 积分响应缺少可用余额' }
    : { balance }
}

function readUpstreamCode(body: Record<string, unknown> | undefined): string | number | undefined {
  const raw = body?.code ?? body?.errorCode
  if (typeof raw === 'number') return raw
  if (typeof raw === 'string' && raw.trim() !== '') return raw
  return undefined
}

/**
 * 读上游错误原文：兼容 `message`、`param.originalMessage`（SSE 网关的 400
 * 形态，实测 `SSE request missing header:Chat-Id`）与 `error.msg`。
 */
function readUpstreamErrorMessage(body: Record<string, unknown> | undefined): string {
  const candidates: unknown[] = [body?.message]
  if (typeof body?.param === 'object' && body.param !== null && !Array.isArray(body.param)) {
    candidates.push((body.param as Record<string, unknown>).originalMessage)
  }
  if (typeof body?.error === 'object' && body.error !== null && !Array.isArray(body.error)) {
    candidates.push((body.error as Record<string, unknown>).msg)
  }
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim()
  }
  return '上游请求失败'
}
