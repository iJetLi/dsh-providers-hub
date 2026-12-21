/**
 * ★★ **MiniMax 账号身份读取**（Gitee issue IKP8UA）。
 *
 * ## 缺陷
 *
 * `minimax` / `minimaxintl` 登录后账号卡片只显示插件生成的内部 id
 * （`minimax-6395cf64`、`MiniMax 国际版 minimaxintl-7c2a157d`），多账号时
 * **完全无法分辨哪个是哪个号**。
 *
 * 根因两层叠加：
 * ① 登录响应体只有 5 个字段（`access_token` / `expires_in` / `refresh_token` /
 *    `scope` / `token_type`），**无任何身份信息**；
 * ② 昵称判据依赖「解 JWT 取 sub」，而 MiniMax 的 `access_token` **不是 JWT**
 *    （`mmoat_` 前缀、60 字符、**0 个点**）⇒ `decodeJwtSub` 恒 undefined
 *    ⇒ 昵称恒退化为内部 id。
 *
 * ## 真机实测（2026-10-23，本机两站真实凭据）
 *
 * `GET {apiHost}/v1/api/user/info?device_platform=web&biz_id=3` + 仅 Bearer：
 *
 * | 站点 | 结果 |
 * |---|---|
 * | 国内站 `agent.minimax.cn` | 200、`statusInfo.code=0`、`name="MiniMax000001"` |
 * | 国际站 `agent.minimax.io` | 200、`code=0`、`name="8fsmz"`（**必须带海外 XFF**） |
 *
 * ## ⚠️⚠️ 两站的「参数缺失」失败形态**完全不同**（本文件的核心判据来源）
 *
 * | 情形 | 国内站 | 国际站 |
 * |---|---|---|
 * | 缺 `biz_id=3` | 200、`code=1200019`、`userInfo` **整块缺失** | 200、**`code=0`**、但 `name=""`、`userID` 变成**另一个值**、`realUserID="0"` |
 * | 缺 `device_platform=web` | 400、`code=2` | 400、`code=2` |
 *
 * ⇒ **判据不能只看 `statusInfo` 无错码**：国际站缺 `biz_id` 时 `code` 就是 `0`，
 *   只看它会把「空名字 + 错 userID」当成功。判据落在 **`name` 非空 或
 *   `realUserID` 可采信（非空且非哨兵 `"0"`）**：缺 `biz_id` 时两者都不满足仍被拒绝，
 *   合法账号上游昵称偶发为空时凭可采信的 `realUserID` 仍采信身份（issue #275）。
 *
 * ## ⚠️⚠️ 国际站必须带 `X-Forwarded-For`（本文件第二组用例守它）
 *
 * `agent.minimax.io` 对**所有**路径按来源 IP 国别返 `307 → agent.minimaxi.com`：
 * 大陆出口**恒 307**，而跨 origin 跟随会**剥掉 `Authorization`** ⇒ 第二跳无凭据
 * ⇒ **401**。实测（2026-10-23）：
 *
 * ```
 * 仅 Bearer            → 307 → agent.minimaxi.com → 401
 * XFF=114.114.114.114  → 307 → 同上 → 401      ← 中国 IP 照样被踢
 * XFF=8.8.8.8          → 200（不重定向）name="8fsmz"      ✅
 * XFF=1.1.1.1          → 200（不重定向）name="8fsmz"      ✅
 * ```
 *
 * ⇒ 必须走 `minimaxFetch`（它保凭据跟随 + 传输级重试），且头必须经
 *   `minimaxHeadersFor`（国际站才附 XFF）。
 */
import { describe, expect, it, vi } from 'vitest'
import { fetchMinimaxUserIdentity, MINIMAX_USERINFO_PATH } from '../../src/minimax-identity.js'
import { MINIMAX, MINIMAX_INTL } from '../../src/minimax-product.js'
import type { MinimaxCredential } from '../../src/minimax-product.js'

const CRED: MinimaxCredential = {
  access_token: 'mmoat_test_token',
  refresh_token: 'mmort_test',
  token_type: 'Bearer',
  scope: 'agent.default',
} as MinimaxCredential

/** 造一个 200 + JSON 的响应。 */
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

/** 国内站的**正确**响应（真机形态）。 */
const CN_OK = {
  statusInfo: { code: 0, httpCode: 0, message: '成功' },
  data: { userInfo: { name: 'MiniMax000001', userID: 'ZDxY6oEjmoaX', realUserID: '560979762519912454', subUserName: 'MiniMax000001' } },
}

/** 国际站的**正确**响应（真机形态）。 */
const INTL_OK = {
  statusInfo: { code: 0, httpCode: 0, message: 'Success' },
  data: { userInfo: { name: '8fsmz', userID: 'AbBjbOpomqmm', realUserID: '567709184945057792', subUserName: '' } },
}

/** 国际站**缺 `biz_id`** 的响应：`code` 仍是 0，但 name 空、userID 是另一个值。 */
const INTL_MISSING_BIZ = {
  statusInfo: { code: 0, httpCode: 0, message: 'Success' },
  data: { userInfo: { name: '', userID: 'KkrRQ1Jw', realUserID: '0', subUserName: '' } },
}

/** 国内站**缺 `biz_id`** 的响应：错误码 + userInfo 整块缺失。 */
const CN_MISSING_BIZ = {
  statusInfo: { code: 1200019, httpCode: 0, message: '服务端开小差了，请稍后再试' },
}

