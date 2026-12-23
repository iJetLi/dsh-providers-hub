/**
 * TRAE 设备号形态（`X-Device-Id`）守卫用例 —— GitHub issue #239。
 *
 * ## 背景（真机 ABAB 实测，2026-12-11）
 *
 * 现象：对话恒定回 `event:error {"code":4011,…exceeded the rate limit…}`。
 * 根因是**设备号形态**：上游只接受「纯数字、长度 ≤ 16」的 `X-Device-Id`，
 * 而凭据里的 `device_id` 是 32 位 hex ⇒ 恒被按设备级限流拒。
 *
 * 实测（同账号、同模型 `deepseek-v4.1-flash`、只换这一个头、同分钟交错）：
 * 32 hex → 4011（16/16）；15 位数字 → 200 SSE（16/16）；20/17 位纯数字与
 * 含字母的 16/15 位 → 4011；12/14 位纯数字 → 200。
 *
 * ## 本文件锁什么
 *
 * 1. uid 是纯数字 ⇒ `X-Device-Id` 是 **15 位纯数字**；
 * 2. uid 缺失或非数字 ⇒ 回退凭据 `device_id`（原行为）；
 * 3. **同源**：同一 uid，对话与签到算出的设备号**逐字相同**（社区方案核心论据）；
 * 4. 覆盖全部出站点（对话 / 模型目录），且没有别的模块私造该头。
 *
 * 全部纯函数 + 注入 fetch 桩，不发真实网络请求。
 */

import { Context } from '@deepseek-ai/cordis'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TraeAdapter } from '../../src/trae-adapter.js'
import { TRAE_CREDENTIAL_REF, TraeAuth } from '../../src/trae-auth.js'
import { TRAE } from '../../src/trae-product.js'
import { resolveSoloDeviceId, traeCheckinHeaders, traeSOLOHeaders } from '../../src/trae.js'
import type { TraeCredential } from '../../src/trae.js'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'

/** 本机真实凭据的 uid 长度：14 与 16 两种（都不是固定 16 位）。 */
const UID16 = '4056564292660009'
const UID14 = '63138061881770'

function makeCredential(overrides: Partial<TraeCredential> = {}): TraeCredential {
  return {
    access_token: 'AT',
    refresh_token: 'RT',
    expires_at: String(Date.now() + 7_200_000),
    uid: UID16,
    nickname: '测试账号',
    machine_id: 'a'.repeat(32),
    device_id: 'c'.repeat(32),
    ...overrides,
  }
}

const isDigits15 = (value: string): boolean => /^\d{15}$/.test(value)

// ── 1. 形态：数字 uid ⇒ 15 位纯数字 ──

describe('issue #239 · SOLO 出站 X-Device-Id 形态', () => {
  it('16 位数字 uid ⇒ 15 位纯数字', () => {
    const headers = traeSOLOHeaders(makeCredential(), TRAE, true)
    expect(headers['X-Device-Id']).toMatch(/^\d{15}$/)
    expect(headers['X-Device-Id']).not.toBe('c'.repeat(32))
  })

  it('14 位数字 uid（本机真实存在的另一种长度）⇒ 同样是 15 位纯数字', () => {
    const headers = traeSOLOHeaders(makeCredential({ uid: UID14 }), TRAE, true)
    expect(isDigits15(headers['X-Device-Id']!)).toBe(true)
  })

  it('模型目录（stream=false）与对话用同一个设备号', () => {
    const cred = makeCredential()
    expect(traeSOLOHeaders(cred, TRAE, false)['X-Device-Id'])
      .toBe(traeSOLOHeaders(cred, TRAE, true)['X-Device-Id'])
  })

  it('同一 uid 恒定派生同一个值（确定性，非随机）', () => {
    const cred = makeCredential()
    const once = traeSOLOHeaders(cred, TRAE, true)['X-Device-Id']
    const twice = traeSOLOHeaders({ ...cred }, TRAE, true)['X-Device-Id']
    expect(twice).toBe(once)
  })

  it('不同 uid 派生不同设备号（不是退化成一个常量）', () => {
    const a = traeSOLOHeaders(makeCredential({ uid: UID16 }), TRAE, true)['X-Device-Id']
    const b = traeSOLOHeaders(makeCredential({ uid: UID14 }), TRAE, true)['X-Device-Id']
    expect(a).not.toBe(b)
  })
})

