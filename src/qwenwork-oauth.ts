/**
 * 千问办公（QwenWork）登录三路径：PKCE 网页授权、PAT 兑换、本机 auth-v2.dat 桌面导入。
 * 协议细节对齐参考实现 ref-qwenwork/src/protocol/auth/{device-flow,token-refresh,pat-exchange}.ts。
 * @module src/qwenwork-oauth.ts
 */

import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir, hostname, userInfo } from 'node:os'
import { join } from 'node:path'
import { getChannelFetcher } from './channel-http-client.js'
import { QWENWORK, QWENWORKINTL, type QwenworkProduct } from './qwenwork-product.js'
import { refreshFailureFromResponse } from './refresh-failure.js'
import { autoOpenBrowserEnabled } from './login-preferences.js'
import { decodeJwtPayload, normalizeExpiresAtMs, type QwenworkCredential } from './qwenwork.js'

export type QwenworkStoredCredential = QwenworkCredential

export interface QwenworkLoginFlowHandle {
  loginUrl: string
  result: Promise<QwenworkCredential>
  close: () => void
  /** 浏览器授权页是否已成功调起（autoOpenBrowserEnabled() 关闭或 openFn 返回 false 时为 false）。 */
  readonly browserOpened?: boolean | Promise<boolean>
  /** 由 QwenworkAuth.startLogin 提供：内部已调用 saveLoginCredential 落库并回填池后的结果。 */
  readonly persisted?: Promise<{ credential: QwenworkCredential; refName: string; accountId?: string }>
}

const DEFAULT_POLL_INTERVAL_MS = 2000
const DEFAULT_POLL_TIMEOUT_MS = 5 * 60 * 1000
const SINGLE_REQUEST_TIMEOUT_MS = 15_000
const PLACEHOLDER_DESKTOP_TOKEN = 'placeholder-token-for-claudecode-sdk'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

function pickString(sources: readonly Record<string, unknown>[], ...keys: string[]): string | undefined {
  for (const src of sources) {
    for (const key of keys) {
      const v = asNonEmptyString(src[key])
      if (v !== undefined) return v
    }
  }
  return undefined
}

function pickValue(sources: readonly Record<string, unknown>[], ...keys: string[]): unknown {
  for (const src of sources) {
    for (const key of keys) {
      const v = src[key]
      if (v !== undefined && v !== null && v !== '') return v
    }
  }
  return undefined
}

/** 绝对时间戳（秒/毫秒）或相对秒数 expires_in 统一转毫秒。 */
function resolveExpiryMs(absolute: unknown, expiresIn: unknown, jwtExp: unknown, nowMs: number): number | undefined {
  if (absolute !== undefined) {
    const numeric = typeof absolute === 'number' ? absolute : typeof absolute === 'string' && /^\d+(\.\d+)?$/.test(absolute) ? Number(absolute) : undefined
    const ms = normalizeExpiresAtMs(numeric !== undefined ? numeric : absolute)
    if (ms !== undefined && ms > 0) return ms
    if (typeof absolute === 'string') {
      const parsed = Date.parse(absolute)
      if (Number.isFinite(parsed) && parsed > 0) return parsed
    }
  }
  const rel = typeof expiresIn === 'number' ? expiresIn : typeof expiresIn === 'string' && expiresIn.trim() !== '' ? Number(expiresIn) : undefined
  if (rel !== undefined && Number.isFinite(rel) && rel > 0) return Math.round(nowMs + rel * 1000)
  const expNum = typeof jwtExp === 'number' ? jwtExp : undefined
  if (expNum !== undefined && Number.isFinite(expNum) && expNum > 0) return Math.round(expNum > 1e12 ? expNum : expNum * 1000)
  return undefined
}

