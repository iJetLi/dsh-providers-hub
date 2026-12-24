import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createQwenworkOnboarding, type QwenworkTasksProductLike } from '../../src/qwenwork-tasks.js'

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

describe('createQwenworkOnboarding', () => {
  it('全 EXECUTION 真机 fixture：status 返回空任务表，claim 只发 1 次 GET 且零 POST', async () => {
    const fixture = JSON.parse(
      readFileSync(join(process.cwd(), 'tests', 'fixtures', 'qwenwork', 'task-center-cn.json'), 'utf8'),
    ) as unknown
    const spy = vi.fn().mockImplementation(async () => jsonResponse(fixture))
    const onboarding = createQwenworkOnboarding(product, spy as unknown as typeof fetch)

    const status = await onboarding.status!(credential, {} as never)
    expect(status).toEqual({ tasks: {}, earned: 0, total: 0, titles: {}, points: {} })

    const claimed = await onboarding.claim!(credential, {} as never)
    expect(claimed).toEqual({ claimed: [], skipped: [], earned: 0, total: 0 })

    expect(spy).toHaveBeenCalledTimes(2)
    for (const call of spy.mock.calls) {
      const init = (call[1] ?? {}) as RequestInit
      expect(init.method ?? 'GET').toBe('GET')
    }
    const [url, init] = spy.mock.calls[0] as [string, RequestInit]
    expect(url).toBe(
      `${product.origin}/api/marketing/v1/campaigns/task-center/tasks?include=task-center-presentation&defer_repeat_rewards=true&include_reward_claims=true`,
    )
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${credential.access_token}`)
    expect((init.headers as Record<string, string>)['User-Agent']).toBe(product.userAgent)
    for (const call of spy.mock.calls) {
      expect(String(call[0])).not.toContain('/pending')
      expect(String(call[0])).not.toContain('claim-reward')
    }
  })

  it('混合任务列表：只 POST 可领的 REWARD_CLAIM 任务，带 CSRF 头，EXECUTION 完全不出现在请求里', async () => {
    const tasks = [
      makeRewardTask({ task_id: 'rc_done', status: 'COMPLETED', benefits: [{ benefit_type: 'POINTS', quantity: 30 }] }),
      makeRewardTask({ task_id: 'rc_ok', name: '可领取奖励', benefits: [{ benefit_type: 'POINTS', quantity: 40 }] }),
      makeRewardTask({ task_id: 'rc_cannot', can_execute: false, benefits: [{ benefit_type: 'POINTS', quantity: 20 }] }),
      { task_id: 'exec_1', name: '对话任务1', task_type: 'EXECUTION', can_execute: true, benefits: [{ benefit_type: 'POINTS', quantity: 999 }] },
      { task_id: 'exec_2', name: '对话任务2', task_type: 'EXECUTION', can_execute: true },
    ]
    const spy = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'GET') return jsonResponse({ tasks })
      expect(url).toBe(`${product.origin}/api/marketing/v1/tasks/rc_ok/claim-reward`)
      return jsonResponse({ status: 'COMPLETED' })
    })
    const onboarding = createQwenworkOnboarding(product, spy as unknown as typeof fetch)

    const st = await onboarding.status!(credential, {} as never)
    // key 为可读标题（重名附序号）：rc_done 与 rc_cannot 默认同名 → 第二个为「领取测试奖励 #2」
    expect(st.tasks).toEqual({ '领取测试奖励': true, '可领取奖励': false, '领取测试奖励 #2': false })
    expect(st.titles?.['可领取奖励']).toBe('可领取奖励')
    expect(st.points).toEqual({ '领取测试奖励': 30, '可领取奖励': 40, '领取测试奖励 #2': 20 })
    expect(st.earned).toBe(30)
    expect(st.total).toBe(90)

    const res = await onboarding.claim!(credential, {} as never)
    expect(res.claimed).toEqual([{ key: '可领取奖励', title: '可领取奖励', points: 40 }])
    // skipped 严格只放「此前已完成」：不可领的 rc_cannot 不进 skipped（避免前端误报「此前已完成」）
    expect(res.skipped).toEqual(['领取测试奖励'])
    // earned 为累计已领口径：30(此前已完成) + 40(本次领到)
    expect(res.earned).toBe(70)
    expect(res.total).toBe(90)

    const posts = spy.mock.calls.filter((c) => ((c[1] as RequestInit | undefined)?.method ?? 'GET') === 'POST')
    expect(posts).toHaveLength(1)
    const headers = posts[0]?.[1]?.headers as Record<string, string>
    expect(headers['X-Marketing-CSRF']).toBe('1')
    expect(headers.Authorization).toBe(`Bearer ${credential.access_token}`)
    expect(headers['User-Agent']).toBe(product.userAgent)
    expect(headers['Content-Type']).toBe('application/json')
    for (const call of spy.mock.calls) {
      expect(String(call[0])).not.toContain('exec_1')
      expect(String(call[0])).not.toContain('exec_2')
    }
  })

  it('兼容 data.tasks 包裹格式与 taskId / task_name / title 字段', async () => {
    const payload = {
      data: {
        tasks: [
          makeRewardTask({ task_id: undefined, taskId: 'wrapped_a', task_name: '包裹任务A', name: undefined, points: undefined, benefits: [] }),
          makeRewardTask({ task_id: 'wrapped_b', task_name: undefined, name: undefined, title: '包裹任务B标题超长截断测试一二三四五六七八九十十一十二十三', benefits: [{ benefit_type: 'POINTS', quantity: 15 }, { benefit_type: 'POINTS', quantity: 5 }] }),
        ],
      },
    }
    const spy = vi.fn().mockResolvedValue(jsonResponse(payload))
    const onboarding = createQwenworkOnboarding(product, spy as unknown as typeof fetch)
    const st = await onboarding.status!(credential, {} as never)
    const keyA = '包裹任务A'
    const keyB = Array.from('包裹任务B标题超长截断测试一二三四五六七八九十十一十二十三').slice(0, 24).join('')
    expect(st.tasks).toEqual({ [keyA]: false, [keyB]: false })
    expect(st.titles?.[keyA]).toBe('包裹任务A')
    expect(st.titles?.[keyB]).toHaveLength(24)
    expect(st.points?.[keyA]).toBe(0)
    expect(st.points?.[keyB]).toBe(20)
    expect(st.total).toBe(20)
  })

  it('单个领取返回 409 / 400 或返回非 COMPLETED 状态时只记入 errors（不进 skipped），并继续下一个', async () => {
    const tasks = [
      makeRewardTask({ task_id: 'rc_409', name: '冲突任务' }),
      makeRewardTask({ task_id: 'rc_400', name: '错误请求任务' }),
      makeRewardTask({ task_id: 'rc_started', name: '未完成状态任务' }),
      makeRewardTask({ task_id: 'rc_ok', name: '正常任务', benefits: [{ benefit_type: 'POINTS', quantity: 60 }] }),
    ]
    const posted: string[] = []
    const spy = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'GET') return jsonResponse({ tasks })
      posted.push(url)
      if (url.includes('rc_409')) return jsonResponse({ code: 'sold_out' }, 409)
      if (url.includes('rc_400')) return jsonResponse({ message: 'task_phone_required' }, 400)
      if (url.includes('rc_started')) return jsonResponse({ status: 'STARTED' })
      return jsonResponse({ status: 'COMPLETED' })
    })
    const onboarding = createQwenworkOnboarding(product, spy as unknown as typeof fetch)
    const res = await onboarding.claim!(credential, {} as never)
    expect(posted).toEqual([
      `${product.origin}/api/marketing/v1/tasks/rc_409/claim-reward`,
      `${product.origin}/api/marketing/v1/tasks/rc_400/claim-reward`,
      `${product.origin}/api/marketing/v1/tasks/rc_started/claim-reward`,
      `${product.origin}/api/marketing/v1/tasks/rc_ok/claim-reward`,
    ])
    expect(res.claimed).toEqual([{ key: '正常任务', title: '正常任务', points: 60 }])
    expect(res.skipped).toEqual([])
    expect(res.errors).toEqual([
      '冲突任务: HTTP 409: sold_out',
      '错误请求任务: HTTP 400: task_phone_required',
      '未完成状态任务: status=STARTED',
    ])
    expect(res.earned).toBe(60)
    expect(res.total).toBe(210)
  })

  it('latest_execution_status 为 COMPLETED 但 status 为 STARTED 且 can_execute 的 REWARD_CLAIM 仍会被领取', async () => {
    const tasks = [
      makeRewardTask({
        task_id: 'rc_exec_done_claim_pending',
        name: '执行完成待领奖',
        latest_execution_status: 'COMPLETED',
        status: 'STARTED',
        can_execute: true,
        benefits: [{ benefit_type: 'POINTS', quantity: 45 }],
      }),
      makeRewardTask({ task_id: 'rc_disabled', task_status: 'DISABLED', can_execute: true }),
    ]
    const spy = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'GET') return jsonResponse({ tasks })
      expect(url).toBe(`${product.origin}/api/marketing/v1/tasks/rc_exec_done_claim_pending/claim-reward`)
      return jsonResponse({ status: 'COMPLETED' })
    })
    const onboarding = createQwenworkOnboarding(product, spy as unknown as typeof fetch)
    const st = await onboarding.status!(credential, {} as never)
    expect(st.tasks).toEqual({ '执行完成待领奖': false, '领取测试奖励': false })
    expect(st.earned).toBe(0)

    const res = await onboarding.claim!(credential, {} as never)
    expect(res.claimed).toEqual([{ key: '执行完成待领奖', title: '执行完成待领奖', points: 45 }])
    expect(res.skipped).toEqual([])
    expect(res.earned).toBe(45)
  })

  it('遇到 401 立即抛错且不再发后续领取请求', async () => {
    const tasks = [
      makeRewardTask({ task_id: 'rc_401', name: '鉴权失败任务' }),
      makeRewardTask({ task_id: 'rc_next', name: '后续任务' }),
    ]
    const spy = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'GET') return jsonResponse({ tasks })
      return jsonResponse({ code: 'unauthorized' }, 401)
    })
    const onboarding = createQwenworkOnboarding(product, spy as unknown as typeof fetch)
    await expect(onboarding.claim!(credential, {} as never)).rejects.toThrow(/401/)
    expect(spy).toHaveBeenCalledTimes(2) // 1 次 GET + 1 次 POST
  })

  it('status 的 GET 返回 401 时抛出带状态码的错误', async () => {
    const spy = vi.fn().mockResolvedValue(jsonResponse({}, 401))
    const onboarding = createQwenworkOnboarding(product, spy as unknown as typeof fetch)
    await expect(onboarding.status!(credential, {} as never)).rejects.toThrow(/401/)
  })

  it('返回的 claimed 元素含非空 title 与 key，标题缺失时回落 key', async () => {
    const tasks = [
      makeRewardTask({ task_id: 'rc_no_name', name: undefined, title: undefined, task_name: undefined }),
    ]
    const spy = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'GET') return jsonResponse({ data: { tasks } })
      return jsonResponse({})
    })
    const onboarding = createQwenworkOnboarding(product, spy as unknown as typeof fetch)
    const res = await onboarding.claim!(credential, {} as never)
    expect(res.claimed).toHaveLength(1)
    expect(res.claimed[0]?.key).toBe('rc_no_name')
    expect(typeof res.claimed[0]?.title).toBe('string')
    expect(res.claimed[0]?.title.length).toBeGreaterThan(0)
    expect(res.skipped).toEqual([])
  })

  it('sold_out 的 REWARD_CLAIM 不可领（不发 POST 且不进 skipped），task_id 在 URL 中正确编码', async () => {
    const tasks = [
      makeRewardTask({ task_id: 'rc_sold', sold_out: true, can_execute: true }),
      makeRewardTask({ task_id: 'rc space/1', can_execute: true }),
    ]
    const spy = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'GET') return jsonResponse({ tasks })
      expect(url).toBe(`${product.origin}/api/marketing/v1/tasks/rc%20space%2F1/claim-reward`)
      return jsonResponse({ status: 'COMPLETED' })
    })
    const onboarding = createQwenworkOnboarding(product, spy as unknown as typeof fetch)
    const res = await onboarding.claim!(credential, {} as never)
    // 两个任务默认同名 → 第二个 key 为「领取测试奖励 #2」；claim URL 仍用原始 task_id
    expect(res.claimed.map((c) => c.key)).toEqual(['领取测试奖励 #2'])
    expect(res.skipped).toEqual([])
    expect(res.errors).toBeUndefined()
    const posts = spy.mock.calls.filter((c) => ((c[1] as RequestInit | undefined)?.method ?? 'GET') === 'POST')
    expect(posts).toHaveLength(1)
  })
})
