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

describe('源码级：apply()/RPC 的绑定点必须两站同源', () => {
  it('★★ 国际站 adapter 的 fetchFor 必须绑 autoclawintl、currentAccountId 必须读国际站变量', () => {
    // M15：绑成国内站 ⇒ 国际站推理走强制直连（代理网络上全挂），260 条用例全绿。
    // 判据用「channel 与 currentAccountId **在同一段**里且互相匹配」，逐段匹配而不是全文包含。
    const pairs = [...indexSrc.matchAll(
      /fetchFor:\s*\(accountId\)\s*=>\s*getChannelFetcher\((AUTOCLAW(?:_INTL)?)\.id,\s*accountId\)[\s\S]{0,120}?currentAccountId:\s*\(\)\s*=>\s*(activeAutoclaw(?:Intl)?AccountId)/g,
    )].map(m => [m[1], m[2]] as const)
    expect(pairs, '两站 adapter 的 fetchFor 与 currentAccountId 必须成对出现').toEqual(expect.arrayContaining([
      ['AUTOCLAW', 'activeAutoclawAccountId'],
      ['AUTOCLAW_INTL', 'activeAutoclawIntlAccountId'],
    ]))
    // 交叉错配（国内 channel + 国际变量 / 反之）一律不允许
    expect(pairs).not.toContainEqual(['AUTOCLAW', 'activeAutoclawIntlAccountId'])
    expect(pairs).not.toContainEqual(['AUTOCLAW_INTL', 'activeAutoclawAccountId'])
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
