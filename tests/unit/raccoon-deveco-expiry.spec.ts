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
import { describe, expect, it } from 'vitest'
import { NEVER, UNUSABLE } from '../../src/aggregate-core.js'
import { devecoExpiry, raccoonExpiry } from '../../src/aggregate-expiry.js'
import type { CreditBalance } from '../../src/credits.js'

function pkg(remaining: number, deductionEndTime?: number) {
  return {
    name: 'test',
    unit: 'credit',
    remaining,
    total: remaining,
    used: 0,
    active: true,
    cycleStartTime: '',
    cycleEndTime: '',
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

  it('★ AbortError 原样逃逸（不得被吞成 UNUSABLE 造成 60 秒消失）', async () => {
    await expect(expiry({} as never, cachedThrow)).rejects.toMatchObject({ name: 'AbortError' })
  })
})
