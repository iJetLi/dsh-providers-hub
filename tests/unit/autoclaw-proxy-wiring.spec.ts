/**
 * AutoClaw 两站「三级代理接线」的**接线层**守卫（PR #313 对抗审计的必改项）。
 *
 * ## 为什么需要（实测缺口）
 *
 * 对抗审计做了 22 条变异，**10 条可达却全绿**，缺口 100% 集中在**接线层**：
 * 把国际站 adapter 的 channel 串成国内站（M15）、把国际站 `currentAccountId` 串成国内变量（M8）、
 * 让自愈腿回退裸 `fetch`（M8b）、`provider-credits` 的 claim 丢掉 `entry.id`（M9/M9b）、
 * `provider-expiry` 的国内站条目误用国际站 channel（M12）、`jet-hub-rpc` 的登录腿丢掉 accountId（M11/M11b）
 * —— 全部 260 条用例绿。
 *
 * 其中 M15 的后果最重：国际站推理会绑到 `autoclaw`（**强制直连**）⇒ 代理网络上国际站静默全挂。
 *
 * ## 判据选择
 *
 * - **行为级**（本文件上半）：把 `getChannelFetcher` 换成记录器，真跑 `provider-credits` /
 *   `provider-expiry` 的入口，断言「channel + accountId」这一对**逐条**正确。
 * - **源码级**（下半）：`index.ts` 里 adapter / 自愈腿的绑定点、`jet-hub-rpc.ts` 的登录透传点。
 *   这几处在 `apply()` 深处，构造完整宿主成本高；而它们的失效形态是**字面串错**（A 站变量
 *   给了 B 站），源码级断言足以拦住，且不会因为重构而假红（只锁「两者必须同源」这一件事）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

interface Picked { channel: string, accountId: string }
const picked: Picked[] = []

vi.mock('../../src/channel-http-client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/channel-http-client.js')>()
  return {
    ...actual,
    getChannelFetcher: vi.fn((channel: string, accountId = '') => {
      picked.push({ channel, accountId })
      return (async () => new Response(JSON.stringify({
        code: 0,
        data: {
          balance: 1,
          total_balance: '1',
          wallets: [{ asset_type: 'point', total_amount: '1', used_amount: '0', expire_time: 1 }],
          window_limits: [],
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch
    }),
  }
})

import { createProviderCredits } from '../../src/provider-credits.js'
import { createProviderExpiry } from '../../src/provider-expiry.js'
import { AutoclawAdapter } from '../../src/autoclaw-adapter.js'
import { AUTOCLAW_INTL } from '../../src/autoclaw-product.js'

const SRC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src')
const indexSrc = readFileSync(join(SRC_DIR, 'index.ts'), 'utf8')
const rpcSrc = readFileSync(join(SRC_DIR, 'jet-hub-rpc.ts'), 'utf8')
const creditsSrc = readFileSync(join(SRC_DIR, 'provider-credits.ts'), 'utf8')
const expirySrc = readFileSync(join(SRC_DIR, 'provider-expiry.ts'), 'utf8')

const CN_CRED = { access_token: 'tok-cn', refresh_token: 'rt-cn', expires_at: Date.now() + 3600_000 }
const INTL_CRED = { access_token: 'tok-intl', refresh_token: 'rt-intl', expires_at: Date.now() + 3600_000 }

const callCtx = (accountId?: string) => ({
  accountId,
  warn: () => {},
  resolveCredential: async () => undefined,
  accountPool: {} as never,
}) as never

const entryOf = (provider: string, id = 'acc-1') => ({
  id, provider, credentialRef: 'ref', enabled: true, refreshable: true, nickname: 'n', createdAt: 0,
}) as never

afterEach(() => { picked.length = 0 })

describe('行为级：两站额度 / 折算 / 签到各自绑对 (channel, accountId)', () => {
  it('★★ credits：国内站 → autoclaw、国际站 → autoclawintl，且都带 accountId', async () => {
    const credits = createProviderCredits()
    await credits.autoclaw.fetchBalanceDetailed!(CN_CRED, callCtx('acc-cn')).catch(() => undefined)
    await credits.autoclawintl.fetchBalanceDetailed!(INTL_CRED, callCtx('acc-intl')).catch(() => undefined)
    expect(picked, '两站必须各用自己的 channel（串站 ⇒ 国际站被强制直连）').toEqual(expect.arrayContaining([
      { channel: 'autoclaw', accountId: 'acc-cn' },
      { channel: 'autoclawintl', accountId: 'acc-intl' },
    ]))
  })

  it('★★ claim：一键领取（callContext 无 accountId）时必须用**池条目 id**', async () => {
    /**
     * 审计实测：`jet-hub-rpc` 的 `callContext` 是模块级单例、**没有 accountId 字段**
     * （只有 balances 路径逐账号包一层）⇒ claim 那边 `entry.id` 是唯一有效来源。
     * 变异把 `entry?.id` 换成 `call?.accountId` ⇒ 恒 undefined ⇒ 退化成渠道池。
     */
    const credits = createProviderCredits()
    await credits.autoclaw.claim!(CN_CRED, entryOf('autoclaw', 'acc-cn'), callCtx(undefined)).catch(() => undefined)
    expect(picked.some(p => p.channel === 'autoclaw' && p.accountId === 'acc-cn'),
      'claim 必须按池条目 id 取账号池').toBe(true)
  })

  it('★★ expiry：两站折算各自绑对 channel（串站 ⇒ 折算恒 UNUSABLE）', async () => {
    const expiry = createProviderExpiry()
    await expiry.autoclaw.credentialExpiry(CN_CRED, { accountId: 'acc-cn' } as never).catch(() => undefined)
    await expiry.autoclawintl.credentialExpiry(INTL_CRED, { accountId: 'acc-intl' } as never).catch(() => undefined)
    expect(picked).toEqual(expect.arrayContaining([
      { channel: 'autoclaw', accountId: 'acc-cn' },
      { channel: 'autoclawintl', accountId: 'acc-intl' },
    ]))
    expect(picked.some(p => p.channel === 'autoclaw' && p.accountId === 'acc-intl'),
      '国内站条目不得拿到国际站的账号 id').toBe(false)
  })
})

