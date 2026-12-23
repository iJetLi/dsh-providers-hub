/**
 * Marvis 的 qimei36 申请（纯 JS 实现，不依赖 native 包）。
 *
 * 上游对 qimei36 有「刚申请就要立刻用」的时间窗：新申请的 qimei36 必须在极短时间
 * 内用在请求里（隔几秒再用同一枚就会 4100404）。所以每个请求前都现申请一枚。
 */

import { createCipheriv, createDecipheriv, createHash, createPublicKey, randomBytes } from 'node:crypto'

// ── qimei 默认申请配置 ────────────────────────────────────────────────

const QIMEI_CONFIG = {
  app_key: '0WIN06Y06DKV1IUQ',
  app_version: '1.60.3400.35',
  endpoint: 'https://snowflake.qq.com/ola/v2',
  headers: {
    'Content-Type': 'application/json',
    'User-Agent': 'Mozilla/5.0 (Windows NT 6.1; Win64; x64; rv:89.0) Gecko/20100101 Firefox/89.0',
    Connection: 'close',
  } as Record<string, string>,
  header: {
    '7': 'Windows 11 Enterprise,level 22631',
    '10': '00000000000000000000000000000000',
    '11': 'Marvis.exe',
    '12': 'net_0',
  } as Record<string, string>,
  device: {
    '24': 'Intel(R) Core(TM) i7-9700 CPU @ 3.00GHz',
    '25': 'BFEBFBFF000906ED',
    '49': 0,
    '53': 0,
    '54': '{"C:":"0_1234abcd_0"}',
    '55': '{"0":"Synthetic SSD"}',
    '56': '{0123456789abcdef0123456789a}',
    '57': 'C:#{0123456789abcdef0123456789a}#0',
  } as Record<string, string | number>,
  inner_version: 1,
  inner_key_hex: 'FF802003F67F55BE8B535A97B01B459D',
  signing: {
    version: 0,
    seed8_hex: '0000000000000000',
    tail4_hex: '00000000',
    enabled: true,
  },
  rsa_public_key_pem: '-----BEGIN PUBLIC KEY-----\n'
    + 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEApLEpcsiHA/PE4MKl7WS7\n'
    + 'r11RijhytmEQH8jaY3nKhvq/KC29yEpJVAu+/asRp9mpoxCAiaTxJynVZMw5amwe\n'
    + '24ff0Eau/MLCcfG9jFq8fp0LJwXmKtJuwha2hVr6zhW1+Q1h8f3T9hu+QMZTRxqQ\n'
    + 'nIY1mjqDY1/ARAK2hMzS+uoB+COosppWgFxOcQhzkjcM7Oa0RO+rSaatWsgBrKsp\n'
    + 'VEXFMYfHS+awD8qGXZyyOVaiDNvXgLfPecJerKCOFdujwR3isgtEEe8yyRryUm1F\n'
    + 'ZgdIi8e+t23Lp0XDDB6LCox7DWLKmRjQ5K/5R7+HmSwNLANkw6yTUuLtYcoMY2nO\n'
    + 'UwIDAQAB\n'
    + '-----END PUBLIC KEY-----',
}

// ── qimei wire（protobuf / AES 内层帧） ─────────────────────────────

const INNER_IV = Buffer.from('B8221969C27A8019D533B139ADE71BCC', 'hex')
const FALLBACK_INNER_KEY = Buffer.from('FF802003F67F55BE8B535A97B01B459D', 'hex')
const SDK_VERSION = Buffer.from('5.1.4.2', 'ascii')
const UINT32_MAX = 0xffffffffn
const UINT64_MAX = (1n << 64n) - 1n
const MAX_PROTOBUF_BYTES = 1 << 20

function appendVarint(out: number[], value: bigint | number): void {
  let v = BigInt(value)
  if (v < 0n) v &= UINT64_MAX
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n))
    v >>= 7n
  }
  out.push(Number(v))
}

function appendBytesField(out: number[], number: number, value: Buffer): void {
  appendVarint(out, (number << 3) | 2)
  appendVarint(out, value.length)
  for (const b of value) out.push(b)
}

