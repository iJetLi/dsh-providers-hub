/**
 * 千问办公（Qwenwork）任务中心「每日任务进度」模块（接入 provider-credits 每日签到域）。
 *
 * ## 协议与边界
 * - 千问办公无传统签到端点，每日签到能力挂任务中心 `task_type === 'EXECUTION'` 的每日任务（每日上限 3 个）。
 * - 本模块**只读**：`status()` 与 `claim()` 都不发送任何 POST，绝不伪造桌面会话/对话回合上报。
 * - 每日任务积分需用户在千问办公官方客户端内真实完成对话后由上游结算；`claim()` 在仍有可执行任务时返回
 *   `actionRequired: true` 提示用户前往官方客户端完成，插件不自动领取。
 * - 今日已完成数按「任务绑定会话的 created_at >= 本地今日零点」精确统计，跨零点历史 COMPLETED 不占用今日额度。
 * - 满额只认服务端显式业务信号或今日完成数达到每日上限；`STARTED` 绝不作为满额依据。
 */

import { getChannelFetcher } from './channel-http-client.js'
import { qwenworkGatewayHeaders } from './qwenwork.js'
import type { ClaimOutcome } from './credits.js'

/** 千问办公任务中心进度选项。 */
export interface QwenworkTaskCheckinOptions {
  readonly now?: () => number
}

/** 只读预检结果：status() 绝不发任何 POST。 */
export interface QwenworkTodayProgress {
  /** 当前列表中已确认「今日完成」的 EXECUTION 任务数（按绑定会话 created_at 本地零点判定）。 */
  readonly doneToday: number
  /** 服务端显式满额信号，或今日已完成数保守达到每日上限。 */
  readonly quotaFull: boolean
  /** 仅当 quotaFull 为 true 时为 true（今日已满额）。 */
  readonly coversToday: boolean
  readonly active: true
  /** 今日完成数精确统计时的降级诊断（详情/会话查询失败、非 2xx、解析失败等），不参与 coversToday 判定。 */
  readonly diagnostics?: readonly string[]
}

export interface QwenworkTaskCheckin {
  claim(credential: unknown, call?: { readonly accountId?: string }): Promise<ClaimOutcome>
  status(credential: unknown, call?: { readonly accountId?: string }): Promise<QwenworkTodayProgress>
}

/**
 * 每日任务额度的**启发式提示值**（不是权威判据）。
 *
 * ⚠️⚠️ 双审实测（2026-12-28）：上游**没有任何字段**给出每日上限，
 * `QUOTA_FLAG_KEYS` / `QUOTA_CODE_VALUES` 在真机 fixture 里**都不存在**（是我们的猜测）。
 * 所以「今天已满」**不能只靠 `doneToday >= 3`** 下结论：
 * 上游若把上限调到 5（或当天多发任务），做到 3 个就报「已领满」会让
 * **剩余可执行任务当天永远不再提示**（`collectClaimResults` 的 `fetchStatus` 预检短路）。
 * ⇒ 现在的判据是 `doneToday >= DAILY_QUOTA && 无可执行任务`（见 `claim`/`status`）。
 */
const DAILY_QUOTA = 3
const QUOTA_FULL_MESSAGE = '今日任务奖励已全部领取（今日任务额度已满）'
const LIST_URL_PATH = '/api/marketing/v1/campaigns/task-center/tasks?include=task-center-presentation&defer_repeat_rewards=true&include_reward_claims=true'
const PRECHECK_TIMEOUT_MS = 15_000

const QUOTA_FLAG_KEYS = ['daily_limit_reached', 'daily_quota_exceeded', 'quota_exceeded'] as const
const QUOTA_CODE_VALUES: ReadonlySet<string> = new Set([
  'DAILY_LIMIT_REACHED',
  'DAILY_QUOTA_EXCEEDED',
  'QUOTA_EXCEEDED',
  'TASK_DAILY_LIMIT',
])

function isCheckinRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function isExecCompleted(obj: unknown): boolean {
  return isCheckinRecord(obj) && (obj.latest_execution_status === 'COMPLETED' || obj.status === 'COMPLETED')
}

/**
 * 解包任务/会话详情：顶层字段优先于 data 包裹层（解析顺序
 * `body.latest_execution_status ?? body.data?.latest_execution_status ?? body.status ?? body.data?.status`）。
 * 返回合并后的记录；响应不是对象（解析失败）时返回 undefined。
 */
function mergeDetailRecord(body: unknown): Record<string, unknown> | undefined {
  if (!isCheckinRecord(body)) return undefined
  const inner = isCheckinRecord(body.data) ? body.data : undefined
  if (!inner) return body
  const merged: Record<string, unknown> = { ...inner, ...body }
  const resolvedStatus = body.latest_execution_status ?? inner.latest_execution_status ?? body.status ?? inner.status
  if (resolvedStatus !== undefined) {
    merged.latest_execution_status = resolvedStatus
    merged.status = resolvedStatus
  }
  return merged
}

/** 任务奖励是否已结算（列表 completion_rewards 或 benefits 含正数 POINTS）。 */
function isRewardSettled(task: Record<string, unknown>): boolean {
  const cr = isCheckinRecord(task.completion_rewards) ? task.completion_rewards : undefined
  if (cr) {
    for (const key of ['points', 'lottery_chances', 'coupons'] as const) {
      const n = Number(cr[key])
      if (Number.isFinite(n) && n > 0) return true
    }
  }
  if (Array.isArray(task.benefits)) {
    for (const b of task.benefits) {
      if (isCheckinRecord(b) && b.benefit_type === 'POINTS') {
        const q = Number(b.quantity)
        if (Number.isFinite(q) && q > 0) return true
      }
    }
  }
  return false
}

/** 仅服务端显式满额业务信号（布尔字段或额度码）才算满额；绝不把 STARTED 喂进来。 */
/**
 * 读取**HTTP 200 + 业务错误信封**里的错误（双审 P2，2026-12-28）。
 *
 * 真实风险：上游/网关常常回 `200 {code:500,message:"系统繁忙",data:null}`。
 * 旧实现只判 HTTP 状态，于是 `extractTaskRecords()` 得到空数组 ⇒ 被当成
 * 「当前暂无需要完成的任务」⇒ **真故障被静默吞掉**（用户与日志都看不到）。
 *
 * 判据（只在**顶层**取，避免把任务记录里的业务字段当错误）：
 * - `code` / `error_code` 为数字且不在成功集合（0 / 200）；
 * - 或 `success === false`。
 */
function readBusinessError(body: unknown): { code: number; message: string } | undefined {
  if (!isCheckinRecord(body)) return undefined
  const messageOf = (record: Record<string, unknown>): string => {
    for (const key of ['message', 'msg', 'error_msg'] as const) {
      const value = record[key]
      if (typeof value === 'string' && value.trim() !== '') return value.trim()
    }
    return ''
  }
  if (body.success === false) {
    return { code: -1, message: messageOf(body) || '上游返回 success=false' }
  }
  for (const key of ['code', 'error_code'] as const) {
    const value = body[key]
    if (typeof value === 'number' && value !== 0 && value !== 200) {
      return { code: value, message: messageOf(body) || `code ${value}` }
    }
  }
  return undefined
}

function isQuotaFullSignal(body: unknown): boolean {
  if (!isCheckinRecord(body)) return false
  const targets: Record<string, unknown>[] = [body]
  if (isCheckinRecord(body.data)) targets.push(body.data)
  for (const t of targets) {
    for (const key of QUOTA_FLAG_KEYS) {
      if (t[key] === true) return true
    }
    for (const key of ['code', 'error_code'] as const) {
      const v = t[key]
      if (typeof v === 'string' && QUOTA_CODE_VALUES.has(v)) return true
    }
  }
  return false
}

