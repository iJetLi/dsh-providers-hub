/**
 * 千问办公（Qwenwork）任务中心「每日任务签到」模块（接入 provider-credits 每日签到域）。
 *
 * ## 协议与边界
 * - 千问办公无传统签到端点，每日签到能力挂任务中心 `task_type === 'EXECUTION'` 的每日任务（每日上限 3 个）。
 * - 通过登记 pending + 上报对话轮次（turns/report）驱动任务进度，完成后按上游结算积分。
 * - 单次 claim 最多执行 3 个 EXECUTION 任务；`REWARD_CLAIM` 领奖任务不在本模块处理。
 * - 今日已完成数按「任务绑定会话的 created_at >= 本地今日零点」精确统计，跨零点历史 COMPLETED 不占用今日额度。
 * - `STARTED` 仅表示「未结算 / 可能达上限」，绝不作为满额依据；满额只认服务端显式业务信号。
 */

import { getChannelFetcher } from './channel-http-client.js'
import type { ClaimOutcome } from './credits.js'

/** 千问办公每日任务（EXECUTION）签到选项。 */
export interface QwenworkTaskCheckinOptions {
  readonly now?: () => number
  readonly sleep?: (ms: number) => Promise<void>
  readonly randomUUID?: () => string
  /** 相对任务会话开始时刻的轮询偏移（毫秒），默认 [0, 1000, 3000, 7000, 12000]。 */
  readonly pollOffsetsMs?: readonly number[]
  /** 相邻任务之间的间隔（毫秒），默认 2000。 */
  readonly interTaskDelayMs?: number
}

/** 只读预检结果：status() 绝不发任何 POST。 */
export interface QwenworkTodayProgress {
  /** 当前列表中已确认「今日完成」的 EXECUTION 任务数（按绑定会话 created_at 本地零点判定）。 */
  readonly doneToday: number
  /** 服务端显式满额信号，或今日已完成数保守达到每日上限。 */
  readonly quotaFull: boolean
  /** 仅当 quotaFull 为 true 时为 true（预检据此跳过写请求）。 */
  readonly coversToday: boolean
  readonly active: true
  /** 今日完成数精确统计时的降级诊断（详情/会话查询失败、非 2xx、解析失败等），不参与 coversToday 判定。 */
  readonly diagnostics?: readonly string[]
}

export interface QwenworkTaskCheckin {
  claim(credential: unknown, call?: { readonly accountId?: string }): Promise<ClaimOutcome>
  status(credential: unknown, call?: { readonly accountId?: string }): Promise<QwenworkTodayProgress>
}

const DAILY_QUOTA = 3
const QUOTA_FULL_MESSAGE = '今日 3 个任务奖励已全部领取（今日任务额度已满）'
const LIST_URL_PATH = '/api/marketing/v1/campaigns/task-center/tasks?include=task-center-presentation&defer_repeat_rewards=true&include_reward_claims=true'

/** 整轮写请求（POST）预算硬上界：极端故障下也绝不打请求风暴。 */
const MAX_POST_WRITES = 16
const PENDING_TIMEOUT_MS = 10_000
const REPORT_TIMEOUT_MS = 10_000
const DETAIL_TIMEOUT_MS = 8_000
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
 * 解包任务/会话详情：顶层字段优先于 data 包裹层（Spec/简报解析顺序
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

