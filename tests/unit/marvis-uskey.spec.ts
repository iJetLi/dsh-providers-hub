/**
 * Marvis uskey 出票算法的 golden vector 与结构断言。
 *
 * 为什么需要它：`marvis-uskey.ts` 是逆向复刻（AES-128-CBC + TEA 双反馈 + 自定义
 * base64 + 320 字节 TLV 模板）。没有字节级 golden 时，改错 TEA 轮数、换回标准
 * base64、忽略 dev18 等变异都能让全套测试保持绿色（对抗审计 21 个小变异无牙）。
 *
 * golden 输入/输出取自 magpie 插件 `local-uskey.mjs` 的 `selftest()`（同源参考实现），
 * 并在本仓重新跑出逐字相同的 504 字符。
 */
import { describe, expect, it } from 'vitest'
import {
  buildPayload,
  buildStream,
  buildTlv,
  deriveDev18,
  mintUskey,
} from '../../src/marvis-uskey.js'

// 以下 QIMEI / BUS_INFO / openid 取自 magpie 插件 `local-uskey.mjs` 的 selftest() 参考向量，
// 是参考实现的固定测试输入（非真实账号 openid / 非抓包值）；GOLDEN_USKEY 为同源参考输出。
const QIMEI = 'ae4d11adae8bf584ed1aed8730001911ac06'
const BUS_INFO = 'marvisAgentTag=main&marvisConversationID=11111111-1111-1111-1111-111111111111'
  + '&marvisResponseID=chatcmpl-22222222-2222-2222-2222-222222222222'
  + '&marvisScene=agent_chat&model=main-auto'
  + '&nonce=33333333-3333-3333-3333-333333333333'
  + '&originOpenID=5A428647C87D7ADC9DF0DC7E192CF0C1'
const DEV18 = Buffer.from('00112233445566778899aabbccddeeff0011', 'hex')
const RND8 = Buffer.from('0102030405060708', 'hex')
const BLOB = Buffer.from('179492450109739ef1cc1bc86f3100', 'hex').subarray(0, 15)
const NOW_MS = 1_794_924_501_000
const ANCHOR_SEC = 1_794_924_501
const GOLDEN_USKEY = 'CsDVDCERCDEhO0RXZqdHpao9xP2v/sCRz4BrkuMroOsDT+EMJzY9DQ1VK+3zb8Sd9WhxTtOW/4wP1eOwgKDYLjP4AA0Gw8t69VJXFKeuKrUSKafnRm3AjaNjNnuFuc/i/xThEgb/XlfsRv8ZI9E6BJgJhtfhO29QyqTS2hBhP6NSjOv/Pmrxdx67DGx7Bbub7GfomozZ4+fFwFXltwakUcoDkHSMuvtPUe3EtUS6uoQ07FLuH446p4+IG50mbqjhgiel3GCJHH/zavLMB0nLsOX0GYdw//93Ee8g59hok6AHuZMjp7pryVPc2NS/FGQ3VvZ6a4UCTW6nJrNvTBzJrXApOGJNgf8LwQBvlgWEhaTCqG/SQu2+ip/2Vt8X+hu+q2B1iMJFYdrsr+j0RxfIm/jUgBwG4ZxeQ+IEF26ZG8gwCCTG6u4xK0EPHsedTgAxcfDZw4Ai/0WfawJ7uwu6iMINwNoY6VXxz7kfifhRJ/IPNrUcHwh8XQ=='

const FIXED = {
  nowMs: NOW_MS,
  anchorSec: ANCHOR_SEC,
  dev18: DEV18,
  rnd8: RND8,
  blob: BLOB,
  weekCount: 19,
  head8: Buffer.from('0102030405060708', 'hex'),
  flag: 0x5a,
}

describe('★★★ mintUskey golden（字节级）', () => {
  it('固定输入 ⇒ 逐字节等于参考实现的 504 字符输出', () => {
    const out = mintUskey(QIMEI, BUS_INFO, FIXED)
    expect(out).toBe(GOLDEN_USKEY)
    expect(out).toHaveLength(504)
    // 自定义 base64 解码后 376 字节（376 = 前缀 24 + AES 密文 352）
    const std = out.replace(/[^A-Za-z0-9+/=]/g, '') // 先确保无非法字符
    expect(std).toBe(out)
    // 前 8 字符来自固定 6 字节头 030057040111（custom base64）
    expect(out.startsWith('CsDVDCER')).toBe(true)
  })

  it('golden 对输入敏感：busInfo / qimei / dev18 / 周计数 / 时间戳任一变化都变', () => {
    const base = mintUskey(QIMEI, BUS_INFO, FIXED)
    expect(mintUskey(QIMEI, `${BUS_INFO}x`, FIXED)).not.toBe(base)
    expect(mintUskey('ae4d11adae8bf584ed1aed8730001911ac07', BUS_INFO, FIXED)).not.toBe(base)
    expect(mintUskey(QIMEI, BUS_INFO, { ...FIXED, dev18: Buffer.alloc(18, 1) })).not.toBe(base)
    expect(mintUskey(QIMEI, BUS_INFO, { ...FIXED, weekCount: 7 })).not.toBe(base)
    expect(mintUskey(QIMEI, BUS_INFO, { ...FIXED, nowMs: NOW_MS + 1 })).not.toBe(base)
    expect(mintUskey(QIMEI, BUS_INFO, { ...FIXED, flag: 0x11 })).not.toBe(base)
  })

  it('输出只使用自定义 base64 字母表（不是标准 base64）', () => {
    const ALPHA = 'CDABEFIJHGKLOPMNQRSTWXUVYZabecdfighlmjpqknouyzvrstwx0312546978+/'
    const out = mintUskey(QIMEI, BUS_INFO, FIXED)
    expect([...out.slice(0, -2)].every((ch) => ALPHA.includes(ch))).toBe(true)
    // 标准 base64 的字母表会把 030057040111 编成 AwBXBAER，而不是 CsDVDCER
    expect(out.startsWith('AwBXBAER')).toBe(false)
  })

  it('非法输入必须响亮报错（不能静默产出错误票据）', () => {
    expect(() => mintUskey('abc', BUS_INFO, FIXED)).toThrow(/qimei36/)
    expect(() => mintUskey(QIMEI, BUS_INFO, { ...FIXED, dev18: Buffer.alloc(17) })).toThrow(/dev18/)
  })
})

