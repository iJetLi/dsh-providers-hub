import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { AccountPool } from '../../src/account-pool.js'
import { collectClaimResults, JET_HUB_API_PATH, registerJetHubRpc } from '../../src/jet-hub-rpc.js'
import { createProviderCredits } from '../../src/provider-credits.js'
import { QWENWORK } from '../../src/qwenwork-product.js'
import * as channelHttpClient from '../../src/channel-http-client.js'
import type { CheckinStatus, ClaimOutcome } from '../../src/credits.js'
import type { RpcCreditsClaimAccountResult } from '../../src/types.js'

// React 替身：捕获元素树以便提取可见文本节点（照抄 credit-balance-row-render.spec.ts 思路）
const reactStub = {
  useState: (initial: unknown) => [initial, () => {}],
  useRef: (initial: unknown) => ({ current: initial }),
  useEffect: () => {},
  useMemo: (fn: () => unknown) => fn(),
  useCallback: (fn: unknown) => fn,
  useLayoutEffect: () => {},
  createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({ type, props, children: children.flat(10) }),
  Fragment: 'Fragment',
  StrictMode: 'StrictMode',
}

vi.mock('react', () => reactStub)

interface TreeNode {
  type: unknown
  props: Record<string, unknown> | null
  children: unknown[]
}