function encodeHeader(fields: Record<number, number | Buffer>): Buffer {
  const keys = Object.keys(fields).map(Number)
  if (keys.length !== 13) throw new Error('header 需要正好 13 个字段')
  for (const n of keys) {
    if (!Number.isInteger(n) || n < 1 || n > 13) throw new Error('header 字段号必须是 1..13')
  }
  if (fields[3] !== 3) throw new Error('header field 3 必须是 3')
  const versionBuf = fields[5]
  if (!Buffer.isBuffer(versionBuf) || !versionBuf.equals(SDK_VERSION)) {
    throw new Error('header field 5 必须是 5.1.4.2')
  }
  const out: number[] = []
  for (let n = 1; n <= 13; n += 1) {
    const value = fields[n] as number | Buffer
    if (n === 1 || n === 3 || n === 13) {
      if (!Number.isInteger(value)) throw new Error(`header field ${n} 需要整数`)
      appendVarint(out, n << 3)
      appendVarint(out, value as number)
    } else {
      if (!Buffer.isBuffer(value)) throw new Error(`header field ${n} 需要 Buffer`)
      appendBytesField(out, n, value)
    }
  }
  if (out.length > MAX_PROTOBUF_BYTES) throw new Error('header 超出 protobuf 预算')
  return Buffer.from(out)
}

function encodeDevicePayload(fields: Record<number, number | Buffer>): Buffer {
  const isUint32 = (n: number): boolean => n === 49 || n === 53
  const valid = (n: number): boolean => n >= 1 && n <= 57 && n !== 31 && n !== 52
  const numbers = Object.keys(fields).map(Number).sort((a, b) => a - b)
  for (const n of numbers) {
    if (!Number.isInteger(n) || !valid(n)) throw new Error(`device 字段号非法: ${n}`)
  }
  const out: number[] = []
  for (const n of numbers) {
    const value = fields[n] as number | Buffer
    if (isUint32(n)) {
      if (!Number.isInteger(value) || (value as number) < 0 || BigInt(value as number) > UINT32_MAX) {
        throw new Error(`device field ${n} 需要 uint32`)
      }
      appendVarint(out, n << 3)
      appendVarint(out, value as number)
    } else {
      if (!Buffer.isBuffer(value)) throw new Error(`device field ${n} 需要 Buffer`)
      if (value.length === 0) continue
      const cut = value.indexOf(0)
      appendBytesField(out, n, cut < 0 ? value : value.subarray(0, cut))
    }
  }
  if (out.length > MAX_PROTOBUF_BYTES) throw new Error('device payload 超出 protobuf 预算')
  return Buffer.from(out)
}

function encodeInnerFrame(
  header: Buffer,
  body: Buffer,
  options: { version: number; key: Buffer },
): Buffer {
  if (!Buffer.isBuffer(header) || !Buffer.isBuffer(body)) throw new Error('header/body 需要 Buffer')
  if (!Number.isInteger(options.version) || options.version < 0) throw new Error('version 需要 uint32')
  if (!Buffer.isBuffer(options.key) || options.key.length !== 16) throw new Error('inner key 需要 16 字节')

  const outer: number[] = []
  appendBytesField(outer, 1, header)
  appendBytesField(outer, 2, body)
  if (outer.length > MAX_PROTOBUF_BYTES) throw new Error('inner frame 超出预算')

  const padLen = 16 - (outer.length % 16)
  const padded = Buffer.concat([Buffer.from(outer), Buffer.alloc(padLen, padLen)])

  const cipher = createCipheriv('aes-128-cbc', options.key, INNER_IV)
  cipher.setAutoPadding(false)
  const ciphertext = Buffer.concat([cipher.update(padded), cipher.final()])

  const prefix = Buffer.alloc(5)
  prefix[0] = 0x03
  prefix.writeUInt32BE(options.version, 1)
  return Buffer.concat([prefix, ciphertext])
}

// ── qimei 签名（ChaCha20 混淆） ───────────────────────────────────────

const SIGMA = [0x61707865, 0x3320646e, 0x79622d32, 0x6b206574]

function rotl32(x: number, n: number): number {
  return ((x << n) | (x >>> (32 - n))) >>> 0
}

