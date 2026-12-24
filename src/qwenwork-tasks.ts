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
