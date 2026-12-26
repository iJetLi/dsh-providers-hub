import { describe, expect, it } from 'vitest'
import { NEVER, UNUSABLE, qwenworkExpiry } from '../../src/aggregate-expiry.js'
import { QWENWORK } from '../../src/qwenwork-product.js'
import type { QwenworkCredential } from '../../src/qwenwork.js'

const credential = { access_token: 't1-a' } as unknown as QwenworkCredential

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

/**
 * 只读核查结论（src/aggregate-expiry.ts 的 sharedPackageExpiry，L1360-L1404）：
 * 遍历 balance.packages 时只统计 `pkg.active === true` 且 `pkg.remaining > 0` 的包；
 * `deductionEndTime` 有效且 > Date.now() 时参与取最早到期时刻，已过期的包会被跳过。
 * 因此 qwenworkExpiry 复用 sharedPackageExpiry，无需修改 aggregate-expiry.ts：
 * 只要 fetchQwenworkBalanceDetailed 正确把已过期钱包排除出 active packages 即可。
 */
describe('qwenworkExpiry 钱包临期折算', () => {
  it('含已过期钱包与多个活跃钱包时返回最早活跃钱包到期时刻（非 NEVER）', async () => {
    const now = Date.now()
    const soon = now + 2 * 86_400_000
    const later = now + 10 * 86_400_000
    const walletsBody = {
      code: 'ok',
      data: {
        active_wallets: {
          wallets: [
            { balance: 50, valid_to: new Date(now - 86_400_000).toISOString() },
            { balance: 100, valid_to: new Date(later).toISOString() },
            { balance: 200, valid_to: new Date(soon).toISOString() },
          ],
          total: 3,
        },
        daily_credits: { total_balance: 0 },
        monthly_credits: { total_balance: 300 },
        longterm_credits: { total_balance: 0 },
      },
    }
    const fetcher = (async (_input: unknown, _init?: RequestInit) => jsonResponse(walletsBody)) as typeof fetch
    const expiry = await qwenworkExpiry(credential, QWENWORK, undefined, fetcher)
    expect(expiry).not.toBe(NEVER)
    expect(expiry).not.toBe(UNUSABLE)
    expect(expiry).toBe(soon)
  })

  it('余额读取抛 AbortError 时原样上抛，不折算为 UNUSABLE', async () => {
    const abort = new Error('aborted')
    abort.name = 'AbortError'
    const cached = async () => { throw abort }
    await expect(qwenworkExpiry(credential, QWENWORK, cached)).rejects.toBe(abort)
  })
})