function execTaskPoints(task: Record<string, unknown>, detail?: unknown): number {
  let points = 0
  if (Array.isArray(task.benefits)) {
    for (const b of task.benefits) {
      if (isCheckinRecord(b) && b.benefit_type === 'POINTS') {
        const q = Number(b.quantity)
        if (Number.isFinite(q) && q > 0) points += q
      }
    }
  }
  if (points === 0 && isCheckinRecord(detail) && isCheckinRecord(detail.completion_rewards)) {
    const p = Number(detail.completion_rewards.points)
    if (Number.isFinite(p) && p > 0) points = p
  }
  return points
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

function resolveGatewayBaseUrl(product: { readonly origin: string; readonly gatewayBaseUrl?: string }): string {
  if (typeof product.gatewayBaseUrl === 'string' && product.gatewayBaseUrl !== '') {
    return product.gatewayBaseUrl.replace(/\/+$/, '')
  }
  const origin = product.origin.replace(/\/+$/, '')
  const host = origin.replace(/^https?:\/\//i, '').split('/')[0].toLowerCase()
  if (host === 'qwenwork.cn' || host.endsWith('.qwenwork.cn')) return 'https://gateway.qwenwork.cn'
  if (host === 'qwenwork.ai' || host.endsWith('.qwenwork.ai')) return 'https://gateway.qwenwork.ai'
  return origin
}

/**
 * 千问办公任务中心 EXECUTION 签到：登记 pending → 上报桌面会话与回合 → 轮询确认完成。
 * 单轮最多确认 3 个任务；连续 2 个未确认立即止损，避免无效刷写。
 */
export function createQwenworkTaskCheckin(
  product: { readonly id: string; readonly origin: string; readonly gatewayBaseUrl?: string },
  fetcher?: typeof fetch,
  options?: QwenworkTaskCheckinOptions,
): QwenworkTaskCheckin {
  const now = options?.now ?? (() => Date.now())
  const sleep = options?.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const randomUUID = options?.randomUUID ?? (() => crypto.randomUUID())
  const pollOffsetsMs = options?.pollOffsetsMs ?? [0, 1000, 3000, 7000, 12000]
  const interTaskDelayMs = options?.interTaskDelayMs ?? 2000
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
    const authHeaders: Record<string, string> = {
      Authorization: 'Bearer ' + accessToken,
      Accept: 'application/json',
    }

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
    const taskRecords = extractTaskRecords(listBody)
    const completedInList = taskRecords.filter((t) => t.task_type === 'EXECUTION' && isExecCompleted(t)).length

    if (isQuotaFullSignal(listBody)) {
      return { active: true, doneToday: completedInList, quotaFull: true, coversToday: true }
    }
    const { doneToday, diagnostics } = await countTodayCompleted(taskRecords, doFetch, authHeaders)
    // 口径说明（I5）：满额判据用精确「今日完成数」doneToday >= 3，而不是列表里
    // completedInList >= 3 && executable.length === 0 —— 列表中的历史 COMPLETED 任务会跨零点残留，
    // 按字面条件会把昨天的完成误报成今日已满（导致当天不再重试补领）。
    // doneToday 判定失败时保守不计入，绝不误报今日已满。
    const quotaFull = doneToday >= DAILY_QUOTA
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
    const authHeaders: Record<string, string> = {
      Authorization: 'Bearer ' + accessToken,
      Accept: 'application/json',
    }
    const postHeaders: Record<string, string> = {
      ...authHeaders,
      'Content-Type': 'application/json',
      'X-Marketing-CSRF': '1',
    }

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
      listBody = await listRes.json()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return { kind: 'failed', code: -1, message: '千问任务领取失败：' + msg }
    }

    const taskRecords = extractTaskRecords(listBody)
    const executable = taskRecords.filter(isBrowserExecutableExec)

    if (isQuotaFullSignal(listBody)) {
      return { kind: 'already-claimed', message: QUOTA_FULL_MESSAGE, coversToday: true }
    }
    const { doneToday, diagnostics: todayDiagnostics } = await countTodayCompleted(taskRecords, doFetch, authHeaders)
    if (doneToday >= DAILY_QUOTA) {
      return { kind: 'already-claimed', message: QUOTA_FULL_MESSAGE, coversToday: true }
    }
    if (executable.length === 0) {
      return { kind: 'inactive', message: '当前暂无可自动完成的任务' }
    }

    const freshCompletedIds = new Set<string>()
    let freshCompletedCount = 0
    let completedPoints = 0
    let consecutiveUnconfirmed = 0
    let unconfirmedTotal = 0
    // STARTED 且 completion_rewards 未结算的「疑似满额候选」计数：仅记录诊断，绝不直接据此判满额。
    let unconfirmedStarted = 0
    // 单轮尝试上限（Spec T1.2 L66）：min(executable.length, DAILY_QUOTA - doneToday)，避免满额后乱刷。
    const maxAttemptsThisRound = Math.max(0, Math.min(executable.length, DAILY_QUOTA - doneToday))
    let attemptsThisRound = 0
    let limitReached = false
    let pendingConsecutiveFailures = 0
    let attempted = false
    let postWrites = 0
    let stopLoop = false
    let authFailure: { status: number; message: string } | undefined
    const errors: string[] = []
    const pollErrors: string[] = []
    // 今日精确统计时的降级诊断（详情/会话查询失败等）并入错误来源，供返回 message 诊断参考。
    for (const d of todayDiagnostics) pollErrors.push(d)

    const reservePost = (): boolean => {
      if (postWrites >= MAX_POST_WRITES) {
        stopLoop = true
        return false
      }
      postWrites += 1
      return true
    }

    for (const task of executable) {
      if (stopLoop || limitReached || authFailure || doneToday + freshCompletedCount >= DAILY_QUOTA) break
      if (attemptsThisRound >= maxAttemptsThisRound) break
      const taskId = String(task.task_id ?? '')
      if (!taskId) continue
      attemptsThisRound += 1
      if (attempted) await sleep(interTaskDelayMs)
      attempted = true
      const title = String(task.title || task.name || taskId)

      // Step A: 登记 pending（10s 超时；401/403 立即中止；连续 2 次非鉴权失败止损）
      if (!reservePost()) break
      let pendingSoldOut = false
      let pendingContinue = false
      try {
        const res = await doFetch(
          `${product.origin}/api/marketing/v1/campaigns/task-center/tasks/${encodeURIComponent(taskId)}/pending`,
          { method: 'POST', headers: postHeaders, body: '{}', signal: AbortSignal.timeout(PENDING_TIMEOUT_MS) },
        )
        if (res.status === 401 || res.status === 403) {
          authFailure = { status: res.status, message: `千问办公任务登记鉴权失败（HTTP ${res.status}）` }
          break
        }
        if (!res.ok) {
          errors.push(`任务 ${taskId} 登记失败（HTTP ${res.status}）`)
          pendingContinue = true
        } else {
          const body: unknown = await res.json().catch(() => undefined)
          if (isQuotaFullSignal(body)) {
            limitReached = true
            stopLoop = true
            break
          }
          pendingSoldOut = (isCheckinRecord(body) && body.sold_out === true)
            || (isCheckinRecord(body) && isCheckinRecord(body.data) && body.data.sold_out === true)
        }
      } catch (err) {
        errors.push(`任务 ${taskId} 登记异常：${err instanceof Error ? err.message : String(err)}`)
        pendingContinue = true
      }
      if (authFailure || limitReached) break
      if (pendingSoldOut) {
        pendingConsecutiveFailures = 0
        continue
      }
      if (pendingContinue) {
        pendingConsecutiveFailures += 1
        if (pendingConsecutiveFailures >= 2) {
          stopLoop = true
          break
        }
        continue
      }
      pendingConsecutiveFailures = 0

      // Step B: 桌面会话上报（10s 超时）
      if (!reservePost()) break
      const startedMs = now()
      const sessionId = randomUUID()
      try {
        const res = await doFetch(`${product.origin}/api/desktop-sessions/report`, {
          method: 'POST',
          headers: postHeaders,
          body: JSON.stringify({
            session_id: sessionId,
            session_name: title.slice(0, 50),
            marketing_task_id: taskId,
            created_at: new Date(startedMs).toISOString(),
            updated_at: new Date(startedMs).toISOString(),
          }),
          signal: AbortSignal.timeout(REPORT_TIMEOUT_MS),
        })
        if (res.status === 401 || res.status === 403) {
          authFailure = { status: res.status, message: `千问办公会话上报鉴权失败（HTTP ${res.status}）` }
          break
        }
        if (!res.ok) {
          errors.push(`任务 ${taskId} 会话上报失败（HTTP ${res.status}）`)
          continue
        }
      } catch (err) {
        errors.push(`任务 ${taskId} 会话上报异常：${err instanceof Error ? err.message : String(err)}`)
        continue
      }

      // Step C: 回合上报（10s 超时，保证回合时长至少 3 秒）
      if (!reservePost()) break
      const endedMs = Math.max(now(), startedMs + 3000)
      try {
        const res = await doFetch(`${product.origin}/api/desktop-sessions/turns/report`, {
          method: 'POST',
          headers: postHeaders,
          body: JSON.stringify({
            session_id: sessionId,
            turn_id: randomUUID(),
            prompt_preview: String(task.prompt || title).slice(0, 200),
            status: 'completed',
            started_at: new Date(startedMs).toISOString(),
            ended_at: new Date(endedMs).toISOString(),
          }),
          signal: AbortSignal.timeout(REPORT_TIMEOUT_MS),
        })
        if (res.status === 401 || res.status === 403) {
          authFailure = { status: res.status, message: `千问办公回合上报鉴权失败（HTTP ${res.status}）` }
          break
        }
        if (!res.ok) {
          errors.push(`任务 ${taskId} 回合上报失败（HTTP ${res.status}）`)
          continue
        }
      } catch (err) {
        errors.push(`任务 ${taskId} 回合上报异常：${err instanceof Error ? err.message : String(err)}`)
        continue
      }

      // Step D: 按绝对偏移轮询确认（STARTED 继续轮询，绝不据此判满额）
      let confirmed = false
      let confirmedDetail: Record<string, unknown> | undefined
      // 是否在整个轮询过程中观察到「latest_execution_status === 'STARTED' 且 completion_rewards 未结算」
      // 的详情（疑似满额候选；只记录诊断，不下满额结论）。一旦观测到即保持为 true。
      let unconfirmedDetailStartedUnsettled = false
      const baseMs = now()
      for (const offset of pollOffsetsMs) {
        if (offset > 0) await sleep(Math.max(0, baseMs + offset - now()))
        let detail: Record<string, unknown> | undefined
        let detailFailure: string | undefined
        try {
          const res = await doFetch(`${product.origin}/api/marketing/tasks/${encodeURIComponent(taskId)}`, {
            method: 'GET',
            headers: authHeaders,
            signal: AbortSignal.timeout(DETAIL_TIMEOUT_MS),
          })
          if (res.status === 401 || res.status === 403) {
            authFailure = { status: res.status, message: `千问办公任务详情鉴权失败（HTTP ${res.status}）` }
            break
          }
          if (!res.ok) {
            detailFailure = `任务 ${taskId} 详情查询失败（HTTP ${res.status}）`
          } else {
            const body: unknown = await res.json().catch(() => undefined)
            detail = mergeDetailRecord(body)
            if (isQuotaFullSignal(body)) {
              limitReached = true
              stopLoop = true
              break
            }
            if (!detail) detailFailure = `任务 ${taskId} 详情响应解析失败`
          }
        } catch (err) {
          detailFailure = `任务 ${taskId} 详情查询异常：${err instanceof Error ? err.message : String(err)}`
        }
        // I1：详情查询失败（非 2xx / 解析失败 / 异常）时回退查一次原列表接口，
        // 从列表里找该 taskId 的状态作为本 offset 的判定；列表回退也失败才记 pollErrors。
        if (!detail && detailFailure !== undefined) {
          let fallbackRes: Response | undefined
          try {
            fallbackRes = await doFetch(listUrl, {
              method: 'GET',
              headers: authHeaders,
              signal: AbortSignal.timeout(PRECHECK_TIMEOUT_MS),
            })
          } catch (err) {
            pollErrors.push(detailFailure + `；列表回退异常：${err instanceof Error ? err.message : String(err)}`)
            continue
          }
          if (fallbackRes.status === 401 || fallbackRes.status === 403) {
            authFailure = { status: fallbackRes.status, message: `千问办公任务列表鉴权失败（HTTP ${fallbackRes.status}）` }
            break
          }
          if (!fallbackRes.ok) {
            pollErrors.push(detailFailure + `；列表回退失败（HTTP ${fallbackRes.status}）`)
            continue
          }
          const fallbackBody: unknown = await fallbackRes.json().catch(() => undefined)
          if (isQuotaFullSignal(fallbackBody)) {
            limitReached = true
            stopLoop = true
            break
          }
          const listTask = extractTaskRecords(fallbackBody)
            .find((t) => String(t.task_id ?? '') === taskId)
          detail = listTask ? mergeDetailRecord(listTask) : undefined
          if (!detail) {
            pollErrors.push(detailFailure + `；列表回退未找到该任务`)
            continue
          }
        }
        if (isExecCompleted(detail)) {
          confirmed = true
          confirmedDetail = detail
          break
        }
        if (detail && detail.latest_execution_status === 'STARTED') {
          const cr = isCheckinRecord(detail.completion_rewards) ? detail.completion_rewards : undefined
          const pts = cr ? Number(cr.points) : 0
          if (!(Number.isFinite(pts) && pts > 0)) unconfirmedDetailStartedUnsettled = true
        }
        if (detailFailure !== undefined) pollErrors.push(detailFailure)
      }
      if (authFailure) break
      if (limitReached) break
      if (confirmed) {
        if (!freshCompletedIds.has(taskId)) {
          freshCompletedIds.add(taskId)
          freshCompletedCount += 1
          completedPoints += execTaskPoints(task, confirmedDetail)
          consecutiveUnconfirmed = 0
        }
      } else {
        errors.push(`${title}: 上报后未确认完成`)
        consecutiveUnconfirmed += 1
        unconfirmedTotal += 1
        if (unconfirmedDetailStartedUnsettled) unconfirmedStarted += 1
        if (consecutiveUnconfirmed >= 2) stopLoop = true
      }
    }

    // 循环结束后的最终精确复核（Spec T1.2 L68-69）：本轮刚确认结算的 freshCompletedCount 个
    // 任务在初次列表快照里可能仍是 STARTED，直接重查列表会漏算；因此按
    // `finalTodayCompleted = doneToday + freshCompletedCount` 合成保守下线（只增不减），
    // 并重算一次 countTodayCompleted 与合成值取 max，确保本轮完成 3 个时 finalTodayCompleted >= 3。
    let finalTodayCompleted = doneToday + freshCompletedCount
    try {
      const { doneToday: refreshed } = await countTodayCompleted(taskRecords, doFetch, authHeaders)
      finalTodayCompleted = Math.max(finalTodayCompleted, refreshed)
    } catch {
      // 复核失败不影响主流程：保持合成值。
    }
    if (finalTodayCompleted >= DAILY_QUOTA) limitReached = true

    // 返回值严格按优先级判定：authFailure > 满额 > claimed > 失败/未确认 > inactive
    if (authFailure) {
      const suffix = freshCompletedCount > 0 ? `（本轮已完成 ${freshCompletedCount} 个任务后凭据失效）` : ''
      return { kind: 'failed', code: authFailure.status, message: authFailure.message + suffix }
    }
    if (limitReached && freshCompletedCount === 0) {
      return { kind: 'already-claimed', message: QUOTA_FULL_MESSAGE, coversToday: true }
    }
    if (freshCompletedCount > 0) {
      let summaryText = `本次完成 ${freshCompletedCount} 个任务，+${completedPoints} 积分`
      if (limitReached) summaryText += '（今日额度已满）'
      if (errors.length > 0 || unconfirmedTotal > 0) summaryText += '；部分任务未成功'
      if (!limitReached) summaryText += '（今日额度尚未领满，下个时段将自动补领）'
      return {
        kind: 'claimed',
        credit: completedPoints,
        streakDays: 0,
        isStreakDay: false,
        coversToday: limitReached,
        delayedMessage: summaryText,
      }
    }
    const diagFirst = pollErrors[0] ?? errors[0]
    if (unconfirmedTotal >= 2 || unconfirmedStarted >= 1) {
      const baseMsg = unconfirmedStarted >= 1
        ? '任务已上报但轮询结束仍为 STARTED 且奖励未结算（疑似已达今日额度上限或结算延迟），请稍后再试'
        : '任务已上报但连续 2 个未获服务端完成确认（可能已达今日额度上限或结算延迟），请稍后再试'
      return { kind: 'failed', code: -1, message: diagFirst ? `${baseMsg}：${diagFirst}` : baseMsg }
    }
    if (errors.length > 0 || pollErrors.length > 0) {
      const joined = [...errors, ...pollErrors].join('；').slice(0, 200)
      return { kind: 'failed', code: -1, message: '任务领取未完成：' + joined }
    }
    return { kind: 'inactive', message: '当前未领到任务积分（任务可能已领完、未结算或仅限客户端完成）' }
  }

  return { claim, status }
}
