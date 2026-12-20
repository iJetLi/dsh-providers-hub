import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { MinimaxModelAccess, parseMinimaxAccess } from '../../src/minimax-model-access.js'
import { MinimaxAdapter } from '../../src/minimax-adapter.js'
import { MinimaxAuth } from '../../src/minimax-auth.js'
import { MINIMAX, MINIMAX_INTL, MINIMAX_MODEL_TTL_MS } from '../../src/minimax-product.js'
import { AggregateAdapter } from '../../src/aggregate-adapter.js'

const model = 'MiniMax-M4'
const other = 'MiniMax-M3'
const request = { model, messages: [{ role: 'user', content: 'test' }] } as GenerateOptions
const account = (id: string) => ({ id, credentialRef: id, enabled: true, modelRateLimits: {} as Record<string, number> })
const body = (state: string) => ({ base_resp: { status_code: 0 }, model_display: {
  ['minimax/' + model]: { access_state: state }, ['minimax/' + other]: { access_state: 'available' },
} })
const credential = (id: string) => ({ access_token: id, token_type: 'Bearer' as const })

function fixture(product = MINIMAX) {
  const accounts = [account('free')]
  const load = vi.fn(async (ref: string) => parseMinimaxAccess(body(ref === 'free' ? 'upgrade' : 'available')))
  const access = new MinimaxModelAccess(() => accounts, load)
  const fetchImpl = vi.fn(async () => Response.json({ error: { type: 'insufficient_balance_error' } }, { status: 402 }))
  const pool = {
    listAccountsByProvider: () => accounts, disabledModelsFor: () => new Set<string>(),
    hasLoggedInAccount: async () => true,
    getAvailableAccount: vi.fn(async (_provider: string, _model: string, excluded?: ReadonlySet<string>) => {
      const entry = accounts.find(a => a.enabled && !excluded?.has(a.id))
      return entry ? { entry, credential: credential(entry.id) } : null
    }),
    findAccountIdByCredential: async (_provider: string, token: string) => token,
    updateModelRateLimit: vi.fn(async () => {}),
  }
  const resolve = vi.fn(async () => (await pool.getAvailableAccount(product.id, model, access.excluded(model)))?.credential)
  const adapter = new MinimaxAdapter({
    product, accountPool: pool as never, credentialRef: 'TEST' as never, modelAccess: access,
    fetchRemoteModels: async () => [model, other].map(id => ({ id, name: id, contextWindow: 8192, supportsImage: false })),
    resolveCredential: resolve, refresh: async () => {}, fetchImpl: fetchImpl as never,
  })
  return { accounts, load, access, pool, adapter, resolve, fetchImpl }
}

describe.each([MINIMAX, MINIMAX_INTL])('$id 账号权限', product => {
  it('使用对应站点和当前账号的网络通道', async () => {
    const http = vi.fn(async (_url: string, _init: RequestInit) => Response.json(body('upgrade')))
    const fetchFor = vi.fn(() => http as unknown as typeof fetch)
    const auth = new MinimaxAuth(new Context(), { product, fetchFor })
    try {
      const rules = await auth.fetchModelAccess(credential('free'), 'a')
      expect(fetchFor).toHaveBeenCalledWith('a')
      expect(http.mock.calls[0]?.[0]).toBe(product.apiHost + '/matrix/api/v1/commerce/get_membership_info')
      expect(http.mock.calls[0]?.[1]).toMatchObject({ method: 'POST', body: '{}' })
      expect(rules?.get(model)).toBe('membership')
    } finally { auth.stopRenewPatrol() }
  })

  it('面板保留会员模型，直接调用与聚合均跳过，强刷后恢复', async () => {
    const { adapter, load, access, pool, fetchImpl, resolve } = fixture(product)
    const target = { provider: product.id, realId: model }
    const aggregate = new AggregateAdapter({} as never, {
      accountPool: pool as never, modelRoutable: (_, id) => access.permitted(id, true), expiryProbe: async () => 0,
    }) as unknown as {
      targetAvailableNow(t: typeof target): Promise<boolean>
      availableByModel(t: (typeof target)[]): Promise<Map<typeof target, boolean>>
    }
    expect((await adapter.listModels(product.id)).map(m => m.id)).toEqual([other])
    expect(adapter.listAllModels()).toContainEqual(expect.objectContaining({
      id: model, accountRestrictions: [{ accountId: 'free', reason: 'membership' }],
    }))
    await expect(adapter.stream(request)[Symbol.asyncIterator]().next()).rejects.toThrow(/权限/)
    expect(resolve).not.toHaveBeenCalled()
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(pool.updateModelRateLimit).not.toHaveBeenCalled()
    expect(await aggregate.targetAvailableNow(target)).toBe(false)
    expect((await aggregate.availableByModel([target])).get(target)).toBe(false)
    expect(load).toHaveBeenCalledTimes(1)
    load.mockResolvedValue(parseMinimaxAccess(body('available')))
    expect(await adapter.refreshForPanel()).toBe(true)
    expect(load).toHaveBeenCalledTimes(2)
    expect(await aggregate.targetAvailableNow(target)).toBe(true)
    expect((await adapter.listModels(product.id)).map(m => m.id)).toContain(model)
  })

  it('付费账号真实 402 保留冷却，换号时不回退到免费账号', async () => {
    const { accounts, adapter, fetchImpl, pool, access } = fixture(product)
    accounts.push(account('paid'))
    await expect(adapter.stream(request)[Symbol.asyncIterator]().next()).rejects.toThrow()
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(pool.updateModelRateLimit).toHaveBeenCalledTimes(1)
    expect(pool.updateModelRateLimit).toHaveBeenCalledWith('paid', model, expect.any(Number))
    expect(access.excluded(model)).toEqual(new Set(['free']))
    accounts[1]!.modelRateLimits[model] = Date.now() + 60_000
    expect(access.permitted(model, true)).toBe(false)
    expect(access.permitted(other, true)).toBe(true)
  })
})

