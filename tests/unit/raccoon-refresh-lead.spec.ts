/**
 * ★★★ **raccoon 的续期判据必须是「按寿命比例提前」，不能是「已过期才刷」**
 * （GitHub issue #219）。
 *
 * ## 缺陷（报障者解码本机两个账号的 JWT 实测）
 *
 * `access_token` 与 `refresh_token` 的 `iat`/`exp` **完全一致**，寿命 **720h（30 天）**、
 * **同一瞬间过期**。旧判据「已过期才刷」于是：
 *
 * | 时间 | 事件 |
 * |---|---|
 * | 登录 | 签发 720h，exp = +30 天 |
 * | 30 天里 | 判据**恒 false** ⇒ `refreshAll` 每轮 `continue`，refresh_token **一次没用过** |
 * | 第 30 天 | access 到期才首次续期 —— 但 refresh **同时也到期** ⇒ `401 / 200003` |
 *
 * ⇒ **结构上没有任何时间窗**，用户侧是「用满 30 天必然要重登」。
 *
 * ⚠️ 旧注释说「raccoon 的 access_token 寿命约 3 小时」**是错的**（实测 720h）——
 * 本条测试同时钉住「不能再用『3 小时』这个假设」。
 */
import { describe, expect, it } from 'vitest'
import {
  RACCOON_MAX_REFRESH_LEAD_MS,
  RACCOON_REFRESH_LEAD_RATIO,
  shouldRefreshRaccoon,
  type RaccoonCredential,
} from '../../src/raccoon.js'

/** 造一个带 `iat`/`exp` 的假 JWT（只需 payload 段，解码器不验签）。 */
function fakeJwt(iatMs: number, expMs: number): string {
  const enc = (obj: Record<string, unknown>) => Buffer.from(JSON.stringify(obj)).toString('base64url')
  return `${enc({ alg: 'RS256' })}.${enc({ iat: Math.floor(iatMs / 1000), exp: Math.floor(expMs / 1000) })}.sig`
}

const HOUR = 60 * 60_000
const DAY = 24 * HOUR

/** 造一份「30 天寿命、access 与 refresh 同时到期」的凭据（缺陷的精确形状）。 */
function raccoonSessions(now: number, remainingMs: number): RaccoonCredential {
  const iat = now - (720 * HOUR - remainingMs)
  const exp = now + remainingMs
  const token = fakeJwt(iat, exp)
  return { access_token: token, refresh_token: token } as RaccoonCredential
}

describe('★★★ raccoon 续期判据：按寿命比例提前（issue #219）', () => {
  const now = 1_800_000_000_000

  it('★★★ 720h 寿命、还剩 200h ⇒ 不刷（20% = 144h，未到）', () => {
    expect(shouldRefreshRaccoon(raccoonSessions(now, 200 * HOUR), now)).toBe(false)
  })

  it('★★★ 720h 寿命、还剩 100h ⇒ **必须刷**（旧判据在这里恒 false，正是缺陷本体）', () => {
    expect(shouldRefreshRaccoon(raccoonSessions(now, 100 * HOUR), now)).toBe(true)
  })

  it('★★★ 已过期 ⇒ 刷', () => {
    expect(shouldRefreshRaccoon(raccoonSessions(now, -1 * HOUR), now)).toBe(true)
  })

  it('★★ 提前量 = 寿命 × 20%（720h ⇒ 144h），不是写死的固定值', () => {
    expect(RACCOON_REFRESH_LEAD_RATIO).toBe(0.2)
    // 剩 145h（>144h）不刷、剩 143h（<144h）刷 —— 边界两侧各一条
    expect(shouldRefreshRaccoon(raccoonSessions(now, 145 * HOUR), now)).toBe(false)
    expect(shouldRefreshRaccoon(raccoonSessions(now, 143 * HOUR), now)).toBe(true)
  })

  it('★★ 短寿命凭据不会被「一拿到就刷」（提前量有下限）', () => {
    // 2 小时寿命 ⇒ 20% = 24 分钟，但下限是 30 分钟 ⇒ 刚签发时不刷
    const iat = now
    const exp = now + 2 * HOUR
    const c = { access_token: fakeJwt(iat, exp), refresh_token: 'r' } as RaccoonCredential
    expect(shouldRefreshRaccoon(c, now)).toBe(false)
  })

  it('★★ **读不到 `iat` ⇒ 退回「已过期才刷」**（不能按固定 7 天兜底，否则每条正常凭据每轮都刷）', () => {
    // 只剩 5 天：若按「离期 7 天内就刷」处理，会每 30 分钟刷一次、白烧 refresh_token
    const c = { access_token: 'opaque-token', refresh_token: 'r', expires_at: String(now + 5 * DAY) } as RaccoonCredential
    expect(shouldRefreshRaccoon(c, now)).toBe(false)
    const expired = { access_token: 'opaque-token', refresh_token: 'r', expires_at: String(now - DAY) } as RaccoonCredential
    expect(shouldRefreshRaccoon(expired, now)).toBe(true)
  })

  it('★★ 完全没有过期信息 ⇒ 不主动刷（沿用既有语义：服务端 401 兜底）', () => {
    expect(shouldRefreshRaccoon({ access_token: 'opaque', refresh_token: 'r' } as RaccoonCredential, now)).toBe(false)
  })

  it('★★ 提前量有上限（7 天）：超长寿命凭据也不会提前太多，避免无谓轮换', () => {
    expect(RACCOON_MAX_REFRESH_LEAD_MS).toBe(7 * DAY)
  })
})
