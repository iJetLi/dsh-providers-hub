import { expect, it, vi } from 'vitest'
import { guardedLobsteraiFetch, lobsteraiRestriction } from '../../src/lobsterai-safety.js'
import { createProviderCredits } from '../../src/provider-credits.js'

it('仅按明确的账号限制判定，不把会员、模型限流、认证错误或警告里的假设当作封禁', () => {
  for (const code of [401, 403, 429, 'subscription_required']) {
    expect(lobsteraiRestriction({ code, message: '会员专享，再次出现异常使用可能导致永久停用' })).toBeUndefined()
  }
  const date = '2099-01-01T00:00:00.000Z'
  expect(lobsteraiRestriction({ data: { accountAccess: { state: 'TEMP_RESTRICTED', restrictedUntil: date } } }))
    .toContain('2099-01-01 00:00:00 UTC')
  expect(lobsteraiRestriction({ error: { message: '账号暂时无法使用相关服务，预计于 2099-01-01 08:00:00 (UTC+08:00) 恢复。' } }))
    .toContain('2099-01-01 00:00:00 UTC')
})

it('余额成功信封携带受限状态时，保存停用原因并阻止后续账号请求', async () => {
  let stopped = false
  const pool = {
    findAccount: () => ({ enabled: true, policyBlockedAtMs: stopped ? 123 : undefined }) as never,
    markAccountPolicyBlocked: vi.fn(async () => { stopped = true }),
  }
  const request = vi.fn(async () => Response.json({
    code: 0, data: { accountAccess: { state: 'TEMP_RESTRICTED' } },
  }))
  const guarded = guardedLobsteraiFetch(pool, 'test', request)
  await expect(guarded('https://example.invalid')).rejects.toThrow(/账号受限/)
  await expect(guarded('https://example.invalid')).rejects.toThrow(/停用/)
  expect(pool.markAccountPolicyBlocked).toHaveBeenCalledTimes(1)
  expect(request).toHaveBeenCalledTimes(1)
})

it('暂停时不启动签到，连版本查询也跳过', async () => {
  const version = vi.fn(async () => 'test')
  const impl = createProviderCredits({ lobsteraiClientVersion: version }).lobsterai!
  const outcome = await impl.claim!({}, { id: 'a', enabled: false } as never, {} as never)
  expect(outcome.kind).toBe('failed')
  expect(version).not.toHaveBeenCalled()
})
