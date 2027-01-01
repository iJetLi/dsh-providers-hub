/**
 * Task 5 千问 RPC 接线集成测试：account.create 三路径合并、login.poll 重定向、account.delete 墓碑。
 *
 * 使用真实 AccountPool + 真实 QwenworkAuth + 真实 registerJetHubRpc，仅 mock 上游 HTTP。
 */
import { Context } from '@deepseek-ai/cordis'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { AccountPool } from '../../src/account-pool.js'
import { JET_HUB_API_PATH, registerJetHubRpc } from '../../src/jet-hub-rpc.js'
import { QWENWORK } from '../../src/qwenwork-product.js'
import { QwenworkAuth } from '../../src/qwenwork-auth.js'
import type { QwenworkCredential } from '../../src/qwenwork.js'

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

class FakeCredentials {
  readonly store = new Map<string, string>()
  async resolve(ref: unknown): Promise<{ value: string; source: string } | undefined> {
    const key = String(ref)
    const value = this.store.get(key)
    return value === undefined ? undefined : { value, source: 'fake' }
  }
  async set(ref: unknown, value: string): Promise<void> {
    this.store.set(String(ref), value)
  }
  async unset(ref: unknown): Promise<void> {
    this.store.delete(String(ref))
  }
}

interface FlowStub {
  loginUrl: string
  result: Promise<QwenworkCredential>
  persisted: Promise<{ credential: QwenworkCredential; refName: string; accountId?: string }>
  close: ReturnType<typeof vi.fn>
  settle: (cred: QwenworkCredential) => void
  fail: (err: unknown) => void
  settlePersisted: (v: { credential: QwenworkCredential; refName: string; accountId?: string }) => void
}

interface Harness {
  ctx: Context
  pool: AccountPool
  creds: FakeCredentials
  auth: QwenworkAuth
  call: (method: string, payload?: unknown) => Promise<{ ok: boolean; value?: unknown; error?: { code?: string; message: string } }>
  flows: FlowStub[]
}

function makeCred(overrides: Partial<QwenworkCredential> = {}): QwenworkCredential {
  return {
    access_token: 'at-1',
    refresh_token: 'rt-1',
    expires_at: Date.now() + 3600_000,
    client_id: QWENWORK.clientId,
    redirect_uri: QWENWORK.redirectUri,
    site: 'cn',
    ...overrides,
  }
}

function setup(): Harness {
  const ctx = new Context()
  const creds = new FakeCredentials()
  ctx.provide('credentials', creds as never)
  ctx.logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never
  const pool = new AccountPool(ctx)
  const auth = new QwenworkAuth(ctx, {
    product: QWENWORK,
    store: {
      resolve: async (ref) => {
        const value = creds.store.get(String(ref))
        return value === undefined ? undefined : { value }
      },
      set: async (ref, value) => { creds.store.set(String(ref), value) },
      unset: async (ref) => { creds.store.delete(String(ref)) },
    },
    openBrowser: () => true,
  })

  // ⚠️ 零真实网络：默认把 globalThis.fetch 换成直接抛错的守卫桩（PAT 用例会再用
  //    vi.stubGlobal('fetch', ...) 覆盖成 mock 响应）；网页/删号用例不经过任何 HTTP。
  vi.stubGlobal('fetch', async (url: string | URL) => {
    throw new Error('unexpected real network in qwenwork-rpc-wiring test: ' + String(url))
  })

  const flows: FlowStub[] = []
  // ⚠️ 完全替换 startLogin，绝不调用真实 QwenworkAuth.startLogin（它会启动真实
  //    deviceToken/poll 轮询并对 gateway.qwenwork.cn 发起出站请求）。
  auth.startLogin = ((_options?: Parameters<typeof auth.startLogin>[0]) => {
    let settle!: (c: QwenworkCredential) => void
    let fail!: (e: unknown) => void
    const result = new Promise<QwenworkCredential>((res, rej) => { settle = res; fail = rej })
    result.catch(() => {})
    let settlePersisted!: (v: { credential: QwenworkCredential; refName: string; accountId?: string }) => void
    let failPersisted!: (e: unknown) => void
    const persisted = new Promise<{ credential: QwenworkCredential; refName: string; accountId?: string }>((res, rej) => {
      settlePersisted = res
      failPersisted = rej
    })
    persisted.catch(() => {})
    const close = vi.fn()
    const f: FlowStub = {
      loginUrl: 'https://login.example.test/qw',
      result,
      persisted,
      close,
      settle: (cred) => {
        settle(cred)
        settlePersisted({ credential: cred, refName: _options?.refName ?? '', ...(_options?.accountId !== undefined ? { accountId: _options.accountId } : {}) })
      },
      fail: (err) => {
        fail(err)
        failPersisted(err)
      },
      settlePersisted,
    }
    flows.push(f)
    return { loginUrl: f.loginUrl, close, result, persisted }
  }) as typeof auth.startLogin

  let handler: ((req: Request) => Promise<Response>) | undefined
  const rpcCtx = {
    get: (key: string) => {
      if (key === 'connection') {
        return {
          fetch: {
            register: (config: { path: string; fetch: typeof handler }) => {
              if (config.path === JET_HUB_API_PATH) handler = config.fetch
            },
          },
        }
      }
      if (key === 'credentials') return ctx.get('credentials')
      if (key === 'llm') return { listModels: async () => [], resolveModelInfo: async () => ({}) }
      return undefined
    },
    credentials: ctx.get('credentials'),
    inject: (_deps: string[], cb: (c: unknown) => void) => { cb(rpcCtx) },
    logger: { warn: () => {}, info: () => {}, debug: () => {} },
    emit: () => {},
  }
  registerJetHubRpc(rpcCtx as never, pool, { qwenwork: auth, qwenworkintl: auth } as never, undefined)
  const h = handler
  if (!h) throw new Error('RPC handler 未注册')
  const call = async (method: string, payload?: unknown) => {
    const res = await h(new Request('http://localhost/api/jet-hub', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: 'r1', method: 'jet-hub', payload: { method, payload } }),
    }))
    return (await res.json() as { result: { ok: boolean; value?: unknown; error?: { code?: string; message: string } } }).result
  }
  return { ctx, pool, creds, auth, call, flows }
}

