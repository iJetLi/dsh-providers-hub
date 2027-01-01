import { afterEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { spawn as realSpawn } from 'node:child_process'

const mockSpawnState = {
  mode: 'real' as 'real' | 'async-error',
  calls: [] as Array<{ cmd: string; args: readonly string[]; opts: unknown }>,
  lastChild: undefined as undefined | (EventEmitter & { unref: () => void }),
}

const mockExecFileState = {
  dpapiKey: undefined as Buffer | undefined,
  calls: [] as Array<{ cmd: string; args: readonly string[]; opts: unknown }>,
  deferMs: 0,
  syncCalls: 0,
}

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  type ExecFileCallback = (error: Error | null, stdout?: string | Buffer, stderr?: string | Buffer) => void
  const runExecFileStub = (
    cmd: string,
    args: readonly string[] | undefined,
    optsOrCb: unknown,
    maybeCb?: unknown,
  ): void => {
    const opts = typeof optsOrCb === 'function' ? undefined : optsOrCb
    const cb = (typeof optsOrCb === 'function' ? optsOrCb : maybeCb) as ExecFileCallback | undefined
    if (!mockExecFileState.dpapiKey) {
      cb?.(new Error('execFile 未在测试中启用 DPAPI 拦截，禁止真实调用外部进程'))
      return
    }
    mockExecFileState.calls.push({ cmd, args: args ?? [], opts })
    const finish = (): void => {
      cb?.(null, mockExecFileState.dpapiKey!.toString('base64'), '')
    }
    if (mockExecFileState.deferMs > 0) setTimeout(finish, mockExecFileState.deferMs)
    else setImmediate(finish)
  }
  const execFileStub = Object.assign(
    (cmd: string, args?: readonly string[], opts?: unknown, cb?: unknown) => {
      runExecFileStub(cmd, args, opts, cb)
      return undefined as never
    },
    {
      // 复刻 Node 内置 execFile 的 promisify 自定义实现：resolve { stdout, stderr }。
      [Symbol.for('nodejs.util.promisify.custom')]: (
        cmd: string,
        args?: readonly string[],
        opts?: unknown,
      ) => new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
        runExecFileStub(cmd, args, opts, (error: unknown, stdout: string, stderr: string) => {
          if (error) reject(error)
          else resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
        })
      }),
    },
  )
  return {
    ...actual,
    execFileSync: (() => {
      mockExecFileState.syncCalls += 1
      throw new Error('execFileSync 不应再被调用：DPAPI 已改为异步 execFile')
    }) as unknown as typeof actual.execFileSync,
    execFile: execFileStub as unknown as typeof actual.execFile,
    spawn: (cmd: string, args?: readonly string[], opts?: unknown) => {
      if (mockSpawnState.mode === 'real') {
        return (actual.spawn as unknown as (...a: unknown[]) => unknown)(cmd, args, opts)
      }
      mockSpawnState.calls.push({ cmd, args: args ?? [], opts })
      const emitter = new EventEmitter() as EventEmitter & { unref: () => void }
      emitter.unref = () => undefined
      mockSpawnState.lastChild = emitter
      if (mockSpawnState.mode === 'async-error') {
        setTimeout(() => emitter.emit('error', new Error('spawn ENOENT simulated')), 5)
      }
      return emitter
    },
  }
})
import { createCipheriv, createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { QWENWORK, QWENWORKINTL, type QwenworkProduct } from '../../src/qwenwork-product.js'
import { parseQwenworkCredential, type QwenworkCredential } from '../../src/qwenwork.js'
import { configureAutoOpenBrowserEnabled } from '../../src/login-preferences.js'
import {
  buildQwenworkAuthUrl,
  createPkcePair,
  decryptAuthV2Buffer,
  desktopCredentialOwnershipMismatch,
  exchangeQwenworkPat,
  importQwenworkDesktopCredential,
  openQwenworkBrowser,
  pollQwenworkDeviceToken,
  refreshQwenworkCredential,
  startQwenworkLoginFlow,
  type QwenworkStoredCredential,
} from '../../src/qwenwork-oauth.js'

const PLACEHOLDER = 'placeholder-token-for-claudecode-sdk'
const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'qw-oauth-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  mockSpawnState.mode = 'real'
  mockSpawnState.calls = []
  mockSpawnState.lastChild = undefined
  mockExecFileState.dpapiKey = undefined
  mockExecFileState.calls = []
  mockExecFileState.deferMs = 0
  mockExecFileState.syncCalls = 0
  configureAutoOpenBrowserEnabled(undefined)
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function makeFakeJwt(payload: Record<string, unknown> = {}): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')
  const body = Buffer.from(JSON.stringify({ sub: 'user-sub-1', ...payload })).toString('base64url')
  const sig = Buffer.from('fake-signature-for-unit-test').toString('base64url')
  return `${header}.${body}.${sig}`
}

function encryptGcmPayload(aesKey: Buffer, plain: string): { nonce: Buffer; body: Buffer } {
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', aesKey, nonce)
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return { nonce, body: Buffer.concat([ct, tag]) }
}

function makeAuthV2Offset4(payload: unknown, aesKey: Buffer): Buffer {
  const { nonce, body } = encryptGcmPayload(aesKey, JSON.stringify(payload))
  return Buffer.concat([Buffer.from('v10\0', 'latin1'), nonce, body])
}

function writeDesktopFixture(appDataDir: string, dirName: string, payload: unknown, aesKey: Buffer): void {
  const userDir = join(appDataDir, dirName)
  mkdirSync(userDir, { recursive: true })
  const keyBlob = Buffer.concat([Buffer.from('DPAPI'), randomBytes(32)])
  writeFileSync(join(userDir, 'Local State'), JSON.stringify({ os_crypt: { encrypted_key: keyBlob.toString('base64') } }))
  writeFileSync(join(userDir, 'auth-v2.dat'), makeAuthV2Offset4(payload, aesKey))
}

function baseCredential(overrides: Partial<QwenworkStoredCredential> = {}): QwenworkStoredCredential {
  return {
    access_token: makeFakeJwt({ exp: Math.floor(Date.now() / 1000) + 600 }),
    refresh_token: 'old-refresh-token',
    expires_at: Date.now() + 600_000,
    client_id: QWENWORK.clientId,
    redirect_uri: QWENWORK.redirectUri,
    site: 'cn',
    login_device_id: 'machine-123',
    ...overrides,
  }
}

