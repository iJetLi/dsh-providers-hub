/**
 * ★★ **三份私有 `serializeMessages` 副本**的折叠图守卫 + **严格性**锁（独立对抗审计 P2-5）。
 *
 * ## 缺陷（对抗审计变异实测：三处改动**全绿**）
 *
 * | 变异 | 结果 |
 * |---|---|
 * | M2 删 `buddy` 守卫 | **绿 375** |
 * | M2b 删 `lobsterai` + `trae` 守卫 | **绿 491** |
 * | M5 删 `buddy` 占位 | **绿 375** |
 * | M3 `=== true` 改 truthy | **绿 14** |
 *
 * 即：`buddy` / `lobsterai` / `trae` 这三份**私有副本**的守卫与占位分支
 * **零覆盖**，且「折叠标记只认严格 `true`」这条判据**没有任何用例锁着**。
 * 三份副本与共享实现（`openai-compat.ts`）是**逐字同源**的复制，
 * 删掉任何一份的守卫都会让该渠道重新犯 P1-b/P2-2 的两种缺陷：
 *
 * - 守卫没了 ⇒ 折叠图被当成活图去查字节 ⇒ 字节已删时抛 `ATTACHMENT_NOT_FOUND`
 *   整轮失败；字节尚存时白读一次并把折叠**白折叠**（token 一点没省）；
 * - 占位没了 ⇒ 全折叠时图被**无痕丢弃**（模型连「有张图被省略」都不知道）。
 *
 * ## 为什么严格性必须单独锁
 *
 * `offloaded` 是 DSH 打的**布尔**标记。写成 truthy 判据（`if (block.offloaded)`）
 * 会把 `'true'` / `1` 之类的怪值当成折叠 ⇒ **活图被丢**（方向比原缺陷更糟）。
 * 故本文件同时锁「`'true'`（真值但非 `true`）必须被当作**未折叠**」。
 *
 * ## 判据为什么是行为级
 *
 * 断言的是**wire 的内容**（有没有 `image_url` / 有没有占位文本），
 * 不是「源码里有没有那一行」—— 源码文本断言会被 `if (false)` 之类绕过。
 *
 * ⚠️ 三份 `serializeMessages` 修前是模块私有函数（`function serializeMessages`），
 * 本次为守卫**改为导出**（`buddy-adapter.ts` / `lobsterai-adapter.ts` 的
 * `serializeMessages`、`trae-adapter.ts` 的 `serializeTraeMessages`）。
 * 这是纯可见性放宽，不改任何行为。
 */
import { describe, expect, it } from 'vitest'
import { serializeMessages as serializeBuddyMessages } from '../../src/buddy-adapter.js'
import { serializeMessages as serializeLobsteraiMessages } from '../../src/lobsterai-adapter.js'
import { serializeTraeMessages } from '../../src/trae-adapter.js'
import { OFFLOADED_IMAGE_TEXT } from '../../src/openai-compat.js'

/** 一条带图消息；`offloaded` 原样透传（用于严格性用例传 `'true'`）。 */
function userWithImage(options: { offloaded?: unknown; text?: string }): {
  role: string
  content: Array<Record<string, unknown>>
} {
  return {
    role: 'user',
    content: [
      { type: 'text', text: options.text ?? '继续' },
      {
        type: 'image',
        attachment: { attachmentId: 'img-1', mediaType: 'image/png', width: 8, height: 8, bytes: 10 },
        ...(options.offloaded === undefined ? {} : { offloaded: options.offloaded }),
      },
    ],
  }
}

const dump = (value: unknown): string => JSON.stringify(value)

/** 三份副本的统一调用形状（buddy 多一个 `provider` 形参）。 */
const COPIES: ReadonlyArray<readonly [
  string,
  (messages: unknown[], images?: Map<string, string>) => Array<Record<string, unknown>>,
]> = [
  ['buddy', (messages, images) => serializeBuddyMessages(messages as never, images, 'buddy')],
  ['lobsterai', (messages, images) => serializeLobsteraiMessages(messages as never, images)],
  ['trae', (messages, images) => serializeTraeMessages(messages as never, images)],
]

