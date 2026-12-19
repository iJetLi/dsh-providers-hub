/**
 * 商汤小浣熊（raccoon）与 DevEco Code（deveco）的临期折算原语（2026-12-19）。
 *
 * 两家都在 `AGGREGATE_CHANNELS` 里却长期不在 `WIRED_EXPIRY_PROVIDERS`，
 * 被候选闸门静默剔除（用户报障「有额度却进不了候选池」）。二者都**没有逐包
 * 到期时间** ⇒ 与 modelscope / autoclaw / marvis 同格：
 *   - 有 `active && remaining > 0` 的包 ⇒ NEVER（可用，排最后不剔除）；
 *   - 一个都没有 ⇒ UNUSABLE（现在烧不了，剔除）；
 *   - 查不到余额（null）⇒ UNUSABLE（不能把「不知道」当「可用」）。
 *
 * 本文件用 `cached` 注入余额，零网络。真正需要守住的是「有余额即 NEVER」
 * 这条与「无余额即 UNUSABLE」的分界 —— 前者让两家能进候选，后者让烧光后停止
 * 重试。反向验证：把 `sharedPackageExpiry` 换成恒 `NEVER` 会让「烧光」用例变红。
 */
import { describe, expect, it, vi } from 'vitest'
import { NEVER, UNUSABLE } from '../../src/aggregate-core.js'
import { devecoExpiry, raccoonExpiry } from '../../src/aggregate-expiry.js'
import { createProviderExpiry } from '../../src/provider-expiry.js'
import { DEVECO } from '../../src/deveco-product.js'
import { RACCOON } from '../../src/raccoon-product.js'
import type { CreditBalance } from '../../src/credits.js'

function pkg(remaining: number, deductionEndTime?: number, cycleEndTime?: string) {
  return {
    name: 'test',
    unit: 'credit',
    remaining,
    total: remaining,
    used: 0,
    active: true,
    cycleStartTime: '',
    cycleEndTime: cycleEndTime ?? '',
    expiredTime: '',
    ...(deductionEndTime === undefined ? {} : { deductionEndTime }),
  }
}

function balanceOf(...packages: ReturnType<typeof pkg>[]): CreditBalance {
  return { total: 0, packages, expiredTotal: 0 }
}

const cachedWith = (b: CreditBalance | null) => async () => b
const cachedThrow = async (): Promise<CreditBalance> => {
  throw Object.assign(new Error('aborted'), { name: 'AbortError' })
}

