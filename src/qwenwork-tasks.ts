/**
 * 千问办公（Qwenwork）任务中心「每日任务签到」模块（接入 provider-credits 每日签到域）。
 *
 * ## 协议与边界
 * - 千问办公无传统签到端点，每日签到能力挂任务中心 `task_type === 'EXECUTION'` 的每日任务（每日上限 3 个）。
 * - 通过登记 pending + 上报对话轮次（turns/report）驱动任务进度，完成后按上游结算积分。
 * - 单次 claim 最多执行 3 个 EXECUTION 任务；`REWARD_CLAIM` 领奖任务不在本模块处理。
 */

import { getChannelFetcher } from './channel-http-client.js'
import type { ClaimOutcome } from './credits.js'

/** 千问办公产品信息的最小结构化接口（上游 QWENWORK 常量天然兼容）。 */
export interface QwenworkTasksProductLike {
  readonly id: string
  readonly origin: string
  readonly gatewayBaseUrl: string
  readonly userAgent: string
}

/** 千问办公凭据的最小结构化接口。 */
export interface QwenworkTokenCredentialLike {
  readonly access_token: string
}

const LIST_PATH =
  '/api/marketing/v1/campaigns/task-center/tasks?include=task-center-presentation&defer_repeat_rewards=true&include_reward_claims=true'
const REQUEST_TIMEOUT_MS = 20_000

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

export interface QwenworkTaskCheckin {
  claim(credential: unknown, call?: { readonly accountId?: string }): Promise<ClaimOutcome>
}

const QUOTA_FULL_MESSAGE = '今日 3 个任务奖励已全部领取（今日任务额度已满）'

function isCheckinRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function isExecCompleted(obj: unknown): boolean {
  return isCheckinRecord(obj) && (obj.latest_execution_status === 'COMPLETED' || obj.status === 'COMPLETED')
}