function quarterRound(x: Uint32Array, a: number, b: number, c: number, d: number): void {
  x[a] = ((x[a] as number) + (x[b] as number)) >>> 0
  x[d] = rotl32((x[d] as number) ^ (x[a] as number), 16)
  x[c] = ((x[c] as number) + (x[d] as number)) >>> 0
  x[b] = rotl32((x[b] as number) ^ (x[c] as number), 12)
  x[a] = ((x[a] as number) + (x[b] as number)) >>> 0
  x[d] = rotl32((x[d] as number) ^ (x[a] as number), 8)
  x[c] = ((x[c] as number) + (x[d] as number)) >>> 0
  x[b] = rotl32((x[b] as number) ^ (x[c] as number), 7)
}

function chachaBlock(key: Buffer, counterLo: number, counterHi: number, nonceLo: number, nonceHi: number): Buffer {
  const state = new Uint32Array(16)
  state[0] = SIGMA[0] as number
  state[1] = SIGMA[1] as number
  state[2] = SIGMA[2] as number
  state[3] = SIGMA[3] as number
  for (let i = 0; i < 8; i += 1) state[4 + i] = key.readUInt32LE(i * 4)
  state[12] = counterLo >>> 0
  state[13] = counterHi >>> 0
  state[14] = nonceLo >>> 0
  state[15] = nonceHi >>> 0

  const x = new Uint32Array(state)
  for (let i = 0; i < 10; i += 1) {
    quarterRound(x, 0, 4, 8, 12)
    quarterRound(x, 1, 5, 9, 13)
    quarterRound(x, 2, 6, 10, 14)
    quarterRound(x, 3, 7, 11, 15)
    quarterRound(x, 0, 5, 10, 15)
    quarterRound(x, 1, 6, 11, 12)
    quarterRound(x, 2, 7, 8, 13)
    quarterRound(x, 3, 4, 9, 14)
  }
  const out = Buffer.alloc(64)
  for (let i = 0; i < 16; i += 1) {
    out.writeUInt32LE(((x[i] as number) + (state[i] as number)) >>> 0, i * 4)
  }
  return out
}

function chacha20(key: Buffer, nonce16: Buffer, data: Buffer): Buffer {
  if (key.length !== 32) throw new Error('chacha20 key 需要 32 字节')
  if (nonce16.length !== 16) throw new Error('chacha20 nonce 需要 16 字节')
  const counterLo = nonce16.readUInt32LE(0)
  const counterHi = nonce16.readUInt32LE(4)
  const nonceLo = nonce16.readUInt32LE(8)
  const nonceHi = nonce16.readUInt32LE(12)

  const out = Buffer.alloc(data.length)
  let offset = 0
  let lo = counterLo
  let hi = counterHi
  while (offset < data.length) {
    const block = chachaBlock(key, lo, hi, nonceLo, nonceHi)
    const take = Math.min(64, data.length - offset)
    for (let i = 0; i < take; i += 1) {
      out[offset + i] = (data[offset + i] as number) ^ (block[i] as number)
    }
    offset += take
    lo = (lo + 1) >>> 0
    if (lo === 0) hi = (hi + 1) >>> 0
  }
  return out
}

const DEFAULT_PREFIX = Buffer.from('B435B4069B69AD11ED309651F7DBFA2D', 'hex')
const CHACHA_NONCE = Buffer.concat([Buffer.alloc(8), Buffer.from('a3a244ef7fe5a465', 'hex')])
const HEADER = Buffer.from('4c438510', 'hex')
const MASK_SUFFIX = Buffer.from('78563412', 'hex')

function be32(value: number): Buffer {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(Number(value) >>> 0, 0)
  return b
}

function le32(value: number): Buffer {
  const b = Buffer.alloc(4)
  b.writeUInt32LE(Number(value) >>> 0, 0)
  return b
}

interface SigningConfig {
  version: number
  seed8?: Buffer
  tail4?: Buffer
  enabled?: boolean
}

