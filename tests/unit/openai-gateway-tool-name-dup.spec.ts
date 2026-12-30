/**
 * ★★★ **流式 `tool_calls` 的 `id` / `function.name` 只在首帧出现**（GitHub #226）。
 *
 * ## 缺陷（#226 实测两帧逐字）
 *
 * 旧实现每一帧都带完整 `id` + `function.name`：
 *
 * ```
 * data: {"delta":{"tool_calls":[{"index":0,"id":"call_…","function":{"name":"get_track_metadata","arguments":"{\""}}]}}
 * data: {"delta":{"tool_calls":[{"index":0,"id":"call_…","function":{"name":"get_track_metadata","arguments":"index\":17}"}}]}}
 * ```
 *
 * 而 OpenAI 兼容客户端**按增量拼接**（`name += delta.name`）⇒ 拼成
 * `get_track_metadataget_track_metadata` ⇒ 报 `unknown tool "…"`。
 *
 * 这正是 issue #201（`ReadReadRead…`）的**出站侧成因**。
 *
 * ⚠️ **本用例必须做「客户端拼接模拟」**，不能只断言「第二帧没有 name」——
 * 只断言字段缺席的话，将来有人把 name 塞回 `arguments` 里也能骗过。
 */
import { describe, expect, it } from 'vitest'
import { toOpenAiSse } from '../../src/openai-gateway/stream.js'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'

async function* chunks(values: StreamChunk[]): AsyncIterable<StreamChunk> { yield* values }

/** 从 SSE 文本里取出每帧的 `delta.tool_calls[0]`（跳过 `[DONE]`）。 */
function toolCallDeltas(sse: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  for (const line of sse.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('data:')) continue
    const payload = trimmed.slice('data:'.length).trim()
    if (payload.length === 0 || payload === '[DONE]') continue
    const parsed = JSON.parse(payload) as { choices?: Array<{ delta?: { tool_calls?: Array<Record<string, unknown>> } }> }
    const call = parsed.choices?.[0]?.delta?.tool_calls?.[0]
    if (call !== undefined) out.push(call)
  }
  return out
}

const twoFrames = (): StreamChunk[] => [
  { type: 'tool-call-delta', index: 0, id: 'call_1', name: 'get_track_metadata', argumentsDelta: '{"' } as never,
  { type: 'tool-call-delta', index: 0, id: 'call_1', name: 'get_track_metadata', argumentsDelta: 'index":17}' } as never,
]

describe('★★★ 出站 tool_calls：首帧字段不得重复下发（#226 / #201）', () => {
  it('★★★ 首帧有 `id` / `type` / `function.name`，**后续帧都没有**', async () => {
    const frames: string[] = []
    for await (const f of toOpenAiSse(chunks(twoFrames()), 'req', 'trae/glm-5.3-flash')) frames.push(f)
    const calls = toolCallDeltas(frames.join(''))
    expect(calls.length).toBeGreaterThanOrEqual(2)
    expect(calls[0]!.id).toBe('call_1')
    expect((calls[0]!.function as { name?: string }).name).toBe('get_track_metadata')
    // 第二帧：不得再带 id / name
    expect(calls[1]!.id).toBeUndefined()
    expect((calls[1]!.function as { name?: string }).name).toBeUndefined()
    expect((calls[1]!.function as { arguments?: string }).arguments).toBe('index":17}')
  })

  it('★★★ **客户端拼接模拟**：`name += delta.name` 之后必须仍是原名（不能重复）', async () => {
    const frames: string[] = []
    for await (const f of toOpenAiSse(chunks(twoFrames()), 'req', 'trae/glm-5.3-flash')) frames.push(f)
    let name = ''
    let args = ''
    for (const call of toolCallDeltas(frames.join(''))) {
      const fn = call.function as { name?: string; arguments?: string } | undefined
      if (typeof fn?.name === 'string') name += fn.name
      if (typeof fn?.arguments === 'string') args += fn.arguments
    }
    expect(name, '工具名被重复拼接 ⇒ 客户端会报 unknown tool').toBe('get_track_metadata')
    expect(args).toBe('{"index":17}')
  })

  it('★★★ 三帧时同样只有首帧带 name（增量越多越不能漏）', async () => {
    const three: StreamChunk[] = [
      { type: 'tool-call-delta', index: 0, id: 'call_1', name: 'get_track_metadata', argumentsDelta: '{"' } as never,
      { type: 'tool-call-delta', index: 0, id: 'call_1', name: 'get_track_metadata', argumentsDelta: 'index":' } as never,
      { type: 'tool-call-delta', index: 0, id: 'call_1', name: 'get_track_metadata', argumentsDelta: '17}' } as never,
    ]
    let name = ''
    for await (const f of toOpenAiSse(chunks(three), 'req', 'm')) {
      for (const call of toolCallDeltas(f)) {
        const fn = call.function as { name?: string } | undefined
        if (typeof fn?.name === 'string') name += fn.name
      }
    }
    expect(name).toBe('get_track_metadata')
  })
})

