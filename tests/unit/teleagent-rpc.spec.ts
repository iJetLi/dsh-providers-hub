/**
 * TeleAgent（天翼 AI）`account.create` 入口行为测试：
 * 导入本机旧连接器登录、粘贴 token/deeplink、按 account_id 判重、失败清理。
 *
 * 用真实 `AccountPool` + 真实 `registerJetHubRpc`，只把凭据存储与上游 fetch 换成桩。
 */

import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AccountPool } from '../../src/account-pool.js'
import { JET_HUB_API_PATH, registerJetHubRpc } from '../../src/jet-hub-rpc.js'

interface Harness {
  pool: AccountPool
  credentials: Map<string, string>
  call: (method: string, payload: unknown) => Promise<{ ok: boolean; value?: unknown; error?: { code?: string; message?: string } }>
}

function makeToken(expSeconds: number = Math.floor(Date.now() / 1000) + 86_400): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
  const payload = Buffer.from(JSON.stringify({ exp: expSeconds, account_id: 'acc-123' })).toString('base64url')
  return `tenant:${header}.${payload}.signaturePartABC1234567890`
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function makeHarness(options: { failSet?: (ref: string) => boolean } = {}): Harness {
  let handler: ((req: Request) => Promise<Response>) | undefined
  const credentials = new Map<string, string>()
  const ctx = new Context() as never as Record<string, unknown>
  const provide = (ctx as { provide: (n: string, v: unknown) => void }).provide.bind(ctx)
  provide('credentials', {
    resolve: async (ref: unknown) => {
      const value = credentials.get(String(ref))
      return value === undefined ? undefined : { value, source: 'fake' }
    },
    describe: async () => ({ configured: true, writable: true }),
    set: async (ref: unknown, value: string) => {
      if (options.failSet?.(String(ref)) === true) throw new Error('磁盘只读（测试桩）')
      credentials.set(String(ref), value)
    },
    unset: async (ref: unknown) => { credentials.delete(String(ref)) },
  })
  provide('commands', { register: () => () => {}, definitions: [] })
  provide('llm', {
    registerConfigurableProviders: () => ({ replace() {} }),
    registerAdapter: () => ({ replace() {} }),
    listModels: async () => [],
  })
  const state: { value: unknown } = { value: undefined }
  provide('settings', {
    register() { return { get: () => state.value, replace: (v: unknown) => { state.value = v } } },
    describe() { return [] },
  })
  ctx.logger = { warn: () => {}, info: () => {}, error: () => {}, debug: () => {} }
  ctx.connection = {
    fetch: {
      register: (spec: { path: string; fetch: (req: Request) => Promise<Response> }) => {
        if (spec.path === JET_HUB_API_PATH) handler = spec.fetch
      },
    },
  }
  ctx.inject = (_d: string[], cb: (c: unknown) => void) => cb(ctx)

  const pool = new AccountPool(ctx as never)
  registerJetHubRpc(ctx as never, pool, {} as never, undefined)
  if (handler === undefined) throw new Error('handler 未注册')

  const call = async (method: string, payload: unknown) => {
    const response = await handler!(new Request('http://localhost/api/jet-hub', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request', rpcId: 'r1', method: 'jet-hub',
        payload: { method, payload },
      }),
    }))
    const body = await response.json() as { result: { ok: boolean; value?: unknown; error?: { code?: string; message?: string } } }
    return body.result
  }
  return { pool, credentials, call }
}