function computeSignature(material: Buffer, ticks100ns: bigint, config: SigningConfig): string {
  if (!Buffer.isBuffer(material)) throw new Error('signing material 需要 Buffer')
  if (!config || typeof config.version !== 'number') throw new Error('signing config 非法')
  const enabled = config.enabled !== false
  if (material.length === 0 || !enabled) return ''

  const first = createHash('md5').update(material).digest()
  const fractionUs = Number((ticks100ns % 10000000n) / 10n)

  const chachaKey = Buffer.concat([le32(fractionUs), Buffer.alloc(28)])
  const transformed = chacha20(chachaKey, CHACHA_NONCE, first)

  const dynamicKey = Buffer.from([
    0x28, transformed[5] as number, 0x47, 0x2b, first[4] as number, 0x2c, 0x4c, 0x4b,
  ])
  const prefix = config.version ? (config.seed8 as Buffer) : DEFAULT_PREFIX
  const second = createHash('md5').update(Buffer.concat([prefix, dynamicKey])).digest()

  const mask = Buffer.concat([
    first.subarray(0, 4),
    Buffer.from([(fractionUs >>> 24) & 0xff, 0, 0, 0]),
    transformed.subarray(1, 5),
    MASK_SUFFIX,
  ])

  const obfuscated = Buffer.alloc(16)
  for (let i = 0; i < 16; i += 1) {
    obfuscated[i] = (second[i] as number) ^ (dynamicKey[i & 7] as number) ^ (mask[i] as number)
  }

  const head = Buffer.concat([
    HEADER,
    first.subarray(4, 5),
    transformed.subarray(5, 6),
    be32(fractionUs),
    obfuscated,
  ])
  const suffix = Buffer.concat([be32(config.version), config.tail4 as Buffer])
  return Buffer.concat([head, suffix]).toString('hex')
}

// ── qimei 包（RSA / AES / 字段序列化） ────────────────────────────────

const INT64_MAX = (1n << 63n) - 1n

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let result = 1n
  let b = base % mod
  let e = exp
  while (e > 0n) {
    if (e & 1n) result = (result * b) % mod
    b = (b * b) % mod
    e >>= 1n
  }
  return result
}

function escapeValue(buf: Buffer): Buffer {
  const out: number[] = []
  for (const byte of buf) {
    if (byte === 0x5c) out.push(0x5c, 0x5c)
    else if (byte === 0x22) out.push(0x5c, 0x22)
    else if (byte === 0x2f) out.push(0x5c, 0x2f)
    else out.push(byte)
  }
  return Buffer.from(out)
}

function serializeMap(map: Record<string, Buffer>): Buffer {
  const keys = Object.keys(map).sort()
  const parts = keys.map((k) => {
    const name = Buffer.from(k, 'ascii')
    const value = escapeValue(map[k] as Buffer)
    return Buffer.concat([
      Buffer.from('"'), name, Buffer.from('":"'), value, Buffer.from('"'),
    ])
  })
  return Buffer.concat([
    Buffer.from('{'),
    ...parts.flatMap((p, i) => (i ? [Buffer.from(','), p] : [p])),
    Buffer.from('}'),
  ])
}

interface PacketOptions {
  appKey: Buffer
  rsaPublicKeyPem: string
  key: Buffer
  iv: Buffer
  nonce: Buffer
  timestampMs: number
  ticks100ns: bigint
  signing: SigningConfig
  rsaPadding: Buffer
}

