import { describe, expect, it } from 'vitest'
import {
  OFFLOADED_IMAGE_TEXT,
  TOOL_RESULT_IMAGE_TEXT,
  collectImages,
  serializeMessages,
  userContentParts,
} from '../../src/openai-compat.js'

/**
 * 已折叠（`offloaded: true`）图片的守卫。
 *
 * ## 缺陷
 *
 * DSH 的 `dsh-compaction-image-offload` 折叠旧图片时**只给 image 块打
 * `offloaded: true`**，块本身仍留在 messages 里（DSH 在下发前用
 * `projectOffloadedImages` 换成占位文本）。配套的截图清理会在折叠后把这些截图的
 * 字节**从磁盘删掉** —— 它的前提正是「已折叠 = 不会再读字节」。
 *
 * 但本仓库的四份 `collectImages` 只判断 `block.type === 'image'`，不看 `offloaded`，
 * 于是仍会为已折叠的图调用 `readImage(ref)`：
 *
 * 1. 字节已删 ⇒ 抛 `AttachmentError: Attachment object is missing.`
 *    （`ATTACHMENT_NOT_FOUND`）⇒ **整轮对话失败**，且该错误不可重试；
 * 2. 字节尚存 ⇒ 被原样重传 ⇒ **折叠完全没有省下 token**，请求体持续逼近
 *    网关的图片上限。
 *
 * 分叉（fork）会话同样会失败：它复制的是同一批 image 块 + 折叠标记，
 * 而磁盘对象已被删除。
 *
 * ## 对照
 *
 * DSH 自带的两个适配器都是「先投影、再决定读谁」：
 * `dsh-llm-deepseek` 的 `prepareImages` 先 `projectOffloadedImages`，投影后若已无图
 * 直接返回；`dsh-llm-pi-ai` 的 `collectImageRefs` 里显式 `if (block.offloaded !== true)`。
 * 因此同一份历史在官方适配器上可以继续对话，在本仓库会整轮失败。
 *
 * ## 同仓库内的一致性
 *
 * `buddy-adapter.ts` 的 `retainedImageCount()` 早已写了
 * `if (block.offloaded === true) continue`（issue #212 的修复）——
 * 说明「跳过已折叠的图」是本仓库自己的既有纪律，只是没同步到 `collectImages()`。
 */

/** 造一张图；`offloaded` 为 true 时带折叠标记。 */
function image(id: string, offloaded = false): Record<string, unknown> {
  return {
    type: 'image',
    attachment: { attachmentId: id, mediaType: 'image/png', width: 100, height: 100, bytes: 10 },
    ...(offloaded ? { offloaded: true } : {}),
  }
}

describe('collectImages 必须跳过已折叠的图', () => {
  it('两张都未折叠 ⇒ 收集 2 张', () => {
    const refs = new Map<string, unknown>()
    collectImages([image('a'), image('b')], refs)
    expect([...refs.keys()]).toEqual(['a', 'b'])
  })

  it('★★★ 一张已折叠 ⇒ 只收集未折叠的那张（字节已删时不会去读它）', () => {
    const refs = new Map<string, unknown>()
    collectImages([image('a', true), image('b')], refs)
    expect(refs.has('a')).toBe(false)
    expect(refs.has('b')).toBe(true)
    expect(refs.size).toBe(1)
  })

  it('★★★ 全部已折叠 ⇒ 收集 0 张（修复前会收集 2 张并尝试读盘）', () => {
    const refs = new Map<string, unknown>()
    collectImages([image('a', true), image('b', true)], refs)
    expect(refs.size).toBe(0)
  })

  it('★★★ tool-result 内层的折叠图同样跳过（递归收集侧不能漏）', () => {
    const refs = new Map<string, unknown>()
    collectImages([{ type: 'tool-result', content: [image('a', true), image('c')] }], refs)
    expect(refs.has('a')).toBe(false)
    expect(refs.has('c')).toBe(true)
    expect(refs.size).toBe(1)
  })

  it('折叠标记只认严格 true（false / undefined 都视为未折叠）', () => {
    const refs = new Map<string, unknown>()
    collectImages([{ ...image('a'), offloaded: false }, { ...image('b'), offloaded: undefined }, image('c')], refs)
    expect(refs.size).toBe(3)
  })
})