function isBrowserExecutableExec(t: Record<string, unknown>): boolean {
  const extra = isCheckinRecord(t.extra) ? t.extra : undefined
  const platforms = extra && Array.isArray(extra.allowed_platforms) ? extra.allowed_platforms : []
  const browserAllowed = platforms.length === 0 || platforms.includes('web')
  return (
    t.task_type === 'EXECUTION' &&
    t.task_status === 'ENABLED' &&
    t.can_execute === true &&
    t.sold_out !== true &&
    browserAllowed &&
    !isExecCompleted(t)
  )
}

function resolveGatewayBaseUrl(product: { readonly gatewayBaseUrl: string }): string {
  if (typeof product.gatewayBaseUrl !== 'string' || product.gatewayBaseUrl === '') {
    throw new Error('千问办公缺少 gatewayBaseUrl，无法确定任务中心网关地址')
  }
  return product.gatewayBaseUrl.replace(/\/+$/, '')
}

/**
 * 千问办公任务中心：只读进度统计（`status`）与「需人工」提示（`claim`）。
 */
export function createQwenworkTaskCheckin(
  product: { readonly id: string; readonly origin: string; readonly gatewayBaseUrl: string; readonly userAgent: string },
  fetcher?: typeof fetch,
  options?: QwenworkTaskCheckinOptions,
): QwenworkTaskCheckin {
  const now = options?.now ?? (() => Date.now())
  const gatewayBaseUrl = resolveGatewayBaseUrl(product)
  const listUrl = `${product.origin}${LIST_URL_PATH}`

  const readAccessToken = (credential: unknown): string =>
    isCheckinRecord(credential) && typeof credential.access_token === 'string' ? credential.access_token : ''

  const extractTaskRecords = (listBody: unknown): Record<string, unknown>[] => {
    const raw = (() => {
      if (!isCheckinRecord(listBody)) return []
      if (Array.isArray(listBody.tasks)) return listBody.tasks
      if (isCheckinRecord(listBody.data) && Array.isArray(listBody.data.tasks)) return listBody.data.tasks
      return []
    })()
    return raw.filter(isCheckinRecord)
  }

  /**
   * 精确统计「今日已完成」的 EXECUTION 任务数：
   * 候选 = EXECUTION + COMPLETED + 已结算；对每个候选查详情拿 session_id，
   * 再查 /api/chat-sessions/{id} 的 created_at 判断是否 >= 本地今日零点。
   * 任何一步失败（非 2xx / 异常 / 缺字段）按「不计入」保守降级，绝不误报今日已满。
   */
  const countTodayCompleted = async (
    taskRecords: Record<string, unknown>[],
    doFetch: typeof fetch,
    authHeaders: Record<string, string>,
  ): Promise<{ doneToday: number; diagnostics: string[] }> => {
    const candidates = taskRecords.filter(
      (t) => t.task_type === 'EXECUTION' && isExecCompleted(t) && isRewardSettled(t),
    )
    const diagnostics: string[] = []
    if (candidates.length === 0) return { doneToday: 0, diagnostics }
    const localMidnight = new Date(now())
    localMidnight.setHours(0, 0, 0, 0)
    const sinceMs = localMidnight.getTime()
    const sessionCreatedCache = new Map<string, number | null>()

    const flags = await Promise.all(candidates.map(async (task): Promise<boolean> => {
      const taskId = String(task.task_id ?? '')
      if (!taskId) return false
      let detail: Record<string, unknown> | undefined
      try {
        const res = await doFetch(`${product.origin}/api/marketing/tasks/${encodeURIComponent(taskId)}`, {
          method: 'GET',
          headers: authHeaders,
          signal: AbortSignal.timeout(PRECHECK_TIMEOUT_MS),
        })
        if (!res.ok) {
          diagnostics.push(`任务 ${taskId} 详情查询失败（HTTP ${res.status}）`)
          return false
        }
        const body: unknown = await res.json().catch(() => undefined)
        detail = mergeDetailRecord(body)
      } catch (err) {
        diagnostics.push(`任务 ${taskId} 详情查询异常：${err instanceof Error ? err.message : String(err)}`)
        return false
      }
      if (!detail) {
        diagnostics.push(`任务 ${taskId} 详情响应解析失败`)
        return false
      }
      const completedAtRaw = typeof detail.completed_at === 'string'
        ? detail.completed_at
        : typeof detail.finished_at === 'string' ? detail.finished_at : ''
      if (completedAtRaw !== '') {
        const ms = Date.parse(completedAtRaw)
        if (Number.isFinite(ms)) return ms >= sinceMs
      }
      const sessionId = typeof detail.session_id === 'string' ? detail.session_id : ''
      if (sessionId === '') {
        diagnostics.push(`任务 ${taskId} 详情缺少 session_id`)
        return false
      }
      let createdAtMs = sessionCreatedCache.get(sessionId)
      if (createdAtMs === undefined) {
        try {
          const res = await doFetch(`${gatewayBaseUrl}/api/chat-sessions/${encodeURIComponent(sessionId)}`, {
            method: 'GET',
            headers: authHeaders,
            signal: AbortSignal.timeout(PRECHECK_TIMEOUT_MS),
          })
          if (!res.ok) {
            diagnostics.push(`任务 ${taskId} 会话查询失败（HTTP ${res.status}）`)
            createdAtMs = null
          } else {
            const body: unknown = await res.json().catch(() => undefined)
            const rec = mergeDetailRecord(body)
            const rawCreatedAt = rec && typeof rec.created_at === 'string' ? rec.created_at : ''
            const ms = rawCreatedAt === '' ? NaN : Date.parse(rawCreatedAt)
            createdAtMs = Number.isFinite(ms) ? ms : null
            if (createdAtMs === null) diagnostics.push(`任务 ${taskId} 会话缺少 created_at`)
          }
        } catch (err) {
          diagnostics.push(`任务 ${taskId} 会话查询异常：${err instanceof Error ? err.message : String(err)}`)
          createdAtMs = null
        }
        sessionCreatedCache.set(sessionId, createdAtMs)
      }
      return createdAtMs !== null && createdAtMs >= sinceMs
    }))
    return { doneToday: flags.filter(Boolean).length, diagnostics }
  }

  const status: QwenworkTaskCheckin['status'] = async (credential, call) => {
    const accessToken = readAccessToken(credential)
    if (accessToken === '') throw new Error('千问办公凭据缺少 access_token')
    const doFetch = fetcher ?? getChannelFetcher(product.id, call?.accountId ?? '')
    const authHeaders = qwenworkGatewayHeaders(product, accessToken)

    let listRes: Response
    try {
      listRes = await doFetch(listUrl, {
        method: 'GET',
        headers: authHeaders,
        signal: AbortSignal.timeout(PRECHECK_TIMEOUT_MS),
      })
    } catch (err) {
      throw new Error('千问任务状态查询失败：' + (err instanceof Error ? err.message : String(err)))
    }
    if (listRes.status === 401 || listRes.status === 403) {
      throw new Error(`千问办公任务列表鉴权失败（HTTP ${listRes.status}）`)
    }
    if (!listRes.ok) {
      throw new Error(`千问任务状态查询失败：列表请求失败（HTTP ${listRes.status}）`)
    }
    const listBody: unknown = await listRes.json().catch(() => undefined)
    const bodyError = readBusinessError(listBody)
    if (bodyError !== undefined) {
      throw new Error(`千问任务状态查询失败：上游返回业务错误（code ${bodyError.code}${bodyError.message ? '：' + bodyError.message : ''}）`)
    }
    const taskRecords = extractTaskRecords(listBody)
    const completedInList = taskRecords.filter((t) => t.task_type === 'EXECUTION' && isExecCompleted(t)).length

    if (isQuotaFullSignal(listBody)) {
      return { active: true, doneToday: completedInList, quotaFull: true, coversToday: true }
    }
    const { doneToday, diagnostics } = await countTodayCompleted(taskRecords, doFetch, authHeaders)
    // 满额判据用精确「今日完成数」doneToday，而不是列表里 completedInList：
    // 列表中的历史 COMPLETED 任务会跨零点残留，按字面条件会把昨天的完成误报成今日已满。
    // doneToday 判定失败时保守不计入，绝不误报今日已满。
    //
    // ⚠️ 还必须**同时**「没有可执行任务」共现（双审 P2）：`DAILY_QUOTA` 只是启发式提示值，
    // 上游客量变化时单看计数会把「还有任务可做」误报成「今天已满」，导致当天不再提示。
    const executableNow = taskRecords.filter(isBrowserExecutableExec)
    const quotaFull = doneToday >= DAILY_QUOTA && executableNow.length === 0
    return {
      active: true,
      doneToday,
      quotaFull,
      coversToday: quotaFull,
      ...(diagnostics.length > 0 ? { diagnostics } : {}),
    }
  }

  const claim: QwenworkTaskCheckin['claim'] = async (credential, call) => {
    const accessToken = readAccessToken(credential)
    if (accessToken === '') {
      return { kind: 'failed', code: 401, message: '千问办公凭据缺少 access_token' }
    }
    const doFetch = fetcher ?? getChannelFetcher(product.id, call?.accountId ?? '')
    const authHeaders = qwenworkGatewayHeaders(product, accessToken)

    let listBody: unknown
    try {
      const listRes = await doFetch(listUrl, {
        method: 'GET',
        headers: authHeaders,
        signal: AbortSignal.timeout(PRECHECK_TIMEOUT_MS),
      })
      if (listRes.status === 401 || listRes.status === 403) {
        return { kind: 'failed', code: listRes.status, message: `千问办公任务列表鉴权失败（HTTP ${listRes.status}）` }
      }
      if (!listRes.ok) {
        return { kind: 'failed', code: listRes.status, message: `千问任务领取失败：列表请求失败（HTTP ${listRes.status}）` }
      }
      listBody = await listRes.json().catch(() => undefined)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return { kind: 'failed', code: -1, message: '千问任务领取失败：' + msg }
    }

    const bodyError = readBusinessError(listBody)
    if (bodyError !== undefined) {
      return {
        kind: 'failed',
        code: bodyError.code,
        message: `千问任务领取失败：上游返回业务错误（code ${bodyError.code}${bodyError.message ? '：' + bodyError.message : ''}）`,
      }
    }
    const taskRecords = extractTaskRecords(listBody)
    const executable = taskRecords.filter(isBrowserExecutableExec)

    if (isQuotaFullSignal(listBody)) {
      return { kind: 'already-claimed', message: QUOTA_FULL_MESSAGE, coversToday: true }
    }
    const { doneToday } = await countTodayCompleted(taskRecords, doFetch, authHeaders)
    // ⚠️ 与 `status` 同口径：计数达阈值**且**确实没有可执行任务，才判「今天已领满」。
    if (doneToday >= DAILY_QUOTA && executable.length === 0) {
      return { kind: 'already-claimed', message: QUOTA_FULL_MESSAGE, coversToday: true }
    }
    if (executable.length === 0) {
      return { kind: 'inactive', message: '当前暂无需要前往官方客户端完成的任务' }
    }
    return {
      kind: 'inactive',
      message: '千问办公任务中心的任务需要在官方客户端内真实完成对话后才会结算积分，请前往千问办公客户端完成今日任务（插件不再自动领取）',
      actionRequired: true,
    }
  }

  return { claim, status }
}