/**
 * ★★★ **#201 残留边界：首帧 `argumentsDelta: ''` 时首帧字段仍只能发一次**（GitHub #201 后续单变量复现）。
 *
 * `a8024b7d` 已修「每帧都带 name」，但 `isFirstFrame = tool.sentArguments.length === 0` 把
 * 「名字发没发过」和「参数发没发过」混在了一起：首帧参数为空串时首帧已经发出 `name`，
 * 而 `sentArguments` 仍是 `''`，于是第二帧又被判成首帧，`name` 再发一次（客户端 `name +=` 拼成 `ReadRead`）；
 * 无参数工具的 `block-end` 补发分支同理（拼成 `list_dirlist_dir`）。
 *
 * ## 为什么既有测试没拦住
 *
 * - 本文件既有用例的首帧参数都是非空 `'{"'`，绕开了空首帧分支；
 * - `openai-gateway-stream.spec.ts` 里有「首帧参数为空的无参数工具」用例，但它的累积辅助函数对 `name` 用的是
 *   **覆盖赋值**（`slot.name = ...`），只对 `args` 做 `+=` ⇒ 名字发两次不会被发现。
 * ⇒ 本组用例统一用严格的 `name +=` / `arguments +=` 增量拼接，并直接数名字与 id 出现的帧数。
 */
