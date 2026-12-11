/**
 * ★★ **已折叠图片在七条路由上的行为**（独立对抗审计 P1-b + P2-2 + P2-4）。
 *
 * ## 缺陷（对抗审计探针实测，喂 `offloaded: true` + **空** images 映射）
 *
 * | 路由 | 修前 |
 * |---|---|
 * | `gemini` 顶层 | **THROW**「图片未能内联…拒绝发出缺少图片的请求」 |
 * | `gemini` tool-result 内层 | **THROW**（同样） |
 * | `minimax` / `minimaxintl` 顶层 | **THROW** |
 * | `baizhi` / `monkeycode` / `monkeycodeintl` | **THROW**（转发同一个函数） |
 * | `accio` 混合（live + folded） | **THROW** |
 * | `accio` 全折叠 | OK，但 `{"parts":[{"text":"继续"}]}` ⇒ **图被静默丢弃** |
 *
 * ## 为什么严重
 *
 * `image/offload` 是**持久**决定（折叠标记写进了会话历史）⇒ 折叠过的会话在这些
 * 路由上**每次请求都整轮失败**，直到用户新建会话 —— 而用户完全不知道这与图片有关。
 *
 * ## 修法（两侧）
 *
 * 1. **P1-b**：这三份序列化器遇到 `type === 'image' && offloaded === true` 时
 *    **push `OFFLOADED_IMAGE_TEXT` 占位文本再 `continue`**（不抛错），占位文案
 *    从 `openai-compat.ts` **import**（本仓库纪律：同义文案只留一份实现）。
 * 2. **P2-2**：把「有无图」的判据从「`images !== undefined`」放宽为
 *    「`images !== undefined` **或** 内容里出现折叠图」（`carriesOffloadedImage`）——
 *    否则**全部折叠**时调用方传 `undefined`，占位分支是**死代码**，
 *    图被**无痕丢弃**（模型连「有张图被省略」都不知道）。
 *
 * ## 判据为什么是行为级
 *
 * 断言的是「不抛错 + wire 里出现占位文本 + 不出现 image 字节位」，
 * 而不是「源码里有某一行」—— 本仓库反复记录源码文本断言会被绕过。
 */
import { describe, expect, it, vi } from 'vitest'
import { translateGeminiRequest } from '../../src/gemini-messages.js'
import { geminiModelSpec, GEMINI_SESSION_ID_INFER } from '../../src/gemini.js'
import { serializeMinimaxMessages } from '../../src/minimax-messages.js'
import { serializeBaizhiMessages } from '../../src/baizhi-messages.js'
import { serializeMonkeycodeMessages } from '../../src/monkeycode-messages.js'
import { serializeAccioMessages } from '../../src/accio-messages.js'
import { OFFLOADED_IMAGE_TEXT, serializeMessages } from '../../src/openai-compat.js'
import { CodelyAdapter } from '../../src/codely-adapter.js'
import type { Message, StreamChunk } from '@deepseek-ai/dsh-llm'

/** 一条带图消息：`folded` = 该图已被 `image/offload` 折叠。 */
function userWithImage(options: { folded: boolean; text?: string }): Message {
  return {
    role: 'user',
    content: [
      { type: 'text', text: options.text ?? '继续' },
      {
        type: 'image',
        attachment: { attachmentId: 'img-1', mediaType: 'image/png', width: 8, height: 8, bytes: 10 },
        ...(options.folded ? { offloaded: true } : {}),
      },
    ],
  } as unknown as Message
}

function geminiTranslate(messages: readonly Message[], images?: Map<string, { mediaType: string; data: string }>) {
  return translateGeminiRequest({
    modelId: 'gemini-3.8-flash',
    spec: geminiModelSpec('gemini-3.8-flash', 'high'),
    messages,
    sessionId: GEMINI_SESSION_ID_INFER,
    requestId: 'agent/1/aaaaaaaa',
    ...(images === undefined ? {} : { images }),
  })
}

/** 把 wire 序列化后整体 stringify，便于「有没有 image 字节位」这类断言。 */
const dump = (value: unknown): string => JSON.stringify(value)