function buildCredentialFromSources(
  product: QwenworkProduct,
  sources: readonly Record<string, unknown>[],
  fallback: { refreshToken?: string; machineId?: string; nowMs: number },
): QwenworkStoredCredential {
  const token = pickString(sources, 'device_token', 'token', 'access_token')
  if (!token) throw new Error('千问办公响应缺少有效的访问令牌')
  const claims = decodeJwtPayload(token) ?? {}
  const refreshToken = pickString(sources, 'refresh_token', 'refreshToken') ?? fallback.refreshToken ?? ''
  const expiresAt = resolveExpiryMs(
    pickValue(sources, 'expires_at', 'expiresAt'),
    pickValue(sources, 'expires_in', 'expiresIn'),
    claims['exp'],
    fallback.nowMs,
  ) ?? (fallback.nowMs + 3600_000)
  const refreshExpiresAt = resolveExpiryMs(
    pickValue(sources, 'refresh_token_expires_at', 'refreshTokenExpiresAt'),
    pickValue(sources, 'refresh_token_expires_in', 'refreshTokenExpiresIn'),
    undefined,
    fallback.nowMs,
  )
  const userId = pickString(sources, 'user_id', 'userId') ?? asNonEmptyString(claims['user_id']) ?? asNonEmptyString(claims['sub'])
  const sub = pickString(sources, 'sub') ?? asNonEmptyString(claims['sub'])
  const nickname = pickString(sources, 'user_name', 'username', 'nickname', 'name') ?? asNonEmptyString(claims['username']) ?? asNonEmptyString(claims['name'])
  const cred: QwenworkCredential = {
    access_token: token,
    refresh_token: refreshToken,
    expires_at: expiresAt,
    client_id: product.clientId,
    redirect_uri: product.redirectUri,
    site: product.site,
  }
  if (refreshExpiresAt !== undefined) cred.refresh_token_expires_at = refreshExpiresAt
  if (fallback.machineId) cred.login_device_id = fallback.machineId
  if (userId) cred.user_id = userId
  if (sub) cred.sub = sub
  if (nickname) cred.nickname = nickname
  const firstSource = sources[0] ?? {}
  const orgId = asNonEmptyString(firstSource['biz_org_id']) ?? asNonEmptyString(claims['biz_org_id'])
    ?? asNonEmptyString(firstSource['org_id']) ?? asNonEmptyString(claims['org_id'])
  const teamId = asNonEmptyString(firstSource['team_id']) ?? asNonEmptyString(claims['team_id'])
  // 对齐 ref-qwenwork/src/protocol/auth/credentials.ts 的 credentialFromPollPayload：
  // 显式 target/accountTarget 优先，否则 biz_org_id / org_id / team_id 非空判为 'biz'，其余为 'c'。
  const explicitTarget = firstSource['target'] === 'biz' || firstSource['target'] === 'c'
    ? firstSource['target']
    : firstSource['accountTarget'] === 'biz' || firstSource['accountTarget'] === 'c'
      ? firstSource['accountTarget']
      : undefined
  const target: 'c' | 'biz' = explicitTarget ?? (orgId || teamId ? 'biz' : 'c')
  const stored: QwenworkStoredCredential = { ...cred, target }
  if (teamId) stored.team_id = teamId
  return stored
}

function baseHeaders(product: QwenworkProduct, withJson = false): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'User-Agent': product.userAgent,
  }
  if (withJson) headers['Content-Type'] = 'application/json'
  return headers
}

