/**
 * 千问办公（QwenWork）凭据模型、网关请求头与四协议模型目录解析。
 * @module src/qwenwork.ts
 */

import { QWENWORK, type QwenworkProduct, type QwenworkProtocol, QWENWORKINTL } from './qwenwork-product.js'

export type { QwenworkProtocol } from './qwenwork-product.js'

export interface QwenworkCredential {
  access_token: string
  refresh_token: string
  /** 毫秒时间戳 */
  expires_at: number
  /** 毫秒时间戳 */
  refresh_token_expires_at?: number
  client_id: string
  redirect_uri: string
  site: 'cn' | 'intl'
  login_device_id?: string
  user_id?: string
  sub?: string
  nickname?: string
  target?: 'c' | 'biz'
  team_id?: string
}

export interface QwenworkCatalogModel {
  id: string
  displayName: string
  protocol: QwenworkProtocol
  contextWindow: number
  inputModalities: readonly ('text' | 'image')[]
  supportsReasoning: boolean
  rateMultiplier?: number
}

function positiveNumber(value: unknown): number | undefined {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : undefined
}

/** 将秒/毫秒时间戳或 JWT 字符串归一化为毫秒时间戳（>1e12 视为毫秒防重乘）。 */
export function normalizeExpiresAtMs(value: unknown, _nowMs?: number): number | undefined {
  const num = typeof value === 'string'
    ? (/^\d+(?:\.\d+)?$/.test(value.trim()) ? Number(value.trim()) : undefined)
    : value
  if (typeof num === 'number' && Number.isFinite(num) && num > 0) {
    return num > 1e12 ? Math.round(num) : Math.round(num * 1000)
  }
  if (typeof value === 'string') {
    const payload = decodeJwtPayload(value)
    const exp = payload?.['exp']
    if (typeof exp === 'number' && Number.isFinite(exp) && exp > 0) {
      return exp > 1e12 ? Math.round(exp) : Math.round(exp * 1000)
    }
  }
  return undefined
}

export function decodeJwtPayload(jwt: string): Record<string, unknown> | undefined {
  if (typeof jwt !== 'string') return undefined
  const parts = jwt.split('.')
  if (parts.length !== 3) return undefined
  const seg = parts[1]
  if (!seg || !/^[A-Za-z0-9_-]+$/.test(seg)) return undefined
  try {
    const json = Buffer.from(seg, 'base64url').toString('utf8')
    const obj: unknown = JSON.parse(json)
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj as Record<string, unknown>
    return undefined
  } catch {
    return undefined
  }
}

export function isUsableQwenworkCredential(c: QwenworkCredential | undefined, nowMs: number = Date.now(), skewMs: number = 60_000): boolean {
  if (!c || typeof c.access_token !== 'string' || c.access_token.length === 0) return false
  return typeof c.expires_at === 'number' && Number.isFinite(c.expires_at) && c.expires_at > nowMs + skewMs
}

export function parseQwenworkCredential(raw: string | undefined): QwenworkCredential | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  try {
    const obj: unknown = JSON.parse(raw)
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return undefined
    const o = obj as Record<string, unknown>
    if (typeof o['access_token'] !== 'string' || o['access_token'].length === 0) return undefined
    const site: 'cn' | 'intl' = o['site'] === 'intl' ? 'intl' : 'cn'
    const payload = decodeJwtPayload(o['access_token'])
    const nowMs = Date.now()
    const jwtExpMs = normalizeExpiresAtMs(o['access_token'])
    let expiresAt = normalizeExpiresAtMs(o['expires_at']) ?? normalizeExpiresAtMs(o['expiresAt']) ?? jwtExpMs ?? 0
    if (expiresAt <= nowMs && jwtExpMs !== undefined && jwtExpMs > nowMs) expiresAt = jwtExpMs
    const cred: QwenworkCredential = {
      access_token: o['access_token'],
      refresh_token: typeof o['refresh_token'] === 'string' ? o['refresh_token'] : '',
      expires_at: expiresAt,
      client_id: typeof o['client_id'] === 'string' && o['client_id'] !== '' ? o['client_id'] : (site === 'intl' ? QWENWORKINTL.clientId : QWENWORK.clientId),
      redirect_uri: typeof o['redirect_uri'] === 'string' && o['redirect_uri'] !== '' ? o['redirect_uri'] : (site === 'intl' ? QWENWORKINTL.redirectUri : QWENWORK.redirectUri),
      site,
    }
    const rtExp = normalizeExpiresAtMs(o['refresh_token_expires_at'])
    if (rtExp !== undefined) cred.refresh_token_expires_at = rtExp
    if (typeof o['login_device_id'] === 'string') cred.login_device_id = o['login_device_id']
    if (typeof o['user_id'] === 'string') cred.user_id = o['user_id']
    else if (typeof payload?.['sub'] === 'string') cred.user_id = payload['sub']
    if (typeof o['sub'] === 'string') cred.sub = o['sub']
    else if (typeof payload?.['sub'] === 'string') cred.sub = payload['sub']
    if (typeof o['nickname'] === 'string') cred.nickname = o['nickname']
    if (o['target'] === 'c' || o['target'] === 'biz') cred.target = o['target']
    if (typeof o['team_id'] === 'string' && o['team_id'] !== '') cred.team_id = o['team_id']
    return cred
  } catch {
    return undefined
  }
}