describe('★★★ #201 空首帧边界：首帧字段按「是否已发名字」判，不按参数长度判', () => {
  /** 严格按 OpenAI 客户端的增量语义拼接（`name` / `arguments` 均 `+=`），并统计 `id`/`name` 出现次数。 */
  function concatStrict(frames: string[]): {
    id: string; name: string; args: string; frameCount: number; idCount: number; nameCount: number
  } {
    let id = ''
    let name = ''
    let args = ''
    let frameCount = 0
    let idCount = 0
    let nameCount = 0
    for (const call of toolCallDeltas(frames.join(''))) {
      frameCount++
      if (typeof call.id === 'string') { id = call.id; idCount++ }
      const fn = call.function as { name?: string; arguments?: string } | undefined
      if (typeof fn?.name === 'string') { name += fn.name; nameCount++ }
      if (typeof fn?.arguments === 'string') args += fn.arguments
    }
    return { id, name, args, frameCount, idCount, nameCount }
  }

  function deltaFrame(index: number, args: string, name: string, id = 'call_1'): StreamChunk {
    // 真实上游后续帧也会重复携带全名（Ziwen98 在 #201 抓到的 deveco SSE 即如此），特意每帧都传 name 加压。
    return { type: 'tool-call-delta', index, id, name, argumentsDelta: args } as never
  }

  it('★★★ 首帧 `argumentsDelta: ""`（两帧）：name/id 只出现一次，客户端拼接 args 完整', async () => {
    const seq: StreamChunk[] = [
      deltaFrame(0, '', 'Read'),
      deltaFrame(0, '{"file_path":"a.ts"}', 'Read'),
    ]
    const out: string[] = []
    for await (const f of toOpenAiSse(chunks(seq), 'req', 'deveco/DeepSeek-V4.1-Flash-1017')) out.push(f)
    const calls = toolCallDeltas(out.join(''))
    expect(calls.length).toBe(2)
    expect(calls[0]!.id).toBe('call_1')
    expect((calls[0]!.function as { name?: string }).name).toBe('Read')
    expect(calls[1]!.id).toBeUndefined()
    expect(calls[1]!.type).toBeUndefined()
    expect((calls[1]!.function as { name?: string }).name).toBeUndefined()
    expect((calls[1]!.function as { arguments?: string }).arguments).toBe('{"file_path":"a.ts"}')

    const c = concatStrict(out)
    expect(c.name, '客户端 name += 拼成了 ReadRead').toBe('Read')
    expect(c.args).toBe('{"file_path":"a.ts"}')
    expect(c.idCount).toBe(1)
    expect(c.nameCount).toBe(1)
    expect(c.id).toBe('call_1')
  })

  it('★★★ 首帧 `argumentsDelta: ""`（三帧）：name/id 只出现一次，客户端拼接 args 完整', async () => {
    const seq: StreamChunk[] = [
      deltaFrame(0, '', 'Read'),
      deltaFrame(0, '{"file_path": "', 'Read'),
      deltaFrame(0, 'a.ts"}', 'Read'),
    ]
    const out: string[] = []
    for await (const f of toOpenAiSse(chunks(seq), 'req', 'm')) out.push(f)
    const c = concatStrict(out)
    expect(c.name, '三帧场景不得拼出重复工具名').toBe('Read')
    expect(c.args).toBe('{"file_path": "a.ts"}')
    expect(JSON.parse(c.args)).toEqual({ file_path: 'a.ts' })
    expect(c.idCount).toBe(1)
    expect(c.nameCount).toBe(1)
  })

  it.each(['{}', ''])('★★★ 首帧空串后接无参数工具 block-end（arguments=%j）：只补参数 {} 不补 name', async (blockArgs) => {
    const seq: StreamChunk[] = [
      deltaFrame(0, '', 'list_dir'),
      { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call_1', name: 'list_dir', arguments: blockArgs } } as never,
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ]
    const out: string[] = []
    for await (const f of toOpenAiSse(chunks(seq), 'req', 'm')) out.push(f)
    const calls = toolCallDeltas(out.join(''))
    expect(calls.length, '无参数工具仍需补发参数帧，让客户端拿到 {}').toBe(2)
    expect(calls[1]!.id).toBeUndefined()
    expect(calls[1]!.type).toBeUndefined()
    expect((calls[1]!.function as { name?: string }).name).toBeUndefined()
    expect((calls[1]!.function as { arguments?: string }).arguments).toBe('{}')

    const c = concatStrict(out)
    expect(c.name, '补参数帧不得再带 name（否则 list_dirlist_dir）').toBe('list_dir')
    expect(c.args, '客户端最终累积的 JSON 必须是合法空对象 {}').toBe('{}')
    expect(c.nameCount).toBe(1)
    expect(c.idCount).toBe(1)
  })

  it('★★★ 首帧空串 → 第二帧也空串 → 第三帧才来参数：只发一次 name，参数不丢不重', async () => {
    const seq: StreamChunk[] = [
      deltaFrame(0, '', 'Read'),
      deltaFrame(0, '', 'Read'),
      deltaFrame(0, '{"file_path":"a.ts"}', 'Read'),
    ]
    const out: string[] = []
    for await (const f of toOpenAiSse(chunks(seq), 'req', 'm')) out.push(f)
    const calls = toolCallDeltas(out.join(''))
    expect(calls.length).toBe(3)
    for (const later of calls.slice(1)) {
      expect(later.id).toBeUndefined()
      expect(later.type).toBeUndefined()
      expect((later.function as { name?: string }).name).toBeUndefined()
    }
    const c = concatStrict(out)
    expect(c.name).toBe('Read')
    expect(c.args).toBe('{"file_path":"a.ts"}')
    expect(c.nameCount).toBe(1)
    expect(c.idCount).toBe(1)
  })

  /**
   * ⚠️ **首帧 id 为空串、id 后到**（GitHub #349 双审 P2，2026-12-30）：
   * `codely-adapter` 的累加器允许 `acc.id` 先 `''`、后续 `record.id` 再补。按 `nameSent` 判首帧后，
   * 第二帧不再带 id ⇒ 客户端 `id` 永远空着；旧实现靠第二帧重发（顺带重复 name）把 id 填上。
   * 修法：`idSent` 单独记 —— 首帧照旧带 `id`（哪怕空串），之后第一次出现非空 id 时**只补 id** 一次。
   */
  it('★★ 首帧 id 为空串、id 后到：补发一次 id（不重发 name），客户端拿到 call_9', async () => {
    const seq: StreamChunk[] = [
      deltaFrame(0, '', 'Read', ''),
      deltaFrame(0, '{"a":1}', 'Read', 'call_9'),
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ]
    const out: string[] = []
    for await (const f of toOpenAiSse(chunks(seq), 'req', 'm')) out.push(f)
    const calls = toolCallDeltas(out.join(''))
    expect(calls.length).toBe(2)
    expect(calls[0]!.id).toBe('')
    expect(calls[1]!.id, '后到的 id 必须补发').toBe('call_9')
    // 补 id 的那帧不得把 name 再发一遍
    expect((calls[1]!.function as { name?: string }).name).toBeUndefined()
    const c = concatStrict(out)
    expect(c.name).toBe('Read')
    expect(c.nameCount).toBe(1)
    expect(c.id).toBe('call_9')
    expect(c.args).toBe('{"a":1}')
  })

  it('★★★ 对照守卫：空名 delta 被抑制未发帧、到 block-end 名字才可用时仍须发完整首帧（带 id/name）', async () => {
    // 与「首帧已发空参数」不同：这里前期 delta 因 name 为空被全部抑制、客户端一帧都没收到。
    // nameSent 必须在「真正发出含 name 的帧」时才置 true，不能因为参数被抑制就置位或误吞首帧 id/name。
    const seq: StreamChunk[] = [
      deltaFrame(0, '{"file_path":', ''),
      deltaFrame(0, '"a.ts"}', ''),
      { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call_1', name: 'Read', arguments: '{"file_path":"a.ts"}' } } as never,
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ]
    const out: string[] = []
    for await (const f of toOpenAiSse(chunks(seq), 'req', 'm')) out.push(f)
    const calls = toolCallDeltas(out.join(''))
    expect(calls.length, '被抑制的空名 delta 不得发帧，block-end 只补一帧完整调用').toBe(1)
    expect(calls[0]!.id).toBe('call_1')
    expect((calls[0]!.function as { name?: string }).name).toBe('Read')
    expect((calls[0]!.function as { arguments?: string }).arguments).toBe('{"file_path":"a.ts"}')
    const c = concatStrict(out)
    expect(c.name).toBe('Read')
    expect(c.args).toBe('{"file_path":"a.ts"}')
  })
})