// ── 2. 回退：uid 缺失 / 非数字 ⇒ 凭据里的 32 hex ──

describe('issue #239 · uid 不可用时的回退', () => {
  it('uid 非数字（旧测试桩的 `uid-1`）⇒ 回退 32 hex', () => {
    const headers = traeSOLOHeaders(makeCredential({ uid: 'uid-1' }), TRAE, true)
    expect(headers['X-Device-Id']).toBe('c'.repeat(32))
  })

  it('uid 缺失（字段不存在）⇒ 回退 32 hex，且绝不发出 undefined', () => {
    const cred = makeCredential() as Partial<TraeCredential>
    delete cred.uid
    const headers = traeSOLOHeaders(cred as TraeCredential, TRAE, true)
    expect(headers['X-Device-Id']).toBe('c'.repeat(32))
    expect(headers['X-Device-Id']).not.toContain('undefined')
  })

  it('uid 过短（< 6 位数字）⇒ 判为不可用作种子，回退 32 hex', () => {
    expect(resolveSoloDeviceId({ uid: '12345', device_id: 'c'.repeat(32) })).toBe('c'.repeat(32))
  })

  it('uid 数字但 device_id 为空 ⇒ 仍发出 15 位数字（不因缺 32 hex 而丢头）', () => {
    const headers = traeSOLOHeaders(makeCredential({ device_id: '' }), TRAE, true)
    expect(isDigits15(headers['X-Device-Id']!)).toBe(true)
  })

  it('uid 非数字且 device_id 为空 ⇒ 不发该头（而非空串/undefined）', () => {
    const headers = traeSOLOHeaders(makeCredential({ uid: 'uid-1', device_id: '' }), TRAE, true)
    expect(headers).not.toHaveProperty('X-Device-Id')
  })
})

// ── 3. 同源：对话与签到逐字相同（社区方案的核心论据） ──

describe('issue #239 · 对话与签到同源（同一 uid 逐字相同）', () => {
  for (const [label, uid] of [['16 位', UID16], ['14 位', UID14]] as const) {
    it(`${label} uid：对话设备号 === 签到设备号`, () => {
      const cred = makeCredential({ uid })
      const solo = traeSOLOHeaders(cred, TRAE, true)['X-Device-Id']
      const checkin = traeCheckinHeaders(cred, TRAE, uid)['X-Device-Id']
      expect(solo).toBe(checkin)
      expect(isDigits15(solo!)).toBe(true)
    })
  }

  it('换 salt 会破坏同源（锁定「同一份派生实现」，不是各写一份）', () => {
    // 这里用「另一个账号的 uid」当反例：若两条链路用了不同 salt，
    // 它们对同一个 uid 必然给出不同值 —— 而实测必须相同。
    const cred = makeCredential({ uid: UID14 })
    const solo = traeSOLOHeaders(cred, TRAE, true)['X-Device-Id']
    const otherUidCheckin = traeCheckinHeaders(cred, TRAE, UID16)['X-Device-Id']
    expect(solo).not.toBe(otherUidCheckin)
    expect(solo).toBe(traeCheckinHeaders(cred, TRAE, UID14)['X-Device-Id'])
  })
})

// ── 4. 出站点覆盖：对话 / 目录（真跑适配器与服务，断言实际发出的头） ──

function soloSse(...events: Array<[string, unknown]>): string {
  return events.map(([name, data]) => `event:${name}\ndata:${JSON.stringify(data)}\n\n`).join('')
}