function stubUserInfo(accountId: string, nickname: string) {
  const fetchMock = vi.fn(async (input: unknown) => {
    const url = String(input)
    if (url.endsWith('/cowork/user_info')) {
      return jsonResponse({ code: 200, data: { accountId, nickname } })
    }
    throw new Error(`unexpected fetch: ${url}`)
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function storedTeleagentCredential(credentials: Map<string, string>): Record<string, unknown> {
  const entries = [...credentials.entries()].filter(([key]) => key.startsWith('TELEAGENT_ACCOUNT_'))
  expect(entries).toHaveLength(1)
  return JSON.parse(entries[0][1]) as Record<string, unknown>
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('TeleAgent account.create：导入本机旧连接器登录', () => {
  it('读取 TELEAGENT_ACCESS_TOKEN + 旧设备 id ref，落到新 TELEAGENT_ACCOUNT_*，不覆盖旧凭据', async () => {
    const h = makeHarness()
    const token = makeToken(1_801_014_513)
    const legacyValue = JSON.stringify({
      token,
      device_id: 'legacy-device',
      account_id: 'acc-legacy',
      nickname: '旧昵称',
    })
    h.credentials.set('TELEAGENT_ACCESS_TOKEN', legacyValue)
    h.credentials.set('TELEAGENT_INSTALL_ID', 'legacy-install')
    stubUserInfo('acc-legacy', '旧昵称')

    const result = await h.call('account.create', { provider: 'teleagent', mode: 'import-existing' })
    expect(result.ok, JSON.stringify(result.error)).toBe(true)
    const value = result.value as { accountId: string; loginUrl: string }
    expect(value.accountId).toMatch(/^teleagent-/)
    expect(value.loginUrl).toBe('')

    const entries = h.pool.listAccountsByProvider('teleagent')
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      id: value.accountId,
      provider: 'teleagent',
      nickname: '旧昵称',
      enabled: true,
      refreshable: false,
    })
    expect(entries[0].expiresAt).toBe(1_801_014_513_000)

    const stored = storedTeleagentCredential(h.credentials)
    expect(stored).toMatchObject({
      access_token: token,
      install_id: 'legacy-install',
      device_id: 'legacy-device',
      account_id: 'acc-legacy',
      nickname: '旧昵称',
      expires_at: 1_801_014_513_000,
    })
    // 旧 ref 原样保留（回滚能力）
    expect(h.credentials.get('TELEAGENT_ACCESS_TOKEN')).toBe(legacyValue)
    expect(h.credentials.get('TELEAGENT_INSTALL_ID')).toBe('legacy-install')
  })

  it('本机没有旧登录时报可读错误且不建账号', async () => {
    const h = makeHarness()
    const fetchMock = stubUserInfo('acc-x', 'X')
    const result = await h.call('account.create', { provider: 'teleagent', mode: 'import-existing' })
    expect(result.ok).toBe(false)
    expect(result.error?.message).toContain('没有在本机找到旧的 TeleAgent 登录')
    expect(h.pool.listAccountsByProvider('teleagent')).toHaveLength(0)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('旧凭据格式无法识别时报错且不建账号', async () => {
    const h = makeHarness()
    h.credentials.set('TELEAGENT_ACCESS_TOKEN', 'not-json-or-token')
    stubUserInfo('acc-x', 'X')
    const result = await h.call('account.create', { provider: 'teleagent', mode: 'import-existing' })
    expect(result.ok).toBe(false)
    expect(result.error?.message).toContain('无法识别')
    expect(h.pool.listAccountsByProvider('teleagent')).toHaveLength(0)
  })
})

describe('TeleAgent account.create：粘贴 token / 判重 / 失败清理', () => {
  it('粘贴 teleai-cowork:// 深链（URL 编码冒号）可导入并生成设备 id', async () => {
    const h = makeHarness()
    const token = makeToken()
    stubUserInfo('acc-paste', '粘贴用户')
    const result = await h.call('account.create', {
      provider: 'teleagent',
      mode: 'token',
      token: `teleai-cowork://auth?token=${encodeURIComponent(token)}`,
    })
    expect(result.ok, JSON.stringify(result.error)).toBe(true)
    const stored = storedTeleagentCredential(h.credentials)
    expect(stored.access_token).toBe(token)
    expect(stored.account_id).toBe('acc-paste')
    expect(stored.nickname).toBe('粘贴用户')
    expect(stored.install_id).toMatch(/^[0-9a-f-]{36}$/)
    expect(stored.device_id).toMatch(/^[0-9a-f]{12}$/)
    expect(h.credentials.has('TELEAGENT_ACCESS_TOKEN')).toBe(false)
  })

  it('同一 account_id 再次导入（新 token）只更新原卡片与原 ref，不新建重复卡', async () => {
    const h = makeHarness()
    const firstToken = makeToken()
    const secondToken = makeToken()
    stubUserInfo('acc-same', '第一次昵称')
    const first = await h.call('account.create', { provider: 'teleagent', mode: 'token', token: firstToken })
    expect(first.ok).toBe(true)
    const entriesAfterFirst = h.pool.listAccountsByProvider('teleagent')
    const firstId = entriesAfterFirst[0].id
    const firstRef = entriesAfterFirst[0].credentialRef
    expect(storedTeleagentCredential(h.credentials).access_token).toBe(firstToken)
    const firstInstallId = storedTeleagentCredential(h.credentials).install_id
    const firstDeviceId = storedTeleagentCredential(h.credentials).device_id

    stubUserInfo('acc-same', '第二次昵称')
    const second = await h.call('account.create', { provider: 'teleagent', mode: 'token', token: secondToken })
    expect(second.ok, JSON.stringify(second.error)).toBe(true)
    expect((second.value as { accountId: string }).accountId).toBe(firstId)
    const entries = h.pool.listAccountsByProvider('teleagent')
    expect(entries).toHaveLength(1)
    expect(entries[0].id).toBe(firstId)
    expect(entries[0].credentialRef).toBe(firstRef)
    expect(entries[0].nickname).toBe('第二次昵称')
    expect(storedTeleagentCredential(h.credentials).access_token).toBe(secondToken)
    /**
     * ⚠️⚠️ **重登（裸 token）必须沿用既有设备指纹**（GitHub #348 双审 P1，2026-12-30）：
     * `teleagent.ts` 模块头写明「install_id / device_id 一经生成不能更换，否则 40103/40104」。
     * 旧写法每次 `?? generateTeleagentInstallId()` ⇒ 重登就换一套指纹（还烧风控配额）。
     */
    expect(storedTeleagentCredential(h.credentials).install_id, 'install_id 不得因重登更换').toBe(firstInstallId)
    expect(storedTeleagentCredential(h.credentials).device_id, 'device_id 不得因重登更换').toBe(firstDeviceId)
  })

  it('粘贴授权 code：返回含下一步指引的可读错误，不发网络请求、不建账号', async () => {
    const h = makeHarness()
    const fetchMock = stubUserInfo('acc-x', 'X')
    const result = await h.call('account.create', {
      provider: 'teleagent',
      mode: 'token',
      token: 'https://agent.teleai.com.cn/superCowork/sapi/cowork/auth?code=ucc.ABC123',
    })
    expect(result.ok).toBe(false)
    expect(result.error?.message).toContain('不是登录 token')
    expect(result.error?.message).toContain('Location')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(h.pool.listAccountsByProvider('teleagent')).toHaveLength(0)
  })

  it('不支持的 mode 给出明确中文错误', async () => {
    const h = makeHarness()
    const fetchMock = stubUserInfo('acc-x', 'X')
    const result = await h.call('account.create', { provider: 'teleagent', mode: 'browser' })
    expect(result.ok).toBe(false)
    expect(result.error?.message).toContain('mode: "import-existing"')
    expect(result.error?.message).toContain('mode: "token"')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('user_info 校验失败（HTTP 401）时不建账号并提示重新登录', async () => {
    const h = makeHarness()
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ code: 401, msg: '登录已过期' }, 401)))
    const result = await h.call('account.create', { provider: 'teleagent', mode: 'token', token: makeToken() })
    expect(result.ok).toBe(false)
    expect(result.error?.message).toContain('HTTP 401')
    expect(result.error?.message).toContain('请重新登录官方 TeleAgent 客户端')
    expect(h.pool.listAccountsByProvider('teleagent')).toHaveLength(0)
  })

  it('凭据写入失败时撤回刚建的卡（不留幽灵卡）', async () => {
    const h = makeHarness({ failSet: (ref) => ref.startsWith('TELEAGENT_ACCOUNT_') })
    stubUserInfo('acc-fail', '写入失败用户')
    const result = await h.call('account.create', { provider: 'teleagent', mode: 'token', token: makeToken() })
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('store-failed')
    expect(result.error?.message).toContain('写入凭据库失败')
    expect(h.pool.listAccountsByProvider('teleagent')).toHaveLength(0)
  })
})