let isolatedHome: string | undefined
let previousHome: string | undefined

beforeAll(() => {
  previousHome = process.env['DSH_JET_HUB_STATE_DIR']
  isolatedHome = mkdtempSync(join(tmpdir(), 'dsh-qw-rpc-wiring-'))
  process.env['DSH_JET_HUB_STATE_DIR'] = isolatedHome
})

afterEach(() => {
  vi.unstubAllGlobals()
})

afterAll(() => {
  if (previousHome === undefined) delete process.env['DSH_JET_HUB_STATE_DIR']
  else process.env['DSH_JET_HUB_STATE_DIR'] = previousHome
  if (isolatedHome !== undefined) rmSync(isolatedHome, { recursive: true, force: true })
})

describe('★ 千问 account.create / login.poll / account.delete 接线', () => {
  it('account.create PAT 路径同身份重复登录只保留一张卡且返回相同 accountId', async () => {
    const { pool, creds, call } = setup()
    let n = 0
    vi.stubGlobal('fetch', async (url: string | URL) => {
      if (String(url).includes('/api/v1/jobToken/exchange')) {
        n += 1
        return jsonRes({ token: 'at-' + n, refresh_token: 'rt-' + n, expires_in: 3600, user_id: 'u-same', user_name: '同一人' })
      }
      return jsonRes({}, 404)
    })

    const first = await call('account.create', { provider: 'qwenwork', mode: 'pat', pat: 'pat-a' })
    expect(first.ok).toBe(true)
    const firstId = (first.value as { accountId: string }).accountId
    expect(pool.listAccountsByProvider('qwenwork')).toHaveLength(1)

    const second = await call('account.create', { provider: 'qwenwork', mode: 'pat', pat: 'pat-b' })
    expect(second.ok).toBe(true)
    const secondId = (second.value as { accountId: string }).accountId
    expect(secondId).toBe(firstId)
    expect(pool.listAccountsByProvider('qwenwork')).toHaveLength(1)
    const stored = JSON.parse(creds.store.get(pool.findAccount(firstId)!.credentialRef)!) as QwenworkCredential
    expect(stored.access_token).toBe('at-2')
  })

  it('account.create 网页路径合并到已有卡时清理孤儿占位卡，login.poll 对占位 id 返回 done:true success:true', async () => {
    const { pool, creds, call, flows } = setup()
    const oldRef = 'QWENWORK_ACCOUNT_OLDCARD'
    await creds.set(oldRef, JSON.stringify(makeCred({ user_id: 'u-1', access_token: 'at-old' })))
    await pool.addAccount({
      id: 'old-card', provider: 'qwenwork', nickname: '旧卡', enabled: true,
      credentialRef: oldRef, createdAt: Date.now(), refreshable: true,
    })

    const created = await call('account.create', { provider: 'qwenwork', mode: 'browser' })
    expect(created.ok).toBe(true)
    const placeholderId = (created.value as { accountId: string }).accountId
    expect(flows).toHaveLength(1)
    // 合并到已有卡：后台 persisted 兑现已有卡 id / 旧卡 ref
    flows[0]!.settlePersisted({ credential: makeCred({ user_id: 'u-1', access_token: 'at-new' }), refName: oldRef, accountId: 'old-card' })
    await vi.waitFor(() => { expect(pool.findAccount(placeholderId)).toBeUndefined() })
    expect(pool.findAccount('old-card')).toBeDefined()
    expect(creds.store.has(oldRef)).toBe(true)
    const poll = await call('login.poll', { accountId: placeholderId })
    expect(poll.ok).toBe(true)
    expect(poll.value).toMatchObject({ done: true, success: true })
  })

  it('account.delete 删除千问卡触发 invalidateRef 清凭据且迟到的旧代次落库被拒绝', async () => {
    const { pool, creds, auth, call } = setup()
    const ref = 'QWENWORK_ACCOUNT_DEL1'
    await creds.set(ref, JSON.stringify(makeCred({ user_id: 'u-del', access_token: 'at-del' })))
    await pool.addAccount({
      id: 'qwen-del', provider: 'qwenwork', nickname: '待删', enabled: true,
      credentialRef: ref, createdAt: Date.now(), refreshable: true,
    })
    // 记录删除前代次（0）
    const oldGen = 0
    const del = await call('account.delete', { accountId: 'qwen-del' })
    expect(del.ok).toBe(true)
    expect(pool.findAccount('qwen-del')).toBeUndefined()
    expect(creds.store.has(ref)).toBe(false)

    // 删除后旧代次迟到落库必须被拒绝，且不写回、不复活池条目
    await expect(
      auth.saveLoginCredential(makeCred({ access_token: 'at-late', user_id: 'u-del' }), { refName: ref, expectedGeneration: oldGen }),
    ).rejects.toThrow()
    expect(creds.store.has(ref)).toBe(false)
    expect(pool.findAccount('qwen-del')).toBeUndefined()
  })

  it('E-L4/E-L5: qwenworkMode 未知或死别名（local-browser/desktop/magpie-import/bogus）且无 PAT 时统一回落 web', async () => {
    for (const badMode of ['local-browser', 'desktop', 'magpie-import', 'bogus']) {
      const { call, flows, auth } = setup()
      const localSpy = vi.spyOn(auth, 'importDesktopLogin')
      const res = await call('account.create', { provider: 'qwenwork', qwenworkMode: badMode })
      expect(res.ok).toBe(true)
      // 走网页授权分支：启动 startLogin（flows 增加 1），绝不进 importDesktopLogin（local）
      expect(flows, badMode + ' 应走网页授权 startLogin').toHaveLength(1)
      expect(localSpy).not.toHaveBeenCalled()
      expect(res.value).toHaveProperty('browserOpened')
      localSpy.mockRestore()
    }
  })

  it('E-L4: 标准 local 走 importDesktopLogin，pat 或显式 patValue 优先走 PAT', async () => {
    const { call, flows, auth } = setup()
    vi.spyOn(auth, 'importDesktopLogin').mockResolvedValue(makeCred({ user_id: 'u-local-std' }))
    const localRes = await call('account.create', { provider: 'qwenwork', qwenworkMode: 'local' })
    expect(localRes.ok).toBe(true)
    expect(auth.importDesktopLogin).toHaveBeenCalledTimes(1)
    expect(flows).toHaveLength(0)

    const patRes = await call('account.create', { provider: 'qwenwork', qwenworkMode: 'local', pat: 'pat-override-1' })
    expect(patRes.ok).toBe(false) // mock fetch 抛错 ⇒ 证明进入了 loginWithPat 而非 local
    expect(auth.importDesktopLogin).toHaveBeenCalledTimes(1)
    expect(flows).toHaveLength(0)
  })
})
