/**
 * Today（`todayai.cn` / `today.ai`）上游协议、Cookie 清洗与 JWT 会话交换。
 *
 * 移植自 `cpa-today-plugin`（`internal/today/cookie.go` & `internal/today/client.go`）：
 *
 * 1. 认证链：
 *    浏览器 session cookie (`__Secure-better-auth.session_token`)
 *      -> POST `{appBase}/api/token` `{ audience: apiBase, expiresIn: 3600 }` -> `{ token, expiresIn }`
 *      -> `Authorization: Bearer <JWT>` 请求 `{apiBase}/v1/*`
 * 2. 对话链（非 OpenAI 协议、无 SSE，需轮询）：
 *    - `PUT /v1/model-services/selection` `{ optionId }` 切换模型
 *    - `POST /v1/messages` `{ content, messageType: "text", clientMessageId, channel: "main" }` -> `{ threadId, messageId }`
 *    - `GET /v1/conversations/messages?isMainChat=true&limit=3` 轮询直到匹配 `threadId`、
 *      `role === 'assistant'` 且 `state === 'completed' || isFinal === true`
 * 3. 额度与模型清单：
 *    - GET /v1/model-services/catalog 与 GET /v1/pricing/status 分别提供模型目录和额度。
 *    - `GET /v1/users/me` -> `{ id, email, plan }`
 *
 * @module src/today.ts
 */

import { createHash, randomBytes } from 'node:crypto'
import {
  TODAY,
  TODAY_INTL,
  TODAY_KNOWN_MODELS,
  type TodayModelEntry,
  type TodayProduct,
  type TodayRealm,
} from './today-product.js'

/** Better Auth 在 HTTPS 下使用的主会话 Cookie 名。 */
export const TODAY_SESSION_COOKIE_NAME = '__Secure-better-auth.session_token'

/** 落盘在 DSH credentials store 中的 Today 账号凭据。 */
export interface TodayCredential {
  /** 规范化后的完整 Cookie 请求头串。 */
  readonly cookie_raw: string
  /** 站点域（`cn` = todayai.cn，`global` = today.ai）。 */
  readonly realm: TodayRealm
  readonly user_id?: string
  readonly email?: string
  readonly plan?: string
  readonly nickname?: string
}

/** 带有 HTTP 状态码的上游调用错误。 */
export class TodayUpstreamError extends Error {
  readonly status: number
  readonly retryAfterMs?: number

  constructor(message: string, status: number, retryAfterMs?: number) {
    super(message)
    this.name = 'TodayUpstreamError'
    this.status = status
    if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
      this.retryAfterMs = retryAfterMs
    }
  }
}

/** `normalizeTodayCookieInput` 返回结果。 */
export interface NormalizedTodayCookie {
  readonly header: string
  readonly realmHint?: TodayRealm
}

/** 内存缓存的 API JWT（避免每次调用都重打 `/api/token`）。 */
interface CachedJwtEntry {
  token: string
  expiresAtMs: number
}

/** 已确认的上游选中模型缓存。 */
interface CachedModelSelection {
  optionId: string
  checkedAtMs: number
}

const jwtCache = new Map<string, CachedJwtEntry>()
const selectedModelCache = new Map<string, CachedModelSelection>()
const extraCacheCleaners: Array<() => void> = []
const MODEL_SELECTION_TTL_MS = 10 * 60_000
const JWT_REFRESH_LEAD_MS = 60_000
const DEFAULT_HTTP_TIMEOUT_MS = 30_000

/** 注册需要随 `clearTodayRuntimeCaches` 一并清理的附属缓存回调。 */
export function registerTodayCacheCleaner(fn: () => void): void {
  extraCacheCleaners.push(fn)
}

/** 仅供单测清空运行时缓存。 */
export function clearTodayRuntimeCaches(): void {
  jwtCache.clear()
  selectedModelCache.clear()
  for (const clean of extraCacheCleaners) clean()
}

/** 计算凭据稳定指纹，用作 JWT / 模型选择缓存键与去重依据。 */
export function todayCredentialFingerprint(cookieRaw: string): string {
  return createHash('sha256').update(cookieRaw, 'utf8').digest('hex')
}

/** 按凭据身份或指纹生成简短账号标识后缀。 */
export function todayAccountSuffix(credential: Pick<TodayCredential, 'user_id' | 'cookie_raw'>): string {
  const seed = credential.user_id && credential.user_id.length > 0
    ? credential.user_id
    : credential.cookie_raw
  return createHash('sha256').update(seed, 'utf8').digest('hex').slice(0, 12)
}

/** 解析凭据 JSON 字符串；若非合法 TodayCredential 返回 `undefined`。 */
export function parseTodayCredential(
  raw: string | undefined | null,
  expectedRealm?: TodayRealm,
): TodayCredential | undefined {
  if (typeof raw !== 'string' || raw.trim().length === 0) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const o = parsed as Record<string, unknown>

  const rawCookie = typeof o.cookie_raw === 'string' && o.cookie_raw.trim().length > 0
    ? o.cookie_raw
    : typeof o.session === 'string' && o.session.trim().length > 0
      ? o.session
      : ''
  if (rawCookie.length === 0) return undefined

  const normalized = normalizeTodayCookieInput(rawCookie)
  if (normalized.header.length === 0) return undefined

  const rawRealm = typeof o.realm === 'string' ? o.realm.trim().toLowerCase() : ''
  if (rawRealm.length > 0 && rawRealm !== 'cn' && rawRealm !== 'global') return undefined

  let realm: TodayRealm
  if (rawRealm === 'cn' || rawRealm === 'global') {
    if (expectedRealm !== undefined && rawRealm !== expectedRealm) return undefined
    realm = rawRealm
  } else {
    if (normalized.realmHint !== undefined && expectedRealm !== undefined && normalized.realmHint !== expectedRealm) {
      return undefined
    }
    realm = normalized.realmHint ?? expectedRealm ?? 'global'
  }

  return {
    cookie_raw: normalized.header,
    realm,
    ...(typeof o.user_id === 'string' && o.user_id.length > 0 ? { user_id: o.user_id } : {}),
    ...(typeof o.email === 'string' && o.email.length > 0 ? { email: o.email } : {}),
    ...(typeof o.plan === 'string' && o.plan.length > 0 ? { plan: o.plan } : {}),
    ...(typeof o.nickname === 'string' && o.nickname.length > 0 ? { nickname: o.nickname } : {}),
  }
}

// ── Cookie 清洗与提取（移植自 cpa-today-plugin/internal/today/cookie.go） ──

const COOKIE_ATTR_KEYS = new Set([
  'path', 'domain', 'max-age', 'expires', 'samesite', 'httponly', 'secure', 'partitioned', 'priority',
])

