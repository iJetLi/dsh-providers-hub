/**
 * TeleAgent 凭据解析、业务接口（user_info / 余额 / 签到）与请求辅助。
 *
 * ## 凭据形状
 *
 * 统一存成单个 JSON（与旧连接器 `TELEAGENT_ACCESS_TOKEN` 的旧形状兼容）：
 *
 * ```json
 * { "access_token": "<tenant>:<jwt>", "install_id": "…", "device_id": "…",
 *   "account_id": "…", "nickname": "…", "expires_at": 1801014513000 }
 * ```
 *
 * - `access_token` 是**新字段名**（旧连接器写的是 `token`）；解析时两者都认；
 * - `install_id` / `device_id` 参与指纹与签名，一旦生成**不能更换**
 *   （否则 40103/40104）；导入旧连接器凭据时原样沿用；
 * - `expires_at` 毫秒；缺失时从 JWT 的 `exp` 推导；
 * - 没有刷新接口（JWT 约 30 天）⇒ 过期只能重新登录。
 *
 * ## 登录输入
 *
 * 用户可能粘贴：裸 token、`<tenant>:<JWT>`、`teleai-cowork://auth?token=…`
 * 深链、浏览器开发者工具里复制的 `Location` 头、`window.location.href = "…"`
 * 包裹文本、URL 编码形式、旧连接器导出的凭据 JSON，以及授权 `code`（**不是**
 * token，需明确告知用户）。
 *
 * @module teleagent
 */

import { randomBytes, randomUUID } from 'node:crypto'
import { TELEAGENT, type TeleagentProduct } from './teleagent-product.js'
import { buildTeleagentBusinessHeaders } from './teleagent-sign.js'

/** 归一后的 TeleAgent 凭据。 */
export interface TeleagentCredential {
  access_token: string
  install_id?: string
  device_id?: string
  account_id?: string
  nickname?: string
  /** 过期时刻（毫秒）。 */
  expires_at?: number
}

/** 粘贴输入解析结果（可能带旧连接器凭据 JSON 里的设备 id）。 */
export interface TeleagentPastedCredential {
  token: string
  install_id?: string
  device_id?: string
  account_id?: string
  nickname?: string
  expires_at?: number
}

/** `parseTeleagentInput` 的失败结果。 */
export interface TeleagentInputFailure {
  reason: string
  kind: 'empty' | 'code-only' | 'no-token' | 'not-string'
}

const MAX_PLAUSIBLE = 8192
const TOKEN_PATTERN = /^(?:[A-Za-z0-9_-]+:)?eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/

/** 授权 code 粘贴时给用户的下一步指引（已实测：地址栏里没有 token）。 */
export const TELEAGENT_CODE_ONLY_GUIDE =
  '授权后的地址栏里本来就没有 token —— token 由官方桌面端的 teleai-cowork:// 协议取走。'
  + '请在浏览器开发者工具的 Network 面板勾选「保留日志（Preserve log）」，重新完成一次授权，'
  + '查看那条 cowork/auth?code=… 请求的响应头 Location；若响应是 HTML，'
  + '再看页面随后发出的换 token 请求的响应体。把里面的 token（或整条 teleai-cowork://auth?token=… 链接）粘贴过来。'

/**
 * 在任意文本里找第一个 **JWT 形状** 的 token（可带 `<tenant>:` 前缀）。
 *
 * ⚠️⚠️ **不能再用 `/(?:[A-Za-z0-9_-]{2,}:)?eyJ…/` 这种「可选+贪婪」正则**（GitHub #348 双审 P1）
 * —— 对一段不含 `eyJ` 的长纯文本，它会在**每个起点**都贪心吃掉整段再回退 ⇒ O(n²)：
 * 实测 `'x'.repeat(20000)` **1850ms**、`50000` **12611ms**，而 RPC 是同步的 ⇒ 粘一段日志就能
 * 冻住宿主事件循环。这里改成 `indexOf('eyJ')` 逐次向前 + 线性吃字符（整体 O(n)）。
 */