function collectText(node: unknown): string {
  if (typeof node === 'string') return node
  if (typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(collectText).join('')
  if (node !== null && typeof node === 'object') {
    const n = node as Partial<TreeNode>
    if (Array.isArray(n.children)) return n.children.map(collectText).join('')
  }
  return ''
}

function findByType(node: unknown, type: string): TreeNode[] {
  const out: TreeNode[] = []
  const walk = (n: unknown) => {
    if (n === null || typeof n !== 'object') return
    if (Array.isArray(n)) { n.forEach(walk); return }
    const item = n as TreeNode
    if (item.type === type) out.push(item)
    if (Array.isArray(item.children)) item.children.forEach(walk)
  }
  walk(node)
  return out
}

function findAllElements(node: unknown): TreeNode[] {
  const out: TreeNode[] = []
  const walk = (n: unknown) => {
    if (n === null || typeof n !== 'object') return
    if (Array.isArray(n)) { n.forEach(walk); return }
    const item = n as TreeNode
    if (item.type !== undefined) out.push(item)
    if (Array.isArray(item.children)) item.children.forEach(walk)
  }
  walk(node)
  return out
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

const accountEntry = {
  id: 'qw-grant-1',
  provider: 'qwenwork',
  nickname: '千问测试号',
  enabled: true,
  credentialRef: 'QWENWORK_ACCOUNT_AAAA1111',
  createdAt: 1,
}

/** 与 jet-hub-rpc.ts 端点接线一致：把 ProviderCredits.afterClaimNote 适配到骨架 deps.afterClaimNote */
function claimDepsWith(impl: ReturnType<typeof createProviderCredits>[string]) {
  return {
    resolve: async () => ({ value: JSON.stringify({ access_token: 't-qwenwork' }) }),
    fetchStatus: async () => ({
      active: true,
      todayCheckedIn: true,
      streakDays: 1,
      dailyCredit: 0,
      todayCredit: 0,
      isStreakDay: false,
      totalCredits: 0,
      checkinDates: [],
      activityName: '测试',
      themeName: '',
      endTime: '',
    }),
    afterClaimNote: impl.afterClaimNote === undefined
      ? undefined
      : (credential: unknown, _product: unknown, entry: typeof accountEntry, outcome: ClaimOutcome) =>
          impl.afterClaimNote!(credential, entry, { accountId: entry?.id } as never, outcome),
  }
}

describe('千问每日赠送积分双出口（issue #363）', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  describe('后端 afterClaimNote 与 collectClaimResults 骨架', () => {
    it('A. qwenwork 预检已签到后附加上钱包判据，message 以附注结尾', async () => {
      const impl = createProviderCredits()['qwenwork']
      expect(impl.afterClaimNote).toBeTypeOf('function')
      const fetchMock = vi.fn(async (input: unknown) => {
        const url = String(input instanceof Request ? input.url : input)
        if (url.includes('/api/v1/adapter/user/wallets')) {
          return jsonResponse({ code: 'ok', data: { daily_credits: { total_balance: 110 } } })
        }
        throw new Error('未预期的外网请求: ' + url)
      })
      vi.stubGlobal('fetch', fetchMock)

      const res = await collectClaimResults([accountEntry], QWENWORK, claimDepsWith(impl) as never)
      expect(res.results[0]?.outcome.kind).toBe('already-claimed')
      expect(res.results[0]?.outcome.message).toBe('今天已签到 · 今日登录赠送已到账 ✓')
      const walletCalls = fetchMock.mock.calls.filter((args) => String(args[0]).includes('/api/v1/adapter/user/wallets'))
      expect(walletCalls).toHaveLength(1)
      expect(fetchMock.mock.calls.length).toBe(1)
    })

    it('B. /wallets 返回 HTTP 500 时降级安全：kind 不变、message 无残留分隔符', async () => {
      const impl = createProviderCredits()['qwenwork']
      expect(impl.afterClaimNote).toBeTypeOf('function')
      vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ code: 'err' }, 500)))

      const res = await collectClaimResults([accountEntry], QWENWORK, claimDepsWith(impl) as never)
      expect(res.results[0]?.outcome.kind).toBe('already-claimed')
      expect(res.results[0]?.outcome.message).toBe('今天已签到')
      expect(res.results[0]?.outcome.message).not.toContain('undefined')
      expect(res.results[0]?.outcome.message).not.toContain(' · ')
    })

    it('F. afterClaimNote 对 failed 与 inactive（含 actionRequired:true）返回 undefined 且零请求（PR #87 口径）', async () => {
      const impl = createProviderCredits()['qwenwork']
      expect(impl.afterClaimNote).toBeTypeOf('function')
      const fetchMock = vi.fn(async () => jsonResponse({ code: 'ok', data: { daily_credits: { total_balance: 150 } } }))
      vi.stubGlobal('fetch', fetchMock)
      const credential = { access_token: 't-qwenwork' }
      const call = { accountId: accountEntry.id } as never
      const failedOutcome: ClaimOutcome = { kind: 'failed', code: 500, message: '千问任务领取失败：列表请求失败（HTTP 500）' }
      const inactiveOutcome: ClaimOutcome = { kind: 'inactive', actionRequired: true, message: '请在官方客户端完成今日任务' }

      const failedNote = await impl.afterClaimNote!(credential, accountEntry, call, failedOutcome)
      const inactiveNote = await impl.afterClaimNote!(credential, accountEntry, call, inactiveOutcome)

      expect(failedNote).toBeUndefined()
      expect(inactiveNote).toBeUndefined()
      expect(fetchMock).not.toHaveBeenCalled()
      expect(fetchMock.mock.calls.length).toBe(0)
    })

    it('G. afterClaimNote 把 entry.id 透传给 getChannelFetcher 做账号级路由', async () => {
      const impl = createProviderCredits()['qwenwork']
      const fetchMock = vi.fn(async () => jsonResponse({ code: 'ok', data: { daily_credits: { total_balance: 120 } } }))
      vi.stubGlobal('fetch', fetchMock)
      const spy = vi.spyOn(channelHttpClient, 'getChannelFetcher')
      try {
        const entry = { ...accountEntry, id: 'qw-grant-acct-42' }
        const outcome: ClaimOutcome = { kind: 'already-claimed', message: '今天已签到' }
        const note = await impl.afterClaimNote!({ access_token: 't-qwenwork' }, entry, { accountId: entry.id } as never, outcome)
        expect(note).toBe('今日登录赠送已到账 ✓')
        expect(spy).toHaveBeenCalledWith('qwenwork', entry.id)
      } finally {
        spy.mockRestore()
      }
    })

    it('C. qwenworkintl 无 afterClaimNote 且无签到（Task 1 成果），qwenwork 原签到能力不变', () => {
      const all = createProviderCredits()
      expect(all['qwenworkintl'].afterClaimNote).toBeUndefined()
      expect(all['qwenworkintl'].claim).toBeUndefined()
      expect(all['qwenworkintl'].fetchStatus).toBeUndefined()
      expect(all['qwenwork'].afterClaimNote).toBeTypeOf('function')
      expect(all['qwenwork'].claim).toBeTypeOf('function')
      expect(all['qwenwork'].fetchStatus).toBeTypeOf('function')
      expect(all['qwenwork'].precheckStatus).toBe(true)
    })
  })

  /** 启动真实 RPC（不 mock 端点参数适配层），fetchImpl 接管全部上游 HTTP。 */
  async function makeRealClaimAllRpc(fetchImpl: (input: unknown, init?: unknown) => Promise<Response>) {
    const credentialsStore = new Map<string, string>()
    const fakeCredentials = {
      resolve: async (ref: string) => {
        const v = credentialsStore.get(ref)
        return v === undefined ? undefined : { value: v, source: 'fake' }
      },
      describe: async (ref: string) => ({ configured: credentialsStore.has(ref), writable: true, source: 'fake' }),
      set: async (ref: string, value: string) => { credentialsStore.set(ref, value) },
      unset: async (ref: string) => { credentialsStore.delete(ref) },
    }
    const ctx = new Context()
    ctx.provide('credentials', fakeCredentials as never)
    ctx.provide('commands', { register: () => () => {}, definitions: [] } as never)
    ctx.provide('llm', {
      registerConfigurableProviders: () => ({ replace() {} }),
      registerAdapter: () => ({ replace() {} }),
      listModels: async () => [],
    } as never)
    const state: Record<string, unknown> = {}
    ctx.provide('settings', {
      register: () => ({ get: (k: string) => state[k], set: (k: string, v: unknown) => { state[k] = v }, replace: (v: unknown) => { Object.assign(state, v) }, update: (v: unknown) => { Object.assign(state, v) } }),
      describe: () => [],
    } as never)
    const pool = new AccountPool(ctx)
    let handler: ((req: Request) => Promise<Response>) | undefined
    ;(ctx as unknown as Record<string, unknown>).connection = {
      fetch: {
        register: (spec: { path: string; fetch: (req: Request) => Promise<Response> }) => {
          if (spec.path === JET_HUB_API_PATH) handler = spec.fetch
        },
      },
    }
    ;(ctx as unknown as Record<string, unknown>).inject = (_deps: string[], cb: (c: unknown) => void) => cb(ctx)
    registerJetHubRpc(ctx, pool, {} as never, undefined)
    await pool.addAccount({
      id: 'qw-real-ep-1', provider: 'qwenwork', nickname: '端点测试号', enabled: true,
      credentialRef: 'QWENWORK_ACCOUNT_ENDPOINT01', createdAt: 1, refreshable: true,
    })
    await fakeCredentials.set('QWENWORK_ACCOUNT_ENDPOINT01', JSON.stringify({ access_token: 'at-endpoint-1', site: 'cn' }))
    vi.stubGlobal('fetch', fetchImpl)
    const callClaim = async () => {
      const res = await handler!(new Request('http://localhost/api/jet-hub', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: 'r1', method: 'jet-hub', payload: { method: 'credits.claimAll', payload: { provider: 'qwenwork' } } }),
      }))
      const body = await res.json() as { result: { ok: boolean; value?: { results: Array<{ outcome: { kind: string; message?: string } }> } } }
      return body.result
    }
    return { callClaim }
  }
    it('D. 真实 RPC credits.claimAll 端点串联 qwenwork 的 afterClaimNote（验证端点参数序与凭据解析）', async () => {
      const fetchMock = vi.fn(async (input: unknown) => {
        const url = String(input instanceof Request ? input.url : input)
        if (url.includes('/api/v1/adapter/user/wallets')) {
          return jsonResponse({ code: 'ok', data: { daily_credits: { total_balance: 110 } } })
        }
        if (url.includes('task-center/tasks')) {
          return jsonResponse({ daily_limit_reached: true, tasks: [] }, 200)
        }
        throw new Error('测试禁止未知请求: ' + url)
      })
      const { callClaim } = await makeRealClaimAllRpc(fetchMock as unknown as (i: unknown) => Promise<Response>)
      const result = await callClaim()
      expect(result.ok).toBe(true)
      const results = result.value?.results ?? []
      expect(results.length).toBe(1)
      expect(results[0]!.outcome.kind).toBe('already-claimed')
      expect(results[0]!.outcome.message?.endsWith(' · 今日登录赠送已到账 ✓')).toBe(true)
      const walletCalls = fetchMock.mock.calls.filter((args) => String(args[0]).includes('/api/v1/adapter/user/wallets'))
      expect(walletCalls.length).toBe(1)
      const authHeader = String((walletCalls[0]?.[1] as { headers?: Record<string, string> } | undefined)?.headers?.Authorization ?? '')
      expect(authHeader).toContain('at-endpoint-1')
    })

    it('E. 真实端点下 /wallets 返回 500 时保留原 already-claimed 结局且无多余后缀', async () => {
      const fetchMock = vi.fn(async (input: unknown) => {
        const url = String(input instanceof Request ? input.url : input)
        if (url.includes('/api/v1/adapter/user/wallets')) return jsonResponse({ code: 'err' }, 500)
        if (url.includes('task-center/tasks')) return jsonResponse({ daily_limit_reached: true, tasks: [] }, 200)
        throw new Error('测试禁止未知请求: ' + url)
      })
      const { callClaim } = await makeRealClaimAllRpc(fetchMock as unknown as (i: unknown) => Promise<Response>)
      const result = await callClaim()
      expect(result.ok).toBe(true)
      const results = result.value?.results ?? []
      expect(results.length).toBe(1)
      expect(results[0]!.outcome.kind).toBe('already-claimed')
      expect(results[0]!.outcome.message ?? '').not.toContain('undefined')
      expect(results[0]!.outcome.message ?? '').not.toContain(' · ')
    })
  describe('前端 CreditBalanceRow 积分常驻行附注', () => {
    async function renderRow(dailyGrantNote?: unknown, provider = 'qwenwork') {
      const mod = await import('../../plugin-src/client/jet-hub.js')
      const Row = mod.__creditBalanceRowForTest as (p: Record<string, unknown>) => unknown
      const balance: Record<string, unknown> = { total: 500, expiredTotal: 0, packages: [] }
      if (dailyGrantNote !== undefined) balance.dailyGrantNote = dailyGrantNote
      const tree = Row({
        balance,
        error: undefined,
        loading: false,
        windowDays: 15,
        provider,
      })
      return tree
    }

    it('dailyGrantNote 非空时出现在 <dd> 可见文本与子元素中，且不挂子元素 title', async () => {
      const tree = await renderRow('今日登录赠送已到账 ✓')
      const fullText = collectText(tree)
      expect(fullText).toContain('今日登录赠送已到账 ✓')
      const dds = findByType(tree, 'dd')
      expect(dds.length).toBeGreaterThan(0)
      // M-2 hoverTitle 牙齿：删掉 lineText 里的 qwenworkGrantNote 后此断言必须变红
      expect(dds.some((dd) => typeof dd.props?.title === 'string' && (dd.props.title as string).includes('今日登录赠送已到账 ✓'))).toBe(true)
      expect(dds.some((dd) => collectText(dd).includes('今日登录赠送已到账 ✓'))).toBe(true)
      // 显式断言：承载该附注的子 <span>（dim-jh-creditPools）不挂自己的 title（title 统一由外层 <dd> hoverTitle 承载）
      const noteSpans = findAllElements(tree).filter((el) =>
        el.type === 'span' && typeof el.props?.className === 'string' && (el.props.className as string).includes('dim-jh-creditPools') && collectText(el) === '今日登录赠送已到账 ✓')
      expect(noteSpans.length).toBeGreaterThan(0)
      for (const el of noteSpans) {
        expect(el.props?.title).toBeUndefined()
      }
    })

    it('出口 A 按字段非空判断（不按 provider 硬编码，见 Spec 4.2 与 credits-capabilities.js）', async () => {
      // 字段非空即渲染，与 balance.usage 等通用附注同处理：未来任何渠道填该字段都能展示。
      const buddyTree = await renderRow('今日登录赠送已到账 ✓', 'buddy')
      expect(collectText(buddyTree)).toContain('今日登录赠送已到账 ✓')
      // 没有该字段的其他 provider 逐字不变（不受影响）
      const plainBuddy = await renderRow(undefined, 'buddy')
      expect(collectText(plainBuddy)).not.toContain('今日登录赠送')
      // 双站：国际站 qwenworkintl 同样允许展示
      const intlTree = await renderRow('今日登录赠送未到账（登录或 00:00 服务端补发）', 'qwenworkintl')
      expect(collectText(intlTree)).toContain('今日登录赠送未到账（登录或 00:00 服务端补发）')
    })

    it('dailyGrantNote 缺席时 fullText 不含 undefined、分隔符残留或赠送文案', async () => {
      const tree = await renderRow(undefined)
      const fullText = collectText(tree)
      expect(fullText).not.toContain('undefined')
      expect(fullText).not.toContain('今日登录赠送已到账')
      const dds = findByType(tree, 'dd')
      expect(dds.some((dd) => collectText(dd).includes('undefined'))).toBe(false)
      // 显式断言：dd 可见文本不以悬空分隔符（· 或 ，）结尾
      for (const dd of dds) {
        expect(collectText(dd).trim()).not.toMatch(/[·,，]$/)
      }
    })
  })

  describe('D2 短 TTL 缓存与 D5 契约字段（簇 E）', () => {
    const listUrlPart = '/api/marketing/v1/campaigns/task-center/tasks'
    // 东八区 2027-01-02 12:00:00（避开午夜边界，用 fake timers 精确推进）
    const dayStartUtcMs = Date.UTC(2027, 0, 2, 4, 0, 0)
    const quotaFullBody = { daily_limit_reached: true, tasks: [] }

    afterEach(() => {
      vi.useRealTimers()
    })

    function mockListFetch(impl?: (accountHint: string, callIdx: number) => Response) {
      let count = 0
      const fn = vi.fn(async (input: unknown, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input)
        if (!url.includes(listUrlPart)) throw new Error('unexpected non-list URL: ' + url)
        count += 1
        const headers = new Headers(init?.headers as HeadersInit)
        const auth = headers.get('Authorization') ?? ''
        if (impl) return impl(auth, count)
        return jsonResponse(quotaFullBody)
      })
      vi.stubGlobal('fetch', fn)
      return { fn, count: () => count }
    }

    it('D2 防御：fetchStatus 未传 accountId 时不读写共享缓存（两次调用各自发列表请求）', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(dayStartUtcMs + 1_000)
      const { count } = mockListFetch()
      const impl = createProviderCredits()['qwenwork'] as any
      const cred = { access_token: 'tok' }
      const r1 = await impl.fetchStatus(cred, {})
      const r2 = await impl.fetchStatus(cred, {})
      expect(r1).not.toBeNull()
      expect(r2).not.toBeNull()
      expect(count()).toBe(2)
    })

    it('D2: 同账号同日内 TTL 内重复 fetchStatus 只发一次列表 GET，返回非 null 带 dailyQuota', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(dayStartUtcMs)
      const { count } = mockListFetch()
      const impl = createProviderCredits()['qwenwork']
      const acct = 'qw-cache-acct-same-' + Date.now()
      const cred = { access_token: 't-cache-same' }

      const r1 = await impl.fetchStatus!(cred, { accountId: acct } as never)
      const r2 = await impl.fetchStatus!(cred, { accountId: acct } as never)
      expect(r1).not.toBeNull()
      expect(r1!.taskProgress?.dailyQuota).toBe(3)
      expect(r2).toEqual(r1)
      expect(count()).toBe(1)
    })

    it('D2: 同键并发 fetchStatus 共享一次 inflight 请求', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(dayStartUtcMs)
      const { count } = mockListFetch()
      const impl = createProviderCredits()['qwenwork']
      const acct = 'qw-cache-acct-concurrent'
      const results = await Promise.all([
        impl.fetchStatus!({ access_token: 't-conc' }, { accountId: acct } as never),
        impl.fetchStatus!({ access_token: 't-conc' }, { accountId: acct } as never),
      ])
      expect(results[0]).not.toBeNull()
      expect(results[1]).toEqual(results[0])
      expect(count()).toBe(1)
    })

    it('D2: 跨账号隔离，不同 accountId 不共享缓存', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(dayStartUtcMs)
      const { count } = mockListFetch((auth) => {
        const isA = auth === 'Bearer t-cache-A'
        return jsonResponse({ ...quotaFullBody, marker: isA ? 'A' : 'B' })
      })
      const impl = createProviderCredits()['qwenwork']
      await impl.fetchStatus!({ access_token: 't-cache-A' }, { accountId: 'qw-cache-cross-A' } as never)
      await impl.fetchStatus!({ access_token: 't-cache-B' }, { accountId: 'qw-cache-cross-B' } as never)
      expect(count()).toBe(2)
    })

    it('D2: 东八区跨日（零点前缓存、零点后重查）不命中缓存', async () => {
      // 东八区 2027-01-02 23:59:50 UTC 为 15:59:50Z
      vi.useFakeTimers({ toFake: ['Date'] })
      const utcDay = Date.UTC(2027, 0, 2)
      vi.setSystemTime(utcDay - 8 * 3600_000 + 23 * 3600_000 + 59 * 60_000 + 50_000)
      const { count } = mockListFetch()
      const impl = createProviderCredits()['qwenwork']
      const cred = { access_token: 't-cross-day' }
      const acct = 'qw-cache-cross-day'
      await impl.fetchStatus!(cred, { accountId: acct } as never)
      // 10 秒后已过东八区零点 23:59:50 + 10s = 次日 00:00:00（TTL 28s 内，故唯一失效原因是跨日）
      vi.setSystemTime(Date.now() + 10_000)
      await impl.fetchStatus!(cred, { accountId: acct } as never)
      expect(count()).toBe(2)
    })

    it('D2: TTL 过期后重新查询列表', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(dayStartUtcMs)
      const { count } = mockListFetch()
      const impl = createProviderCredits()['qwenwork']
      const cred = { access_token: 't-ttl' }
      const acct = 'qw-cache-ttl-expire'
      await impl.fetchStatus!(cred, { accountId: acct } as never)
      await impl.fetchStatus!(cred, { accountId: acct } as never)
      expect(count()).toBe(1)
      vi.advanceTimersByTime(31_000)
      await impl.fetchStatus!(cred, { accountId: acct } as never)
      expect(count()).toBe(2)
    })

    it('D2: 预检失败（返回 null）不写入缓存，下次立即重试', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(dayStartUtcMs)
      const { fn, count } = mockListFetch()
      fn.mockImplementationOnce(async () => { throw new Error('network down') })
      const impl = createProviderCredits()['qwenwork']
      const cred = { access_token: 't-fail' }
      const acct = 'qw-cache-fail'
      expect(await impl.fetchStatus!(cred, { accountId: acct } as never)).toBeNull()
      expect(await impl.fetchStatus!(cred, { accountId: acct } as never)).not.toBeNull()
      expect(fn.mock.calls.length).toBe(2)
    })

    it('D2: 返回 null 缓存为对象不缓存（只缓存非空结果）且容量上限不抛错', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(dayStartUtcMs)
      const { count } = mockListFetch()
      const impl = createProviderCredits()['qwenwork']
      for (let i = 0; i < 210; i += 1) {
        const r = await impl.fetchStatus!({ access_token: 't-cap' }, { accountId: 'qw-cache-cap-' + i } as never)
        expect(r).not.toBeNull()
      }
      expect(count()).toBe(210)
    })

    it('D2: claim 的 ClaimOutcome 与 afterClaimNote 的 outcome 门控不受缓存改变', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(dayStartUtcMs)
      mockListFetch()
      const impl = createProviderCredits()['qwenwork']
      const outcome = await impl.claim!({ access_token: 't-claim-shape' }, { id: 'qw-claim-shape' } as never, { accountId: 'qw-claim-shape' } as never)
      expect(outcome.kind).toBe('already-claimed')
      expect('taskProgress' in outcome).toBe(true)
    })

    it('D5: collectClaimResults 产出的结果行带 provider，兼容老宿主 undefined 类型', async () => {
      const impl: NonNullable<ReturnType<typeof createProviderCredits>[string]> = {
        fetchStatus: async (): Promise<CheckinStatus> => ({
          active: true, todayCheckedIn: true, streakDays: 0, dailyCredit: 0, todayCredit: 0,
          isStreakDay: false, totalCredits: 0, checkinDates: [], activityName: '', themeName: '', endTime: '',
        }),
        claim: async () => ({ kind: 'already-claimed', message: '已领' }),
        precheckStatus: true,
      }
      const res = await collectClaimResults([accountEntry], { id: 'qwenwork' } as never, claimDepsWith(impl) as never)
      const row: RpcCreditsClaimAccountResult = res.results[0]!
      expect(row.provider).toBe('qwenwork')
      const legacyRow: RpcCreditsClaimAccountResult = { accountId: 'a', nickname: 'n', outcome: { kind: 'claimed' } }
      expect(legacyRow.provider).toBeUndefined()
    })
  })

})