async function readChunks(adapter: TraeAdapter, options: GenerateOptions): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of adapter.stream(options)) chunks.push(chunk)
  return chunks
}

describe('issue #239 · 出站点覆盖（真实调用链）', () => {
  it('出站点①对话：`llm_utils_chat` 上真的发出 15 位数字', async () => {
    const fetcher = vi.fn(async () => new Response(
      soloSse(['output', { response: 'ok' }], ['done', { finish_reason: 'stop' }]),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    ))
    const adapter = new TraeAdapter({
    chatTransport: 'legacy',
      credentialRef: TRAE_CREDENTIAL_REF as never,
      resolveCredential: async () => makeCredential(),
      refresh: async () => {},
      fetchImpl: fetcher as unknown as typeof fetch,
      product: TRAE,
    })
    await readChunks(adapter, { model: 'glm-5.2', messages: [{ role: 'user', content: '你好' }] } as GenerateOptions)
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, { headers: Headers }]
    expect(url).toBe(`${TRAE.agentHost}/api/agent/v3/llm_utils_chat`)
    const sent = init.headers.get('X-Device-Id')!
    expect(isDigits15(sent)).toBe(true)
    expect(sent).toBe(traeCheckinHeaders(makeCredential(), TRAE, UID16)['X-Device-Id'])
  })

  it('出站点②模型目录：`batch_get_detail_param` 上真的发出 15 位数字', async () => {
    const ctx = new Context()
    const store = new Map<string, string>([[TRAE_CREDENTIAL_REF, JSON.stringify(makeCredential())]])
    ctx.provide('credentials', {
      resolve: async (ref: string) => (store.has(ref) ? { value: store.get(ref), source: 'fake' } : undefined),
      describe: async (ref: string) => ({ configured: store.has(ref), source: 'fake', writable: true }),
      set: async (ref: string, value: string) => { store.set(ref, value) },
      unset: async (ref: string) => { store.delete(ref) },
    } as never)
    const fetcher = vi.fn(async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }))
    const service = new TraeAuth(ctx, { fetcher: fetcher as unknown as typeof fetch })
    try {
      await service.fetchModels()
      const [url, init] = fetcher.mock.calls[0] as unknown as [string, { headers: Record<string, string> }]
      expect(url).toContain(TRAE.agentHost)
      const sent = new Headers(init.headers).get('X-Device-Id')!
      expect(isDigits15(sent)).toBe(true)
    } finally {
      service.stop()
      vi.clearAllMocks()
    }
  })

  /**
   * 出站点③：TRAE **没有**原生搜索链路（`src/` 无任何 web_search 接管）。
   *
   * 于是「覆盖所有发 `X-Device-Id` 的出站点」这条，用**源码级扫描**锁死：
   * 该头只允许在 `src/trae.ts` 的请求头构造里出现。将来谁在别处私造一份，
   * 这条会先红 —— 比逐个出站点断言更耐久。
   */
  it('出站点③全仓守卫：`X-Device-Id` 只允许出现在 src/trae.ts', () => {
    const dir = join(process.cwd(), 'src')
    const offenders: string[] = []
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.ts')) continue
      if (name === 'trae.ts') continue
      if (readFileSync(join(dir, name), 'utf8').includes('X-Device-Id')) offenders.push(name)
    }
    expect(offenders).toEqual([])
    // 并且 trae.ts 里**代码位置**恰好三处：SOLO（对话/目录）、Ug、签到
    // —— 少一处说明某条链路被删（注释里的提及不计）。
    const traeSource = readFileSync(join(dir, 'trae.ts'), 'utf8')
    expect(traeSource.match(/headers\['X-Device-Id'\]|'X-Device-Id':/g)).toHaveLength(3)
  })
})

afterEach(() => {
  vi.clearAllMocks()
})