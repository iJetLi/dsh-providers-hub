/**
 * 千问办公（qwenwork / qwenworkintl）接线守卫（Task 9B Step 6）。
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { descriptorOf, creditCapabilitiesOf } from '../../src/provider-registry.js'
import { providerOfAccountRef } from '../../src/jet-hub-store.js'
import { createProviderCredits } from '../../src/provider-credits.js'
import { createProviderOnboarding } from '../../src/provider-onboarding.js'
import { QWENWORK, QWENWORKINTL } from '../../src/qwenwork-product.js'
import { jetHubAuthsCallKeys } from '../helpers/jet-hub-auths.js'

const SRC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src')
const indexSrc = readFileSync(join(SRC_DIR, 'index.ts'), 'utf8')
const rpcSrc = readFileSync(join(SRC_DIR, 'jet-hub-rpc.ts'), 'utf8')
const aggSrc = readFileSync(join(SRC_DIR, 'aggregate-adapter.ts'), 'utf8')

describe('★ registry 声明', () => {
  for (const id of ['qwenwork', 'qwenworkintl']) {
    it(id + ' 在 PROVIDER_REGISTRY 且 channel:true', () => {
      const d = descriptorOf(id)
      expect(d).toBeDefined()
      expect(d?.channel).toBe(true)
      expect(d?.id).toMatch(/^[a-z]+$/)
    })
    it(id + ' 能力位：dailyCheckin=true、onboardingTasks 关闭、balance=true', () => {
      const d = descriptorOf(id)
      expect(d?.credits.dailyCheckin).toBe(true)
      expect(d?.credits.onboardingTasks).toBeFalsy()
      expect(d?.credits.balance).toBe(true)
      expect(creditCapabilitiesOf()[id]?.dailyCheckin).toBe(true)
    })
  }
})

describe('★ 账号 ref 前缀映射', () => {
  it('QWENWORK_ACCOUNT_X / QWENWORKINTL_ACCOUNT_X 映射回各自 provider', () => {
    expect(providerOfAccountRef('QWENWORK_ACCOUNT_ABCDEF')).toBe('qwenwork')
    expect(providerOfAccountRef('QWENWORKINTL_ACCOUNT_ABCDEF')).toBe('qwenworkintl')
  })
})

describe('★ 聚合通道与表项', () => {
  it('AGGREGATE_CHANNELS 含两个 id', () => {
    expect(aggSrc).toMatch(/'qwenwork'\s*,\s*'qwenworkintl'|"qwenwork"\s*,\s*"qwenworkintl"/)
  })
  it('createProviderCredits 表含两个 key 且实现每日签到 claim（跳过外部预检）', () => {
    const credits = createProviderCredits({} as never)
    for (const id of ['qwenwork', 'qwenworkintl']) {
      expect(credits[id]).toBeDefined()
      expect(typeof credits[id].claim).toBe('function')
      expect(credits[id].precheckStatus).toBe(false)
    }
  })
  it('createProviderOnboarding 表不含千问（新手任务已迁移每日签到域）', () => {
    const onboarding = createProviderOnboarding()
    expect(onboarding.qwenwork).toBeUndefined()
    expect(onboarding.qwenworkintl).toBeUndefined()
  })
})

describe('★ index.ts / jet-hub-rpc.ts 接线', () => {
  it('index.ts 注册 QwenworkAuth 与 registerQwenworkLlm 两站', () => {
    expect(indexSrc).toMatch(/new QwenworkAuth\(ctx, \{ product: QWENWORK \}\)/)
    expect(indexSrc).toMatch(/new QwenworkAuth\(ctx, \{ product: QWENWORKINTL \}\)/)
    expect(indexSrc).toMatch(/registerQwenworkLlm\(/)
  })
  it('auths 命名对象含 qwenwork 与 qwenworkintl 键', () => {
    const keys = Object.keys(jetHubAuthsCallKeys(indexSrc))
    expect(keys).toContain('qwenwork')
    expect(keys).toContain('qwenworkintl')
  })
  it('account.create 有千问分支，SELF_HEAL_REFRESHABLE_PROVIDERS 含两 id', () => {
    expect(rpcSrc).toMatch(/provider === QWENWORK\.id \|\| provider === QWENWORKINTL\.id/)
    expect(rpcSrc).toMatch(/SELF_HEAL_REFRESHABLE_PROVIDERS[\s\S]{0,600}QWENWORK\.id/)
  })
})
