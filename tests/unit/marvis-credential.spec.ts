/**
 * Marvis 的凭据、请求头与 UAL 签名原语。
 *
 * ## 为什么这些是「原语」而不是「适配器的一部分」
 *
 * 两条腿（推理 `/v1/chat/completions`、业务 `/v3/*`）**鉴权方式相反**：
 *
 * | 端点 | 需要的头 | 绝不能带的头 |
 * |---|---|---|
 * | `/v1/chat/completions` | `Ual-Access-{Openid,Access-Token,Login-Type,Guid}` + `Ual-Access-MarvisExt` | **UAL 签名**（带了 403 变 401） |
 * | `/v3/*` | 上面四个 + `Ual-Access-{Businessid,Timestamp,Nonce,Signature}` | — |
 *
 * 这条「不能混」的判据必须有**一处**可被单测点名的地方，否则接线时随手
 * 复用 `businessHeaders` 就会把推理打挂，而症状（「登录态过期」）指向
 * 完全错误的方向。故原语独立成模块。
 *
 * @module tests/unit/marvis-credential.spec.ts
 */
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  MARVIS_ACCESS_KEY,
  MARVIS_ACCEPT_ENCODING,
  businessHeaders,
  credentialExpiresAtMs,
  isMarvisCredentialExpired,
  llmHeaders,
  marvisAccountLabel,
  marvisAccountOf,
  marvisExt,
  marvisLanguageOf,
  maskMarvisKey,
  parseMarvisCredential,
  ualSignature,
  type MarvisAccount,
  type MarvisCredential,
} from '../../src/marvis.js'
import { MarvisQimeiError } from '../../src/marvis-qimei.js'
import { deriveDev18, mintUskey } from '../../src/marvis-uskey.js'

const CREDENTIAL: MarvisCredential = {
  access_token: 'mv-test-access-token',
  refresh_token: 'test-refresh-token-0001',
  openid: '0123456789abcdef0123456789abcdef',
  guid: 'fedcba9876543210fedcba9876543210',
  login_type: '1',
  nickname: '测试用户',
}

const ACCOUNT: MarvisAccount = {
  accessToken: 'mv-test-access-token',
  openid: '0123456789abcdef0123456789abcdef',
  guid: 'fedcba9876543210fedcba9876543210',
  loginType: '1',
}

describe('parseMarvisCredential', () => {
  it('解析出完整凭据（四个必填字段都在）', () => {
    expect(parseMarvisCredential(JSON.stringify(CREDENTIAL))).toMatchObject({
      access_token: 'mv-test-access-token',
      refresh_token: 'test-refresh-token-0001',
      openid: '0123456789abcdef0123456789abcdef',
      login_type: '1',
      nickname: '测试用户',
    })
  })

  it('缺 access_token / openid / guid / login_type 任一 ⇒ undefined（不是半份凭据）', () => {
    for (const field of ['access_token', 'openid', 'guid', 'login_type'] as const) {
      const broken: Record<string, unknown> = { ...CREDENTIAL }
      delete broken[field]
      expect(parseMarvisCredential(JSON.stringify(broken))).toBeUndefined()
    }
  })

  it('login_type 只接受 "1" / "2"（其它值当作坏凭据）', () => {
    expect(parseMarvisCredential(JSON.stringify({ ...CREDENTIAL, login_type: '3' }))).toBeUndefined()
  })

  it('非 JSON / 空串 / undefined ⇒ undefined（不得抛错）', () => {
    expect(parseMarvisCredential(undefined)).toBeUndefined()
    expect(parseMarvisCredential('')).toBeUndefined()
    expect(parseMarvisCredential('not json')).toBeUndefined()
  })
})

describe('marvisAccountOf / 过期判定', () => {
  it('凭据 → 请求头用的账号对象', () => {
    expect(marvisAccountOf(CREDENTIAL)).toEqual({
      accessToken: 'mv-test-access-token',
      openid: '0123456789abcdef0123456789abcdef',
      guid: 'fedcba9876543210fedcba9876543210',
      loginType: '1',
    })
  })

  it('expires_at 秒级时间戳按秒展开（否则恒判 1970 已过期）', () => {
    expect(credentialExpiresAtMs({ ...CREDENTIAL, expires_at: '1796660878' })).toBe(1_796_660_878_000)
    expect(credentialExpiresAtMs({ ...CREDENTIAL, expires_at: '1796660878059' })).toBe(1_796_660_878_059)
  })

  it('expires_at 缺失 ⇒ 未过期（读不到不等于已失效）', () => {
    expect(credentialExpiresAtMs({ ...CREDENTIAL })).toBeUndefined()
    expect(isMarvisCredentialExpired({ ...CREDENTIAL })).toBe(false)
  })

  it('过去的时刻 ⇒ 已过期', () => {
    expect(isMarvisCredentialExpired({ ...CREDENTIAL, expires_at: '1600000000000' })).toBe(true)
  })
})