describe('P1-b：gemini 两处（顶层 + 工具结果内层）收到折叠图不得整轮失败', () => {
  it('★★ 顶层折叠图 + 空 images 映射 ⇒ 发占位文本、不抛错（修前 THROW）', () => {
    const envelope = geminiTranslate([userWithImage({ folded: true })], new Map())
    const parts = envelope.request.contents[0]?.parts ?? []
    expect(parts, '折叠图必须留占位文本，不得无痕丢弃').toEqual([
      { text: '继续' },
      { text: OFFLOADED_IMAGE_TEXT },
    ])
    expect(dump(parts)).not.toContain('inlineData')
  })

  it('★★ tool-result 内层折叠图 ⇒ 同样只发占位文本、不抛错（修前 THROW）', () => {
    const messages = [
      { role: 'user', content: [{ type: 'text', text: '读文件' }] },
      { role: 'assistant', content: [{ type: 'tool-call', id: 't1', name: 'read_image', arguments: '{}' }] },
      {
        role: 'user',
        content: [{
          type: 'tool-result',
          toolCallId: 't1',
          content: [{
            type: 'image',
            attachment: { attachmentId: 'shot-1', mediaType: 'image/png', width: 8, height: 8, bytes: 10 },
            offloaded: true,
          }],
        }],
      },
      { role: 'user', content: [{ type: 'text', text: '这张图是什么' }] },
    ] as unknown as readonly Message[]

    expect(() => geminiTranslate(messages, new Map())).not.toThrow()
    const wire = dump(geminiTranslate(messages, new Map()))
    expect(wire, '折叠图的占位文本必须出现在请求里').toContain(OFFLOADED_IMAGE_TEXT)
    expect(wire, '折叠图不得产出 inlineData（字节可能已被清理）').not.toContain('inlineData')
  })

  it('对照：未折叠的图缺字节仍然抛错（这条纪律**不得**被本次修复放宽）', () => {
    expect(() => geminiTranslate([userWithImage({ folded: false })], new Map()))
      .toThrowError(/图片未能内联/)
  })
})

describe('P1-b：minimax 系（含 baizhi / monkeycode 转发）顶层折叠图不得整轮失败', () => {
  const MSG = [userWithImage({ folded: true })] as unknown as Parameters<typeof serializeMinimaxMessages>[0]

  it('★★ minimax：折叠图 ⇒ 占位文本、不抛错（修前 THROW）', () => {
    const out = serializeMinimaxMessages(MSG, new Map())
    expect(dump(out)).toContain(OFFLOADED_IMAGE_TEXT)
    expect(dump(out), '折叠图不得产出 Anthropic image 块').not.toContain('"type":"image"')
  })

  it('★★ baizhi（转发 minimax）同上', () => {
    const out = serializeBaizhiMessages(MSG, new Map())
    expect(dump(out)).toContain(OFFLOADED_IMAGE_TEXT)
    expect(dump(out)).not.toContain('"type":"image"')
  })

  it('★★ monkeycode 两站（转发 minimax）同上', () => {
    const out = serializeMonkeycodeMessages(MSG, new Map())
    expect(dump(out)).toContain(OFFLOADED_IMAGE_TEXT)
    expect(dump(out)).not.toContain('"type":"image"')
  })

  it('对照：未折叠的图缺字节仍然抛错（minimax 的既有口径，不得放宽）', () => {
    const plain = [userWithImage({ folded: false })] as unknown as Parameters<typeof serializeMinimaxMessages>[0]
    expect(() => serializeMinimaxMessages(plain, new Map())).toThrowError(/图片未能内联/)
  })
})

