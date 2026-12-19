import { describe, expect, it, vi } from 'vitest'
import { TraeAdapter } from '../../src/trae-adapter.js'
import { TraeModelAccess } from '../../src/trae-model-access.js'
import { parseTraeBatchModelList, type TraeCredential, type TraeRemoteModel } from '../../src/trae.js'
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
    const { access, adapter, accounts, pool, fetcher } = fixture()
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
