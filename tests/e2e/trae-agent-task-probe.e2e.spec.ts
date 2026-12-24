/**
 * TRAE 官方客户端对话通道（create_agent_task）真机验证（e2e）。
 *
 * 闸门：DSH_TRAE_E2E=1 且 DSH_TRAE_E2E_CONFIRM=yes（真实消耗上游额度）。
 * 运行：npm run test:e2e:trae-agent-task
 * 凭据：DSH_TRAE_CREDENTIAL_JSON 或本机 .credentials.yaml 的 TRAE_ACCOUNT_*（tests/e2e/trae-credential.ts）。
 *
 * 覆盖 PR #294 审查要求真机确认的场景：
 *   1. 默认新通道纯文本（deepseek-v4.1-flash-1214，目录通道为 chat_v3）
 *   2. 工具调用与工具结果回传（两步不重复调用同名工具）
 *   3. session-title 默认路径（64 token 预算被抬到 512 且正常产出标题文本）
 *   4. maxMode 默认路径（1M context_window_size 与 max_tokens 下发后仍正常出字）
 *   5. 带图对话（内联红色 PNG → 上传 get_resource_upload_url / PUT CRC32 / commit → 模型识别颜色）
 *   6. 同轮图片 + 工具调用 + 工具结果回传组合场景（回灌后仍可见图且图片命中缓存零重传）
 */
import { deflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { TraeAdapter } from '../../src/trae-adapter.js'
import { TRAE } from '../../src/trae-product.js'
import { SESSION_TITLE_MIN_MAX_TOKENS } from '../../src/session-title.js'
import { readTraeCredentialsFromDshStore } from './trae-credential.js'

const E2E = process.env.DSH_TRAE_E2E === '1' && process.env.DSH_TRAE_E2E_CONFIRM === 'yes'
const suite = E2E ? describe : describe.skip

function crc32(buf: Buffer): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(td))
  return Buffer.concat([len, td, crc])
}

function solidPng(r: number, g: number, b: number): Uint8Array {
  const size = 64
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8; ihdr[9] = 2
  const raw = Buffer.alloc((size * 3 + 1) * size)
  for (let y = 0; y < size; y++) {
    const row = y * (size * 3 + 1)
    raw[row] = 0
    for (let x = 0; x < size; x++) {
      raw[row + 1 + x * 3] = r
      raw[row + 2 + x * 3] = g
      raw[row + 3 + x * 3] = b
    }
  }
  return new Uint8Array(Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]))
}

function makeAdapter(imageBytes: Uint8Array = solidPng(255, 0, 0)) {
  const entries = readTraeCredentialsFromDshStore()
  expect(entries.length, '未找到 TRAE_ACCOUNT_* 凭据').toBeGreaterThan(0)
  const cred = entries[0]!.credential
  let hitAgentTask = 0
  let hitLegacy = 0
  let hitUploadUrl = 0
  const adapter = new TraeAdapter({
    credentialRef: 'TRAE_ACCESS_TOKEN' as never,
    resolveCredential: async () => cred,
    refresh: async () => {},
    fetchImpl: (async (url: unknown, init?: RequestInit) => {
      const u = String(url)
      if (u.includes('/api/agent/v3/create_agent_task')) hitAgentTask++
      if (u.includes('/api/agent/v3/llm_utils_chat')) hitLegacy++
      if (u.includes('/api/ide/v1/get_resource_upload_url')) hitUploadUrl++
      return fetch(url as never, init as never)
    }) as typeof fetch,
    product: TRAE,
    fetchRemoteModels: async () => [{
      id: 'deepseek-v4.1-flash-1214',
      name: 'DeepSeek-V4.1-Flash',
      function: 'chat_v3',
      multimodal: true,
      maxMode: true,
      maxContextWindow: 1000000,
      reasoningConfig: { options: ['light', 'high', 'extra_high'], defaultLevel: 'high', supportThinking: true },
    }] as never,
    readImage: async () => ({ data: imageBytes, mediaType: 'image/png' }),
  })
  return { adapter, hits: () => ({ hitAgentTask, hitLegacy, hitUploadUrl }), uidSuffix: String(cred.uid).slice(-4) }
}

async function collect(adapter: TraeAdapter, options: Record<string, unknown>) {
  const chunks: Array<Record<string, any>> = []
  for await (const ch of adapter.stream({
    model: 'deepseek-v4.1-flash-1214',
    ...options,
  } as unknown as GenerateOptions)) chunks.push(ch as never)
  const text = chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
  const tools = chunks.filter(c => c.type === 'block-end' && c.block?.type === 'tool-call').map((c: any) => c.block)
  const last = chunks[chunks.length - 1] as any
  return { text, tools, finish: last?.reason }
}