describe('P1-b + P2-2：accio 混合与全折叠', () => {
  /** live（有字节）+ folded（无字节）混排 —— 审计的「混合」格。 */
  const MIXED = [{
    role: 'user',
    content: [
      { type: 'text', text: '看这两张图' },
      { type: 'image', attachment: { attachmentId: 'live-1' } },
      {
        type: 'image',
        attachment: { attachmentId: 'old-1' },
        offloaded: true,
      },
    ],
  }]
  const LIVE = new Map([['live-1', { mediaType: 'image/png', data: 'AQID' }]])

  it('★★ 混合：存活图照常 inlineData、折叠图落占位、**不抛错**（修前 THROW）', () => {
    const out = serializeAccioMessages(MIXED, LIVE)
    const parts = (out.contents[0] as { parts: Array<Record<string, unknown>> }).parts
    expect(parts, '存活图必须仍然内联').toContainEqual({
      inlineData: { mimeType: 'image/png', data: 'AQID' },
    })
    expect(parts, '折叠图必须有占位文本').toContainEqual({ text: OFFLOADED_IMAGE_TEXT })
  })

  it('★★ 全折叠（调用方传 images === undefined）⇒ 仍必须有占位文本（修前静默丢图）', () => {
    const out = serializeAccioMessages([userWithImage({ folded: true })])
    const wire = dump(out)
    expect(wire, '全折叠时占位分支曾是死代码 ⇒ 图被无痕丢弃').toContain(OFFLOADED_IMAGE_TEXT)
    expect(wire).not.toContain('inlineData')
  })

  it('对照：未折叠的图缺字节仍然抛错（既有「绝不静默丢弃」口径）', () => {
    expect(() => serializeAccioMessages([userWithImage({ folded: false })], new Map()))
      .toThrowError(/图片未能内联/)
  })
})

describe('P2-2：openai-compat 系（cline / agnescode / autoclaw … 全走这一份）全折叠不得静默丢图', () => {
  it('★★ 全部图都折叠 + imageUrls undefined ⇒ wire 里必须有占位文本（修前是死代码）', () => {
    const wire = serializeMessages([userWithImage({ folded: true })])
    const text = dump(wire)
    expect(text, '全部折叠时图被无痕丢弃 —— 模型不知道有图被省略').toContain(OFFLOADED_IMAGE_TEXT)
    expect(text).not.toContain('image_url')
  })

  it('折叠图与存活图共存 ⇒ 只有存活图进 wire，折叠图落占位（既有行为不变）', () => {
    const messages = [{
      role: 'user',
      content: [
        { type: 'text', text: '看' },
        { type: 'image', attachment: { attachmentId: 'live-2' } },
        { type: 'image', attachment: { attachmentId: 'old-2' }, offloaded: true },
      ],
    }] as unknown as Parameters<typeof serializeMessages>[0]
    const wire = serializeMessages(messages, new Map([['live-2', 'data:image/png;base64,AQID']]))
    const text = dump(wire)
    expect(text).toContain('data:image/png;base64,AQID')
    expect(text).toContain(OFFLOADED_IMAGE_TEXT)
  })
})