describe('★★★ buildTlv（320 字节模板与字段位置）', () => {
  it('固定输入 ⇒ 长度 320、字段位置逐格正确（md5 与周计数 JSON 精确匹配）', () => {
    const tlv = buildTlv(BUS_INFO, QIMEI, FIXED)
    expect(tlv).toHaveLength(320)
    expect(tlv.readUInt16BE(0)).toBe(318)
    expect(tlv.subarray(8, 24).toString('ascii')).toBe('0WIN06Y06DKV1IUQ')
    expect(tlv.subarray(47, 65).toString('hex')).toBe(QIMEI)
    expect(tlv.subarray(152, 170).toString('hex')).toBe(QIMEI)
    expect(tlv.subarray(67, 83).toString('hex')).toBe('467ec2e2e94fd8a28542a6fcdc70feac')
    expect(tlv.readBigUInt64BE(87).toString()).toBe(String(NOW_MS))
    expect(tlv.subarray(97, 112).toString('hex')).toBe(BLOB.toString('hex'))
    expect(tlv.subarray(114, 122).toString('hex')).toBe(RND8.toString('hex'))
    expect(tlv.subarray(189, 302).toString('utf8')).toBe(
      '{"1":19,"10":0,"11":0,"12":0,"13":0,"14":"","15":0,"2":1794924501,"3":3,"4":1,"5":0,"6":0,"7":0,"8":"Marvis.exe"}',
    )
  })

  it('busInfo 的 md5 字段确实随 busInfo 变化（常量 md5 变异会红）', () => {
    const a = buildTlv(BUS_INFO, QIMEI, FIXED).subarray(67, 83).toString('hex')
    const b = buildTlv(`${BUS_INFO}diff`, QIMEI, FIXED).subarray(67, 83).toString('hex')
    expect(a).not.toBe(b)
  })

  it('周计数 JSON 恒为 113 字节，且 count 两位数补零', () => {
    const tlv = buildTlv(BUS_INFO, QIMEI, { ...FIXED, weekCount: 7 })
    expect(tlv.subarray(189, 302).toString('utf8')).toContain('"1":07,')
    expect(Buffer.byteLength(tlv.subarray(189, 302).toString('utf8'))).toBe(113)
  })
})

describe('★★★ deriveDev18（同账号 + 同 qimei 稳定派生）', () => {
  it('golden：固定 openid/qimei 输出 18 字节确定性指纹', () => {
    expect(deriveDev18('5A428647C87D7ADC9DF0DC7E192CF0C1', QIMEI).toString('hex'))
      .toBe('14ab3a86698a7aada70f29a58b7416bcf1bb')
    expect(deriveDev18('5a428647c87d7adc9df0dc7e192cf0c1', QIMEI).toString('hex'))
      .toBe('14ab3a86698a7aada70f29a58b7416bcf1bb')
    expect(deriveDev18('  5A428647C87D7ADC9DF0DC7E192CF0C1  ', QIMEI).toString('hex'))
      .toBe('14ab3a86698a7aada70f29a58b7416bcf1bb')
  })

  it('换账号或换 qimei36 都必须变（忽略 openid/qimei 的变异会红）', () => {
    const base = deriveDev18('5A428647C87D7ADC9DF0DC7E192CF0C1', QIMEI).toString('hex')
    expect(deriveDev18('OTHER', QIMEI).toString('hex')).not.toBe(base)
    expect(deriveDev18('5A428647C87D7ADC9DF0DC7E192CF0C1', 'ae4d11adae8bf584ed1aed8730001911ac07').toString('hex'))
      .not.toBe(base)
  })

  it('qimei 不是 36 个 hex 字符时抛错', () => {
    expect(() => deriveDev18('x', 'zz')).toThrow(/qimei36/)
    expect(() => deriveDev18('x', 'aa')).toThrow(/qimei36/)
  })
})

describe('★★★ buildStream / buildPayload', () => {
  it('stream 长度 336、首字节低 3 位清零并置 0x06、flag 0x5a、尾部 7 字节 0', () => {
    const tlv = buildTlv(BUS_INFO, QIMEI, FIXED)
    const stream = buildStream(tlv, { head8: Buffer.alloc(8, 0xff), flag: 0x5a })
    expect(stream).toHaveLength(8 + 1 + 320 + 7)
    expect(stream[0]).toBe(0xfe)
    expect(stream[8]).toBe(0x5a)
    expect(stream.subarray(9, 329).equals(tlv)).toBe(true)
    expect(stream.subarray(329, 336).equals(Buffer.alloc(7))).toBe(true)
  })

  it('buildPayload 长度与 stream 相同，且 dev18 不同输出不同', () => {
    const stream = buildStream(buildTlv(BUS_INFO, QIMEI, FIXED), { head8: Buffer.alloc(8, 0xff) })
    const a = buildPayload(stream, DEV18)
    const b = buildPayload(stream, Buffer.alloc(18, 2))
    expect(a).toHaveLength(stream.length)
    expect(a.equals(b)).toBe(false)
  })
})