describe.each([
  ['raccoon', raccoonExpiry],
  ['deveco', devecoExpiry],
])('%sExpiry：无逐包到期时间，按「有余额即 NEVER」折算', (_name, expiry) => {
  it('★★ 有余额、无 deductionEndTime ⇒ NEVER（能进候选，排最后）', async () => {
    expect(await expiry({} as never, cachedWith(balanceOf(pkg(100))))).toBe(NEVER)
  })

  it('★ 多个包里只要一个 remaining > 0 ⇒ NEVER', async () => {
    expect(await expiry({} as never, cachedWith(balanceOf(pkg(0), pkg(50), pkg(0))))).toBe(NEVER)
  })

  it('★★ 余额全烧光（remaining = 0）⇒ UNUSABLE（剔除，不再重试）', async () => {
    expect(await expiry({} as never, cachedWith(balanceOf(pkg(0), pkg(0))))).toBe(UNUSABLE)
  })

  it('★ 查不到余额（null）⇒ UNUSABLE（不把未知当可用）', async () => {
    expect(await expiry({} as never, cachedWith(null))).toBe(UNUSABLE)
  })

  it('★ active=false 的包不算可用余额', async () => {
    expect(await expiry({} as never, cachedWith(balanceOf({ ...pkg(100), active: false }))))
      .toBe(UNUSABLE)
  })

  /**
   * ★★ **「独立池不进折算」的守卫**（2026-12-19 双审 G2）。
   *
   * 对抗实测：把 `sharedPackageExpiry` 里那行「名字含独立池 ⇒ 跳过」删掉，
   * 436 条用例**全绿** —— 这条规则此前零覆盖。生产后果有两条（AStudio 的
   * 星火池就是这种独立池）：
   * ① 主池全空、只剩独立池余额时账号仍被判「有余额」⇒ 不被剔除 ⇒ 请求发到
   *    一个只能烧专属池的账号，上游按主池计费 ⇒ 失败；
   * ② 独立池的到期时刻被当成账号的临期档 ⇒ 它先过期时整个账号被排到最前，
   *    提前烧掉主池的长期积分。
   */
  it('★★ 只有「独立池」余额 ⇒ UNUSABLE（独立池不进折算）', async () => {
    expect(await expiry({} as never, cachedWith(balanceOf({ ...pkg(100), name: '星火池（独立池）' }))))
      .toBe(UNUSABLE)
    // 主池 + 独立池混合：独立池**不参与**，主池余额决定结果（此处仍是 NEVER）。
    expect(await expiry({} as never, cachedWith(balanceOf(
      { ...pkg(50), name: '主池' },
      { ...pkg(10_000), name: '星火池（独立池）' },
    )))).toBe(NEVER)
  })

  /**
   * ★★ **「已作废边界」的守卫**（2026-12-19 双审 G5）。
   *
   * 对抗实测：把 `endMs <= Date.now()` 改成 `<` 后 436 条全绿。差一刻的语义是
   * 「刚好此刻到期的包**已经作废**」（钱已经不能花了），`<` 会把它当成有效包：
   * `hasAnyCredit = true` 且 `earliest = 那个过去的时刻` ⇒ 渠道被当作「马上作废」
   * 排到候选最前，请求必失败，而同池真正更晚到期的渠道被排后。
   */
  it('★★ deductionEndTime 恰好等于 now ⇒ 视为已作废（该包跳过）⇒ UNUSABLE', async () => {
    // ⚠️ 必须**冻结** `Date.now()`：不冻结时「调用时的 now」比函数里读到的 now 晚
    //    1ms 以上，`<=` 与 `<` 就给出同一结果 ⇒ 这条用例对「边界方向」失去分辨力
    //    （对抗实测里那 436 条全绿正是这种形态）。
    const now = 1_760_000_000_000
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      expect(await expiry({} as never, cachedWith(balanceOf(pkg(50, now))))).toBe(UNUSABLE)
    } finally {
      clock.mockRestore()
    }
  })

  it('★ 带**未来** deductionEndTime ⇒ 返回该时刻（不是 UNUSABLE，也不是 NEVER）', async () => {
    const future = Date.now() + 3_600_000
    expect(await expiry({} as never, cachedWith(balanceOf(pkg(50, future))))).toBe(future)
  })

  it('★ AbortError 原样逃逸（不得被吞成 UNUSABLE 造成 60 秒消失）', async () => {
    await expect(expiry({} as never, cachedThrow)).rejects.toMatchObject({ name: 'AbortError' })
  })
})

/**
 * ★★ **deveco 的「窗口级 `cycleEndTime` 不得当逐包临期」守卫**（2026-12-19 双审 G1）。
 *
 * DevEco 的积分包没有逐包 `deductionEndTime`，配额回退端点只下发**窗口级**
 * `nextResetTime`（被映射成包的 `cycleEndTime`）。这条规则此前**零覆盖**：
 * 对抗实测让 `devecoExpiry` 按 ISO 正确解析 `cycleEndTime` 当临期，
 * 436 条用例**全绿**（全仓也没有任何用例把「带非空 `cycleEndTime` 的 deveco
 * 余额」喂进折算）。
 *
 * ⚠️ 两个方向都要判：窗口**即将**重（`soon`）时若按临期折算，长期积分会被
 * 误判成「马上作废」并排到最前；窗口**已过**（`past`）时更糟 —— 整家会被判
 * `UNUSABLE` 从候选池消失。正确口径是：`cycleEndTime` **完全不参与**折算，
 * 只看「有没有余额」⇒ 两者都是 `NEVER`。
 */
