/**
 * issue #249：Loomy 选号按账号目录「**优先**」（不是严格过滤）。
 *
 * ## 背景
 *
 * #207 的实验只看 HTTP 200，把「两账号互调 200 OK」当成「目录 ≠ 可用性」；
 * #249 带响应 `model` 的取证显示目录外请求会被**静默改写**成该账号目录里的
 * 第一个 chat 模型 ⇒ 「目录即可用性」很可能成立。故选号时优先目录含所请求
 * 模型的账号，但**不严格过滤**：其余账号仍排后兜底（目录不是充分条件）。
 *
 * ## 四条守卫生根
 *
 * 1. 模型只在 A 目录 ⇒ 优先选 A（即使 A 在手动顺序里靠后）
 * 2. 模型不在任何目录 ⇒ 不报错、不排除，按原顺序兜底（防「改成严格过滤」）
 * 3. 所有账号目录都含该模型 ⇒ 保持原排序（余额分档不被破坏）
 * 4. 目录查询失败 / 无数据 ⇒ 退回原顺序（不能因此把账号排错或报错）
 */
import { describe, expect, it } from 'vitest'
import { LOOMY } from '../../src/loomy-product.js'
import type { LoomyCredential } from '../../src/loomy.js'
import {
  LoomyAccountCatalogStore,
  preferLoomyAccountsByCatalog,
  type LoomyModelCatalogLookup,
} from '../../src/loomy-account-catalog.js'
import { LoomyBalanceSelector } from '../../src/loomy-balance-selector.js'
import { createCredentialResolver } from '../../src/credential-resolver.js'

const A: LoomyCredential = { access_token: 'A'.repeat(32), userid: 'ua', phone: '13000000001' }
const B: LoomyCredential = { access_token: 'B'.repeat(32), userid: 'ub', phone: '13000000002' }

function balanceResponse(balance: number, dailyBalance: number): Response {
  return new Response(JSON.stringify({
    code: '000000',
    desc: '成功',
    trace_id: 't',
    data: { balance, dailyBalance, availableBalance: balance + dailyBalance },
  }), { status: 200, headers: { 'content-type': 'application/json' } })
}

interface BalanceSpec { daily: number; permanent: number }

/** 造一个余额按 token 分派的选号器（`b` 在手动顺序里排前，便于观察「优先」是否生效）。 */
function makeSelector(
  balances: { a: BalanceSpec; b: BalanceSpec },
  lookup?: (modelId: string) => LoomyModelCatalogLookup | undefined,
): LoomyBalanceSelector {
  const byToken: Record<string, BalanceSpec> = {
    [A.access_token]: balances.a,
    [B.access_token]: balances.b,
  }
  const fetcher = async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const token = String((init?.headers as Record<string, string> | undefined)?.token ?? '')
    const spec = byToken[token]
    if (spec === undefined) throw new Error(`未预期的 token: ${token}`)
    return balanceResponse(spec.permanent, spec.daily)
  }
  return new LoomyBalanceSelector({
    product: LOOMY,
    resolveCredential: async (ref) => ref === 'rA' ? A : ref === 'rB' ? B : undefined,
    fetcher: fetcher as unknown as typeof fetch,
    ...(lookup === undefined ? {} : { accountCatalogLookup: lookup }),
  })
}

/** 候选顺序：b 在前、a 在后（未做目录优先时按原顺序 / 余额分档会选 b）。 */
const CANDIDATES = [
  { id: 'b', credentialRef: 'rB' },
  { id: 'a', credentialRef: 'rA' },
] as const

const SAME_BALANCE = {
  a: { daily: 100, permanent: 0 },
  b: { daily: 100, permanent: 0 },
}

function storeWith(entries: ReadonlyArray<{ accountId: string; modelIds: readonly string[] }>): LoomyAccountCatalogStore {
  const store = new LoomyAccountCatalogStore()
  store.replace(entries)
  return store
}

describe('LoomyAccountCatalogStore / preferLoomyAccountsByCatalog', () => {
  it('lookup：区分「目录含」与「本轮拿到目录」（覆盖判断用）', () => {
    const store = storeWith([
      { accountId: 'a', modelIds: ['m-a', 'shared'] },
      { accountId: 'b', modelIds: ['m-b', 'shared'] },
    ])
    const lookup = store.lookup('shared')
    expect(lookup).toBeDefined()
    expect([...lookup!.known].sort()).toEqual(['a', 'b'])
    expect([...lookup!.containing].sort()).toEqual(['a', 'b'])
    expect([...store.lookup('m-a')!.containing]).toEqual(['a'])
    expect([...store.lookup('nowhere')!.containing]).toEqual([])
  })

  it('无数据 ⇒ undefined（不冒充「谁都不含」）', () => {
    expect(new LoomyAccountCatalogStore().lookup('m')).toBeUndefined()
  })

  it('覆盖不全（某候选账号目录未知）⇒ 原样返回，不把它误降级', () => {
    const ranked = [{ id: 'b' }, { id: 'a' }]
    const lookup: LoomyModelCatalogLookup = {
      known: new Set(['a']),
      containing: new Set(['a']),
    }
    expect(preferLoomyAccountsByCatalog(ranked, lookup).map((a) => a.id)).toEqual(['b', 'a'])
  })
})