describe('maskMarvisKey', () => {
  it('前缀 + 尾 4 位（与账号 id / 凭据 ref 的指纹口径一致）', () => {
    expect(maskMarvisKey('mv_' + '1234567890ab' + 'cdef')).toBe('mv_1…cdef')
  })

  it('形状不合法 ⇒ 空串（打码函数不得成为「原样上屏」的通道）', () => {
    expect(maskMarvisKey('')).toBe('')
    expect(maskMarvisKey(undefined)).toBe('')
    expect(maskMarvisKey('随便一段文本')).toBe('')
  })
})

describe('ualSignature', () => {
  it('md5(query + timestamp + accessKey + nonce) 的 32 位小写 hex', () => {
    const signature = ualSignature('{}', '1700000000000', '1234')
    expect(signature).toMatch(/^[0-9a-f]{32}$/)
    // 逐字复算：钉住**拼接顺序**（值取自导出常量，顺序由本行给出）。
    expect(signature).toBe(
      createHash('md5')
        .update(`{}1700000000000${MARVIS_ACCESS_KEY}1234`)
        .digest('hex'),
    )
  })

  it('任一输入变了签名就变（不是常量）', () => {
    expect(ualSignature('{}', '1700000000000', '1234'))
      .not.toBe(ualSignature('{}', '1700000000001', '1234'))
  })
})