function isCookieName(name: string): boolean {
  return name.length > 0 && /^[0-9A-Za-z!#$%&'*+\-.^_`|~]+$/.test(name)
}

function isCookieAttribute(seg: string): boolean {
  const eq = seg.indexOf('=')
  const key = (eq >= 0 ? seg.slice(0, eq) : seg).trim().toLowerCase()
  return COOKIE_ATTR_KEYS.has(key)
}

function isBetterAuthCookie(name: string): boolean {
  const lower = name.toLowerCase()
  return lower.includes('better-auth') || lower.includes('session_token') || lower.includes('session_data')
}

function unquoteOuter(s: string): string {
  if (s.length >= 2) {
    if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith('\'') && s.endsWith('\''))) {
      return s.slice(1, -1)
    }
  }
  return s
}

function removeAllWhitespace(s: string): string {
  return s.replace(/\s+/g, '')
}

function encodeBetterAuthValue(val: string): string {
  let decoded = val
  if (decoded.includes('%')) {
    try {
      decoded = decodeURIComponent(decoded)
    } catch {
      // 保留原始文本，避免畸形百分号转义抛出 URIError
    }
  }
  return encodeURIComponent(decoded)
}

function formatCookiePair(name: string, value: string): string {
  const cleanName = name.trim()
  let cleanVal = unquoteOuter(value.trim())
  if (isBetterAuthCookie(cleanName)) {
    cleanVal = encodeBetterAuthValue(cleanVal)
  }
  return `${cleanName}=${cleanVal}`
}

function stripCookieHeaderPrefix(s: string): { rest: string; stripped: boolean } {
  const trimmed = s.trim()
  const lower = trimmed.toLowerCase()
  if (lower.startsWith('cookie:')) {
    return { rest: trimmed.slice('cookie:'.length).trim(), stripped: true }
  }
  if (lower.startsWith('set-cookie:')) {
    return { rest: trimmed.slice('set-cookie:'.length).trim(), stripped: true }
  }
  return { rest: trimmed, stripped: false }
}

function parseCookieString(raw: string): string {
  let s = raw.trim().replace(/\r/g, '')
  for (;;) {
    const { rest, stripped } = stripCookieHeaderPrefix(s)
    if (!stripped) break
    s = rest
  }
  s = unquoteOuter(s.trim())
  if (s.length === 0) return ''

  if (s.includes(';')) {
    s = s.replace(/\n/g, ' ')
    const pairs: string[] = []
    const seen = new Map<string, number>()
    const pushDedup = (pair: string): void => {
      const eqIdx = pair.indexOf('=')
      const key = eqIdx > 0 ? pair.slice(0, eqIdx) : pair
      const prevIdx = seen.get(key)
      if (prevIdx !== undefined) {
        pairs[prevIdx] = pair
      } else {
        seen.set(key, pairs.length)
        pairs.push(pair)
      }
    }
    for (const rawSeg of s.split(';')) {
      const seg = rawSeg.trim()
      if (seg.length === 0 || isCookieAttribute(seg)) continue
      const eq = seg.indexOf('=')
      if (eq < 0) {
        if (pairs.length === 0) {
          pushDedup(formatCookiePair(TODAY_SESSION_COOKIE_NAME, removeAllWhitespace(seg)))
        }
        continue
      }
      const lhs = seg.slice(0, eq).trim()
      const rhs = seg.slice(eq + 1).trim()
      if (rhs.replace(/=+$/, '').length === 0 || !isCookieName(lhs)) {
        if (lhs.length > 0 && !COOKIE_ATTR_KEYS.has(lhs.toLowerCase())) {
          pushDedup(formatCookiePair(TODAY_SESSION_COOKIE_NAME, removeAllWhitespace(seg)))
        }
        continue
      }
      if (rhs.length > 0) {
        pushDedup(formatCookiePair(lhs, rhs))
      }
    }
    return pairs.join('; ')
  }

  const eq = s.indexOf('=')
  if (eq < 0) {
    const clean = removeAllWhitespace(unquoteOuter(s))
    return clean.length === 0 ? '' : formatCookiePair(TODAY_SESSION_COOKIE_NAME, clean)
  }
  const lhs = s.slice(0, eq).trim()
  const rhs = s.slice(eq + 1).trim()
  if (rhs.replace(/=+$/, '').length === 0 || !isCookieName(lhs)) {
    const clean = removeAllWhitespace(unquoteOuter(s))
    return clean.length === 0 ? '' : formatCookiePair(TODAY_SESSION_COOKIE_NAME, clean)
  }
  return formatCookiePair(lhs, removeAllWhitespace(unquoteOuter(rhs)))
}

function detectRealmHint(text: string): TodayRealm | undefined {
  const lower = text.toLowerCase()
  const hasCN = lower.includes('todayai.cn') || lower.includes('mytoday.cn')
  const hasGlobal = lower.includes('today.ai')
  if (hasCN && !hasGlobal) return 'cn'
  if (hasGlobal && !hasCN) return 'global'
  return undefined
}

function tryParseCookieJson(trimmed: string): { header: string; realmHint?: TodayRealm } | undefined {
  if (trimmed.startsWith('[')) {
    try {
      const items = JSON.parse(trimmed) as unknown
      if (Array.isArray(items)) {
        const pairs: string[] = []
        let realmHint: TodayRealm | undefined
        for (const item of items) {
          if (typeof item !== 'object' || item === null) continue
          const obj = item as Record<string, unknown>
          if (realmHint === undefined && typeof obj.domain === 'string') {
            realmHint = detectRealmHint(obj.domain)
          }
          const name = typeof obj.name === 'string' ? obj.name.trim() : ''
          const val = typeof obj.value === 'string' ? obj.value.trim() : ''
          if (name.length > 0 && val.length > 0 && isCookieName(name)) {
            pairs.push(formatCookiePair(name, val))
          }
        }
        return { header: pairs.join('; '), ...(realmHint ? { realmHint } : {}) }
      }
    } catch {
      return undefined
    }
  }
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>
      if (typeof obj !== 'object' || obj === null) return undefined
      let realmHint: TodayRealm | undefined
      if (typeof obj.realm === 'string') {
        const r = obj.realm.trim().toLowerCase()
        if (r === 'cn' || r === 'global') realmHint = r
      }
      if (realmHint === undefined && typeof obj.domain === 'string') {
        realmHint = detectRealmHint(obj.domain)
      }
      if (typeof obj.cookie_raw === 'string' && obj.cookie_raw.trim().length > 0) {
        const sub = normalizeTodayCookieInput(obj.cookie_raw)
        return { header: sub.header, ...(realmHint ?? sub.realmHint ? { realmHint: realmHint ?? sub.realmHint } : {}) }
      }
      if (typeof obj.session === 'string' && obj.session.trim().length > 0) {
        const sub = normalizeTodayCookieInput(obj.session)
        return { header: sub.header, ...(realmHint ?? sub.realmHint ? { realmHint: realmHint ?? sub.realmHint } : {}) }
      }
      if (typeof obj.name === 'string' && typeof obj.value === 'string'
        && obj.name.trim().length > 0 && obj.value.trim().length > 0) {
        return {
          header: formatCookiePair(obj.name.trim(), obj.value.trim()),
          ...(realmHint ? { realmHint } : {}),
        }
      }
      if (typeof obj.session === 'object' && obj.session !== null) {
        const sessObj = obj.session as Record<string, unknown>
        if (typeof sessObj.token === 'string' && sessObj.token.trim().length > 0) {
          return {
            header: formatCookiePair(TODAY_SESSION_COOKIE_NAME, sessObj.token.trim()),
            ...(realmHint ? { realmHint } : {}),
          }
        }
      }
    } catch {
      return undefined
    }
  }
  return undefined
}

