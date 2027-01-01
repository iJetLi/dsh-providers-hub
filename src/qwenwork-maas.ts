/**
 * src/qwenwork-maas.ts —— QwenWork MaaS Session Broker
 *
 * 协议行为对齐参考实现（MIT）：
 * - ref-qwenwork/src/protocol/maas/session-broker.ts：
 *   · T1 → POST {gatewayBaseUrl}/api/desktop-sessions
 *     body: { session_id, client_type: 'desktop', client_version }，Bearer 为 T1；
 *     响应字段 access_token / base_url / expires_at_ms / ttl_ms，兼容 data 包裹。
 *   · ttl/2 轮换：now - mintedAtMs >= ttlMs / 2 时
 *     POST {baseUrl}/v1/access-tokens/exchange（Bearer 为旧 T2，body { session_id }）；
 *     响应缺 expires_at_ms / ttl_ms 时按原 ttl_ms 顺延；轮换失败回退 desktop-sessions 重铸（Spec 2.3）。
 *   · 不写死任何 maasBaseUrl（base_url 必须由响应下发）。
 * - ref-qwenwork/src/protocol/headers.ts：
 *   · DESKTOP_CLIENT_REQUEST_SOURCE = 'qwenwork_desktop'
 *   · buildMaasRequestHeaders 的 x-mm-* 头与 device-type 映射。
 */

import { createHash, randomUUID } from 'node:crypto'
import { getChannelFetcher } from './channel-http-client.js'

export interface MaasSessionCredential {
  accessToken: string
  baseUrl: string
  sessionId: string
  expiresAtMs: number
  ttlMs: number
}

/** 与 QwenworkProduct 结构兼容的最小产品配置（避免并行任务文件耦合）。 */
export interface QwenworkMaasProductLike {
  /**
   * 渠道 id（**必填**）：`pickFetch` 的最后一道兜底按它取隔离池。
   * ⚠️ 可选会给「少传一个 `fetchImpl`」留出静默回落到 `globalThis.fetch` 的口子 ——
   * 那正是本 PR 在消的东西（README 红线：严禁也不读取 `HTTP_PROXY`，必须走隔离池）。
   */
  id: string
  gatewayBaseUrl: string
  clientVersion: string
  userAgent: string
}

export interface QwenworkMaasBrokerOptions {
  product: QwenworkMaasProductLike
  getHostToken: () => Promise<{ token: string; accountKey: string; endpoint: string }>
  fetchForEndpoint?: (endpoint: string) => typeof fetch
  now?: () => number
  /** 显式注入 fetch（低于 fetchForEndpoint；优先级：fetchForEndpoint > fetchImpl > getChannelFetcher(product.id)），便于测试或自定义代理。 */
  fetchImpl?: typeof fetch
  /** 换票 T1 被服务端拒绝（401/403）时回调；返回 true 表示已刷新 T1，broker 会重新 getHostToken 重试一次。 */
  onHostAuthFailure?: (host: { token: string; accountKey: string; endpoint: string }) => Promise<boolean>
}

const DESKTOP_CLIENT_REQUEST_SOURCE = 'qwenwork_desktop'
const DEFAULT_TTL_MS = 3_600_000
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** 带 HTTP 状态码的错误，便于上层识别 401/403 触发重试。 */
/** 错误消息里只保留 origin + pathname（去掉 query/hash 与可能的长参数）。 */
function safeUrlForLog(raw: string): string {
  try { const u = new URL(raw); return `${u.origin}${u.pathname}` } catch { return '<invalid-url>' }
}

export class QwenworkMaasHttpError extends Error {
  readonly status: number
  readonly body: string
  readonly code?: string

  constructor(message: string, status: number, body: string, code?: string) {
    super(message)
    this.name = 'QwenworkMaasHttpError'
    this.status = status
    this.body = body
    if (code !== undefined) this.code = code
  }
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex')
}

/**
 * 规范化桌面端 session_id：
 * - 空值 / 空白返回 undefined；
 * - 标准 UUID 转小写返回；
 * - 非 UUID 字符串映射为稳定、符合 RFC4122 v5 版本位与 variant 位的 UUID。
 */