/** 合法账号但上游昵称为空串（issue #275 真机脱敏形态）：`realUserID` 有效且非哨兵 `"0"`。 */
const CN_EMPTY_NAME_VALID_REAL_UID = {
  statusInfo: { code: 0, httpCode: 0, message: '成功' },
  data: { userInfo: { name: '', userID: 'J4bavD7K7PMP', realUserID: '470712112016195588' } },
}

describe('★★ MiniMax 账号身份读取（issue IKP8UA）', () => {
  it('★★ 国内站：取到 name（真机形态）', async () => {
    const fetcher = vi.fn(async () => jsonResponse(CN_OK))
    const identity = await fetchMinimaxUserIdentity(CRED, fetcher as never, MINIMAX)
    expect(identity?.name, '国内站必须取到账号名').toBe('MiniMax000001')
  })

  it('★★ 国际站：取到 name（真机形态）', async () => {
    const fetcher = vi.fn(async () => jsonResponse(INTL_OK))
    const identity = await fetchMinimaxUserIdentity(CRED, fetcher as never, MINIMAX_INTL)
    expect(identity?.name, '国际站必须取到账号名').toBe('8fsmz')
  })

  /**
   * ★★ **本文件最重要的一条**：国际站缺 `biz_id` 时 `code=0` 却数据是错的。
   *
   * 判据若只看 `statusInfo` 无错码 ⇒ 会把 `name=""` 当好数据放行 ⇒ 用户看到
   * 一个**空账号名**（比内部 id 更糟）。
   */
  it('★★ 国际站缺 biz_id（code=0 但 name 空）⇒ 必须判为取不到，不得返回空名', async () => {
    const fetcher = vi.fn(async () => jsonResponse(INTL_MISSING_BIZ))
    const identity = await fetchMinimaxUserIdentity(CRED, fetcher as never, MINIMAX_INTL)
    expect(
      identity,
      '★★ 空 name 被当成有效身份 ⇒ 账号卡片会显示空白（比内部 id 更糟）',
    ).toBeUndefined()
  })

  it('★★ 国内站缺 biz_id（错误码 + userInfo 整块缺失）⇒ 取不到', async () => {
    const fetcher = vi.fn(async () => jsonResponse(CN_MISSING_BIZ))
    const identity = await fetchMinimaxUserIdentity(CRED, fetcher as never, MINIMAX)
    expect(identity, '错误码响应不得被当成有效身份').toBeUndefined()
  })

  it('★ 401（国际站无 XFF 被 307 到中国站后）⇒ 取不到，且不抛错', async () => {
    const fetcher = vi.fn(async () => new Response('', { status: 401 }))
    await expect(
      fetchMinimaxUserIdentity(CRED, fetcher as never, MINIMAX_INTL),
    ).resolves.toBeUndefined()
  })

  it('★ 网络抛错 ⇒ 取不到，且不抛错（昵称是展示信息，不得阻塞登录）', async () => {
    const fetcher = vi.fn(async () => { throw new Error('ECONNRESET') })
    await expect(
      fetchMinimaxUserIdentity(CRED, fetcher as never, MINIMAX),
    ).resolves.toBeUndefined()
  })

  it('★ 非 JSON 响应 ⇒ 取不到（不得抛错）', async () => {
    const fetcher = vi.fn(async () => new Response('<html>502</html>', { status: 200 }))
    await expect(
      fetchMinimaxUserIdentity(CRED, fetcher as never, MINIMAX),
    ).resolves.toBeUndefined()
  })

  /**
   * ★★ **两个必需 query 参数必须都发出**（真机实测：缺任一都会失败）。
   */
  it('★★ 请求 URL 必须同时带 device_platform=web 与 biz_id=3', async () => {
    const calls: string[] = []
    const fetcher = vi.fn(async (url: string) => { calls.push(String(url)); return jsonResponse(CN_OK) })
    await fetchMinimaxUserIdentity(CRED, fetcher as never, MINIMAX)
    expect(calls[0], '端点路径不对').toContain(MINIMAX_USERINFO_PATH)
    expect(calls[0], '缺 device_platform ⇒ 400 code=2').toContain('device_platform=web')
    expect(calls[0], '缺 biz_id ⇒ 200 但数据错').toContain('biz_id=3')
  })

  /**
   * ★★ **只对国际站附 XFF**（给国内站附 = 伪造来源，纯增风险）。
   */
  it('★★ 国际站带 XFF 时必须附上该头', async () => {
    const seen: Array<Record<string, string>> = []
    const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
      seen.push(Object.fromEntries(new Headers(init.headers as never).entries()))
      return jsonResponse(INTL_OK)
    })
    await fetchMinimaxUserIdentity(CRED, fetcher as never, MINIMAX_INTL, '8.8.8.8')
    expect(
      seen[0]?.['x-forwarded-for'] ?? seen[0]?.['X-Forwarded-For'],
      '★★ 国际站漏 XFF ⇒ 恒 307 到中国站 ⇒ 401（真机实测）',
    ).toBe('8.8.8.8')
  })

  it('★ 国内站即使传了 XFF 也不得附该头', async () => {
    const seen: Array<Record<string, string>> = []
    const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
      seen.push(Object.fromEntries(new Headers(init.headers as never).entries()))
      return jsonResponse(CN_OK)
    })
    await fetchMinimaxUserIdentity(CRED, fetcher as never, MINIMAX, '8.8.8.8')
    const hasXff = Object.keys(seen[0] ?? {}).some((k) => k.toLowerCase() === 'x-forwarded-for')
    expect(hasXff, '★ 给国内站附 XFF 是伪造来源（且无用）').toBe(false)
  })

  it('★ 响应里的 userID 也一并返回（供排障，非展示名）', async () => {
    const fetcher = vi.fn(async () => jsonResponse(CN_OK))
    const identity = await fetchMinimaxUserIdentity(CRED, fetcher as never, MINIMAX)
    expect(identity?.userId).toBe('ZDxY6oEjmoaX')
  })

  /**
   * ★★ **`realUserID` 也要返回**（2026-12-17 审计跟进）。
   *
   * 官方 CLI `bQe()` 签到签名里 `user_id` query 取的是 `realUserID`，而不是
   * `userID`（同账号去重判据）。真机实测两者明显不同：`userID=a57LpZNNyMVE`
   * vs `realUserID=572901037472174089`。
   */
  it('★★ 响应里的 realUserID 也一并返回（签到签名用，与去重判据 userID 不同）', async () => {
    const fetcher = vi.fn(async () => jsonResponse(CN_OK))
    const identity = await fetchMinimaxUserIdentity(CRED, fetcher as never, MINIMAX)
    expect(identity?.userId).toBe('ZDxY6oEjmoaX')
    expect(identity?.realUserId).toBe('560979762519912454')
  })

  it('★ realUserID 缺失 / 空串时不编造字段（只返回已有的 userId）', async () => {
    const fetcher = vi.fn(async () => jsonResponse({
      statusInfo: { code: 0 },
      data: { userInfo: { name: 'N', userID: 'UID', realUserID: '' } },
    }))
    const identity = await fetchMinimaxUserIdentity(CRED, fetcher as never, MINIMAX)
    expect(identity?.userId).toBe('UID')
    expect(identity?.realUserId).toBeUndefined()
    expect('realUserId' in (identity ?? {})).toBe(false)
  })

  it('★★ 上游昵称为空但 realUserID 有效（issue #275）⇒ 仍采信身份且不编造 name 字段', async () => {
    const fetcher = vi.fn(async () => jsonResponse(CN_EMPTY_NAME_VALID_REAL_UID))
    const identity = await fetchMinimaxUserIdentity(CRED, fetcher as never, MINIMAX)
    expect(identity, '合法账号仅昵称为空时不得整块丢弃 userID/realUserID').toBeDefined()
    expect(identity?.name).toBeUndefined()
    expect('name' in (identity ?? {})).toBe(false)
    expect(identity?.userId).toBe('J4bavD7K7PMP')
    expect(identity?.realUserId).toBe('470712112016195588')
  })

  it('★★ 上游昵称为空且 realUserID 为哨兵 "0"（带空白）或缺失 ⇒ 仍判取不到（保住 IKP8UA）', async () => {
    const sentinel = vi.fn(async () => jsonResponse({
      statusInfo: { code: 0 },
      data: { userInfo: { name: '', userID: 'KkrRQ1Jw', realUserID: ' 0 ' } },
    }))
    await expect(fetchMinimaxUserIdentity(CRED, sentinel as never, MINIMAX_INTL)).resolves.toBeUndefined()

    const missing = vi.fn(async () => jsonResponse({
      statusInfo: { code: 0 },
      data: { userInfo: { name: '', userID: 'J4bavD7K7PMP' } },
    }))
    await expect(fetchMinimaxUserIdentity(CRED, missing as never, MINIMAX)).resolves.toBeUndefined()
  })

  it('★★ name 纯空白（仅空白字符）⇒ 等价于空昵称：有效 realUserID 仍采信且不返回 name 键', async () => {
    const fetcher = vi.fn(async () => jsonResponse({
      statusInfo: { code: 0 },
      data: { userInfo: { name: '   ', userID: 'J4bavD7K7PMP', realUserID: '470712112016195588' } },
    }))
    const identity = await fetchMinimaxUserIdentity(CRED, fetcher as never, MINIMAX)
    // nonEmptyString 会 trim：纯空白 name 必须被丢弃，不能把带空白的名字当展示名。
    expect(identity).toEqual({ userId: 'J4bavD7K7PMP', realUserId: '470712112016195588' })
    expect('name' in (identity ?? {})).toBe(false)
  })

  it('★★ name 纯空白且 realUserID 为哨兵 "0" 或缺失 ⇒ 仍判取不到', async () => {
    const sentinel = vi.fn(async () => jsonResponse({
      statusInfo: { code: 0 },
      data: { userInfo: { name: '   ', userID: 'KkrRQ1Jw', realUserID: ' 0 ' } },
    }))
    await expect(fetchMinimaxUserIdentity(CRED, sentinel as never, MINIMAX_INTL)).resolves.toBeUndefined()

    const missing = vi.fn(async () => jsonResponse({
      statusInfo: { code: 0 },
      data: { userInfo: { name: '   ', userID: 'J4bavD7K7PMP' } },
    }))
    await expect(fetchMinimaxUserIdentity(CRED, missing as never, MINIMAX)).resolves.toBeUndefined()
  })

  it('★ name 非空但 realUserID 为哨兵 "0" ⇒ 保留 name/userId，不落入哨兵 realUserId', async () => {
    const fetcher = vi.fn(async () => jsonResponse({
      statusInfo: { code: 0 },
      data: { userInfo: { name: 'N', userID: 'UID', realUserID: '0' } },
    }))
    const identity = await fetchMinimaxUserIdentity(CRED, fetcher as never, MINIMAX)
    expect(identity?.name).toBe('N')
    expect(identity?.userId).toBe('UID')
    expect(identity?.realUserId).toBeUndefined()
    expect('realUserId' in (identity ?? {})).toBe(false)
  })

  it('★ 非零业务码即使附带 userInfo 与有效 realUserID ⇒ 仍判取不到', async () => {
    const fetcher = vi.fn(async () => jsonResponse({
      statusInfo: { code: 1200019, httpCode: 0, message: '服务端开小差了，请稍后再试' },
      data: { userInfo: { name: '', userID: 'J4bavD7K7PMP', realUserID: '470712112016195588' } },
    }))
    await expect(fetchMinimaxUserIdentity(CRED, fetcher as never, MINIMAX)).resolves.toBeUndefined()
  })
})
/**
 * ★★ **登录回填**：`persistLogin` 必须把读到的身份写进凭据与昵称（issue 修法 ②）。
 *
 * ## 为什么放在 `persistLogin` 内部而不是 RPC 层
 *
 * RPC 层已经有 7 处 `pool.updateAccount({ nickname })`，而**自愈**路径
 * （`repairAccountNicknames`，修法 ③）也走凭据 —— 若身份查询只写在 RPC 分支里，
 * 自愈就得再写一份（「同一语义两套判据」）。⇒ 收口在凭据落盘这一处，
 * 两条路径共用。
 *
 * ## 判据
 *
 * - 查到了 ⇒ 凭据里带 `nickname`、返回值带 `nickname`（供 RPC 写池）；
 * - **查不到 ⇒ 一律不影响登录**（返回值不带 `nickname`，凭据照常落盘）。
 */
