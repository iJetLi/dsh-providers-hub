/**
 * 千问办公（Qwenwork）任务中心「每日任务进度」模块（接入 provider-credits 每日签到域）。
 *
 * ## 协议与边界
 * - 千问办公无传统签到端点，每日签到能力挂任务中心 `task_type === 'EXECUTION'` 的每日任务（每日上限 3 个）。
 * - 本模块**只读**：`status()` 与 `claim()` 都不发送任何 POST，绝不伪造桌面会话/对话回合上报。
 * - 每日任务积分需用户在千问办公官方客户端内真实完成对话后由上游结算；`claim()` 在仍有可执行任务时返回
 *   `actionRequired: true` 提示用户前往官方客户端完成，插件不自动领取。
 * - 今日已完成数按「任务绑定会话的 created_at >= 东八区（UTC+08:00）今日零点」精确统计，跨零点历史 COMPLETED 不占用今日额度；
 *   列表里仍有浏览器可执行任务时不再统计（短路为 0，省掉详情/会话 GET），只有无可执行任务时才精确统计。
 * - coversToday（是否覆盖今日、可驱动自动签到水位线）为**混合口径**：服务端显式满额信号 ||（doneToday >= 参考上限 3 且无浏览器可执行任务）；
 *   上游每日任务上限可能随活动调整，本地计数达到参考上限只驱动展示字段 quotaFull 与进度文案，避免硬编码 3 个导致误判今日已全部完成。
 *   `STARTED` 绝不作为满额依据。
 */

import { getChannelFetcher } from './channel-http-client.js'
import { qwenworkGatewayHeaders } from './qwenwork.js'
import type { ClaimOutcome, TaskProgressInfo } from './credits.js'

/** 千问办公任务中心进度选项。 */
export interface QwenworkTaskCheckinOptions {
  readonly now?: () => number
}

/**
 * 千问办公今日任务进度展示信息：
 * - doneToday：按 countTodayCompleted 精确统计的今日完成数（服务端满额分支也用该口径，不再混入昨日 COMPLETED）；
 *   status() 在列表仍有浏览器可执行任务时短路为 0（省掉详情/会话 GET）。
 * - quotaFull：展示用满额（本地今日完成数达到参考上限 3 或服务端显式满额时为 true）。
 * - serverQuotaFull：仅服务端显式满额信号为 true。
 * - actionRequired 只在 outcome 顶层表达「还需前往官方客户端完成」，不在 taskProgress 内。
 */
export type QwenworkTaskProgress = TaskProgressInfo