export function normalizeDesktopSessionUuid(sessionId?: string): string | undefined {
  const trimmed = sessionId?.trim()
  if (!trimmed) return undefined
  if (UUID_RE.test(trimmed)) return trimmed.toLowerCase()
  const bytes = createHash('sha256').update(`dsh-qwenwork-session:${trimmed}`, 'utf8').digest().subarray(0, 16)
  bytes[6] = (bytes[6] & 0x0f) | 0x50 // version 5
  bytes[8] = (bytes[8] & 0x3f) | 0x80 // variant 10xx
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function resolveDeviceType(): string {
  switch (process.platform) {
    case 'win32':
      return 'windows'
    case 'darwin':
      return 'macos'
    case 'linux':
      return 'linux'
    default:
      return 'unknown'
  }
}

/** 对齐 ref-qwenwork/src/protocol/headers.ts 的 buildMaasRequestHeaders。 */
export function maasRequestHeaders(params: {
  token: string
  sessionId: string
  userAgent: string
  anthropicVersion?: string
  accept?: string
  extraHeaders?: Record<string, string>
}): Record<string, string> {
  return {
    ...params.extraHeaders,
    Authorization: `Bearer ${params.token}`,
    'Content-Type': 'application/json',
    Accept: params.accept ?? 'text/event-stream',
    'x-session-id': params.sessionId,
    'x-mm-client-request-id': randomUUID(),
    'x-mm-client-trace-id': randomUUID().replaceAll('-', ''),
    'x-mm-client-request-source': DESKTOP_CLIENT_REQUEST_SOURCE,
    'x-mm-device-type': resolveDeviceType(),
    ...(params.userAgent ? { 'User-Agent': params.userAgent } : {}),
    ...(params.anthropicVersion ? { 'anthropic-version': params.anthropicVersion } : {}),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 同时支持顶层字段与 data 嵌套字段（顶层优先）。 */
function unwrapField(payload: unknown, key: string): unknown {
  if (!isRecord(payload)) return undefined
  if (payload[key] !== undefined && payload[key] !== null) return payload[key]
  if (isRecord(payload.data)) return payload.data[key]
  return undefined
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

/** 去掉末尾斜杠与末尾 /v1（含 /v1/），并严格限制为 http(s) URL。 */
function normalizeMaasBaseUrl(raw: string): string {
  let base = raw.trim().replace(/\/+$/, '')
  base = base.replace(/\/v1$/i, '').replace(/\/+$/, '')
  let parsed: URL
  try {
    parsed = new URL(base)
  } catch {
    throw new Error(`Invalid MaaS base_url (not a valid URL): ${raw}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid MaaS base_url protocol (only http/https allowed): ${raw}`)
  }
  return base
}

/** host.endpoint 为合法 http(s) URL 时优先作为网关 origin，否则回退 product.gatewayBaseUrl。 */
function resolveGatewayOrigin(hostEndpoint: string, fallbackGateway: string): string {
  const trimmed = hostEndpoint.trim().replace(/\/+$/, '')
  if (trimmed) {
    try {
      const parsed = new URL(trimmed)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return trimmed
    } catch {
      // 非 URL 字符串（如测试标签 "ep-cn"）走 product.gatewayBaseUrl
    }
  }
  return fallbackGateway.replace(/\/+$/, '')
}

const MIN_TTL_MS = 30_000
/** 非 *_ms 键名的 TTL 数值低于该阈值时按秒解释（>= 阈值视为已是毫秒）。 */
const TTL_SECONDS_THRESHOLD = 100_000

/**
 * 兼容 ttl_ms、ttlMs（毫秒）与 ttl、expires_in（非 *_ms 键名）。
 * 单位归一：来源键名非 *_ms 且数值 < 100000 时按秒转毫秒（如 ttl: 90000 → 90000000ms），
 * >= 100000 视为毫秒保持（如 ttl: 120000 → 120000ms）。
 * 明确的 ttl_ms/ttlMs 若数值异常小（< 1000）夹紧到 MIN_TTL_MS，防止 1.8s 过度轮换。
 */
function extractTtlMs(payload: unknown): number | undefined {
  for (const key of ['ttl_ms', 'ttlMs']) {
    const ms = positiveNumber(unwrapField(payload, key))
    if (ms !== undefined) return ms < 1000 ? MIN_TTL_MS : ms
  }
  for (const key of ['expires_in', 'ttl']) {
    const value = positiveNumber(unwrapField(payload, key))
    if (value !== undefined) return value < TTL_SECONDS_THRESHOLD ? value * 1000 : value
  }
  return undefined
}

/** 兼容 expires_at_ms、expiresAtMs、expires_at（<1e11 视为秒级 Unix 时间戳乘 1000）。 */
function readExpiresAtMs(payload: unknown): number | undefined {
  const ms = positiveNumber(unwrapField(payload, 'expires_at_ms')) ?? positiveNumber(unwrapField(payload, 'expiresAtMs'))
  if (ms !== undefined) return ms < 1e11 ? ms * 1000 : ms
  const raw = positiveNumber(unwrapField(payload, 'expires_at'))
  if (raw === undefined) return undefined
  return raw < 1e11 ? raw * 1000 : raw
}

function sanitizeErrorBody(raw: string): string {
  return raw.replace(/Bearer\s+[^\s"']+/gi, 'Bearer <redacted>').slice(0, 500)
}

function extractErrorCode(text: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(text)
    const raw = unwrapField(parsed, 'code') ?? unwrapField(parsed, 'error_code')
    return typeof raw === 'string' && raw.trim() !== '' ? raw : undefined
  } catch {
    return undefined
  }
}

interface CachedSession {
  credential: MaasSessionCredential
  mintedAtMs: number
}

interface HostTokenInfo {
  token: string
  accountKey: string
  endpoint: string
}

export class QwenworkMaasSessionBroker {
  private readonly options: QwenworkMaasBrokerOptions
  /** 以 accountKey + 规范化 sessionUuid 为主键，避免 T1 刷新后堆积孤儿缓存。 */
  private readonly cache = new Map<string, CachedSession>()
  private readonly inflight = new Map<string, Promise<MaasSessionCredential>>()
  /** 每个缓存键的代次：invalidate 命中时递增，迟到结果绝不写回共享缓存。 */
  private readonly generations = new Map<string, number>()
  private defaultSessionId: string | undefined

  constructor(options: QwenworkMaasBrokerOptions) {
    this.options = options
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now()
  }

  /** fetchForEndpoint 用于按 host.endpoint 获取底层 fetch（如代理/特殊 TLS 配置）。 */
  private pickFetch(endpoint: string): typeof fetch {
    if (this.options.fetchForEndpoint) return this.options.fetchForEndpoint(endpoint)
    if (this.options.fetchImpl) return this.options.fetchImpl
    // 到这一步 `product.id` 已是必填 ⇒ 永远走隔离池，不再有裸 fetch 兜底。
    return getChannelFetcher(this.options.product.id)
  }

  private cacheKey(host: HostTokenInfo, sessionUuid: string): string {
    // 键同时包含账号身份与 T1 指纹：同账号 T1 刷新走轮换复用 baseUrl 语义由 invalidate 触发重铸，
    // 不同 T1（跨账号或刷新）绝不直接串用旧 token；同 accountKey 的旧键由 pruneStaleKeys 回收。
    const identity = host.accountKey && host.accountKey.trim() !== ''
      ? host.accountKey
      : 'anon'
    return `${identity}:${sessionUuid}:${sha256Hex(host.token).slice(0, 16)}`
  }

  private pruneStaleKeys(host: HostTokenInfo, sessionUuid: string, keepKey: string): void {
    if (!host.accountKey) return
    const prefix = `${host.accountKey}:${sessionUuid}:`
    for (const key of [...this.cache.keys(), ...this.inflight.keys()]) {
      if (!key.startsWith(prefix) || key === keepKey) continue
      // 仅清理非在途的过期/旧缓存键，避免打断其他仍引用旧 token 的在途调用；
      // 旧键对应的代次条目一并回收（在途键的代次由 finally 在结束时回收）。
      if (!this.inflight.has(key)) {
        this.cache.delete(key)
        this.generations.delete(key)
      }
    }
  }

  async resolve(sessionId?: string, signal?: AbortSignal): Promise<MaasSessionCredential> {
    const normalized = normalizeDesktopSessionUuid(sessionId)
    if (normalized === undefined) {
      this.defaultSessionId ??= randomUUID()
    }
    const sessionUuid = normalized ?? (this.defaultSessionId as string)

    let retriedAfterHostRefresh = false
    for (;;) {
      const host = await this.options.getHostToken()
      const key = this.cacheKey(host, sessionUuid)
      this.pruneStaleKeys(host, sessionUuid, key)
      const generation = this.generations.get(key) ?? 0

      const cached = this.cache.get(key)
      if (cached && !this.needsRotation(cached)) {
        return { ...cached.credential }
      }

      const pending = this.inflight.get(key)
      if (pending) return pending

      // 外层统一负责写回与清理：仅当当前 inflight 仍是本 task 且代次未变才落缓存。
      const task: Promise<MaasSessionCredential> = this.loadOrRotate(host, sessionUuid, cached, signal)
        .then((entry) => {
          if (this.inflight.get(key) === task && (this.generations.get(key) ?? 0) === generation) {
            this.cache.set(key, entry)
          }
          return { ...entry.credential }
        })
        .finally(() => {
          if (this.inflight.get(key) === task) {
            this.inflight.delete(key)
            // 代次只对仍在途的键有意义：本任务结束且未落缓存（被 invalidate 抢先或失败）时回收代次条目，
            // 防止 generations 随 T1 轮换/失效次数无界增长。
            if (!this.cache.has(key)) this.generations.delete(key)
          }
        })

      this.inflight.set(key, task)
      try {
        return await task
      } catch (err) {
        const isAuthFailure = err instanceof QwenworkMaasHttpError && (err.status === 401 || err.status === 403)
        const callback = this.options.onHostAuthFailure
        if (!isAuthFailure || retriedAfterHostRefresh || !callback || signal?.aborted) throw err
        retriedAfterHostRefresh = true
        const refreshed = await callback({ token: host.token, accountKey: host.accountKey, endpoint: host.endpoint })
        if (!refreshed) throw err
        // 循环回到顶部重新 getHostToken 获取新 T1，并在新 cacheKey 下重试一次
      }
    }
  }

  /** 与 resolve 等价的别名，保持并行契约中 getSession(sessionId?) 调用方式兼容。 */
  getSession(sessionId?: string, signal?: AbortSignal): Promise<MaasSessionCredential> {
    return this.resolve(sessionId, signal)
  }

  private needsRotation(cached: CachedSession): boolean {
    const nowMs = this.now()
    const { expiresAtMs, ttlMs } = cached.credential
    // ttl/2 轮换判据：提前留出 ttlMs/2 的安全余量（expiresAtMs - now <= ttlMs/2）
    const halfTtl = ttlMs > 0 ? ttlMs / 2 : 0
    return nowMs >= cached.mintedAtMs + halfTtl || (expiresAtMs > 0 && nowMs >= expiresAtMs - halfTtl)
  }

  private async loadOrRotate(
    host: HostTokenInfo,
    sessionUuid: string,
    cached: CachedSession | undefined,
    signal?: AbortSignal,
  ): Promise<CachedSession> {
    if (cached) {
      try {
        return await this.exchangeAccessToken(host.endpoint, cached.credential, sessionUuid, signal)
      } catch (err) {
        if (signal?.aborted) throw err
        // Spec 2.3：轮换失败则重新走 desktop-sessions 铸新 T2
      }
    }
    return this.mintDesktopSession(host.endpoint, host.token, sessionUuid, signal)
  }

  private async postJson(
    endpoint: string,
    url: string,
    bearer: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs = 15_000,
  ): Promise<unknown> {
    const fetchFn = this.pickFetch(endpoint)
    const headers: Record<string, string> = {
      Authorization: `Bearer ${bearer}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'x-mm-client-request-source': DESKTOP_CLIENT_REQUEST_SOURCE,
    }
    if (this.options.product.userAgent) headers['User-Agent'] = this.options.product.userAgent

    const timeoutController = new AbortController()
    const timer = setTimeout(() => timeoutController.abort(new Error('timeout')), timeoutMs)
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutController.signal]) : timeoutController.signal
    let res: Response
    let text: string
    try {
      res = await fetchFn(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: combinedSignal,
      })
      text = await res.text()
    } catch (err) {
      if (timeoutController.signal.aborted && !signal?.aborted) {
        throw new QwenworkMaasHttpError(
          `QwenWork MaaS request timed out after ${timeoutMs}ms at ${safeUrlForLog(url)}`,
          408,
          '',
          'TIMEOUT',
        )
      }
      throw err
    } finally {
      clearTimeout(timer)
    }
    if (res.status !== 200 && res.status !== 201) {
      throw new QwenworkMaasHttpError(
        `QwenWork MaaS request failed (HTTP ${res.status}) at ${safeUrlForLog(url)}`,
        res.status,
        sanitizeErrorBody(text),
        extractErrorCode(text),
      )
    }
    try {
      return JSON.parse(text) as unknown
    } catch {
      throw new Error(`QwenWork MaaS response is not valid JSON (HTTP ${res.status}) at ${safeUrlForLog(url)}`)
    }
  }

  private async mintDesktopSession(
    endpoint: string,
    t1Token: string,
    sessionUuid: string,
    signal?: AbortSignal,
  ): Promise<CachedSession> {
    const gateway = resolveGatewayOrigin(endpoint, this.options.product.gatewayBaseUrl)
    const payload = await this.postJson(
      endpoint,
      `${gateway}/api/desktop-sessions`,
      t1Token,
      {
        session_id: sessionUuid,
        client_type: 'desktop',
        client_version: this.options.product.clientVersion,
      },
      signal,
    )

    const accessToken = nonEmptyString(unwrapField(payload, 'access_token'))
    if (!accessToken) throw new Error('desktop-sessions response missing access_token')
    const baseUrlRaw = nonEmptyString(unwrapField(payload, 'base_url'))
    if (!baseUrlRaw) throw new Error('desktop-sessions response missing base_url')
    const baseUrl = normalizeMaasBaseUrl(baseUrlRaw)

    const nowMs = this.now()
    const respExpiresAt = readExpiresAtMs(payload)
    const ttlMs =
      extractTtlMs(payload) ??
      (respExpiresAt !== undefined && respExpiresAt > nowMs ? respExpiresAt - nowMs : DEFAULT_TTL_MS)
    const expiresAtMs = respExpiresAt ?? nowMs + ttlMs
    const respSessionId = normalizeDesktopSessionUuid(nonEmptyString(unwrapField(payload, 'session_id')))

    return {
      mintedAtMs: nowMs,
      credential: {
        accessToken,
        baseUrl,
        sessionId: respSessionId ?? sessionUuid,
        expiresAtMs,
        ttlMs,
      },
    }
  }

  private async exchangeAccessToken(
    endpoint: string,
    current: MaasSessionCredential,
    sessionUuid: string,
    signal?: AbortSignal,
  ): Promise<CachedSession> {
    const payload = await this.postJson(
      endpoint,
      `${current.baseUrl}/v1/access-tokens/exchange`,
      current.accessToken,
      { session_id: current.sessionId || sessionUuid, ttl_ms: current.ttlMs },
      signal,
    )
    const accessToken = nonEmptyString(unwrapField(payload, 'access_token'))
    if (!accessToken) throw new Error('access-tokens/exchange response missing access_token')

    const nowMs = this.now()
    const ttlMs = extractTtlMs(payload) ?? current.ttlMs
    const expiresAtMs = readExpiresAtMs(payload) ?? nowMs + ttlMs

    return {
      mintedAtMs: nowMs,
      credential: {
        accessToken,
        baseUrl: current.baseUrl,
        sessionId: current.sessionId,
        expiresAtMs,
        ttlMs,
      },
    }
  }

  invalidate(sessionId?: string, accessToken?: string): void {
    const normalized = sessionId !== undefined ? normalizeDesktopSessionUuid(sessionId) : undefined

    const matches = (key: string, entry?: CachedSession): boolean => {
      if (normalized !== undefined && !key.includes(`:${normalized}:`)) return false
      if (accessToken !== undefined && (entry === undefined || entry.credential.accessToken !== accessToken)) return false
      return true
    }

    // 传入 accessToken 时，若缓存里没有或 token 不匹配，但当前在途请求可能代表已刷新 token，也不应打断在途。
    for (const key of new Set([...this.cache.keys(), ...this.inflight.keys()])) {
      if (!matches(key, this.cache.get(key))) continue
      this.cache.delete(key)
      if (this.inflight.has(key)) {
        // 在途任务仍在跑：递增代次阻止迟到结果写回共享缓存，代次由任务 finally 回收。
        this.generations.set(key, (this.generations.get(key) ?? 0) + 1)
      } else {
        // 无在途任务：没有迟到结果需要拦截，直接删除代次条目避免只增不删。
        this.generations.delete(key)
      }
    }
  }
}