describe('llmHeaders（推理腿）', () => {
  /**
   * 固定 qimei36 样例（**形状合法的手写常量**，不是抓包值、非真实设备）。
   * 生产路径不传 `qimei36` 时每个请求都会 `freshQimei36()` 现申请；
   * 单测显式注入固定值以离线、可复现（不再读 `MARVIS_QIMEI36` 环境变量）。
   */
  const QIMEI = '00112233445566778899aabb3000deadbeef'
  const headersOf = (options: NonNullable<Parameters<typeof llmHeaders>[1]> = {}) =>
    llmHeaders(ACCOUNT, { model: 'main-auto', qimei36: QIMEI, ...options })

  it('Authorization 恒 Bearer placeholder（真正的凭据在 Ual-Access-* 里）', async () => {
    const headers = await headersOf()
    expect(headers.Authorization).toBe('Bearer placeholder')
    expect(headers['Ual-Access-Access-Token']).toBe(ACCOUNT.accessToken)
    expect(headers['Ual-Access-Openid']).toBe(ACCOUNT.openid)
    expect(headers['Ual-Access-Login-Type']).toBe('6')
    expect(headers['Ual-Access-Guid']).toBe(ACCOUNT.guid)
  })

  it('★ 绝不带 UAL 签名头（带了 403 会变成 401 登录态过期）', async () => {
    const headers = await headersOf()
    expect(Object.keys(headers).some((key) => key.startsWith('Ual-Access-Signature'))).toBe(false)
    expect(Object.keys(headers).some((key) => key.startsWith('Ual-Access-Businessid'))).toBe(false)
    expect(Object.keys(headers).some((key) => key.startsWith('Ual-Access-Timestamp'))).toBe(false)
    // 推理腿的鉴权头里也不该出现 Ual-Access-Nonce（业务腿专用的签名四件套之一）
    expect(Object.keys(headers).some((key) => key.startsWith('Ual-Access-Nonce'))).toBe(false)
  })

  it('★ Ual-Access-MarvisExt 是紧凑 JSON（不能有空格），固定 11 键且键序固定、reqScene 0', async () => {
    const headers = await headersOf()
    const ext = headers['Ual-Access-MarvisExt'] ?? ''
    expect(ext).not.toMatch(/\s/)
    const parsed = JSON.parse(ext) as Record<string, unknown>
    expect(Object.keys(parsed)).toEqual([
      'qimei36',
      'osVersion',
      'guid',
      'uskey',
      'nonce',
      'reqScene',
      'taskType',
      'clientVersion',
      'clientPlatform',
      'clientPlatformVersion',
      'isIoa',
    ])
    expect(parsed).toMatchObject({
      qimei36: QIMEI,
      osVersion: 'Windows-10-10.0.20348',
      guid: ACCOUNT.guid,
      reqScene: 0,
      taskType: 'user',
      clientVersion: '1.60.3800.870',
      clientPlatform: 'Windows',
      clientPlatformVersion: '1.60.3800.108',
      isIoa: false,
    })
    expect(parsed.originOpenID).toBeUndefined()
    // uskey 必须是按本次 busInfo 现签的那一张（504 字符）
    expect(parsed.uskey).toHaveLength(504)
  })

  it('★ Accept-Encoding 按运行时 zstd 能力发送（不是恒 gzip）', async () => {
    const headers = await headersOf()
    expect(headers['Accept-Encoding']).toBe(MARVIS_ACCEPT_ENCODING)
    expect(MARVIS_ACCEPT_ENCODING).toMatch(/^gzip, deflate, br(, zstd)?$/)
    expect(MARVIS_ACCEPT_ENCODING).not.toBe('gzip')
  })

  it('UA 是 Marvis agent 自己的（换成浏览器 UA 会被风控 4100404）', async () => {
    const headers = await headersOf()
    expect(headers['User-Agent']).toBe('AsyncOpenAI/Python 2.32.0')
  })

  it('可覆盖 scene / agentTag / 会话 id', async () => {
    const custom = await headersOf({
      scene: 'chat',
      agentTag: 'agent',
      conversationId: 'c1',
      responseId: 'r1',
    })
    expect(custom['Marvis-Scene']).toBe('chat')
    expect(custom['Marvis-AgentTag']).toBe('agent')
    expect(custom['Marvis-Conversation-ID']).toBe('c1')
    expect(custom['Marvis-Response-ID']).toBe('r1')
    expect(JSON.parse(custom['Ual-Access-MarvisExt'] ?? '{}').reqScene).toBe(1)
  })

  it('★ 默认值：Marvis-AgentTag = main / Marvis-Scene = agent_chat / 会话 id 带 conv_ / resp_ 前缀', async () => {
    const headers = await headersOf()
    expect(headers['Marvis-AgentTag']).toBe('main')
    expect(headers['Marvis-Scene']).toBe('agent_chat')
    expect(headers['Marvis-Protocol-Version']).toBe('1000')
    expect(headers['Marvis-Conversation-ID']).toMatch(/^conv_[0-9a-f]{32}$/)
    expect(headers['Marvis-Response-ID']).toMatch(/^resp_[0-9a-f]{32}$/)
    expect(headers['Ual-Access-Requestid']).toBe(headers['Marvis-Response-ID'])
    expect(headers['X-Stainless-Read-Timeout']).toBe('600.0')
    expect(headers['X-Stainless-Retry-Count']).toBe('0')
    expect(headers['Marvis-Conversation-ID']).not.toBe(headers['Marvis-Response-ID'])
  })

  it('★ uskey 联动：用同一份 busInfo/nonce/qimei/dev18 可逐字节复算（锁死输入任一变化）', async () => {
    const fixed = {
      rnd8: Buffer.alloc(8, 0x11),
      blob: Buffer.alloc(15, 0x22),
      head8: Buffer.alloc(8, 0x33),
      nowMs: 1_794_924_501_000,
      anchorSec: 1_794_924_501,
      weekCount: 19,
    }
    const baseOptions = {
      model: 'deepseek-v4-pro-external',
      qimei36: QIMEI,
      nonce: '11111111-1111-1111-1111-111111111111',
      conversationId: 'conv_0123456789abcdef0123456789abcdef',
      responseId: 'resp_0123456789abcdef0123456789abcdef',
      agentTag: 'main',
      scene: 'agent_chat',
      uskeyOptions: fixed,
    }
    const headers = await headersOf(baseOptions)
    const ext = JSON.parse(headers['Ual-Access-MarvisExt'] ?? '{}') as { nonce: string; uskey: string; qimei36: string }
    expect(ext.nonce).toBe(baseOptions.nonce)
    expect(ext.qimei36).toBe(QIMEI)
    const busInfo = [
      `marvisAgentTag=${baseOptions.agentTag}`,
      `marvisConversationID=${baseOptions.conversationId}`,
      `marvisResponseID=${baseOptions.responseId}`,
      `marvisScene=${baseOptions.scene}`,
      `model=${baseOptions.model}`,
      `nonce=${baseOptions.nonce}`,
      `originOpenID=${ACCOUNT.openid}`,
    ].join('&')
    const expected = mintUskey(QIMEI, busInfo, {
      ...fixed,
      dev18: deriveDev18(ACCOUNT.openid, QIMEI),
    })
    expect(ext.uskey).toBe(expected)

    // 任一 busInfo 字段变化（model / openid）⇒ uskey 必须变（锁死「写死 model」「丢 originOpenID」）
    const otherModel = await headersOf({ ...baseOptions, model: 'main-auto' })
    expect(JSON.parse(otherModel['Ual-Access-MarvisExt'] ?? '{}').uskey).not.toBe(expected)
    const otherAccount = await llmHeaders(
      { ...ACCOUNT, openid: 'fedcba9876543210fedcba9876543210' },
      baseOptions,
    )
    expect(JSON.parse(otherAccount['Ual-Access-MarvisExt'] ?? '{}').uskey).not.toBe(expected)
    // 同一 qimei 下 dev18 必须来自 deriveDev18（不是随机）—— 同一输入两次复算一致
    const again = await headersOf(baseOptions)
    expect(JSON.parse(again['Ual-Access-MarvisExt'] ?? '{}').uskey).toBe(expected)
  })

  it('每次调用都重新现签 uskey（同一账号两次不同）', async () => {
    expect((await headersOf())['Ual-Access-MarvisExt'])
      .not.toBe((await headersOf())['Ual-Access-MarvisExt'])
  })

  it('★★ 不传 qimei36 ⇒ 走 freshQimei36 现申请；失败包装成 MarvisQimeiError', async () => {
    const fetchMock = vi.fn(async () => { throw new Error('qimei gateway down') })
    vi.stubGlobal('fetch', fetchMock)
    await expect(llmHeaders(ACCOUNT, { model: 'main-auto' })).rejects.toBeInstanceOf(MarvisQimeiError)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('businessHeaders（/v3/* 业务腿）', () => {
  it('带 businessid / timestamp / nonce / signature 四件套', () => {
    const headers = businessHeaders(ACCOUNT, { query: '{}', method: 'POST' })
    expect(headers['Ual-Access-Businessid']).toBe('marvis_client')
    expect(headers['Ual-Access-Timestamp']).toMatch(/^\d+$/)
    expect(headers['Ual-Access-Nonce']).toMatch(/^\d{4}$/)
    expect(headers['Ual-Access-Signature']).toBe(
      ualSignature('{}', headers['Ual-Access-Timestamp'] ?? '', headers['Ual-Access-Nonce'] ?? ''),
    )
  })

  it('业务腿用浏览器 UA（与推理腿刻意不同）', () => {
    expect(businessHeaders(ACCOUNT, { query: '{}' })['User-Agent']).toMatch(/^Mozilla\/5\.0/)
  })
})

describe('marvisExt / 标签', () => {
  it('marvisExt 的 clientVersion 可覆盖', () => {
    const options = {
      nonce: '11111111-1111-1111-1111-111111111111',
      qimei36: '00112233445566778899aabb3000deadbeef',
      uskey: 'u'.repeat(504),
      scene: 'agent_chat',
    }
    expect(JSON.parse(marvisExt({ ...ACCOUNT, clientVersion: '9.9.9' }, options)).clientVersion).toBe('9.9.9')
    expect(JSON.parse(marvisExt(ACCOUNT, options)).clientVersion).toBe('1.60.3800.870')
  })

  it('login_type → 请求里的 login_type 码（QC / WX）', () => {
    expect(marvisLanguageOf('1')).toBe('QC')
    expect(marvisLanguageOf('2')).toBe('WX')
  })

  it('账号展示名 = <QQ|微信>·<昵称>', () => {
    expect(marvisAccountLabel('测试用户', '1')).toBe('QQ·测试用户')
    expect(marvisAccountLabel('小明', '2')).toBe('微信·小明')
    expect(marvisAccountLabel(undefined, '1')).toBe('QQ')
  })
})
