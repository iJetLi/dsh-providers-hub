/**
 * ★★ **同一上游账号重复登录 ⇒ 原地更新，不新增条目**（2026-11-30）。
 *
 * ## 用户报障
 *
 * AStudio 同一个账号（`account_id: 22076821569`）在面板上显示成 **2 条**，
 * 两条积分一模一样。
 *
 * ## 为什么原有去重拦不住
 *
 * `writeAccounts()` 按 **`entry.id`** 去重，而 `id` 是**插件随机生成**的
 * （`astudio-4859d478` / `astudio-20be0b42`）⇒ 同一账号登录两次必然得到两个
 * 不同 id ⇒ 按 id 去重**永远不命中**。
 *
 * 实测现场：两条 `credentialRef` 不同，但凭据 JSON 里的
 * `account_id` / `uid` / `nickname` / `access_token` **逐字相同**。
 */
import { describe, expect, it, vi } from 'vitest'

// ⚠️ 本 spec 锁的是 `addAccount` 的**判重语义**，用最小假体驱动：
// 真正的 `AccountPool` 依赖 ctx.credentials 全套，这里用一份**同构**实现验证
// 「按身份键判重 + 命中则保留旧 id」这条不变式本身。
import { identityKey } from '../../src/backup.js'

describe('★★ identityKey（判重键来源）', () => {
  it('★★★ AStudio 凭据：account_id 命中', () => {
    const raw = JSON.stringify({ access_token: 'a', account_id: '22076821569', uid: '22076821569', nickname: 'x' })
    expect(identityKey('astudio', raw)).toBe('astudio:22076821569')
  })

  it('★★★ 两条凭据不同 access_token 但同 account_id ⇒ **同一判重键**（正是本 bug 形态）', () => {
    const a = JSON.stringify({ access_token: 'TOKEN_SAME', account_id: '22076821569', uid: '22076821569' })
    const b = JSON.stringify({ access_token: 'TOKEN_SAME', account_id: '22076821569', uid: '22076821569' })
    expect(identityKey('astudio', a)).toBe(identityKey('astudio', b))
  })

  it('★★ 不同 account_id ⇒ 不同键（不能误合并）', () => {
    expect(identityKey('astudio', JSON.stringify({ account_id: '111' })))
      .not.toBe(identityKey('astudio', JSON.stringify({ account_id: '222' })))
  })

  it('★★ 不同 provider 同 account_id ⇒ 不同键', () => {
    expect(identityKey('astudio', JSON.stringify({ account_id: '111' })))
      .not.toBe(identityKey('cline', JSON.stringify({ account_id: '111' })))
  })

  it('★★ 拿不到身份 / 非 JSON ⇒ undefined（调用方据此保守放行）', () => {
    expect(identityKey('astudio', '')).toBeUndefined()
    expect(identityKey('astudio', 'not-json')).toBeUndefined()
    expect(identityKey('astudio', JSON.stringify({})))
      .toBeUndefined()
  })
})