function combineAbortSignals(signals: readonly (AbortSignal | undefined)[], timeoutMs?: number): AbortSignal {
  const list: AbortSignal[] = []
  for (const s of signals) if (s) list.push(s)
  if (timeoutMs !== undefined && timeoutMs > 0) list.push(AbortSignal.timeout(timeoutMs))
  return AbortSignal.any(list)
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('千问办公登录轮询已取消'))
      return
    }
    const onAbort = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      reject(new Error('千问办公登录轮询已取消'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

let cachedMachineId: string | undefined

function getOrCreateQwenworkMachineId(): string {
  if (cachedMachineId) return cachedMachineId
  // Task 3 要求持久化 UUID（参考实现 ~/.dsh/qwenwork-machine-id）；失败退回确定性派生。
  try {
    const machineIdPath = join(homedir(), '.dsh', 'qwenwork-machine-id')
    if (existsSync(machineIdPath)) {
      const existing = readFileSync(machineIdPath, 'utf8').trim()
      if (existing.length > 0) { cachedMachineId = existing; return existing }
    }
    const created = randomUUID()
    try {
      mkdirSync(join(homedir(), '.dsh'), { recursive: true })
      writeFileSync(machineIdPath, created, 'utf8')
    } catch { /* 写入失败仍返回本次 UUID */ }
    cachedMachineId = created
    return created
  } catch { /* 落入确定性派生兜底 */ }
  let userName = 'unknown-user'
  try {
    userName = userInfo().username || userName
  } catch {
    // 受限环境下 userInfo 可能抛异常，退回 hostname + site 派生
  }
  const hex = createHash('sha256').update(`qwenwork-machine:${hostname()}:${userName}`).digest('hex')
  // 格式化为 UUID v4 外观的确定性字符串，兼容上游 machine_id 形态校验
  const h = hex.slice(0, 32).split('')
  if (h.length === 32) {
    h[12] = '4'
    const variantIdx = 16
    const cur = Number.parseInt(h[variantIdx] ?? '8', 16)
    h[variantIdx] = ((cur & 0x3) | 0x8).toString(16)
  }
  const hexStr = h.join('')
  cachedMachineId = `${hexStr.slice(0, 8)}-${hexStr.slice(8, 12)}-${hexStr.slice(12, 16)}-${hexStr.slice(16, 20)}-${hexStr.slice(20, 32)}`
  return cachedMachineId
}

export function createPkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(48).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  return { verifier, challenge }
}

export function buildQwenworkAuthUrl(params: {
  product: QwenworkProduct
  challenge: string
  nonce: string
  machineId: string
}): string {
  const qs = new URLSearchParams({
    challenge: params.challenge,
    challenge_method: 'S256',
    nonce: params.nonce,
    machine_id: params.machineId,
    client_id: params.product.clientId,
    redirect_uri: params.product.redirectUri,
  })
  return `${params.product.gatewayBaseUrl}/device/selectAccounts?${qs.toString()}`
}

export function openQwenworkBrowser(url: string): boolean {
  // 仅允许 https 链接，防止 file://、javascript: 或自定义协议注入
  if (!url.startsWith('https://')) return false
  // 与 login.ts / accio-oauth.ts / deveco-oauth.ts 同一条面板闸门（默认开）：
  // 用户关掉「自动打开浏览器」后不 spawn，只把地址写进日志，让 ta 手动复制。
  if (!autoOpenBrowserEnabled()) {
    console.info('[jet-hub] 已关闭「自动打开浏览器」，请手动打开千问办公登录地址:', url)
    return false
  }
  try {
    let child: ReturnType<typeof spawn>
    if (process.platform === 'win32') {
      child = spawn('rundll32', ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore' })
    } else if (process.platform === 'darwin') {
      child = spawn('open', [url], { detached: true, stdio: 'ignore' })
    } else {
      child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' })
    }
    // spawn 失败（如 ENOENT）异步 emit 'error'，无监听会抛未捕获异常杀宿主进程
    child.on('error', () => {})
    child.unref()
    return true
  } catch {
    return false
  }
}

export function startQwenworkLoginFlow(options: {
  product: QwenworkProduct
  fetchImpl?: typeof fetch
  openBrowser?: (url: string) => boolean | Promise<boolean>
  intervalMs?: number
  timeoutMs?: number
  now?: () => number
  signal?: AbortSignal
}): QwenworkLoginFlowHandle {
  const { product } = options
  const { verifier, challenge } = createPkcePair()
  const nonce = randomUUID() // 服务端严格校验 nonce 必须是 UUID 格式，非 UUID 会返回 INVALID_DEVICE_FLOW(query not_allowed)
  const machineId = getOrCreateQwenworkMachineId()
  const loginUrl = buildQwenworkAuthUrl({ product, challenge, nonce, machineId })

  const controller = new AbortController()
  const externalSignal = options.signal
  const onExternalAbort = (): void => controller.abort()
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort()
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true })
  }

  const openFn = options.openBrowser ?? openQwenworkBrowser
  let browserOpened: boolean | Promise<boolean> = false
  try {
    const opened = openFn(loginUrl)
    browserOpened = typeof opened === 'boolean'
      ? opened
      : Promise.resolve(opened).then((v) => v === true, () => false)
  } catch {
    // 浏览器唤起失败不阻断后台轮询，用户可手动打开 loginUrl。
    browserOpened = false
  }
  if (typeof browserOpened !== 'boolean') void browserOpened.catch(() => false)

  const result = pollQwenworkDeviceToken({
    product,
    nonce,
    verifier,
    challenge,
    machineId,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(options.intervalMs !== undefined ? { intervalMs: options.intervalMs } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.now ? { now: options.now } : {}),
    signal: controller.signal,
  }).finally(() => {
    externalSignal?.removeEventListener('abort', onExternalAbort)
  })
  // 防 close() 或外部 signal 取消后调用方未立即 await result 触发宿主 unhandledRejection 崩溃。
  // 不吞掉原 result 的 reject 语义，调用方仍可正常 await handle.result。
  void result.catch(() => {})

  return {
    loginUrl,
    result,
    browserOpened,
    close: () => {
      controller.abort()
    },
  }
}

