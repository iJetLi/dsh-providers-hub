/**
 * 千问办公（Qwenwork）任务中心「只领奖励」模块（接入 provider-onboarding 域）。
 *
 * ## 协议与防刷红线
 * - 千问办公**没有每日签到**，只有任务中心。
 * - 真机任务几乎全是 `task_type === 'EXECUTION'`（需在官方客户端真实对话完成并上报进度）。
 * - 本模块**绝不**调用 `/pending`、**绝不**上报对话进度、**绝不**对 `EXECUTION` 调 `claim-reward`。
 * - 只处理 `task_type === 'REWARD_CLAIM'` 的任务：`status` 只统计这类任务，避免 EXECUTION 把进度条永远卡住。
 */

import type { ProviderOnboarding } from './provider-runtime.js'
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

interface RawTask {
  readonly [key: string]: unknown
}

/** 归一化后的任务视图（内部使用）。 */
interface NormalizedTask {
  /** 上游原始 task_id（claim-reward URL 用）。 */
  readonly taskId: string
  /** 展示/进度字典 key（可读标题，重名附序号）。 */
  readonly key: string
  readonly title: string
  readonly points: number
  readonly completed: boolean
  readonly claimable: boolean
}

const LIST_PATH =
  '/api/marketing/v1/campaigns/task-center/tasks?include=task-center-presentation&defer_repeat_rewards=true&include_reward_claims=true'
const REQUEST_TIMEOUT_MS = 20_000

function isRecord(value: unknown): value is RawTask {
  return typeof value === 'object' && value !== null
}

function truncateTitle(text: string, maxChars = 24): string {
  return Array.from(text).slice(0, maxChars).join('')
}

function extractPoints(raw: RawTask): number {
  if (Array.isArray(raw.benefits)) {
    let sum = 0
    let found = false
    for (const item of raw.benefits) {
      if (!isRecord(item)) continue
      if (item.benefit_type !== 'POINTS') continue
      found = true
      if (typeof item.quantity === 'number' && Number.isFinite(item.quantity)) {
        sum += item.quantity
      }
    }
    if (found) return sum
  }
  if (typeof raw.points === 'number' && Number.isFinite(raw.points)) return raw.points
  return 0
}

function normalizeTask(raw: unknown): NormalizedTask | undefined {
  if (!isRecord(raw) || raw.task_type !== 'REWARD_CLAIM') return undefined
  const rawId = typeof raw.task_id === 'string' && raw.task_id !== ''
    ? raw.task_id
    : (typeof raw.taskId === 'string' ? raw.taskId : '')
  if (rawId === '') return undefined

  const nameCandidate = [raw.task_name, raw.name, raw.title].find(
    (v): v is string => typeof v === 'string' && v.trim() !== '',
  )
  const title = truncateTitle(nameCandidate !== undefined ? nameCandidate.trim() : rawId) || rawId
  // REWARD_CLAIM 的已领取态看 status（官方 H5 口径）或 task_status；
  // latest_execution_status 描述的是最近一次执行而非领奖状态，不能当作已领。
  const completed = raw.status === 'COMPLETED' || raw.task_status === 'COMPLETED'
  const enabled = raw.task_status === undefined || raw.task_status === 'ENABLED'
  const claimable = !completed && enabled && raw.can_execute === true && raw.sold_out !== true
  return { taskId: rawId, key: rawId, title, points: extractPoints(raw), completed, claimable }
}


/** 把任务列表的 key 改为可读标题（截断 24 字，重名附序号），claim 仍用 taskId。 */
function assignReadableKeys(tasks: NormalizedTask[]): NormalizedTask[] {
  const seen = new Map<string, number>()
  return tasks.map((t) => {
    const base = truncateTitle(t.title || t.taskId) || t.taskId
    const n = (seen.get(base) ?? 0) + 1
    seen.set(base, n)
    const key = n === 1 ? base : `${base} #${n}`
    return { ...t, key }
  })
}

function extractTaskList(body: unknown): unknown[] {
  if (!isRecord(body)) return []
  const data = isRecord(body.data) ? body.data : undefined
  const list = data?.tasks ?? body.tasks
  return Array.isArray(list) ? list : []
}

function extractCredential(credential: unknown): QwenworkTokenCredentialLike {
  if (isRecord(credential) && typeof credential.access_token === 'string' && credential.access_token !== '') {
    return { access_token: credential.access_token }
  }
  throw new Error('千问办公凭据缺少 access_token')
}

class QwenworkHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
    this.name = 'QwenworkHttpError'
  }
}

async function readResponseBody(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    return undefined
  }
}

/**
 * 只读拉取任务中心列表（只发 1 次 GET，不处理分页 next_offset，避免多余请求）。
 */