export function qwenworkGatewayHeaders(
  product: Pick<QwenworkProduct, 'userAgent'>,
  accessTokenOrCred: QwenworkCredential | string,
  options?: { readonly jsonBody?: boolean },
): Record<string, string> {
  const token = typeof accessTokenOrCred === 'string' ? accessTokenOrCred : accessTokenOrCred.access_token
  const headers: Record<string, string> = {
    'Authorization': `Bearer ${token}`,
    'User-Agent': product.userAgent,
    'x-client-source': 'desktop',
    'x-mule-language': 'zh-CN',
  }
  // 默认（GET 调用）不带 Content-Type；仅 POST/JSON 请求体（jsonBody: true）才带。
  if (options?.jsonBody === true) headers['Content-Type'] = 'application/json'
  return headers
}

// protocol/default_protocol 含 gemini 即判 gemini（与 Spec「或」语义及参考实现一致，即便两者其一指向别处也优先 gemini）。
// format: "gemini" 判 gemini 与参考实现 resolveModelProtocol 一致。
export function protocolOfModelEntry(entry: Record<string, unknown>): QwenworkProtocol {
  if (entry['protocol'] === 'gemini' || entry['default_protocol'] === 'gemini') return 'gemini'
  switch (entry['format']) {
    case 'anthropic/messages': return 'anthropic/messages'
    case 'openai/responses': return 'openai/responses'
    case 'gemini': return 'gemini'
    default: return 'openai/chat-completions'
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function pickNonEmptyString(...vals: unknown[]): string | undefined {
  for (const v of vals) if (typeof v === 'string' && v.trim() !== '') return v
  return undefined
}

function tierTokenCount(tier: unknown): number | undefined {
  if (!isRecord(tier)) return positiveNumber(tier)
  return positiveNumber(tier['token_count'] ?? tier['tokenCount'])
    ?? positiveNumber(tier['contextWindow'])
    ?? positiveNumber(tier['window'])
}

function readContextTiers(cfg: Record<string, unknown>): unknown[] {
  const nested = cfg['available_context_windows'] ?? cfg['availableContextWindows'] ?? cfg['options'] ?? cfg['values']
  if (Array.isArray(nested)) return nested
  const source = isRecord(nested) ? nested : cfg
  return Object.values(source)
}

function contextWindowOf(entry: Record<string, unknown>): number {
  // 与参考实现 chat-modes-v2.ts 的 contextWindowOf 对齐：default_context_window/defaultContextWindow 优先
  const explicit = positiveNumber(entry['default_context_window'] ?? entry['defaultContextWindow'])
  if (explicit !== undefined) return explicit
  const cfg = isRecord(entry['context_config']) ? entry['context_config'] : (isRecord(entry['contextConfig']) ? entry['contextConfig'] : undefined)
  if (cfg) {
    // 兼容直接数值形态 context_config
    const direct = positiveNumber(cfg)
    if (direct !== undefined) return direct
    const tiers = readContextTiers(cfg)
    for (const tier of tiers) {
      if (isRecord(tier) && (tier['is_default'] === true || tier['isDefault'] === true)) {
        const count = tierTokenCount(tier)
        if (count !== undefined) return count
      }
    }
    for (const tier of tiers) {
      const count = tierTokenCount(tier)
      if (count !== undefined) return count
    }
  }
  const maxIn = positiveNumber(entry['max_input_tokens'] ?? entry['maxInputTokens'])
  return maxIn ?? 200_000
}

function* iterCatalogEntries(catalog: unknown): Generator<Record<string, unknown>> {
  if (Array.isArray(catalog)) {
    for (const item of catalog) if (isRecord(item)) yield item
  } else if (isRecord(catalog)) {
    for (const item of Object.values(catalog)) if (isRecord(item)) yield item
  }
}

export function parseQwenworkChatModes(payload: unknown): QwenworkCatalogModel[] {
  if (!isRecord(payload)) return []
  const data = isRecord(payload['data']) ? payload['data'] : undefined
  const catalog = payload['catalog'] ?? data?.['catalog']
  const out: QwenworkCatalogModel[] = []
  const seen = new Set<string>()
  for (const entry of iterCatalogEntries(catalog)) {
    if (entry['enable'] === false || entry['enabled'] === false || entry['source'] === 'user') continue
    const id = pickNonEmptyString(entry['key'])
    if (!id || seen.has(id)) continue
    seen.add(id)
    const i18n = isRecord(entry['i18n']) ? entry['i18n'] : undefined
    const dn = i18n && isRecord(i18n['display_name']) ? i18n['display_name'] : undefined
    const displayName = (dn ? pickNonEmptyString(dn['zh'], dn['en']) : undefined) ?? pickNonEmptyString(entry['display_name']) ?? id
    const model: QwenworkCatalogModel = {
      id,
      displayName,
      protocol: protocolOfModelEntry(entry),
      contextWindow: contextWindowOf(entry),
      inputModalities: (entry['is_vl'] ?? entry['isVl']) === true ? ['text', 'image'] : ['text'],
      supportsReasoning: (entry['is_reasoning'] ?? entry['isReasoning']) === true,
    }
    const pf = entry['price_factor'] ?? entry['priceFactor']
    if (typeof pf === 'number' && Number.isFinite(pf) && pf >= 0) model.rateMultiplier = pf
    out.push(model)
  }
  return out
}

export async function fetchQwenworkCatalog(product: QwenworkProduct, credential: QwenworkCredential, fetcher: typeof fetch, signal?: AbortSignal): Promise<QwenworkCatalogModel[]> {
  const res = await fetcher(`${product.gatewayBaseUrl}/api/desktop/chat-modes`, {
    method: 'GET',
    headers: qwenworkGatewayHeaders(product, credential),
    ...(signal ? { signal } : {}),
  })
  if (!res.ok) {
    throw new Error(`qwenwork chat-modes request failed: HTTP ${res.status}`)
  }
  const body: unknown = await res.json()
  return parseQwenworkChatModes(body)
}