function unescapeCmdCarets(s: string): string {
  const work = s.replace(/\^\r?\n/g, ' ')
  let out = ''
  for (let i = 0; i < work.length; i++) {
    if (work[i] === '^' && i + 1 < work.length) {
      out += work[i + 1]
      i++
      continue
    }
    out += work[i]
  }
  return out
}

function unescapeQuotes(s: string): string {
  return s.replace(/\\"/g, '"').replace(/\\'/g, '\'').replace(/\\\\/g, '\\')
}

function tryExtractFromCommand(s: string): string | undefined {
  let work = s
  if (work.toLowerCase().startsWith('curl') && work.includes('^')) {
    work = unescapeCmdCarets(work)
  }
  work = work.replace(/\\\r?\n/g, ' ')

  const parts: string[] = []
  const reCookieFlag = /(?:^|\s)(?:-b|--cookie)(?:=|\s+)(?:'([^']+)'|"((?:\\.|[^"\\])+)"|(\S+))/gi
  for (const m of work.matchAll(reCookieFlag)) {
    const val = (m[1] ?? (m[2] !== undefined ? unescapeQuotes(m[2]) : m[3]) ?? '').trim()
    if (val.length > 0) parts.push(val)
  }
  const reHeaderFlag = /(?:-H|--header)(?:=|\s+)(?:'(?:set-)?cookie\s*:\s*([^']+)'|"(?:set-)?cookie\s*:\s*((?:\\.|[^"\\])+)")/gi
  for (const m of work.matchAll(reHeaderFlag)) {
    const val = (m[1] ?? (m[2] !== undefined ? unescapeQuotes(m[2]) : '')).trim()
    if (val.length > 0) parts.push(val)
  }
  if (parts.length > 0) return parts.join('; ')

  const reFetchCookie = /["']cookie["']\s*:\s*(?:"((?:\\.|[^"\\])+)"|'((?:\\.|[^'\\])+)')/i
  const fetchMatch = reFetchCookie.exec(work)
  if (fetchMatch !== null) {
    const val = (fetchMatch[1] !== undefined ? unescapeQuotes(fetchMatch[1]) : unescapeQuotes(fetchMatch[2] ?? '')).trim()
    if (val.length > 0) return val
  }

  const rePsCookie = /System\.Net\.Cookie\(\s*"([^"]+)"\s*,\s*"([^"]*)"/gi
  const psParts: string[] = []
  for (const m of work.matchAll(rePsCookie)) {
    const k = m[1]?.trim() ?? ''
    const v = m[2]?.trim() ?? ''
    if (k.length > 0 && v.length > 0) psParts.push(`${k}=${v}`)
  }
  if (psParts.length > 0) return psParts.join('; ')

  return undefined
}

function tryExtractHeaderLines(s: string): string | undefined {
  if (!s.includes('\n')) return undefined
  const collected: string[] = []
  for (const rawLine of s.split('\n')) {
    const line = rawLine.replace(/\r$/, '').trim()
    if (line.length === 0) continue
    const { rest, stripped } = stripCookieHeaderPrefix(line)
    if (stripped && rest.length > 0) {
      const parsed = parseCookieString(rest)
      if (parsed.length > 0) collected.push(parsed)
    }
  }
  return collected.length > 0 ? collected.join('; ') : undefined
}

function tryExtractTabRows(s: string): string | undefined {
  if (!s.includes('\t')) return undefined
  const pairs: string[] = []
  for (const rawLine of s.split('\n')) {
    const line = rawLine.replace(/\r$/, '').trim()
    if (line.length === 0 || !line.includes('\t')) continue
    const cols = line.split('\t')
    if (cols.length < 2) continue
    const name = cols[0]?.trim() ?? ''
    const val = cols[1]?.trim() ?? ''
    if (name.length === 0 || val.length === 0 || name.toLowerCase() === 'name') continue
    if (isCookieName(name)) pairs.push(formatCookiePair(name, val))
  }
  return pairs.length > 0 ? pairs.join('; ') : undefined
}

/** 清洗用户粘贴的 Cookie 文本并提取站点域名提示（`cn` / `global`）。 */
export function normalizeTodayCookieInput(raw: string): NormalizedTodayCookie {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return { header: '' }
  const realmHint = detectRealmHint(trimmed)

  const fromJson = tryParseCookieJson(trimmed)
  if (fromJson !== undefined) {
    const hint = fromJson.realmHint ?? realmHint
    return { header: fromJson.header, ...(hint ? { realmHint: hint } : {}) }
  }

  const fromCmd = tryExtractFromCommand(trimmed)
  if (fromCmd !== undefined) {
    return { header: parseCookieString(fromCmd), ...(realmHint ? { realmHint } : {}) }
  }

  const fromHeaders = tryExtractHeaderLines(trimmed)
  if (fromHeaders !== undefined) {
    return { header: fromHeaders, ...(realmHint ? { realmHint } : {}) }
  }

  const fromTab = tryExtractTabRows(trimmed)
  if (fromTab !== undefined) {
    return { header: fromTab, ...(realmHint ? { realmHint } : {}) }
  }

  return { header: parseCookieString(trimmed), ...(realmHint ? { realmHint } : {}) }
}

/** 从响应头 Set-Cookie 提取 Better Auth 会话 Cookie。 */
export function extractTodayCookiesFromHeaders(headers: Headers): string {
  const rawList = typeof headers.getSetCookie === 'function'
    ? headers.getSetCookie()
    : headers.get('set-cookie') !== null
      ? [headers.get('set-cookie')!]
      : []
  const parts: string[] = []
  const seen = new Map<string, number>()
  for (const raw of rawList) {
    const segments = raw.split(';')
    const nv = segments[0]?.trim() ?? ''
    const eq = nv.indexOf('=')
    if (eq <= 0) continue
    const name = nv.slice(0, eq).trim()
    const val = nv.slice(eq + 1).trim()
    if (val.length === 0 || !isBetterAuthCookie(name)) continue
    const cleared = segments.slice(1).some((attr) => {
      const lower = attr.trim().toLowerCase()
      if (!lower.startsWith('max-age=')) return false
      const v = lower.slice('max-age='.length).trim()
      return v === '0' || v.startsWith('-')
    })
    if (cleared) continue
    const pair = formatCookiePair(name, val)
    const idx = seen.get(name)
    if (idx !== undefined) {
      parts[idx] = pair
    } else {
      seen.set(name, parts.length)
      parts.push(pair)
    }
  }
  return parts.join('; ')
}

/** 对 401/403 拒绝结果给出明确的中文排障提示。 */
export function diagnoseTodayCookieFailure(cookieHeader: string): string {
  const sessionValues: string[] = []
  for (const seg of cookieHeader.split(';')) {
    const s = seg.trim()
    const eq = s.indexOf('=')
    if (eq <= 0) continue
    const name = s.slice(0, eq).trim()
    let val = s.slice(eq + 1).trim()
    if (name.toLowerCase().includes('session_token') && val.length > 0) {
      try {
        val = decodeURIComponent(val)
      } catch {
        // 保留原值
      }
      sessionValues.push(val)
    }
  }
  if (sessionValues.length === 0) {
    return '未在粘贴内容中找到 __Secure-better-auth.session_token（请先在浏览器登录 todayai.cn 或 today.ai，再从 F12 → Application → Cookies 中复制该项）'
  }
  if (sessionValues.some((v) => v.includes('.'))) {
    return 'Cookie 已被上游拒绝（会话可能已过期或在浏览器中退出登录，请重新复制最新的 __Secure-better-auth.session_token）'
  }
  return 'session_token 缺少签名段（完整值形如 xxx.yyy=），请从浏览器 F12 → Application → Cookies 中复制完整的 __Secure-better-auth.session_token 值'
}

// ── 上游 HTTP 客户端 ──

function parseRetryAfterMs(headers: Headers): number | undefined {
  const raw = headers.get('retry-after')
  if (raw === null) return undefined
  const seconds = Number(raw.trim())
  if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000
  const dateMs = Date.parse(raw)
  if (Number.isFinite(dateMs) && dateMs > Date.now()) return dateMs - Date.now()
  return undefined
}

async function fetchJson(
  url: string,
  init: RequestInit,
  fetcher: typeof fetch,
  timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
): Promise<{ status: number; headers: Headers; text: string; json: unknown }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error(`request timeout after ${timeoutMs}ms`)), timeoutMs)
  const signal = init.signal === undefined || init.signal === null
    ? controller.signal
    : AbortSignal.any([init.signal, controller.signal])
  try {
    const response = await fetcher(url, { ...init, signal })
    const text = await response.text().catch(() => '')
    let json: unknown
    try {
      json = text.length > 0 ? JSON.parse(text) : undefined
    } catch {
      json = undefined
    }
    return { status: response.status, headers: response.headers, text, json }
  } finally {
    clearTimeout(timer)
  }
}