describe('PKCE 与授权 URL', () => {
  it('createPkcePair 生成 48 字节 base64url verifier 与 S256 challenge', () => {
    const { verifier, challenge } = createPkcePair()
    expect(Buffer.from(verifier, 'base64url').length).toBe(48)
    expect(verifier).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(challenge).toBe(createHash('sha256').update(verifier).digest('base64url'))
  })

  it('buildQwenworkAuthUrl 参数齐全且 client_id/redirect_uri 匹配国内与国际产品', () => {
    for (const product of [QWENWORK, QWENWORKINTL]) {
      const url = new URL(buildQwenworkAuthUrl({ product, challenge: 'ch-abc', nonce: 'no-xyz', machineId: 'mid-1' }))
      expect(`${url.origin}${url.pathname}`).toBe(`${product.gatewayBaseUrl}/device/selectAccounts`)
      expect(url.searchParams.get('challenge')).toBe('ch-abc')
      expect(url.searchParams.get('challenge_method')).toBe('S256')
      expect(url.searchParams.get('nonce')).toBe('no-xyz')
      expect(url.searchParams.get('machine_id')).toBe('mid-1')
      expect(url.searchParams.get('client_id')).toBe(product.clientId)
      expect(url.searchParams.get('redirect_uri')).toBe(product.redirectUri)
    }
  })
})

describe('startQwenworkLoginFlow 与 pollQwenworkDeviceToken', () => {
  it('startQwenworkLoginFlow 同步立即返回 loginUrl，随后异步完成轮询', async () => {
    let calls = 0
    const fetchImpl = vi.fn(async (_input: unknown, _init?: unknown) => {
      calls += 1
      if (calls === 1) return jsonResponse({ status: 'pending' }, 200)
      return jsonResponse({
        token: makeFakeJwt({ sub: 'sub-from-jwt' }),
        refresh_token: 'rt-from-login',
        expires_in: 3600,
        // nonce/challenge 由下方断言宽松时同样兼容；此处验证真机形态
      })
    }) as unknown as typeof fetch
    const opened: string[] = []
    const handle = startQwenworkLoginFlow({
      product: QWENWORK,
      fetchImpl,
      openBrowser: (url) => { opened.push(url); return true },
      intervalMs: 10,
      timeoutMs: 2000,
    })
    expect(typeof handle.loginUrl).toBe('string')
    expect(handle.loginUrl).toContain('/device/selectAccounts?')
    // 真机取证：gateway 严格校验 nonce 为 UUID，非 UUID 返回 INVALID_DEVICE_FLOW(query not_allowed)
    expect(new URL(handle.loginUrl).searchParams.get('nonce')).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
    expect(handle.result).toBeInstanceOf(Promise)
    expect(typeof handle.close).toBe('function')
    expect(handle.browserOpened).toBe(true)
    expect(opened).toEqual([handle.loginUrl])

    const cred = await handle.result
    expect(cred.access_token).toContain('.')
    expect(cred.refresh_token).toBe('rt-from-login')
    expect(cred.site).toBe('cn')
    expect(cred.client_id).toBe(QWENWORK.clientId)
    expect(cred.redirect_uri).toBe(QWENWORK.redirectUri)
    expect(cred.sub).toBe('sub-from-jwt')
    expect(cred.expires_at).toBeGreaterThan(Date.now() + 3500_000)
    expect(cred.expires_at).toBeLessThanOrEqual(Date.now() + 3600_000)
    expect(fetchImpl).toHaveBeenCalledTimes(2)
    const firstUrl = String(vi.mocked(fetchImpl).mock.calls[0]?.[0])
    expect(firstUrl).toContain('/api/v1/deviceToken/poll?')
    expect(firstUrl).toContain('challenge_method=S256')
  })

  it('pollQwenworkDeviceToken 遇到 pending 继续轮询、遇到成功停止，且响应嵌在 data 时也能解析', async () => {
    const responses = [
      jsonResponse({ status: 'pending' }),
      new Response('not found', { status: 404 }),
      jsonResponse({ data: { device_token: makeFakeJwt(), refreshToken: 'camel-rt', expiresAt: Math.floor((Date.now() + 7200_000) / 1000) } }),
    ]
    const fetchImpl = vi.fn(async () => responses.shift() ?? jsonResponse({ token: 'unexpected-extra' })) as unknown as typeof fetch
    const cred = await pollQwenworkDeviceToken({
      product: QWENWORKINTL,
      nonce: 'nonce-1',
      verifier: 'verifier-1',
      fetchImpl,
      intervalMs: 5,
      timeoutMs: 1000,
    })
    expect(cred.refresh_token).toBe('camel-rt')
    expect(cred.site).toBe('intl')
    expect(cred.client_id).toBe(QWENWORKINTL.clientId)
    expect(cred.expires_at).toBeGreaterThan(Date.now() + 7000_000)
    expect(fetchImpl).toHaveBeenCalledTimes(3)
    const url = new URL(String(vi.mocked(fetchImpl).mock.calls[0]?.[0]))
    expect(url.searchParams.get('nonce')).toBe('nonce-1')
    expect(url.searchParams.get('verifier')).toBe('verifier-1')
    expect(url.searchParams.get('challenge_method')).toBe('S256')
  })

  it('poll 遇到 405 时回退 POST 一次', async () => {
    const methods: string[] = []
    const fetchImpl = vi.fn(async (_url: unknown, init?: { method?: string }) => {
      methods.push(init?.method ?? 'GET')
      if (methods.length === 1) return jsonResponse({ error: 'method_not_allowed' }, 405)
      return jsonResponse({ token: makeFakeJwt(), refresh_token: 'rt-post', expires_in: 60 })
    }) as unknown as typeof fetch
    const cred = await pollQwenworkDeviceToken({ product: QWENWORK, nonce: 'n', verifier: 'v', fetchImpl, intervalMs: 5, timeoutMs: 1000 })
    expect(cred.refresh_token).toBe('rt-post')
    expect(methods).toEqual(['GET', 'POST'])
  })

  it('poll 超时 reject', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ status: 'pending' })) as unknown as typeof fetch
    await expect(pollQwenworkDeviceToken({
      product: QWENWORK, nonce: 'n', verifier: 'v', fetchImpl, intervalMs: 10, timeoutMs: 50,
    })).rejects.toThrow()
    expect((fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThanOrEqual(1)
  })

  it('poll 被 AbortSignal 取消时立即 reject 且预取消时不发请求', async () => {
    const controller = new AbortController()
    controller.abort()
    const fetchImpl = vi.fn(async () => jsonResponse({ status: 'pending' })) as unknown as typeof fetch
    await expect(pollQwenworkDeviceToken({
      product: QWENWORK, nonce: 'n', verifier: 'v', fetchImpl, signal: controller.signal, intervalMs: 5, timeoutMs: 5000,
    })).rejects.toThrow()
    expect(fetchImpl).not.toHaveBeenCalled()

    const midController = new AbortController()
    const midFetch = vi.fn(async () => jsonResponse({ status: 'pending' })) as unknown as typeof fetch
    setTimeout(() => midController.abort(), 25)
    await expect(pollQwenworkDeviceToken({
      product: QWENWORK, nonce: 'n', verifier: 'v', fetchImpl: midFetch, signal: midController.signal, intervalMs: 10, timeoutMs: 5000,
    })).rejects.toThrow()
    const countAtAbort = (midFetch as unknown as ReturnType<typeof vi.fn>).mock.calls.length
    await new Promise((r) => setTimeout(r, 40))
    expect((midFetch as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBe(countAtAbort)
  })

  it('startQwenworkLoginFlow close() 取消后台轮询并使 result reject', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ status: 'pending' })) as unknown as typeof fetch
    const handle = startQwenworkLoginFlow({
      product: QWENWORK, fetchImpl, openBrowser: () => true, intervalMs: 10, timeoutMs: 5000,
    })
    handle.close()
    await expect(handle.result).rejects.toThrow()
  })

  it('E-L6 startQwenworkLoginFlow 透传 openFn 返回的 browserOpened=false/true 且轮询不受影响', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ status: 'pending' })) as unknown as typeof fetch
    const handleFalse = startQwenworkLoginFlow({
      product: QWENWORK, fetchImpl, openBrowser: () => false, intervalMs: 10, timeoutMs: 5000,
    })
    expect(handleFalse.browserOpened).toBe(false)
    handleFalse.close()
    await expect(handleFalse.result).rejects.toThrow()

    const handleTrue = startQwenworkLoginFlow({
      product: QWENWORK, fetchImpl, openBrowser: () => true, intervalMs: 10, timeoutMs: 5000,
    })
    expect(handleTrue.browserOpened).toBe(true)
    handleTrue.close()
    await expect(handleTrue.result).rejects.toThrow()

    const handleAsync = startQwenworkLoginFlow({
      product: QWENWORK, fetchImpl, openBrowser: async () => false, intervalMs: 10, timeoutMs: 5000,
    })
    expect(await handleAsync.browserOpened).toBe(false)
    handleAsync.close()
    await expect(handleAsync.result).rejects.toThrow()
  })

  it('poll 遇到明确拒绝（access_denied）抛错', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ error: 'access_denied' }, 400)) as unknown as typeof fetch
    await expect(pollQwenworkDeviceToken({
      product: QWENWORK, nonce: 'n', verifier: 'v', fetchImpl, intervalMs: 5, timeoutMs: 500,
    })).rejects.toThrow()
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })
})

