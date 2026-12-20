import { describe, expect, it, vi } from 'vitest'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { lobsteraiCatalogBlock, LobsteraiModelAccess } from '../../src/lobsterai-model-access.js'
import { LobsteraiAdapter } from '../../src/lobsterai-adapter.js'
import { AgnescodeAdapter } from '../../src/agnescode-adapter.js'
import { AGNESCODE, AGNESCODE_INTL } from '../../src/agnescode-product.js'
import { fetchAgnescodeSubscription } from '../../src/agnescode.js'

const model = 'qwen4-max'
const request = { model, messages: [{ role: 'user', content: 'hi' }] } as GenerateOptions
async function run(adapter: AgnescodeAdapter | LobsteraiAdapter) {
  for await (const _ of adapter.stream(request)) { /* 消费整个流 */ }
}
const account = (id: string) => ({ id, enabled: true, credentialRef: id, modelRateLimits: {} as Record<string, number> })

describe('LobsterAI 逐账号订阅', () => {
  it('面板留全量，目录刷新后立即改变可选目录，未授权的直连不发请求', async () => {
    const accounts = [account('a'), account('b')]
    let paid = false
    const load = vi.fn(async (_ref: string, id: string) => [
      { id: model, name: 'Max', accessible: id === 'b' && paid, subscriptionPriority: true },
      { id: 'unavailable', name: 'Closed', accessible: false },
      { id: 'normal', name: 'Normal', subscriptionPriority: true },
    ])
    const access = new LobsteraiModelAccess(() => accounts, load)
    const resolveCredential = vi.fn(async () => undefined)
    const adapter = new LobsteraiAdapter({
      modelAccess: access, credentialRef: 'test' as never, resolveCredential,
      refresh: async () => {}, fetchRemoteModels: () => access.refresh(),
    })
    const ids = async () => (await adapter.listModels('lobsterai')).map(m => m.id)
    expect(await ids()).toEqual(['normal'])
    expect(adapter.listAllModels()[0]).toMatchObject({ accountRestrictions: [
      { accountId: 'a', reason: 'membership' }, { accountId: 'b', reason: 'membership' },
    ] })
    expect(access.restrictions('unavailable')[0]?.reason).toBe('unavailable')
    await expect(run(adapter)).rejects.toThrow(/订阅/)
    expect(resolveCredential).not.toHaveBeenCalled()
    paid = true
    expect(await ids()).toEqual(['normal'])
    expect(load).toHaveBeenCalledTimes(2)
    // F2：走既有的正常刷新入口 adapter.refresh()（后台目录刷新器/目录 TTL 用的同一条路），
    // 不再依赖已删除的 refreshForPanel()。
    await adapter.refresh()
    expect(await ids()).toContain(model)
    expect(access.excluded(model)).toEqual(new Set(['a']))
    accounts[1]!.modelRateLimits[model] = Date.now() + 60000
    expect(access.permitted(model, true)).toBe(false)
    expect(access.permitted(model)).toBe(true)
    paid = false
    await adapter.refresh()
    expect(await ids()).not.toContain(model)
  })

  it('40302 只暂停该账号，恢复前不重复查询，不暴露上游原文', async () => {
    const until = Date.now() + 3600_000
    const body = { code: 40302, data: { accountAccess: { restrictedUntil: new Date(until).toISOString() } } }
    expect(lobsteraiCatalogBlock(403, { code: 403 })).toBeUndefined()
    expect(lobsteraiCatalogBlock(403, { code: 40302 })).toBeUndefined()
    const block = lobsteraiCatalogBlock(403, body)!
    const load = vi.fn(async (ref: string) => ref === 'a' ? block : [{ id: model, name: 'Max' }])
    const accounts = [account('a')]
    const access = new LobsteraiModelAccess(() => accounts, load)
    await access.refresh()
    await access.refresh()
    expect(load).toHaveBeenCalledTimes(1)
    expect(access.blockedLabel()).toContain('UTC')
    expect(access.restrictions(model)).toEqual([{ accountId: 'a', reason: 'unavailable' }])
    expect(access.permitted(model, true)).toBe(false)
    accounts.push(account('b'))
    await access.refresh()
    expect(access.blockedLabel()).toBeUndefined()
    expect(access.permitted(model, true)).toBe(true)
    expect(load).toHaveBeenCalledTimes(2)
    const now = vi.spyOn(Date, 'now').mockReturnValue(until + 1)
    try {
      expect(access.needsRefresh()).toBe(true)
      await access.refresh()
      expect(load).toHaveBeenCalledTimes(4)
    } finally {
      now.mockRestore()
    }
  })

  it('失败、账号替换、禁用和目录缺项互相隔离', async () => {
    const accounts = [account('a'), account('b'), account('c')]
    const access = new LobsteraiModelAccess(() => accounts, async (_ref, id) => {
      if (id === 'a') throw Error('offline')
      return [{ id: id === 'b' ? model : 'other', name: 'Test' }]
    })
    await access.refresh()
    expect(access.restrictions(model)).toEqual([
      { accountId: 'a', reason: 'catalog-failed' }, { accountId: 'c', reason: 'unavailable' },
    ])
    accounts[1]!.credentialRef = 'new'
    expect(access.needsRefresh()).toBe(true)
    // F3：快照失配 = catalog-failed = 未知 ≠ 否定（fail-open，与 #269 TRAE 同口径）
    expect(access.permitted(model)).toBe(true)
    accounts[0]!.enabled = false
    expect(access.excluded(model)).toEqual(new Set(['c']))
  })

  it('F3 目录读取失败 / 未知快照 fail-open：permitted 放行，excluded 不排除 catalog-failed，restrictions 仍如实展示', async () => {
    const accounts = [account('a')]
    const access = new LobsteraiModelAccess(() => accounts, async () => { throw new Error('503') })
    await access.refresh()
    expect(access.restrictions(model)).toEqual([{ accountId: 'a', reason: 'catalog-failed' }])
    expect(access.excluded(model)).toEqual(new Set())
    expect(access.permitted(model)).toBe(true)
    expect(access.permitted(model, true)).toBe(true)
    // 明确的限制仍阻断（不能把 fail-open 扩大成「什么都不挡」）
    const blocked = new LobsteraiModelAccess(() => accounts, async () => [
      { id: model, name: 'Max', accessible: false },
    ])
    await blocked.refresh()
    expect(blocked.excluded(model)).toEqual(new Set(['a']))
    expect(blocked.permitted(model)).toBe(false)
    // 冷启动尚无快照：同样是未知（catalog-failed）⇒ fail-open
    const cold = new LobsteraiModelAccess(() => accounts, async () => [])
    expect(cold.excluded(model)).toEqual(new Set())
    expect(cold.permitted(model)).toBe(true)
  })

  it('F4 40302：缺 accountAccess 不定为受限；过期时间戳不挡已到期用户；无 until 只退避 20 分钟', () => {
    const now = Date.now()
    expect(lobsteraiCatalogBlock(403, { code: 40302 })).toBeUndefined()
    expect(lobsteraiCatalogBlock(403, { code: 40302, data: {} })).toBeUndefined()
    expect(lobsteraiCatalogBlock(403, { code: 40302, data: { accountAccess: null } })).toBeUndefined()
    // 明确给出的恢复时间已过期 ⇒ 不再当作 block（返回 undefined，由下一次正常目录请求重试）
    expect(lobsteraiCatalogBlock(403, {
      code: 40302, data: { accountAccess: { restrictedUntil: new Date(now - 1).toISOString() } },
    })).toBeUndefined()
    // 无 until（或缺字段/无法解析）⇒ 只做 20 分钟退避，不伪造恢复时间
    for (const accountAccess of [{}, { restrictedUntil: 'not-a-date' }]) {
      const backoff = lobsteraiCatalogBlock(403, { code: 40302, data: { accountAccess } })!
      expect(backoff.until).toBeUndefined()
      expect(backoff.retryAt - now).toBeGreaterThanOrEqual(20 * 60_000)
      expect(backoff.retryAt - now).toBeLessThan(20 * 60_000 + 2_000)
    }
  })

  it('F4 restrictedUntil 过期：不进入 block，不阻挡 permitted，按 60s 失败退避重试', async () => {
    vi.useFakeTimers()
    try {
      const base = Date.now()
      const body = { code: 40302, data: { accountAccess: { restrictedUntil: new Date(base - 1).toISOString() } } }
      const block = lobsteraiCatalogBlock(403, body)
      expect(block, '过期时间戳不能再被当成受限（否则每次刷新又续 20 分钟）').toBeUndefined()
      const accounts = [account('a')]
      // 上游反复回同一个过期时间戳时，fetchAccountModels 会走 `?? []`（没有任何模型）
      const load = vi.fn(async (): Promise<never[]> => [])
      const access = new LobsteraiModelAccess(() => accounts, load)
      await access.refresh()
      expect(access.blockedLabel()).toBeUndefined()
      expect(access.permitted(model)).toBe(true)
      expect(access.restrictions(model)).toEqual([{ accountId: 'a', reason: 'catalog-failed' }])
      vi.setSystemTime(base + 59_999)
      expect(access.needsRefresh()).toBe(false)
      vi.setSystemTime(base + 60_000)
      expect(access.needsRefresh(), '失败退避 60s 到点后应重新尝试（不是 20 分钟）').toBe(true)
      await access.refresh()
      expect(load).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('F4 blockedLabel：没有 until 的受限账号不参与最早恢复时刻（不能把别号的 until 抹成 0）', async () => {
    const until = Date.now() + 3600_000
    const untilBody = { code: 40302, data: { accountAccess: { restrictedUntil: new Date(until).toISOString() } } }
    const backoffBody = { code: 40302, data: { accountAccess: {} } }
    const accounts = [account('a'), account('b')]
    const access = new LobsteraiModelAccess(() => accounts, async (_ref, id) =>
      (id === 'a' ? lobsteraiCatalogBlock(403, untilBody) : lobsteraiCatalogBlock(403, backoffBody))!)
    await access.refresh()
    const label = access.blockedLabel()
    expect(label).toContain('UTC')
    expect(label).toContain(new Date(until).toISOString().slice(0, 19).replace('T', ' '))
    // `?? 0` 变异会让 earliest 变 0，label 退化成不带时间的「账号受限」
  })

  it('F6 全号 40302 受限：不改 name（倍率留在末尾），整句进 description 且保留上游原文，不占 badge', async () => {
    const accounts = [account('a')]
    let blockedNow = false
    const remote = { id: model, name: 'Max', description: '上游原文', costMultiplier: 0.71, accessible: true }
    const load = vi.fn(async () => blockedNow
      ? lobsteraiCatalogBlock(403, { code: 40302, data: { accountAccess: { restrictedUntil: new Date(Date.now() + 3600_000).toISOString() } } })!
      : [remote])
    const access = new LobsteraiModelAccess(() => accounts, load)
    const adapter = new LobsteraiAdapter({
      modelAccess: access, credentialRef: 'test' as never, resolveCredential: async () => undefined,
      refresh: async () => {}, fetchRemoteModels: () => access.refresh(),
    })
    expect((await adapter.listModels('lobsterai')).map(m => m.id)).toEqual([model])
    blockedNow = true
    await adapter.refresh()
    expect(access.blockedLabel()).toContain('UTC')
    const [entry] = adapter.listAllModels()
    expect(entry?.name).toBe('Max · x0.71')
    expect(entry?.name).not.toContain('账号受限')
    expect(entry?.description).toContain('上游原文')
    expect(entry?.description).toContain('账号受限')
    expect(entry?.description).toContain('UTC')
    expect('badge' in (entry ?? {})).toBe(false)
  })

  it('F5 冷启动全账号失败：按 access 的 60s 退避重查，不被 gate 的 30s 冷却带快', async () => {
    vi.useFakeTimers()
    try {
      const base = Date.now()
      const accounts = [account('a'), account('b')]
      const load = vi.fn(async () => { throw new Error('offline') })
      const access = new LobsteraiModelAccess(() => accounts, load)
      const adapter = new LobsteraiAdapter({
        modelAccess: access, credentialRef: 'test' as never, resolveCredential: async () => undefined,
        refresh: async () => {}, fetchRemoteModels: () => access.refresh(),
      })
      await adapter.listModels('lobsterai')
      expect(load).toHaveBeenCalledTimes(2)
      // 30s：gate 冷却已过，但 access.retryAt（60s）未到 ⇒ 不得重查
      vi.setSystemTime(base + 30_000)
      await adapter.listModels('lobsterai')
      expect(load, '不得在 access 的 60s 退避内因 gate 的 30s 冷却结束而重查').toHaveBeenCalledTimes(2)
      vi.setSystemTime(base + 59_999)
      await adapter.listModels('lobsterai')
      expect(load).toHaveBeenCalledTimes(2)
      vi.setSystemTime(base + 60_000)
      await adapter.listModels('lobsterai')
      expect(load).toHaveBeenCalledTimes(4)
    } finally {
      vi.useRealTimers()
    }
  })
})

for (const product of [AGNESCODE, AGNESCODE_INTL]) describe(product.id, () => {
  const credential = (id: string) => ({ access_token: id, bff_base: product.fallbackBffBase })
  function fixture() {
    const tiers = new Map([['a', 'Free'], ['b', 'Starter']])
    const chats: string[] = []
    const rejected = new Set<string>()
    const balanceDown = new Set<string>()
    const catalogDown = new Set<string>()
    const markLimited = vi.fn()
    const fetchImpl: typeof fetch = async (input, init) => {
      const path = new URL(String(input))
      expect(path.origin).toBe(new URL(product.fallbackBffBase).origin)
      const id = new Headers(init?.headers).get('authorization')!.split(' ')[1]!
      if (path.pathname.endsWith('/v2/models')) {
        if (catalogDown.has(id)) return new Response('', { status: 500 })
        return Response.json({ data: [
          { id: model, name: 'Max', allowed_subscription: ['Plus', 'Pro'] },
          { id: 'normal', name: 'Normal', allowed_subscription: [], points_cost_multiplier: 0 },
        ] })
      }
      if (path.pathname.endsWith('/credits-balance')) {
        if (balanceDown.has(id)) return new Response('', { status: 500 })
        return Response.json({
          code: '000000', data: { level_name: tiers.get(id), total_balance: 999 },
        })
      }
      chats.push(id)
      if (rejected.has(id)) return Response.json({ code: 'subscription_required' }, { status: 403 })
      return new Response('data: {"id":"x","choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } })
    }
    const adapter = new AgnescodeAdapter({
      slots: async () => ['a', 'b'].map(accountId => ({ accountId, credential: credential(accountId) })),
      product, fetchImpl, markLimited, readSubscription: fetchAgnescodeSubscription,
    })
    const ids = async () => (await adapter.listModels(product.id)).map(m => m.id)
    return { adapter, tiers, chats, markLimited, rejected, ids, balanceDown, catalogDown }
  }

  it('订阅与积分独立，目录 TTL 到期重读后只派给授权号', async () => {
    const { adapter, tiers, ids, chats } = fixture()
    expect(await ids()).toEqual(['normal'])
    expect(adapter.listAllModels()[0]).toMatchObject({ accountRestrictions: [
      { accountId: 'a', reason: 'membership' }, { accountId: 'b', reason: 'membership' },
    ] })
    expect(adapter.listAllModels()[1]).toMatchObject({ isFree: true })
    await expect(run(adapter)).rejects.toThrow(/订阅/)
    expect(chats).toEqual([])
    tiers.set('b', 'PRO')
    expect(await ids()).toEqual(['normal'])
    // F2：不用 refreshForPanel()；按正常的读时 TTL（5 分钟）到期后重读目录来重判权限。
    const base = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(base + 300_000)
    try {
      expect(await ids()).toContain(model)
      await run(adapter)
      expect(chats).toEqual(['b'])
      tiers.set('b', 'Free')
      clock.mockReturnValue(base + 600_001)
      expect(await ids()).not.toContain(model)
      expect(adapter.routable(model)).toBe(false)
    } finally {
      clock.mockRestore()
    }
  })

  it('授权号收到套餐拒绝可换至另一个授权号，不写限流', async () => {
    const { adapter, tiers, chats, markLimited, rejected } = fixture()
    tiers.set('a', 'Plus')
    tiers.set('b', 'Pro')
    rejected.add('a')
    await run(adapter)
    await run(adapter)
    expect(chats).toEqual(['a', 'b', 'b'])
    expect(markLimited).not.toHaveBeenCalled()
    expect(adapter.listAllModels()[0]).toMatchObject({ accountRestrictions: [{ accountId: 'a', reason: 'membership' }] })
  })

  it('套餐读取失败不等于免费档，仍可展示和使用无门槛模型', async () => {
    const { adapter, tiers, ids } = fixture()
    tiers.clear()
    expect(await ids()).toEqual([model, 'normal'])
    expect(adapter.listAllModels()[0]).toMatchObject({ accountRestrictions: [
      { accountId: 'a', reason: 'catalog-failed' }, { accountId: 'b', reason: 'catalog-failed' },
    ] })
  })

  it('F3 套餐接口 500（档位未知）fail-open：listModels 仍含门控模型、stream 照常尝试、accountRestrictions 仍如实标 catalog-failed', async () => {
    const { adapter, balanceDown, ids, chats } = fixture()
    balanceDown.add('a')
    balanceDown.add('b')
    expect(await ids()).toEqual([model, 'normal'])
    expect(adapter.listAllModels()[0]).toMatchObject({ accountRestrictions: [
      { accountId: 'a', reason: 'catalog-failed' }, { accountId: 'b', reason: 'catalog-failed' },
    ] })
    expect(adapter.routable(model)).toBe(true)
    await run(adapter)
    expect(chats, '未知档位不是否定：应照常尝试发送，而不是抛 PERMISSION').toEqual(['a'])
  })

  it('F3 目录接口 500：权限未知不抛 PERMISSION，照常尝试发送', async () => {
    const { adapter, catalogDown, chats } = fixture()
    catalogDown.add('a')
    catalogDown.add('b')
    await run(adapter)
    expect(chats).toEqual(['a'])
  })

  it('F4 订阅映射：level===0 → Free（不查 /plans）；数字等级支持数组与 {plans} 包裹；/plans 零匹配不猜', async () => {
    const plansCalls: string[] = []
    const withPlans = (plans: unknown, level: unknown, levelName?: string): typeof fetch => async url => {
      const href = String(url)
      if (href.endsWith('/plans')) {
        plansCalls.push(href)
        return Response.json({ code: '000000', data: plans })
      }
      return Response.json({ code: '000000', data: { level, ...(levelName === undefined ? {} : { level_name: levelName }) } })
    }
    // level === 0 直接映射 Free
    expect(await fetchAgnescodeSubscription(credential('a'), product, withPlans([], 0))).toBe('Free')
    expect(plansCalls, 'level===0 不应去查 /plans').toEqual([])
    // 数字等级 + {plans:[…]} 包裹形态
    expect(await fetchAgnescodeSubscription(credential('a'), product,
      withPlans({ plans: [{ level: 2, level_name: 'Starter' }] }, 2))).toBe('starter')
    expect(plansCalls).toHaveLength(1)
    // 数字等级 + 数组形态
    expect(await fetchAgnescodeSubscription(credential('a'), product,
      withPlans([{ level: 3, level_name: 'Pro' }], 3))).toBe('pro')
    // /plans 零匹配 → undefined
    expect(await fetchAgnescodeSubscription(credential('a'), product,
      withPlans({ plans: [{ level: 9, level_name: 'Enterprise' }] }, 2))).toBeUndefined()
    // 同名多条 → 歧义不猜
    expect(await fetchAgnescodeSubscription(credential('a'), product,
      withPlans([{ level: 2, level_name: 'Starter' }, { level: 2, level_name: 'Other' }], 2))).toBeUndefined()
  })

  it('仅数字等级时按同站套餐表匹配，歧义不猜', async () => {
    const rows = [{ level: 3, level_name: 'Pro' }]
    const fetcher: typeof fetch = async url => Response.json({
      code: '000000', data: String(url).endsWith('/plans') ? rows : { level: 3 },
    })
    expect(await fetchAgnescodeSubscription(credential('a'), product, fetcher)).toBe('pro')
    rows.push({ level: 3, level_name: 'other' })
    expect(await fetchAgnescodeSubscription(credential('a'), product, fetcher)).toBeUndefined()
  })

  // F7/A9/M17：routable 的 accountPool 生产分支。
  function poolFixture() {
    const accounts: Array<{
      id: string; enabled: boolean; policyBlockedAtMs?: number; modelRateLimits?: Record<string, number>
    }> = [{ id: 'a', enabled: true }, { id: 'b', enabled: true }]
    const tiers = new Map<string, string>([['a', 'Free'], ['b', 'Pro']])
    const balanceDown = new Set<string>()
    const catalogDown = new Set<string>()
    const catalogs = new Map<string, unknown[]>()
    const fetchImpl: typeof fetch = async (input, init) => {
      const path = new URL(String(input))
      const id = new Headers(init?.headers).get('authorization')!.split(' ')[1]!
      if (path.pathname.endsWith('/v2/models')) {
        if (catalogDown.has(id)) return new Response('', { status: 502 })
        return Response.json({ data: catalogs.get(id) ?? [
          { id: model, name: 'Max', allowed_subscription: ['Plus', 'Pro'] },
          { id: 'normal', name: 'Normal', allowed_subscription: [] },
        ] })
      }
      if (path.pathname.endsWith('/credits-balance')) {
        if (balanceDown.has(id)) return new Response('', { status: 503 })
        return Response.json({ code: '000000', data: { level_name: tiers.get(id) } })
      }
      return new Response('', { status: 500 })
    }
    const adapter = new AgnescodeAdapter({
      product, fetchImpl, readSubscription: fetchAgnescodeSubscription,
      accountPool: { listAccountsByProvider: (pid: string) => pid === product.id ? accounts : [] } as never,
      slots: async () => accounts.filter(a => a.enabled).map(a => ({ accountId: a.id, credential: credential(a.id) })),
    })
    return { adapter, accounts, tiers, balanceDown, catalogDown, catalogs }
  }

  it('F7/A9 routable 的 accountPool 分支：membership / 限流 / policyBlocked / unavailable / catalog-failed 逐项判断', async () => {
    {
      // 基线：a=Free 是 membership；b=Pro 可选 → true
      const { adapter } = poolFixture()
      await adapter.refreshCatalog()
      expect(adapter.routable(model)).toBe(true)
      expect(adapter.routable('normal')).toBe(true)
    }
    {
      // membership：唯一有权限的 b 被模型级限流 ⇒ false；限流过期 ⇒ true
      const { adapter, accounts } = poolFixture()
      accounts[1]!.modelRateLimits = { [model]: Date.now() + 60_000 }
      await adapter.refreshCatalog()
      expect(adapter.routable(model)).toBe(false)
      accounts[1]!.modelRateLimits = { [model]: Date.now() - 1 }
      expect(adapter.routable(model)).toBe(true)
    }
    {
      // policyBlocked：账号级封禁的 b 不参与 ⇒ 只剩 membership 的 a ⇒ false
      const { adapter, accounts } = poolFixture()
      accounts[1]!.policyBlockedAtMs = Date.now() + 60_000
      await adapter.refreshCatalog()
      expect(adapter.routable(model)).toBe(false)
    }
    {
      // unavailable：b 的目录明确没有这个模型 ⇒ 只 a membership ⇒ false
      const { adapter, catalogs } = poolFixture()
      catalogs.set('b', [{ id: 'normal', name: 'Normal', allowed_subscription: [] }])
      await adapter.refreshCatalog()
      expect(adapter.routable(model)).toBe(false)
    }
    {
      // catalog-failed：b 的目录读取失败 / 档位读取失败 ⇒ 未知 fail-open ⇒ true（a 仍是 membership）
      const { adapter, catalogDown } = poolFixture()
      catalogDown.add('b')
      await adapter.refreshCatalog()
      expect(adapter.routable(model)).toBe(true)
    }
    {
      // catalog-failed（档位未知）：不能当 membership 阻断
      const { adapter, balanceDown } = poolFixture()
      balanceDown.add('b')
      await adapter.refreshCatalog()
      expect(adapter.routable(model)).toBe(true)
    }
  })
})