/** 用 session cookie 向 `{appBase}/api/token` 换出 API JWT（带缓存）。 */
export async function exchangeTodayJwt(
  credential: TodayCredential,
  product: TodayProduct,
  options: { fetcher?: typeof fetch; signal?: AbortSignal; forceRefresh?: boolean } = {},
): Promise<string> {
  const fetcher = options.fetcher ?? globalThis.fetch
  const fp = `${product.id}:${todayCredentialFingerprint(credential.cookie_raw)}`
  if (!options.forceRefresh) {
    const cached = jwtCache.get(fp)
    if (cached !== undefined && Date.now() + JWT_REFRESH_LEAD_MS < cached.expiresAtMs) {
      return cached.token
    }
  }
  const { status, text, json } = await fetchJson(
    `${product.appBase}/api/token`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: credential.cookie_raw,
        Origin: product.appBase,
        Referer: `${product.appBase}/`,
      },
      body: JSON.stringify({ audience: product.apiBase, expiresIn: 3600 }),
      ...(options.signal ? { signal: options.signal } : {}),
    },
    fetcher,
  )
  if (status === 401 || status === 403) {
    jwtCache.delete(fp)
    throw new TodayUpstreamError(`today session cookie rejected (${status}): ${text.slice(0, 200)}`, status)
  }
  if (status !== 200) {
    throw new TodayUpstreamError(`token exchange failed: HTTP ${status} ${text.slice(0, 200)}`, status)
  }
  const obj = (typeof json === 'object' && json !== null ? json : {}) as Record<string, unknown>
  const token = typeof obj.token === 'string' ? obj.token : ''
  if (token.length === 0) {
    throw new TodayUpstreamError(`token response missing token field: ${text.slice(0, 200)}`, 502)
  }
  const expiresIn = typeof obj.expiresIn === 'number' && obj.expiresIn > 0 ? obj.expiresIn : 3600
  jwtCache.set(fp, { token, expiresAtMs: Date.now() + expiresIn * 1000 })
  return token
}