function encodePacket(innerFrame: Buffer, opts: PacketOptions): Buffer {
  const { appKey, rsaPublicKeyPem, key, iv, nonce, signing, rsaPadding } = opts
  if (!Buffer.isBuffer(innerFrame)) throw new Error('innerFrame 需要 Buffer')
  if (key.length !== 16 || iv.length !== 16 || nonce.length !== 8) {
    throw new Error('key/iv 需要 16 字节，nonce 需要 8 字节')
  }
  if (rsaPadding.length !== 221 || rsaPadding.includes(0)) {
    throw new Error('rsaPadding 必须是 221 个非零字节')
  }
  const ts = BigInt(opts.timestampMs)
  const ticks = BigInt(opts.ticks100ns)
  if (ts < 0n || ts > INT64_MAX || ticks < 0n || ticks > INT64_MAX) {
    throw new Error('时钟超出 int64 范围')
  }

  const pub = createPublicKey(rsaPublicKeyPem)
  const jwk = pub.export({ format: 'jwk' }) as { n: string; e: string }
  const n = BigInt('0x' + Buffer.from(jwk.n, 'base64url').toString('hex'))
  const e = BigInt('0x' + Buffer.from(jwk.e, 'base64url').toString('hex'))

  const encodedKey = Buffer.concat([
    Buffer.from([0x00, 0x02]), rsaPadding, Buffer.from([0x00]), key, iv,
  ])
  const message = BigInt('0x' + encodedKey.toString('hex'))
  const encrypted = modPow(message, e, n)
  const encryptedKey = Buffer.from(encrypted.toString(16).padStart(512, '0'), 'hex')
  const keyBase64 = encryptedKey.toString('base64')

  const padLen = 16 - (innerFrame.length % 16) || 16
  const padded = Buffer.concat([innerFrame, Buffer.alloc(padLen, padLen)])
  const cipher = createCipheriv('aes-128-cbc', key, iv)
  cipher.setAutoPadding(false)
  const ciphertext = Buffer.concat([cipher.update(padded), cipher.final()])
  const paramsBase64 = ciphertext.toString('base64')

  const timestamp = Buffer.from(String(opts.timestampMs), 'ascii')
  const nonceHex = Buffer.from(nonce.toString('hex'), 'ascii')
  const material = Buffer.concat([
    Buffer.from('1'), Buffer.from(keyBase64, 'ascii'),
    Buffer.from(paramsBase64, 'ascii'), timestamp, nonceHex,
  ])
  const signature = computeSignature(material, ticks, signing)
  const signatureBuf = Buffer.from(signature, 'ascii')

  const extension = serializeMap({ app_key: appKey })
  return serializeMap({
    cpt: Buffer.from('1'),
    ext: extension,
    ky: Buffer.from(keyBase64, 'ascii'),
    nn: nonceHex,
    pms: Buffer.from(paramsBase64, 'ascii'),
    sn: signatureBuf,
    tm: timestamp,
  })
}

// ── qimei 响应解析 ───────────────────────────────────────────────────

const PRIMARY = /^[0-9A-Fa-f]{24}3000[0-9A-Fa-f]{8}$/

function readVarint(data: Buffer, offset: number): [bigint, number] {
  let value = 0n
  for (let i = 0; i < 10; i += 1) {
    if (offset >= data.length) throw new Error('varint 截断')
    const byte = data[offset] as number
    offset += 1
    if (i === 9 && byte > 1) throw new Error('varint 超过 64 位')
    value |= BigInt(byte & 0x7f) << BigInt(i * 7)
    if (byte < 0x80) {
      if (i > 0 && byte === 0) throw new Error('varint 非规范')
      return [value, offset]
    }
  }
  throw new Error('varint 超过 64 位')
}

function parseFields(plaintext: Buffer): Record<number, Buffer> {
  const fields: Record<number, Buffer> = {}
  let offset = 0
  while (offset < plaintext.length) {
    const [tag, afterTag] = readVarint(plaintext, offset)
    offset = afterTag
    const number = Number(tag >> 3n)
    const wireType = Number(tag & 7n)
    if (number === 0) throw new Error('字段号非法')
    const known = number >= 1 && number <= 4
    if (known && (wireType !== 2 || fields[number] !== undefined)) {
      throw new Error('已知字段必须是唯一的 byte string')
    }
    let length: number
    if (wireType === 0) {
      const [, after] = readVarint(plaintext, offset)
      offset = after
      continue
    } else if (wireType === 1) {
      length = 8
    } else if (wireType === 2) {
      const [raw, after] = readVarint(plaintext, offset)
      offset = after
      length = Number(raw)
    } else if (wireType === 5) {
      length = 4
    } else {
      throw new Error('不支持的 wire type')
    }
    if (length > plaintext.length - offset) throw new Error('字段截断')
    if (known) fields[number] = plaintext.subarray(offset, offset + length)
    offset += length
  }
  return fields
}