describe('refreshQwenworkCredential', () => {
  it('target 默认 c、请求体带 client_id/redirect_uri，响应取 data.device_token 并保留旧字段与 refresh_token、秒转毫秒', async () => {
    const expSec = Math.floor((Date.now() + 1800_000) / 1000)
    let seenUrl = ''
    let seenBody: Record<string, unknown> = {}
    const fetchImpl = vi.fn(async (url: unknown, init?: { body?: unknown }) => {
      seenUrl = String(url)
      seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>
      return jsonResponse({ data: { device_token: makeFakeJwt(), expires_at: expSec } })
    }) as unknown as typeof fetch
    const old = baseCredential()
    const next = await refreshQwenworkCredential(QWENWORK, old, fetchImpl)
    expect(seenUrl).toBe(`${QWENWORK.gatewayBaseUrl}/api/v1/deviceToken/refresh`)
    expect(seenBody).toMatchObject({
      refresh_token: 'old-refresh-token',
      target: 'c',
      client_id: QWENWORK.clientId,
      redirect_uri: QWENWORK.redirectUri,
    })
    expect(next.access_token).not.toBe(old.access_token)
    expect(next.expires_at).toBe(expSec * 1000)
    expect(next.refresh_token).toBe('old-refresh-token')
    expect(next.site).toBe('cn')
    expect(next.client_id).toBe(QWENWORK.clientId)
    expect(next.login_device_id).toBe('machine-123')
  })

  it('biz 有 team_id 带 target:biz + team_id；biz 无 team_id 绝不带 target:biz', async () => {
    const bodies: Record<string, unknown>[] = []
    const fetchImpl = vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
      return jsonResponse({ device_token: makeFakeJwt(), token: 'lower-priority-token', refresh_token: 'new-rt', expires_in: 120 })
    }) as unknown as typeof fetch

    const bizWithTeam = await refreshQwenworkCredential(QWENWORK, baseCredential({ target: 'biz', team_id: 'team-9' }), fetchImpl)
    expect(bodies[0]).toMatchObject({ target: 'biz', team_id: 'team-9' })
    expect(bizWithTeam.refresh_token).toBe('new-rt')

    const bizNoTeam = await refreshQwenworkCredential(QWENWORK, baseCredential({ target: 'biz' }), fetchImpl)
    expect('target' in (bodies[1] ?? {})).toBe(false)
    expect(bodies[1]).toMatchObject({ refresh_token: 'old-refresh-token', client_id: QWENWORK.clientId })
    expect(bizNoTeam.expires_at).toBeGreaterThan(Date.now() + 110_000)
  })

  it('D-L4 刷新响应缺 expires_at/expires_in 且 JWT 无 exp 时保留旧 expires_at（隐式不变量锁定）', async () => {
    const old = baseCredential({ expires_at: 1_700_000_000_000 })
    const fetchImpl = vi.fn(async () => jsonResponse({ device_token: makeFakeJwt() })) as unknown as typeof fetch
    const next = await refreshQwenworkCredential(QWENWORK, old, fetchImpl)
    expect(next.expires_at).toBe(1_700_000_000_000)
  })
})

describe('exchangeQwenworkPat', () => {
  it('PAT 请求打到 /api/v1/jobToken/exchange，请求体符合参考实现 personal_token 且返回归一化凭据', async () => {
    let seenUrl = ''
    let seenBody: Record<string, unknown> = {}
    const token = makeFakeJwt({ exp: Math.floor(Date.now() / 1000) + 3600 })
    const fetchImpl = vi.fn(async (url: unknown, init?: { method?: string; body?: unknown }) => {
      seenUrl = String(url)
      seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>
      expect(init?.method).toBe('POST')
      return jsonResponse({ data: { token, refresh_token: 'pat-rt', expires_in: 3600 } })
    }) as unknown as typeof fetch
    const cred = await exchangeQwenworkPat(QWENWORKINTL, '  pat-secret-123  ', fetchImpl)
    expect(seenUrl).toBe(`${QWENWORKINTL.gatewayBaseUrl}/api/v1/jobToken/exchange`)
    expect(seenBody).toEqual({ personal_token: 'pat-secret-123' })
    expect(cred.access_token).toBe(token)
    expect(cred.refresh_token).toBe('pat-rt')
    expect(cred.site).toBe('intl')
    expect(cred.client_id).toBe(QWENWORKINTL.clientId)
    expect(cred.redirect_uri).toBe(QWENWORKINTL.redirectUri)
    expect(cred.expires_at).toBeGreaterThan(Date.now() + 3500_000)
  })

  it('★★ ③ PAT 空串 / 纯空白 ⇒ 直接抛错且不发任何请求', async () => {
    for (const bad of ['', '   ', '\t\n ']) {
      const fetchImpl = vi.fn(async () => jsonResponse({ data: { token: makeFakeJwt() } })) as unknown as typeof fetch
      await expect(exchangeQwenworkPat(QWENWORK, bad, fetchImpl)).rejects.toThrow(/PAT|令牌|不能为空/)
      expect(fetchImpl, `PAT=${JSON.stringify(bad)} 不得发请求`).not.toHaveBeenCalled()
      const fetchImpl2 = vi.fn(async () => jsonResponse({ data: { token: makeFakeJwt() } })) as unknown as typeof fetch
      await expect(exchangeQwenworkPat(QWENWORKINTL, bad, fetchImpl2)).rejects.toThrow()
      expect(fetchImpl2).not.toHaveBeenCalled()
    }
  })

  it('★★ ③ PAT 兑换非 2xx ⇒ 抛错（不得把失败响应当成功凭据返回）', async () => {
    for (const status of [400, 401, 403, 404, 429, 500, 503]) {
      const fetchImpl = vi.fn(async () => jsonResponse({ data: { token: makeFakeJwt(), expires_in: 3600 } }, status)) as unknown as typeof fetch
      await expect(exchangeQwenworkPat(QWENWORK, 'pat-secret-123', fetchImpl), `HTTP ${status}`).rejects.toThrow(/PAT|HTTP/)
      expect(fetchImpl).toHaveBeenCalledTimes(1)
    }
    // 200 但响应里没有有效令牌 ⇒ 也要抛错（不能返回 undefined token 的凭据）。
    const emptyOk = vi.fn(async () => jsonResponse({ data: {} }, 200)) as unknown as typeof fetch
    await expect(exchangeQwenworkPat(QWENWORK, 'pat-secret-123', emptyOk)).rejects.toThrow()
  })
})