describe('userContentParts 必须把折叠图变成占位文本', () => {
  it('★★★ 已折叠的图不查字节映射，直接输出占位文本', () => {
    const parts = userContentParts([image('a', true)], new Map())
    expect(parts).toBeDefined()
    const text = (parts ?? []).filter((part) => part.type === 'text').map((part) => part.text)
    expect(text).toContain(OFFLOADED_IMAGE_TEXT)
    // 绝不能退化成 [image unavailable]：那会让模型以为图读失败，而不是「被省略」
    expect(text).not.toContain('[image unavailable]')
  })

  it('折叠图不得产生 image_url（未提供字节映射也不该去找）', () => {
    const parts = userContentParts([image('a', true)], new Map()) ?? []
    expect(parts.some((part) => part.type === 'image_url')).toBe(false)
  })

  it('折叠图与存活图混排 ⇒ 存活图仍按 image_url 发出，折叠图只留占位', () => {
    const urls = new Map([['b', 'data:image/png;base64,AAA']])
    const parts = userContentParts([image('a', true), image('b')], urls) ?? []
    expect(parts.filter((part) => part.type === 'image_url')).toHaveLength(1)
    expect(parts.some((part) => part.type === 'text' && part.text === OFFLOADED_IMAGE_TEXT)).toBe(true)
  })

  it('未折叠但字节缺失 ⇒ 仍是既有的 [image unavailable] 占位（行为不变）', () => {
    const parts = userContentParts([image('a')], new Map()) ?? []
    expect(parts.some((part) => part.type === 'text' && part.text === '[image unavailable]')).toBe(true)
  })

  it('折叠图与 [image unavailable] 两条占位路径同构（都返回数组、都不静默吞掉）', () => {
    const folded = userContentParts([image('a', true)], new Map())
    const missing = userContentParts([image('b')], new Map())
    expect(Array.isArray(folded)).toBe(true)
    expect(Array.isArray(missing)).toBe(true)
    expect((folded ?? []).length).toBe((missing ?? []).length)
  })
})

describe('serializeMessages 端到端：折叠图不得进入 wire 的图片位置', () => {
  it('★★★ 只有折叠图的历史 ⇒ 请求体里没有任何 image_url', () => {
    const wire = serializeMessages([{ role: 'user', content: [image('a', true), { type: 'text', text: '继续' }] }], new Map())
    const flat = JSON.stringify(wire)
    expect(flat).not.toContain('image_url')
    expect(flat).toContain('继续')
  })

  it('折叠图与存活图共存 ⇒ 只有存活图的字节进 wire，折叠图落占位文本', () => {
    const urls = new Map([['b', 'data:image/png;base64,BBB']])
    const wire = serializeMessages(
      [{ role: 'user', content: [image('a', true), image('b'), { type: 'text', text: '看图' }] }],
      urls,
    )
    const flat = JSON.stringify(wire)
    expect(flat).toContain('BBB')
    expect(flat).toContain(OFFLOADED_IMAGE_TEXT)
  })

  it('折叠图不触发任何字节读取（wire 里不含 data URL 时说明没去读）', () => {
    const wire = serializeMessages([{ role: 'user', content: [image('a', true)] }], new Map())
    expect(JSON.stringify(wire)).not.toContain('data:image')
  })
})

describe('共享常量只留一份', () => {
  it('OFFLOADED_IMAGE_TEXT 与 TOOL_RESULT_IMAGE_TEXT 是不同语义，不得混用', () => {
    expect(OFFLOADED_IMAGE_TEXT).not.toBe(TOOL_RESULT_IMAGE_TEXT)
    expect(OFFLOADED_IMAGE_TEXT).toContain('omitted')
    expect(TOOL_RESULT_IMAGE_TEXT).toContain('tool result')
  })
})