function findTokenInText(text: string): string | undefined {
  let from = 0
  while (true) {
    const at = text.indexOf('eyJ', from)
    if (at < 0) return undefined
    from = at + 3
    let end = at + 3
    while (end < text.length) {
      const c = text.charCodeAt(end)
      const isTokenChar = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122)
        || c === 95 /* _ */ || c === 45 /* - */ || c === 46 /* . */
      if (!isTokenChar) break
      end += 1
    }
    const bare = text.slice(at, end)
    if (looksLikeTeleagentToken(bare)) return bare
    // 可选 `<tenant>:` 前缀：只看 `eyJ` 前紧邻的那一段 [A-Za-z0-9_-]+ 加一个冒号
    if (at >= 3 && text.charCodeAt(at - 1) === 58 /* : */) {
      let p = at - 1
      while (p > 0) {
        const c = text.charCodeAt(p - 1)
        const isTenantChar = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122)
          || c === 95 || c === 45
        if (!isTenantChar) break
        p -= 1
      }
      if (at - 1 - p >= 2) {
        const withTenant = text.slice(p, end)
        if (looksLikeTeleagentToken(withTenant)) return withTenant
      }
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function decodeLoose(value: string): string {
  if (!value.includes('%')) return value
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/** 看起来是否是 TeleAgent 登录 token（`<tenant>:<JWT>` 或裸 JWT，三段齐全）。 */
export function looksLikeTeleagentToken(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (trimmed.length <= 40 || trimmed.length > MAX_PLAUSIBLE) return false
  if (/\s/.test(trimmed)) return false
  return TOKEN_PATTERN.test(trimmed)
}

/** 从 JWT 的 `exp`（秒）推导过期时刻（毫秒）；解析失败返回 undefined。 */
export function teleagentTokenExpiresAtMs(token: string): number | undefined {
  if (typeof token !== 'string' || token.length === 0) return undefined
  try {
    const jwt = token.includes(':') ? token.split(':').slice(1).join(':') : token
    const payload = jwt.split('.')[1]
    if (!payload) return undefined
    const json = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as unknown
    if (!isRecord(json)) return undefined
    const exp = json.exp
    if (typeof exp !== 'number' || !Number.isFinite(exp) || exp <= 0) return undefined
    return Math.trunc(exp * 1000)
  } catch {
    return undefined
  }
}

function normalizeExpiresAt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined
  // 旧连接器存毫秒；容忍外部工具写成秒。
  return value < 1e12 ? Math.trunc(value * 1000) : Math.trunc(value)
}

function candidateFromRecord(record: Record<string, unknown>): TeleagentPastedCredential | undefined {
  const tokenRaw = record.access_token ?? record.token ?? record.jwt ?? record['X-Token'] ?? record.tokenCode
  if (typeof tokenRaw !== 'string') return undefined
  const token = decodeLoose(tokenRaw.trim())
  if (!looksLikeTeleagentToken(token)) return undefined
  const parsed: TeleagentPastedCredential = { token }
  const installId = nonEmptyString(record.install_id) ?? nonEmptyString(record.installId)
  const deviceId = nonEmptyString(record.device_id) ?? nonEmptyString(record.deviceId)
  const accountId = nonEmptyString(record.account_id) ?? nonEmptyString(record.accountId)
  const nickname = nonEmptyString(record.nickname)
  const expiresAt = normalizeExpiresAt(record.expires_at) ?? normalizeExpiresAt(record.expiresAt)
    ?? teleagentTokenExpiresAtMs(token)
  if (installId !== undefined) parsed.install_id = installId
  if (deviceId !== undefined) parsed.device_id = deviceId
  if (accountId !== undefined) parsed.account_id = accountId
  if (nickname !== undefined) parsed.nickname = nickname
  if (expiresAt !== undefined) parsed.expires_at = expiresAt
  return parsed
}

function fromJson(text: string): TeleagentPastedCredential | undefined {
  if (!text.startsWith('{') && !text.startsWith('[')) return undefined
  try {
    const parsed = JSON.parse(text) as unknown
    if (!isRecord(parsed)) return undefined
    const direct = candidateFromRecord(parsed)
    if (direct !== undefined) return direct
    for (const key of ['credential', 'credentials', 'data', 'result', 'tokenInfo']) {
      const nested = parsed[key]
      if (isRecord(nested)) {
        const hit = candidateFromRecord(nested)
        if (hit !== undefined) return hit
      }
    }
    return undefined
  } catch {
    return undefined
  }
}

function fromUrl(text: string): { credential?: TeleagentPastedCredential; code?: string } {
  try {
    const url = new URL(text)
    const search = new URLSearchParams(url.search)
    const hash = new URLSearchParams(url.hash.replace(/^#/, ''))
    for (const key of ['token', 'access_token', 'jwt', 'X-Token', 'tokenCode']) {
      const raw = search.get(key) ?? hash.get(key)
      if (raw === null) continue
      const decoded = decodeLoose(raw.trim())
      if (looksLikeTeleagentToken(decoded)) return { credential: { token: decoded } }
    }
    const lastSegment = decodeLoose(url.pathname.split('/').filter(Boolean).pop() ?? '')
    if (looksLikeTeleagentToken(lastSegment)) return { credential: { token: lastSegment } }
    const code = search.get('code') ?? hash.get('code')
    if (typeof code === 'string' && code.length > 0) return { code }
    return {}
  } catch {
    return {}
  }
}

function fromDecodedQuery(text: string): TeleagentPastedCredential | undefined {
  const match = /[?&](?:token|access_token|jwt|X-Token|tokenCode)=([^&\s"'<>]+)/i.exec(text)
  if (match === null) return undefined
  const decoded = decodeLoose(match[1])
  if (looksLikeTeleagentToken(decoded)) return { token: decoded }
  return undefined
}

/**
 * 解析用户粘贴的登录内容（裸 token / 深链 / 包裹文本 / 旧凭据 JSON / 授权 code）。
 */
export function parseTeleagentInput(input: unknown): { credential: TeleagentPastedCredential } | TeleagentInputFailure {
  if (typeof input !== 'string') return { reason: '登录内容不是文本', kind: 'not-string' }
  /**
   * ⚠️ **入口限长**（GitHub #348 双审 P1）：`account.create` 的 `token` 没有长度上限，
   * 而解析要跑正则 + `decodeURIComponent` + `JSON.parse`。一份 2MB 的日志/Base64 贴进来
   * 会在这里同步跑很久（实测 50k 纯文本在修正则前 12.6s）⇒ 直接拒。
   * 正常凭据（JWT + 设备 id 的旧 JSON）不到 2KB，这里给足 128KB 余量。
   */
  if (input.length > 131_072) {
    return { reason: '登录内容过长（超过 128KB）—— 请只粘贴 token 或登录链接本身', kind: 'no-token' }
  }
  let text = input.trim()
  if (text === '') return { reason: '没有收到登录内容，请粘贴 token 或登录链接', kind: 'empty' }
  // 处理 `window.location.href = "teleai-cowork:\/\/auth?token=…"` 这类转义斜杠。
  text = text.replace(/\\\//g, '/').replace(/&amp;/g, '&')
  text = text.replace(/^['"`]|['"`]$/g, '').trim()

  const json = fromJson(text)
  if (json !== undefined) return { credential: json }

  let sawCode: string | undefined
  const schemeMatch = !text.includes('://')
    ? undefined
    : /^[a-z][a-z0-9+.-]*:\/\//i.test(text)
      ? text
      : /[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/i.exec(text)?.[0]
  if (schemeMatch !== undefined) {
    const parsedUrl = fromUrl(schemeMatch)
    if (parsedUrl.credential !== undefined) return { credential: parsedUrl.credential }
    if (parsedUrl.code !== undefined) sawCode = parsedUrl.code
  }

  const decoded = decodeLoose(text)
  for (const candidate of [text, decoded]) {
    if (looksLikeTeleagentToken(candidate)) return { credential: { token: candidate } }
    const query = fromDecodedQuery(candidate)
    if (query !== undefined) return { credential: query }
    const found = findTokenInText(candidate)
    if (found !== undefined) return { credential: { token: found } }
  }

  const codeMatch = /[?&]code=([^&\s"'<>]+)/i.exec(decoded)
  if (sawCode === undefined && codeMatch !== null) sawCode = decodeLoose(codeMatch[1])
  if (sawCode !== undefined && sawCode.length > 0) {
    return {
      reason: `这是授权 code（${sawCode.slice(0, 12)}…），不是登录 token`,
      kind: 'code-only',
    }
  }
  return { reason: '没有在粘贴内容里找到 token 形状的凭据', kind: 'no-token' }
}

/** 把对象/字符串归一成 TeleAgent 凭据（无效返回 undefined）。 */
export function parseTeleagentCredential(raw: unknown): TeleagentCredential | undefined {
  let record: Record<string, unknown> | undefined
  if (typeof raw === 'string') {
    const text = raw.trim()
    if (text === '') return undefined
    if (text.startsWith('{')) {
      try {
        const parsed = JSON.parse(text) as unknown
        if (isRecord(parsed)) record = parsed
      } catch {
        return undefined
      }
    } else {
      const token = decodeLoose(text)
      if (!looksLikeTeleagentToken(token)) return undefined
      record = { token }
    }
  } else if (isRecord(raw)) {
    record = raw
  }
  if (record === undefined) return undefined
  const tokenRaw = record.access_token ?? record.token
  if (typeof tokenRaw !== 'string') return undefined
  const token = tokenRaw.trim()
  if (!looksLikeTeleagentToken(token)) return undefined
  const credential: TeleagentCredential = {
    access_token: token,
    ...(nonEmptyString(record.install_id) ?? nonEmptyString(record.installId)
      ? { install_id: nonEmptyString(record.install_id) ?? nonEmptyString(record.installId) }
      : {}),
    ...(nonEmptyString(record.device_id) ?? nonEmptyString(record.deviceId)
      ? { device_id: nonEmptyString(record.device_id) ?? nonEmptyString(record.deviceId) }
      : {}),
    ...(nonEmptyString(record.account_id) ?? nonEmptyString(record.accountId)
      ? { account_id: nonEmptyString(record.account_id) ?? nonEmptyString(record.accountId) }
      : {}),
    ...(nonEmptyString(record.nickname) ? { nickname: nonEmptyString(record.nickname) } : {}),
  }
  const expiresAt = normalizeExpiresAt(record.expires_at) ?? normalizeExpiresAt(record.expiresAt)
    ?? teleagentTokenExpiresAtMs(token)
  if (expiresAt !== undefined) credential.expires_at = expiresAt
  return credential
}

/** 凭据是否已过期（没有过期时间时按未过期处理，由上游判定）。 */
export function isTeleagentCredentialExpired(
  credential: TeleagentCredential,
  nowMs: number = Date.now(),
): boolean {
  const expiresAt = credential.expires_at ?? teleagentTokenExpiresAtMs(credential.access_token)
  return expiresAt !== undefined && expiresAt <= nowMs
}

/** 生成 12 位十六进制设备 id（与官方客户端 device-meta.json 形状一致）。 */
export function generateTeleagentDeviceId(): string {
  return randomBytes(6).toString('hex')
}

/** 生成稳定 installId（UUID）。 */
export function generateTeleagentInstallId(): string {
  return randomUUID()
}

/** 业务接口错误（带 HTTP 状态与上游业务码，供积分/签到层给出可读原因）。 */
export class TeleagentRequestError extends Error {
  readonly status: number | undefined
  readonly code: number | undefined

  constructor(message: string, options: { status?: number; code?: number } = {}) {
    super(message)
    this.name = 'TeleagentRequestError'
    this.status = options.status
    this.code = options.code
  }
}

export interface TeleagentFetchOptions {
  fetchImpl?: typeof fetch
  signal?: AbortSignal
  timeoutMs?: number
}

function numericCode(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value)
    if (Number.isFinite(n)) return n
  }
  return undefined
}

/**
 * 调用业务接口（不签名，只要 X-Token）。返回解包后的 `data` 与原始信封。
 *
 * @throws {TeleagentRequestError} 网络失败 / HTTP 非 2xx / 业务码非成功 / 非 JSON。
 */
export async function fetchTeleagentJson(
  credential: TeleagentCredential,
  path: string,
  options: { method?: 'GET' | 'POST' } & TeleagentFetchOptions = {},
): Promise<{ data: unknown; raw: Record<string, unknown> }> {
  const product: TeleagentProduct = TELEAGENT
  if (!credential.access_token) {
    throw new TeleagentRequestError('TeleAgent 未登录：缺少凭据')
  }
  const url = product.apiBase + path
  const signal = options.signal ?? AbortSignal.timeout(options.timeoutMs ?? product.balanceTimeoutMs)
  const fetchImpl = options.fetchImpl ?? fetch
  let response: Response
  try {
    response = await fetchImpl(url, {
      method: options.method ?? 'GET',
      headers: buildTeleagentBusinessHeaders(credential),
      signal,
    })
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new TeleagentRequestError(`TeleAgent 网络请求失败（${path}）：${reason}`)
  }
  const text = await response.text().catch(() => '')
  let parsed: unknown
  try {
    parsed = text === '' ? undefined : JSON.parse(text)
  } catch {
    parsed = undefined
  }
  if (!response.ok) {
    const record = isRecord(parsed) ? parsed : undefined
    const detail = nonEmptyString(record?.msg) ?? nonEmptyString(record?.message)
      ?? (text === '' ? '' : text.slice(0, 200))
    throw new TeleagentRequestError(
      `TeleAgent 接口 HTTP ${response.status}（${path}）${detail === '' ? '' : `：${detail}`}`,
      { status: response.status, code: numericCode(record?.code) },
    )
  }
  if (!isRecord(parsed)) {
    throw new TeleagentRequestError(`TeleAgent 接口返回非 JSON 内容（${path}）`, { status: response.status })
  }
  const envelope = parsed
  const code = numericCode(envelope.code)
  if (code !== undefined && code !== 0 && code !== 200) {
    const detail = nonEmptyString(envelope.msg) ?? nonEmptyString(envelope.message) ?? '未知错误'
    throw new TeleagentRequestError(`TeleAgent 接口返回错误（code ${code}）：${detail}`, {
      status: response.status,
      code,
    })
  }
  if (envelope.success === false) {
    const detail = nonEmptyString(envelope.msg) ?? nonEmptyString(envelope.message) ?? '未知错误'
    throw new TeleagentRequestError(`TeleAgent 接口返回失败：${detail}`, { status: response.status })
  }
  return { data: envelope.data ?? envelope, raw: envelope }
}

/** 读取 user_info，返回账号 id 与昵称；无账号信息按登录失效处理。 */
export async function fetchTeleagentUserInfo(
  credential: TeleagentCredential,
  options: TeleagentFetchOptions = {},
): Promise<{ accountId: string; nickname: string }> {
  const { data } = await fetchTeleagentJson(credential, TELEAGENT.userInfoPath, options)
  const record = isRecord(data) ? data : {}
  const rawId = record.accountId ?? record.userId ?? record.account_id ?? record.uid
  if (rawId === undefined || rawId === null || String(rawId).trim() === '') {
    throw new TeleagentRequestError('TeleAgent 登录凭据校验失败：user_info 未返回账号信息（token 可能已失效）')
  }
  const phone = typeof record.phone === 'string' ? record.phone.replace(/\*/g, '') : undefined
  const nickname = nonEmptyString(record.nickname) ?? nonEmptyString(record.accountName)
    ?? nonEmptyString(record.userName) ?? nonEmptyString(phone) ?? 'TeleAgent'
  return { accountId: String(rawId), nickname }
}