describe('★★ MinimaxAuth.persistLogin 回填身份（登录路径）', () => {
  /**
   * 造一个**真实 cordis Context**（照 `tests/unit/minimax-auth.spec.ts` 的
   * `makeContext` 同法）。
   *
   * ⚠️ 不能用裸对象当 ctx：cordis 的 `Service` 构造函数会执行
   * `ctx.reflect.provide(...)`，裸对象直接抛
   * `TypeError: Cannot read properties of undefined (reading 'provide')`。
   */
  async function makeAuth(options: {
    identityResponse?: unknown
    identityThrows?: boolean
    product?: typeof MINIMAX
    xff?: string
  } = {}) {
    const { Context } = await import('@deepseek-ai/cordis')
    const { MinimaxAuth } = await import('../../src/minimax-auth.js')
    const written: Array<{ ref: string; value: string }> = []
    const ctx = new Context() as never as {
      provide: (name: string, value: unknown) => void
    }
    ctx.provide('credentials', {
      set: async (ref: unknown, value: string) => { written.push({ ref: String(ref), value }) },
      resolve: async () => undefined,
      describe: async () => ({ configured: false, writable: true }),
    })
    ctx.provide('accountPool', { minimaxXff: () => options.xff } as never)
    const auth = new (MinimaxAuth as never as new (c: unknown, o: unknown) => {
      persistLogin: (c: unknown, o: { refName: string; nickname?: string }) => Promise<{ nickname?: string }>
    })(ctx, {
      product: options.product ?? MINIMAX,
      fetchImpl: options.identityThrows === true
        ? async () => { throw new Error('boom') }
        : async () => jsonResponse(options.identityResponse ?? CN_OK),
    })
    return { auth, written }
  }

  it('★★ 查到身份 ⇒ 返回值带 nickname，且写进凭据', async () => {
    const { auth, written } = await makeAuth()
    const result = await auth.persistLogin(CRED, { refName: 'MINIMAX_ACCOUNT_X' })
    expect(result.nickname, '★★ 查到了却没回填 ⇒ 账号卡片仍显示内部 id').toBe('MiniMax000001')
    const payload = JSON.parse(written[0]!.value) as { nickname?: string; user_id?: string; real_user_id?: string }
    expect(payload.nickname, '凭据里也要写（自愈路径读它）').toBe('MiniMax000001')
    // ⚠️ 2026-12-17：去重判据 `user_id`（userID）与签到签名用的 `real_user_id`（realUserID）
    // 不是同一个值，两者都必须落盘（真机实测：ZDxY6oEjmoaX vs 560979762519912454）。
    expect(payload.user_id, '去重判据 userID').toBe('ZDxY6oEjmoaX')
    expect(payload.real_user_id, '官方签到签名用 realUserID').toBe('560979762519912454')
    expect((result as { realUserId?: string }).realUserId).toBe('560979762519912454')
  })

  it('★ 查不到 ⇒ 不带 nickname，但凭据照常落盘（不得阻塞登录）', async () => {
    const { auth, written } = await makeAuth({ identityResponse: { statusInfo: { code: 1200019 } } })
    const result = await auth.persistLogin(CRED, { refName: 'MINIMAX_ACCOUNT_X' })
    expect(result.nickname, '查不到时不得编造昵称').toBeUndefined()
    expect(written.length, '★ 身份查询失败不得影响凭据落盘').toBe(1)
  })

  it('★ 身份查询抛错 ⇒ 登录仍成功（凭据照常落盘）', async () => {
    const { auth, written } = await makeAuth({ identityThrows: true })
    const result = await auth.persistLogin(CRED, { refName: 'MINIMAX_ACCOUNT_X' })
    expect(result.nickname).toBeUndefined()
    expect(written.length, '★ 身份查询抛错不得让登录失败').toBe(1)
  })

  it('★★ 查到有效 realUserID 但昵称为空（issue #275）⇒ 仍落盘 user_id/real_user_id 且不写空 nickname', async () => {
    const { auth, written } = await makeAuth({ identityResponse: CN_EMPTY_NAME_VALID_REAL_UID })
    const result = await auth.persistLogin(CRED, { refName: 'MINIMAX_ACCOUNT_EMPTY_NAME' }) as {
      nickname?: string; userId?: string; realUserId?: string
    }
    expect(result.nickname).toBeUndefined()
    expect('nickname' in result).toBe(false)
    expect(result.userId).toBe('J4bavD7K7PMP')
    expect(result.realUserId).toBe('470712112016195588')
    const payload = JSON.parse(written[0]!.value) as { nickname?: string; user_id?: string; real_user_id?: string }
    expect(payload.nickname).toBeUndefined()
    expect('nickname' in payload).toBe(false)
    expect(payload.user_id).toBe('J4bavD7K7PMP')
    expect(payload.real_user_id).toBe('470712112016195588')
  })

  it('★ 调用方显式给 nickname 时以调用方为准（不覆盖）', async () => {
    const { auth } = await makeAuth()
    const result = await auth.persistLogin(CRED, { refName: 'MINIMAX_ACCOUNT_X', nickname: '用户自定义' })
    expect(result.nickname, '显式传入的昵称优先').toBe('用户自定义')
  })

  it('★★ name 非空但 realUserID 为哨兵 "0" ⇒ persistLogin 写 name/user_id 但不得写 real_user_id', async () => {
    const { auth, written } = await makeAuth({
      identityResponse: {
        statusInfo: { code: 0 },
        data: { userInfo: { name: 'N', userID: 'UID', realUserID: '0' } },
      },
    })
    const result = await auth.persistLogin(CRED, { refName: 'MINIMAX_ACCOUNT_SENTINEL_REAL_UID' })
    expect(result.nickname).toBe('N')
    expect((result as { userId?: string }).userId).toBe('UID')
    expect((result as { realUserId?: string }).realUserId).toBeUndefined()
    expect(written.length).toBe(1)
    const payload = JSON.parse(written[0]!.value) as Record<string, unknown>
    expect(payload.nickname).toBe('N')
    expect(payload.user_id).toBe('UID')
    expect('real_user_id' in payload).toBe(false)
  })

  it('★★ 国际站：身份查询必须带上池里的 XFF（否则恒 307 → 401）', async () => {
    const seen: Array<Record<string, string>> = []
    const { Context } = await import('@deepseek-ai/cordis')
    const { MinimaxAuth } = await import('../../src/minimax-auth.js')
    const ctx = new Context() as never as { provide: (n: string, v: unknown) => void }
    ctx.provide('credentials', {
      set: async () => {}, resolve: async () => undefined,
      describe: async () => ({ configured: false, writable: true }),
    })
    ctx.provide('accountPool', { minimaxXff: () => '8.8.8.8' } as never)
    const auth = new (MinimaxAuth as never as new (c: unknown, o: unknown) => {
      persistLogin: (c: unknown, o: { refName: string }) => Promise<{ nickname?: string }>
    })(ctx, {
      product: MINIMAX_INTL,
      fetchImpl: async (_url: string, init: RequestInit) => {
        seen.push(Object.fromEntries(new Headers(init.headers as never).entries()))
        return jsonResponse(INTL_OK)
      },
    })
    const result = await auth.persistLogin(CRED, { refName: 'MINIMAXINTL_ACCOUNT_X' })
    expect(
      seen[0]?.['x-forwarded-for'],
      '★★ 国际站漏池里的 XFF ⇒ 身份查询恒 401 ⇒ 昵称永远拿不到',
    ).toBe('8.8.8.8')
    expect(result.nickname).toBe('8fsmz')
  })
})

