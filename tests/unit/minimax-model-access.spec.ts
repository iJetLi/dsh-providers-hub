import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { MinimaxModelAccess, parseMinimaxAccess } from '../../src/minimax-model-access.js'
import { MinimaxAdapter, type MinimaxAdapterOptions } from '../../src/minimax-adapter.js'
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

function fixture(product = MINIMAX, resolveCredential?: MinimaxAdapterOptions['resolveCredential']) {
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
    resolveCredential: resolveCredential ?? resolve, refresh: async () => {}, fetchImpl: fetchImpl as never,
  })
  return { accounts, load, access, pool, adapter, resolve, fetchImpl }
}

describe.each([MINIMAX, MINIMAX_INTL])('$id 账号权限', product => {
  it('使用对应站点和当前账号的网络通道（X10：intl 带 XFF、cn 不带；Bearer + JSON）', async () => {
    const http = vi.fn(async (_url: string, _init: RequestInit) => Response.json(body('upgrade')))
    const fetchFor = vi.fn(() => http as unknown as typeof fetch)
    const ctx = new Context()
    ctx.provide('accountPool', { minimaxXff: () => '203.0.113.7' } as never)
    const auth = new MinimaxAuth(ctx, { product, fetchFor })
    try {
      const rules = await auth.fetchModelAccess(credential('tok_secret'), 'acct-1')
      expect(fetchFor).toHaveBeenCalledWith('acct-1')
      expect(http.mock.calls[0]?.[0]).toBe(product.apiHost + '/matrix/api/v1/commerce/get_membership_info')
      expect(http.mock.calls[0]?.[1]).toMatchObject({ method: 'POST', body: '{}' })
      const headers = new Headers(http.mock.calls[0]?.[1]?.headers as HeadersInit)
      expect(headers.get('Authorization')).toBe('Bearer tok_secret')
      expect(headers.get('Content-Type')).toBe('application/json')
      // 少了 XFF ⇒ 国际站恒被 307 到中国站；国内站不得伪造来源（只对 minimaxintl 生效）。
      expect(headers.get('X-Forwarded-For')).toBe(product.id === MINIMAX_INTL.id ? '203.0.113.7' : null)
      expect(rules?.get(model)).toBe('membership')
    } finally { auth.stopRenewPatrol() }
  })

  it('B 权限查询非 2xx 留限频 warn：带 provider/账号/status，不打 token 与响应原文', async () => {
    const warn = vi.fn()
    const http = vi.fn(async () => new Response('{"secret_marker":"do-not-log","token":"tok_secret"}', { status: 503 }))
    const ctx = new Context()
    ;(ctx as unknown as Record<string, unknown>).logger = { warn }
    const auth = new MinimaxAuth(ctx, { product, fetchFor: () => http as unknown as typeof fetch })
    try {
      expect(await auth.fetchModelAccess(credential('tok_secret'), 'acct-1')).toBeUndefined()
      expect(await auth.fetchModelAccess(credential('tok_secret'), 'acct-1')).toBeUndefined()
      expect(warn).toHaveBeenCalledTimes(1) // 限频：同账号同类别 60s 内一条
      const msg = String(warn.mock.calls[0]?.[0])
      expect(msg).toContain(product.id)
      expect(msg).toContain('acct-1')
      expect(msg).toContain('503')
      expect(msg).not.toContain('tok_secret')
      expect(msg).not.toContain('secret_marker')
    } finally { auth.stopRenewPatrol() }
  })

  it('B 权限响应无法解析 / 请求抛错也各留一条 warn，且不泄漏原文', async () => {
    const warn = vi.fn()
    const http = vi.fn()
      .mockResolvedValueOnce(Response.json({ secret_marker: 'do-not-log' }))
      .mockRejectedValueOnce(new Error('offline'))
    const ctx = new Context()
    ;(ctx as unknown as Record<string, unknown>).logger = { warn }
    const auth = new MinimaxAuth(ctx, { product, fetchFor: () => http as unknown as typeof fetch })
    try {
      expect(await auth.fetchModelAccess(credential('tok_secret'), 'acct-2')).toBeUndefined()
      expect(await auth.fetchModelAccess(credential('tok_secret'), 'acct-2')).toBeUndefined()
      expect(warn).toHaveBeenCalledTimes(2) // parse / error 两个类别各一条
      const all = warn.mock.calls.map(call => String(call[0])).join('\n')
      expect(all).toContain(product.id)
      expect(all).toContain('acct-2')
      expect(all).toContain('200')
      expect(all).not.toContain('do-not-log')
      expect(all).not.toContain('tok_secret')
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

  it('付费账号真实 402 保留冷却，换号候选不含被排除的免费账号（最终错误不是 PERMISSION）', async () => {
    const { accounts, adapter, fetchImpl, pool, access } = fixture(product)
    accounts.push(account('paid'))
    const error = await adapter.stream(request)[Symbol.asyncIterator]().next()
      .catch((e: unknown) => e as { code?: string; message?: string })
    // X13/X14/Z1：删掉 tried 里的 excluded ⇒ 下一轮挑到 free ⇒ canSend 抛 PERMISSION 遮住真因。
    expect(error).toMatchObject({ code: 'QUOTA_EXCEEDED' })
    expect(error.message).toMatch(/所有账号均不可用/)
    expect(error.message).not.toMatch(/权限/)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(pool.updateModelRateLimit).toHaveBeenCalledTimes(1)
    expect(pool.updateModelRateLimit).toHaveBeenCalledWith('paid', model, expect.any(Number))
    // 换号时传给 getAvailableAccount 的排除集必须含被权限过滤掉的 free（以及已失败的 paid）。
    const tryArgs = pool.getAvailableAccount.mock.calls.at(-1)?.[2]
    expect(tryArgs?.has('free'), '换号候选的排除集必须含被权限过滤掉的 free').toBe(true)
    expect(tryArgs?.has('paid'), '换号候选的排除集必须含已失败的 paid').toBe(true)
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
  // 对齐官网页：缺 base_resp 视为成功（只有 base_resp 存在且 status_code ≠ 0 才拒）。
  const { base_resp: _omitted, ...withoutBaseResp } = body('upgrade')
  expect(parseMinimaxAccess(withoutBaseResp)?.get(model)).toBe('membership')
  const { load, access, adapter } = fixture()
  load.mockRejectedValue(new Error('offline'))
  // D①：权限查询失败不连坐目录可信度 —— 目录成功即返回 true（权限失败按 fail-open 走）。
  expect(await adapter.refreshForPanel()).toBe(true)
  expect(access.restrictions(model)).toEqual([{ accountId: 'free', reason: 'catalog-failed' }])
  expect(access.permitted(model)).toBe(true)
  // catalog-failed 不是「被排除」：excluded() 若混入它 ⇒ 红。
  expect(access.excluded(model).size).toBe(0)
})

it('并发合并，凭据替换丢弃旧权限，刷新失败不延长已有快照', async () => {
  let now = 1
  const a = account('free')
  const load = vi.fn(async () => parseMinimaxAccess(body('upgrade')))
  const access = new MinimaxModelAccess(() => [a], load, () => now)
  await Promise.all([access.refresh(), access.refresh(), access.refresh(true)])
  expect(load).toHaveBeenCalledTimes(1)
  const staleUntil = now + MINIMAX_MODEL_TTL_MS
  // M8：成功与失败之间推进时钟，让「失败延长 TTL」与「不延长」可区分。
  now += MINIMAX_MODEL_TTL_MS / 2
  load.mockRejectedValue(new Error('offline'))
  expect(await access.refresh(true)).toBe(false)
  expect(access.permitted(model)).toBe(false)
  // 到原 until 即 fail-open；循环失败若把 until 延到 now+TTL ⇒ 这里仍为 false（变异红）。
  now = staleUntil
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

it('B 国际站被 307 地理路由时 fetchModelAccess 留可操作 warn，且第二跳仍带凭据', async () => {
  const warn = vi.fn()
  const ctx = new Context()
  ;(ctx as unknown as Record<string, unknown>).logger = { warn }
  const http = vi.fn(async (url: string, _init?: RequestInit) => {
    if (url.startsWith('https://agent.minimax.io/')) {
      return new Response(null, {
        status: 307,
        headers: { location: 'https://agent.minimaxi.com/matrix/api/v1/commerce/get_membership_info' },
      })
    }
    return Response.json(body('upgrade'))
  })
  const auth = new MinimaxAuth(ctx, { product: MINIMAX_INTL, fetchFor: () => http as unknown as typeof fetch })
  try {
    const rules = await auth.fetchModelAccess(credential('tok_secret'), 'acct-intl')
    expect(rules?.get(model)).toBe('membership')
    expect(http).toHaveBeenCalledTimes(2)
    expect(http.mock.calls[1]?.[0]).toBe('https://agent.minimaxi.com/matrix/api/v1/commerce/get_membership_info')
    expect(warn).toHaveBeenCalled()
    const msg = String(warn.mock.calls[0]?.[0])
    expect(msg).toContain('minimaxintl')
    expect(msg).toContain('acct-intl')
    expect(msg).toMatch(/出口 IP|重定向|中国区/)
    expect(msg).not.toContain('tok_secret')
    const headers = new Headers(http.mock.calls[1]?.[1]?.headers as HeadersInit)
    expect(headers.get('Authorization')).toBe('Bearer tok_secret')
  } finally { auth.stopRenewPatrol() }
})

it('D① refreshForPanel：账号权限一成功一失败仍返回 true（目录可信度与权限查询解耦）', async () => {
  const { accounts, adapter, load, access } = fixture()
  accounts.push(account('paid'))
  load.mockImplementation(async (ref: string) => {
    if (ref === 'paid') throw new Error('offline')
    return parseMinimaxAccess(body(ref === 'free' ? 'upgrade' : 'available'))
  })
  expect(await adapter.refreshForPanel()).toBe(true)
  expect(access.restrictions(model)).toEqual([
    { accountId: 'free', reason: 'membership' },
    { accountId: 'paid', reason: 'catalog-failed' },
  ])
  // 查询失败的账号按 fail-open：仍允许尝试（permitted 由 free 受限之外的真实依据决定）。
  expect(access.permitted(model)).toBe(true)
  expect(access.excluded(model)).toEqual(new Set(['free']))
})

it('M11 adapter：resolver 递回被排除账号的凭据（另有允许账号）⇒ 不发请求并抛 PERMISSION', async () => {
  const { accounts, adapter, fetchImpl, pool } = fixture(MINIMAX,
    async (_modelId?: string, _sessionId?: string, selection?: { accountId?: string }) => {
      if (selection) selection.accountId = 'free'
      return credential('free')
    })
  accounts.push(account('paid'))
  const error = await adapter.stream(request)[Symbol.asyncIterator]().next()
    .catch((e: unknown) => e as { code?: string; message?: string })
  expect(error).toMatchObject({ code: 'PERMISSION' })
  expect(error.message).toMatch(/无该模型权限/)
  expect(fetchImpl).not.toHaveBeenCalled()
  expect(pool.updateModelRateLimit).not.toHaveBeenCalled()
})

it('M12 失败时账号已变成被排除状态 ⇒ 不得给它写模型冷却', async () => {
  const { accounts, adapter, fetchImpl, pool, access, load } = fixture()
  accounts.push(account('paid'))
  fetchImpl.mockImplementation(async () => {
    // 请求在飞期间权限刷新把两个账号都标成需升级套餐（先前 allowed 的 paid 也被排除）。
    load.mockResolvedValue(parseMinimaxAccess(body('upgrade')))
    await access.refresh(true)
    return Response.json({ error: { type: 'insufficient_balance_error' } }, { status: 402 })
  })
  const error = await adapter.stream(request)[Symbol.asyncIterator]().next()
    .catch((e: unknown) => e as { code?: string; message?: string })
  expect(error).toMatchObject({ code: 'QUOTA_EXCEEDED' })
  expect(fetchImpl).toHaveBeenCalledTimes(1)
  expect(access.excluded(model)).toEqual(new Set(['free', 'paid']))
  expect(pool.updateModelRateLimit).not.toHaveBeenCalled()
})

it('D⑤ 池里账号全部停用：stream 抛 PERMISSION 并给出「无可用账号」而非套餐权限', async () => {
  const { accounts, adapter, fetchImpl, resolve } = fixture()
  accounts[0]!.enabled = false
  const error = await adapter.stream(request)[Symbol.asyncIterator]().next()
    .catch((e: unknown) => e as { code?: string; message?: string })
  expect(error).toMatchObject({ code: 'PERMISSION' })
  expect(error.message).toMatch(/无可用账号|均已停用|全部停用/)
  expect(error.message).not.toMatch(/套餐/)
  expect(resolve).not.toHaveBeenCalled()
  expect(fetchImpl).not.toHaveBeenCalled()
})