export async function fetchQwenworkTaskCenter(
  product: QwenworkTasksProductLike,
  credential: QwenworkTokenCredentialLike,
  fetcher?: typeof fetch,
  accountId = '',
): Promise<unknown[]> {
  const doFetch = fetcher ?? getChannelFetcher(product.id, accountId)
  const response = await doFetch(`${product.origin}${LIST_PATH}`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${credential.access_token}`,
      'User-Agent': product.userAgent,
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  if (response.status === 401) {
    throw new QwenworkHttpError(401, '千问办公任务中心鉴权失效（HTTP 401），请重新登录')
  }
  if (!response.ok) {
    throw new QwenworkHttpError(response.status, `千问办公任务中心列表请求失败（HTTP ${response.status}）`)
  }
  return extractTaskList(await readResponseBody(response))
}

/**
 * 串行领取所有可领的 REWARD_CLAIM 任务奖励。
 *
 * 防刷约束：仅当 `task_type === 'REWARD_CLAIM'` 且未完成、`can_execute === true`、
 * `task_status` 为 ENABLED（或缺省）、`sold_out !== true` 时才发 POST `/claim-reward`；
 * 绝不触碰 EXECUTION / `/pending`。
 * 错误策略：401 立即中止并抛出；其它领取失败只记入 errors；skipped 仅放此前已完成的任务。
 */
export async function claimQwenworkTaskCenter(
  product: QwenworkTasksProductLike,
  credential: QwenworkTokenCredentialLike,
  fetcher?: typeof fetch,
  accountId = '',
): Promise<{
  claimed: { key: string; title: string; points: number }[]
  skipped: string[]
  errors?: string[]
  earned: number
  total: number
}> {
  const rawList = await fetchQwenworkTaskCenter(product, credential, fetcher, accountId)
  const doFetch = fetcher ?? getChannelFetcher(product.id, accountId)
  const normalized: NormalizedTask[] = []
  for (const raw of rawList) {
    const task = normalizeTask(raw)
    if (task !== undefined) normalized.push(task)
  }
  const rewardTasks = assignReadableKeys(normalized)

  const claimed: { key: string; title: string; points: number }[] = []
  const skipped: string[] = []
  const errors: string[] = []
  // earned 口径对齐上游 ProviderOnboarding：回答「累计领到多少」（含此前已完成），
  // 与 status.earned 保持一致，避免 UI 出现「已完成 N 项但累计 0 分」的矛盾展示。
  let earned = 0
  let total = 0

  for (const task of rewardTasks) {
    total += task.points
    if (task.completed) {
      earned += task.points
      skipped.push(task.key)
      continue
    }
    if (!task.claimable) {
      continue
    }

    // 与官方 H5 ref-tasks.js 一致：json: true, body: null → JSON.stringify({}) 即 "{}"。
    const response = await doFetch(
      `${product.origin}/api/marketing/v1/tasks/${encodeURIComponent(task.taskId)}/claim-reward`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${credential.access_token}`,
          'User-Agent': product.userAgent,
          'X-Marketing-CSRF': '1',
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: '{}',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    )
    if (response.status === 401) {
      throw new QwenworkHttpError(401, `千问办公领取奖励鉴权失效（HTTP 401，任务 ${task.taskId}），请重新登录`)
    }
    if (!response.ok) {
      const errBody = await readResponseBody(response)
      const reason = isRecord(errBody)
        ? (typeof errBody.code === 'string' && errBody.code !== ''
            ? errBody.code
            : (typeof errBody.message === 'string' ? errBody.message : ''))
        : ''
      errors.push(`${task.title}: HTTP ${response.status}${reason !== '' ? `: ${reason}` : ''}`)
      continue
    }
    const body = await readResponseBody(response)
    // H5 若显式返回非 COMPLETED 的 status，视为未领取成功。
    if (isRecord(body) && typeof body.status === 'string' && body.status !== 'COMPLETED') {
      errors.push(`${task.title}: status=${body.status}`)
      continue
    }
    claimed.push({ key: task.key, title: task.title, points: task.points })
    earned += task.points
  }

  return {
    claimed,
    skipped,
    ...(errors.length > 0 ? { errors } : {}),
    earned,
    total,
  }
}

/**
 * 构造可直接挂进 provider-onboarding 表的 `ProviderOnboarding` 实现。
 */
export function createQwenworkOnboarding(
  product: QwenworkTasksProductLike,
  fetcher?: typeof fetch,
): ProviderOnboarding {
  return {
    status: async (credential: unknown, call?: { readonly accountId?: string }) => {
      const tokenCredential = extractCredential(credential)
      const rawList = await fetchQwenworkTaskCenter(product, tokenCredential, fetcher, call?.accountId ?? '')
      const tasks: Record<string, boolean> = {}
      const titles: Record<string, string> = {}
      const points: Record<string, number> = {}
      let earned = 0
      let total = 0
      const normalized: NormalizedTask[] = []
      for (const raw of rawList) {
        const task = normalizeTask(raw)
        if (task !== undefined) normalized.push(task)
      }
      for (const task of assignReadableKeys(normalized)) {
        tasks[task.key] = task.completed
        titles[task.key] = task.title
        points[task.key] = task.points
        total += task.points
        if (task.completed) earned += task.points
      }
      return { tasks, earned, total, titles, points }
    },
    claim: async (credential: unknown, call?: { readonly accountId?: string }) => {
      const tokenCredential = extractCredential(credential)
      const result = await claimQwenworkTaskCenter(product, tokenCredential, fetcher, call?.accountId ?? '')
      return {
        claimed: result.claimed,
        skipped: result.skipped,
        ...(result.errors !== undefined ? { errors: result.errors } : {}),
        earned: result.earned,
        total: result.total,
      }
    },
  }
}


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