/** 只读预检结果：status() 绝不发任何 POST。 */
export interface QwenworkTodayProgress {
  /** 当前列表中已确认「今日完成」的 EXECUTION 任务数（按绑定会话 created_at 与东八区零点判定）；存在可执行任务时短路为 0。 */
  readonly doneToday: number
  /** 展示用满额：服务端显式满额信号，或本地今日已完成数达到参考每日上限。 */
  readonly quotaFull: boolean
  /** 混合口径：服务端显式满额信号 ||（doneToday >= 参考上限且无浏览器可执行任务）；驱动自动签到水位线。 */
  readonly coversToday: boolean
  readonly active: true
  readonly taskProgress: QwenworkTaskProgress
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
export const QWENWORK_DAILY_QUOTA = 3
const DAILY_QUOTA = QWENWORK_DAILY_QUOTA
const LIST_URL_PATH = '/api/marketing/v1/campaigns/task-center/tasks?include=task-center-presentation&defer_repeat_rewards=true&include_reward_claims=true'
const PRECHECK_TIMEOUT_MS = 15_000

/**
 * 满额信号键。
 *
 * ⚠️ 2026-12-28 双审 P3：**去掉了泛化的 `quota_exceeded`** —— 网关的「请求配额用尽」
 * 也可能用这个词，误命中会把「今天还有任务」判成「今日已满」并推进水位线。
 * 只保留带 `daily` / `DAILY` 语义的键（每日任务额度）。
 */
const QUOTA_FLAG_KEYS = ['daily_limit_reached', 'daily_quota_exceeded'] as const
const QUOTA_CODE_VALUES: ReadonlySet<string> = new Set([
  'DAILY_LIMIT_REACHED',
  'DAILY_QUOTA_EXCEEDED',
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

/**
 * 时间字段容错解析（毫秒 / 秒 / ISO 字符串三态），返回毫秒时间戳；无法解析返回 undefined。
 * 数字或纯数字字符串 < 1e12 视为秒（10 位秒 vs 13 位毫秒：1e12 ms ≈ 2001-09，秒值到 1e12 已是公元 33658 年）；
 * 其余字符串走 Date.parse（保持 `-100` 等由 V8 解析的历史行为不变）。
 */
function parseTimeMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value >= 1e12 ? value : value * 1000
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const asNumber = Number(value)
    if (Number.isFinite(asNumber) && /^\d+$/.test(value.trim())) {
      return asNumber >= 1e12 ? asNumber : asNumber * 1000
    }
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

/**
 * 固定东八区（UTC+08:00）的「今日」零点毫秒时间戳。
 * 上游任务中心按东八区日重置配额，宿主本地时区（TZ=UTC-5 / UTC+14 等）不得影响判定。
 */
export function qwenworkTodayStartMs(nowMs: number = Date.now()): number {
  return Math.floor((nowMs + 8 * 3600_000) / 86400_000) * 86400_000 - 8 * 3600_000
}

/** 浏览器（web 平台）当前可执行的 EXECUTION 任务判定；导出仅供单测锁定 `next_executable_at` 边界。 */
export function isBrowserExecutableExec(t: Record<string, unknown>, nowMs: number = Date.now()): boolean {
  const extra = isCheckinRecord(t.extra) ? t.extra : undefined
  const platforms = extra && Array.isArray(extra.allowed_platforms) ? extra.allowed_platforms : []
  const browserAllowed = platforms.length === 0 || platforms.includes('web')
  // next_executable_at 非空且晚于 now → 当前不可执行（冷却/下一次可执行时间）；为空、过去或不可解析则不阻断。
  const nextExecutableAtMs = parseTimeMs(t.next_executable_at)
  if (nextExecutableAtMs !== undefined && nextExecutableAtMs > nowMs) return false
  return (
    t.task_type === 'EXECUTION' &&
    t.task_status === 'ENABLED' &&
    t.can_execute === true &&
    t.sold_out !== true &&
    browserAllowed &&
    !isExecCompleted(t)
  )
}

function resolveGatewayBaseUrl(product: { readonly origin: string; readonly gatewayBaseUrl: string }): string {
  if (typeof product.origin !== 'string' || product.origin.trim() === '') {
    throw new Error('千问办公缺少 origin，无法确定任务中心列表地址')
  }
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
   * 再查 /api/chat-sessions/{id} 的 created_at 判断是否 >= 东八区（UTC+08:00）今日零点。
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
    const sinceMs = qwenworkTodayStartMs(now())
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
      /**
       * ⚠️⚠️ 时间字段要**容错**（双审 P2，2026-12-28）：
       *
       * 旧实现只接受 `typeof === 'string'` 且 `Date.parse` 成功的 ISO 值。实测后果：
       * - `completed_at` 是**数字毫秒/秒**（或数字字符串）时会被静默忽略 ⇒ 回退到会话
       *   `created_at` ⇒ 可**少算今日**（会话是昨天）或**多算昨日**（会话是今天）；
       * - 只有 `detail.created_at` 而 `completed_at` 缺失时，明明拿到了时间也不采纳。
       *
       * 现在按「毫秒 / 秒 / ISO 字符串」三态解析，并把 `detail.created_at` 作为同一优先级的兜底。
       */
      const completedAtMs = parseTimeMs(detail.completed_at) ?? parseTimeMs(detail.finished_at) ?? parseTimeMs(detail.created_at)
      if (completedAtMs !== undefined) return completedAtMs >= sinceMs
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
    const executableNow = taskRecords.filter((t) => isBrowserExecutableExec(t, now()))
    const serverFullSignal = isQuotaFullSignal(listBody)
    // A-P2：仅在「无服务端满额信号且仍有可执行任务」时，coversToday 必为 false（与 doneToday 无关），
    // 短路跳过 countTodayCompleted 的详情/会话 GET，避免预检路径白查；
    // 若存在服务端满额信号，必须精确统计 doneToday——否则骨架 precheck 会把本 taskProgress
    // 直接透传给前端 already-claimed，导致「已满额但显示 0/3」与 claim() 的真实计数自相矛盾。
    const { doneToday, diagnostics } = (!serverFullSignal && executableNow.length > 0)
      ? { doneToday: 0, diagnostics: [] as string[] }
      : await countTodayCompleted(taskRecords, doFetch, authHeaders)

    if (serverFullSignal) {
      return {
        active: true,
        doneToday,
        quotaFull: true,
        coversToday: true,
        taskProgress: { dailyQuota: DAILY_QUOTA, doneToday, quotaFull: true, serverQuotaFull: true },
        ...(diagnostics.length > 0 ? { diagnostics } : {}),
      }
    }
    /**
     * ⚠️⚠️ **混合口径**（2026-12-28 双审后修订 PR #336 的「只认服务端信号」）：
     * `coversToday = 服务端显式满额信号 ||（doneToday >= DAILY_QUOTA **且** 没有可执行任务）`。
     *
     * 为什么不能只认服务端信号：那三个键（`daily_limit_reached` / `daily_quota_exceeded` /
     * `quota_exceeded`）在**唯一真机 fixture**（`tests/fixtures/qwenwork/task-center-cn.json`）
     * 里**一个都不存在**，一直是猜测。若上游从不发，`coversToday` 永远 false ⇒
     * 自动签到水位线永不推进 ⇒ 每轮先 `status()` 再白跑一次 `claim()`：实测
     * **26.5 小时 64 轮 / 512 次 GET**，且跨日继续（退避封顶 30 分钟后无限重试）。
     *
     * 为什么本地兜底要带「没有可执行任务」：这才是 PR #336 想要的「不随配额漂移」——
     * 上游把每日上限从 3 提到 5、当天还剩 2 个可执行任务时，`doneToday=3` **不会**被判满；
     * 只有「已达参考上限**且**确实没任务可做」才算今天完结。两边都不会误判。
     */
    // 注：executableNow.length === 0 在非服务端满额分支属防御性条件（短路分支 doneToday=0 时已恒假，保留防后续改动误伤）。
    const quotaFull = doneToday >= DAILY_QUOTA
    const coversToday = quotaFull && executableNow.length === 0
    return {
      active: true,
      doneToday,
      quotaFull,
      coversToday,
      taskProgress: { dailyQuota: DAILY_QUOTA, doneToday, quotaFull, serverQuotaFull: false },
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
    const executable = taskRecords.filter((t) => isBrowserExecutableExec(t, now()))
    // A-P2：满额分支与本地分支共用同一次精确统计（原先两处调用二选一，合并为分支之前一次）。
    const { doneToday } = await countTodayCompleted(taskRecords, doFetch, authHeaders)

    if (isQuotaFullSignal(listBody)) {
      return {
        kind: 'already-claimed',
        message: '今日任务奖励额度已满（服务端已确认满额）',
        coversToday: true,
        taskProgress: { dailyQuota: DAILY_QUOTA, doneToday, quotaFull: true, serverQuotaFull: true },
      }
    }
    const quotaFull = doneToday >= DAILY_QUOTA
    if (executable.length > 0) {
      return {
        kind: 'inactive',
        message: `今日已完成 ${doneToday} 个任务（每日上限参考 ${DAILY_QUOTA} 个）；千问办公任务中心的任务需要在官方客户端内真实完成对话后才会结算积分，请前往官方客户端完成今日任务（插件不再自动领取）`,
        actionRequired: true,
        coversToday: false,
        taskProgress: { dailyQuota: DAILY_QUOTA, doneToday, quotaFull, serverQuotaFull: false },
      }
    }
    if (doneToday >= DAILY_QUOTA) {
      // 已达参考上限且**没有可执行任务** ⇒ 与 `status()` 同口径判「今天已完结」（本地兜底水位线）。
      return {
        kind: 'already-claimed',
        message: `本地今日已完成 ${doneToday} 个任务且已无可执行任务（未收到服务端满额确认，按本地参考上限记今日已完结）`,
        coversToday: true,
        taskProgress: { dailyQuota: DAILY_QUOTA, doneToday, quotaFull: true, serverQuotaFull: false },
      }
    }
    return {
      kind: 'inactive',
      message: '当前暂无需要前往官方客户端完成的任务',
      coversToday: false,
      taskProgress: { dailyQuota: DAILY_QUOTA, doneToday, quotaFull: false, serverQuotaFull: false },
    }
  }

  return { claim, status }
}
