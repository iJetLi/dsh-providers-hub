/**
 * ZCode `credits.claimAll` 的**逐账号容错**（PR #286 双审 F2 行为级用例）。
 *
 * 背景：本 PR 让 `fetchZcodeClaimablePlans` 对 401/429、业务码非 0、结构异常与
 * 网络错误一律**抛**；`fetchAllClaimablePlans` 仅在 marketing 非空时吞掉
 * preview 错误，否则 rethrow ⇒ 一个账号 preview 失败就会让整个 RPC reject、
 * **其余账号的领取结果全丢**。修法是把 ZCode 特例循环里的
 * `credentials.resolve` 与 `claimDailyFor` 罩进 per-account try/catch。
 */
import { describe, expect, it } from 'vitest'
import { JET_HUB_API_PATH, registerJetHubRpc } from '../../src/jet-hub-rpc.js'

type Handler = (request: Request) => Promise<Response>

function setup(options: { badThrows: boolean }) {
  const warnings: string[] = []
  const claimed: string[] = []
  const accounts = [
    {
      id: 'bad', provider: 'zcode', nickname: 'bad', enabled: true,
      credentialRef: 'ZCODE_ACCOUNT_BAD', createdAt: 1, refreshable: false,
    },
    {
      id: 'good', provider: 'zcode', nickname: 'good', enabled: true,
      credentialRef: 'ZCODE_ACCOUNT_GOOD', createdAt: 2, refreshable: false,
    },
  ]
  let handler: Handler | undefined
  const ctx: Record<string, unknown> = {
    get: (key: string) => key === 'connection'
      ? {
          fetch: {
            register: (config: { path: string; fetch: Handler }) => {
              if (config.path === JET_HUB_API_PATH) handler = config.fetch
            },
          },
        }
      : undefined,
    inject: (_deps: string[], callback: (ctx: unknown) => void) => { callback(ctx) },
    logger: { warn: (msg: string) => warnings.push(msg), info: () => {} },
    credentials: {
      resolve: async (ref: string) => ({
        value: JSON.stringify({
          zcode_jwt: ref.endsWith('BAD') ? 'bad-jwt' : 'good-jwt',
          device_mid: 'mid',
          app_version: '3.14.4',
        }),
      }),
      set: async () => {},
      unset: async () => {},
    },
  }
  const pool = {
    addAccount: async () => {},
    updateAccount: async () => {},
    removeAccount: async () => {},
    listAccounts: async (provider: string) => (provider === 'zcode' ? accounts : []),
    listAccountsByProvider: async (provider: string) => (provider === 'zcode' ? accounts : []),
  }
  const empty = {}
  const auths = {
    codearts: empty, buddy: empty, workbuddy: empty, lobsterai: empty,
    qoder: empty, qodercn: empty, trae: empty, cline: empty,
    loomy: empty, raccoon: empty, minimax: empty, gemini: empty,
    officeace: empty,
    zcode: {
      mintCaptcha: async () => ({ param: 'p', region: 'cn' }),
      claimDailyFor: async (credential: { zcode_jwt?: string }) => {
        if (credential.zcode_jwt === 'bad-jwt' && options.badThrows) {
          throw new Error('可领取计划查询失败（HTTP 401）')
        }
        claimed.push(credential.zcode_jwt ?? '')
        return [{
          kind: 'claimed', credit: 0, streakDays: 0, isStreakDay: false,
          message: `claimed ${credential.zcode_jwt}`,
        }]
      },
    },
  }
  registerJetHubRpc(ctx as never, pool as never, auths as never)
  if (handler === undefined) throw new Error('endpoint handler was not registered')

  const call = async () => {
    const response = await handler!(new Request('http://localhost/api/jet-hub', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request', rpcId: 'rpc-1', method: 'jet-hub',
        payload: { method: 'credits.claimAll', payload: { provider: 'zcode' } },
      }),
    }))
    const body = await response.json() as {
      result: {
        ok: boolean
        value?: {
          results: Array<{ accountId: string; outcome: { kind: string; code?: number; message?: string } }>
          summary: { claimed: number; failed: number }
        }
        error?: { message: string }
      }
    }
    return body.result
  }
  return { call, warnings, claimed }
}

describe('credits.claimAll / zcode 逐账号容错（F2）', () => {
  it('★★ 两个账号：1 个 preview 401 抛错 + 1 个正常 ⇒ 两个 accountId 都在 results；正常号 claimed、失败号 failed，RPC 不 reject', async () => {
    const { call, warnings, claimed } = setup({ badThrows: true })
    const result = await call()
    expect(result.ok, '整个 RPC 不得 reject / 失败').toBe(true)
    expect(result.value?.results.map((r) => r.accountId)).toEqual(['bad', 'good'])
    const bad = result.value?.results.find((r) => r.accountId === 'bad')
    expect(bad?.outcome.kind).toBe('failed')
    expect(bad?.outcome.code).toBe(-1)
    expect(bad?.outcome.message).toContain('401')
    const good = result.value?.results.find((r) => r.accountId === 'good')
    expect(good?.outcome.kind).toBe('claimed')
    expect(claimed).toEqual(['good-jwt'], '失败号不得阻断后续账号真的去领取')
    expect(result.value?.summary).toMatchObject({ claimed: 1, failed: 1 })
    expect(warnings.some((w) => w.includes('credit.claimAll') || w.includes('credits.claimAll')))
      .toBe(true)
  })

  it('对照：全部成功时不产生失败结果与告警', async () => {
    const { call, warnings } = setup({ badThrows: false })
    const result = await call()
    expect(result.ok).toBe(true)
    expect(result.value?.results.map((r) => r.outcome.kind)).toEqual(['claimed', 'claimed'])
    expect(result.value?.summary).toMatchObject({ claimed: 2, failed: 0 })
    expect(warnings).toEqual([])
  })
})
