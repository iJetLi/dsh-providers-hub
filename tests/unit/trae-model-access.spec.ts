import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { TraeAdapter } from '../../src/trae-adapter.js'
import { TraeModelAccess } from '../../src/trae-model-access.js'
import { parseTraeBatchModelList, readTraeAllowedIdentities, type TraeCredential, type TraeRemoteModel } from '../../src/trae.js'
import { fetchTraePayIdentity } from '../../src/trae-credits.js'
import { buildVirtualModels } from '../../src/aggregate-catalog.js'
import { AggregateAdapter } from '../../src/aggregate-adapter.js'
import { createCredentialResolver } from '../../src/credential-resolver.js'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'

const max = 'qwen4-max'
const other = 'qwen3.8-max'
const ids = [5, 1, 2, 3, 100]
const models = (access: unknown) => parseTraeBatchModelList({ function_configs: [{
  function: 'solo_agent',
  config_info_list: [
    { config_name: max, display_contact_config: JSON.stringify({ access, consumption_rate: { data: { rate: 0.69 } } }) },
    { config_name: other, display_contact_config: JSON.stringify({ access: { data: { identity_list: [0, ...ids] } } }) },
  ],
}] })
const catalog = models({ enable: true, data: { identity_list: ids } })
const credential = (ref: string) => ({
  uid: ref, access_token: ref, expires_at: String(Date.now() + 3600000), machine_id: 'a'.repeat(32), device_id: 'b'.repeat(32),
}) as TraeCredential
const account = (id: string) => ({ id, credentialRef: id, enabled: true, modelRateLimits: {} as Record<string, number> })
const request = { model: max, messages: [{ role: 'user', content: 'test' }] } as GenerateOptions

function fixture() {
  const accounts = [account('free')]
  const tiers = new Map<string, number>([['free', 0], ['pro', 1]])
  const read = vi.fn(async (_c: TraeCredential): Promise<TraeRemoteModel[]> => catalog)
  const pay = vi.fn(async (c: TraeCredential) => tiers.get(c.uid))
  const access = new TraeModelAccess({
    accounts: () => accounts, credential: async ref => credential(ref), catalog: read, payIdentity: pay,
  })
  const fetcher = vi.fn(async () => new Response('event:error\ndata:{"code":1005,"message":""}\n\n'))
  const pool = {
    listAccountsByProvider: () => accounts, disabledModelsFor: () => new Set<string>(),
    hasLoggedInAccount: async () => true,
    getAvailableAccount: vi.fn(async (_provider: string, _model: string, exclude?: Set<string>) => {
      const entry = accounts.find(a => a.enabled && !exclude?.has(a.id))
      return entry ? { entry, credential: credential(entry.id) } : null
    }),
    findAccountIdByCredential: async (_provider: string, token: string) => token,
    updateModelRateLimit: vi.fn(async () => {}),
    permanentLocked: () => false,
  }
  const resolve = createCredentialResolver<TraeCredential>({ pool: pool as never }, {
    product: { id: 'trae', displayName: 'TRAE' },
    excludedAccounts: model => access.excluded(model),
    readCredential: async ref => credential(ref),
    fallback: { kind: 'ref', refName: 'free' },
    balance: { kind: 'buddy', isFreeModel: async () => true, selector: {} as never, lockedError: () => new Error() },
  })
  const adapter = new TraeAdapter({
    chatTransport: 'legacy',
    credentialRef: 'TRAE' as never, refresh: async () => {}, resolveCredential: resolve,
    fetchRemoteModels: () => access.refresh(), modelAccess: access, accountPool: pool as never, fetchImpl: fetcher,
  })
  return { adapter, pool, accounts, access, read, pay, fetcher, tiers, resolve }
}

