/**
 * Marvis 的 uskey（设备指纹票据）纯 JS 实现。
 *
 * uskey 必须按**本次请求的 busInfo**（7 段：marvisAgentTag / marvisConversationID /
 * marvisResponseID / marvisScene / model / nonce / originOpenID）现算，并由
 * `Ual-Access-MarvisExt.uskey` 与同请求的 `qimei36` 配对；随机串必 4100404。
 *
 * uskey 里的 dev18 用 `deriveDev18(openid, qimei36)` 稳定派生（同一账号 + 同一
 * qimei36 恒定），不要每次随机。
 */

import { createCipheriv, createHash, randomBytes } from 'node:crypto'

const K_AES = Buffer.from('b3641ea93bf54cf4338bcd6c20121641', 'hex')
const K_TEA = Buffer.from('b3641ea93bf54cf4338bcd6c20164178', 'hex')
const C_CONST = Buffer.from('b3641e533bf54534358bcd6520111645', 'hex')

const ALPHA = 'CDABEFIJHGKLOPMNQRSTWXUVYZabecdfighlmjpqknouyzvrstwx0312546978+/'
const STD = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const REV: Record<string, string> = {}
for (let i = 0; i < 64; i++) REV[STD[i] as string] = ALPHA[i] as string

const DELTA = 0x9e3779b9

const TLV_HEX =
  '013e0000045900103057494e3036593036444b5631495551000a312e36302e33342e313000073738303032353500120123456789abcdef012345673000deadbeef001050ff06148d833a5e72813bad5ee9ba8200000003000001a1e9f0847c000f179492450109739ef1cc1bc86f31d0000867a9ff9fb81ae1170007352e312e342e320000000f4d61727669734167656e742e65786500120123456789abcdef012345673000deadbeef0000000954582047616d696e670000000200717b2231223a31392c223130223a302c223131223a302c223132223a302c223133223a302c223134223a22222c223135223a302c2232223a313739343932343530312c2233223a332c2234223a312c2235223a302c2236223a302c2237223a302c2238223a224d61727669732e657865227d0010d41d8cd98f00b204e9800998ecf8427e'

const TLV_TEMPLATE = Buffer.from(TLV_HEX, 'hex')

const OFF_LEN = 0
const OFF_BUSID = 8
const OFF_QIMEI1 = 47
const OFF_MD5 = 67
const OFF_MS = 87
const OFF_BLOB = 97
const OFF_RND = 114
const OFF_QIMEI2 = 152
const OFF_JSON = 189
const JSON_BYTES = 113

const BUSID = '0WIN06Y06DKV1IUQ'
const WEEK_EXE = 'Marvis.exe'
const STREAM_FLAG = 0x5a

export interface MintUskeyOptions {
  dev18?: Buffer
  rnd8?: Buffer
  head8?: Buffer
  blob?: Buffer
  nowMs?: number
  weekCount?: number
  anchorSec?: number
  flag?: number
}

function teaEncryptBlock(w0: number, w1: number, k: readonly number[]): [number, number] {
  let s = DELTA >>> 0
  for (let i = 0; i < 16; i++) {
    w0 = (w0 + ((((w1 << 4) >>> 0) + (k[0] as number)) ^ ((w1 + s) >>> 0) ^ (((w1 >>> 5) + (k[1] as number)) >>> 0))) >>> 0
    w1 = (w1 + ((((w0 << 4) >>> 0) + (k[2] as number)) ^ ((w0 + s) >>> 0) ^ (((w0 >>> 5) + (k[3] as number)) >>> 0))) >>> 0
    s = (s + DELTA) >>> 0
  }
  return [w0 >>> 0, w1 >>> 0]
}

function teaBlock(block8: Buffer, key: Buffer): Buffer {
  const k = [key.readUInt32BE(0), key.readUInt32BE(4), key.readUInt32BE(8), key.readUInt32BE(12)]
  const [w0, w1] = teaEncryptBlock(block8.readUInt32BE(0), block8.readUInt32BE(4), k)
  const out = Buffer.alloc(8)
  out.writeUInt32BE(w0 >>> 0, 0)
  out.writeUInt32BE(w1 >>> 0, 4)
  return out
}

function xorBuf(a: Buffer, b: Buffer): Buffer {
  const out = Buffer.alloc(a.length)
  for (let i = 0; i < a.length; i++) out[i] = (a[i] as number) ^ (b[i % b.length] as number)
  return out
}

function teaDualfeedback(data: Buffer, key: Buffer = K_TEA): Buffer {
  if (data.length % 8) throw new Error(`tea_dualfeedback 需 8 字节对齐: ${data.length}`)
  const out = Buffer.alloc(data.length)
  let sPrev: Buffer = Buffer.alloc(8)
  let cPrev: Buffer = Buffer.alloc(8)
  for (let i = 0; i < data.length; i += 8) {
    const chunk = data.subarray(i, i + 8)
    const s = xorBuf(chunk, cPrev)
    const c = xorBuf(teaBlock(s, key), sPrev)
    c.copy(out, i)
    sPrev = s
    cPrev = c
  }
  return out
}

