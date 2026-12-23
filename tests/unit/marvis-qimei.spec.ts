/**
 * Marvis qimei36 申请（纯 JS 线协议）与取消/超时/失败语义。
 *
 * 只靠现有测试时，`marvis-qimei.ts` 零引用（对抗审计指出 21 个小变异无牙）：
 * 固定 MAC、删 timeout、不传 dev18、缓存 freshQimei36 等都能全绿。
 * 本文件用注入的固定 key/iv/nonce + mock fetch 覆盖成功解码 / HTTP 错 / 非 JSON /
 * 超时 / 取消 / MAC 随机性。
 */
import { createCipheriv } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import {
  generateQimei,
  freshQimei36,
  MarvisQimeiError,
  randomMac,
} from '../../src/marvis-qimei.js'

const MAC = '020000000001'
/** 手写合成 qimei36 样例（形状合法：24hex + 3000 + 8hex；非真实设备/非抓包值）。 */
const QIMEI = '00112233445566778899aabb3000deadbeef'

const KEY = Buffer.from('00112233445566778899aabbccddeeff', 'hex')
const IV = Buffer.from('ffeeddccbbaa99887766554433221100', 'hex')
const NONCE = Buffer.from('0102030405060708', 'hex')
const RSA_PADDING = Buffer.alloc(221, 0x07)

/** 构造一条合法的 qimei 网关响应（AES-128-CBC 加密 field 1 = qimei36 ascii）。 */
function encodeQimeiResponse(qimei: string, key: Buffer = KEY, iv: Buffer = IV): string {
  const q = Buffer.from(qimei, 'ascii')
  const plain = Buffer.concat([Buffer.from([0x0a, q.length]), q])
  const cipher = createCipheriv('aes-128-cbc', key, iv)
  const data = Buffer.concat([cipher.update(plain), cipher.final()]).toString('base64')
  return JSON.stringify({ code: 0, data })
}

function responseOf(text: string, status = 200): Response {
  return new Response(text, { status, headers: { 'content-type': 'application/json' } })
}

function fixedOptions(fetchImpl: typeof fetch, extra: Partial<Parameters<typeof generateQimei>[1]> = {}) {
  return {
    fetchImpl,
    timeoutMs: 1000,
    key: KEY,
    iv: IV,
    nonce: NONCE,
    rsaPadding: RSA_PADDING,
    ...extra,
  }
}

describe('★★★ generateQimei：成功路径（mock fetch + 固定随机材料）', () => {
  it('加密响应解码为 qimei36，且请求形状正确', async () => {
    const fetchMock = vi.fn(async (_url: unknown, _init?: unknown) =>
      responseOf(encodeQimeiResponse(QIMEI)))
    const out = await generateQimei(MAC, fixedOptions(fetchMock as unknown as typeof fetch))
    expect(out).toBe(QIMEI)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://snowflake.qq.com/ola/v2')
    expect(init.method).toBe('POST')
    const headers = init.headers as Record<string, string>
    expect(headers['Accept-Encoding']).toBe('identity')
    expect(headers['Content-Type']).toBe('application/json')
    // 请求体是 protobuf 风格 map：cpt / ext.app_key / ky / nn / pms / sn / tm
    const body = String(init.body)
    expect(body).toContain('"cpt":"1"')
    expect(body).toContain('app_key')
    expect(body).toContain('0WIN06Y06DKV1IUQ')
    expect(body).toContain('"ky":"')
    expect(body).toContain('"nn":"')
    expect(body).toContain('"pms":"')
    expect(body).toContain('"sn":"')
    expect(body).toContain('"tm":"')
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(init.redirect).toBe('manual')
  })

  it('响应 code 为字符串 "0" 同样接受', async () => {
    const text = JSON.stringify({ code: '0', data: JSON.parse(encodeQimeiResponse(QIMEI)).data })
    const fetchMock = vi.fn(async () => responseOf(text))
    expect(await generateQimei(MAC, fixedOptions(fetchMock as unknown as typeof fetch))).toBe(QIMEI)
  })
})