it('失败、未知枚举、套餐状态相互独立', async () => {
  expect(parseMinimaxAccess({ base_resp: { status_code: 0 } })).toBeUndefined()
  expect(parseMinimaxAccess({ ...body('upgrade'), base_resp: { status_code: 401 } })).toBeUndefined()
  expect(parseMinimaxAccess(body('other'))?.size).toBe(0)
  expect(parseMinimaxAccess(body('limited'))?.has(model)).toBe(false)
  const { load, access, adapter } = fixture()
  load.mockRejectedValue(new Error('offline'))
  expect(await adapter.refreshForPanel()).toBe(false)
  expect(access.restrictions(model)).toEqual([{ accountId: 'free', reason: 'catalog-failed' }])
  expect(access.permitted(model)).toBe(true)
})

it('并发合并，凭据替换丢弃旧权限，刷新失败不延长已有快照', async () => {
  let now = 1
  const a = account('free')
  const load = vi.fn(async () => parseMinimaxAccess(body('upgrade')))
  const access = new MinimaxModelAccess(() => [a], load, () => now)
  await Promise.all([access.refresh(), access.refresh(), access.refresh(true)])
  expect(load).toHaveBeenCalledTimes(1)
  load.mockRejectedValue(new Error('offline'))
  expect(await access.refresh(true)).toBe(false)
  expect(access.permitted(model)).toBe(false)
  now += MINIMAX_MODEL_TTL_MS
  expect(access.permitted(model)).toBe(true)
  a.credentialRef = 'new'
  await access.refresh()
  expect(load).toHaveBeenCalledTimes(3)
  expect(access.excluded(model).size).toBe(0)
  a.enabled = false
  expect(access.permitted(model)).toBe(false)
})

it('账号停用、被策略暂停或切换账号后，在发送前重新校验', async () => {
  const rows = [account('free'), account('paid'), { ...account('blocked'), policyBlockedAtMs: Date.now() }]
  const read = vi.fn(async (ref: string) => parseMinimaxAccess(body(ref === 'free' ? 'upgrade' : 'available')))
  const access = new MinimaxModelAccess(() => rows, read)
  await access.refresh()
  expect(read).toHaveBeenCalledTimes(2)
  expect(access.canSend('blocked', model)).toBe(false)
  expect(access.canSend('free', model)).toBe(false)
  expect(access.canSend('paid', model)).toBe(true)
  expect(access.canSend('', model)).toBe(false)
  rows[1]!.enabled = false
  expect(access.canSend('paid', model)).toBe(false)
  expect(access.permitted(model)).toBe(false)
})

it('旧凭据的迟到响应不能覆盖新账号的权限', async () => {
  const a = account('old')
  let release!: () => void
  const wait = new Promise<void>(done => { release = done })
  const access = new MinimaxModelAccess(() => [a], async ref => {
    if (ref === 'old') await wait
    return parseMinimaxAccess(body(ref === 'old' ? 'upgrade' : 'available'))
  })
  const first = access.refresh()
  await Promise.resolve()
  a.credentialRef = 'new'
  await access.refresh()
  release()
  await first
  expect(access.restrictions(model)).toEqual([])
})