describe('行为级：AutoclawAdapter 通过 CredentialPick.selection.accountId 隔离并发连接池与 401 重发', () => {
  it('★★ 并发请求与 401 续期重发严格使用各自 selection.accountId 对应的 fetcher，零串池', async () => {
    const usedByToken: Array<{ token: string; fetcherAccountId: string }> = []
    let releaseAccountAFirst!: () => void
    const accountAFirstGate = new Promise<void>((resolve) => { releaseAccountAFirst = resolve })
    let accountAFirstEntered!: () => void
    const accountAFirstStarted = new Promise<void>((resolve) => { accountAFirstEntered = resolve })
    let accountAAttempts = 0

    const sseOk = (text: string) => new Response(
      `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    )

    const adapter = new AutoclawAdapter({
      product: AUTOCLAW_INTL,
      resolveCredential: async (_modelId, sessionId, selection) => {
        if (sessionId === 'sess-a') {
          if (selection) selection.accountId = 'acc-a'
          return { access_token: 'tok-a-1', refresh_token: 'rt-a', expires_at: Date.now() + 3600_000 }
        }
        if (selection) selection.accountId = 'acc-b'
        return { access_token: 'tok-b-1', refresh_token: 'rt-b', expires_at: Date.now() + 3600_000 }
      },
      refresh: async (used) => ({
        access_token: `${used?.access_token ?? ''}-renewed`,
        refresh_token: used?.refresh_token ?? 'rt',
        expires_at: Date.now() + 3600_000,
      }),
      fetchFor: (accountId) => (async (_input, init) => {
        const headers = new Headers(init?.headers)
        const auth = headers.get('X-Authorization') ?? ''
        const token = auth.replace(/^Bearer\s+/i, '')
        usedByToken.push({ token, fetcherAccountId: accountId })
        if (token === 'tok-a-1') {
          accountAAttempts += 1
          accountAFirstEntered()
          await accountAFirstGate
          return new Response('{"error":"expired"}', { status: 401, headers: { 'content-type': 'application/json' } })
        }
        return sseOk(token)
      }) as typeof fetch,
    })

    const drain = async (sessionId: string): Promise<string> => {
      let out = ''
      for await (const chunk of adapter.stream({
        model: 'zai_auto',
        sessionId,
        messages: [{ role: 'user', content: 'hi' }],
      } as never)) {
        if (chunk.type === 'text-delta') out += chunk.text
      }
      return out
    }

    const reqA = drain('sess-a')
    await accountAFirstStarted
    const outB = await drain('sess-b')
    releaseAccountAFirst()
    const outA = await reqA

    expect(outB).toBe('tok-b-1')
    expect(outA).toBe('tok-a-1-renewed')
    expect(accountAAttempts).toBe(1)
    expect(usedByToken).toEqual([
      { token: 'tok-a-1', fetcherAccountId: 'acc-a' },
      { token: 'tok-b-1', fetcherAccountId: 'acc-b' },
      { token: 'tok-a-1-renewed', fetcherAccountId: 'acc-a' },
    ])
  })

  /**
   * ⚠️ 「续期没返回可用凭据 ⇒ 走 `resolveCredential` 兜底 ⇒ 它落到**固定 ref**（没回报
   * accountId）」这条窄路径（PR #321 正向审计建议）：重发必须用**渠道池**，
   * 不能 `?? accountId` 拿**原账号**的池去发默认 ref 的 token。
   * 修前（`retrySelection.accountId ?? accountId`）这条会记录 `acc-a`。
   */
  it('★★ 兜底到固定 ref（selection 无 accountId）时重发必须用渠道池，不得串回原账号', async () => {
    const usedFetcherIds: string[] = []
    const sseOk = () => new Response(
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    )
    let firstAttempt = true
    const adapter = new AutoclawAdapter({
      product: AUTOCLAW_INTL,
      // 首次选中 acc-a；401 之后 `refresh` 明确「没续成」，兜底 resolver 也不回报 id
      resolveCredential: async (_modelId, _sessionId, selection) => {
        const isFirst = firstAttempt
        firstAttempt = false
        if (isFirst && selection) selection.accountId = 'acc-a'
        return {
          access_token: isFirst ? 'tok-a' : 'tok-default-ref',
          refresh_token: 'rt',
          expires_at: Date.now() + 3600_000,
        }
      },
      refresh: async () => ({ access_token: '', refresh_token: 'rt', expires_at: 0 }),
      fetchFor: (accountId) => (async (_input, init) => {
        const auth = new Headers(init?.headers).get('X-Authorization') ?? ''
        usedFetcherIds.push(accountId)
        if (auth.includes('tok-a')) {
          return new Response('{"error":"expired"}', { status: 401, headers: { 'content-type': 'application/json' } })
        }
        return sseOk()
      }) as typeof fetch,
    })
    let out = ''
    for await (const chunk of adapter.stream({
      model: 'zai_auto',
      sessionId: 'sess-x',
      messages: [{ role: 'user', content: 'hi' }],
    } as never)) {
      if (chunk.type === 'text-delta') out += chunk.text
    }
    expect(out).toBe('ok')
    expect(usedFetcherIds, '首次用 acc-a；兜底那次必须是渠道池（空串）')
      .toEqual(['acc-a', ''])
  })

  /**
   * ⚠️ 对抗审计 M4：把 `probeCredential` / `loadRemoteMeta` 收到的 pick **存进实例字段**
   * （`this.lastMetaPick = pick`）就会跨调用共享 selection —— 这是并发串池的第二条路。
   *
   * 行为级很难构造（远端目录在同一实例里只会拉一次，第二次调用直接命中缓存），
   * 所以用结构判据：适配器里**不得**把 `selection` 赋给任何实例/模块级字段。
   */
  it('★★ 适配器不得把 `selection` 存进实例字段（M4：跨调用共享 pick）', () => {
    const adapterSrc = readFileSync(join(SRC_DIR, 'autoclaw-adapter.ts'), 'utf8')
    const offenders = [...adapterSrc.matchAll(/this\.[A-Za-z_][\w]*\s*=\s*(?:selection|retrySelection|pick)\b/g)]
      .map(m => m[0])
    expect(offenders, `selection 必须是按调用独立的对象：\n${offenders.join('\n')}`).toEqual([])
    // 也不许存进模块级变量（`let sharedPick` 之类）
    expect(adapterSrc).not.toMatch(/^(?:let|var)\s+\w*(?:selection|pick)\w*\s*=/m)
  })

  it('★ 远端目录拉取同样按 selection.accountId 取对应账号 fetcher', async () => {
    const metaFetchAccounts: string[] = []
    const adapter = new AutoclawAdapter({
      product: AUTOCLAW_INTL,
      resolveCredential: async (_modelId, _sessionId, selection) => {
        if (selection) selection.accountId = 'acc-meta'
        return { access_token: 'tok-meta', refresh_token: 'rt', expires_at: Date.now() + 3600_000 }
      },
      fetchFor: (accountId) => (async () => {
        metaFetchAccounts.push(accountId)
        return new Response(JSON.stringify({ code: 0, data: { models: [] } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }) as typeof fetch,
    })

    await adapter.resolveModel(AUTOCLAW_INTL.id, 'zai_auto')
    expect(metaFetchAccounts).toEqual(['acc-meta'])
  })
})

describe('源码级：apply()/RPC 的绑定点必须两站同源', () => {
  it('★★ fetchFor 的箭头体只允许 use 形参 accountId（进程级变量改名也绕不过）', () => {
    /**
     * 对抗审计 M1b：把守卫写成「不得出现 `activeAutoclawAccountId` 这个名字」时，
     * 变量**改名**（`lastAutoclawPool`）即绕过，而形态（闭包读进程级可变值）一模一样。
     * ⇒ 判据改成**结构**：箭头体里除了入参 `accountId` 不得出现任何其它标识符。
     */
    const fetchForBodies = [...indexSrc.matchAll(/fetchFor:\s*\(accountId\)\s*=>\s*([^\n]+)/g)]
      .map(m => m[1]!.trim().replace(/[,\s]+$/, ''))
    expect(fetchForBodies.length, '两站应各有一条 fetchFor').toBeGreaterThanOrEqual(2)
    const autoclawBodies = fetchForBodies.filter(body => /getChannelFetcher\(AUTOCLAW(?:_INTL)?\.id/.test(body))
    expect(autoclawBodies.length, '两站各一条').toBe(2)
    for (const body of autoclawBodies) {
      // 只许「channel 常量 + 入参 accountId」；出现任何别的标识符（闭包变量）即红
      expect(body, `fetchFor 体只能引用入参 accountId：${body}`)
        .toMatch(/^getChannelFetcher\(AUTOCLAW(?:_INTL)?\.id,\s*accountId\)$/)
    }
  })

  it('★★ 两站 adapter 的 product 与 fetchFor 必须成对绑定，且不再使用进程级 activeAutoclawAccountId', () => {
    const pairs = [...indexSrc.matchAll(
      /product:\s*(AUTOCLAW(?:_INTL)?),[\s\S]{0,160}?fetchFor:\s*\(accountId\)\s*=>\s*getChannelFetcher\((AUTOCLAW(?:_INTL)?)\.id,\s*accountId\)/g,
    )].map(m => [m[1], m[2]] as const)
    expect(pairs, '两站 adapter 的 product 与 fetchFor 必须成对出现').toEqual(expect.arrayContaining([
      ['AUTOCLAW', 'AUTOCLAW'],
      ['AUTOCLAW_INTL', 'AUTOCLAW_INTL'],
    ]))
    expect(pairs).not.toContainEqual(['AUTOCLAW', 'AUTOCLAW_INTL'])
    expect(pairs).not.toContainEqual(['AUTOCLAW_INTL', 'AUTOCLAW'])
    expect(indexSrc).not.toContain('activeAutoclawAccountId')
    expect(indexSrc).not.toContain('activeAutoclawIntlAccountId')
  })

  it('★★ 自愈腿必须走隔离池，不得回退裸 fetch', () => {
    // M8b：回退裸 fetch ⇒ 代理网络下自愈静默失败（账号 user_id 永远补不上）。
    expect(indexSrc).toContain('getChannelFetcher(AUTOCLAW.id, entry.id)')
    // 自愈腿所在函数里不得出现裸 fetch
    const selfHealBlock = indexSrc.slice(indexSrc.indexOf('getChannelFetcher(AUTOCLAW.id, entry.id)') - 4000,
      indexSrc.indexOf('getChannelFetcher(AUTOCLAW.id, entry.id)') + 4000)
    expect(selfHealBlock, '自愈腿不得回退 globalThis.fetch').not.toContain('globalThis.fetch')
  })

  it('★ 登录 RPC 四腿必须透传 accountId（否则账号级代理在登录期被降级）', () => {
    expect(rpcSrc, 'startLogin 必须带 accountId').toMatch(/startLogin\(\{[^}]*accountId: id/)
    expect(rpcSrc, 'verifyCredentialSite 必须带 id').toMatch(/verifyCredentialSite\([^)]*,\s*id\s*\)/)
  })

  it('★ provider-credits / provider-expiry 的两站条目必须**各自**引用本站常量', () => {
    // M9/M12：两站条目各写一次 getChannelFetcher(本站 id)。用「出现次数」判：各 ≥1。
    for (const [file, src] of [['provider-credits.ts', creditsSrc], ['provider-expiry.ts', expirySrc]] as const) {
      for (const ch of ['AUTOCLAW', 'AUTOCLAW_INTL']) {
        const re = new RegExp(`getChannelFetcher\\(\\s*${ch}\\.id`)
        if (!re.test(src)) {
          // provider-expiry 是经 aggregate-expiry 的 fetcher 形参透传，允许不直接出现
          if (file === 'provider-expiry.ts' && ch === 'AUTOCLAW_INTL') continue
          throw new Error(`${file} 缺少 getChannelFetcher(${ch}.id)`)
        }
      }
    }
  })
})