describe('★★ deveco：窗口级 cycleEndTime 不得当逐包临期', () => {
  it('★★ 配额窗口的 cycleEndTime 不得当临期（窗口即将重置/已过仍 NEVER）', async () => {
    const soon = new Date(Date.now() + 60_000).toISOString()
    const past = new Date(Date.now() - 3_600_000).toISOString()
    expect(await devecoExpiry({} as never, cachedWith(balanceOf(pkg(50, undefined, soon))))).toBe(NEVER)
    expect(await devecoExpiry({} as never, cachedWith(balanceOf(pkg(50, undefined, past))))).toBe(NEVER)
  })

  it('★ 窗口级 cycleEndTime 存在也不影响「烧光即 UNUSABLE」', async () => {
    const soon = new Date(Date.now() + 60_000).toISOString()
    expect(await devecoExpiry({} as never, cachedWith(balanceOf(pkg(0, undefined, soon))))).toBe(UNUSABLE)
  })
})

/**
 * ★★ **取数腿（不走 `cached`）的守卫**（2026-12-19 双审 G3）。
 *
 * 对抗实测 X11：把凭据参数丢成 `{}`（类型仍合法）后 436 条全绿 —— 没有任何用例
 * 检查「真的按 product + 凭据去打余额端点」。生产后果：传错 product 会打错域名
 * （国际站/国内站混淆）⇒ 折算恒失败、渠道静默不可见；凭据没传下去则恒 401。
 */
describe('★★ 取数腿：product 与凭据真的传下去了（spy）', () => {
  it('★ raccoonExpiry ⇒ fetchRaccoonCreditBalance(RACCOON, credential)', async () => {
    const mod = await import('../../src/raccoon-credits.js')
    const spy = vi.spyOn(mod, 'fetchRaccoonCreditBalance').mockResolvedValue(balanceOf(pkg(50)))
    const credential = { access_token: 'tk', refresh_token: 'rt', expires_at: Date.now() + 1e6 }
    expect(await raccoonExpiry(credential as never)).toBe(NEVER)
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0]?.[0]).toBe(RACCOON)
    expect(spy.mock.calls[0]?.[1]).toBe(credential)
    spy.mockRestore()
  })

  it('★ devecoExpiry ⇒ fetchDevecoCreditBalance(credential, DEVECO)', async () => {
    const mod = await import('../../src/deveco-credits.js')
    const spy = vi.spyOn(mod, 'fetchDevecoCreditBalance')
      .mockResolvedValue({ balance: balanceOf(pkg(50)) } as never)
    const credential = { access_token: 'tk' }
    expect(await devecoExpiry(credential as never)).toBe(NEVER)
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy.mock.calls[0]?.[0]).toBe(credential)
    expect(spy.mock.calls[0]?.[1]).toBe(DEVECO)
    spy.mockRestore()
  })
})

/**
 * ★★ **`cachedBalance` 实参的守卫**（2026-12-19 双审 G4）。
 *
 * 对抗实测：把 `provider-expiry.ts` 里的 `context.accountId` 写成常量串后
 * 436 条全绿 —— 接线用例只断言「`cachedBalance` 被调用过」，没断言**用哪个
 * 账号 id** 调。生产后果：多账号池里所有账号读**同一个账号**的余额缓存
 * （聚合候选按账号粒度排序 ⇒ 会选错人）。
 */
describe('★★ createProviderExpiry：cachedBalance 的实参必须是该账号的 accountId', () => {
  it.each([
    ['raccoon', 'acc-raccoon-7'],
    ['deveco', 'acc-deveco-9'],
  ])('%s ⇒ cachedBalance(accountId) 收到的就是 context.accountId', async (id, accountId) => {
    const table = createProviderExpiry()
    const seen: string[] = []
    const value = await table[id]!.credentialExpiry({} as never, {
      accountId,
      cachedBalance: async (got: string) => { seen.push(got); return balanceOf(pkg(50)) },
    } as never)
    expect(value).toBe(NEVER)
    expect(seen, 'cachedBalance 必须按该账号的 accountId 读缓存（写死常量 ⇒ 多账号读到同一个余额）')
      .toEqual([accountId])
  })
})