describe('TRAE 按账号识别会员模型', () => {
  it('与客户端一致，非空、有效且启用的 access 才限制模型，0 是合法档位', () => {
    expect(catalog[0]?.allowedIdentities).toEqual(ids)
    expect(catalog[1]?.allowedIdentities).toBeUndefined()
    for (const list of [null, [], ['0', 1], [null], [-1], [1.5]]) {
      expect(models({ enable: true, data: { identity_list: list } })[0]?.allowedIdentities).toBeUndefined()
    }
    expect(models({ enable: false, data: { identity_list: ids } })[0]?.allowedIdentities).toBeUndefined()
  })

  it('支付身份只认成功响应的数字，不把接口错误当成免费档', async () => {
    for (const [body, expected] of [[{ user_pay_identity: 0 }, 0], [{ user_pay_identity: 100 }, 100],
      [{ code: 1005, user_pay_identity: 0 }, undefined], [{ user_pay_identity: '0' }, undefined], [{}, undefined]] as const) {
      expect(await fetchTraePayIdentity(credential('a'), async (url, init) => {
        expect(String(url)).toMatch(/ide_user_pay_status$/)
        expect(init?.signal).toBeTruthy()
        return Response.json(body)
      })).toBe(expected)
    }
  })

  it('首次请求前保留全量面板和倍率，聚合仍能选择别家，直连也不发送', async () => {
    const { adapter, fetcher, pool } = fixture()
    const listed = await adapter.listModels('trae')
    expect(listed.map(m => m.id)).toEqual([other])
    expect(adapter.listAllModels()).toContainEqual(expect.objectContaining({
      id: max, name: expect.stringContaining('0.69'), accountRestrictions: [{ accountId: 'free', reason: 'membership' }],
    }))
    const virtual = buildVirtualModels({ trae: listed, workbuddy: [{ id: max, name: 'Qwen4-Max' }] })
    expect(virtual.find(m => m.key === max)?.candidates.map(c => c.provider)).toEqual(['workbuddy'])
    await expect(adapter.stream(request)[Symbol.asyncIterator]().next()).rejects.toThrow(/会员权限/)
    expect(fetcher).not.toHaveBeenCalled()
    expect(pool.updateModelRateLimit).not.toHaveBeenCalled()
  })

  it('同模型混合账号只让会员参与，停用、改凭据与重新授权后刷新', async () => {
    const { adapter, accounts, access, resolve, read, pay, tiers } = fixture()
    await adapter.listModels('trae')
    accounts.push(account('pro'))
    expect((await adapter.listModels('trae')).map(m => m.id)).toContain(max)
    expect((await resolve(max))?.uid).toBe('pro')
    expect((await resolve(other))?.uid).toBe('free')
    accounts[1]!.modelRateLimits[max] = Date.now() + 60000
    expect(access.routable(max)).toBe(false)
    accounts[1]!.enabled = false
    expect((await adapter.listModels('trae')).map(m => m.id)).not.toContain(max)
    expect(await resolve(max)).toBeUndefined()
    accounts[0]!.credentialRef = 'pro'
    expect((await adapter.listModels('trae')).map(m => m.id)).toContain(max)
    tiers.set('pro', 0)
    await adapter.refresh()
    expect(access.permitted(max)).toBe(false)
    expect(read.mock.calls.length).toBe(pay.mock.calls.length)
  })

  it('身份或目录读取失败放行未知账号，明确缺项仅排除对应账号', async () => {
    const { access, accounts, read, pay, tiers } = fixture()
    accounts.push(account('pro'), account('failed'), account('missing'))
    tiers.delete('pro')
    read.mockImplementation(async c => {
      if (c.uid === 'failed') throw Error()
      return c.uid === 'missing' ? [catalog[1]!] : catalog
    })
    await access.refresh()
    expect(pay).toHaveBeenCalledTimes(2)
    expect(access.restrictions(max).map(r => r.reason)).toEqual(['membership', 'catalog-failed', 'catalog-failed', 'unavailable'])
    expect(access.excluded(max)).toEqual(new Set(['free', 'missing']))
    expect(access.routable(max)).toBe(true)
  })

  it('1005 标记套餐拒绝，不写普通限流，换号不回退至受限账号，原有聚合候选立即失效', async () => {
    const { access, adapter, accounts, pool, fetcher, read } = fixture()
    accounts.push(account('pro'))
    await adapter.listModels('trae')
    const aggregate = new AggregateAdapter({} as never, {
      accountPool: pool as never, modelRoutable: (_, id) => access.routable(id), expiryProbe: async () => 0,
    }) as unknown as {
      targetAvailableNow(t: typeof target): Promise<boolean>
      availableByModel(t: (typeof target)[]): Promise<Map<typeof target, boolean>>
    }
    const target = { provider: 'trae', realId: max }
    expect(await aggregate.targetAvailableNow(target)).toBe(true)
    await expect(adapter.stream(request)[Symbol.asyncIterator]().next()).rejects.toThrow(/1005/)
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(pool.updateModelRateLimit).not.toHaveBeenCalled()
    expect(access.excluded(max)).toEqual(new Set(['pro', 'free']))
    expect(await aggregate.targetAvailableNow(target)).toBe(false)
    expect((await aggregate.availableByModel([target])).get(target)).toBe(false)
    expect(access.routable(other)).toBe(true)
    await adapter.refresh()
    // 同内容刷新（目录仍声明允许、identity 未变）不能清除 1005：否则 12h TTL 会被 20 分钟目录刷新缩没。
    expect(access.routable(max)).toBe(false)
    // 目录白名单真的变化且新依据仍允许后才提前恢复。
    read.mockResolvedValue(models({ enable: true, data: { identity_list: [0, ...ids] } }))
    await adapter.refresh()
    expect(access.routable(max)).toBe(true)
  })

  it.each(['http', 'sse'])('HTTP 与流内拒绝交替时共享排除集，首个错误为 %s', async first => {
    const { adapter, accounts, pool, access, fetcher, tiers } = fixture()
    accounts.push(account('pro'), account('lite'))
    tiers.set('lite', 5)
    const http = () => new Response('{"code":1005,"msg":"plan limit"}', { status: 400 })
    const sse = () => new Response('event:error\ndata:{"code":1005,"message":""}\n\n')
    fetcher.mockResolvedValueOnce(first === 'http' ? http() : sse())
      .mockResolvedValueOnce(first === 'http' ? sse() : http())
    await expect(adapter.stream(request)[Symbol.asyncIterator]().next()).rejects.toThrow()
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(pool.updateModelRateLimit).not.toHaveBeenCalled()
    expect(access.excluded(max)).toEqual(new Set(['free', 'pro', 'lite']))
  })

  it('真正的 429 仍写普通冷却，不伪造会员限制', async () => {
    const { adapter, accounts, pool, access, fetcher } = fixture()
    accounts.push(account('pro'))
    fetcher.mockResolvedValueOnce(new Response('too many requests', { status: 429 }))
    await expect(adapter.stream(request)[Symbol.asyncIterator]().next()).rejects.toThrow()
    expect(pool.updateModelRateLimit).toHaveBeenCalledWith('pro', max, expect.any(Number))
    expect(access.excluded(max)).toEqual(new Set(['free']))
  })
})