export async function pollQwenworkDeviceToken(options: {
  product: QwenworkProduct
  nonce: string
  verifier: string
  fetchImpl?: typeof fetch
  intervalMs?: number
  timeoutMs?: number
  signal?: AbortSignal
  machineId?: string
  challenge?: string
  now?: () => number
}): Promise<QwenworkCredential> {
  const { product, nonce, verifier } = options
  const fetcher = options.fetchImpl ?? getChannelFetcher(product.id)
  const intervalMs = options.intervalMs ?? DEFAULT_POLL_INTERVAL_MS
  const timeoutMs = options.timeoutMs ?? DEFAULT_POLL_TIMEOUT_MS
  const deadline = Date.now() + timeoutMs
  const qs = new URLSearchParams({ nonce, verifier, challenge_method: 'S256' })
  const url = `${product.gatewayBaseUrl}/api/v1/deviceToken/poll?${qs.toString()}`
  // 参考实现为 GET；若上游对特定网关只开放 POST（405），回退 POST 一次并沿用。
  let method: 'GET' | 'POST' = 'GET'
  let postFallbackUsed = false
  let transientRetries = 0

  while (true) {
    if (options.signal?.aborted) throw new Error('千问办公登录已取消')
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw new Error('千问办公扫码登录超时，请重试')

    const signal = combineAbortSignals([options.signal], Math.min(SINGLE_REQUEST_TIMEOUT_MS, Math.max(1, remaining)))
    const init: RequestInit = method === 'GET'
      ? { method: 'GET', headers: baseHeaders(product), signal }
      : { method: 'POST', headers: baseHeaders(product, true), body: JSON.stringify({ nonce, verifier, challenge_method: 'S256' }), signal }

    let response: Response
    try {
      response = await fetcher(url, init)
    } catch (err) {
      if (options.signal?.aborted) throw new Error('千问办公登录已取消')
      const leftAfterErr = deadline - Date.now()
      if (leftAfterErr <= 0) throw err
      await sleepWithSignal(Math.min(intervalMs, leftAfterErr), options.signal)
      continue
    }

    if (response.status === 405 && !postFallbackUsed) {
      postFallbackUsed = true
      method = 'POST'
      continue
    }

    // 404 表示授权尚未完成（pending），继续轮询
    if (response.status === 404) {
      const left404 = deadline - Date.now()
      if (left404 <= 0) throw new Error('千问办公扫码登录超时，请重试')
      await sleepWithSignal(Math.min(intervalMs, left404), options.signal)
      continue
    }

    // 非 200/404：5xx/429 瞬时错误最多连续重试 2 次（共 3 次），其余 4xx 立即抛错，避免网关异常死等 5 分钟
    if (response.status !== 200) {
      const errText = await response.text()
      if (response.status >= 500 || response.status === 429) {
        if (transientRetries < 2 && deadline - Date.now() > intervalMs) {
          transientRetries += 1
          const left5xx = deadline - Date.now()
          await sleepWithSignal(Math.min(intervalMs, Math.max(1, left5xx)), options.signal)
          continue
        }
      }
      throw new Error(`千问办公设备授权轮询失败（HTTP ${response.status}）${redactErrorSnippet(errText)}`)
    }
    transientRetries = 0

    const bodyText = await response.text()
    let body: Record<string, unknown> = {}
    try {
      const parsed: unknown = JSON.parse(bodyText)
      if (isRecord(parsed)) body = parsed
    } catch {
      // 200 非 JSON 响应按 pending 处理
    }
    const inner = isRecord(body['data']) ? body['data'] : undefined
    const sources: Record<string, unknown>[] = inner ? [inner, body] : [body]
    const token = pickString(sources, 'token', 'device_token', 'access_token')
    const errCode = (pickString(sources, 'error', 'code', 'status') ?? '').toLowerCase()
    const explicitDenied = ['access_denied', 'expired_token', 'expired', 'denied', 'rejected', 'authorization_failed'].some((k) => errCode.includes(k))

    if (token) {
      // 上游参考实现恒返回 nonce/code_challenge；若响应携带 nonce（含 data 内层）则必须一致防串号。
      // 未返回 nonce 字段时兼容放行（部分代理网关裁剪字段）。
      const bodyNonce = pickString(sources, 'nonce')
      if (bodyNonce !== undefined && bodyNonce !== nonce) {
        throw new Error('设备登录响应 nonce 与本次授权不匹配，请重新登录')
      }
      const expectedChallenge = options.challenge ?? createHash('sha256').update(verifier).digest('base64url')
      const bodyChallenge = pickString(sources, 'code_challenge')
      if (bodyChallenge !== undefined && bodyChallenge !== expectedChallenge) {
        throw new Error('设备登录响应 challenge 与本次授权不匹配，请重新登录')
      }
      return buildCredentialFromSources(product, sources, {
        nowMs: options.now ? options.now() : Date.now(),
        ...(options.machineId ? { machineId: options.machineId } : {}),
      })
    }

    if (explicitDenied) {
      throw new Error(`千问办公设备授权被拒绝或已过期（${redactErrorSnippet(bodyText) || errCode}）`)
    }

    const leftAfter = deadline - Date.now()
    if (leftAfter <= 0) throw new Error('千问办公扫码登录超时，请重试')
    await sleepWithSignal(Math.min(intervalMs, leftAfter), options.signal)
  }
}

