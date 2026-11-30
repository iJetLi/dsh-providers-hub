/**
 * ★★★ **`addAccount` 必须按「上游账号身份」去重，而不是只按 `id`**
 * （2026-11-30，用户报障：AStudio 同一账号显示成 2 条）。
 *
 * ## 现场
 *
 * 两条条目的 `credentialRef` 不同、`id` 不同（随机生成），但凭据 JSON 里的
 * `account_id` / `uid` / `nickname` / `access_token` **逐字相同**
 * ⇒ 它们就是**同一个账号**（所以两条积分一模一样）。
 *
 * ⚠️ `writeAccounts()` 按 `entry.id` 去重 —— 而 `id` 每次登录都变
 * ⇒ **永远不命中**，这就是本 bug 能存在的原因。
 */
import { describe, expect, it } from 'vitest'
import { AccountPool } from '../../src/account-pool.js'
import { createMockContext } from './_support/account-pool-mock.js'
import { credentialRef } from '@deepseek-ai/dsh-credentials'

const entry = (over: Record<string, unknown>) => ({
  id: 'astudio-a',
  provider: 'astudio',
  nickname: 'n',
  enabled: true,
  credentialRef: 'REF_A',
  createdAt: 1,
  refreshable: true,
  ...over,
} as never)

describe('★★★ addAccount 同账号去重', () => {
  it('★★★ 同一 account_id、不同 id/credentialRef ⇒ **只留一条**，且保留旧 id', async () => {
    const ctx = createMockContext()
    const pool = new AccountPool(ctx as never)
    await ctx.credentials.set(credentialRef('REF_A'), JSON.stringify({ access_token: 'TOK', account_id: '22076821569', uid: '22076821569' }))
    await pool.addAccount(entry({ id: 'astudio-a', credentialRef: 'REF_A' }))

    await ctx.credentials.set(credentialRef('REF_B'), JSON.stringify({ access_token: 'TOK', account_id: '22076821569', uid: '22076821569' }))
    await pool.addAccount(entry({ id: 'astudio-b', credentialRef: 'REF_B', nickname: 'second' }))

    const list = await pool.listAccounts('astudio')
    expect(list, '★ 同一上游账号不得出现两条').toHaveLength(1)
    // 保留旧 id：引用它的地方不会断
    expect(list[0]!.id).toBe('astudio-a')
  })

  it('★★ 不同 account_id ⇒ 两条都留下（不得误合并）', async () => {
    const ctx = createMockContext()
    const pool = new AccountPool(ctx as never)
    await ctx.credentials.set(credentialRef('REF_A'), JSON.stringify({ account_id: '111' }))
    await pool.addAccount(entry({ id: 'astudio-a', credentialRef: 'REF_A' }))
    await ctx.credentials.set(credentialRef('REF_B'), JSON.stringify({ account_id: '222' }))
    await pool.addAccount(entry({ id: 'astudio-b', credentialRef: 'REF_B' }))
    expect(await pool.listAccounts('astudio')).toHaveLength(2)
  })

  it('★★ 读不到凭据 ⇒ **保守放行**（新增一条，不误删）', async () => {
    const ctx = createMockContext()
    const pool = new AccountPool(ctx as never)
    // REF_A / REF_B 都没有 set 凭据
    await pool.addAccount(entry({ id: 'astudio-a', credentialRef: 'REF_A' }))
    await pool.addAccount(entry({ id: 'astudio-b', credentialRef: 'REF_B' }))
    expect(await pool.listAccounts('astudio'), '★ 拿不到判重依据时不得删条目').toHaveLength(2)
  })

  it('★★ 不同 provider 同 account_id ⇒ 不得合并', async () => {
    const ctx = createMockContext()
    const pool = new AccountPool(ctx as never)
    await ctx.credentials.set(credentialRef('REF_A'), JSON.stringify({ account_id: '999' }))
    await pool.addAccount(entry({ id: 'astudio-a', credentialRef: 'REF_A', provider: 'astudio' }))
    await ctx.credentials.set(credentialRef('REF_C'), JSON.stringify({ account_id: '999' }))
    await pool.addAccount(entry({ id: 'cline-a', credentialRef: 'REF_C', provider: 'cline' }))
    expect(await pool.listAccounts('astudio')).toHaveLength(1)
    expect(await pool.listAccounts('cline')).toHaveLength(1)
  })
})
