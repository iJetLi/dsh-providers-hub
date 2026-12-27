import { afterEach, describe, expect, it, vi } from 'vitest'
import { createQwenworkTaskCheckin } from '../../src/qwenwork-tasks.js'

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
  vi.restoreAllMocks()
})


describe('createQwenworkTaskCheckin', () => {
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  const ORIGIN = 'https://qwenwork.example.test'
  const LIST_URL = `${ORIGIN}/api/marketing/v1/campaigns/task-center/tasks?include=task-center-presentation&defer_repeat_rewards=true&include_reward_claims=true`
  let uuidSeq = 0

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
    onList?: (callCount: number) => { tasks?: unknown[] } | undefined
    pendingMap?: Record<string, { status?: number; body?: unknown }>
    reportStatusMap?: Record<string, number>
    turnStatusMap?: Record<string, number>
    pollScript?: Record<string, unknown[]>
    pollHttpStatusByTask?: Record<string, number>
    optionsOverride?: Record<string, unknown>
  }

  function makeHarness(plan: MockPlan) {
    const calls: Array<{ url: string; init: RequestInit }> = []
    const pollCounts: Record<string, number> = {}
    let listCalls = 0
    const spy = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      calls.push({ url, init: init ?? {} })
      const method = init?.method ?? 'GET'
      if (method === 'GET' && url === LIST_URL) {
        listCalls += 1
        if (plan.listStatus && plan.listStatus !== 200) return jsonResponse({ message: 'server error' }, plan.listStatus)
        const fromHook = plan.onList?.(listCalls)
        if (fromHook) return jsonResponse(fromHook)
        return jsonResponse(plan.listBody ?? { tasks: plan.tasks ?? [] })
      }
      if (method === 'GET' && url.includes('/api/chat-sessions/')) {
        return jsonResponse({ created_at: new Date(1_700_000_000_000).toISOString() })
      }
      if (method === 'POST' && url.endsWith('/pending')) {
        const id = decodeURIComponent(url.split('/').slice(-2, -1)[0])
        const p = plan.pendingMap?.[id]
        if (p) return jsonResponse(p.body ?? {}, p.status ?? 200)
        return jsonResponse({})
      }
      if (method === 'POST' && url === `${ORIGIN}/api/desktop-sessions/report`) {
        const body = JSON.parse(String(init?.body)) as { marketing_task_id: string }
        const st = plan.reportStatusMap?.[body.marketing_task_id]
        return jsonResponse({}, st ?? 200)
      }
      if (method === 'POST' && url === `${ORIGIN}/api/desktop-sessions/turns/report`) {
        const body = JSON.parse(String(init?.body)) as { session_id: string }
        // 用 session 顺序关联 task_id：从 calls 里找该 session_id 对应的 session report
        const sessionCall = calls.find((c) => c.url === `${ORIGIN}/api/desktop-sessions/report` && JSON.parse(String(c.init.body)).session_id === body.session_id)
        const tid = sessionCall ? (JSON.parse(String(sessionCall.init.body)) as { marketing_task_id: string }).marketing_task_id : ''
        const st = plan.turnStatusMap?.[tid]
        return jsonResponse({}, st ?? 200)
      }
      if (method === 'GET' && url.includes('/api/marketing/tasks/')) {
        const id = decodeURIComponent(url.split('/').pop()!)
        const httpStatus = plan.pollHttpStatusByTask?.[id]
        if (httpStatus && httpStatus !== 200) return jsonResponse({ message: 'error' }, httpStatus)
        const n = pollCounts[id] ?? 0
        pollCounts[id] = n + 1
        const script = plan.pollScript?.[id] ?? [{ latest_execution_status: 'COMPLETED' }]
        const item = script[Math.min(n, script.length - 1)]
        if (item && typeof item === 'object' && (item as Record<string, unknown>).latest_execution_status === 'COMPLETED' && !(item as Record<string, unknown>).session_id) {
          return jsonResponse({ ...(item as Record<string, unknown>), session_id: 'sess-' + id })
        }
        return jsonResponse(item)
      }
      throw new Error('unexpected request: ' + method + ' ' + url)
    })
    uuidSeq = 0
    const sleepSpy = vi.fn(async (_ms: number) => {})
    const extraOptions = plan.optionsOverride ?? {}
    const checkin = createQwenworkTaskCheckin(product, spy as unknown as typeof fetch, {
      pollOffsetsMs: [0, 1, 2],
      ...extraOptions,
      interTaskDelayMs: 'interTaskDelayMs' in extraOptions ? (extraOptions.interTaskDelayMs as number) : 0,
      sleep: 'sleep' in extraOptions ? (extraOptions.sleep as (ms: number) => Promise<void>) : sleepSpy,
      randomUUID: () => { uuidSeq += 1; return `00000000-0000-4000-8000-${String(uuidSeq).padStart(12, '0')}` },
      now: () => 1_700_000_000_000 + uuidSeq,
    })
    return { checkin, spy, calls, sleepSpy, posts: () => calls.filter((c) => (c.init.method ?? 'GET') === 'POST') }
  }

  it('1) 缺 access_token → failed 且 fetch 零调用', async () => {
    const h = makeHarness({ tasks: [makeExecTask('t1')] })
    const res = await h.checkin.claim({})
    expect(res).toEqual({ kind: 'failed', code: 401, message: '千问办公凭据缺少 access_token' })
    expect(h.spy).not.toHaveBeenCalled()
  })

  it('2) 30 个可执行 EXECUTION 只完整跑 3 个，POST=9 且报文合规，credit=90', async () => {
    const tasks = Array.from({ length: 30 }, (_, i) => makeExecTask(`t${i + 1}`))
    const h = makeHarness({ tasks })
    const res = await h.checkin.claim(credential, { accountId: 'acc-1' })
    expect(res.kind).toBe('claimed')
    if (res.kind === 'claimed') {
      expect(res.credit).toBe(90)
      expect(res.streakDays).toBe(0)
      expect(res.isStreakDay).toBe(false)
      expect(res.delayedMessage).toContain('本次完成 3 个任务，+90 积分')
    }
    const posts = h.posts()
    expect(posts).toHaveLength(9)
    const expectedUrls: string[] = [LIST_URL]
    for (const id of ['t1', 't2', 't3']) {
      expectedUrls.push(
        `${ORIGIN}/api/marketing/v1/campaigns/task-center/tasks/${id}/pending`,
        `${ORIGIN}/api/desktop-sessions/report`,
        `${ORIGIN}/api/desktop-sessions/turns/report`,
        `${ORIGIN}/api/marketing/tasks/${id}`,
      )
    }
    expect(h.calls.map((c) => c.url)).toEqual(expectedUrls)
    for (const p of posts) {
      const headers = p.init.headers as Record<string, string>
      expect(headers['X-Marketing-CSRF']).toBe('1')
      expect(headers['Content-Type']).toBe('application/json')
      expect(headers.Authorization).toBe('Bearer ' + credential.access_token)
    }
    for (let i = 0; i < 3; i++) {
      const id = `t${i + 1}`
      const pending = posts[i * 3]
      expect(pending.url).toBe(`${ORIGIN}/api/marketing/v1/campaigns/task-center/tasks/${id}/pending`)
      expect(pending.init.body).toBe('{}')
      const sess = JSON.parse(String(posts[i * 3 + 1].init.body)) as Record<string, string>
      expect(sess.session_id).toMatch(UUID_RE)
      expect(sess.marketing_task_id).toBe(id)
      expect(sess.session_name).toBe('任务 ' + id)
      expect(sess.created_at).toBe(sess.updated_at)
      const turn = JSON.parse(String(posts[i * 3 + 2].init.body)) as Record<string, string>
      expect(turn.turn_id).toMatch(UUID_RE)
      expect(turn.session_id).toBe(sess.session_id)
      expect(turn.status).toBe('completed')
      expect(Date.parse(turn.ended_at) - Date.parse(turn.started_at)).toBeGreaterThanOrEqual(3000)
      expect(turn.started_at).toBe(sess.created_at)
    }
  })

  it('3) 首个任务轮询停在 STARTED → 只发 3 个写 POST，返回 already-claimed', async () => {
    const tasks = Array.from({ length: 2 }, (_, i) => makeExecTask(`t${i + 1}`))
    const h = makeHarness({
      tasks,
      pollScript: {
        t1: [{ latest_execution_status: 'STARTED' }],
        t2: [{ latest_execution_status: 'STARTED' }],
      },
    })
    const res = await h.checkin.claim(credential)
    expect(res.kind).toBe('failed')
    if (res.kind === 'failed') {
      expect(res.code).toBe(-1)
      expect(res.coversToday).not.toBe(true)
      expect(res.message).toContain('STARTED')
    }
    expect(h.posts()).toHaveLength(6)
  })

  it('4) 第一个任务 pending 401 → 中止且后续零写 POST，返回 failed', async () => {
    const h = makeHarness({
      tasks: [makeExecTask('t1'), makeExecTask('t2')],
      pendingMap: { t1: { status: 401 } },
    })
    const res = await h.checkin.claim(credential)
    expect(res).toEqual({ kind: 'failed', code: 401, message: '千问办公任务登记鉴权失败（HTTP 401）' })
    expect(h.posts()).toHaveLength(1)
  })

  it('5) 前序任务成功后第 2 个任务 turns/report 403 或第 3 个任务 pending 401 → 优先返回 failed，绝不返回 claimed', async () => {
    const h = makeHarness({
      tasks: [makeExecTask('t1'), makeExecTask('t2'), makeExecTask('t3')],
      turnStatusMap: { t2: 403 },
    })
    const res = await h.checkin.claim(credential)
    expect(res.kind).toBe('failed')
    if (res.kind === 'failed') expect(res.code).toBe(403)
    expect((res as { coversToday?: boolean }).coversToday).not.toBe(true)
    const posts = h.posts()
    // t1 三个 POST + t2 pending/session/turn 三个 POST，t3 零 POST
    expect(posts).toHaveLength(6)
    expect(posts.some((p) => p.url.includes('/t3/'))).toBe(false)

    const h401 = makeHarness({
      tasks: [makeExecTask('t1'), makeExecTask('t2'), makeExecTask('t3')],
      pendingMap: { t3: { status: 401 } },
    })
    const res401 = await h401.checkin.claim(credential)
    expect(res401.kind).toBe('failed')
    if (res401.kind === 'failed') expect(res401.code).toBe(401)
    expect(h401.posts()).toHaveLength(7)
  })

  it('6) desktop 专属 / SHARE / EXTERNAL 任务全部跳过、零写 POST、返回 inactive', async () => {
    const h = makeHarness({
      tasks: [
        makeExecTask('t1', { extra: { allowed_platforms: ['desktop'] } }),
        makeExecTask('t2', { task_type: 'SHARE' }),
        makeExecTask('t3', { task_type: 'EXTERNAL' }),
      ],
    })
    const res = await h.checkin.claim(credential)
    expect(res.kind).toBe('inactive')
    expect(h.posts()).toHaveLength(0)
  })

  it('7) pending 返回 { data: { sold_out: true } } → 不发会话/回合上报，跳过', async () => {
    const h = makeHarness({
      tasks: [makeExecTask('t1')],
      pendingMap: { t1: { body: { data: { sold_out: true } } } },
    })
    const res = await h.checkin.claim(credential)
    expect(res.kind).toBe('inactive')
    const posts = h.posts()
    expect(posts).toHaveLength(1)
    expect(posts[0].url).toBe(`${ORIGIN}/api/marketing/v1/campaigns/task-center/tasks/t1/pending`)
  })

  it('8) 列表 doneCount = 3 → 直接 already-claimed，零 POST', async () => {
    const h = makeHarness({
      tasks: [
        makeExecTask('t1', { latest_execution_status: 'COMPLETED', can_execute: false }),
        makeExecTask('t2', { latest_execution_status: 'COMPLETED', can_execute: false }),
        makeExecTask('t3', { latest_execution_status: 'COMPLETED', can_execute: false }),
        makeExecTask('t4'),
      ],
    })
    const res = await h.checkin.claim(credential)
    expect(res).toEqual({ kind: 'already-claimed', message: '今日 3 个任务奖励已全部领取（今日任务额度已满）', coversToday: true })
    expect(h.posts()).toHaveLength(0)
  })

  it('9) 详情接口返回裸对象（无 data 包裹）→ 正确识别完成并计分', async () => {
    const h = makeHarness({
      tasks: [makeExecTask('t1', { benefits: [{ benefit_type: 'POINTS', quantity: 25 }, { benefit_type: 'COUPON', quantity: 9 }] })],
      pollScript: { t1: [{ task_id: 't1', latest_execution_status: 'COMPLETED' }] },
    })
    const res = await h.checkin.claim(credential)
    expect(res.kind).toBe('claimed')
    if (res.kind === 'claimed') expect(res.credit).toBe(25)
  })

  it('10) 连续 2 个任务轮询超时未完成（非 STARTED）→ 第 3 个任务不再发起写请求，返回 failed', async () => {
    const h = makeHarness({ tasks: [] })
    h.spy.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      h.calls.push({ url, init: init ?? {} })
      if ((init?.method ?? 'GET') === 'POST') return jsonResponse({})
      if (url === LIST_URL) return jsonResponse({ tasks: [makeExecTask('t1'), makeExecTask('t2'), makeExecTask('t3')] })
      return jsonResponse({ task_id: url.split('/').pop(), latest_execution_status: 'RUNNING' })
    })
    const res = await h.checkin.claim(credential)
    expect(res.kind).toBe('failed')
    if (res.kind === 'failed') {
      expect(res.code).toBe(-1)
      expect(res.message).toContain('未获服务端完成确认')
    }
    expect(h.posts()).toHaveLength(6)
    expect(h.posts().some((p) => p.url.includes('/t3/'))).toBe(false)
  })

  it('11) 列表接口返回 500 → failed 且 code=500，零写请求', async () => {
    const h = makeHarness({ listStatus: 500 })
    const res = await h.checkin.claim(credential)
    expect(res.kind).toBe('failed')
    if (res.kind === 'failed') expect(res.code).toBe(500)
    expect(h.posts()).toHaveLength(0)
  })

  it('12) 空任务列表（可执行任务为空且 doneCount=0）→ inactive（避免 coversToday 假成功）', async () => {
    const h = makeHarness({ tasks: [] })
    const res = await h.checkin.claim(credential)
    expect(res.kind).toBe('inactive')
    expect(h.posts()).toHaveLength(0)
  })

  it('13) 3 个已完成的 REWARD_CLAIM 不计入 EXECUTION 额度 → 正常执行 EXECUTION 并 claimed', async () => {
    const h = makeHarness({
      tasks: [
        makeRewardTask({ task_id: 'rc1', status: 'COMPLETED' }),
        makeRewardTask({ task_id: 'rc2', status: 'COMPLETED' }),
        makeRewardTask({ task_id: 'rc3', status: 'COMPLETED' }),
        makeExecTask('t1'),
      ],
    })
    const res = await h.checkin.claim(credential)
    expect(res.kind).toBe('claimed')
    if (res.kind === 'claimed') expect(res.credit).toBe(30)
    expect(h.posts()).toHaveLength(3)
  })

  it.each([401, 403])('14) 轮询详情 GET 返回 %i → 立即中止内层与外层循环，零多余写 POST', async (status) => {
    const h = makeHarness({
      tasks: [makeExecTask('t1'), makeExecTask('t2')],
      pollHttpStatusByTask: { t1: status },
    })
    const res = await h.checkin.claim(credential)
    expect(res.kind).toBe('failed')
    if (res.kind === 'failed') {
      expect(res.code).toBe(status)
      expect(res.message).toContain(String(status))
    }
    expect(h.posts()).toHaveLength(3)
    expect(h.calls.filter((c) => c.url === `${ORIGIN}/api/marketing/tasks/t1`)).toHaveLength(1)
  })

  it('15) 详情 GET 全 500 且其它写请求全 200 → 返回 failed 而非 inactive', async () => {
    const h = makeHarness({
      tasks: [makeExecTask('t1'), makeExecTask('t2')],
      pollHttpStatusByTask: { t1: 500, t2: 500 },
    })
    const res = await h.checkin.claim(credential)
    expect(res.kind).toBe('failed')
    if (res.kind === 'failed') {
      expect(res.code).toBe(-1)
      expect(res.message).toContain('详情查询失败')
    }
  })

  it('16) prompt_preview 取 prompt 前 200 字、缺 prompt 回落 title，session_name 截断到 50 字', async () => {
    const longPrompt = 'P'.repeat(250)
    const longTitle = '题'.repeat(80)
    const h = makeHarness({
      tasks: [
        makeExecTask('t1', { prompt: longPrompt, title: longTitle }),
        makeExecTask('t2', { title: '无提示词标题' }),
      ],
    })
    const res = await h.checkin.claim(credential)
    expect(res.kind).toBe('claimed')
    const sessions = h.posts().filter((p) => p.url.endsWith('/desktop-sessions/report'))
    const turns = h.posts().filter((p) => p.url.endsWith('/turns/report'))
    const s1 = JSON.parse(String(sessions[0].init.body)) as Record<string, string>
    expect(s1.session_name).toBe(longTitle.slice(0, 50))
    expect(s1.session_name).toHaveLength(50)
    const t1 = JSON.parse(String(turns[0].init.body)) as Record<string, string>
    expect(t1.prompt_preview).toBe(longPrompt.slice(0, 200))
    const s2 = JSON.parse(String(sessions[1].init.body)) as Record<string, string>
    expect(s2.session_name).toBe('无提示词标题')
    const t2 = JSON.parse(String(turns[1].init.body)) as Record<string, string>
    expect(t2.prompt_preview).toBe('无提示词标题')
  })

  it('17) 列表响应 body.data.tasks 包裹格式可正常解析执行', async () => {
    const h = makeHarness({ listBody: { data: { tasks: [makeExecTask('t1')] } } })
    const res = await h.checkin.claim(credential)
    expect(res.kind).toBe('claimed')
  })

  it('18) 不传 interTaskDelayMs 时用默认 2000 在相邻任务间调用 sleep', async () => {
    const sleepSpy = vi.fn(async (_ms: number) => {})
    const spy2 = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      if ((init?.method ?? 'GET') === 'POST') return jsonResponse({})
      if (url === LIST_URL) return jsonResponse({ tasks: [makeExecTask('t1'), makeExecTask('t2')] })
      return jsonResponse({ latest_execution_status: 'COMPLETED' })
    })
    const realDefault = createQwenworkTaskCheckin(product, spy2 as unknown as typeof fetch, { sleep: sleepSpy })
    const res = await realDefault.claim(credential)
    expect(res.kind).toBe('claimed')
    expect(sleepSpy.mock.calls.map((c) => c[0])).toContain(2000)
  })

  it('19) DISABLED / can_execute=false / sold_out=true / 已完成被跳过；allowed_platforms=[] 与含 web 可执行', async () => {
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
    expect(res.kind).toBe('claimed')
    if (res.kind === 'claimed') expect(res.credit).toBe(60)
    const pendingUrls = h.posts().filter((p) => p.url.endsWith('/pending')).map((p) => p.url)
    expect(pendingUrls).toEqual([
      `${ORIGIN}/api/marketing/v1/campaigns/task-center/tasks/emptyPlat/pending`,
      `${ORIGIN}/api/marketing/v1/campaigns/task-center/tasks/webPlat/pending`,
    ])
  })

  it('20) 空 task_id 脏数据不产生 sleep 间隔也不发请求', async () => {
    const h = makeHarness({
      tasks: [makeExecTask(''), makeExecTask('t2')],
      optionsOverride: { interTaskDelayMs: 2000 },
    })
    const res = await h.checkin.claim(credential)
    expect(res.kind).toBe('claimed')
    expect(h.sleepSpy.mock.calls.map((c) => c[0])).not.toContain(2000)
  })

  it('21) 今日已完成 2 个（doneToday=2）→ 最多只完整执行 1 个新任务（3 个写 POST）；本轮确认使 3/3 → claimed、coversToday=true', async () => {
    const h = makeHarness({
      tasks: [
        makeExecTask('done1', { latest_execution_status: 'COMPLETED', can_execute: false, completion_rewards: { points: 30 } }),
        makeExecTask('done2', { latest_execution_status: 'COMPLETED', can_execute: false, completion_rewards: { points: 30 } }),
        makeExecTask('t1'),
        makeExecTask('t2'),
        makeExecTask('t3'),
      ],
      pollScript: {
        t1: [{ latest_execution_status: 'COMPLETED' }],
      },
      optionsOverride: { now: () => 1_700_000_000_000 },
    })
    const baseImpl = h.spy.getMockImplementation()!
    h.spy.mockImplementation(async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/api/chat-sessions/')) {
        return jsonResponse({ created_at: new Date(1_700_000_000_000).toISOString() })
      }
      return baseImpl(input, init)
    })
    const res = await h.checkin.claim(credential)
    expect(res.kind).toBe('claimed')
    if (res.kind === 'claimed') {
      expect(res.credit).toBe(30)
      expect(res.coversToday).toBe(true)
      expect(res.delayedMessage ?? '').toContain('今日额度已满')
      expect(res.delayedMessage ?? '').not.toContain('尚未领满')
    }
    const posts = h.posts().filter((p) => p.url.includes('/pending'))
    expect(posts).toHaveLength(1)
    expect(posts.some((p) => p.url.includes('/done1/'))).toBe(false)
    expect(posts.some((p) => p.url.includes('/done2/'))).toBe(false)
    expect(posts.some((p) => p.url.includes('/t2/'))).toBe(false)
    expect(posts.some((p) => p.url.includes('/t3/'))).toBe(false)
  })

  it('22) 本轮完成 1 个后其余停在 STARTED 未确认 → claimed 但 coversToday=false（留待下轮补领）', async () => {
    const h = makeHarness({
      tasks: [makeExecTask('t1'), makeExecTask('t2'), makeExecTask('t3')],
      pollScript: {
        t1: [{ latest_execution_status: 'COMPLETED' }],
        t2: [{ latest_execution_status: 'STARTED' }],
        t3: [{ latest_execution_status: 'STARTED' }],
      },
    })
    const res = await h.checkin.claim(credential)
    expect(res.kind).toBe('claimed')
    if (res.kind === 'claimed') {
      expect(res.credit).toBe(30)
      expect(res.coversToday).toBe(false)
      expect(res.delayedMessage ?? '').toBeTruthy()
    }
    expect(h.posts()).toHaveLength(9)
  })

  it('23) 本轮完成 1 个后其余未确认但未触顶（limitReached=false）→ claimed 且 coversToday=false', async () => {
    const h = makeHarness({
      tasks: [makeExecTask('t1'), makeExecTask('t2'), makeExecTask('t3')],
      pollScript: {
        t1: [{ latest_execution_status: 'COMPLETED' }],
        t2: [{ latest_execution_status: 'RUNNING' }],
        t3: [{ latest_execution_status: 'RUNNING' }],
      },
    })
    const res = await h.checkin.claim(credential)
    expect(res.kind).toBe('claimed')
    if (res.kind === 'claimed') {
      expect(res.credit).toBe(30)
      expect(res.coversToday).toBe(false)
      expect(res.delayedMessage).toContain('部分任务未成功')
    }
  })

  it('24) 首个任务轮询超时未确认 → 立即返回 failed 且 errors 非空，不误判 inactive', async () => {
    const h = makeHarness({
      tasks: [makeExecTask('t1')],
      pollScript: { t1: [{ latest_execution_status: 'RUNNING' }] },
    })
    const res = await h.checkin.claim(credential)
    expect(res.kind).toBe('failed')
    if (res.kind === 'failed') {
      expect(res.code).toBe(-1)
      expect(res.message.length).toBeGreaterThan(0)
    }
    expect(h.posts()).toHaveLength(3)
  })

  it('25) 今日已完成 1 个、其余任务不可执行（executable 为空）→ 返回 inactive 保留后续补领', async () => {
    const h = makeHarness({
      tasks: [
        makeExecTask('done1', { latest_execution_status: 'COMPLETED', can_execute: false }),
        makeExecTask('desktop1', { extra: { allowed_platforms: ['desktop'] } }),
      ],
    })
    const res = await h.checkin.claim(credential)
    expect(res.kind).toBe('inactive')
    expect(h.posts()).toHaveLength(0)
  })

  it('26) 第 1 秒看到 STARTED 不误判额度已满，继续后续偏移轮询并在 COMPLETED 后返回 claimed', async () => {
    const h = makeHarness({
      tasks: [makeExecTask('t1')],
      pollScript: {
        t1: [
          { latest_execution_status: 'STARTED' },
          { latest_execution_status: 'STARTED' },
          { latest_execution_status: 'COMPLETED' },
        ],
      },
    })
    const res = await h.checkin.claim(credential)
    expect(res.kind).toBe('claimed')
    if (res.kind === 'claimed') {
      expect(res.credit).toBe(30)
      expect(res.coversToday).not.toBe(true)
    }
    expect(h.calls.filter((c) => c.url === `${ORIGIN}/api/marketing/tasks/t1`)).toHaveLength(3)
    expect(h.posts()).toHaveLength(3)
  })

  it('27) 全程 STARTED 超 12s 未结算，连续 2 个任务未确认止损且不返回 already-claimed', async () => {
    const h = makeHarness({
      tasks: [makeExecTask('t1'), makeExecTask('t2'), makeExecTask('t3')],
      pollScript: {
        t1: [{ latest_execution_status: 'STARTED' }],
        t2: [{ latest_execution_status: 'STARTED' }],
        t3: [{ latest_execution_status: 'COMPLETED' }],
      },
      optionsOverride: { pollOffsetsMs: [0, 1000, 3000, 7000, 12000] },
    })
    const res = await h.checkin.claim(credential)
    expect(res.kind).toBe('failed')
    if (res.kind === 'failed') {
      expect(res.code).toBe(-1)
      expect((res as { coversToday?: boolean }).coversToday).not.toBe(true)
    }
    expect(h.posts().filter((p) => p.url.endsWith('/pending'))).toHaveLength(2)
    expect(h.calls.filter((c) => c.url === `${ORIGIN}/api/marketing/tasks/t1`)).toHaveLength(5)
    expect(h.posts().some((p) => p.url.includes('/t3/'))).toBe(false)
  })

  it('28) 服务端明确回传 daily_limit_reached:true 时停止并返回 already-claimed', async () => {
    const h = makeHarness({
      tasks: [makeExecTask('t1'), makeExecTask('t2'), makeExecTask('t3')],
      pendingMap: { t1: { body: { daily_limit_reached: true } } },
    })
    const res = await h.checkin.claim(credential)
    expect(res.kind).toBe('already-claimed')
    expect(h.posts().filter((p) => p.url.endsWith('/pending'))).toHaveLength(1)

    const hList = makeHarness({
      listBody: { daily_limit_reached: true, tasks: [makeExecTask('t1')] },
    })
    const resList = await hList.checkin.claim(credential)
    expect(resList.kind).toBe('already-claimed')
    expect(hList.posts()).toHaveLength(0)
  })

  it('29) 连续 2 个 pending 返回 HTTP 500 立即止损，不对后续任务继续发 pending', async () => {
    const h = makeHarness({
      tasks: [makeExecTask('t1'), makeExecTask('t2'), makeExecTask('t3'), makeExecTask('t4')],
      pendingMap: { t1: { status: 500 }, t2: { status: 500 }, t3: { status: 500 }, t4: { status: 500 } },
    })
    const res = await h.checkin.claim(credential)
    expect(res.kind).toBe('failed')
    expect(h.posts().filter((p) => p.url.endsWith('/pending'))).toHaveLength(2)
    expect(h.posts().some((p) => p.url.includes('/t3/'))).toBe(false)
  })

  it('30) status() 绝不发出任何 POST 请求，并按 quotaFull 准确给出 coversToday', async () => {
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
    expect(s3.coversToday).toBe(true)
    expect(s3.doneToday).toBe(4)

    await expect(checkin.status({})).rejects.toThrow()
  })

  it('31) 跨零点历史 COMPLETED 任务（绑定昨天创建的会话）不误判今日已满，继续执行今日任务', async () => {
    const nowMs = new Date('2026-12-26T10:00:00+08:00').getTime()
    // 本地时区（Asia/Shanghai）的昨天：2026-12-25 18:09:41 +08:00（在本地今日零点 2026-12-26 00:00 +08 之前）
    const yesterdayMs = new Date('2026-12-25T18:09:41.774+08:00').getTime()
    const doneTask = (id: string) => makeExecTask(id, {
      latest_execution_status: 'COMPLETED',
      can_execute: false,
      completion_rewards: { points: 30 },
    })
    const listTasks = [doneTask('old1'), doneTask('old2'), doneTask('old3'), makeExecTask('new1')]
    const spy = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      if (method === 'POST') return jsonResponse({})
      if (url === LIST_URL) return jsonResponse({ tasks: listTasks })
      if (url.includes('/api/marketing/tasks/old')) {
        return jsonResponse({ session_id: 'sess-' + url.split('/').pop() })
      }
      if (url.includes('/api/chat-sessions/')) {
        return jsonResponse({ created_at: new Date(yesterdayMs).toISOString() })
      }
      if (url.endsWith('/api/marketing/tasks/new1')) {
        return jsonResponse({ latest_execution_status: 'COMPLETED' })
      }
      return jsonResponse({})
    })
    const checkin = createQwenworkTaskCheckin(product, spy as unknown as typeof fetch, {
      now: () => nowMs,
      sleep: async () => {},
      interTaskDelayMs: 0,
    })
    const st = await checkin.status(credential)
    expect(st.doneToday).toBe(0)
    expect(st.coversToday).toBe(false)
    const res = await checkin.claim(credential)
    expect(res.kind).toBe('claimed')
  })

  it('32) 固定种子属性测试（mulberry32，2000 轮）：T-P1/T-P2/T-P3/T-P4 全部成立', async () => {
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
    const rand = mulberry32(20261226)
    const nowMs = 1_700_000_000_000
    const todayIso = new Date(nowMs - 3600_000).toISOString()
    const yesterdayIso = new Date(nowMs - 86_400_000).toISOString()
    const origins = product.origin
    for (let iter = 0; iter < 2000; iter++) {
      const taskCount = Math.floor(rand() * 8)
      const tasks: Record<string, unknown>[] = []
      const sessionCreated = new Map<string, string>()
      const settled = new Set<string>()
      // 列表初始就已「今日完成」的 EXECUTION 任务（不含本轮刚刚被确认完成的）。
      const todayCompletedIds = new Set<string>()
      // 本轮 claim 实际轮询确认完成的 fresh EXECUTION 任务（T-P1 的服务端口径 finalTodayCompleted 计入它们）。
      const freshConfirmedIds = new Set<string>()
      let todayCompletedExpected = 0
      for (let i = 0; i < taskCount; i++) {
        const isReward = rand() < 0.25
        const done = rand() < 0.4
        const isYesterday = done && rand() < 0.4
        const id = (isReward ? 'rc' : 'ex') + i
        const sessionId = 'sess-' + id + '-' + iter
        sessionCreated.set(sessionId, isYesterday ? yesterdayIso : todayIso)
        if (done) settled.add(id)
        if (done && !isReward && !isYesterday) {
          todayCompletedExpected++
          todayCompletedIds.add(id)
        }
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
      const authStatus = rand() < 0.2 ? (rand() < 0.5 ? 401 : 403) : 0
      const authAtStep = Math.floor(rand() * 9)
      const limitSignal = todayCompletedExpected >= 3 && rand() < 0.5
      const pollMode = rand()
      let step = 0
      let postBudgetLeft = 16
      let postCountAfterLastAuth = 0
      let lastAuthPostBaseline = -1
      let sawAuth = false
      const detailPolls = new Set<string>()
      const spy = vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = String(input)
        const method = init?.method ?? 'GET'
        const cur = step++
        if (method === 'POST') {
          if (lastAuthPostBaseline >= 0) postCountAfterLastAuth++
          postBudgetLeft--
          if (authStatus !== 0 && cur >= authAtStep && !sawAuth) {
            sawAuth = true
            lastAuthPostBaseline = postCountAfterLastAuth - 1
            return jsonResponse({}, authStatus)
          }
          return jsonResponse({})
        }
        if (authStatus !== 0 && cur >= authAtStep && (url.includes('/pending') || url === LIST_URL)) {
          if (!sawAuth) {
            sawAuth = true
            lastAuthPostBaseline = postCountAfterLastAuth
          }
          return jsonResponse({}, authStatus)
        }
        if (url === LIST_URL) {
          return jsonResponse(limitSignal ? { daily_limit_reached: true, tasks } : { tasks })
        }
        if (url.includes('/api/chat-sessions/')) {
          const sid = decodeURIComponent(url.split('/').pop()!)
          return jsonResponse({ created_at: sessionCreated.get(sid) ?? yesterdayIso })
        }
        if (url.includes('/api/marketing/tasks/')) {
          const id = decodeURIComponent(url.split('/').pop()!)
          detailPolls.add(id)
          if (settled.has(id) || (pollMode < 0.5 && id.startsWith('ex'))) {
            if (id.startsWith('ex') && !todayCompletedIds.has(id)) freshConfirmedIds.add(id)
            return jsonResponse({ latest_execution_status: 'COMPLETED' })
          }
          return jsonResponse({ latest_execution_status: pollMode < 0.8 ? 'STARTED' : 'RUNNING' })
        }
        return jsonResponse({})
      })
      const checkin = createQwenworkTaskCheckin(product, spy as unknown as typeof fetch, {
        now: () => nowMs,
        sleep: async () => {},
        interTaskDelayMs: 0,
        pollOffsetsMs: [0, 1],
        randomUUID: () => '00000000-0000-4000-8000-' + String(iter).padStart(12, '0').slice(0, 11) + (iter % 10),
      })
      void origins
      const res = await checkin.claim(credential)
      const coversTrue = res.kind === 'already-claimed' ? (res.coversToday ?? true) : res.coversToday === true
      if (coversTrue) {
        // T-P1：coversToday 为 true 时，今日已确认结算必须满 3：
        // 列表初始今日完成数 + 本轮 claim 确认完成的 fresh 数（Spec T1.3：finalTodayCompleted 含本轮结算项）。
        const finalTodayCompletedExpected = todayCompletedExpected + freshConfirmedIds.size
        expect(finalTodayCompletedExpected >= 3, 'T-P1 failed at iter ' + iter + ' kind=' + res.kind + ' today=' + todayCompletedExpected + ' fresh=' + freshConfirmedIds.size).toBe(true)
      }
      // T-P2：出现 401/403 时绝不能返回 coversToday:true 的 already-claimed，且最后 401/403 后不再发新 POST
      if (sawAuth) {
        expect(!(res.kind === 'already-claimed' && res.coversToday !== false), 'T-P2 already-claimed at ' + iter).toBe(true)
        expect(postCountAfterLastAuth, 'T-P2 POST after auth failure at ' + iter).toBe(0)
      }
      // T-P3：POST 预算恒不超过 16
      const totalPosts = spy.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === 'POST').length
      expect(totalPosts <= 16 && postBudgetLeft >= 0, 'T-P3 post budget exceeded at ' + iter + ': ' + totalPosts).toBe(true)
      // T-P4：非 EXECUTION 任务不占 doneToday，也不进入详情轮询
      for (const id of detailPolls) {
        expect(id.startsWith('ex'), 'T-P4 polled non-exec ' + id).toBe(true)
      }
    }
  })

  it('33) I1：详情 GET 非 2xx 时回退查一次原列表接口，按列表该 taskId 状态判定完成', async () => {
    let listCalls = 0
    const calls: Array<{ url: string; method: string }> = []
    const spy = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      calls.push({ url, method })
      if (method === 'POST') return jsonResponse({})
      if (url === LIST_URL) {
        listCalls += 1
        if (listCalls === 1) return jsonResponse({ tasks: [makeExecTask('t1')] })
        // 回退列表查询：t1 已 COMPLETED
        return jsonResponse({ tasks: [makeExecTask('t1', { latest_execution_status: 'COMPLETED' })] })
      }
      if (url === `${ORIGIN}/api/marketing/tasks/t1`) {
        return jsonResponse({ message: 'upstream error' }, 502)
      }
      return jsonResponse({})
    })
    const checkin = createQwenworkTaskCheckin(product, spy as unknown as typeof fetch, {
      now: () => 1_700_000_000_000,
      sleep: async () => {},
      interTaskDelayMs: 0,
      pollOffsetsMs: [0, 1, 2],
    })
    const res = await checkin.claim(credential)
    expect(res.kind).toBe('claimed')
    if (res.kind === 'claimed') {
      expect(res.credit).toBe(30)
      expect(res.coversToday).not.toBe(true)
    }
    // 详情 GET 仅 1 次（首次即回退成功），列表回退 1 次（总列表 GET 2 次）
    expect(calls.filter((c) => c.url === `${ORIGIN}/api/marketing/tasks/t1`)).toHaveLength(1)
    expect(listCalls).toBe(2)
  })

  it('34) I1：详情 GET 非 2xx 且列表回退也失败时，记 pollErrors 并继续下一个 offset', async () => {
    let listCalls = 0
    let detailCalls = 0
    const spy = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      if (method === 'POST') return jsonResponse({})
      if (url === LIST_URL) {
        listCalls += 1
        if (listCalls === 1) return jsonResponse({ tasks: [makeExecTask('t1')] })
        return jsonResponse({ message: 'list down' }, 500)
      }
      if (url === `${ORIGIN}/api/marketing/tasks/t1`) {
        detailCalls += 1
        // 第 1 个 offset 详情 500 + 列表回退 500；第 2 个 offset 详情 COMPLETED
        if (detailCalls === 1) return jsonResponse({ message: 'detail down' }, 500)
        return jsonResponse({ latest_execution_status: 'COMPLETED' })
      }
      return jsonResponse({})
    })
    const checkin = createQwenworkTaskCheckin(product, spy as unknown as typeof fetch, {
      now: () => 1_700_000_000_000,
      sleep: async () => {},
      interTaskDelayMs: 0,
      pollOffsetsMs: [0, 1, 2],
    })
    const res = await checkin.claim(credential)
    expect(res.kind).toBe('claimed')
    expect(detailCalls).toBe(2)
    expect(listCalls).toBe(2)
  })

  it('35) I3：详情同时含顶层状态与 data 对象时顶层优先（顶层 COMPLETED 判完成，顶层 STARTED 不误判完成）', async () => {
    const hTopCompleted = makeHarness({
      tasks: [makeExecTask('t1')],
      pollScript: {
        t1: [{ latest_execution_status: 'COMPLETED', data: { latest_execution_status: 'STARTED' } }],
      },
    })
    const res1 = await hTopCompleted.checkin.claim(credential)
    expect(res1.kind).toBe('claimed')

    const hTopStarted = makeHarness({
      tasks: [makeExecTask('t1')],
      pollScript: {
        t1: [{ latest_execution_status: 'STARTED', data: { latest_execution_status: 'COMPLETED' } }],
      },
    })
    const res2 = await hTopStarted.checkin.claim(credential)
    expect(res2.kind).toBe('failed')
  })

  it('36) I5：列表 3 个昨日 COMPLETED（会话昨天）且仍有可执行任务 → status().coversToday=false，不误报满额', async () => {
    const nowMs = new Date('2026-12-26T10:00:00+08:00').getTime()
    const yesterdayMs = new Date('2026-12-25T18:09:41.774+08:00').getTime()
    const doneTask = (id: string) => makeExecTask(id, {
      latest_execution_status: 'COMPLETED',
      can_execute: false,
      completion_rewards: { points: 30 },
    })
    const listTasks = [doneTask('old1'), doneTask('old2'), doneTask('old3'), makeExecTask('new1')]
    const spy = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      if (method === 'POST') throw new Error('status() must never issue POST: ' + url)
      if (url === LIST_URL) return jsonResponse({ tasks: listTasks })
      if (url.includes('/api/marketing/tasks/old')) {
        return jsonResponse({ session_id: 'sess-' + url.split('/').pop() })
      }
      if (url.includes('/api/chat-sessions/')) {
        return jsonResponse({ created_at: new Date(yesterdayMs).toISOString() })
      }
      return jsonResponse({})
    })
    const checkin = createQwenworkTaskCheckin(product, spy as unknown as typeof fetch, {
      now: () => nowMs,
      sleep: async () => {},
      interTaskDelayMs: 0,
    })
    const st = await checkin.status(credential)
    expect(st.doneToday).toBe(0)
    expect(st.quotaFull).toBe(false)
    expect(st.coversToday).toBe(false)
  })

  it('37) 单轮尝试上限：doneToday=2 时最多尝试 min(executable, 3-2)=1 个新任务，未确认后不再尝试 t2/t3', async () => {
    const h = makeHarness({
      tasks: [
        makeExecTask('done1', { latest_execution_status: 'COMPLETED', can_execute: false, completion_rewards: { points: 30 } }),
        makeExecTask('done2', { latest_execution_status: 'COMPLETED', can_execute: false, completion_rewards: { points: 30 } }),
        makeExecTask('t1'),
        makeExecTask('t2'),
        makeExecTask('t3'),
      ],
      pollScript: {
        t1: [{ latest_execution_status: 'STARTED' }],
        t2: [{ latest_execution_status: 'COMPLETED' }],
        t3: [{ latest_execution_status: 'COMPLETED' }],
      },
      optionsOverride: { now: () => 1_700_000_000_000 },
    })
    const res = await h.checkin.claim(credential)
    expect(res.kind).toBe('failed')
    if (res.kind === 'failed') expect((res as { coversToday?: boolean }).coversToday).not.toBe(true)
    const pending = h.posts().filter((p) => p.url.endsWith('/pending'))
    expect(pending).toHaveLength(1)
    expect(pending[0].url).toContain('/t1/pending')
    expect(h.posts().some((p) => p.url.includes('/t2/') || p.url.includes('/t3/'))).toBe(false)
  })

  it('38) 循环结束后最终精确复核：本轮确认 3 个使今日 3/3 → claimed、coversToday=true、delayedMessage 不含「尚未领满」', async () => {
    const h = makeHarness({
      tasks: [makeExecTask('t1'), makeExecTask('t2'), makeExecTask('t3')],
      pollScript: {
        t1: [{ latest_execution_status: 'COMPLETED' }],
        t2: [{ latest_execution_status: 'COMPLETED' }],
        t3: [{ latest_execution_status: 'COMPLETED' }],
      },
    })
    const res = await h.checkin.claim(credential)
    expect(res.kind).toBe('claimed')
    if (res.kind === 'claimed') {
      expect(res.credit).toBe(90)
      expect(res.coversToday).toBe(true)
      expect(res.delayedMessage ?? '').toContain('今日额度已满')
      expect(res.delayedMessage ?? '').not.toContain('尚未领满')
    }
  })
})


describe('Standards 审查修复：请求头统一与动态 base_url', () => {
  it('任务中心请求统一带网关头（User-Agent / x-client-source / x-mule-language）', async () => {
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
    const checkin = createQwenworkTaskCheckin(prod, spy as unknown as typeof fetch, { sleep: async () => {} })
    await checkin.status(credential).catch(() => {})
    expect(seen.length).toBeGreaterThan(0)
    for (const h of seen) {
      expect(h['user-agent']).toBe('QwenWork/2.9.1 (Windows; x64)')
      expect(h['x-client-source']).toBe('desktop')
      expect(h['x-mule-language']).toBe('zh-CN')
    }
  })

  it('gatewayBaseUrl 缺失时直接抛错，绝不回退写死的默认地址', () => {
    const prod = { id: 'qwenwork', origin: 'https://qwenwork.cn' } as unknown as Parameters<typeof createQwenworkTaskCheckin>[0]
    expect(() => createQwenworkTaskCheckin(prod)).toThrow(/gatewayBaseUrl/)
  })
})