function decodeResponse(response: unknown, options: { key: Buffer; iv: Buffer }): { qimei36: string } {
  const { key, iv } = options
  if (!Buffer.isBuffer(key) || key.length !== 16) throw new Error('key 需要 16 字节')
  if (!Buffer.isBuffer(iv) || iv.length !== 16) throw new Error('iv 需要 16 字节')

  let envelope: { code?: unknown; data?: unknown }
  if (typeof response === 'object' && response !== null && !Buffer.isBuffer(response)) {
    envelope = response as { code?: unknown; data?: unknown }
  } else {
    const text = Buffer.isBuffer(response) ? response.toString('utf8') : String(response)
    if (!text.trim()) throw new Error('QIMEI 响应为空')
    try {
      envelope = JSON.parse(text) as { code?: unknown; data?: unknown }
    } catch {
      throw new Error(`QIMEI 响应不是 JSON: ${text.slice(0, 80)}`)
    }
  }
  if (!envelope || typeof envelope !== 'object') throw new Error('响应不是 JSON 对象')
  const code = envelope.code
  if (!(code === '0' || code === 0)) throw new Error(`响应未成功: code=${String(code)}`)
  if (typeof envelope.data !== 'string') throw new Error('响应 data 必须是 Base64 文本')

  const ciphertext = Buffer.from(envelope.data, 'base64')
  if (ciphertext.length === 0 || ciphertext.length % 16 !== 0) {
    throw new Error('密文不是完整的非空 AES 块')
  }

  const decipher = createDecipheriv('aes-128-cbc', key, iv)
  let plaintext: Buffer
  try {
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()])
  } catch {
    throw new Error('响应解密或 padding 无效')
  }

  const fields = parseFields(plaintext)
  const primary = fields[1]
  if (!primary) throw new Error('缺少主 QIMEI 字段')
  const qimei36 = primary.toString('ascii')
  if (!PRIMARY.test(qimei36)) throw new Error('主 QIMEI 字段格式非法')
  return { qimei36 }
}

// ── qimei 申请 ───────────────────────────────────────────────────────

function normalizeMac(mac: string): string {
  const hex = String(mac || '').replace(/[:-]/g, '').toLowerCase()
  if (!/^[0-9a-f]{12}$/.test(hex)) throw new Error(`MAC 格式非法: ${mac}`)
  if (hex === '000000000000') throw new Error('MAC 不能是全零')
  if (parseInt(hex.slice(0, 2), 16) & 1) throw new Error('MAC 必须是单播地址（首字节最低位为 0）')
  return hex
}

function tokenHex(n: number): string {
  return randomBytes(n).toString('hex')
}

function randomNonZero(count: number): Buffer {
  const out = Buffer.alloc(count)
  for (let i = 0; i < count; i += 1) {
    let b = 0
    while (b === 0) b = randomBytes(1)[0] as number
    out[i] = b
  }
  return out
}

function buildQimeiHeader(config: typeof QIMEI_CONFIG, guid: string, timestampMs: number): Record<number, number | Buffer> {
  const header: Record<number, number | Buffer> = {}
  for (let i = 1; i <= 13; i += 1) header[i] = Buffer.alloc(0)
  for (const [key, value] of Object.entries(config.header)) {
    header[Number(key)] = Buffer.from(String(value), 'utf8')
  }
  header[1] = 1
  header[2] = Buffer.from(String(timestampMs) + tokenHex(8), 'ascii')
  header[3] = 3
  header[4] = Buffer.from(config.app_key, 'ascii')
  header[5] = Buffer.from('5.1.4.2', 'ascii')
  header[6] = Buffer.from(config.app_version, 'ascii')
  header[8] = Buffer.from(guid, 'ascii')
  header[9] = Buffer.alloc(0)
  header[13] = 1
  return header
}

function buildQimeiDevice(config: typeof QIMEI_CONFIG, mac: string, guid: string): Record<number, number | Buffer> {
  const device: Record<number, number | Buffer> = {}
  for (const [key, value] of Object.entries(config.device)) {
    const n = Number(key)
    device[n] = (n === 49 || n === 53) ? Number(value) : Buffer.from(String(value), 'utf8')
  }
  device[20] = Buffer.from(mac, 'ascii')
  device[32] = Buffer.from(guid, 'ascii')
  device[42] = Buffer.from('Synthetic Ethernet Adapter,6,' + mac + ';', 'ascii')
  return device
}

/** 随机单播 MAC。 */
export function randomMac(): string {
  const b = randomBytes(6)
  b[0] = 0x02 | ((b[0] as number) & 0xfc)
  if (!b.some((x) => x !== 0)) b[5] = 1
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('')
}

/** qimei36 申请/解码失败（与 chat 上游失败区分：调用方不应按账号轮换重试）。 */
export class MarvisQimeiError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'MarvisQimeiError'
  }
}