/** 单个已授权账号（identity=1 在 max 的白名单里）的轻量夹具。 */
function permissiveFixture() {
  const accounts = [account('a')]
  const read = vi.fn(async (_c: TraeCredential): Promise<TraeRemoteModel[]> => catalog)
  const pay = vi.fn(async (_c: TraeCredential) => 1)
  const access = new TraeModelAccess({
    accounts: () => accounts, credential: async ref => credential(ref), catalog: read, payIdentity: pay,
  })
  return { access, accounts, read, pay }
}

describe('TRAE 模型访问 · 双审补齐', () => {
  it('F1 同内容刷新不清 1005；identity/白名单确实变化且新依据仍允许才清', async () => {
    const twelveHours = 12 * 3_600_000
    const until = Date.now() + twelveHours
    const { access, pay } = permissiveFixture()
    await access.refresh()
    expect(access.permitted(max)).toBe(true)
    access.reject('a', max, until)
    expect(access.routable(max)).toBe(false)
    // 目录与 identity 完全没变：20 分钟周期刷新不能把 12h 拒绝清掉。
    await access.refresh()
    expect(access.routable(max)).toBe(false)
    expect(access.restrictions(max)).toEqual([{ accountId: 'a', reason: 'membership' }])
    // identity 变了但新档位不在白名单：仍不清。
    pay.mockResolvedValue(0)
    await access.refresh()
    expect(access.routable(max)).toBe(false)
    // identity 变成白名单内的另一个档位：授权依据真的变化，清除拒绝。
    pay.mockResolvedValue(5)
    await access.refresh()
    expect(access.routable(max)).toBe(true)
    expect(access.restrictions(max)).toEqual([])
  })

  it('F1 白名单变化（仍允许）或目录不再限制该模型时提前恢复', async () => {
    const until = Date.now() + 12 * 3_600_000
    const whitelist = permissiveFixture()
    await whitelist.access.refresh()
    whitelist.access.reject('a', max, until)
    whitelist.read.mockResolvedValue(models({ enable: true, data: { identity_list: [0, 1, 5] } }))
    await whitelist.access.refresh()
    expect(whitelist.access.routable(max)).toBe(true)

    const open = permissiveFixture()
    await open.access.refresh()
    open.access.reject('a', max, until)
    open.read.mockResolvedValue(models(undefined))
    await open.access.refresh()
    expect(open.access.routable(max)).toBe(true)
  })

  it('F1/F8 目录读取失败或空目录（catalog-failed）不清除 1005', async () => {
    const { access, read } = permissiveFixture()
    await access.refresh()
    access.reject('a', max, Date.now() + 12 * 3_600_000)
    read.mockRejectedValueOnce(new Error('catalog down'))
    await access.refresh()
    expect(access.routable(max)).toBe(false)
    expect(access.restrictions(max)).toEqual([{ accountId: 'a', reason: 'membership' }])
    read.mockResolvedValueOnce([])
    await access.refresh()
    expect(access.routable(max)).toBe(false)
    expect(access.restrictions(max)).toEqual([{ accountId: 'a', reason: 'membership' }])
  })

  it('F8 TTL 12h 到点才清（到期前 1ms 仍不清）', async () => {
    vi.useFakeTimers()
    try {
      const base = Date.now()
      const { access } = permissiveFixture()
      await access.refresh()
      const ttl = 12 * 3_600_000
      access.reject('a', max, base + ttl)
      vi.setSystemTime(base + ttl - 1)
      await access.refresh()
      expect(access.routable(max)).toBe(false)
      vi.setSystemTime(base + ttl)
      await access.refresh()
      expect(access.routable(max)).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('F8/M18 needsRefresh：credentialRef 变了立即需要刷新', async () => {
    const { access, accounts } = permissiveFixture()
    expect(access.needsRefresh()).toBe(true)
    await access.refresh()
    expect(access.needsRefresh()).toBe(false)
    accounts[0]!.credentialRef = 'rotated-ref'
    expect(access.needsRefresh()).toBe(true)
  })

  it('F8/M19 credentialRef 变更后清除旧账号的 1005 拒绝', async () => {
    const { access, accounts } = permissiveFixture()
    await access.refresh()
    access.reject('a', max, Date.now() + 12 * 3_600_000)
    expect(access.routable(max)).toBe(false)
    accounts[0]!.credentialRef = 'b'
    await access.refresh()
    expect(access.routable(max)).toBe(true)
    expect(access.restrictions(max)).toEqual([])
  })

  it('F8/M20 permitted：没有任何启用账号时为 true', async () => {
    const { access, accounts } = permissiveFixture()
    await access.refresh()
    accounts[0]!.enabled = false
    expect(access.permitted(max)).toBe(true)
    accounts.length = 0
    expect(access.permitted(max)).toBe(true)
  })

  it('F7 incomplete 每 60s 只重试不完整的账号，成功账号不重拉', async () => {
    vi.useFakeTimers()
    try {
      const base = Date.now()
      const { access, accounts, read, pay, tiers } = fixture()
      accounts.splice(0, accounts.length, account('good'), account('bad'))
      tiers.set('good', 1)
      tiers.set('bad', 1)
      read.mockImplementation(async c => {
        if (c.uid === 'bad') throw new Error('catalog down')
        return catalog
      })
      const readsOf = (id: string) => read.mock.calls.filter(call => call[0].uid === id).length
      await access.refresh()
      expect(readsOf('good')).toBe(1)
      expect(readsOf('bad')).toBe(1)
      expect(access.needsRefresh()).toBe(false)
      vi.setSystemTime(base + 59_999)
      expect(access.needsRefresh()).toBe(false)
      vi.setSystemTime(base + 60_000)
      expect(access.needsRefresh()).toBe(true)
      await access.refresh()
      expect(readsOf('good'), '成功账号不能被 60s 退避带着全量重拉').toBe(1)
      expect(readsOf('bad')).toBe(2)
      expect(pay.mock.calls.filter(call => call[0].uid === 'good')).toHaveLength(1)
      expect(access.needsRefresh()).toBe(false)
      vi.setSystemTime(base + 120_000)
      expect(access.needsRefresh()).toBe(true)
      await access.refresh()
      expect(readsOf('good')).toBe(1)
      expect(readsOf('bad')).toBe(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('F2 源码级接线守卫：TRAE resolver 配置必须引用 traeAccess.excluded', () => {
    const here = dirname(fileURLToPath(import.meta.url))
    const index = readFileSync(join(here, '../../src/index.ts'), 'utf8')
    const code = index
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .filter(line => !line.trim().startsWith('//'))
      .join('\n')
    const start = code.indexOf('const traeAccess = new TraeModelAccess({')
    expect(start).toBeGreaterThan(-1)
    const end = code.indexOf('const cline = new ClineAuth(ctx)', start)
    expect(end).toBeGreaterThan(start)
    const block = code.slice(start, end)
    expect(block).toMatch(/registerTraeLlm\(ctx,\s*\{/)
    expect(block).toMatch(/createCredentialResolver<TraeCredential>\(/)
    expect(block).toMatch(/excludedAccounts:\s*[A-Za-z_$][\w$]*\s*=>\s*traeAccess\.excluded\(\s*[A-Za-z_$][\w$]*\s*\)/)
  })

  it('F1/M16 源码级接线守卫：聚合 modelRoutable 六家都判（删任一家即红）', () => {
    const here = dirname(fileURLToPath(import.meta.url))
    const index = readFileSync(join(here, '../../src/index.ts'), 'utf8')
    const code = index
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .filter(line => !line.trim().startsWith('//'))
      .join('\n')
    const registration = code.indexOf('registerAggregateLlm(ctx, {')
    expect(registration).toBeGreaterThan(-1)
    const start = code.indexOf('modelRoutable:', registration)
    expect(start).toBeGreaterThan(registration)
    const end = code.indexOf('aliases:', start)
    expect(end).toBeGreaterThan(start)
    const block = code.slice(start, end)
    // 逐个分支核对：provider id 与它调用的权限判据必须**出现在同一个 if 分支里**，
    // 不能只看整段文本里两个字符串都出现过（那可能一个是注释/一个是别家的调用）。
    const branches = block.split(/if\s*\(\s*provider\s*===\s*/).slice(1)
    const guarded = (id: RegExp, call: RegExp) => {
      const hit = branches.find(branch => id.test(branch) && call.test(branch))
      expect(hit, `modelRoutable 缺少 ${id} 分支（或不再调用 ${call}）`).toBeDefined()
    }
    // MINIMAX / MINIMAX_INTL 的按账号模型权限（#274）：只守「存在性」会漏接线，
    // 必须逐家点名 provider id 与它自己的权限判据。
    guarded(/MINIMAX\.id/, /minimaxAccess\.permitted\(/)
    guarded(/MINIMAX_INTL\.id/, /minimaxIntlAccess\.permitted\(/)
    // #269 的 TRAE 账号级预过滤：机械取 PR 侧会把它静默删掉（fail-open）。
    guarded(/TRAE\.id/, /traeAccess\.routable\(/)
    guarded(/LOBSTERAI\.id/, /lobsteraiAccess\.permitted\(/)
    guarded(/AGNESCODE\.id/, /agnescodeAdapter\.routable\(/)
    guarded(/AGNESCODE_INTL\.id/, /agnescodeIntlAdapter\.routable\(/)
    // 旧的单家条件式写法（只判 TRAE）若回来，也必须红。
    expect(block).not.toMatch(/provider\s*!==\s*TRAE\.id/)
  })

  it('C 源码级接线守卫：MiniMax 双站的 modelAccess / excludedAccounts 必须接在各自的注册块（删任一处即红）', () => {
    const here = dirname(fileURLToPath(import.meta.url))
    const index = readFileSync(join(here, '../../src/index.ts'), 'utf8')
    const code = index
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .filter(line => !line.trim().startsWith('//'))
      .join('\n')
    const cnStart = code.indexOf('const minimaxAdapter = registerMinimaxLlm(ctx, {')
    const cnEnd = code.indexOf('const minimaxIntl = new MinimaxAuth(ctx, {', cnStart)
    expect(cnStart).toBeGreaterThan(-1)
    expect(cnEnd).toBeGreaterThan(cnStart)
    const cn = code.slice(cnStart, cnEnd)
    const intlStart = code.indexOf('const minimaxIntlAdapter = registerMinimaxLlm(ctx, {')
    const intlEnd = code.indexOf('const gemini = new GeminiAuth(ctx, {', intlStart)
    expect(intlStart).toBeGreaterThan(cnEnd)
    expect(intlEnd).toBeGreaterThan(intlStart)
    const intl = code.slice(intlStart, intlEnd)
    for (const [name, block] of [['minimaxAccess', cn], ['minimaxIntlAccess', intl]] as const) {
      expect(block, `${name}: modelAccess 没接（发送侧权限校验会整体失效）`)
        .toMatch(new RegExp(`modelAccess:\\s*${name}\\b`))
      expect(block, `${name}: excludedAccounts 没接（resolver 与换号候选不会排除受限账号）`)
        .toMatch(new RegExp(`excludedAccounts:\\s*[A-Za-z_$][\\w$]*\\s*=>\\s*${name}\\.excluded\\(\\s*[A-Za-z_$][\\w$]*\\s*\\)`))
    }
  })

  it('F3 429 换号后的空 SSE 仍能在该账号上重试一次并拿到有效流', async () => {
    const { adapter, accounts, pool, fetcher, tiers } = fixture()
    accounts.splice(0, accounts.length, account('a'), account('b'))
    tiers.set('a', 1)
    tiers.set('b', 1)
    const valid = 'event:output\ndata:{"response":"有效"}\n\nevent:done\ndata:{"finish_reason":"stop"}\n\n'
    fetcher.mockResolvedValueOnce(new Response('too many requests', { status: 429 }))
      .mockResolvedValueOnce(new Response(''))
      .mockResolvedValueOnce(new Response(valid))
    const chunks: unknown[] = []
    for await (const chunk of adapter.stream(request)) chunks.push(chunk)
    expect(fetcher).toHaveBeenCalledTimes(3)
    expect(chunks).toContainEqual(expect.objectContaining({ type: 'text-delta', text: '有效' }))
    expect(pool.updateModelRateLimit).toHaveBeenCalledWith('a', max, expect.any(Number))
    expect(pool.updateModelRateLimit).not.toHaveBeenCalledWith('b', max, expect.any(Number))
  })

  it('F4 会员受限 + 另一账号仅 429 冷却时提示稍后重试而非会员权限', async () => {
    const { adapter, accounts, access } = fixture()
    accounts.push(account('pro'))
    await access.refresh()
    accounts[1]!.modelRateLimits![max] = Date.now() + 60_000
    const error = await adapter.stream(request)[Symbol.asyncIterator]().next().catch((e: unknown) => e)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toMatch(/稍后重试/)
    expect((error as Error).message).not.toMatch(/会员权限/)
    expect(access.routable(max)).toBe(false)
  })

  it('F5 readTraeAllowedIdentities 接受 PascalCase 的 Access/Enable/Data/IdentityList', () => {
    const entry = { DisplayContactConfig: JSON.stringify({ Access: { Enable: true, Data: { IdentityList: ids } } }) }
    expect(readTraeAllowedIdentities(entry)).toEqual(ids)
    const listed = parseTraeBatchModelList({ function_configs: [{
      function: 'solo_agent',
      config_info_list: [{
        config_name: max,
        display_contact_config: JSON.stringify({ Access: { Enable: true, Data: { IdentityList: ids } } }),
      }],
    }] })
    expect(listed[0]?.allowedIdentities).toEqual(ids)
    expect(readTraeAllowedIdentities({ DisplayContactConfig: JSON.stringify({ Access: { Enable: false, Data: { IdentityList: ids } } }) })).toBeUndefined()
  })

  it('F6 HTTP 400 的 JSON body 结构化 code=1005（无 plan 关键词）仍走 hard-plan 拒绝', async () => {
    const { adapter, pool, access, fetcher, tiers } = fixture()
    tiers.set('free', 1)
    fetcher.mockResolvedValueOnce(new Response('{"code":1005}', { status: 400 }))
    await expect(adapter.stream(request)[Symbol.asyncIterator]().next()).rejects.toThrow()
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(pool.updateModelRateLimit).not.toHaveBeenCalled()
    expect(access.excluded(max)).toEqual(new Set(['free']))
    expect(access.routable(max)).toBe(false)
  })
})
