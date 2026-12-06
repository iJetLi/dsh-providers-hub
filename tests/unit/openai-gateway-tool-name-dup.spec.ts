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