/**
 * ★★ **启动自愈**（issue 修法 ③）：存量账号的昵称必须能被修正。
 *
 * ## 为什么这条不可省
 *
 * 只改登录路径**只影响新登录的账号**。用户已有的账号（本机实测 7 条）昵称
 * 早已是插件内部 id 且已落盘 —— 不给这条腿，用户必须**删号重登**才看得到真名。
 *
 * ## 判据
 *
 * - 有真名可查 ⇒ 写进池（且**只在变化时**写，防每次启动落盘）；
 * - 查不到 ⇒ **保持原样**（绝不退回用池 id 重算 —— 那正是本 issue 的缺陷）；
 * - 单账号失败 ⇒ 不中断其余。
 */
describe('★★ MinimaxAuth.repairAccountNicknames（存量自愈）', () => {
  async function makeAuthWith(options: {
    accounts: Array<{ id: string; credentialRef: string; nickname: string }>
    identityOf?: (token: string) => unknown
    product?: typeof MINIMAX
    xff?: string
  }) {
    const { Context } = await import('@deepseek-ai/cordis')
    const { MinimaxAuth } = await import('../../src/minimax-auth.js')
    const updates: Array<{ id: string; patch: Record<string, unknown> }> = []
    const ctx = new Context() as never as { provide: (n: string, v: unknown) => void }
    // 凭据按 ref 区分，用 ref 里的字节造不同 token，便于分辨是哪个账号。
    ctx.provide('credentials', {
      resolve: async (ref: unknown) => {
        const name = String((ref as { id?: string })?.id ?? ref)
        return { value: JSON.stringify({ access_token: `token-${name}`, refresh_token: 'r', token_type: 'Bearer' }) }
      },
      set: async () => {},
      describe: async () => ({ configured: true, writable: true }),
    })
    ctx.provide('accountPool', { minimaxXff: () => options.xff } as never)
    const auth = new (MinimaxAuth as never as new (c: unknown, o: unknown) => {
      repairAccountNicknames: (pool: unknown) => Promise<string[]>
    })(ctx, {
      product: options.product ?? MINIMAX,
      fetchImpl: async (_url: string, init: RequestInit) => {
        const auth = new Headers(init.headers as never).get('authorization') ?? ''
        const token = auth.replace('Bearer ', '')
        return jsonResponse((options.identityOf ?? (() => CN_OK))(token))
      },
    })
    const pool = {
      listAccounts: async () => options.accounts,
      updateAccount: async (id: string, patch: Record<string, unknown>) => { updates.push({ id, patch }) },
    }
    return { auth, pool, updates }
  }

  it('★★ 存量账号（昵称为内部 id）⇒ 自愈成真名', async () => {
    const { auth, pool, updates } = await makeAuthWith({
      accounts: [{ id: 'minimax-5aac2759', credentialRef: 'MINIMAX_ACCOUNT_A', nickname: 'minimax-5aac2759' }],
    })
    const repaired = await auth.repairAccountNicknames(pool)
    expect(repaired, '存量账号必须被修复').toEqual(['minimax-5aac2759'])
    expect(updates[0]?.patch.nickname, '昵称必须改成真名').toBe('MiniMax000001')
  })

  it('★ 昵称已是真名 ⇒ 不重复写池（防每次启动平白落盘）', async () => {
    const { auth, pool, updates } = await makeAuthWith({
      accounts: [{ id: 'minimax-1', credentialRef: 'MINIMAX_ACCOUNT_A', nickname: 'MiniMax000001' }],
    })
    const repaired = await auth.repairAccountNicknames(pool)
    expect(repaired, '没变化就不该报「已修复」').toEqual([])
    expect(updates.length, '★ 没变化还写池 ⇒ 每次启动都落盘一次').toBe(0)
  })

  it('★★ 查不到身份 ⇒ 保持原样（绝不退回用池 id 重算）', async () => {
    const { auth, pool, updates } = await makeAuthWith({
      accounts: [{ id: 'minimax-1', credentialRef: 'MINIMAX_ACCOUNT_A', nickname: 'minimax-1' }],
      identityOf: () => ({ statusInfo: { code: 1200019 } }),
    })
    const repaired = await auth.repairAccountNicknames(pool)
    expect(repaired).toEqual([])
    expect(updates.length, '★★ 查不到时不得改动昵称').toBe(0)
  })

  it('★ 单账号抛错不得中断其余账号', async () => {
    let call = 0
    const { auth, pool, updates } = await makeAuthWith({
      accounts: [
        { id: 'minimax-a', credentialRef: 'MINIMAX_ACCOUNT_A', nickname: 'minimax-a' },
        { id: 'minimax-b', credentialRef: 'MINIMAX_ACCOUNT_B', nickname: 'minimax-b' },
      ],
      identityOf: () => {
        call += 1
        // 第一个账号失败，第二个成功。
        if (call === 1) throw new Error('boom')
        return CN_OK
      },
    })
    const repaired = await auth.repairAccountNicknames(pool)
    expect(repaired, '★ 第一个失败，第二个仍必须被修复').toEqual(['minimax-b'])
    expect(updates[0]?.id).toBe('minimax-b')
  })

  it('★★ 国际站自愈必须带池里的 XFF（否则恒 307 → 401，自愈永远失败）', async () => {
    const seen: string[] = []
    const { Context } = await import('@deepseek-ai/cordis')
    const { MinimaxAuth } = await import('../../src/minimax-auth.js')
    const ctx = new Context() as never as { provide: (n: string, v: unknown) => void }
    ctx.provide('credentials', {
      resolve: async () => ({ value: JSON.stringify({ access_token: 'tk', refresh_token: 'r', token_type: 'Bearer' }) }),
      set: async () => {}, describe: async () => ({ configured: true, writable: true }),
    })
    ctx.provide('accountPool', { minimaxXff: () => '8.8.8.8' } as never)
    const auth = new (MinimaxAuth as never as new (c: unknown, o: unknown) => {
      repairAccountNicknames: (p: unknown) => Promise<string[]>
    })(ctx, {
      product: MINIMAX_INTL,
      fetchImpl: async (_url: string, init: RequestInit) => {
        seen.push(new Headers(init.headers as never).get('x-forwarded-for') ?? '(无)')
        return jsonResponse(INTL_OK)
      },
    })
    await auth.repairAccountNicknames({
      listAccounts: async () => [{ id: 'minimaxintl-1', credentialRef: 'MINIMAXINTL_ACCOUNT_A', nickname: 'minimaxintl-1' }],
      updateAccount: async () => {},
    })
    expect(seen[0], '★★ 国际站自愈漏 XFF ⇒ 恒 401 ⇒ 昵称永远修不好').toBe('8.8.8.8')
  })

  /**
   * ★★ **存量凭据的 `real_user_id` 自愈**（2026-12-17 审计跟进）。
   *
   * 存量凭据只有 `user_id`（= `userID`），没有官方签到签名所需的 `realUserID`。
   * 启动自愈 `repairAccountNicknames` 本来就会拉身份，必须把 `real_user_id`
   * 一并补写进凭据（与 `user_id` 补写同一处、同一条 CAS 纪律）。
   */
  it('★★ 存量凭据没有 real_user_id ⇒ 自愈必须补写（且不覆盖他处刚轮换的令牌）', async () => {
    const { Context } = await import('@deepseek-ai/cordis')
    const { MinimaxAuth } = await import('../../src/minimax-auth.js')
    const store = new Map<string, string>()
    store.set('MINIMAX_ACCOUNT_OLD', JSON.stringify({
      access_token: 'old-at',
      refresh_token: 'old-rt',
      token_type: 'Bearer',
      nickname: 'MiniMax000001',
      user_id: 'ZDxY6oEjmoaX',
    }))
    let writes = 0
    let resolves = 0
    const ctx = new Context() as never as { provide: (n: string, v: unknown) => void }
    ctx.provide('credentials', {
      resolve: async (ref: unknown) => {
        const name = typeof ref === 'string' ? ref : String((ref as { name?: unknown })?.name ?? '')
        resolves += 1
        // ⚠️ 第 2 次 resolve = 写盘前的 CAS 重读：模拟「读身份期间他处刚轮换了令牌」。
        if (resolves === 2) {
          const cur = JSON.parse(store.get(name) as string) as Record<string, unknown>
          store.set(name, JSON.stringify({ ...cur, access_token: 'rotated-new-at', refresh_token: 'rotated-new-rt' }))
        }
        const value = store.get(name)
        return value === undefined ? undefined : { value }
      },
      set: async (ref: unknown, value: string) => {
        writes += 1
        const name = typeof ref === 'string' ? ref : String((ref as { name?: unknown })?.name ?? '')
        store.set(name, value)
      },
    })
    ctx.provide('logger', { warn: () => {}, info: () => {}, debug: () => {} })
    const auth = new (MinimaxAuth as never as new (c: unknown, o: unknown) => {
      repairAccountNicknames: (p: unknown) => Promise<string[]>
    })(ctx, {
      fetchImpl: async () => jsonResponse(CN_OK),
    })
    await auth.repairAccountNicknames({
      listAccounts: async () => [{ id: 'minimax-old', credentialRef: 'MINIMAX_ACCOUNT_OLD', nickname: 'MiniMax000001' }],
      updateAccount: async () => {},
    })
    expect(writes, '只补 real_user_id 也要写一次').toBe(1)
    const after = JSON.parse(store.get('MINIMAX_ACCOUNT_OLD') as string) as {
      user_id?: string; real_user_id?: string; nickname?: string; access_token?: string; refresh_token?: string
    }
    expect(after.real_user_id, '★★ 自愈没补 real_user_id ⇒ 签到签名只能用回退值').toBe('560979762519912454')
    expect(after.user_id, '去重判据不能被覆盖成 realUserID').toBe('ZDxY6oEjmoaX')
    expect(after.nickname).toBe('MiniMax000001')
    expect(after.access_token, '★★ 他处刚轮换的新令牌必须保住（不能被旧快照覆盖）').toBe('rotated-new-at')
    expect(after.refresh_token, '★★ 他处刚轮换的新 refresh_token 必须保住').toBe('rotated-new-rt')
  })

  it('★★ 上游昵称为空但 realUserID 有效（issue #275）⇒ 补写 user_id/real_user_id 且保留原昵称不改写账号池', async () => {
    const { Context } = await import('@deepseek-ai/cordis')
    const { MinimaxAuth } = await import('../../src/minimax-auth.js')
    const store = new Map<string, string>()
    store.set('MINIMAX_ACCOUNT_EMPTY_NAME', JSON.stringify({
      access_token: 'old-at',
      refresh_token: 'old-rt',
      token_type: 'Bearer',
      nickname: 'ExistingLabel',
    }))
    let writes = 0
    const updates: Array<{ id: string; patch: Record<string, unknown> }> = []
    const ctx = new Context() as never as { provide: (n: string, v: unknown) => void }
    ctx.provide('credentials', {
      resolve: async (ref: unknown) => {
        const name = typeof ref === 'string' ? ref : String((ref as { name?: unknown })?.name ?? '')
        const value = store.get(name)
        return value === undefined ? undefined : { value }
      },
      set: async (ref: unknown, value: string) => {
        writes += 1
        const name = typeof ref === 'string' ? ref : String((ref as { name?: unknown })?.name ?? '')
        store.set(name, value)
      },
    })
    ctx.provide('logger', { warn: () => {}, info: () => {}, debug: () => {} })
    const auth = new (MinimaxAuth as never as new (c: unknown, o: unknown) => {
      repairAccountNicknames: (p: unknown) => Promise<string[]>
    })(ctx, {
      fetchImpl: async () => jsonResponse(CN_EMPTY_NAME_VALID_REAL_UID),
    })
    const repaired = await auth.repairAccountNicknames({
      listAccounts: async () => [{ id: 'minimax-empty', credentialRef: 'MINIMAX_ACCOUNT_EMPTY_NAME', nickname: 'ExistingLabel' }],
      updateAccount: async (id: string, patch: Record<string, unknown>) => { updates.push({ id, patch }) },
    })
    expect(repaired, '未改动昵称，不得报已修复昵称').toEqual([])
    expect(updates.length, '上游昵称为空时不得把账号池原昵称改成 undefined/空串').toBe(0)
    expect(writes, '缺少 user_id/real_user_id 时仍必须补写一次凭据').toBe(1)
    const after = JSON.parse(store.get('MINIMAX_ACCOUNT_EMPTY_NAME') as string) as {
      user_id?: string; real_user_id?: string; nickname?: string
    }
    expect(after.user_id).toBe('J4bavD7K7PMP')
    expect(after.real_user_id).toBe('470712112016195588')
    expect(after.nickname, '凭据里的原昵称不得被清空').toBe('ExistingLabel')

    // 幂等守卫：不手工改 store —— 真实第二次运行就是拿第一次 repair 落盘后的凭据。
    // 第一次补写后凭据仍带 nickname:'ExistingLabel'（name undefined 时 spread 省略、不清空），
    // 上游 name 仍为空 ⇒ 第二次不得再写盘（去掉 identity.name !== undefined 就会每次都写）。
    writes = 0
    const repairedAgain = await auth.repairAccountNicknames({
      listAccounts: async () => [{ id: 'minimax-empty', credentialRef: 'MINIMAX_ACCOUNT_EMPTY_NAME', nickname: 'ExistingLabel' }],
      updateAccount: async (id: string, patch: Record<string, unknown>) => { updates.push({ id, patch }) },
    })
    expect(writes, '第二次运行不得重复写盘（凭据仍带 nickname、上游 name 仍为空）').toBe(0)
    expect(updates.length, '第二次运行也不得改动账号池昵称').toBe(0)
    expect(repairedAgain, '第二次运行没有任何昵称改写').toEqual([])
    const afterSecond = JSON.parse(store.get('MINIMAX_ACCOUNT_EMPTY_NAME') as string) as {
      nickname?: string; user_id?: string; real_user_id?: string
    }
    expect(afterSecond.nickname, '第一次 repair 不得清空既有 nickname，第二次也不得清空').toBe('ExistingLabel')
    expect(afterSecond.user_id).toBe('J4bavD7K7PMP')
    expect(afterSecond.real_user_id).toBe('470712112016195588')
  })

  it.each([
    ['旧值', 'StaleLabel'],
    ['缺失', undefined],
  ] as const)('★★ user_id/real_user_id 已齐、只有凭据 nickname 是%s ⇒ 上游 name 变了仍要补写新 nickname', async (_label, staleNickname) => {
    const { Context } = await import('@deepseek-ai/cordis')
    const { MinimaxAuth } = await import('../../src/minimax-auth.js')
    const store = new Map<string, string>()
    const initial: Record<string, unknown> = {
      access_token: 'old-at',
      refresh_token: 'old-rt',
      token_type: 'Bearer',
      user_id: 'ZDxY6oEjmoaX',
      real_user_id: '560979762519912454',
    }
    if (staleNickname !== undefined) initial.nickname = staleNickname
    store.set('MINIMAX_ACCOUNT_NICK_ONLY', JSON.stringify(initial))
    let writes = 0
    const updates: Array<{ id: string; patch: Record<string, unknown> }> = []
    const ctx = new Context() as never as { provide: (n: string, v: unknown) => void }
    ctx.provide('credentials', {
      resolve: async (ref: unknown) => {
        const name = typeof ref === 'string' ? ref : String((ref as { name?: unknown })?.name ?? '')
        const value = store.get(name)
        return value === undefined ? undefined : { value }
      },
      set: async (ref: unknown, value: string) => {
        writes += 1
        const name = typeof ref === 'string' ? ref : String((ref as { name?: unknown })?.name ?? '')
        store.set(name, value)
      },
    })
    ctx.provide('logger', { warn: () => {}, info: () => {}, debug: () => {} })
    const auth = new (MinimaxAuth as never as new (c: unknown, o: unknown) => {
      repairAccountNicknames: (p: unknown) => Promise<string[]>
    })(ctx, {
      fetchImpl: async () => jsonResponse(CN_OK),
    })
    const repaired = await auth.repairAccountNicknames({
      listAccounts: async () => [{ id: 'minimax-nick-only', credentialRef: 'MINIMAX_ACCOUNT_NICK_ONLY', nickname: 'MiniMax000001' }],
      updateAccount: async (id: string, patch: Record<string, unknown>) => { updates.push({ id, patch }) },
    })
    expect(writes, '★★ user_id/real_user_id 已齐、昵称也要更新 ⇒ 只有凭据 nickname 旧时仍须写一次').toBe(1)
    const after = JSON.parse(store.get('MINIMAX_ACCOUNT_NICK_ONLY') as string) as {
      nickname?: string; user_id?: string; real_user_id?: string
    }
    expect(after.nickname, '★★ 凭据里的 nickname 必须改成上游新值').toBe('MiniMax000001')
    expect(after.user_id).toBe('ZDxY6oEjmoaX')
    expect(after.real_user_id).toBe('560979762519912454')
    expect(updates.length, '账号池昵称已是新值，不该重复写池').toBe(0)
    expect(repaired, '未改写账号池昵称，不得报已修复昵称').toEqual([])
  })
})
