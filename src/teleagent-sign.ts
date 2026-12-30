/**
 * TeleAgent 云网关请求签名（v1 两轮嵌套 HMAC-SHA256）。
 *
 * ## 协议（官方桌面端实测，旧连接器 `sign.js` MIT 实现）
 *
 * ```
 * K        = X-Token 第三段（JWT signature，不是渠道 API Key，也不是 sign_key）
 * m1       = ["superagent-auth-v1", token, installId, tsSec, nonce].join("/")
 * sig1     = hex(HMAC_SHA256(K, m1))
 * bodyHash = hex(SHA256(实际发送的请求体字节))
 * m2       = ["superagent-auth-v1", METHOD, signPath, tsSec, nonce,
 *             appVersion, bodyHash].join("\n")
 * sig2     = hex(HMAC_SHA256(sig1, m2))   → X-Superagent-Signature
 * ```
 *
 * 易错点（全部有实测记录）：
 * - 第一轮用 `/` 分隔、第二轮用 `\n`；
 * - 时间戳是**秒**（10 位），毫秒会 40103；
 * - 哈希必须覆盖**实际发出的字节**，故本模块收字符串 body 而不是重序列化；
 * - 头里的签名版本是 `v1`，消息里的方案是 `superagent-auth-v1`；
 * - 编码是小写 hex；
 * - nonce 是带连字符的 UUID，m1 / m2 / 头里同一个。
 *
 * 业务接口（user_info / 余额 / 签到）**不需要签名**，只要 `X-Token` 与基础头。
 *
 * @module teleagent-sign
 */

import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { TELEAGENT, type TeleagentProduct } from './teleagent-product.js'

/** 旧连接器凭据归一后的最小形状（本模块只读这几个字段）。 */
export interface TeleagentSignCredential {
  readonly access_token: string
  readonly install_id?: string
  readonly device_id?: string
}

const B62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'

function base62(n: number): string {
  let out = ''
  for (let i = 0; i < n; i += 1) out += B62[randomBytes(1)[0] % 62]
  return out
}

/** 内核形状 `<prefix>_<12hex><14base62>` 的追踪 id（不参与签名校验）。 */
export function teleagentTrackingId(prefix: string): string {
  const ms = Date.now()
  const inv = (~ms) >>> 0
  const hex = (inv.toString(16) + randomBytes(3).toString('hex')).slice(0, 12).padEnd(12, '0')
  return `${prefix}_${hex}${base62(14)}`
}

