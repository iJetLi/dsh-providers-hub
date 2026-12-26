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
const pcSrc = readFileSync(join(SRC_DIR, 'provider-credits.ts'), 'utf8')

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
    const blockMatch = aggSrc.match(/AGGREGATE_CHANNELS\s*:[\s\S]*?Object\.freeze\(\[([\s\S]*?)\]\)/)
    expect(blockMatch, '应定位到 AGGREGATE_CHANNELS 数组字面量').not.toBeNull()
    const block = blockMatch?.[1] ?? ''
    expect(block).toMatch(/['"]qwenwork['"]\s*,\s*['"]qwenworkintl['"]/)
  })
  it('createProviderCredits 表含两个 key 且实现每日签到 claim 与只读 fetchStatus 预检', () => {
    const credits = createProviderCredits({} as never)
    for (const id of ['qwenwork', 'qwenworkintl']) {
      expect(credits[id]).toBeDefined()
      expect(typeof credits[id].claim).toBe('function')
      expect(typeof credits[id].fetchStatus).toBe('function')
      expect(credits[id].precheckStatus).toBe(true)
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
    expect(indexSrc).toMatch(/new QwenworkAuth\([^)]*product:\s*QWENWORK\b/)
    expect(indexSrc).toMatch(/new QwenworkAuth\([^)]*product:\s*QWENWORKINTL\b/)
    expect(indexSrc).toMatch(/registerQwenworkLlm\(/)
  })
  it('auths 命名对象含 qwenwork 与 qwenworkintl 键', () => {
    const keys = Object.keys(jetHubAuthsCallKeys(indexSrc))
    expect(keys).toContain('qwenwork')
    expect(keys).toContain('qwenworkintl')
  })
  it('account.create 有千问分支，SELF_HEAL_REFRESHABLE_PROVIDERS 含两 id', () => {
    expect(rpcSrc).toMatch(/provider === QWENWORK\.id \|\| provider === QWENWORKINTL\.id/)
    const healMatch = rpcSrc.match(/const SELF_HEAL_REFRESHABLE_PROVIDERS[\s\S]*?\]\)/)
    expect(healMatch, '应定位到 SELF_HEAL_REFRESHABLE_PROVIDERS 定义').not.toBeNull()
    expect(healMatch?.[0] ?? '').toMatch(/QWENWORK\.id/)
    expect(healMatch?.[0] ?? '').toMatch(/QWENWORKINTL\.id/)
  })
})

