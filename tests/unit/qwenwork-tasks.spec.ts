import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { QWENWORK_DAILY_QUOTA, createQwenworkTaskCheckin, isBrowserExecutableExec, qwenworkTodayStartMs } from '../../src/qwenwork-tasks.js'

const product: Parameters<typeof createQwenworkTaskCheckin>[0] = {
  id: 'qwenwork',
  origin: 'https://qwenwork.example.test',
  gatewayBaseUrl: 'https://gateway.example.test',
  userAgent: 'QwenWork/2.9.1 (Windows; x64)',
}
const credential = { access_token: 'test-access-token' }

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

function makeRewardTask(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    task_id: 'rc_default',
    name: '领取测试奖励',
    task_type: 'REWARD_CLAIM',
    task_status: 'ENABLED',
    status: 'STARTED',
    can_execute: true,
    sold_out: false,
    benefits: [{ benefit_type: 'POINTS', quantity: 50 }],
    ...overrides,
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('createQwenworkTaskCheckin', () => {
  const ORIGIN = 'https://qwenwork.example.test'
  const LIST_URL = `${ORIGIN}/api/marketing/v1/campaigns/task-center/tasks?include=task-center-presentation&defer_repeat_rewards=true&include_reward_claims=true`

  function makeExecTask(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      task_id: id,
      title: '任务 ' + id,
      task_type: 'EXECUTION',
      task_status: 'ENABLED',
      can_execute: true,
      sold_out: false,
      extra: null,
      benefits: [{ benefit_type: 'POINTS', quantity: 30 }],
      ...overrides,
    }
  }

  interface MockPlan {
    tasks?: unknown[]
    listStatus?: number
    listBody?: unknown
    listThrow?: boolean
    onList?: (callCount: number) => unknown
    sessionCreatedAt?: string
    detailMap?: Record<string, unknown>
    detailStatusMap?: Record<string, number>
    sessionStatus?: number
    optionsOverride?: Record<string, unknown>
  }

  function makeHarness(plan: MockPlan) {
    const calls: Array<{ url: string; init: RequestInit }> = []
    let listCalls = 0
    const spy = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      calls.push({ url, init: init ?? {} })
      const method = init?.method ?? 'GET'
      if (method !== 'GET') throw new Error('read-only module must never issue non-GET: ' + method + ' ' + url)
      if (url === LIST_URL) {
        listCalls += 1
        if (plan.listThrow) throw new Error('network down')
        if (plan.listStatus && plan.listStatus !== 200) return jsonResponse({ message: 'server error' }, plan.listStatus)
        const fromHook = plan.onList?.(listCalls)
        if (fromHook !== undefined) return jsonResponse(fromHook)
        return jsonResponse(plan.listBody ?? { tasks: plan.tasks ?? [] })
      }
      if (url.includes('/api/chat-sessions/')) {
        if (plan.sessionStatus && plan.sessionStatus !== 200) return jsonResponse({ message: 'error' }, plan.sessionStatus)
        return jsonResponse({ created_at: plan.sessionCreatedAt ?? new Date(1_700_000_000_000).toISOString() })
      }
      if (url.includes('/api/marketing/tasks/')) {
        const id = decodeURIComponent(url.split('/').pop()!)
        const st = plan.detailStatusMap?.[id]
        if (st && st !== 200) return jsonResponse({ message: 'error' }, st)
        const detail = plan.detailMap?.[id]
        if (detail !== undefined) return jsonResponse(detail)
        return jsonResponse({ task_id: id, session_id: 'sess-' + id })
      }
      throw new Error('unexpected request: ' + method + ' ' + url)
    })
    const checkin = createQwenworkTaskCheckin(product, spy as unknown as typeof fetch, {
      now: () => 1_700_000_000_000,
      ...(plan.optionsOverride ?? {}),
    })
    return { checkin, spy, calls, posts: () => calls.filter((c) => (c.init.method ?? 'GET') !== 'GET') }
  }

  it('1) 缺 access_token → failed 且 fetch 零调用', async () => {
    const h = makeHarness({ tasks: [makeExecTask('t1')] })
    const res = await h.checkin.claim({})
    expect(res).toEqual({ kind: 'failed', code: 401, message: '千问办公凭据缺少 access_token' })
    expect(h.spy).not.toHaveBeenCalled()
  })

  it('2) 30 个可执行 EXECUTION：claim 零 POST，返回 inactive + actionRequired:true 提示去官方客户端', async () => {
    const tasks = Array.from({ length: 30 }, (_, i) => makeExecTask(`t${i + 1}`))
    const h = makeHarness({ tasks })
    const res = await h.checkin.claim(credential, { accountId: 'acc-1' })
    expect(res.kind).toBe('inactive')
    if (res.kind === 'inactive') {
      expect(res.actionRequired).toBe(true)
      expect(res.message).toContain('官方客户端')
    }
    expect(h.posts()).toHaveLength(0)
    expect(h.calls.every((c) => (c.init.method ?? 'GET') === 'GET')).toBe(true)
  })

  it('3) 无可执行任务（desktop 专属 / SHARE / EXTERNAL）→ 普通 inactive（无 actionRequired）、零 POST', async () => {
    const h = makeHarness({
      tasks: [
        makeExecTask('t1', { extra: { allowed_platforms: ['desktop'] } }),
        makeExecTask('t2', { task_type: 'SHARE' }),
        makeExecTask('t3', { task_type: 'EXTERNAL' }),
      ],
    })
    const res = await h.checkin.claim(credential)
    expect(res.kind).toBe('inactive')
    if (res.kind === 'inactive') expect(res.actionRequired).toBeFalsy()
    expect(h.posts()).toHaveLength(0)
  })

  it('4) DISABLED / can_execute=false / sold_out=true / 已完成被跳过；allowed_platforms=[] 与含 web 视为可执行', async () => {
    const h = makeHarness({
      tasks: [
        makeExecTask('dis', { task_status: 'DISABLED' }),
        makeExecTask('cant', { can_execute: false }),
        makeExecTask('sold', { sold_out: true }),
        makeExecTask('done', { latest_execution_status: 'COMPLETED' }),
        makeExecTask('emptyPlat', { extra: { allowed_platforms: [] } }),
        makeExecTask('webPlat', { extra: { allowed_platforms: ['web', 'desktop'] } }),
      ],
    })
    const res = await h.checkin.claim(credential)
    expect(res.kind).toBe('inactive')
    if (res.kind === 'inactive') expect(res.actionRequired).toBe(true)
    expect(h.posts()).toHaveLength(0)
  })

  it('5) 列表 body.data.tasks 包裹格式可正常解析，仍返回 actionRequired 提示', async () => {
    const h = makeHarness({ listBody: { data: { tasks: [makeExecTask('t1')] } } })
    const res = await h.checkin.claim(credential)
    expect(res.kind).toBe('inactive')
    if (res.kind === 'inactive') expect(res.actionRequired).toBe(true)
  })

  it('6) 空任务列表 → inactive（无 actionRequired），零 POST', async () => {
    const h = makeHarness({ tasks: [] })
    const res = await h.checkin.claim(credential)
    expect(res.kind).toBe('inactive')
    if (res.kind === 'inactive') expect(res.actionRequired).toBeFalsy()
    expect(h.posts()).toHaveLength(0)
  })

  it('7) 列表接口返回 500 → failed 且 code=500，零写请求', async () => {
    const h = makeHarness({ listStatus: 500 })
    const res = await h.checkin.claim(credential)
    expect(res.kind).toBe('failed')
    if (res.kind === 'failed') expect(res.code).toBe(500)
    expect(h.posts()).toHaveLength(0)
  })

  it.each([401, 403])('8) 列表接口返回 %i → failed 且 code=%i（鉴权语义不丢），零写请求', async (status) => {
    const h = makeHarness({ listStatus: status })
    const res = await h.checkin.claim(credential)
    expect(res.kind).toBe('failed')
    if (res.kind === 'failed') {
      expect(res.code).toBe(status)
      expect(res.message).toContain(String(status))
    }
    expect(h.posts()).toHaveLength(0)
  })

  it('9) 列表请求抛异常 → failed 且 code=-1，零写请求', async () => {
    const h = makeHarness({ listThrow: true })
    const res = await h.checkin.claim(credential)
    expect(res.kind).toBe('failed')
    if (res.kind === 'failed') {
      expect(res.code).toBe(-1)
      expect(res.message).toContain('network down')
    }
    expect(h.posts()).toHaveLength(0)
  })

  /** ⚠️ 保留 master（rc.37）里那条「HTTP 200 + 业务错误信封」守卫 —— PR #336 未覆盖这一格。 */
  it('10c) HTTP 200 + 业务错误信封 ⇒ failed（不得吞成「无任务」）', async () => {
    const h = makeHarness({ listBody: { code: 500, message: '系统繁忙', data: null } })
    const res = await h.checkin.claim(credential)
    expect(res.kind, '真故障必须暴露，不能被当成「暂无任务」').toBe('failed')
    expect((res as { code?: number }).code).toBe(500)
    expect(String((res as { message?: string }).message)).toContain('系统繁忙')
    expect(h.posts()).toHaveLength(0)
  })

  /**
   * ⚠️⚠️ **口径修订（2026-12-28 双审后）**：原 PR #336 要求「只认服务端信号，本地达成也不算」，
   * 但两份审计实测：那三个满额键在**唯一真机 fixture** 里一个都不存在 ⇒ `coversToday` 永远 false
   * ⇒ 自动签到 26.5 小时 64 轮 / 512 次 GET 空转、跨日不停。
   * ⇒ 改为**混合口径**：服务端信号 ||（`doneToday >= 3` **且**无可执行任务）。
   * 本用例就是「本地兜底生效」那一格。
   */
  it('10) doneToday >= 3 且无可执行任务、无服务端信号 → 本地兜底判今日完结（already-claimed + coversToday:true）', async () => {
    const h = makeHarness({
      tasks: [
        makeExecTask('d1', { latest_execution_status: 'COMPLETED', can_execute: false, completion_rewards: { points: 30 } }),
        makeExecTask('d2', { latest_execution_status: 'COMPLETED', can_execute: false, completion_rewards: { points: 30 } }),
        makeExecTask('d3', { latest_execution_status: 'COMPLETED', can_execute: false, completion_rewards: { points: 30 } }),
      ],
      detailMap: {
        d1: { session_id: 'sess-d1', completed_at: new Date(1_700_000_000_000).toISOString() },
        d2: { session_id: 'sess-d2', completed_at: new Date(1_700_000_000_000).toISOString() },
        d3: { session_id: 'sess-d3', completed_at: new Date(1_700_000_000_000).toISOString() },
      },
    })
    const res = await h.checkin.claim(credential)
    expect(res.kind, '本地兜底：达参考上限且无可执行任务 ⇒ 记今日完结').toBe('already-claimed')
    expect(res.coversToday).toBe(true)
    const tp = res.taskProgress
    expect(tp?.doneToday).toBe(3)
    expect(tp?.quotaFull).toBe(true)
    expect(tp?.serverQuotaFull, '本地兜底不得冒充服务端确认').not.toBe(true)
    expect((res as { message?: string }).message).toContain('未收到服务端满额确认')
    expect(h.posts()).toHaveLength(0)
  })

  /**
   * ⚠️⚠️ 双审「测试盲区」（2026-12-28）：原 PR 的 `data` 嵌套满额与 `code` 字符串满额
   * **完全无用例** —— 删掉实现仍 446 全绿。这两格补上。
   */
  it.each([
    ['顶层字段', { daily_limit_reached: true }],
    ['data 一层嵌套', { data: { daily_limit_reached: true } }],
    ['业务码 DAILY_LIMIT_REACHED', { code: 'DAILY_LIMIT_REACHED' }],
    ['data.error_code TASK_DAILY_LIMIT', { data: { error_code: 'TASK_DAILY_LIMIT' } }],
  ])('10d) 满额信号形状：%s → coversToday:true、claim already-claimed', async (_name, extra) => {
    const h = makeHarness({ listBody: { ...(extra as Record<string, unknown>), tasks: [makeExecTask('t1')] } })
    const st = await h.checkin.status(credential)
    expect(st.coversToday, '满额信号必须被识别').toBe(true)
    const res = await h.checkin.claim(credential)
    expect(res.kind).toBe('already-claimed')
    expect(h.posts()).toHaveLength(0)
  })

  /**
   * ⚠️ 反例（双审 P3）：泛化的 `QUOTA_EXCEEDED` / `quota_exceeded` 已从判据里移除 ——
   * 网关的「请求配额用尽」也用这个词，误命中会把「今天还有任务」判成已满。
   */
  it.each([
    ['顶层 code QUOTA_EXCEEDED', { code: 'QUOTA_EXCEEDED' }],
    ['顶层 quota_exceeded:true', { quota_exceeded: true }],
    ['字符串 true（非布尔）', { daily_limit_reached: 'true' }],
    ['深层 data.data 嵌套', { data: { data: { daily_limit_reached: true } } }],
  ])('10e) 不该算满额：%s', async (_name, extra) => {
    const h = makeHarness({ listBody: { ...(extra as Record<string, unknown>), tasks: [makeExecTask('t1')] } })
    const st = await h.checkin.status(credential)
    expect(st.coversToday, '过宽的判据会误推进水位线').toBe(false)
  })

  /**
   * ⚠️ 双审 P2：时间字段容错 —— 数字毫秒 / 数字秒 / 数字字符串 / detail.created_at 兜底。
   * 旧实现只认 ISO 字符串，其余静默回退到会话 `created_at`，会少算今日或多算昨日。
   */
  it('10f) doneToday 接受数字时间戳与 detail.created_at 兜底', async () => {
    const nowMs = 1_700_000_000_000
    const todayIso = new Date(nowMs).toISOString()
    const msToday = nowMs - 60_000
    const secYesterday = Math.floor((nowMs - 86_400_000) / 1000)
    const cases: Array<[string, Record<string, unknown>, number]> = [
      ['completed_at 数字毫秒（今日）', { completed_at: msToday }, 1],
      ['completed_at 数字秒（昨天）', { completed_at: secYesterday }, 0],
      ['completed_at 数字字符串（今日毫秒）', { completed_at: String(msToday) }, 1],
      ['无 completed_at，detail.created_at 今日', { created_at: todayIso }, 1],
    ]
    for (const [name, detail, expected] of cases) {
      const h = makeHarness({
        tasks: [makeExecTask('d1', { latest_execution_status: 'COMPLETED', can_execute: false, completion_rewards: { points: 30 } })],
        detailMap: { d1: { session_id: 'sess-d1', ...detail } },
      })
      const st = await h.checkin.status(credential)
      expect(st.doneToday, name).toBe(expected)
    }
  })

  it('11) 服务端显式 daily_limit_reached:true → already-claimed，零 POST', async () => {
    const h = makeHarness({
      listBody: {
        daily_limit_reached: true,
        tasks: [
          makeExecTask('d1', { latest_execution_status: 'COMPLETED', can_execute: false }),
          makeExecTask('t1'),
        ],
      },
    })
    const res = await h.checkin.claim(credential)
    expect(res.kind).toBe('already-claimed')
    expect(res.coversToday).toBe(true)
    expect((res as { message?: string }).message).toBe('今日任务奖励额度已满（服务端已确认满额）')
    expect(res.taskProgress).toEqual({ dailyQuota: 3, doneToday: 1, quotaFull: true, serverQuotaFull: true })
    expect(h.posts()).toHaveLength(0)
  })

  it('12) 3 个已完成的 REWARD_CLAIM 不计入 EXECUTION 额度 → 仍可执行 → inactive + actionRequired', async () => {
    const h = makeHarness({
      tasks: [
        makeRewardTask({ task_id: 'rc1', status: 'COMPLETED' }),
        makeRewardTask({ task_id: 'rc2', status: 'COMPLETED' }),
        makeRewardTask({ task_id: 'rc3', status: 'COMPLETED' }),
        makeExecTask('t1'),
      ],
    })
    const res = await h.checkin.claim(credential)
    expect(res.kind).toBe('inactive')
    if (res.kind === 'inactive') expect(res.actionRequired).toBe(true)
  })

  it('13) 今日已完成 1 个、其余不可执行（executable 为空）→ 普通 inactive、零 POST', async () => {
    const h = makeHarness({
      tasks: [
        makeExecTask('done1', { latest_execution_status: 'COMPLETED', can_execute: false, completion_rewards: { points: 30 } }),
        makeExecTask('desktop1', { extra: { allowed_platforms: ['desktop'] } }),
      ],
    })
    const res = await h.checkin.claim(credential)
    expect(res.kind).toBe('inactive')
    if (res.kind === 'inactive') expect(res.actionRequired).toBeFalsy()
    expect(h.posts()).toHaveLength(0)
  })

  it('14) 跨零点历史 COMPLETED 任务（绑定昨天创建的会话）不误判今日已满 → claim 仍返回 actionRequired', async () => {
    const nowMs = new Date('2026-12-26T10:00:00+08:00').getTime()
    const yesterdayMs = new Date('2026-12-25T18:09:41.774+08:00').getTime()
    const doneTask = (id: string) => makeExecTask(id, {
      latest_execution_status: 'COMPLETED',
      can_execute: false,
      completion_rewards: { points: 30 },
    })
    const h = makeHarness({
      tasks: [doneTask('old1'), doneTask('old2'), doneTask('old3'), makeExecTask('new1')],
      sessionCreatedAt: new Date(yesterdayMs).toISOString(),
      optionsOverride: { now: () => nowMs },
    })
    const res = await h.checkin.claim(credential)
    expect(res.kind).toBe('inactive')
    if (res.kind === 'inactive') expect(res.actionRequired).toBe(true)
    expect(h.posts()).toHaveLength(0)
  })

  it('15) status() 绝不发出任何 POST；coversToday = 服务端信号 ||（达阈值且无可执行任务）', async () => {
    const calls: Array<{ url: string; method: string }> = []
    let listBody: unknown = { tasks: [makeExecTask('done1', { latest_execution_status: 'COMPLETED', can_execute: false }), makeExecTask('t1')] }
    const spy = vi.fn(async (input: unknown, init?: RequestInit) => {
      const method = init?.method ?? 'GET'
      const url = String(input)
      calls.push({ url, method })
      if (method === 'POST') throw new Error('status() must never issue POST: ' + url)
      if (url.includes('/api/chat-sessions/')) {
        return jsonResponse({ created_at: new Date(1_700_000_000_000).toISOString() })
      }
      if (url.includes('/api/marketing/tasks/')) {
        return jsonResponse({ session_id: 'sess-' + url.split('/').pop() })
      }
      return jsonResponse(listBody)
    })
    const checkin = createQwenworkTaskCheckin(product, spy as unknown as typeof fetch, { now: () => 1_700_000_000_000 })
    const s1 = await checkin.status(credential)
    expect(s1.active).toBe(true)
    expect(s1.coversToday).toBe(false)
    expect(s1.quotaFull).toBe(false)
    expect(calls.some((c) => c.method === 'POST')).toBe(false)

    listBody = { daily_limit_reached: true, tasks: [makeExecTask('t1')] }
    const s2 = await checkin.status(credential)
    expect(s2.coversToday).toBe(true)
    expect(s2.quotaFull).toBe(true)

    listBody = {
      tasks: [
        makeExecTask('d1', { latest_execution_status: 'COMPLETED', can_execute: false }),
        makeExecTask('d2', { status: 'COMPLETED', can_execute: false }),
        makeExecTask('d3', { latest_execution_status: 'COMPLETED', can_execute: false }),
        makeExecTask('d4-desktop', { latest_execution_status: 'COMPLETED', can_execute: false, extra: { allowed_platforms: ['desktop'] } }),
      ],
    }
    const s3 = await checkin.status(credential)
    expect(s3.quotaFull).toBe(true)
    // ⚠️ 口径修订（2026-12-28 双审后）：达参考上限**且无可执行任务** ⇒ 本地兜底也判今日完结
    expect(s3.coversToday).toBe(true)
    expect(s3.doneToday).toBe(4)
    expect(s3.taskProgress).toEqual({ dailyQuota: 3, doneToday: 4, quotaFull: true, serverQuotaFull: false })
    expect(s2.taskProgress).toEqual({ dailyQuota: 3, doneToday: 0, quotaFull: true, serverQuotaFull: true })

    await expect(checkin.status({})).rejects.toThrow()
  })

  it('16) status() 跨零点历史 COMPLETED（会话昨天）→ doneToday=0、coversToday=false', async () => {
    const nowMs = new Date('2026-12-26T10:00:00+08:00').getTime()
    const yesterdayMs = new Date('2026-12-25T18:09:41.774+08:00').getTime()
    const doneTask = (id: string) => makeExecTask(id, {
      latest_execution_status: 'COMPLETED',
      can_execute: false,
      completion_rewards: { points: 30 },
    })
    const h = makeHarness({
      tasks: [doneTask('old1'), doneTask('old2'), doneTask('old3'), makeExecTask('new1')],
      sessionCreatedAt: new Date(yesterdayMs).toISOString(),
      optionsOverride: { now: () => nowMs },
    })
    const st = await h.checkin.status(credential)
    expect(st.doneToday).toBe(0)
    expect(st.quotaFull).toBe(false)
    expect(st.coversToday).toBe(false)
  })

  it('17) status() 详情查询失败保守降级：不计入 doneToday 且 diagnostics 非空', async () => {
    const h = makeHarness({
      tasks: [
        makeExecTask('d1', { latest_execution_status: 'COMPLETED', can_execute: false, completion_rewards: { points: 30 } }),
        makeExecTask('d2', { latest_execution_status: 'COMPLETED', can_execute: false, completion_rewards: { points: 30 } }),
        makeExecTask('d3', { latest_execution_status: 'COMPLETED', can_execute: false, completion_rewards: { points: 30 } }),
      ],
      detailStatusMap: { d1: 500, d2: 500, d3: 500 },
    })
    const st = await h.checkin.status(credential)
    expect(st.doneToday).toBe(0)
    expect(st.quotaFull).toBe(false)
    expect(st.coversToday).toBe(false)
    expect(st.diagnostics?.length ?? 0).toBeGreaterThan(0)
  })

  it('18) status() 详情同时含顶层状态与 data 对象时顶层优先（顶层 COMPLETED 计完成）', async () => {
    const h = makeHarness({
      tasks: [
        makeExecTask('d1', { latest_execution_status: 'COMPLETED', can_execute: false, completion_rewards: { points: 30 } }),
      ],
      detailMap: { d1: { latest_execution_status: 'COMPLETED', status: 'STARTED', data: { status: 'STARTED', session_id: 'sess-d1' } } },
    })
    const st = await h.checkin.status(credential)
    expect(st.doneToday).toBe(1)
    expect(st.coversToday).toBe(false)
  })

  it('19) status() 列表鉴权失败抛出；列表 500 抛出；会话查询失败保守降级', async () => {
    const h401 = makeHarness({ listStatus: 401 })
    await expect(h401.checkin.status(credential)).rejects.toThrow(/401/)
    const h500 = makeHarness({ listStatus: 500 })
    await expect(h500.checkin.status(credential)).rejects.toThrow(/500/)
    const hSession = makeHarness({
      tasks: [
        makeExecTask('d1', { latest_execution_status: 'COMPLETED', can_execute: false, completion_rewards: { points: 30 } }),
      ],
      sessionStatus: 500,
    })
    const st = await hSession.checkin.status(credential)
    expect(st.doneToday).toBe(0)
    expect(st.diagnostics?.length ?? 0).toBeGreaterThan(0)
  })

  it('20) 固定种子属性测试（mulberry32，2000 轮）：claim 恒零 POST，coversToday = 服务端信号 ||（达阈值且无可执行任务）', async () => {
    function mulberry32(seed: number): () => number {
      let a = seed >>> 0
      return () => {
        a = (a + 0x6d2b79f5) >>> 0
        let t = a
        t = Math.imul(t ^ (t >>> 15), t | 1)
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
      }
    }
    const rand = mulberry32(20261228)
    const nowMs = 1_700_000_000_000
    const todayIso = new Date(nowMs - 3600_000).toISOString()
    const yesterdayIso = new Date(nowMs - 86_400_000).toISOString()
    for (let iter = 0; iter < 2000; iter++) {
      const taskCount = Math.floor(rand() * 8)
      const tasks: Record<string, unknown>[] = []
      const sessionCreated = new Map<string, string>()
      let todayCompletedExpected = 0
      for (let i = 0; i < taskCount; i++) {
        const isReward = rand() < 0.25
        const done = rand() < 0.4
        const isYesterday = done && rand() < 0.4
        const id = (isReward ? 'rc' : 'ex') + i
        const sessionId = 'sess-' + id + '-' + iter
        sessionCreated.set(sessionId, isYesterday ? yesterdayIso : todayIso)
        if (done && !isReward && !isYesterday) todayCompletedExpected++
        tasks.push({
          task_id: id,
          title: '任务' + id,
          task_type: isReward ? 'REWARD_CLAIM' : 'EXECUTION',
          task_status: 'ENABLED',
          can_execute: !done,
          sold_out: false,
          status: done ? 'COMPLETED' : 'STARTED',
          latest_execution_status: done ? 'COMPLETED' : undefined,
          completion_rewards: done ? { points: 30 } : undefined,
        })
      }
      const limitSignal = todayCompletedExpected >= 3 && rand() < 0.5
      const spy = vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = String(input)
        const method = init?.method ?? 'GET'
        if (method !== 'GET') throw new Error('POST forbidden at iter ' + iter + ': ' + url)
        if (url === LIST_URL) return jsonResponse(limitSignal ? { daily_limit_reached: true, tasks } : { tasks })
        if (url.includes('/api/chat-sessions/')) {
          const sid = decodeURIComponent(url.split('/').pop()!)
          return jsonResponse({ created_at: sessionCreated.get(sid) ?? yesterdayIso })
        }
        if (url.includes('/api/marketing/tasks/')) {
          const id = decodeURIComponent(url.split('/').pop()!)
          return jsonResponse({ latest_execution_status: 'COMPLETED', session_id: 'sess-' + id + '-' + iter })
        }
        return jsonResponse({})
      })
      const checkin = createQwenworkTaskCheckin(product, spy as unknown as typeof fetch, { now: () => nowMs })
      const res = await checkin.claim(credential)
      const coversTrue = res.kind === 'already-claimed' ? (res.coversToday ?? true) : res.coversToday === true
      /**
       * ⚠️ 口径修订（双审后）：`coversToday = 服务端信号 ||（todayCompleted >= 3 且**无可执行任务**）`。
       * 不能只认服务端信号 —— 那三个键真机 fixture 里不存在 ⇒ 自动签到会无限空转
       * （实测 26.5h / 64 轮 / 512 次 GET）。也不能只认本地计数（会随配额漂移）。
       */
      const noExecutable = tasks.filter((t) => t.can_execute === true).length === 0
      const expected = limitSignal || (todayCompletedExpected >= 3 && noExecutable)
      expect(coversTrue, 'T-P1 failed at iter ' + iter).toBe(expected)
      expect(res.kind === 'claimed').toBe(false)
      const posts = spy.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === 'POST').length
      expect(posts).toBe(0)
    }
  })

  it('21) 任务中心请求统一带网关头（User-Agent / x-client-source / x-mule-language）', async () => {
    const seen: Array<Record<string, string>> = []
    const spy = vi.fn(async (_input: unknown, init?: RequestInit) => {
      const headers: Record<string, string> = {}
      new Headers(init?.headers).forEach((v, k) => { headers[k.toLowerCase()] = v })
      seen.push(headers)
      const url = String(_input)
      if (url.includes('/task-center/tasks')) return jsonResponse({ tasks: [] })
      return jsonResponse({})
    })
    const prod = { ...product, userAgent: 'QwenWork/2.9.1 (Windows; x64)' }
    const checkin = createQwenworkTaskCheckin(prod, spy as unknown as typeof fetch)
    await checkin.status(credential).catch(() => {})
    expect(seen.length).toBeGreaterThan(0)
    for (const h of seen) {
      expect(h['user-agent']).toBe('QwenWork/2.9.1 (Windows; x64)')
      expect(h['x-client-source']).toBe('desktop')
      expect(h['x-mule-language']).toBe('zh-CN')
    }
  })

  it('22) gatewayBaseUrl 缺失时直接抛错，绝不回退写死的默认地址', () => {
    const prod = { id: 'qwenwork', origin: 'https://qwenwork.cn' } as unknown as Parameters<typeof createQwenworkTaskCheckin>[0]
    expect(() => createQwenworkTaskCheckin(prod)).toThrow(/gatewayBaseUrl/)
  })

  it('23) doneToday >= 3 且仍有可执行任务 → 不返回 already-claimed，返回 inactive + actionRequired:true 并带 taskProgress', async () => {
    const h = makeHarness({
      tasks: [
        makeExecTask('d1', { latest_execution_status: 'COMPLETED', can_execute: false, completion_rewards: { points: 30 } }),
        makeExecTask('d2', { latest_execution_status: 'COMPLETED', can_execute: false, completion_rewards: { points: 30 } }),
        makeExecTask('d3', { latest_execution_status: 'COMPLETED', can_execute: false, completion_rewards: { points: 30 } }),
        makeExecTask('t4'),
      ],
    })
    const res = await h.checkin.claim(credential)
    expect(res.kind).toBe('inactive')
    expect((res as { actionRequired?: boolean }).actionRequired).toBe(true)
    expect(res.coversToday).toBe(false)
    expect(res.taskProgress).toEqual({ dailyQuota: 3, doneToday: 3, quotaFull: true, serverQuotaFull: false })
    expect(h.posts()).toHaveLength(0)
  })

  it('24) 服务端显式满额分支 taskProgress.serverQuotaFull === true，本地计数满额不带 serverQuotaFull:true', async () => {
    const srv = makeHarness({ listBody: { daily_limit_reached: true, tasks: [makeExecTask('d1', { latest_execution_status: 'COMPLETED', can_execute: false })] } })
    const claimRes = await srv.checkin.claim(credential)
    expect(claimRes.taskProgress?.quotaFull).toBe(true)
    expect(claimRes.taskProgress?.serverQuotaFull).toBe(true)
    const st = await srv.checkin.status(credential)
    expect(st.taskProgress?.serverQuotaFull).toBe(true)

    const local = makeHarness({
      tasks: [
        makeExecTask('l1', { latest_execution_status: 'COMPLETED', can_execute: false }),
        makeExecTask('l2', { latest_execution_status: 'COMPLETED', can_execute: false }),
        makeExecTask('l3', { latest_execution_status: 'COMPLETED', can_execute: false }),
      ],
    })
    const localClaim = await local.checkin.claim(credential)
    expect(localClaim.taskProgress?.quotaFull).toBe(true)
    expect(localClaim.taskProgress?.serverQuotaFull).not.toBe(true)
    expect((localClaim as { message?: string }).message).toContain('无可执行任务')
  })

  it('26) 服务端满额分支 status/claim 的 doneToday 用 countTodayCompleted 精确今日数（5 昨日 + 1 今日 → 1，而非 6）', async () => {
    const nowMs = new Date(2026, 11, 28, 12, 0, 0).getTime()
    const todayIso = new Date(nowMs - 3600_000).toISOString()
    const yesterdayIso = new Date(nowMs - 86_400_000).toISOString()
    const tasks = [
      ...['y1', 'y2', 'y3', 'y4', 'y5'].map((id) =>
        makeExecTask(id, { status: 'COMPLETED', latest_execution_status: 'COMPLETED', can_execute: false, completed_at: yesterdayIso }),
      ),
      makeExecTask('today1', { status: 'COMPLETED', latest_execution_status: 'COMPLETED', can_execute: false, completed_at: todayIso }),
    ]
    const detailMap: Record<string, unknown> = {}
    for (const id of ['y1', 'y2', 'y3', 'y4', 'y5']) {
      detailMap[id] = { task_id: id, status: 'COMPLETED', latest_execution_status: 'COMPLETED', completed_at: yesterdayIso, session_id: 'sess-' + id }
    }
    detailMap.today1 = { task_id: 'today1', status: 'COMPLETED', latest_execution_status: 'COMPLETED', completed_at: todayIso, session_id: 'sess-today1' }
    const h = makeHarness({
      listBody: { daily_limit_reached: true, tasks },
      detailMap,
      sessionCreatedAt: yesterdayIso,
      optionsOverride: { now: () => nowMs },
    })
    const st = await h.checkin.status(credential)
    expect(st.coversToday).toBe(true)
    expect(st.quotaFull).toBe(true)
    expect(st.doneToday).toBe(1)
    expect(st.taskProgress).toEqual({ dailyQuota: 3, doneToday: 1, quotaFull: true, serverQuotaFull: true })

    const cl = await h.checkin.claim(credential)
    expect(cl.kind).toBe('already-claimed')
    expect(cl.coversToday).toBe(true)
    expect(cl.taskProgress).toEqual({ dailyQuota: 3, doneToday: 1, quotaFull: true, serverQuotaFull: true })
  })

  // ---- 簇 A 第二轮 optimization-audit：东八区零点 / origin 校验 / next_executable_at / 可执行短路 ----

  it('27) qwenworkTodayStartMs：东八区零点在 00:30 与 23:30 均回到同日 00:00+08:00', () => {
    const at0030 = Date.parse('2027-01-01T00:30:00+08:00')
    const at2330 = Date.parse('2026-12-31T23:30:00+08:00')
    expect(qwenworkTodayStartMs(at0030)).toBe(Date.parse('2027-01-01T00:00:00+08:00'))
    expect(qwenworkTodayStartMs(at2330)).toBe(Date.parse('2026-12-31T00:00:00+08:00'))
    expect(qwenworkTodayStartMs(at0030)).toBe(1798732800000)
    expect(qwenworkTodayStartMs(at2330)).toBe(1798646400000)
  })

  it('28) qwenworkTodayStartMs 与宿主时区无关（TZ=UTC-5 / UTC+14 / IANA 名称结果不变）', () => {
    const samples = [
      Date.parse('2027-01-01T00:30:00+08:00'),
      Date.parse('2026-12-31T23:30:00+08:00'),
      Date.parse('2026-12-31T16:00:00Z'),
    ]
    const baseline = samples.map((ms) => qwenworkTodayStartMs(ms))
    expect(baseline).toEqual([1798732800000, 1798646400000, 1798732800000])
    for (const tz of ['UTC-5', 'UTC+14', 'America/New_York', 'Pacific/Kiritimati', 'Asia/Shanghai']) {
      vi.stubEnv('TZ', tz)
      expect(samples.map((ms) => qwenworkTodayStartMs(ms)), 'TZ=' + tz).toEqual(baseline)
    }
  })

  it('29) isBrowserExecutableExec：next_executable_at 未来（数字/ISO/秒）→ false；空/过去/非法 → true', () => {
    const nowMs = 1_700_000_000_000
    const base = makeExecTask('e1')
    expect(isBrowserExecutableExec(base, nowMs)).toBe(true)
    expect(isBrowserExecutableExec({ ...base, next_executable_at: null }, nowMs)).toBe(true)
    expect(isBrowserExecutableExec({ ...base, next_executable_at: undefined }, nowMs)).toBe(true)
    expect(isBrowserExecutableExec({ ...base, next_executable_at: '' }, nowMs)).toBe(true)
    expect(isBrowserExecutableExec({ ...base, next_executable_at: nowMs - 3600_000 }, nowMs)).toBe(true)
    expect(isBrowserExecutableExec({ ...base, next_executable_at: new Date(nowMs - 3600_000).toISOString() }, nowMs)).toBe(true)
    expect(isBrowserExecutableExec({ ...base, next_executable_at: nowMs + 3600_000 }, nowMs)).toBe(false)
    expect(isBrowserExecutableExec({ ...base, next_executable_at: new Date(nowMs + 3600_000).toISOString() }, nowMs)).toBe(false)
    expect(isBrowserExecutableExec({ ...base, next_executable_at: Math.floor((nowMs + 3600_000) / 1000) }, nowMs)).toBe(false)
    expect(isBrowserExecutableExec({ ...base, next_executable_at: 'not-a-timestamp' }, nowMs)).toBe(true)
  })

  it('30) claim：next_executable_at 未来 → 不算可执行 → 不再提示 actionRequired', async () => {
    const nowMs = Date.parse('2027-01-01T10:00:00+08:00')
    const h = makeHarness({
      tasks: [makeExecTask('future1', { next_executable_at: new Date(nowMs + 3600_000).toISOString() })],
      optionsOverride: { now: () => nowMs },
    })
    const res = await h.checkin.claim(credential)
    expect(res.kind).toBe('inactive')
    if (res.kind === 'inactive') expect(res.actionRequired).toBeFalsy()
  })

  it('31) status() 存在可执行任务时短路：只发 1 次列表 GET，不查详情/会话，doneToday=0', async () => {
    const h = makeHarness({
      tasks: [
        makeExecTask('done1', { latest_execution_status: 'COMPLETED', can_execute: false, completion_rewards: { points: 30 } }),
        makeExecTask('t1'),
      ],
    })
    const st = await h.checkin.status(credential)
    expect(st.active).toBe(true)
    expect(st.doneToday).toBe(0)
    expect(st.quotaFull).toBe(false)
    expect(st.coversToday).toBe(false)
    expect(st.taskProgress).toEqual({ dailyQuota: 3, doneToday: 0, quotaFull: false, serverQuotaFull: false })
    expect(h.calls).toHaveLength(1)
    expect(h.calls[0].url).toBe(LIST_URL)
    expect(h.calls.some((c) => c.url.includes('/api/marketing/tasks/'))).toBe(false)
    expect(h.calls.some((c) => c.url.includes('/api/chat-sessions/'))).toBe(false)
    expect(h.posts()).toHaveLength(0)
  })

  it('32) 真机夹具 task-center-cn.json：30 个可执行任务、无满额信号，status 短路且 coversToday=false', async () => {
    const fixture = JSON.parse(
      readFileSync(new URL('../fixtures/qwenwork/task-center-cn.json', import.meta.url), 'utf8'),
    ) as { tasks: Record<string, unknown>[] }
    expect(fixture.tasks).toHaveLength(30)
    for (const t of fixture.tasks) expect(isBrowserExecutableExec(t, 1_700_000_000_000)).toBe(true)
    const h = makeHarness({ listBody: fixture })
    const st = await h.checkin.status(credential)
    expect(st.active).toBe(true)
    expect(st.coversToday).toBe(false)
    expect(st.quotaFull).toBe(false)
    expect(st.doneToday).toBe(0)
    expect(st.taskProgress).toEqual({ dailyQuota: 3, doneToday: 0, quotaFull: false, serverQuotaFull: false })
    expect(h.calls).toHaveLength(1)
    expect(h.calls[0].url).toBe(LIST_URL)
    expect(h.posts()).toHaveLength(0)
  })

  it('33) 真机夹具变体（详情无时间字段）→ countTodayCompleted 走 /api/chat-sessions 判断今日', async () => {
    const fixture = JSON.parse(
      readFileSync(new URL('../fixtures/qwenwork/task-center-cn.json', import.meta.url), 'utf8'),
    ) as { tasks: Record<string, unknown>[] }
    const nowMs = Date.parse('2027-01-01T10:00:00+08:00')
    const doneTasks: Record<string, unknown>[] = fixture.tasks.slice(0, 2).map((t) => ({
      ...t,
      latest_execution_status: 'COMPLETED',
      can_execute: false,
    }))
    const listBody = { ...fixture, tasks: doneTasks }
    const sessionCalls: string[] = []
    const spy = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      if ((init?.method ?? 'GET') !== 'GET') throw new Error('read-only')
      if (url === LIST_URL) return jsonResponse(listBody)
      if (url.includes('/api/marketing/tasks/')) {
        const id = decodeURIComponent(url.split('/').pop()!)
        return jsonResponse({ task_id: id, session_id: 'sess-' + id })
      }
      if (url.includes('/api/chat-sessions/')) {
        const sid = decodeURIComponent(url.split('/').pop()!)
        sessionCalls.push(sid)
        return jsonResponse({ created_at: new Date(nowMs - 3600_000).toISOString() })
      }
      throw new Error('unexpected request: ' + url)
    })
    const checkin = createQwenworkTaskCheckin(product, spy as unknown as typeof fetch, { now: () => nowMs })
    const st = await checkin.status(credential)
    expect(st.doneToday).toBe(2)
    expect(st.coversToday).toBe(false)
    expect(sessionCalls.sort()).toEqual(doneTasks.map((t) => 'sess-' + String(t.task_id)).sort())
  })

  it('34) origin 缺失、空或非字符串时直接抛错', () => {
    expect(() => createQwenworkTaskCheckin({ ...product, origin: '' })).toThrow(/origin/)
    expect(() => createQwenworkTaskCheckin({ ...product, origin: '   ' })).toThrow(/origin/)
    expect(() => createQwenworkTaskCheckin({ ...product, origin: undefined as unknown as string })).toThrow(/origin/)
  })

  it('35) claim() 合并后只调用一次 countTodayCompleted：满额 + 1 候选 = 列表 1 + 详情 1 + 会话 1 次 GET', async () => {
    const h = makeHarness({
      listBody: {
        daily_limit_reached: true,
        tasks: [makeExecTask('d1', { latest_execution_status: 'COMPLETED', can_execute: false, completion_rewards: { points: 30 } })],
      },
    })
    const res = await h.checkin.claim(credential)
    expect(res.kind).toBe('already-claimed')
    expect(h.calls).toHaveLength(3)
    expect(h.calls.filter((c) => c.url.includes('/api/marketing/tasks/'))).toHaveLength(1)
    expect(h.calls.filter((c) => c.url.includes('/api/chat-sessions/'))).toHaveLength(1)
  })

  it('E-L3: 导出 DAILY_QUOTA 常量供契约与测试参考', () => {
    expect(QWENWORK_DAILY_QUOTA).toBe(3)
  })
})