/** `generateQimei` 的选项（`key`/`iv`/`nonce`/`rsaPadding` 仅供单测注入固定随机材料）。 */
export interface GenerateQimeiOptions {
  /** 请求超时（毫秒，默认 8000）。 */
  timeoutMs?: number
  /** 调用方取消信号（与内部超时取 OR）。 */
  signal?: AbortSignal
  /** 可注入的 fetch 实现（默认全局 fetch，单测用）。 */
  fetchImpl?: typeof fetch
  key?: Buffer
  iv?: Buffer
  nonce?: Buffer
  rsaPadding?: Buffer
}

async function generateQimeiInner(mac: string, options: GenerateQimeiOptions): Promise<string> {
  const config = QIMEI_CONFIG
  const macHex = normalizeMac(mac)

  const guid = createHash('md5')
    .update('qimei-experimental-mac-v1:' + macHex, 'ascii')
    .digest('hex')
    .toUpperCase()

  const nowNs = BigInt(Date.now()) * 1000000n + (process.hrtime.bigint() % 1000000n)
  const timestampMs = Number(nowNs / 1000000n)
  const ticks100ns = nowNs / 100n

  const header = buildQimeiHeader(config, guid, timestampMs)
  const device = buildQimeiDevice(config, macHex, guid)

  const innerKey = config.inner_key_hex ? Buffer.from(config.inner_key_hex, 'hex') : FALLBACK_INNER_KEY
  const key = options.key ?? randomBytes(16)
  const iv = options.iv ?? randomBytes(16)
  const nonce = options.nonce ?? randomBytes(8)
  if (key.length !== 16 || iv.length !== 16 || nonce.length !== 8) {
    throw new Error('注入的 key/iv/nonce 长度不合法')
  }
  const rsaPadding = options.rsaPadding ?? randomNonZero(221)
  if (rsaPadding.length !== 221) throw new Error('注入的 rsaPadding 必须是 221 字节')

  const inner = encodeInnerFrame(
    encodeHeader(header),
    encodeDevicePayload(device),
    { version: config.inner_version ?? 1, key: innerKey },
  )

  const signingCfg = config.signing
  const body = encodePacket(inner, {
    appKey: Buffer.from(config.app_key, 'ascii'),
    rsaPublicKeyPem: config.rsa_public_key_pem,
    key,
    iv,
    nonce,
    timestampMs,
    ticks100ns,
    signing: {
      version: signingCfg.version ?? 0,
      seed8: Buffer.from(signingCfg.seed8_hex || '0000000000000000', 'hex'),
      tail4: Buffer.from(signingCfg.tail4_hex || '00000000', 'hex'),
      enabled: signingCfg.enabled !== false,
    },
    rsaPadding,
  })

  const headers = { ...config.headers, 'Accept-Encoding': 'identity' }
  const timeoutSignal = AbortSignal.timeout(options.timeoutMs ?? 8000)
  const signal = options.signal === undefined
    ? timeoutSignal
    : AbortSignal.any([options.signal, timeoutSignal])
  const fetchImpl = options.fetchImpl ?? fetch
  const response = await fetchImpl(config.endpoint, {
    method: 'POST',
    headers,
    body,
    redirect: 'manual',
    signal,
  })
  const text = await response.text()
  if (!response.ok) {
    throw new Error(`QIMEI 上游 HTTP ${response.status}: ${text.slice(0, 200)}`)
  }
  const decoded = decodeResponse(text, { key, iv })
  return decoded.qimei36.toLowerCase()
}

/**
 * 向 qimei 网关申请一枚新的 qimei36（按给定 MAC）。
 *
 * 失败统一包成 {@link MarvisQimeiError}（`signal` 已被调用方取消时保留原始
 * AbortError，让上层按「取消」而不是「qimei 失败」处理）。
 */
export async function generateQimei(mac: string, options: GenerateQimeiOptions = {}): Promise<string> {
  try {
    return await generateQimeiInner(mac, options)
  } catch (error) {
    if (error instanceof MarvisQimeiError) throw error
    if (options.signal?.aborted === true) throw error
    throw new MarvisQimeiError(
      `QIMEI 申请失败：${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }
}

/** 每次聊天请求前现申请一枚全新的 qimei36（可传调用方取消信号；单测可注入固定随机材料）。 */
export async function freshQimei36(options: GenerateQimeiOptions = {}): Promise<string> {
  return generateQimei(randomMac(), options)
}