/** 调用 `{apiBase}/v1/*`，遇到 401 时强制刷新一次 JWT 重试。 */
async function callTodayApi(
  credential: TodayCredential,
  product: TodayProduct,
  method: 'GET' | 'POST' | 'PUT',
  path: string,
  body: unknown,
  options: { fetcher?: typeof fetch; signal?: AbortSignal } = {},
): Promise<{ status: number; headers: Headers; text: string; json: unknown }> {
  const fetcher = options.fetcher ?? globalThis.fetch
  const modelService = path.startsWith('/v1/model-services/')
  const runOnce = async (forceRefresh: boolean) => {
    const jwt = await exchangeTodayJwt(credential, product, {
      fetcher,
      forceRefresh,
      ...(options.signal ? { signal: options.signal } : {}),
    })
    return await fetchJson(
      `${product.apiBase}${path}`,
      {
        method,
        headers: {
          Authorization: `Bearer ${jwt}`,
          ...(modelService ? {
            'X-Client-Platform': 'web',
            'X-App-Version': '2.0.0',
            'X-Client-Capabilities': 'pricing.model_options.v2',
            'Accept-Language': 'zh-CN',
            Origin: product.appBase,
            Referer: product.appBase + '/',
          } : {}),
          ...(body !== undefined || modelService ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      },
      fetcher,
    )
  }
  const first = await runOnce(false)
  if (first.status !== 401) return first
  return await runOnce(true)
}

/** 拉取当前用户信息 `/v1/users/me`。 */
export async function fetchTodayMe(
  credential: TodayCredential,
  product: TodayProduct,
  options: { fetcher?: typeof fetch; signal?: AbortSignal } = {},
): Promise<{ id?: string; email?: string; plan?: string }> {
  const res = await callTodayApi(credential, product, 'GET', '/v1/users/me', undefined, options)
  if (res.status !== 200) {
    throw new TodayUpstreamError(
      `users/me failed: HTTP ${res.status} ${res.text.slice(0, 200)}`,
      res.status,
      parseRetryAfterMs(res.headers),
    )
  }
  const obj = (typeof res.json === 'object' && res.json !== null ? res.json : {}) as Record<string, unknown>
  return {
    ...(typeof obj.id === 'string' && obj.id.length > 0 ? { id: obj.id } : {}),
    ...(typeof obj.email === 'string' && obj.email.length > 0 ? { email: obj.email } : {}),
    ...(typeof obj.plan === 'string' && obj.plan.length > 0 ? { plan: obj.plan } : {}),
  }
}

/** 拉取 `/v1/pricing/status` 中的 `data.status`。 */
export async function fetchTodayPricingStatus(
  credential: TodayCredential,
  product: TodayProduct,
  options: { fetcher?: typeof fetch; signal?: AbortSignal } = {},
): Promise<Record<string, unknown>> {
  const res = await callTodayApi(credential, product, 'GET', '/v1/pricing/status', undefined, options)
  if (res.status !== 200) {
    throw new TodayUpstreamError(
      `pricing/status failed: HTTP ${res.status} ${res.text.slice(0, 200)}`,
      res.status,
      parseRetryAfterMs(res.headers),
    )
  }
  const root = (typeof res.json === 'object' && res.json !== null ? res.json : {}) as Record<string, unknown>
  const data = (typeof root.data === 'object' && root.data !== null ? root.data : {}) as Record<string, unknown>
  const statusObj = (typeof data.status === 'object' && data.status !== null ? data.status : undefined)
  if (statusObj === undefined) {
    throw new TodayUpstreamError(`pricing/status missing data.status: ${res.text.slice(0, 200)}`, 502)
  }
  return statusObj as Record<string, unknown>
}

type TodayRequestOptions = { fetcher?: typeof fetch; signal?: AbortSignal }

/**
 * `fetchTodayModels` 的选项。
 *
 * `onIgnored` 只用于**告警**：目录里有条目因 ID 形状不符被丢弃时必须让调用方
 * 有机会说一句话 —— 两站都**没有降级目录**（作者设计），静默丢弃会表现成「暂无可用模型」。
 * 回调**按账号触发一次**（带上全部被丢弃的 id），由适配器聚合成一条 warn。
 */
export interface TodayFetchModelsOptions extends TodayRequestOptions {
  onIgnored?: (ignored: readonly string[]) => void
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

async function requestModelService(
  credential: TodayCredential,
  product: TodayProduct,
  resource: 'catalog' | 'selection',
  options: TodayRequestOptions,
  optionId?: string,
): Promise<Record<string, unknown>> {
  const path = '/v1/model-services/' + resource
  const res = optionId === undefined
    ? await callTodayApi(credential, product, 'GET', path, undefined, options)
    : await callTodayApi(credential, product, 'PUT', path, { optionId }, options)
  if (optionId !== undefined && res.status === 204) {
    /**
     * ⚠️ **PUT 必须认 `200 | 204`**（2026-12-19 双审 S2）。
     *
     * 上游若对切换回 **204 无 body**，只认 200 的写法会走 `asRecord(undefined)`
     * ⇒ 502 ⇒ 归 `server` ⇒ 外层**白换号**（用户看到「消息失败」，账号其实没坏）。
     *
     * 204 没有 body 可读，故**紧接一次 GET selection 确认**（复用 `isSelected`）；
     * 确认不到就仍抛 502（不能把「没确认」当成「已切换」写进选择缓存）。
     * 确认请求自身的错误照常冒泡（401/429 的语义不能被这里抹平成 502）。
     */
    const confirmed = await requestModelService(credential, product, 'selection', options)
    if (!isSelected(confirmed, optionId)) {
      throw new TodayUpstreamError(path + ' did not confirm the requested model', 502)
    }
    return confirmed
  }
  if (res.status !== 200) {
    throw new TodayUpstreamError(path + ' failed: HTTP ' + res.status, res.status, parseRetryAfterMs(res.headers))
  }
  const root = asRecord(res.json)
  const data = asRecord(root?.data)
  if (!data || root?.success === false) throw new TodayUpstreamError(path + ' invalid response', 502)
  if (resource === 'selection' && data.selection !== null) {
    const selection = asRecord(data.selection)
    if (!selection || (selection.type !== 'official' && selection.type !== 'custom') || typeof selection.optionId !== 'string') {
      throw new TodayUpstreamError(path + ' invalid selection', 502)
    }
  }
  return data
}

export async function fetchTodayModels(
  credential: TodayCredential,
  product: TodayProduct,
  options: TodayFetchModelsOptions = {},
): Promise<TodayModelEntry[]> {
  const data = await requestModelService(credential, product, 'catalog', options)
  const items = asRecord(data.official)?.items
  if (!Array.isArray(items)) throw new TodayUpstreamError('model-services/catalog missing official.items', 502)
  const models = parseTodayModelItems(items, options.onIgnored)
  if (!models.some((model) => model.restriction === 'quota' || model.restriction === 'membership')) return models

  // Pro 标签只说明所需套餐。已订阅但用量耗尽时，官网仍带同一标签。
  // 每份目录最多补查一次额度，不读取旧模型清单，也不让额度查询失败吞掉目录。
  const timeout = AbortSignal.timeout(5_000)
  const status = await fetchTodayPricingStatus(credential, product, {
    ...options, signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
  }).catch(() => undefined)
  options.signal?.throwIfAborted()
  const usage = asRecord(status?.usage)
  const resetAt = typeof usage?.resetAt === 'string' ? Date.parse(usage.resetAt) : NaN
  const plan = typeof status?.plan === 'string' ? status.plan : asRecord(status?.plan)?.id
  const proLocked = status?.serviceState === 'usage_locked' && typeof plan === 'string' && /^(pro|ultra)/i.test(plan)
  return models.map((model) => {
    if (model.restriction !== 'quota' && !(proLocked && model.restriction === 'membership')) return model
    return { ...model, restriction: 'quota', ...(resetAt > Date.now() ? { resetAt } : {}) }
  })
}

function todayRestriction(item: Record<string, unknown>, tags: unknown[]): TodayModelEntry['restriction'] {
  if (item.disabled !== true) return undefined
  const message = asRecord(asRecord(item.action)?.toast)?.message
  if (typeof message === 'string' && /额度.*(?:耗尽|用完|不足|上限)|(?:usage|quota|credits?).*(?:limit|exhausted|reached|used up)|out of credits/i.test(message)) {
    return 'quota'
  }
  /**
   * 会员标签**必须整词匹配**：`promo`（促销）/ `Pro Max`（另一个档位）/ `Pro+ Lite`
   * 都不等于「需 Pro 会员」，子串或前缀判据会把促销标签误报成会员限制
   * （面板上会显示成「需 Pro 会员」）。
   */
  if (tags.some((text) => typeof text === 'string' && /^(pro|pro\+|ultra)$/i.test(text.trim()))) return 'membership'
  return 'unavailable'
}

interface TodayModelDisplay {
  readonly creditsRate?: number
  readonly description?: string
}

function parseTodayModelDisplay(...fields: unknown[]): TodayModelDisplay {
  const rates = new Set<number>()
  const notes = new Set<string>()
  for (const field of fields) {
    if (typeof field !== 'string') continue
    for (const part of field.split(/[|｜·\n]/)) {
      const text = part.trim()
      if (!text) continue
      const match = /^(?:消耗\s*[:：]?\s*)?(\d+(?:\.\d+)?)\s*倍$/.exec(text)
        ?? /^(?:(?:costs?|uses?|consumes?|usage|consumption)\s*:?\s*)?(\d+(?:\.\d+)?)\s*[x×](?:\s+(?:credits?|usage|consumption|cost|quota))?$/i.exec(text)
      const rate = Number(match?.[1])
      if (Number.isFinite(rate)) rates.add(rate)
      else notes.add(text)
    }
  }
  return {
    ...(rates.size === 1 ? { creditsRate: [...rates][0] } : {}),
    ...(notes.size > 0 ? { description: [...notes].join(' · ') } : {}),
  }
}

export function parseTodayModelItems(items: unknown[], onIgnored?: (ignored: readonly string[]) => void): TodayModelEntry[] {
  const out: TodayModelEntry[] = []
  const ignored: string[] = []
  const seen = new Set<string>()
  for (const raw of items) {
    const item = asRecord(raw)
    if (!item) continue
    const optionId = typeof item.optionId === 'string' ? item.optionId.trim() : ''
    if (!/^model\.[a-z0-9][a-z0-9._-]*$/.test(optionId)) {
      ignored.push(optionId || '(空 optionId)')
      continue
    }
    const shortId = optionId.slice('model.'.length)
    if (/^(?:mode|custom)\./.test(shortId)) {
      ignored.push(optionId)
      continue
    }
    if (seen.has(shortId)) continue
    seen.add(shortId)
    const known = TODAY_KNOWN_MODELS.find((m) => m.id === shortId)
    const tags = Array.isArray(item.tags) ? item.tags.map((tag) => asRecord(tag)?.text) : []
    const tagInfo = parseTodayModelTags(tags)
    const description = parseTodayModelDisplay(item.description)
    // ⚠️ 倍率必须**跨字段**取「唯一值」：`description` 说 2 倍而 `tags` 说 3 倍时是
    //    相互冲突，按「保留原名、不声明倍率」处理（`parseTodayModelDisplay` 内部
    //    只处理单字段内的重复与冲突，跨字段的冲突要在这里合并）。
    const creditsRate = mergeTodayCreditsRate(description.creditsRate, tagInfo.creditsRate)
    const restriction = todayRestriction(item, tags)
    out.push({
      optionId,
      id: shortId,
      ...(restriction ? { restriction } : {}),
      name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : (known?.name ?? shortId),
      ...(creditsRate === undefined ? {} : { creditsRate }),
      ...(description.description === undefined ? {} : { description: description.description }),
      ...(tagInfo.badge === undefined ? {} : { badge: tagInfo.badge }),
      /**
       * ⚠️⚠️ **未知模型不得虚构 `contextWindow` / `maxTokens`**（2026-11-27 正向审计）。
       *
       * 这里原本是 `?? 131_072` / `?? 8_192` —— **凭空编两个数**，而 PR 自述写的是
       * 「未知模型不虚构 `contextWindow`」⇒ **自述与实现相反**。
       *
       * ## 为什么「编一个数」比「不声明」更糟（本仓成文纪律）
       *
       * - `contextWindow` 编大了（如 1,048,576）⇒ **自动压缩在 90 万 token 才触发**，
       *   而在那之前上游早就 `CONTEXT_WINDOW_EXCEEDED` ⇒ 用户看到的是「莫名报错」；
       * - `maxTokens` 编小了（如 8,192）⇒ **长回答被静默截断**；
       * - 两者都会被当成**真实能力**传给宿主，宿主据此做压缩/预算决策 ⇒
       *   **错的分母比没有分母更难查**（本仓 `providers-baizhi.md` 记过同型事故）。
       *
       * ⇒ 未知就是 `undefined`：宿主会退化成「不显示占用条 / 用默认预算」，
       *   那至少是**诚实的降级**，而不是一个假数字。
       */
      contextWindow: known?.contextWindow,
      maxTokens: known?.maxTokens,
    })
  }
  if (ignored.length > 0) onIgnored?.(ignored)
  return out
}

/**
 * `tags[].text` 的投影（S1，2026-12-19 双审）。
 *
 * 事实依据：`description` 在 DSH composer **不渲染**（只作搜索键），而宿主
 * `LlmModelInfo.badge = { text, tone }` **会被渲染**（`aggregate` 已用它承载倍率）。
 * 故标签（如 `Pro`）走 `badge`，解释性长文本（如「对话、任务执行免费」）
 * **仍留 `description`** —— 它不该进 `name`（写进 name 会误导聚合的展示名）。
 *
 * ⚠️ 倍率型标签不进 badge：倍率已经拼进展示名（`HY4 Flash · x0.5`），
 * 再画一枚「x0.5」的徽标只是重复。只有**不是纯倍率**的标签才当徽标用。
 */
function parseTodayModelTags(tags: readonly unknown[]): {
  creditsRate?: number
  badge?: { text: string; tone: 'info' }
} {
  const texts = tags
    .map((tag) => (typeof tag === 'string' ? tag.trim() : ''))
    .filter((text) => text.length > 0)
  if (texts.length === 0) return {}
  const merged = parseTodayModelDisplay(...texts)
  const badgeText = texts.find((text) => parseTodayModelDisplay(text).description !== undefined)
  return {
    ...(merged.creditsRate === undefined ? {} : { creditsRate: merged.creditsRate }),
    ...(badgeText === undefined ? {} : { badge: { text: badgeText, tone: 'info' as const } }),
  }
}

/** 多来源倍率：只保留**一致**的那个值；缺失被忽略，冲突返回 `undefined`。 */
function mergeTodayCreditsRate(...rates: readonly (number | undefined)[]): number | undefined {
  const defined = rates.filter((rate): rate is number => rate !== undefined)
  if (defined.length === 0) return undefined
  return defined.every((rate) => rate === defined[0]) ? defined[0] : undefined
}

/** 确保上游选中了目标模型选项（10 分钟内相同选择做内存缓存跳过）。 */
export async function ensureTodayModelOption(
  credential: TodayCredential,
  product: TodayProduct,
  optionId: string,
  options: { fetcher?: typeof fetch; signal?: AbortSignal } = {},
): Promise<void> {
  const cacheKey = `${product.id}:${todayCredentialFingerprint(credential.cookie_raw)}`
  const cached = selectedModelCache.get(cacheKey)
  if (cached !== undefined && cached.optionId === optionId && Date.now() - cached.checkedAtMs < MODEL_SELECTION_TTL_MS) {
    return
  }
  selectedModelCache.delete(cacheKey)
  const current = await requestModelService(credential, product, 'selection', options)
  if (!isSelected(current, optionId)) {
    const updated = await requestModelService(credential, product, 'selection', options, optionId)
    if (!isSelected(updated, optionId)) {
      throw new TodayUpstreamError('model-services/selection did not confirm the requested model', 502)
    }
  }
  selectedModelCache.set(cacheKey, { optionId, checkedAtMs: Date.now() })
}

function isSelected(data: Record<string, unknown>, optionId: string): boolean {
  const selection = asRecord(data.selection)
  return selection?.type === 'official' && selection.optionId === optionId
}

/** `sendTodayMessage` 发送结果锚点（供轮询锁消息与多轮延续使用）。 */
export interface TodaySentMessage {
  readonly threadId: string
  readonly messageId?: string
  readonly clientMessageId: string
}

/** 发送一轮用户消息，返回会话与消息锚点。 */
export async function sendTodayMessage(
  credential: TodayCredential,
  product: TodayProduct,
  text: string,
  options: { fetcher?: typeof fetch; signal?: AbortSignal; threadId?: string } = {},
): Promise<TodaySentMessage> {
  const clientMessageId = `msg_${randomBytes(12).toString('hex')}`
  const body: Record<string, unknown> = {
    content: text,
    messageType: 'text',
    clientMessageId,
    // ⚠️ channel 必填：缺了它消息不进主对话，后续轮询查不到这条 thread
    channel: 'main',
  }
  if (options.threadId && options.threadId.length > 0) {
    body.threadId = options.threadId
  }
  const res = await callTodayApi(credential, product, 'POST', '/v1/messages', body, options)
  if (res.status !== 200 && res.status !== 201 && res.status !== 202) {
    throw new TodayUpstreamError(
      `messages failed: HTTP ${res.status} ${res.text.slice(0, 200)}`,
      res.status,
      parseRetryAfterMs(res.headers),
    )
  }
  const obj = (typeof res.json === 'object' && res.json !== null ? res.json : {}) as Record<string, unknown>
  const threadId = typeof obj.threadId === 'string' ? obj.threadId : ''
  if (threadId.length === 0) {
    throw new TodayUpstreamError(`messages response missing threadId: ${res.text.slice(0, 200)}`, 502)
  }
  const rawMsgId = typeof obj.messageId === 'string' && obj.messageId.trim().length > 0
    ? obj.messageId.trim()
    : typeof obj.id === 'string' && obj.id.trim().length > 0
      ? obj.id.trim()
      : undefined
  return {
    threadId,
    ...(rawMsgId !== undefined ? { messageId: rawMsgId } : {}),
    clientMessageId,
  }
}

interface ConversationMessageItem {
  readonly id: string
  readonly clientMessageId: string
  readonly threadId: string
  readonly role: string
  readonly state: string
  readonly isFinal: boolean
  readonly text: string
  readonly createdAtMs?: number
}

function extractConversationItems(json: unknown): ConversationMessageItem[] {
  const root = (typeof json === 'object' && json !== null ? json : {}) as Record<string, unknown>
  const data = (typeof root.data === 'object' && root.data !== null ? root.data : {}) as Record<string, unknown>
  if (!Array.isArray(data.items)) return []
  const out: ConversationMessageItem[] = []
  for (const raw of data.items) {
    if (typeof raw !== 'object' || raw === null) continue
    const item = raw as Record<string, unknown>
    const body = (typeof item.body === 'object' && item.body !== null ? item.body : {}) as Record<string, unknown>
    const parts = Array.isArray(body.parts) ? body.parts : []
    let text = ''
    for (const p of parts) {
      if (typeof p !== 'object' || p === null) continue
      const part = p as Record<string, unknown>
      if (part.messageType !== 'text') continue
      const content = (typeof part.content === 'object' && part.content !== null ? part.content : {}) as Record<string, unknown>
      if (typeof content.text === 'string') text += content.text
    }
    const id = typeof item.id === 'string' && item.id.trim().length > 0
      ? item.id.trim()
      : typeof item.messageId === 'string' && item.messageId.trim().length > 0
        ? item.messageId.trim()
        : ''
    const clientMessageId = typeof item.clientMessageId === 'string' ? item.clientMessageId.trim() : ''
    const createdAtParsed = typeof item.createdAt === 'string' ? Date.parse(item.createdAt) : Number.NaN
    out.push({
      id,
      clientMessageId,
      threadId: typeof item.threadId === 'string' ? item.threadId : '',
      role: typeof item.role === 'string' ? item.role : '',
      state: typeof item.state === 'string' ? item.state : '',
      isFinal: item.isFinal === true,
      text,
      ...(Number.isFinite(createdAtParsed) ? { createdAtMs: createdAtParsed } : {}),
    })
  }
  return out
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('aborted'))
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason ?? new Error('aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** `pollTodayReply` 返回结果。 */
export interface TodayPollResult {
  readonly text: string
  readonly messageId?: string
  readonly rewritten: boolean
}

/** 轮询 `GET /v1/conversations/messages` 直到助手回复完成，按消息 ID 与游标安全推进。 */
export async function pollTodayReply(
  credential: TodayCredential,
  product: TodayProduct,
  threadId: string,
  options: {
    fetcher?: typeof fetch
    signal?: AbortSignal
    timeoutMs?: number
    initialIntervalMs?: number
    maxIntervalMs?: number
    userMessageId?: string
    clientMessageId?: string
    excludeAssistantIds?: ReadonlySet<string>
    onDelta?: (delta: string) => void
  } = {},
): Promise<TodayPollResult> {
  const timeoutMs = options.timeoutMs ?? product.fetchTimeoutMs
  const deadline = Date.now() + timeoutMs
  let intervalMs = options.initialIntervalMs ?? product.initialPollIntervalMs
  const maxIntervalMs = options.maxIntervalMs ?? product.maxPollIntervalMs
  let lockedMessageId: string | undefined
  let emitted = ''
  let rewritten = false

  for (;;) {
    if (options.signal?.aborted) {
      throw options.signal.reason ?? new Error('aborted')
    }
    if (Date.now() > deadline) {
      if (emitted.length > 0) {
        return {
          text: emitted,
          ...(lockedMessageId !== undefined ? { messageId: lockedMessageId } : {}),
          rewritten,
        }
      }
      throw new TodayUpstreamError(`today upstream did not answer within ${timeoutMs}ms`, 504)
    }
    const res = await callTodayApi(
      credential,
      product,
      'GET',
      '/v1/conversations/messages?isMainChat=true&limit=10',
      undefined,
      options,
    )
    if (res.status !== 200) {
      throw new TodayUpstreamError(
        `conversations/messages failed: HTTP ${res.status} ${res.text.slice(0, 200)}`,
        res.status,
        parseRetryAfterMs(res.headers),
      )
    }
    const items = extractConversationItems(res.json)
    const userItem = items.find((it) => it.threadId === threadId && it.role === 'user' && (
      (options.userMessageId !== undefined && options.userMessageId.length > 0 && it.id === options.userMessageId)
      || (options.clientMessageId !== undefined && options.clientMessageId.length > 0 && it.clientMessageId === options.clientMessageId)
    ))

    for (const item of items) {
      if (item.threadId !== threadId || item.role !== 'assistant') continue
      if (lockedMessageId !== undefined) {
        if (item.id !== lockedMessageId) continue
      } else {
        if (item.id.length > 0 && options.excludeAssistantIds?.has(item.id)) continue
        if (userItem?.createdAtMs !== undefined && item.createdAtMs !== undefined && item.createdAtMs < userItem.createdAtMs) {
          continue
        }
        if (item.id.length > 0) {
          lockedMessageId = item.id
        }
      }

      if (item.state === 'failed' || item.state === 'error' || item.state === 'canceled' || item.state === 'cancelled') {
        throw new TodayUpstreamError(`today assistant reply failed with state: ${item.state}`, 422)
      }

      if (item.text.length > 0 && !rewritten) {
        if (item.text.startsWith(emitted)) {
          if (item.text.length > emitted.length) {
            const delta = item.text.slice(emitted.length)
            emitted = item.text
            options.onDelta?.(delta)
          }
        } else if (emitted.startsWith(item.text)) {
          // 乱序旧短快照，保持当前游标不变
        } else {
          // 非前缀改写：不再向流内增量拼尾，待完成时由块终帧整体校正
          rewritten = true
        }
      }

      if (item.state === 'completed' || item.isFinal) {
        if (emitted.length > 0 && item.text !== emitted) {
          rewritten = true
        }
        const messageId = lockedMessageId ?? (item.id.length > 0 ? item.id : undefined)
        return {
          text: item.text,
          ...(messageId !== undefined ? { messageId } : {}),
          rewritten,
        }
      }
    }
    await sleepAbortable(intervalMs, options.signal)
    if (intervalMs < maxIntervalMs) {
      intervalMs = Math.min(maxIntervalMs, intervalMs + 100)
    }
  }
}

/** 国际版发送邮箱 OTP 验证码。 */
export async function sendTodayEmailOtp(
  email: string,
  product: TodayProduct,
  fetcher: typeof fetch = globalThis.fetch,
): Promise<void> {
  if (!product.supportsEmailOtp) {
    throw new TodayUpstreamError('国内版 todayai.cn 已停用邮箱验证码登录，请使用粘贴浏览器 Cookie 方式', 400)
  }
  const res = await fetchJson(
    `${product.authBase}/api/auth/email-otp/send-verification-otp`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: product.appBase,
        Referer: `${product.appBase}/`,
      },
      body: JSON.stringify({ email: email.trim(), type: 'sign-in' }),
    },
    fetcher,
  )
  if (res.status === 200) return
  if (res.text.includes('email_sign_in_disabled')) {
    throw new TodayUpstreamError('当前站点已停用邮箱验证码登录，请改用粘贴浏览器 Cookie 方式', 400)
  }
  throw new TodayUpstreamError(
    `发送验证码失败: HTTP ${res.status} ${res.text.slice(0, 200)}`,
    res.status,
    parseRetryAfterMs(res.headers),
  )
}

/** 国际版使用邮箱 OTP 验证码换取 Cookie。 */
export async function verifyTodayEmailOtp(
  email: string,
  otp: string,
  product: TodayProduct,
  fetcher: typeof fetch = globalThis.fetch,
): Promise<string> {
  if (!product.supportsEmailOtp) {
    throw new TodayUpstreamError('国内版 todayai.cn 已停用邮箱验证码登录，请使用粘贴浏览器 Cookie 方式', 400)
  }
  const res = await fetchJson(
    `${product.authBase}/api/auth/sign-in/email-otp`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: product.appBase,
        Referer: `${product.appBase}/`,
      },
      body: JSON.stringify({ email: email.trim(), otp: otp.trim() }),
    },
    fetcher,
  )
  if (res.status !== 200) {
    if (res.text.includes('email_sign_in_disabled')) {
      throw new TodayUpstreamError('当前站点已停用邮箱验证码登录，请改用粘贴浏览器 Cookie 方式', 400)
    }
    throw new TodayUpstreamError(`邮箱验证码登录失败: HTTP ${res.status} ${res.text.slice(0, 200)}`, res.status)
  }
  const cookieHeader = extractTodayCookiesFromHeaders(res.headers)
  if (cookieHeader.length === 0) {
    throw new TodayUpstreamError('登录成功但服务端未下发 session cookie', 502)
  }
  return cookieHeader
}