function redactErrorSnippet(text: string, maxLen = 200): string {
  if (!text) return ''
  const redacted = text
    .replace(/("(?:access_token|refresh_token|device_token|token|personal_token)"\s*:\s*")[^"]*(")/gi, '$1[REDACTED]$2')
    .replace(/(Bearer\s+)[A-Za-z0-9._~-]+/gi, '$1[REDACTED]')
    .slice(0, maxLen)
  return redacted ? `: ${redacted}` : ''
}

export async function refreshQwenworkCredential(
  product: QwenworkProduct,
  credential: QwenworkStoredCredential,
  fetchImpl?: typeof fetch,
): Promise<QwenworkCredential> {
  const fetcher = fetchImpl ?? getChannelFetcher(product.id)
  const refreshToken = credential.refresh_token
  if (!refreshToken) throw new Error('缺少 refresh_token，无法续期千问办公凭据')
  const teamId = typeof credential.team_id === 'string' ? credential.team_id.trim() : ''

  let base: Record<string, unknown>
  if (credential.target === 'biz') {
    // 关键：biz 无 team_id 时绝不带 target:'biz'，否则上游报 400 INVALID_REFRESH_REQUEST。
    base = teamId !== ''
      ? { refresh_token: refreshToken, target: 'biz', team_id: teamId }
      : { refresh_token: refreshToken }
  } else {
    base = { refresh_token: refreshToken, target: 'c' }
  }
  const body = { ...base, client_id: product.clientId, redirect_uri: product.redirectUri }

  const response = await fetcher(`${product.gatewayBaseUrl}/api/v1/deviceToken/refresh`, {
    method: 'POST',
    headers: baseHeaders(product, true),
    body: JSON.stringify(body),
    signal: combineAbortSignals([], SINGLE_REQUEST_TIMEOUT_MS),
  })
  if (!response.ok) {
    // 结构化续期失败（走 src/refresh-failure.ts 共享判据，禁 message 正则判终态）
    let body: unknown
    try { body = await response.json() } catch { body = undefined }
    throw refreshFailureFromResponse('千问办公令牌续期失败', response.status, body)
  }
  const root: unknown = await response.json()
  const record = isRecord(root) ? root : {}
  const inner = isRecord(record['data']) ? record['data'] : undefined
  const sources = inner ? [inner, record] : [record]
  // 注意 pickString 键顺序：device_token 优先于 token（参考实现 token-refresh.ts）。
  const nextToken = pickString(sources, 'device_token', 'token', 'access_token')
  if (!nextToken) throw new Error('千问办公续期响应缺少有效令牌')
  const claims = decodeJwtPayload(nextToken) ?? {}
  const nextRefreshToken = pickString(sources, 'refresh_token', 'refreshToken') ?? credential.refresh_token
  const nextExpiresAt = resolveExpiryMs(
    pickValue(sources, 'expires_at', 'expiresAt'),
    pickValue(sources, 'expires_in', 'expiresIn'),
    claims['exp'],
    Date.now(),
  )
  const nextRefreshExp = resolveExpiryMs(
    pickValue(sources, 'refresh_token_expires_at', 'refreshTokenExpiresAt'),
    pickValue(sources, 'refresh_token_expires_in', 'refreshTokenExpiresIn'),
    undefined,
    Date.now(),
  )
  const next: QwenworkStoredCredential = {
    ...credential,
    access_token: nextToken,
    refresh_token: nextRefreshToken,
    expires_at: nextExpiresAt ?? credential.expires_at,
    site: credential.site ?? product.site,
    client_id: product.clientId,
    redirect_uri: product.redirectUri,
  }
  if (nextRefreshExp !== undefined) next.refresh_token_expires_at = nextRefreshExp
  return next
}

export async function exchangeQwenworkPat(
  product: QwenworkProduct,
  pat: string,
  fetchImpl?: typeof fetch,
): Promise<QwenworkStoredCredential> {
  const trimmed = pat.trim()
  if (!trimmed) throw new Error('千问办公 PAT 不能为空')
  const fetcher = fetchImpl ?? getChannelFetcher(product.id)
  // 对齐 ref-qwenwork/src/protocol/auth/pat-exchange.ts：请求体字段为 personal_token。
  const response = await fetcher(`${product.gatewayBaseUrl}/api/v1/jobToken/exchange`, {
    method: 'POST',
    headers: baseHeaders(product, true),
    body: JSON.stringify({ personal_token: trimmed }),
    signal: combineAbortSignals([], SINGLE_REQUEST_TIMEOUT_MS),
  })
  if (!response.ok) {
    throw new Error(`千问办公 PAT 兑换失败（HTTP ${response.status}）`)
  }
  const root: unknown = await response.json()
  const record = isRecord(root) ? root : {}
  const inner = isRecord(record['data']) ? record['data'] : undefined
  const sources = inner ? [inner, record] : [record]
  return buildCredentialFromSources(product, sources, { nowMs: Date.now(), machineId: getOrCreateQwenworkMachineId() })
}

function tryDecryptAesGcm(c: Buffer, aesKey: Buffer): Record<string, unknown> | undefined {
  if (c.length < 29 || aesKey.length !== 32) return undefined
  try {
    const nonce = c.subarray(0, 12)
    const tag = c.subarray(c.length - 16)
    const ciphertext = c.subarray(12, c.length - 16)
    const decipher = createDecipheriv('aes-256-gcm', aesKey, nonce)
    decipher.setAuthTag(tag)
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
    const parsed: unknown = JSON.parse(plain)
    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

export function decryptAuthV2Buffer(raw: Buffer, aesKey: Buffer): Record<string, unknown> | undefined {
  // 移植自真机验证脚本 qw-probe.mjs：二进制头长度可能是 3/4/5 字节，或 base64 文本形态。
  const candidates = [raw.subarray(4), raw.subarray(3), raw.subarray(5)]
  for (const c of candidates) {
    const result = tryDecryptAesGcm(c, aesKey)
    if (result) return result
  }
  if (raw.subarray(0, 3).toString('ascii') === 'v10') {
    const txt = raw.toString('utf8').replace(/^v10\.?/, '').trim()
    const result = tryDecryptAesGcm(Buffer.from(txt, 'base64'), aesKey)
    if (result) return result
  }
  return undefined
}

const execFileAsync = promisify(execFile)

async function dpapiUnprotectToBase64(cipherBlobB64: string): Promise<Buffer> {
  const psCode = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.Security',
    '$keyBlob = [Convert]::FromBase64String(\'' + cipherBlobB64 + '\')',
    "if ($keyBlob.Length -gt 5 -and [Text.Encoding]::ASCII.GetString($keyBlob, 0, 5) -eq 'DPAPI') { $keyBlob = $keyBlob[5..($keyBlob.Length - 1)] }",
    '$key = [System.Security.Cryptography.ProtectedData]::Unprotect($keyBlob, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Console]::Out.Write([Convert]::ToBase64String($key))',
  ].join('\n')
  const encoded = Buffer.from(psCode, 'utf16le').toString('base64')
  const { stdout } = await execFileAsync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
    encoding: 'utf8',
    timeout: 20_000,
    windowsHide: true,
  })
  const out = String(stdout).trim()
  const keyBuf = Buffer.from(out, 'base64')
  if (keyBuf.length !== 32) throw new Error('DPAPI 解出的 AES 密钥长度非 32 字节')
  return keyBuf
}

/**
 * 桌面登录态「站点归属」判据（防双站串用）。
 *
 * 为什么必须有这一道：桌面端 `auth-v2.dat` 是同一份 Electron safeStorage 结构，
 * 国内站与国际站的 token 无法从密文格式上区分；只按目录找文件（或只信任 product.*
 * 元数据）会把国际站的 token 盖成 `site:'cn'` 塞进国内站凭据里。
 *
 * 判据只认**明确表态**的信号（来源目录由 `desktopUserDataDirs` 各自独占）：
 * - 明文 `endpoints.apiOrigin` / `endpoints.authOrigin` / `openApiBase` 等 URL 的 host；
 * - JWT claim `iss` 的 host；
 * - JWT claim / 明文的 `client_id`（含 `clientId` / `azp` / `aud`）与两站 clientId 的精确匹配；
 * - 明文或 claim 的 `site` 字段（`cn` / `intl`）。
 * 没有表态（老版本没有这些字段）时**不拒绝**（否则会误伤真实账号）；表态与当前
 * product 不一致时直接拒绝并给出可操作提示。
 */
function siteOfHost(host: string): 'cn' | 'intl' | undefined {
  const h = host.toLowerCase()
  if (h === 'qwenwork.cn' || h.endsWith('.qwenwork.cn')) return 'cn'
  if (h === 'qwenwork.ai' || h.endsWith('.qwenwork.ai')) return 'intl'
  return undefined
}

function siteOfOriginish(value: unknown): 'cn' | 'intl' | undefined {
  if (typeof value !== 'string' || value.trim() === '') return undefined
  try {
    return siteOfHost(new URL(value.trim()).hostname)
  } catch {
    return undefined
  }
}

function siteOfClientId(value: unknown): 'cn' | 'intl' | undefined {
  if (typeof value !== 'string') return undefined
  const v = value.trim()
  if (v === QWENWORK.clientId) return 'cn'
  if (v === QWENWORKINTL.clientId) return 'intl'
  return undefined
}

function siteOfSiteField(value: unknown): 'cn' | 'intl' | undefined {
  if (typeof value !== 'string') return undefined
  const v = value.trim().toLowerCase()
  if (v === 'cn') return 'cn'
  if (v === 'intl') return 'intl'
  return undefined
}

export function desktopCredentialOwnershipMismatch(
  product: QwenworkProduct,
  decrypted: Record<string, unknown>,
  claims: Record<string, unknown>,
): string | undefined {
  const signals: Array<{ source: string; site: 'cn' | 'intl' }> = []
  const add = (source: string, site: 'cn' | 'intl' | undefined): void => {
    if (site !== undefined) signals.push({ source, site })
  }

  const endpoints = isRecord(decrypted['endpoints']) ? decrypted['endpoints'] : undefined
  if (endpoints !== undefined) {
    add('endpoints.apiOrigin', siteOfOriginish(endpoints['apiOrigin']))
    add('endpoints.authOrigin', siteOfOriginish(endpoints['authOrigin']))
    add('endpoints.openApiBase', siteOfOriginish(endpoints['openApiBase']))
    add('endpoints.site', siteOfSiteField(endpoints['site']))
  }
  add('openApiBase', siteOfOriginish(decrypted['openApiBase']))
  add('decrypted.site', siteOfSiteField(decrypted['site']))
  add('decrypted.client_id', siteOfClientId(decrypted['client_id']))
  add('decrypted.clientId', siteOfClientId(decrypted['clientId']))

  add('claims.iss', siteOfOriginish(claims['iss']))
  add('claims.site', siteOfSiteField(claims['site']))
  add('claims.siteId', siteOfSiteField(claims['siteId']))
  for (const key of ['client_id', 'clientId', 'azp'] as const) {
    add(`claims.${key}`, siteOfClientId(claims[key]))
  }
  const aud = claims['aud']
  if (Array.isArray(aud)) {
    for (const item of aud) add('claims.aud', siteOfClientId(item))
  } else {
    add('claims.aud', siteOfClientId(aud))
  }

  const conflicting = signals.filter((s) => s.site !== product.site)
  if (conflicting.length === 0) return undefined
  const first = conflicting[0]!
  const otherSite = first.site === 'cn' ? '国内站' : '国际站'
  const ownSite = product.site === 'cn' ? '国内站' : '国际站'
  return `桌面登录态属于${otherSite}（依据 ${first.source}），与当前渠道（${ownSite}）不一致，已拒绝导入；请用${ownSite}桌面端登录，或改用网页授权 / PAT 登录`
}

export async function importQwenworkDesktopCredential(
  product: QwenworkProduct,
  options?: { appDataDir?: string; fetchImpl?: typeof fetch; aesKey?: Buffer },
): Promise<{ ok: boolean; credential?: QwenworkStoredCredential; reason?: string }> {
  const appDataDir = options?.appDataDir ?? process.env['APPDATA'] ?? ''
  if (!appDataDir) return { ok: false, reason: '未找到 APPDATA 目录' }

  let authFile = ''
  let localStateFile = ''
  for (const dirName of product.desktopUserDataDirs) {
    const userDir = join(appDataDir, dirName)
    const authCandidate = join(userDir, 'auth-v2.dat')
    const localCandidate = join(userDir, 'Local State')
    if (existsSync(authCandidate) && existsSync(localCandidate)) {
      authFile = authCandidate
      localStateFile = localCandidate
      break
    }
  }
  if (!authFile || !localStateFile) {
    const dirs = product.desktopUserDataDirs.map((d) => `%APPDATA%\\${d}`).join(' 或 ')
    const hint = product.site === 'cn'
      ? '（若本机只装了国际站桌面端，请改用「千问办公 (国际版)」渠道导入或网页授权 / PAT 登录）'
      : ''
    return { ok: false, reason: `未在${dirs} 找到桌面端 auth-v2.dat 与 Local State 文件：请确认本机已安装并登录对应站点的千问办公桌面端${hint}` }
  }

  let aesKey = options?.aesKey
  if (!aesKey) {
    if (process.platform !== 'win32') {
      return { ok: false, reason: '当前平台不支持 DPAPI 自动读取桌面密钥' }
    }
    try {
      const localState: unknown = JSON.parse(readFileSync(localStateFile, 'utf8'))
      const encryptedKeyB64 = isRecord(localState) && isRecord(localState['os_crypt'])
        ? asNonEmptyString(localState['os_crypt']['encrypted_key'])
        : undefined
      if (!encryptedKeyB64) return { ok: false, reason: 'Local State 缺少 os_crypt.encrypted_key' }
      const rawKeyBlob = Buffer.from(encryptedKeyB64, 'base64')
      const cipherBlob = rawKeyBlob.subarray(0, 5).toString('ascii') === 'DPAPI' ? rawKeyBlob.subarray(5) : rawKeyBlob
      aesKey = await dpapiUnprotectToBase64(cipherBlob.toString('base64'))
    } catch (dpErr) {
      return { ok: false, reason: 'DPAPI 解密密钥失败' }
    }
  }

  const decrypted = decryptAuthV2Buffer(readFileSync(authFile), aesKey)
  if (!decrypted) return { ok: false, reason: 'auth-v2.dat 解密失败' }

  const token = typeof decrypted['token'] === 'string' ? decrypted['token'].trim() : ''
  if (!token || token === PLACEHOLDER_DESKTOP_TOKEN) {
    return { ok: false, reason: '桌面凭据为占位 token，请先在桌面端完成登录' }
  }
  const claims = decodeJwtPayload(token)
  if (!claims || token.split('.').length !== 3) {
    return { ok: false, reason: '桌面凭据 token 不是有效的 JWT' }
  }
  const ownershipMismatch = desktopCredentialOwnershipMismatch(product, decrypted, claims)
  if (ownershipMismatch !== undefined) {
    return { ok: false, reason: ownershipMismatch }
  }

  const refreshToken = asNonEmptyString(decrypted['refreshToken']) ?? asNonEmptyString(decrypted['refresh_token']) ?? ''
  const nowMs = Date.now()
  const expiresAt = resolveExpiryMs(decrypted['expiresAt'] ?? decrypted['expires_at'], undefined, claims['exp'], nowMs) ?? nowMs
  const orgId = asNonEmptyString(claims['biz_org_id']) ?? asNonEmptyString(claims['org_id'])
  const teamId = asNonEmptyString(claims['team_id'])
  const explicitTarget = decrypted['target'] === 'biz' || decrypted['target'] === 'c'
    ? decrypted['target']
    : decrypted['accountTarget'] === 'biz' || decrypted['accountTarget'] === 'c'
      ? decrypted['accountTarget']
      : undefined
  const target: 'c' | 'biz' = explicitTarget ?? (orgId || teamId ? 'biz' : 'c')
  const deviceId = asNonEmptyString(decrypted['loginDeviceId']) ?? asNonEmptyString(decrypted['login_device_id']) ?? getOrCreateQwenworkMachineId()
  const credential: QwenworkStoredCredential = {
    access_token: token,
    refresh_token: refreshToken,
    expires_at: expiresAt,
    client_id: product.clientId,
    redirect_uri: product.redirectUri,
    site: product.site,
    login_device_id: deviceId,
    target,
  }
  if (teamId) credential.team_id = teamId
  if (typeof claims['sub'] === 'string') credential.sub = claims['sub']
  if (typeof claims['user_id'] === 'string') credential.user_id = claims['user_id']

  if (expiresAt <= nowMs + 60_000 && refreshToken) {
    try {
      const refreshed = await refreshQwenworkCredential(product, credential, options?.fetchImpl)
      return { ok: true, credential: refreshed }
    } catch {
      return { ok: false, reason: '桌面登录态已过期且自动续期失败，请重新登录' }
    }
  }

  return { ok: true, credential }
}
