import { afterEach, describe, expect, it, vi } from 'vitest'
import { createQwenworkTaskCheckin, type QwenworkTasksProductLike } from '../../src/qwenwork-tasks.js'

const product: QwenworkTasksProductLike = {
  id: 'qwenwork',
  origin: 'https://qwenwork.example.test',
  gatewayBaseUrl: 'https://gateway.example.test',
  userAgent: 'QwenworkTestUA/1.0',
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
    const spy = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      calls.push({ url, init: init ?? {} })
      const method = init?.method ?? 'GET'
      if (method === 'GET' && url === LIST_URL) {
        if (plan.listStatus && plan.listStatus !== 200) return jsonResponse({ message: 'server error' }, plan.listStatus)
        return jsonResponse(plan.listBody ?? { tasks: plan.tasks ?? [] })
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
      expect(sess.session_name.startsWith('Jet Hub · ')).toBe(true)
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
    const tasks = Array.from({ length: 30 }, (_, i) => makeExecTask(`t${i + 1}`))
    const h = makeHarness({ tasks, pollScript: { t1: [{ latest_execution_status: 'STARTED' }] } })
    const res = await h.checkin.claim(credential)
    expect(res).toEqual({ kind: 'already-claimed', message: '今日 3 个任务奖励已全部领取（今日任务额度已满）' })
    expect(h.posts()).toHaveLength(3)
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

  it('5) 第 2 个任务 turns/report 403（第 1 个已完成）→ claimed credit=30，第 3 个任务零 POST', async () => {
    const h = makeHarness({
      tasks: [makeExecTask('t1'), makeExecTask('t2'), makeExecTask('t3')],
      turnStatusMap: { t2: 403 },
    })
    const res = await h.checkin.claim(credential)
    expect(res.kind).toBe('claimed')
    if (res.kind === 'claimed') {
      expect(res.credit).toBe(30)
      expect(res.delayedMessage).toContain('中止')
    }
    const posts = h.posts()
    // t1 三个 POST + t2 pending/session/turn 三个 POST，t3 零 POST
    expect(posts).toHaveLength(6)
    expect(posts.some((p) => p.url.includes('/t3/'))).toBe(false)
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
    expect(res).toEqual({ kind: 'already-claimed', message: '今日 3 个任务奖励已全部领取（今日任务额度已满）' })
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
      expect(res.message).toContain('上报后未确认完成')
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
    if (res.kind === 'failed') expect(res.code).toBe(-1)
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
    expect(s1.session_name).toBe(('Jet Hub · ' + longTitle).slice(0, 50))
    expect(s1.session_name).toHaveLength(50)
    const t1 = JSON.parse(String(turns[0].init.body)) as Record<string, string>
    expect(t1.prompt_preview).toBe(longPrompt.slice(0, 200))
    const s2 = JSON.parse(String(sessions[1].init.body)) as Record<string, string>
    expect(s2.session_name).toBe('Jet Hub · 无提示词标题')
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

  it('21) 今日已完成 2 个（doneCount=2）→ 最多只完整执行 1 个新任务（3 个写 POST），coversToday=false', async () => {
    const h = makeHarness({
      tasks: [
        makeExecTask('done1', { latest_execution_status: 'COMPLETED', can_execute: false }),
        makeExecTask('done2', { latest_execution_status: 'COMPLETED', can_execute: false }),
        makeExecTask('t1'),
        makeExecTask('t2'),
        makeExecTask('t3'),
      ],
    })
    const res = await h.checkin.claim(credential)
    expect(res.kind).toBe('claimed')
    if (res.kind === 'claimed') {
      expect(res.credit).toBe(30)
      expect(res.coversToday).toBe(false)
    }
    const posts = h.posts()
    expect(posts).toHaveLength(3)
    expect(posts.some((p) => p.url.includes('/done1/'))).toBe(false)
    expect(posts.some((p) => p.url.includes('/done2/'))).toBe(false)
    expect(posts.some((p) => p.url.includes('/t2/'))).toBe(false)
    expect(posts.some((p) => p.url.includes('/t3/'))).toBe(false)
  })

  it('22) 本轮完成但途中撞 STARTED（limitReached=true）→ claimed 且 coversToday=true', async () => {
    const h = makeHarness({
      tasks: [makeExecTask('t1'), makeExecTask('t2'), makeExecTask('t3')],
      pollScript: {
        t1: [{ latest_execution_status: 'COMPLETED' }],
        t2: [{ latest_execution_status: 'STARTED' }],
      },
    })
    const res = await h.checkin.claim(credential)
    expect(res.kind).toBe('claimed')
    if (res.kind === 'claimed') {
      expect(res.credit).toBe(30)
      expect(res.coversToday).toBe(true)
      expect(res.delayedMessage).toContain('今日额度已满')
      expect(res.delayedMessage).not.toContain('部分任务未成功')
    }
    expect(h.posts()).toHaveLength(6)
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
      expect(res.message).toContain('上报后未确认完成')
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
})