describe('终审 I-1 回归：服务端满额短路外溢 taskProgress.doneToday', () => {
  it('服务端满额信号 + 仍有可执行任务 + 详情含今日已完成 2 条时，status().taskProgress.doneToday 为真实完成数 2', async () => {
    const nowMs = Date.UTC(2026, 11, 30, 4, 0, 0) // 2026-12-30 12:00:00 +08:00（东八区零点为 2026-12-30 00:00）
    const done = (id: string) => ({ task_id: id, title: id, task_type: 'EXECUTION', task_status: 'ENABLED', latest_execution_status: 'COMPLETED', can_execute: false, completion_rewards: { points: 30 }, benefits: [{ benefit_type: 'POINTS', quantity: 30 }] })
    const execTodo = { task_id: 'todo-1', title: '待做', task_type: 'EXECUTION', task_status: 'ENABLED', can_execute: true, sold_out: false, extra: null, benefits: [{ benefit_type: 'POINTS', quantity: 30 }] }
    const calls: string[] = []
    const fetchImpl = vi.fn(async (input: unknown) => {
      const url = String(input)
      calls.push(url)
      if (url.includes('/campaigns/task-center/tasks')) {
        return jsonResponse({ daily_limit_reached: true, tasks: [execTodo, done('d1'), done('d2')] })
      }
      if (url.includes('/api/marketing/tasks/d1')) return jsonResponse({ completed_at: new Date(nowMs - 3600_000).toISOString() })
      if (url.includes('/api/marketing/tasks/d2')) return jsonResponse({ completed_at: new Date(nowMs - 1800_000).toISOString() })
      return jsonResponse({})
    }) as unknown as typeof fetch
    const c = createQwenworkTaskCheckin(product, fetchImpl, { now: () => nowMs })
    const prog = await c.status(credential)
    expect(prog.coversToday).toBe(true)
    expect(prog.taskProgress.serverQuotaFull).toBe(true)
    expect(prog.taskProgress.doneToday).toBe(2)
    expect(prog.doneToday).toBe(2)
  })

  it('无服务端满额信号 + 仍有可执行任务时 status() 仍走短路（不查详情 GET，coversToday=false）', async () => {
    const nowMs = Date.UTC(2026, 11, 30, 4, 0, 0)
    const execTodo = { task_id: 'todo-x', title: '待做', task_type: 'EXECUTION', task_status: 'ENABLED', can_execute: true, sold_out: false, extra: null, benefits: [{ benefit_type: 'POINTS', quantity: 30 }] }
    const calls: string[] = []
    const fetchImpl = vi.fn(async (input: unknown) => {
      const url = String(input)
      calls.push(url)
      if (url.includes('/campaigns/task-center/tasks')) return jsonResponse({ tasks: [execTodo] })
      return jsonResponse({})
    }) as unknown as typeof fetch
    const c = createQwenworkTaskCheckin(product, fetchImpl, { now: () => nowMs })
    const prog = await c.status(credential)
    expect(prog.coversToday).toBe(false)
    expect(calls.length).toBe(1)
  })
})
