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
  it('面板留全量，升级与到期立即改变可选目录，未授权的直连不发请求', async () => {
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
    await adapter.refreshForPanel()
    expect(await ids()).toContain(model)
    expect(access.excluded(model)).toEqual(new Set(['a']))
    accounts[1]!.modelRateLimits[model] = Date.now() + 60000
    expect(access.permitted(model, true)).toBe(false)
    expect(access.permitted(model)).toBe(true)
    paid = false
    await adapter.refreshForPanel()
    expect(await ids()).not.toContain(model)
  })

  it('40302 只暂停该账号，恢复前手动刷新不重复查询，不暴露上游原文', async () => {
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
    expect(access.permitted(model)).toBe(false)
    accounts[0]!.enabled = false
    expect(access.excluded(model)).toEqual(new Set(['b', 'c']))
  })
})

for (const product of [AGNESCODE, AGNESCODE_INTL]) describe(product.id, () => {
  const credential = (id: string) => ({ access_token: id, bff_base: product.fallbackBffBase })
  function fixture() {
    const tiers = new Map([['a', 'Free'], ['b', 'Starter']])
    const chats: string[] = []
    const rejected = new Set<string>()
    const markLimited = vi.fn()
    const fetchImpl: typeof fetch = async (input, init) => {
      const path = new URL(String(input))
      expect(path.origin).toBe(new URL(product.fallbackBffBase).origin)
      const id = new Headers(init?.headers).get('authorization')!.split(' ')[1]!
      if (path.pathname.endsWith('/v2/models')) return Response.json({ data: [
        { id: model, name: 'Max', allowed_subscription: ['Plus', 'Pro'] },
        { id: 'normal', name: 'Normal', allowed_subscription: [], points_cost_multiplier: 0 },
      ] })
      if (path.pathname.endsWith('/credits-balance')) return Response.json({
        code: '000000', data: { level_name: tiers.get(id), total_balance: 999 },
      })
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
    return { adapter, tiers, chats, markLimited, rejected, ids }
  }

  it('订阅与积分独立，手动刷新后只派给授权号', async () => {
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
    await adapter.refreshForPanel()
    expect(await ids()).toContain(model)
    await run(adapter)
    expect(chats).toEqual(['b'])
    tiers.set('b', 'Free')
    await adapter.refreshForPanel()
    expect(adapter.routable(model)).toBe(false)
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
    expect(await ids()).toEqual(['normal'])
    expect(adapter.listAllModels()[0]).toMatchObject({ accountRestrictions: [
      { accountId: 'a', reason: 'catalog-failed' }, { accountId: 'b', reason: 'catalog-failed' },
    ] })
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
})