suite('trae create_agent_task 真机验证', () => {
  it('1+2+3+4 文本 / 工具两步 / 标题预算 / maxMode 全部走新通道且旧通道 0 调用', async () => {
    const { adapter, hits } = makeAdapter()
    const t0 = Date.now()
    const a = await collect(adapter, { messages: [{ role: 'user', content: '只回复两个字：正常' }], maxTokens: 256 })
    expect(a.text.length).toBeGreaterThan(0)
    expect(a.finish?.kind).toBe('stop')

    const tools = [{ name: 'get_weather', description: '查询天气', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } }]
    const b1 = await collect(adapter, {
      messages: [{ role: 'user', content: '杭州天气怎么样？请调用工具查询。' }],
      tools,
      maxTokens: 1024,
    })
    expect(b1.tools.length).toBe(1)
    expect(b1.tools[0].name).toBe('get_weather')
    const b2 = await collect(adapter, {
      messages: [
        { role: 'user', content: '杭州天气怎么样？请调用工具查询。' },
        { role: 'assistant', content: [{ type: 'tool-call', id: b1.tools[0].id, name: 'get_weather', arguments: b1.tools[0].arguments }] },
        { role: 'tool', toolCallId: b1.tools[0].id, content: [{ type: 'text', text: '杭州晴，气温 22°C' }] },
      ],
      tools,
      maxTokens: 1024,
    })
    expect(b2.tools).toEqual([])
    expect(b2.text).toContain('22')

    const title = await collect(adapter, {
      purpose: 'session-title',
      maxTokens: 64,
      system: 'Create a concise title for an AI coding-assistant session.',
      messages: [{ role: 'user', content: '如何配置 pnpm workspace 镜像' }],
    })
    expect(title.text.trim().length).toBeGreaterThan(0)
    expect(SESSION_TITLE_MIN_MAX_TOKENS).toBe(512)

    const maxRes = await collect(adapter, {
      maxMode: true,
      maxTokens: 2048,
      messages: [{ role: 'user', content: '只回复两个字：收到' }],
    })
    expect(maxRes.text.length).toBeGreaterThan(0)

    expect(hits().hitAgentTask).toBe(5)
    expect(hits().hitLegacy).toBe(0)
    console.log('[e2e trae-agent-task] text/tool1/tool2/title/max all OK in ' + (Date.now() - t0) + 'ms')
  }, 180_000)

  it('5 图片上传与颜色识别（真机上传链路）', async () => {
    const { adapter } = makeAdapter()
    await adapter.listModels('trae')
    const r = await collect(adapter, {
      messages: [{ role: 'user', content: [
        { type: 'text', text: '图片主色调是什么颜色？用一个中文颜色词回答。' },
        { type: 'image', attachment: { attachmentId: 'e2e-red-1' } },
      ] }],
      maxTokens: 1024,
    })
    expect(r.text).toMatch(/红/)
  }, 120_000)

  it('6 同轮图片 + 工具调用 + 工具结果回传组合（真机：回灌后仍看见蓝色图且命中缓存零重传）', async () => {
    const { adapter, hits } = makeAdapter(solidPng(0, 0, 255))
    await adapter.listModels('trae')
    const tools = [{ name: 'get_code', description: '获取验证码', parameters: { type: 'object', properties: { tag: { type: 'string' } }, required: ['tag'] } }]
    const userMsg = {
      role: 'user',
      content: [
        { type: 'text', text: '先调用 get_code(tag="alpha") 获取验证码，拿到验证码后请同时告诉我：1）这张图片的主色调是什么颜色；2）验证码是多少。' },
        { type: 'image', attachment: { attachmentId: 'e2e-blue-combo' } },
      ],
    }
    const step1 = await collect(adapter, { messages: [userMsg], tools, maxTokens: 1024 })
    expect(step1.tools.length).toBe(1)
    expect(step1.tools[0].name).toBe('get_code')
    expect(hits().hitUploadUrl).toBe(1)

    const step2 = await collect(adapter, {
      messages: [
        userMsg,
        { role: 'assistant', content: [{ type: 'tool-call', id: step1.tools[0].id, name: 'get_code', arguments: step1.tools[0].arguments }] },
        { role: 'tool', toolCallId: step1.tools[0].id, content: [{ type: 'text', text: '验证码为 7391' }] },
      ],
      tools,
      maxTokens: 1024,
    })
    expect(step2.tools).toEqual([])
    expect(step2.text).toMatch(/蓝/)
    expect(step2.text).toContain('7391')
    expect(hits().hitUploadUrl).toBe(1)
    expect(hits().hitAgentTask).toBe(2)
    expect(hits().hitLegacy).toBe(0)
  }, 180_000)
})