describe('F1 index.ts 千问 getAccessToken 与 refresh 回调（行为级）', () => {
  it('getAccessToken 按池条目 credentialRef 取 T1（默认 ref 无凭据也能读到池 token；停用后回退默认 ref），refresh 按 forCredential 反查账号', async () => {
    const { Context } = await import('@deepseek-ai/cordis')
    const { credentialRef: mkRef } = await import('@deepseek-ai/dsh-credentials')
    const { apply } = await import('../../src/index.js')
    const { mkdtempSync, rmSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')

    const dirs: string[] = []
    class FakeCredentials {
      private store = new Map<string, string>()
      private key(ref: unknown): string { return typeof ref === 'string' ? ref : String((ref as { name?: string })?.name ?? ref) }
      async resolve(ref: unknown) {
        const value = this.store.get(this.key(ref))
        return value === undefined ? undefined : { value, source: 'fake' }
      }
      async describe(ref: unknown) {
        const configured = this.store.has(this.key(ref))
        return { configured, source: configured ? 'fake' : undefined, writable: true }
      }
      async set(ref: unknown, value: string) { this.store.set(this.key(ref), value) }
      async unset(ref: unknown) { this.store.delete(this.key(ref)) }
    }
    class FakeCommands { register(): () => void { return () => {} } }
    class FakeLlm {
      readonly adapterByProvider = new Map<string, unknown>()
      registerConfigurableProviders(): { replace: () => void } { return { replace: () => {} } }
      registerAdapter(providers: string[], adapter: unknown): { replace: () => void } {
        for (const provider of providers) this.adapterByProvider.set(provider, adapter)
        return { replace: () => {} }
      }
    }

    const mkToken = (label: string) => 'tok-' + label
    const mkCredJson = (token: string, site: 'cn' | 'intl') => JSON.stringify({
      access_token: token,
      refresh_token: 'rt-' + token,
      expires_at: Date.now() + 3600_000,
      client_id: 'client-test',
      redirect_uri: site === 'cn' ? QWENWORK.redirectUri : QWENWORKINTL.redirectUri,
      site,
    })

    const prevGatewayEnv = process.env.DSH_OPENAI_GATEWAY_ENABLED
      const prevStateDirEnv = process.env.DSH_JET_HUB_STATE_DIR
    process.env.DSH_OPENAI_GATEWAY_ENABLED = '0'
    try {
      for (const [product, refPrefix, site] of [
        [QWENWORK, 'QWENWORK_ACCOUNT', 'cn'],
        [QWENWORKINTL, 'QWENWORKINTL_ACCOUNT', 'intl'],
      ] as const) {
        const dir = mkdtempSync(join(tmpdir(), 'dsh-qwenwork-wiring-'))
        dirs.push(dir)
        process.env.DSH_JET_HUB_STATE_DIR = dir

        const ctx = new Context()
        const creds = new FakeCredentials()
        const fakeLlm = new FakeLlm()
        ctx.provide('credentials', creds as never)
        ctx.provide('commands', new FakeCommands() as never)
        ctx.provide('llm', fakeLlm as never)
        apply(ctx)

        const serviceName = product.id === 'qwenwork' ? 'qwenworkAuth' : 'qwenworkintlAuth'
        const auth = (ctx.get(serviceName, false) ?? (ctx as unknown as Record<string, unknown>)[serviceName]) as {
          refreshAccount: (...args: unknown[]) => Promise<unknown>
          refreshAccountCredential: (...args: unknown[]) => Promise<unknown>
        }
        expect(auth, 'qwenwork auth service 已注册').toBeDefined()

        const pool = (ctx.get('accountPool', false) ?? (ctx as unknown as Record<string, unknown>)['codearts-auth:accountPool']) as {
          addAccount(entry: Record<string, unknown>): Promise<void>
          updateAccount(id: string, patch: Record<string, unknown>): Promise<void>
          listAccountsByProvider(p: string): Array<{ id: string; enabled: boolean; credentialRef: string }>
        }
        expect(pool, 'accountPool 服务已注册').toBeDefined()

        const refA = `${refPrefix}_AAAA1111`
        const refB = `${refPrefix}_BBBB2222`
        const idA = `${product.id}-aaaa1111`
        const idB = `${product.id}-bbbb2222`
        await pool.addAccount({ id: idA, provider: product.id, nickname: 'A', enabled: true, credentialRef: refA, createdAt: 0, refreshable: true })
        await pool.addAccount({ id: idB, provider: product.id, nickname: 'B', enabled: true, credentialRef: refB, createdAt: 1, refreshable: true })
        await creds.set(mkRef(refA), mkCredJson(mkToken('A-' + product.id), site))
        await creds.set(mkRef(refB), mkCredJson(mkToken('B-' + product.id), site))

        const adapter = fakeLlm.adapterByProvider.get(product.id) as { options: Record<string, (...args: never[]) => unknown> }
        const opts = adapter.options
        expect(opts).toBeDefined()

        const t1FromPool = await (opts.getAccessToken as unknown as () => Promise<string>)()
        expect(t1FromPool, `${product.id} getAccessToken 应返回池内凭据 T1`).not.toBe('')
        expect([mkToken('A-' + product.id), mkToken('B-' + product.id)]).toContain(t1FromPool)

        const entries = pool.listAccountsByProvider(product.id)
        for (const e of entries) await pool.updateAccount(e.id, { enabled: false })
        await creds.set(mkRef(product.defaultCredentialRef), mkCredJson('default-t1-' + product.id, site))
        expect(await (opts.getAccessToken as unknown as () => Promise<string>)()).toBe('default-t1-' + product.id)

        await pool.updateAccount(idA, { enabled: true })
        await pool.updateAccount(idB, { enabled: true })

        const calls: Array<{ kind: string; args: unknown[] }> = []
        auth.refreshAccount = async (...args: unknown[]) => { calls.push({ kind: 'refreshAccount', args }); return undefined }
        auth.refreshAccountCredential = async (...args: unknown[]) => { calls.push({ kind: 'refreshAccountCredential', args }); return undefined }

        const credB = JSON.parse((await creds.resolve(mkRef(refB)))!.value) as { access_token: string; refresh_token: string }
        await (opts.refresh as unknown as (c?: unknown) => Promise<void>)(credB)
        expect(calls.length, 'refresh 应触发一次续期').toBe(1)
        expect(calls[0]?.kind).toBe('refreshAccount')
        expect(calls[0]?.args[0]).toBe(refB)
        expect(calls[0]?.args[2]).toBe(idB)
        expect(calls[0]?.args[3]).toBe(true)

        calls.length = 0
        await (opts.refresh as unknown as (c?: unknown) => Promise<void>)({ ...credB, access_token: 'no-match' })
        expect(calls.length, '找不到匹配 token 时绝不回退刷默认卡').toBe(0)

        calls.length = 0
        await (opts.refresh as unknown as (c?: unknown) => Promise<void>)()
        expect(calls.length, '无参手动刷新应刷默认 ref').toBe(1)
        expect(calls[0]?.args[0]).toBe(product.defaultCredentialRef)
      }
    } finally {
      if (prevGatewayEnv === undefined) delete process.env.DSH_OPENAI_GATEWAY_ENABLED
      else process.env.DSH_OPENAI_GATEWAY_ENABLED = prevGatewayEnv
      if (prevStateDirEnv === undefined) delete process.env.DSH_JET_HUB_STATE_DIR
      else process.env.DSH_JET_HUB_STATE_DIR = prevStateDirEnv
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
    }
  }, 60000)
})

describe('★ provider-credits.ts 千问双站开启只读预检', () => {
  it('qwenwork / qwenworkintl 条目均声明 fetchStatus 与 precheckStatus: true', () => {
    expect(pcSrc).toMatch(/\bqwenwork:\s*\{[\s\S]*?fetchStatus:\s*async[\s\S]*?precheckStatus:\s*true/)
    expect(pcSrc).toMatch(/\bqwenworkintl:\s*\{[\s\S]*?fetchStatus:\s*async[\s\S]*?precheckStatus:\s*true/)
  })
})

