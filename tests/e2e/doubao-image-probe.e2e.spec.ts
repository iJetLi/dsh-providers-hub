/**
 * 豆包图片真机探针（默认跳过）。
 *
 * 开启条件：DSH_DOUBAO_IMAGE_E2E=1 且 DSH_DOUBAO_IMAGE_E2E_CONFIRM=yes。
 * 走生产上传器 `uploadDoubaoImages` 的纯 Node HTTP 四步协议（ImageX/TOS；
 * 不启动 Chromium），会真实上传图片并消耗真实模型额度。判据不是 HTTP 200，
 * 而是生产适配器确实读图 / 上传，并且模型把四象限的红绿蓝白全部答对。
 */
import { deflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { DoubaoAdapter } from '../../src/doubao-adapter.js'
import { uploadDoubaoImages } from '../../src/doubao-image.js'
import type { DoubaoCredential } from '../../src/doubao.js'
import { credentialFor, enabledAccountRef } from './image-probe-shared.js'

const RUN = process.env.DSH_DOUBAO_IMAGE_E2E === '1'
  && process.env.DSH_DOUBAO_IMAGE_E2E_CONFIRM === 'yes'
const suite = RUN ? describe : describe.skip

/** 左上红 / 右上绿 / 左下蓝 / 右下白；与 accio 图片探针同一判据。 */
function fourQuadrantPng(size = 16): Uint8Array {
  const raw: number[] = []
  for (let y = 0; y < size; y++) {
    raw.push(0)
    for (let x = 0; x < size; x++) {
      const top = y < size / 2
      const left = x < size / 2
      if (top && left) raw.push(255, 0, 0)
      else if (top && !left) raw.push(0, 255, 0)
      else if (!top && left) raw.push(0, 0, 255)
      else raw.push(255, 255, 255)
    }
  }
  const crcTable: number[] = []
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    crcTable[n] = c >>> 0
  }
  const crc32 = (buf: Uint8Array): number => {
    let c = 0xffffffff
    for (const b of buf) c = crcTable[(c ^ b) & 0xff]! ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type: string, data: Uint8Array): Uint8Array => {
    const out = new Uint8Array(12 + data.length)
    const view = new DataView(out.buffer)
    view.setUint32(0, data.length)
    out.set(new TextEncoder().encode(type), 4)
    out.set(data, 8)
    view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)))
    return out
  }
  const ihdr = new Uint8Array(13)
  const view = new DataView(ihdr.buffer)
  view.setUint32(0, size)
  view.setUint32(4, size)
  ihdr[8] = 8
  ihdr[9] = 2
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', new Uint8Array(deflateSync(Buffer.from(raw)))),
    chunk('IEND', new Uint8Array(0)),
  ]
  const png = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let offset = 0
  for (const part of parts) { png.set(part, offset); offset += part.length }
  return png
}

function visibleText(chunks: readonly StreamChunk[]): string {
  return chunks.flatMap((chunk) => {
    if (chunk.type === 'block-end' && chunk.block.type === 'text') return [chunk.block.text]
    return []
  }).join('')
}

suite('豆包生产图片通路（真实上传 + 真实识图）', () => {
  it.each(['0', '3', '9', 'seed-lite-7b', 'person-minimax-m4'])('模型 %s 当前生产路由四色全对（纯 HTTP 上传）', async (model) => {
    const parsed = credentialFor(enabledAccountRef('doubao')) as unknown as DoubaoCredential
    // 16×16 在 Lite / Auto 上都实测过颜色误读；统一用 256×256 验证“能否读图”，
    // 避免把极小图的分辨率波动误判为图片通路或模型能力不存在。
    const imageSize = 256
    let readCalls = 0
    let uploadBatches = 0
    const adapter = new DoubaoAdapter({
      credentialRef: { name: 'DOUBAO_IMAGE_PROBE' } as never,
      slots: async () => [{ accountId: 'image-probe', credential: parsed }],
      readImage: async () => { readCalls += 1; return { data: fourQuadrantPng(imageSize), mediaType: 'image/png' } },
      readImageRequest: async () => undefined,
      uploadImages: async (credential, images, options) => {
        uploadBatches += 1
        // 不覆盖默认超时（120s），让探针也走生产默认值；只有显式设了环境变量才覆盖。
        const probeTimeout = process.env.DSH_DOUBAO_IMAGE_PROBE_UPLOAD_TIMEOUT_MS
        return await uploadDoubaoImages(credential, images, {
          ...options,
          ...(probeTimeout === undefined || probeTimeout === '' ? {} : { timeoutMs: Number(probeTimeout) }),
        })
      },
      warn: (message) => console.log(message),
    })
    const sessionId = `doubao-image-probe-${model}-${Date.now()}`
    const input: GenerateOptions = {
      provider: 'doubao',
      model,
      sessionId,
      messages: [{ role: 'user', content: [
        {
          type: 'text',
          text: '这张图分成四个区域，按左上、右上、左下、右下的顺序说出每个区域的颜色，每个只答一个颜色词。',
        },
        { type: 'image', attachment: { attachmentId: `doubao-image-${model}`, width: imageSize, height: imageSize } },
      ] }],
    } as GenerateOptions
    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.stream(input)) chunks.push(chunk)
    const answer = visibleText(chunks)
    console.log(`[doubao-image] model=${model} readCalls=${readCalls} uploadBatches=${uploadBatches} answer=${JSON.stringify(answer)}`)
    expect(readCalls).toBeGreaterThan(0)
    expect(uploadBatches).toBe(1)
    const hits = ['红', '绿', '蓝', '白'].filter((color) => answer.includes(color))
    expect(hits, `模型 ${model} 四色未全中：${answer}`).toHaveLength(4)

    if (model === '0') {
      // 第二轮不再上传；同一会话仍应记得旧图，证明增量收集没有把历史图误当新图。
      const followup: GenerateOptions = {
        ...input,
        messages: [
          ...input.messages,
          { role: 'assistant', content: [{ type: 'text', text: answer }] },
          { role: 'user', content: [{ type: 'text', text: '刚才那张图的左上角是什么颜色？只答颜色。' }] },
        ],
      } as GenerateOptions
      const next: StreamChunk[] = []
      for await (const chunk of adapter.stream(followup)) next.push(chunk)
      const nextAnswer = visibleText(next)
      console.log(`[doubao-image] followup uploadBatches=${uploadBatches} answer=${JSON.stringify(nextAnswer)}`)
      expect(uploadBatches).toBe(1)
      expect(nextAnswer).toContain('红')
    }
  }, 300_000)
})