function isExecStarted(obj: unknown): boolean {
  // 主判据为详情接口的 latest_execution_status；兼容上游 H5 部分旧响应仅回传顶层 status='STARTED' 的写法。
  return isCheckinRecord(obj) && (obj.latest_execution_status === 'STARTED' || obj.status === 'STARTED')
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

/**
 * 千问办公任务中心 EXECUTION 签到：登记 pending → 上报桌面会话与回合 → 轮询确认完成。
 * 单轮最多确认 3 个任务；遇到 STARTED 额度信号或连续 2 个未确认立即停止，避免无效刷写。
 */
export function createQwenworkTaskCheckin(
  product: { readonly id: string; readonly origin: string },
  fetcher?: typeof fetch,
  options?: QwenworkTaskCheckinOptions,
): QwenworkTaskCheckin {
  const now = options?.now ?? (() => Date.now())
  const sleep = options?.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const randomUUID = options?.randomUUID ?? (() => crypto.randomUUID())
  const pollOffsetsMs = options?.pollOffsetsMs ?? [0, 1000, 3000, 7000, 12000]
  const interTaskDelayMs = options?.interTaskDelayMs ?? 2000

  return {
    async claim(credential: unknown, call?: { readonly accountId?: string }): Promise<ClaimOutcome> {
      const accessToken = isCheckinRecord(credential) && typeof credential.access_token === 'string' ? credential.access_token : ''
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
        const listRes = await doFetch(
          `${product.origin}/api/marketing/v1/campaigns/task-center/tasks?include=task-center-presentation&defer_repeat_rewards=true&include_reward_claims=true`,
          { method: 'GET', headers: authHeaders, signal: AbortSignal.timeout(15_000) },
        )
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

      const rawTasks = (() => {
        if (!isCheckinRecord(listBody)) return []
        if (Array.isArray(listBody.tasks)) return listBody.tasks
        if (isCheckinRecord(listBody.data) && Array.isArray(listBody.data.tasks)) return listBody.data.tasks
        return []
      })()

      const taskRecords = rawTasks.filter(isCheckinRecord)
      // 只统计 EXECUTION 任务的已完成数，避免 REWARD_CLAIM 完成后（status=COMPLETED）占用每日 3 个额度
      const doneCount = taskRecords.filter((t) => t.task_type === 'EXECUTION' && isExecCompleted(t)).length
      const executable = taskRecords.filter(isBrowserExecutableExec)
      if (doneCount >= 3) {
        return { kind: 'already-claimed', message: QUOTA_FULL_MESSAGE }
      }
      if (executable.length === 0) {
        return { kind: 'inactive', message: '当前暂无可自动完成的任务' }
      }

      let completedCount = 0
      let completedPoints = 0
      let consecutiveUnconfirmed = 0
      let unconfirmedTotal = 0
      let limitReached = false
      let attempted = false
      const errors: string[] = []
      const pollErrors: string[] = []
      let authFailure: { status: number; message: string } | undefined
      let stopLoop = false

      for (const task of executable) {
        if (stopLoop || limitReached || completedCount >= 3) break
        const taskId = String(task.task_id ?? '')
        if (!taskId) continue
        if (attempted) await sleep(interTaskDelayMs)
        attempted = true
        const title = String(task.title || task.name || taskId)

        // Step A: 登记 pending
        let pendingSoldOut = false
        let pendingContinue = false
        try {
          const res = await doFetch(
            `${product.origin}/api/marketing/v1/campaigns/task-center/tasks/${encodeURIComponent(taskId)}/pending`,
            { method: 'POST', headers: postHeaders, body: '{}', signal: AbortSignal.timeout(15_000) },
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
            pendingSoldOut = (isCheckinRecord(body) && body.sold_out === true) || (isCheckinRecord(body) && isCheckinRecord(body.data) && body.data.sold_out === true)
          }
        } catch (err) {
          errors.push(`任务 ${taskId} 登记异常：${err instanceof Error ? err.message : String(err)}`)
          pendingContinue = true
        }
        if (pendingSoldOut || pendingContinue) continue

        // Step B: 桌面会话上报
        const startedMs = now()
        const sessionId = randomUUID()
        try {
          const res = await doFetch(`${product.origin}/api/desktop-sessions/report`, {
            method: 'POST',
            headers: postHeaders,
            body: JSON.stringify({
              session_id: sessionId,
              session_name: ('Jet Hub · ' + title).slice(0, 50),
              marketing_task_id: taskId,
              created_at: new Date(startedMs).toISOString(),
              updated_at: new Date(startedMs).toISOString(),
            }),
            signal: AbortSignal.timeout(15_000),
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

        // Step C: 回合上报（保证回合时长至少 3 秒）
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
            signal: AbortSignal.timeout(15_000),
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

        // Step D: 轮询确认
        let confirmed = false
        for (const offset of pollOffsetsMs) {
          await sleep(Math.max(0, startedMs + offset - now()))
          try {
            const res = await doFetch(`${product.origin}/api/marketing/tasks/${encodeURIComponent(taskId)}`, {
              method: 'GET',
              headers: authHeaders,
              signal: AbortSignal.timeout(15_000),
            })
            if (res.status === 401 || res.status === 403) {
              authFailure = { status: res.status, message: `千问办公任务详情鉴权失败（HTTP ${res.status}）` }
              break
            }
            if (!res.ok) {
              pollErrors.push(`任务 ${taskId} 详情查询失败（HTTP ${res.status}）`)
              continue
            }
            const body: unknown = await res.json().catch(() => undefined)
            const detail = isCheckinRecord(body) && isCheckinRecord(body.data) ? body.data : body
            if (isExecCompleted(detail)) {
              confirmed = true
              completedCount += 1
              completedPoints += execTaskPoints(task, detail)
              consecutiveUnconfirmed = 0
              break
            }
            if (isExecStarted(detail)) {
              limitReached = true
              break
            }
          } catch (err) {
            // 单次轮询网络异常记入 pollErrors，继续后续偏移
            pollErrors.push(`任务 ${taskId} 详情查询异常：${err instanceof Error ? err.message : String(err)}`)
          }
        }
        if (authFailure) break
        if (limitReached) break
        if (!confirmed) {
          consecutiveUnconfirmed += 1
          unconfirmedTotal += 1
          if (consecutiveUnconfirmed >= 2) stopLoop = true
        }
      }

      if (completedCount > 0) {
        let summaryText = `本次完成 ${completedCount} 个任务，+${completedPoints} 积分`
        if (limitReached) summaryText += '（今日额度已满）'
        if (authFailure) summaryText += `；任务鉴权失败已中止（HTTP ${authFailure.status}）`
        if (errors.length > 0 || unconfirmedTotal > 0) summaryText += '；部分任务未成功'
        return {
          kind: 'claimed',
          credit: completedPoints,
          streakDays: 0,
          isStreakDay: false,
          delayedMessage: summaryText,
        }
      }
      if (authFailure) {
        return { kind: 'failed', code: authFailure.status, message: authFailure.message }
      }
      if (limitReached) {
        return { kind: 'already-claimed', message: QUOTA_FULL_MESSAGE }
      }
      if (errors.length > 0 || pollErrors.length > 0) {
        return { kind: 'failed', code: -1, message: '千问任务领取失败：' + (errors[0] ?? pollErrors[0]) }
      }
      return { kind: 'inactive', message: '当前未领到任务积分（任务可能已领完、未结算或仅限客户端完成）' }
    },
  }
}