function bcdSeconds(sec: number): Buffer {
  const s = String(Math.trunc(sec)).padStart(10, '0')
  if (s.length !== 10) throw new Error(`秒数必须是 10 位: ${sec}`)
  const out = Buffer.alloc(5)
  for (let i = 0; i < 10; i += 2) {
    out[i / 2] = (parseInt(s[i] as string, 10) << 4) | parseInt(s[i + 1] as string, 10)
  }
  return out
}

function buildWeekJson(sec: number, count = 19, exe = WEEK_EXE): Buffer {
  const text = `{"1":${String(count).padStart(2, '0')},"10":0,"11":0,"12":0,"13":0,"14":"","15":0,`
    + `"2":${Math.trunc(sec)},"3":3,"4":1,"5":0,"6":0,"7":0,"8":"${exe}"}`
  const out = Buffer.from(text, 'utf8')
  if (out.length !== JSON_BYTES) throw new Error(`周计数 JSON 必须 ${JSON_BYTES} 字节，实际 ${out.length}`)
  return out
}

function b64CustomEncode(raw: Buffer): string {
  const std = raw.toString('base64')
  let out = ''
  for (const ch of std) out += REV[ch] ?? ch
  return out
}

/** 同账号 + 同 qimei36 恒定；换账号或换 qimei 就变。 */
export function deriveDev18(openid: string, qimei36: string): Buffer {
  const qb = Buffer.from(String(qimei36), 'hex')
  if (qb.length !== 18) throw new Error('qimei36 必须是 36 个 hex 字符')
  const key = String(openid ?? '').trim().toUpperCase()
  return createHash('sha256')
    .update(Buffer.concat([Buffer.from('marvis-dev18-v1\0'), Buffer.from(key), Buffer.from('\0'), qb]))
    .digest()
    .subarray(0, 18)
}

export function buildTlv(
  busInfo: string,
  qimei36: string,
  opts: MintUskeyOptions = {},
): Buffer {
  const qb = Buffer.from(qimei36, 'hex')
  if (qb.length !== 18) throw new Error(`qimei36 必须是 36 个 hex 字符: ${qimei36}`)
  const ts = opts.nowMs ?? Date.now()
  const sec = opts.anchorSec ?? Math.floor(ts / 1000)

  const tlv = Buffer.from(TLV_TEMPLATE)
  tlv.writeUInt16BE(320 - 2, OFF_LEN)
  Buffer.from(BUSID, 'ascii').copy(tlv, OFF_BUSID, 0, 16)
  qb.copy(tlv, OFF_QIMEI1)
  qb.copy(tlv, OFF_QIMEI2)
  createHash('md5').update(String(busInfo), 'utf8').digest().copy(tlv, OFF_MD5)
  tlv.writeBigUInt64BE(BigInt(ts), OFF_MS)
  const bl = opts.blob ?? Buffer.concat([bcdSeconds(sec), randomBytes(10)])
  bl.copy(tlv, OFF_BLOB, 0, 15)
  ;(opts.rnd8 ?? randomBytes(8)).copy(tlv, OFF_RND, 0, 8)
  buildWeekJson(sec, opts.weekCount ?? 19).copy(tlv, OFF_JSON)
  return tlv
}

export function buildStream(
  tlv: Buffer,
  opts: { head8?: Buffer; flag?: number } = {},
): Buffer {
  if (tlv.length !== 320) throw new Error(`TLV 必须 320 字节，收到 ${tlv.length}`)
  const head = Buffer.from(opts.head8 ?? randomBytes(8))
  head[0] = ((head[0] as number) & 0xf8) | 0x06
  return Buffer.concat([head, Buffer.from([opts.flag ?? STREAM_FLAG]), tlv, Buffer.alloc(7)])
}

export function buildPayload(stream: Buffer, dev18: Buffer): Buffer {
  if (dev18.length !== 18) throw new Error(`dev18 必须 18 字节，收到 ${dev18.length}`)
  const raw = teaDualfeedback(stream)
  const ks = xorBuf(dev18.subarray(2, 18), C_CONST)
  const out = Buffer.alloc(raw.length)
  for (let i = 0; i < raw.length; i++) out[i] = (raw[i] as number) ^ (ks[i % 16] as number)
  return out
}

export function mintUskey(
  qimei36: string,
  busInfo: string,
  opts: MintUskeyOptions = {},
): string {
  const dev18 = opts.dev18 ?? randomBytes(18)
  if (dev18.length !== 18) throw new Error('dev18 必须 18 字节')
  const tlv = buildTlv(busInfo, qimei36, opts)
  const stream = buildStream(tlv, { head8: opts.head8 ?? opts.rnd8, flag: opts.flag })
  const payload = buildPayload(stream, dev18)
  const cipher = createCipheriv('aes-128-cbc', K_AES, K_AES)
  const enc = Buffer.concat([cipher.update(payload), cipher.final()])
  const header = Buffer.concat([Buffer.from('030057040111', 'hex'), dev18])
  const out = b64CustomEncode(Buffer.concat([header, enc]))
  if (out.length !== 504) throw new Error(`uskey 必须 504 字符，实际 ${out.length}`)
  return out
}