describe('P2：**工具结果内层**折叠图也必须留占位（上轮只修了顶层）', () => {
  /**
   * 一条**工具结果内嵌折叠图**的会话（与 `documents` 里 `read_image` 的真实形状一致）。
   *
   * ⚠️ 折叠标记是**持久**的（写进了会话历史）⇒ 这条用例代表的是「折叠过的老会话」：
   * 修前这些路由上模型只看到工具结果的文字，**完全不知道有一张图被省略**。
   */
  function toolResultFolded(options: { folded: boolean } = { folded: true }): readonly Message[] {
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
            ...(options.folded ? { offloaded: true } : {}),
          }],
        }],
      },
      { role: 'user', content: [{ type: 'text', text: '这张图是什么' }] },
    ] as unknown as readonly Message[]
  }

  it('★★ minimax：工具结果内层折叠图 ⇒ 占位文本（修前静默跳过、模型只知道「有输出」）', () => {
    const wire = dump(serializeMinimaxMessages(
      toolResultFolded() as unknown as Parameters<typeof serializeMinimaxMessages>[0],
      new Map(),
    ))
    expect(wire, '内层折叠图被无痕跳过 —— 模型不知道工具结果里有图被省略').toContain(OFFLOADED_IMAGE_TEXT)
    expect(wire).not.toContain('"type":"image"')
    // 工具结果本身必须仍在（占位不得把整段工具结果吞掉）
    expect(wire).toContain('tool_result')
  })

  it('★★ baizhi（转发 minimax）工具结果内层折叠图 ⇒ 同样有占位', () => {
    const wire = dump(serializeBaizhiMessages(
      toolResultFolded() as unknown as Parameters<typeof serializeBaizhiMessages>[0],
      new Map(),
    ))
    expect(wire).toContain(OFFLOADED_IMAGE_TEXT)
    expect(wire).not.toContain('"type":"image"')
  })

  it('★★ monkeycode 两站（转发 minimax）工具结果内层折叠图 ⇒ 同样有占位', () => {
    const wire = dump(serializeMonkeycodeMessages(
      toolResultFolded() as unknown as Parameters<typeof serializeMonkeycodeMessages>[0],
      new Map(),
    ))
    expect(wire).toContain(OFFLOADED_IMAGE_TEXT)
    expect(wire).not.toContain('"type":"image"')
  })

  it('★★ openai-compat 系：工具结果内层折叠图 ⇒ tool 消息里是占位文本，不是 `(no output)`', () => {
    // ⚠️ **不传** imageUrls：全折叠时 `collectImages` 一个 ref 都收不到，调用方就是
    //    传 undefined —— 修前这里落到 `(no output)`，模型会答「工具没有输出」。
    const wire = serializeMessages(toolResultFolded() as never)
    const toolMessage = wire.find((message) => message.role === 'tool')
    expect(toolMessage, '工具结果消息不见了').toBeDefined()
    expect(
      toolMessage?.content,
      '★ 内层折叠图被静默跳过 ⇒ 模型收到「工具没有任何输出」（真相是有张图被省略）',
    ).toBe(OFFLOADED_IMAGE_TEXT)
    expect(dump(wire)).not.toContain('image_url')
  })

  it('对照：minimax 内层**活图**缺字节仍按既有口径跳过（不得因此抛错/改口径）', () => {
    const wire = dump(serializeMinimaxMessages(
      toolResultFolded({ folded: false }) as unknown as Parameters<typeof serializeMinimaxMessages>[0],
      new Map(),
    ))
    expect(wire, '活图缺字节是「跳过」而非「抛错」——那条既有纪律不得被本次修复放宽')
      .not.toContain(OFFLOADED_IMAGE_TEXT)
  })

  it('对照：openai-compat 内层**活图**仍照常提升为 image_url（守卫不得顺手丢活图）', () => {
    const wire = serializeMessages(
      toolResultFolded({ folded: false }) as never,
      new Map([['shot-1', 'data:image/png;base64,AQID']]),
    )
    const text = dump(wire)
    expect(text).toContain('data:image/png;base64,AQID')
    expect(text).not.toContain(OFFLOADED_IMAGE_TEXT)
  })
})

describe('P2-4：codely 的收集器必须跳过折叠图（全仓唯一漏守卫的收集器）', () => {
  const CREDENTIAL = { access_token: 'at', refresh_token: 'rt', obtained_at: Date.now() }

  /** 驱动一次 `stream()`（图片收集发生在发请求之前），只看 readImage 有没有被调。 */
  async function run(
    content: unknown[],
    readImage: (attachment: unknown) => Promise<{ data: Uint8Array; mediaType: string } | undefined>,
  ): Promise<void> {
    const adapter = new CodelyAdapter({
      credentialProvider: async () => CREDENTIAL,
      readImage,
      // 目录/推理都打不到网络：一律 500（本用例只关心 readImage 的调用次数）。
      fetchImpl: (async () => new Response('boom', { status: 500 })) as unknown as typeof fetch,
    })
    const chunks: StreamChunk[] = []
    try {
      for await (const chunk of adapter.stream({
        provider: 'codely',
        model: 'codely-basic',
        messages: [{ role: 'user', content }],
      } as never)) chunks.push(chunk)
    } catch {
      // 上游 500 属预期：图片收集已在其之前完成。
    }
  }

  it('★★ 折叠图 ⇒ **不得**读原图字节（修前每请求每张折叠图白读一次）', async () => {
    const readImage = vi.fn(async () => ({ data: new Uint8Array([1, 2, 3]), mediaType: 'image/png' }))
    await run([
      { type: 'text', text: '继续' },
      { type: 'image', attachment: { attachmentId: 'old-shot' }, offloaded: true },
    ], readImage)
    expect(readImage.mock.calls.length, '折叠图不该触发任何字节读取').toBe(0)
  })

  it('对照：未折叠的图仍需读字节（守卫不得顺手把活图也跳过）', async () => {
    const readImage = vi.fn(async () => ({ data: new Uint8Array([1, 2, 3]), mediaType: 'image/png' }))
    await run([
      { type: 'text', text: '继续' },
      { type: 'image', attachment: { attachmentId: 'live-shot', mediaType: 'image/png' } },
    ], readImage)
    expect(readImage.mock.calls.length, '活图必须照旧读字节').toBe(1)
  })
})