describe('★★★ 选号按账号目录「优先」（issue #249，非严格过滤）', () => {
  it('★ 守卫 1：模型只在 A 目录 ⇒ 优先选 A（即使 A 在手动顺序里靠后）', async () => {
    const store = storeWith([
      { accountId: 'a', modelIds: ['model-only-a'] },
      { accountId: 'b', modelIds: ['model-only-b'] },
    ])
    const picked = await makeSelector(SAME_BALANCE, (modelId) => store.lookup(modelId))
      .select([...CANDIDATES], { modelId: 'model-only-a' })
    expect(picked.ok).toBe(true)
    if (picked.ok) expect(picked.account.id).toBe('a')
  })

  it('★ 守卫 2：模型不在任何账号目录 ⇒ 不报错、不排除，按原顺序兜底（证明不是严格过滤）', async () => {
    const store = storeWith([
      { accountId: 'a', modelIds: ['model-only-a'] },
      { accountId: 'b', modelIds: ['model-only-b'] },
    ])
    const picked = await makeSelector(SAME_BALANCE, (modelId) => store.lookup(modelId))
      .select([...CANDIDATES], { modelId: 'model-nowhere' })
    expect(picked.ok, '目录不含 ≠ 不可用，绝不能把候选过滤空').toBe(true)
    if (picked.ok) expect(picked.account.id, '无命中时按原顺序（b 在前）').toBe('b')
  })

  it('★ 守卫 3：所有账号目录都含该模型 ⇒ 保持原排序（余额分档不被破坏）', async () => {
    const store = storeWith([
      { accountId: 'a', modelIds: ['m'] },
      { accountId: 'b', modelIds: ['m'] },
    ])
    // 候选顺序 a 在前（只有永久），b 在后（有今日额度）⇒ 原分档排序选 b。
    // 若「优先」错误地按传入顺序把 a 顶到前面，本条会红。
    const balances = {
      a: { daily: 0, permanent: 5000 },
      b: { daily: 3000, permanent: 0 },
    }
    const picked = await makeSelector(balances, (modelId) => store.lookup(modelId))
      .select([
        { id: 'a', credentialRef: 'rA' },
        { id: 'b', credentialRef: 'rB' },
      ], { modelId: 'm' })
    expect(picked.ok).toBe(true)
    if (picked.ok) expect(picked.account.id, '全命中时仍按余额分档：b 有今日额度').toBe('b')
  })

  it('★ 守卫 4a：无目录数据（如重启后尚未拉到）⇒ 退回原顺序，不报错', async () => {
    const store = new LoomyAccountCatalogStore()
    const picked = await makeSelector(SAME_BALANCE, (modelId) => store.lookup(modelId))
      .select([...CANDIDATES], { modelId: 'model-only-a' })
    expect(picked.ok).toBe(true)
    if (picked.ok) expect(picked.account.id).toBe('b')
  })

  it('★ 守卫 4b：目录查询抛错 ⇒ 吞掉并退回原顺序（选号不得因此抛错或排错）', async () => {
    const selector = makeSelector(SAME_BALANCE, () => {
      throw new Error('目录查询炸了')
    })
    const picked = await selector.select([...CANDIDATES], { modelId: 'model-only-a' })
    expect(picked.ok).toBe(true)
    if (picked.ok) expect(picked.account.id).toBe('b')
  })

  it('★ 目录优先是顶层维度：命中模型但余额档较低的账号也排在未命中之前', async () => {
    const store = storeWith([
      { accountId: 'a', modelIds: ['m'] },
      { accountId: 'b', modelIds: ['other'] },
    ])
    // b 有今日额度（档 0）、a 只有永久（档 1）；命中模型的是 a。
    const balances = {
      a: { daily: 0, permanent: 5000 },
      b: { daily: 3000, permanent: 0 },
    }
    const picked = await makeSelector(balances, (modelId) => store.lookup(modelId))
      .select([...CANDIDATES], { modelId: 'm' })
    expect(picked.ok).toBe(true)
    if (picked.ok) expect(picked.account.id).toBe('a')
  })

  it('★ 锁定永久积分时：目录命中但只有永久积分的账号不得越过有今日额度的账号', async () => {
    const store = storeWith([
      { accountId: 'a', modelIds: ['m'] },
      { accountId: 'b', modelIds: ['other'] },
    ])
    // 同上，但锁定永久积分 ⇒ a 属不可用档；仍须选可用的 b（保锁定语义）。
    const balances = {
      a: { daily: 0, permanent: 5000 },
      b: { daily: 3000, permanent: 0 },
    }
    const picked = await makeSelector(balances, (modelId) => store.lookup(modelId))
      .select([...CANDIDATES], { modelId: 'm', allowPermanent: false })
    expect(picked.ok).toBe(true)
    if (picked.ok) expect(picked.account.id).toBe('b')
  })

  it('★ 接线：createCredentialResolver 把本轮 modelId 透传给 loomy 选号器', async () => {
    const seen: Array<string | undefined> = []
    const resolve = createCredentialResolver<{ token: string }>(
      {
        pool: {
          listAccountsByProvider: () => [{ id: 'a', credentialRef: 'rA', enabled: true }],
          permanentLocked: () => false,
          getAvailableAccount: async () => null,
        } as never,
      },
      {
        product: { id: 'loomy', displayName: 'Loomy (讯飞)' },
        readCredential: async () => ({ token: 't' }),
        balance: {
          kind: 'loomy',
          selector: {
            select: async (_candidates: unknown, options?: { modelId?: string }) => {
              seen.push(options?.modelId)
              return { ok: true, account: { id: 'a', credentialRef: 'rA' }, balance: {} }
            },
          } as never,
          lockedError: () => new Error('locked'),
        },
        fallback: { kind: 'ref', refName: 'LOOMY_FALLBACK' },
      },
    )
    await resolve('spark-x2.6')
    expect(seen, 'modelId 必须交给选号器做目录优先（否则选号看不到本次模型）').toEqual(['spark-x2.6'])
  })
})