/** UUIDv7（X-Request-Id 形状，不参与签名校验）。 */
export function teleagentUuidv7(): string {
  const bytes = randomBytes(16)
  const ms = Date.now()
  bytes[0] = (ms / 2 ** 40) & 0xff
  bytes[1] = (ms / 2 ** 32) & 0xff
  bytes[2] = (ms / 2 ** 24) & 0xff
  bytes[3] = (ms / 2 ** 16) & 0xff
  bytes[4] = (ms / 2 ** 8) & 0xff
  bytes[5] = ms & 0xff
  bytes[6] = (bytes[6] & 0x0f) | 0x70
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const h = bytes.toString('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

/**
 * 从 `<tenant>:<JWT>` 形状的 token 里取签名密钥（JWT 第三段）。
 *
 * @throws 当 token 不是 JWT 形状（缺第三段）时抛错；错误消息**不含** token。
 */
export function teleagentSigningKeyOf(token: string): string {
  if (typeof token !== 'string' || token.length === 0) {
    throw new Error('TeleAgent: 缺少 X-Token，请先登录')
  }
  const jwt = token.includes(':') ? token.split(':').slice(1).join(':') : token
  const parts = jwt.split('.')
  if (parts.length < 3 || !parts[2]) {
    throw new Error('TeleAgent: X-Token 不是 <tenant>:<JWT> 形状，无法提取签名密钥')
  }
  return parts[2]
}

/** 计算 v1 `X-Superagent-Signature`。 */
export function computeTeleagentSignature(input: {
  token: string
  installId: string
  tsSec: number
  nonce: string
  /** **实际发送**的请求体字符串或字节。 */
  body: string | Uint8Array
  method?: string
  signPath?: string
  appVersion?: string
  signScheme?: string
}): string {
  const product: TeleagentProduct = TELEAGENT
  const key = teleagentSigningKeyOf(input.token)
  const scheme = input.signScheme ?? product.signScheme
  const appVersion = input.appVersion ?? product.appVersion

  const m1 = [scheme, input.token, input.installId, String(input.tsSec), input.nonce].join('/')
  const sig1 = createHmac('sha256', key).update(m1, 'utf8').digest('hex')

  const bodyBytes = typeof input.body === 'string' ? Buffer.from(input.body, 'utf8') : Buffer.from(input.body)
  const bodyHash = createHash('sha256').update(bodyBytes).digest('hex')
  const m2 = [
    scheme,
    (input.method ?? 'POST').toUpperCase(),
    input.signPath ?? product.signPath,
    String(input.tsSec),
    input.nonce,
    appVersion,
    bodyHash,
  ].join('\n')
  return createHmac('sha256', sig1).update(m2, 'utf8').digest('hex')
}

/**
 * 构造一次推理请求的完整头。
 *
 * ⚠️ `body` 必须是**传给 fetch 的同一个字符串**（网关按实际字节重算哈希）。
 */
export function buildTeleagentInferHeaders(input: {
  credential: TeleagentSignCredential
  body: string | Uint8Array
  method?: string
  signPath?: string
  /** 单测注入固定时刻；生产不传。 */
  nowMs?: number
}): Record<string, string> {
  const credential = input.credential
  const token = credential.access_token
  if (!token) throw new Error('TeleAgent: 缺少 X-Token，请先登录')
  const installId = credential.install_id ?? ''
  if (!installId) throw new Error('TeleAgent: 缺少 installId（登录凭据不完整），请重新导入登录')

  const tsSec = Math.floor((input.nowMs ?? Date.now()) / 1000)
  const nonce = randomUUID()
  const method = input.method ?? 'POST'
  const signPath = input.signPath ?? TELEAGENT.signPath
  const signature = computeTeleagentSignature({
    token,
    installId,
    tsSec,
    nonce,
    body: input.body,
    method,
    signPath,
  })
  const sessionId = teleagentTrackingId('ses')
  const headers: Record<string, string> = {
    Accept: 'text/event-stream',
    Authorization: `Bearer ${TELEAGENT.channelApiKey}`,
    'Cache-Control': 'no-cache',
    'Content-Type': 'application/json',
    'User-Agent': TELEAGENT.userAgent,
    'X-App-Version': TELEAGENT.appVersion,
    'X-Message-Id': teleagentTrackingId('msg'),
    'X-Request-Id': teleagentUuidv7(),
    'X-Route-Target': TELEAGENT.routeTarget,
    'X-Session-Id': sessionId,
    'X-Superagent-Nonce': nonce,
    'X-Superagent-Sign-Version': TELEAGENT.signVersion,
    'X-Superagent-Signature': signature,
    'X-Superagent-Timestamp': String(tsSec),
    'X-Teleai-Client-Type': 'desktop',
    'X-Teleai-Root-Session-Id': sessionId,
    'X-Teleai-Run-Unit-Type': 'agent_loop',
    'X-Teleai-Upstream-Request-Id': randomUUID(),
    'X-Token': token,
  }
  if (credential.device_id) headers['X-Superagent-Device-Id'] = credential.device_id
  headers['X-Superagent-Install-Id'] = installId
  return headers
}

/** 业务接口（user_info / 余额 / 签到）的头：只要 X-Token，不签名。 */
export function buildTeleagentBusinessHeaders(
  credential: TeleagentSignCredential,
  nowMs: number = Date.now(),
): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'X-Token': credential.access_token,
    'X-App-Version': TELEAGENT.appVersion,
    'X-Superagent-Timestamp': String(Math.floor(nowMs / 1000)),
    'X-Superagent-Nonce': randomUUID(),
    'X-Route-Target': TELEAGENT.routeTarget,
    'User-Agent': TELEAGENT.userAgent,
  }
  if (credential.device_id) headers['X-Superagent-Device-Id'] = credential.device_id
  if (credential.install_id) headers['X-Superagent-Install-Id'] = credential.install_id
  return headers
}