describe('★★★ generateQimei：失败路径', () => {
  it('HTTP 非 2xx ⇒ MarvisQimeiError（保留状态与正文片段）', async () => {
    const fetchMock = vi.fn(async () => responseOf('server exploded', 502))
    await expect(generateQimei(MAC, fixedOptions(fetchMock as unknown as typeof fetch)))
      .rejects.toMatchObject({ name: 'MarvisQimeiError' })
    await expect(generateQimei(MAC, fixedOptions(fetchMock as unknown as typeof fetch)))
      .rejects.toThrow(/QIMEI 上游 HTTP 502/)
  })

  it('响应不是 JSON ⇒ MarvisQimeiError（不是裸 JS 语法错）', async () => {
    const fetchMock = vi.fn(async () => responseOf('<html>bad gateway</html>'))
    await expect(generateQimei(MAC, fixedOptions(fetchMock as unknown as typeof fetch)))
      .rejects.toThrow(/QIMEI 响应不是 JSON/)
  })

  it('业务码非 0 / data 非 base64 / padding 坏 ⇒ 各自报错且都是 MarvisQimeiError', async () => {
    const cases: Array<[string, RegExp]> = [
      [JSON.stringify({ code: '-1', data: '' }), /响应未成功/],
      [JSON.stringify({ code: 0, data: 'AA==' }), /密文不是完整的非空 AES 块/],
      [JSON.stringify({ code: 0, data: Buffer.alloc(16, 1).toString('base64') }), /响应解密或 padding 无效/],
    ]
    for (const [text, pattern] of cases) {
      const fetchMock = vi.fn(async () => responseOf(text))
      await expect(generateQimei(MAC, fixedOptions(fetchMock as unknown as typeof fetch)), text)
        .rejects.toThrow(pattern)
    }
  })

  it('超时：timeoutMs 到期必须中止 fetch（删 timeout 的变异会挂 8s/失败）', async () => {
    const fetchMock = vi.fn((_url: unknown, init?: unknown) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = (init as RequestInit).signal
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
      }))
    const started = Date.now()
    await expect(generateQimei(MAC, fixedOptions(fetchMock as unknown as typeof fetch, { timeoutMs: 15 })))
      .rejects.toBeInstanceOf(MarvisQimeiError)
    expect(Date.now() - started).toBeLessThan(1000)
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect((init.signal as AbortSignal).aborted).toBe(true)
  })

  it('调用方 signal 取消 ⇒ 立即中止，且保留原始 AbortError（不包装成 qimei 失败）', async () => {
    const fetchMock = vi.fn((_url: unknown, init?: unknown) =>
      new Promise<Response>((_resolve, reject) => {
        const signal = (init as RequestInit).signal
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
      }))
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 10)
    const started = Date.now()
    await expect(
      generateQimei(MAC, fixedOptions(fetchMock as unknown as typeof fetch, {
        timeoutMs: 5000,
        signal: controller.signal,
      })),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(Date.now() - started).toBeLessThan(1000)
  })

  it('非法 MAC（全零 / 组播 / 长度错）⇒ MarvisQimeiError，且不发请求', async () => {
    const fetchMock = vi.fn(async () => responseOf('{}'))
    for (const mac of ['000000000000', '010000000000', 'zz', '02:00:00:00:00']) {
      await expect(generateQimei(mac, fixedOptions(fetchMock as unknown as typeof fetch)))
        .rejects.toBeInstanceOf(MarvisQimeiError)
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('★★★ randomMac / freshQimei36', () => {
  it('randomMac：12 位 hex、单播（首字节最低位 0）、非全零，且每次不同', () => {
    const seen = new Set<string>()
    for (let i = 0; i < 20; i += 1) {
      const mac = randomMac()
      expect(mac).toMatch(/^[0-9a-f]{12}$/)
      expect(parseInt(mac.slice(0, 2), 16) & 1).toBe(0)
      expect(mac).not.toBe('000000000000')
      seen.add(mac)
    }
    expect(seen.size).toBeGreaterThan(1)
  })

  it('freshQimei36 每次现申请（不做进程缓存）且把 signal 传给 fetch', async () => {
    const fetchMock = vi.fn(async () => responseOf('down', 500))
    vi.stubGlobal('fetch', fetchMock)
    try {
      await expect(freshQimei36()).rejects.toBeInstanceOf(MarvisQimeiError)
      await expect(freshQimei36()).rejects.toBeInstanceOf(MarvisQimeiError)
      expect(fetchMock).toHaveBeenCalledTimes(2)
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
      expect(url).toBe('https://snowflake.qq.com/ola/v2')
      expect(init.signal).toBeInstanceOf(AbortSignal)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('freshQimei36 成功路径也不缓存（每个请求各申请一次）', async () => {
    const fetchMock = vi.fn(async (_url: unknown, _init?: unknown) =>
      responseOf(encodeQimeiResponse(QIMEI)))
    const opts = fixedOptions(fetchMock as unknown as typeof fetch)
    const first = await freshQimei36(opts)
    const second = await freshQimei36(opts)
    expect(first).toBe(QIMEI)
    expect(second).toBe(QIMEI)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    // 两次请求的 MAC 不同 ⇒ 请求体也不同（不是同一份缓存重放）
    const body0 = String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body)
    const body1 = String((fetchMock.mock.calls[1] as unknown as [string, RequestInit])[1].body)
    expect(body0).not.toBe(body1)
  })
})