/** 按目标产品校验 Cookie 有效性与跨站误填检测。 */
export async function authenticateTodayCookie(
  rawCookie: string,
  product: TodayProduct,
  fetcher: typeof fetch = globalThis.fetch,
): Promise<TodayCredential> {
  const normalized = normalizeTodayCookieInput(rawCookie)
  if (normalized.header.length === 0) {
    throw new TodayUpstreamError('Cookie 内容为空或格式无法识别', 400)
  }
  const altProduct = product.id === TODAY.id ? TODAY_INTL : TODAY
  if (normalized.realmHint !== undefined && normalized.realmHint !== product.realm) {
    throw new TodayUpstreamError(
      `检测到这份 Cookie 来自 ${altProduct.displayName}（${altProduct.appBase}），请在「${altProduct.displayName}」渠道里添加。`,
      400,
    )
  }
  const cred: TodayCredential = { cookie_raw: normalized.header, realm: product.realm }
  try {
    await exchangeTodayJwt(cred, product, { fetcher, forceRefresh: true })
  } catch (error) {
    if (error instanceof TodayUpstreamError && (error.status === 401 || error.status === 403)) {
      // 检查是否误粘贴了另一站点的 Cookie
      const altCred: TodayCredential = { cookie_raw: normalized.header, realm: altProduct.realm }
      try {
        await exchangeTodayJwt(altCred, altProduct, { fetcher, forceRefresh: true })
        throw new TodayUpstreamError(
          `该 Cookie 属于 ${altProduct.displayName}（${altProduct.appBase}），请切换到「${altProduct.displayName}」渠道添加。`,
          400,
        )
      } catch (altErr) {
        if (altErr instanceof TodayUpstreamError && altErr.status === 400) throw altErr
      }
      throw new TodayUpstreamError(`凭证验证失败：${diagnoseTodayCookieFailure(normalized.header)}`, 400)
    }
    throw error
  }
  let me: { id?: string; email?: string; plan?: string } = {}
  try {
    me = await fetchTodayMe(cred, product, { fetcher })
  } catch {
    // `/v1/users/me` 偶发不可达时不阻断登录
  }
  const nickname = me.email && me.email.length > 0
    ? me.email
    : `Today-${todayAccountSuffix({ ...cred, ...me }).slice(0, 8)}`
  return {
    cookie_raw: normalized.header,
    realm: product.realm,
    ...(me.id ? { user_id: me.id } : {}),
    ...(me.email ? { email: me.email } : {}),
    ...(me.plan ? { plan: me.plan } : {}),
    nickname,
  }
}