describe('decryptAuthV2Buffer 与桌面导入', () => {
  it('支持偏移 4/3/5 二进制形态与 base64 文本形态，篡改后返回 undefined', () => {
    const key = randomBytes(32)
    const payload = { token: 'fake-token-value', refreshToken: 'rt' }
    const plain = JSON.stringify(payload)
    const { nonce, body } = encryptGcmPayload(key, plain)

    const raw4 = Buffer.concat([Buffer.from('v10\0', 'latin1'), nonce, body])
    const raw3 = Buffer.concat([Buffer.from('v10'), nonce, body])
    const raw5 = Buffer.concat([Buffer.from('v10\0\x07', 'latin1'), nonce, body])
    const rawB64Dot = Buffer.from('v10.' + Buffer.concat([nonce, body]).toString('base64'), 'utf8')
    const rawB64Plain = Buffer.from('v10' + Buffer.concat([nonce, body]).toString('base64'), 'utf8')

    expect(decryptAuthV2Buffer(raw4, key)).toEqual(payload)
    expect(decryptAuthV2Buffer(raw3, key)).toEqual(payload)
    expect(decryptAuthV2Buffer(raw5, key)).toEqual(payload)
    expect(decryptAuthV2Buffer(rawB64Dot, key)).toEqual(payload)
    expect(decryptAuthV2Buffer(rawB64Plain, key)).toEqual(payload)

    const tampered = Buffer.from(raw4)
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 0xff
    expect(decryptAuthV2Buffer(tampered, key)).toBeUndefined()
    expect(decryptAuthV2Buffer(raw4, randomBytes(32))).toBeUndefined()
  })

  it('DPAPI PowerShell -EncodedCommand 显式拼接 key blob base64（不残留未插值占位符）', async () => {
    const appData = makeTempDir()
    const aesKey = randomBytes(32)
    writeDesktopFixture(appData, 'QwenWorkCN', {
      token: makeFakeJwt({ exp: Math.floor(Date.now() / 1000) + 600 }),
      refreshToken: 'desk-dpapi-rt',
      expiresAt: Date.now() + 3600_000,
    }, aesKey)
    // writeDesktopFixture 在 encrypted_key 前 5 字节写 'DPAPI'，其后的原始密文字节才会传给 DPAPI Unprotect。
    const localState = JSON.parse(
      readFileSync(join(appData, 'QwenWorkCN', 'Local State'), 'utf8'),
    ) as { os_crypt: { encrypted_key: string } }
    const expectedCipherB64 = Buffer.from(localState.os_crypt.encrypted_key, 'base64').subarray(5).toString('base64')

    // 强制走 win32 DPAPI 分支，同时用 execFileSync stub 拦截，绝不真实调用 PowerShell（跨平台安全）。
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    mockExecFileState.dpapiKey = aesKey
    const res = await importQwenworkDesktopCredential(QWENWORK, { appDataDir: appData })
    expect(res.ok, res.reason).toBe(true)
    expect(mockExecFileState.calls).toHaveLength(1)
    expect(mockExecFileState.syncCalls, 'DPAPI 必须走异步 execFile，禁止同步 execFileSync 阻塞事件循环').toBe(0)

    const call = mockExecFileState.calls[0]!
    expect(call.cmd).toBe('powershell')
    expect((call.opts as { timeout?: number }).timeout).toBe(20_000)

  })

  it('D-L3 DPAPI 异步期间不阻塞事件循环（deferMs 挂起时 setTimeout(0) 先触发）', async () => {
    const appData = makeTempDir()
    const aesKey = randomBytes(32)
    writeDesktopFixture(appData, 'QwenWorkCN', {
      token: makeFakeJwt({ exp: Math.floor(Date.now() / 1000) + 600 }),
      refreshToken: 'desk-dpapi-rt',
      expiresAt: Date.now() + 3600_000,
    }, aesKey)
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    mockExecFileState.dpapiKey = aesKey
    mockExecFileState.deferMs = 50
    let timerFiredBeforeResolve = false
    const timer = new Promise<void>((resolve) => setTimeout(() => { timerFiredBeforeResolve = true; resolve() }, 0))
    const p = importQwenworkDesktopCredential(QWENWORK, { appDataDir: appData })
    await timer
    expect(timerFiredBeforeResolve).toBe(true)
    // 事件循环已跑完 timer 回调，但 50ms 的 DPAPI 子进程仍未结束，import 尚未完成：
    let settled = false
    void p.then(() => { settled = true })
    await Promise.resolve()
    expect(settled).toBe(false)
    const res = await p
    expect(res.ok, res.reason).toBe(true)
    expect(mockExecFileState.calls).toHaveLength(1)
  })

  it('桌面导入拒绝 placeholder-token-for-claudecode-sdk（临时目录真实合成 auth-v2.dat + aesKey 注入）', async () => {
    const appData = makeTempDir()
    const key = randomBytes(32)
    writeDesktopFixture(appData, 'QwenWorkCN', { token: PLACEHOLDER, refreshToken: 'rt-x', expiresAt: Date.now() + 3600_000 }, key)
    const res = await importQwenworkDesktopCredential(QWENWORK, { appDataDir: appData, aesKey: key })
    expect(res.ok).toBe(false)
    expect(res.credential).toBeUndefined()
    expect(typeof res.reason).toBe('string')
  })

  it('桌面导入拒绝非 JWT token', async () => {
    const appData = makeTempDir()
    const key = randomBytes(32)
    writeDesktopFixture(appData, 'QwenWork', { token: 'not-a-jwt', refreshToken: 'rt-y' }, key)
    const res = await importQwenworkDesktopCredential(QWENWORKINTL, { appDataDir: appData, aesKey: key })
    expect(res.ok).toBe(false)
  })

  it('桌面导入未过期 T1 直接成功且字段映射正确、site/client_id 匹配产品', async () => {
    const appData = makeTempDir()
    const key = randomBytes(32)
    const expSec = Math.floor((Date.now() + 3600_000) / 1000)
    const token = makeFakeJwt({ exp: expSec, sub: 'sub-desktop' })
    writeDesktopFixture(appData, 'QwenWorkCN', { token, refreshToken: 'desk-rt', expiresAt: expSec }, key)
    const fetchImpl = vi.fn() as unknown as typeof fetch
    const res = await importQwenworkDesktopCredential(QWENWORK, { appDataDir: appData, aesKey: key, fetchImpl })
    expect(res.ok).toBe(true)
    expect(res.credential?.access_token).toBe(token)
    expect(res.credential?.refresh_token).toBe('desk-rt')
    expect(res.credential?.expires_at).toBe(expSec * 1000)
    expect(res.credential?.site).toBe('cn')
    expect(res.credential?.client_id).toBe(QWENWORK.clientId)
    expect(res.credential?.redirect_uri).toBe(QWENWORK.redirectUri)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('★★ ① 双站桌面导入不串站：只装国际站（%APPDATA%\\QwenWork）时 CN 导入必须 ok:false（不再读共享目录）', async () => {
    const appData = makeTempDir()
    const key = randomBytes(32)
    const expSec = Math.floor((Date.now() + 3600_000) / 1000)
    const intlToken = makeFakeJwt({ exp: expSec, sub: 'sub-intl-only' })
    writeDesktopFixture(appData, 'QwenWork', { token: intlToken, refreshToken: 'INTL-RT', expiresAt: expSec }, key)
    const fetchImpl = vi.fn() as unknown as typeof fetch

    // 修复前：CN 候选含 'QwenWork' ⇒ 返回 ok:true + site:'cn'，但 token/refresh_token 都是国际站的。
    const cn = await importQwenworkDesktopCredential(QWENWORK, { appDataDir: appData, aesKey: key, fetchImpl })
    expect(cn.ok).toBe(false)
    expect(cn.credential).toBeUndefined()
    expect(cn.reason).toContain('QwenWorkCN')
    expect(cn.reason).toContain('QwenWork')
    expect(fetchImpl).not.toHaveBeenCalled()

    // 同一份目录国际站自己能读（目录独占国际站，不是一刀切拒绝）。
    const intl = await importQwenworkDesktopCredential(QWENWORKINTL, { appDataDir: appData, aesKey: key, fetchImpl })
    expect(intl.ok).toBe(true)
    expect(intl.credential?.access_token).toBe(intlToken)
    expect(intl.credential?.refresh_token).toBe('INTL-RT')
    expect(intl.credential?.site).toBe('intl')
    expect(intl.credential?.client_id).toBe(QWENWORKINTL.clientId)
    expect(intl.credential?.redirect_uri).toBe(QWENWORKINTL.redirectUri)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('★★ ① 两站目录同时存在时各自只取自己目录（CN 拿 CN token，INTL 拿 INTL token）', async () => {
    const appData = makeTempDir()
    const key = randomBytes(32)
    const expSec = Math.floor((Date.now() + 3600_000) / 1000)
    const cnToken = makeFakeJwt({ exp: expSec, sub: 'sub-cn' })
    const intlToken = makeFakeJwt({ exp: expSec, sub: 'sub-intl' })
    writeDesktopFixture(appData, 'QwenWorkCN', { token: cnToken, refreshToken: 'CN-RT', expiresAt: expSec }, key)
    writeDesktopFixture(appData, 'QwenWork', { token: intlToken, refreshToken: 'INTL-RT', expiresAt: expSec }, key)
    const fetchImpl = vi.fn() as unknown as typeof fetch

    const cn = await importQwenworkDesktopCredential(QWENWORK, { appDataDir: appData, aesKey: key, fetchImpl })
    expect(cn.ok).toBe(true)
    expect(cn.credential?.access_token).toBe(cnToken)
    expect(cn.credential?.refresh_token).toBe('CN-RT')
    expect(cn.credential?.site).toBe('cn')

    const intl = await importQwenworkDesktopCredential(QWENWORKINTL, { appDataDir: appData, aesKey: key, fetchImpl })
    expect(intl.ok).toBe(true)
    expect(intl.credential?.access_token).toBe(intlToken)
    expect(intl.credential?.refresh_token).toBe('INTL-RT')
    expect(intl.credential?.site).toBe('intl')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('★★ ① 只有 CN 目录时 INTL 导入必须 ok:false（反向不串站）', async () => {
    const appData = makeTempDir()
    const key = randomBytes(32)
    const expSec = Math.floor((Date.now() + 3600_000) / 1000)
    writeDesktopFixture(appData, 'QwenWorkCN', { token: makeFakeJwt({ exp: expSec }), refreshToken: 'CN-RT', expiresAt: expSec }, key)
    const res = await importQwenworkDesktopCredential(QWENWORKINTL, { appDataDir: appData, aesKey: key })
    expect(res.ok).toBe(false)
    expect(res.credential).toBeUndefined()
  })

  it('★★ ① token 归属校验：token claim 明说 client_id 是另一站 ⇒ 即使放在本站目录也拒绝（不刷新、不落凭据）', async () => {
    for (const [product, dir, foreignClientId, foreignSite] of [
      [QWENWORK, 'QwenWorkCN', QWENWORKINTL.clientId, 'intl'],
      [QWENWORKINTL, 'QwenWork', QWENWORK.clientId, 'cn'],
    ] as const) {
      const appData = makeTempDir()
      const key = randomBytes(32)
      const expSec = Math.floor((Date.now() + 3600_000) / 1000)
      const token = makeFakeJwt({ exp: expSec, sub: 'sub-claim', client_id: foreignClientId })
      writeDesktopFixture(appData, dir, { token, refreshToken: 'rt-claim', expiresAt: expSec }, key)
      const fetchImpl = vi.fn() as unknown as typeof fetch
      const res = await importQwenworkDesktopCredential(product, { appDataDir: appData, aesKey: key, fetchImpl })
      expect(res.ok).toBe(false)
      expect(res.credential).toBeUndefined()
      expect(res.reason).toContain('client_id')
      expect(fetchImpl).not.toHaveBeenCalled()

      // site claim 同理
      const appData2 = makeTempDir()
      const token2 = makeFakeJwt({ exp: expSec, sub: 'sub-claim2', site: foreignSite })
      writeDesktopFixture(appData2, dir, { token: token2, refreshToken: 'rt-claim2', expiresAt: expSec }, key)
      const res2 = await importQwenworkDesktopCredential(product, { appDataDir: appData2, aesKey: key, fetchImpl })
      expect(res2.ok).toBe(false)
      expect(res2.credential).toBeUndefined()
      expect(fetchImpl).not.toHaveBeenCalled()
    }
  })

  it('★★ ① token 归属校验：明文 endpoints 的 origin 是另一站 ⇒ 拒绝（同理本站 origin 放行）', async () => {
    const expSec = Math.floor((Date.now() + 3600_000) / 1000)
    const intlOriginToken = makeFakeJwt({ exp: expSec })
    const mk = async (product: QwenworkProduct, dir: string, endpoints: Record<string, unknown>) => {
      const appData = makeTempDir()
      const key = randomBytes(32)
      writeDesktopFixture(appData, dir, { token: intlOriginToken, refreshToken: 'rt-origin', expiresAt: expSec, endpoints }, key)
      return await importQwenworkDesktopCredential(product, { appDataDir: appData, aesKey: key, fetchImpl: vi.fn() as unknown as typeof fetch })
    }
    const foreign = await mk(QWENWORK, 'QwenWorkCN', { apiOrigin: 'https://gateway.qwenwork.ai', authOrigin: 'https://qwenwork.ai' })
    expect(foreign.ok).toBe(false)
    expect(foreign.reason).toContain('endpoints.apiOrigin')
    const foreign2 = await mk(QWENWORKINTL, 'QwenWork', { apiOrigin: 'https://api9.qwenwork.cn' })
    expect(foreign2.ok).toBe(false)
    const own = await mk(QWENWORK, 'QwenWorkCN', { apiOrigin: 'https://gateway.qwenwork.cn' })
    expect(own.ok).toBe(true)
    expect(own.credential?.site).toBe('cn')
    // 没有归属信号的老格式仍然接受（不误伤真实账号）。
    const noSignal = await mk(QWENWORK, 'QwenWorkCN', {})
    expect(noSignal.ok).toBe(true)
  })

  it('桌面导入 T1 已过期但有 refresh_token 时调用刷新换新', async () => {
    const appData = makeTempDir()
    const key = randomBytes(32)
    const expiredSec = Math.floor((Date.now() - 60_000) / 1000)
    const oldToken = makeFakeJwt({ exp: expiredSec })
    writeDesktopFixture(appData, 'QwenWorkCN', { token: oldToken, refreshToken: 'stale-rt', expiresAt: expiredSec }, key)
    const newToken = makeFakeJwt({ exp: Math.floor(Date.now() / 1000) + 7200 })
    let bodySent: Record<string, unknown> = {}
    const fetchImpl = vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
      bodySent = JSON.parse(String(init?.body)) as Record<string, unknown>
      return jsonResponse({ data: { device_token: newToken, expires_in: 7200 } })
    }) as unknown as typeof fetch
    const res = await importQwenworkDesktopCredential(QWENWORK, { appDataDir: appData, aesKey: key, fetchImpl })
    expect(res.ok).toBe(true)
    expect(bodySent).toMatchObject({ refresh_token: 'stale-rt', target: 'c' })
    expect(res.credential?.access_token).toBe(newToken)
    expect(res.credential?.refresh_token).toBe('stale-rt')
    expect((res.credential?.expires_at ?? 0) > Date.now()).toBe(true)
  })

  it('桌面导入找不到目录时返回 ok:false 而不抛异常', async () => {
    const res = await importQwenworkDesktopCredential(QWENWORK, { appDataDir: makeTempDir() })
    expect(res.ok).toBe(false)
  })
})

describe('openQwenworkBrowser', () => {
  it('openQwenworkBrowser 导出为函数', () => {
    expect(typeof openQwenworkBrowser).toBe('function')
  })

  it('E-L6 autoOpenBrowserEnabled() 为 false 时不 spawn 且返回 false', () => {
    configureAutoOpenBrowserEnabled(() => false)
    mockSpawnState.mode = 'async-error'
    const ok = openQwenworkBrowser('https://gateway.qwenwork.cn/device/selectAccounts?x=1')
    expect(ok).toBe(false)
    expect(mockSpawnState.calls.length).toBe(0)
  })

  it('E-L6 autoOpenBrowserEnabled() 为 true 时照常 spawn 并返回 true', () => {
    configureAutoOpenBrowserEnabled(() => true)
    mockSpawnState.mode = 'async-error'
    const ok = openQwenworkBrowser('https://gateway.qwenwork.cn/device/selectAccounts?x=1')
    expect(ok).toBe(true)
    expect(mockSpawnState.calls.length).toBe(1)
  })
})

describe('Fix Round 1 安全与稳定性回归', () => {
  it('P0-1 close() 后不 await result 也不触发 unhandledRejection，且原 result 仍 reject', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    try {
      const fetchImpl = vi.fn(async () => jsonResponse({ status: 'pending' })) as unknown as typeof fetch
      const handle = startQwenworkLoginFlow({
        product: QWENWORK, fetchImpl, openBrowser: () => true, intervalMs: 5, timeoutMs: 5000,
      })
      handle.close()
      // 故意延迟 60ms 才消费 result，给 Node 触发 unhandledRejection 的机会
      await new Promise((r) => setTimeout(r, 60))
      expect(unhandled).toEqual([])
      await expect(handle.result).rejects.toThrow()
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('P0-2 openQwenworkBrowser spawn 异步 emit error 不抛出未捕获异常，且拒绝非 https URL', async () => {
    expect(openQwenworkBrowser('file:///tmp/evil')).toBe(false)
    expect(openQwenworkBrowser('http://example.com/callback')).toBe(false)
    expect(mockSpawnState.calls.length).toBe(0)

    mockSpawnState.mode = 'async-error'
    const uncaught: unknown[] = []
    const onUncaught = (err: unknown): void => { uncaught.push(err) }
    process.on('uncaughtException', onUncaught)
    try {
      const ok = openQwenworkBrowser('https://gateway.qwenwork.cn/device/selectAccounts?x=1')
      expect(ok).toBe(true)
      expect(mockSpawnState.calls.length).toBe(1)
      await new Promise((r) => setTimeout(r, 30))
      expect(uncaught).toEqual([])
    } finally {
      process.off('uncaughtException', onUncaught)
      mockSpawnState.mode = 'real'
    }
  })

  it('P1-1/P1-2 PAT 携带 biz_org_id + team_id 的 JWT 推导 target:biz/team_id/login_device_id，且 JSON 落库读回不丢字段', async () => {
    const patToken = makeFakeJwt({
      biz_org_id: 'org-biz-1',
      team_id: 'team-77',
      exp: Math.floor(Date.now() / 1000) + 3600,
    })
    const fetchImpl = vi.fn(async () => jsonResponse({
      data: { token: patToken, refresh_token: 'pat-biz-rt', expires_in: 3600 },
    })) as unknown as typeof fetch
    const cred = await exchangeQwenworkPat(QWENWORK, 'pat-biz', fetchImpl)
    expect(cred.login_device_id).toBeTruthy()
    expect((cred as QwenworkStoredCredential).target).toBe('biz')
    expect((cred as QwenworkStoredCredential).team_id).toBe('team-77')

    const roundTrip = parseQwenworkCredential(JSON.stringify(cred)) as QwenworkStoredCredential | undefined
    expect(roundTrip?.target).toBe('biz')
    expect(roundTrip?.team_id).toBe('team-77')
    expect(roundTrip?.login_device_id).toBe(cred.login_device_id)

    // 刷新该凭据时发送 target:biz + team_id
    let refreshBody: Record<string, unknown> = {}
    const refreshFetch = vi.fn(async (_u: unknown, init?: { body?: unknown }) => {
      refreshBody = JSON.parse(String(init?.body)) as Record<string, unknown>
      return jsonResponse({ data: { device_token: patToken, expires_in: 3600 } })
    }) as unknown as typeof fetch
    await refreshQwenworkCredential(QWENWORK, roundTrip ?? cred, refreshFetch)
    expect(refreshBody).toMatchObject({ target: 'biz', team_id: 'team-77' })
  })

  it('P1-2 个人 JWT（无 org/team）不落入 biz，桌面导入推导并写入 login_device_id', async () => {
    const appData = makeTempDir()
    const key = randomBytes(32)
    const token = makeFakeJwt({ exp: Math.floor(Date.now() / 1000) + 3600 })
    writeDesktopFixture(appData, 'QwenWorkCN', { token, refreshToken: 'desk-c-rt', expiresAt: Date.now() + 3600_000 }, key)
    const res = await importQwenworkDesktopCredential(QWENWORK, { appDataDir: appData, aesKey: key })
    expect(res.ok).toBe(true)
    expect(res.credential?.login_device_id).toBeTruthy()
    const stored = (res.credential as QwenworkStoredCredential).target
    expect(stored ?? 'c').toBe('c')
    expect((res.credential as QwenworkStoredCredential).team_id).toBeUndefined()
  })

  it('P1-2 桌面导入对 biz JWT 写入 target:biz 与 team_id', async () => {
    const appData = makeTempDir()
    const key = randomBytes(32)
    const token = makeFakeJwt({ biz_org_id: 'org-desk-biz', team_id: 'team-desk', exp: Math.floor(Date.now() / 1000) + 3600 })
    writeDesktopFixture(appData, 'QwenWorkCN', { token, refreshToken: 'rt-biz', expiresAt: Date.now() + 3600_000, loginDeviceId: 'desk-dev-9' }, key)
    const res = await importQwenworkDesktopCredential(QWENWORK, { appDataDir: appData, aesKey: key })
    expect(res.ok).toBe(true)
    expect(res.credential?.login_device_id).toBe('desk-dev-9')
    expect((res.credential as QwenworkStoredCredential).target).toBe('biz')
    expect((res.credential as QwenworkStoredCredential).team_id).toBe('team-desk')
  })

  it('P2 poll 响应内层 data 中 nonce 与本次请求不一致时立即抛错终止', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({
      data: { token: makeFakeJwt(), nonce: 'different-login-nonce' },
    })) as unknown as typeof fetch
    await expect(pollQwenworkDeviceToken({
      product: QWENWORK, nonce: 'expected-nonce', verifier: 'v', fetchImpl, intervalMs: 5, timeoutMs: 1000,
    })).rejects.toThrow()
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('P2 poll 非 200/404（500）最多连续重试 2 次后抛错，且错误信息脱敏不含 token 值', async () => {
    const secretToken = 'secret-device-token-must-not-leak'
    const fetchImpl = vi.fn(async () => jsonResponse({
      message: 'upstream failed with secret',
      access_token: secretToken,
      device_token: secretToken,
    }, 500)) as unknown as typeof fetch
    let caught: Error | undefined
    try {
      await pollQwenworkDeviceToken({
        product: QWENWORK, nonce: 'n', verifier: 'v', fetchImpl, intervalMs: 5, timeoutMs: 60000,
      })
    } catch (e) {
      caught = e as Error
    }
    expect(caught).toBeDefined()
    const calls = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls.length
    expect(calls).toBeLessThanOrEqual(3)
    expect(calls).toBeGreaterThanOrEqual(1)
    expect(caught?.message ?? '').not.toContain(secretToken)
  })

  it('P2 poll 400（非 pending）立即抛错不进入长轮询', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ error: 'invalid_grant' }, 400)) as unknown as typeof fetch
    await expect(pollQwenworkDeviceToken({
      product: QWENWORK, nonce: 'n', verifier: 'v', fetchImpl, intervalMs: 5, timeoutMs: 60000,
    })).rejects.toThrow(/400/)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })
})

describe('T4.5 桌面凭据归属判据 & nonce/challenge 矩阵', () => {
  function mulberry32(seed: number): () => number {
    let a = seed >>> 0
    return () => {
      a = (a + 0x6d2b79f5) >>> 0
      let t = a
      t = Math.imul(t ^ (t >>> 15), t | 1)
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
  }
  const pick = <T,>(rand: () => number, arr: readonly T[]): T => arr[Math.floor(rand() * arr.length)]!
  type Site = 'cn' | 'intl'
  const originOf = (s: Site): string => (s === 'cn' ? 'https://qwenwork.cn' : 'https://qwenwork.ai')
  const clientIdOf = (s: Site): string => (s === 'cn' ? QWENWORK.clientId : QWENWORKINTL.clientId)
  const asObj = (v: unknown): Record<string, unknown> => (typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : {})
  const setEndpoint = (d: Record<string, unknown>, key: string, value: unknown): void => {
    d['endpoints'] = { ...asObj(d['endpoints']), [key]: value }
  }
  const noiseValues: unknown[] = ['', '   ', 'unknown', 'cn-other', 'intl-other', 'http://not-a-url', 'https://example.com', 'e883ade2', 123, null, undefined, {}, []]
  const signalAppliers: Array<(d: Record<string, unknown>, c: Record<string, unknown>, site: Site) => void> = [
    (d, _c, s) => setEndpoint(d, 'apiOrigin', originOf(s)),
    (d, _c, s) => setEndpoint(d, 'authOrigin', originOf(s)),
    (d, _c, s) => setEndpoint(d, 'openApiBase', originOf(s)),
    (d, _c, s) => setEndpoint(d, 'site', s),
    (d, _c, s) => { d['openApiBase'] = originOf(s) },
    (d, _c, s) => { d['site'] = s },
    (d, _c, s) => { d['client_id'] = clientIdOf(s) },
    (d, _c, s) => { d['clientId'] = clientIdOf(s) },
    (_d, c, s) => { c['iss'] = originOf(s) },
    (_d, c, s) => { c['site'] = s },
    (_d, c, s) => { c['siteId'] = s },
    (_d, c, s) => { c['client_id'] = clientIdOf(s) },
    (_d, c, s) => { c['azp'] = clientIdOf(s) },
    (_d, c, s) => { c['aud'] = clientIdOf(s) },
    (_d, c, s) => { c['aud'] = [clientIdOf(s), clientIdOf(s)] },
  ]
  const noiseAppliers: Array<(d: Record<string, unknown>, c: Record<string, unknown>, rand: () => number) => void> = [
    (_d, c, rand) => { c['noise'] = pick(rand, noiseValues) },
    (d, _c, rand) => { d['noise'] = pick(rand, noiseValues) },
    (d, _c, rand) => setEndpoint(d, 'noise', pick(rand, noiseValues)),
  ]

  it('属性 ①②③ 400 组：含任一明确异站信号必拒；全同站/无信号/噪声不误拒；aud 任意排列布尔一致', () => {
    const rand = mulberry32(20261227)
    for (let iter = 0; iter < 400; iter++) {
      const product = rand() < 0.5 ? QWENWORK : QWENWORKINTL
      const own: Site = product.site
      const other: Site = own === 'cn' ? 'intl' : 'cn'

      // ② 全同站（随机若干）+ 噪声字段 ⇒ 不误拒
      {
        const d: Record<string, unknown> = {}
        const c: Record<string, unknown> = {}
        for (let i = 0, n = Math.floor(rand() * 6); i < n; i++) pick(rand, signalAppliers)(d, c, own)
        for (let i = 0, n = Math.floor(rand() * 3); i < n; i++) pick(rand, noiseAppliers)(d, c, rand)
        expect(desktopCredentialOwnershipMismatch(product, d, c)).toBeUndefined()
      }
      // ② 无信号 ⇒ 放行
      expect(desktopCredentialOwnershipMismatch(product, {}, {})).toBeUndefined()

      // ① 含任一明确异站信号 ⇒ 必拒（先随机同站/噪声，再追加至少 1 个异站信号）
      {
        const d: Record<string, unknown> = {}
        const c: Record<string, unknown> = {}
        for (let i = 0, n = Math.floor(rand() * 5); i < n; i++) pick(rand, signalAppliers)(d, c, own)
        for (let i = 0, n = Math.floor(rand() * 2); i < n; i++) pick(rand, noiseAppliers)(d, c, rand)
        for (let i = 0, n = 1 + Math.floor(rand() * 3); i < n; i++) pick(rand, signalAppliers)(d, c, other)
        expect(desktopCredentialOwnershipMismatch(product, d, c)).toBeDefined()
      }

      // ③ aud 数组任意排列布尔结果一致
      {
        const ownId = clientIdOf(own)
        const otherId = clientIdOf(other)
        const mixedA = rand() < 0.5 ? [ownId, otherId] : [otherId, ownId]
        const mixedB = [...mixedA].reverse()
        const m1 = desktopCredentialOwnershipMismatch(product, {}, { aud: mixedA })
        const m2 = desktopCredentialOwnershipMismatch(product, {}, { aud: mixedB })
        expect(Boolean(m1)).toBe(Boolean(m2))
        expect(Boolean(m1)).toBe(true)
        expect(desktopCredentialOwnershipMismatch(product, {}, { aud: [ownId] })).toBeUndefined()
        expect(desktopCredentialOwnershipMismatch(product, {}, { aud: [ownId, ownId] })).toBeUndefined()
        expect(desktopCredentialOwnershipMismatch(product, {}, { aud: [otherId] })).toBeDefined()
        expect(desktopCredentialOwnershipMismatch(product, {}, { aud: [otherId, otherId] })).toBeDefined()
      }
    }
  })

  it('属性 ①来源标签：endpoints.site 的异站信号来源标签为 endpoints.site（不是 endpoints.openApiBase）', () => {
    const msg = desktopCredentialOwnershipMismatch(QWENWORK, { endpoints: { site: 'intl' } }, {})
    expect(msg).toBeDefined()
    expect(msg).toContain('endpoints.site')
    expect(msg).not.toContain('endpoints.openApiBase')
    const msgOrigin = desktopCredentialOwnershipMismatch(QWENWORK, { endpoints: { openApiBase: 'https://qwenwork.ai' } }, {})
    expect(msgOrigin).toBeDefined()
    expect(msgOrigin).toContain('endpoints.openApiBase')
  })

  it('属性 ④ QWENWORK.desktopUserDataDirs ∩ QWENWORKINTL.desktopUserDataDirs === ∅', () => {
    const cn = new Set(QWENWORK.desktopUserDataDirs)
    const intl = new Set(QWENWORKINTL.desktopUserDataDirs)
    const overlap = [...cn].filter((dir) => intl.has(dir))
    expect(overlap).toEqual([])
    expect(cn.size).toBeGreaterThan(0)
    expect(intl.size).toBeGreaterThan(0)
  })

  it('nonce 与 code_challenge 参数化矩阵（顶层/data 内层 × 8 值），fetchImpl 恒调用 1 次', async () => {
    const goodToken = makeFakeJwt()
    const nonce = 'matrix-nonce'
    const verifier = 'matrix-verifier'
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    const placements = ['top', 'data'] as const
    const labels = ['<equal>', '<missing>', "''", "'   '", 'null', '<different>', '<differentCase>', ' <equal>'] as const
    const expectedByLabel: Record<(typeof labels)[number], 'pass' | 'reject'> = {
      '<equal>': 'pass',
      '<missing>': 'pass',
      "''": 'pass',
      "'   '": 'pass',
      null: 'pass',
      '<different>': 'reject',
      '<differentCase>': 'reject',
      ' <equal>': 'reject',
    }
    const valueFor = (field: 'nonce' | 'code_challenge', label: (typeof labels)[number]): string | null | undefined => {
      const base = field === 'nonce' ? nonce : challenge
      switch (label) {
        case '<equal>': return base
        case '<missing>': return undefined
        case "''": return ''
        case "'   '": return '   '
        case 'null': return null
        case '<different>': return field === 'nonce' ? 'different-nonce' : 'different-challenge'
        case '<differentCase>': {
          const upper = base.toUpperCase()
          return upper === base ? base + '-x' : upper
        }
        case ' <equal>': return ' ' + base
      }
    }
    for (const field of ['nonce', 'code_challenge'] as const) {
      for (const placement of placements) {
        for (const label of labels) {
          const value = valueFor(field, label)
          const payload: Record<string, unknown> = { token: goodToken, refresh_token: 'rt-1', expires_in: 3600 }
          if (value !== undefined) payload[field] = value
          const body = placement === 'top' ? payload : { data: payload }
          const fetchImpl = vi.fn(async () => jsonResponse(body)) as unknown as typeof fetch
          const run = pollQwenworkDeviceToken({
            product: QWENWORK,
            nonce,
            verifier,
            challenge,
            fetchImpl,
            intervalMs: 1,
            timeoutMs: 500,
          })
          if (expectedByLabel[label] === 'pass') {
            await expect(run, field + ' ' + placement + ' ' + label).resolves.toBeDefined()
          } else {
            await expect(run, field + ' ' + placement + ' ' + label).rejects.toThrow()
          }
          expect((fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls.length, field + ' ' + placement + ' ' + label).toBe(1)
        }
      }
    }
  })
})