describe.each(COPIES)('P2-5：%s 私有副本的折叠图守卫', (_name, serialize) => {
  it('★★ 折叠图不得进 wire 的图片位；必须落占位文本', () => {
    // ⚠️ 传**非空**映射（把附件 id 塞进去）：守卫若被删，这里就会产出 image_url，
    //    用例即红 —— 那一格正是「字节已删时整轮失败 / 字节尚存时白读」的成因。
    const wire = serialize([userWithImage({ offloaded: true })], new Map([['img-1', 'data:image/png;base64,AQID']]))
    const text = dump(wire)
    expect(text, '折叠图不该被当成活图送进 wire').not.toContain('image_url')
    expect(text, '折叠图必须有占位文本（不得静默丢弃）').toContain(OFFLOADED_IMAGE_TEXT)
  })

  it('★★ 全折叠（调用方传 undefined 映射）时占位分支仍要执行（P2-2）', () => {
    const text = dump(serialize([userWithImage({ offloaded: true })]))
    expect(text, '全折叠时「有无图」判据若只看映射表，占位分支就是死代码').toContain(OFFLOADED_IMAGE_TEXT)
    expect(text).not.toContain('image_url')
  })

  it('★★ 严格性：`offloaded: \'true\'`（真值但**不是** true）必须当作**未折叠**', () => {
    const wire = serialize([userWithImage({ offloaded: 'true' })], new Map([['img-1', 'data:image/png;base64,AQID']]))
    const text = dump(wire)
    expect(text, 'truthy 判据会把活图当折叠图丢掉 —— 方向比原缺陷更糟').toContain('data:image/png;base64,AQID')
    expect(text).not.toContain(OFFLOADED_IMAGE_TEXT)
  })

  it('对照：未折叠的图照常进 wire（守卫不得顺手把活图也跳过）', () => {
    const text = dump(serialize([userWithImage({})], new Map([['img-1', 'data:image/png;base64,AQID']])))
    expect(text).toContain('data:image/png;base64,AQID')
    expect(text).not.toContain(OFFLOADED_IMAGE_TEXT)
  })
})

/**
 * ★★ **工具结果内层**的折叠图必须留占位（2026-12-11 独立对抗审计的残余缺口）。
 *
 * 上一轮只修了**顶层**的折叠图（本文件上面那四条）。工具结果内层仍走
 * `if (imageUrls !== undefined && …)` ⇒ 全折叠时 `collectImages` 关掉所有 ref、
 * 调用方传 `undefined` ⇒ 内层「折叠 ⇒ 占位」分支**永远执行不到** ⇒ 模型收到
 * `(no output)`，真相是「工具结果的输出里有一张图被省略」。
 *
 * ⚠️ 三份私有副本的形状**不一致**：`buddy` / `lobsterai` 是「join 内层文本」，
 * `trae` 是「挂起 image_url + 文本另取」。故判据只锁**行为结果**
 * （tool 消息的 `content` 就是占位文案），不锁实现路径。
 */
describe.each(COPIES)('P2：%s 私有副本的**工具结果内层**折叠图', (_name, serialize) => {
  /** 一条「工具结果内嵌折叠图」的会话（与 `read_image` 的真实形状一致）。 */
  function toolResultFolded(options: { offloaded?: unknown } = { offloaded: true }): unknown[] {
    return [
      { role: 'user', content: [{ type: 'text', text: '读这张截图' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 't1', name: 'read_image', arguments: '{}' }] },
      {
        role: 'user',
        content: [{
          type: 'tool-result',
          toolCallId: 't1',
          content: [{
            type: 'image',
            attachment: { attachmentId: 'shot-1', mediaType: 'image/png', width: 8, height: 8, bytes: 10 },
            ...(options.offloaded === undefined ? {} : { offloaded: options.offloaded }),
          }],
        }],
      },
      { role: 'user', content: [{ type: 'text', text: '这张图是什么' }] },
    ]
  }

  it('★★ 内层折叠图 ⇒ tool 消息的 content 就是占位文案（不是 `(no output)`）', () => {
    // ⚠️ 不传映射表：全折叠时调用方拿到的就是 `undefined`（这才是修前失败的那一格）。
    const wire = serialize(toolResultFolded())
    const toolMessage = wire.find((message) => message.role === 'tool')
    expect(toolMessage, '工具结果消息不见了（占位不得把整段工具结果吞掉）').toBeDefined()
    expect(
      toolMessage?.content,
      '★ 工具结果里的折叠图被静默跳过 ⇒ 模型连「有图被省略」都不知道',
    ).toBe(OFFLOADED_IMAGE_TEXT)
  })

  it('对照：内层**活图**仍照常提升为图片位（守卫不得顺手丢活图）', () => {
    const text = dump(serialize(
      toolResultFolded({}),
      new Map([['shot-1', 'data:image/png;base64,AQID']]),
    ))
    expect(text).toContain('data:image/png;base64,AQID')
    expect(text).not.toContain(OFFLOADED_IMAGE_TEXT)
  })
})