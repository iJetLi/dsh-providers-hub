import { describe, expect, it } from 'vitest'
import {
  BlockAssembler,
  LlmError,
  ToolCallId,
  createAssistantMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
  type ContentBlock,
  type GenerateOptions,
  type ImageBlock,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'
import {
  buildQwenworkResponsesBody,
  consumeQwenworkResponsesSse,
  buildQwenworkGeminiBody,
  consumeQwenworkGeminiSse,
  geminiStreamPath,
} from '../../src/qwenwork-protocol.js'

function makeOptions(overrides: Partial<GenerateOptions> = {}): GenerateOptions {
  return {
    provider: 'qwenwork',
    model: 'qwen3-max',
    messages: [sysMsg('be concise'), userMsg('hi there')],
    ...overrides,
  }
}

function userMsg(content: string | ContentBlock[]) {
  return createUserMessage({
    content: typeof content === 'string' ? [{ type: 'text', text: content }] : content,
    source: { kind: 'user' },
  })
}

function sysMsg(text: string) {
  return createSystemMessage(text)
}

function assistantMsg(content: ContentBlock[], replayState?: unknown) {
  return createAssistantMessage({
    content,
    source: {
      provider: 'qwenwork',
      model: 'qwen3-max',
      ...(replayState !== undefined ? { replayState } : {}),
    },
  })
}

function toolMsg(callId: string, content: string | ContentBlock[], isError = false) {
  return createToolResultMessage({
    callId: ToolCallId(callId),
    content: typeof content === 'string' ? [{ type: 'text', text: content }] : content,
    isError,
  })
}

type AttachmentIdValue = ImageBlock['attachment']['attachmentId']

function attachmentOnlyImage(): ImageBlock {
  return {
    type: 'image',
    attachment: {
      attachmentId: 'att-only-1' as AttachmentIdValue,
      mediaType: 'image/png',
      bytes: 4,
      width: 2,
      height: 2,
    },
  }
}

function inlineImage(dataUrl: string): ImageBlock & { dataUrl: string } {
  return { ...attachmentOnlyImage(), dataUrl }
}

function sseResponse(frames: string[], init?: ResponseInit): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const f of frames) {
        controller.enqueue(encoder.encode(f.endsWith('\n\n') ? f : `${f}\n\n`))
      }
      controller.close()
    },
  })
  return new Response(stream, { status: 200, ...init })
}

function dataFrame(obj: unknown): string {
  return `data: ${JSON.stringify(obj)}\n\n`
}

async function collect(iter: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const out: StreamChunk[] = []
  for await (const chunk of iter) out.push(chunk)
  return out
}

function assertWellFormedLifecycle(chunks: StreamChunk[]): void {
  const starts = new Map<number, string>()
  const ended = new Map<number, unknown>()
  let sawFinish = false
  chunks.forEach((chunk, pos) => {
    if (chunk.type === 'finish') {
      expect(sawFinish).toBe(false)
      expect(pos).toBe(chunks.length - 1)
      sawFinish = true
    }
    if (sawFinish) expect(chunk.type).toBe('finish')
    if (chunk.type === 'block-start') {
      starts.set(chunk.index, chunk.blockType)
      expect(ended.has(chunk.index)).toBe(false)
    }
    if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta' || chunk.type === 'tool-call-delta') {
      expect(starts.has(chunk.index)).toBe(true)
      expect(ended.has(chunk.index)).toBe(false)
    }
    if (chunk.type === 'tool-call-delta') {
      expect(typeof chunk.name).toBe('string')
      expect((chunk.name ?? '').length).toBeGreaterThan(0)
    }
    if (chunk.type === 'block-end') {
      expect(starts.has(chunk.index)).toBe(true)
      expect(ended.has(chunk.index)).toBe(false)
      ended.set(chunk.index, chunk.block)
    }
    if (chunk.type === 'usage') {
      const u = chunk.usage
      if (u.totalTokens !== undefined) {
        const sum = u.inputTokens + u.outputTokens + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0)
        expect(u.totalTokens).toBeGreaterThanOrEqual(sum)
      }
    }
  })
  expect(sawFinish).toBe(true)
  for (const index of starts.keys()) {
    expect(ended.has(index)).toBe(true)
  }
}

describe('geminiStreamPath', () => {
  it('returns QwenWork MaaS /v1/contents path (per ref gemini.ts GEMINI_CONTENTS_PATH)', () => {
    expect(geminiStreamPath()).toBe('/v1/contents')
  })
})

describe('buildQwenworkResponsesBody', () => {
  it('serializes multi-turn user/assistant/tool history and tools aligned with ref', () => {
    const options = makeOptions({
      maxTokens: 4096,
      temperature: 0.2,
      tools: [{ name: 'get_weather', description: 'query weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } }],
      messages: [
        sysMsg('sys prompt'),
        userMsg('weather?'),
        assistantMsg([{ type: 'tool-call', id: ToolCallId('call_1'), name: 'get_weather', arguments: '{"city":"HZ"}' }]),
        toolMsg('call_1', 'sunny'),
      ],
    })
    const body = buildQwenworkResponsesBody(options, 'gpt-5.4')
    expect(body.model).toBe('gpt-5.4')
    expect(body.stream).toBe(true)
    expect(body.max_output_tokens).toBe(4096)
    expect(body.temperature).toBe(0.2)
    expect(body.instructions).toBe('sys prompt')
    expect(body.tools).toEqual([{ type: 'function', name: 'get_weather', description: 'query weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } }])
    const input = body.input as Array<Record<string, unknown>>
    expect(input[0]).toEqual({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'weather?' }] })
    expect(input[1]).toEqual({ type: 'function_call', call_id: 'call_1', name: 'get_weather', arguments: '{"city":"HZ"}' })
    expect(input[2]).toEqual({ type: 'function_call_output', call_id: 'call_1', output: 'sunny' })
  })

  it('honors opts.stream=false and combines options.system with message system text', () => {
    const body = buildQwenworkResponsesBody(makeOptions({ system: 'top sys' }), 'm', { stream: false })
    expect(body.stream).toBe(false)
    expect(body.instructions).toContain('top sys')
    expect(body.instructions).toContain('be concise')
  })

  it('maps reasoningEffort to reasoning { effort, summary: auto } only when set', () => {
    const withEffort = buildQwenworkResponsesBody(makeOptions({ reasoningEffort: 'high' as NonNullable<GenerateOptions['reasoningEffort']> }), 'gpt-5.4')
    expect(withEffort.reasoning).toEqual({ effort: 'high', summary: 'auto' })
    const withoutEffort = buildQwenworkResponsesBody(makeOptions(), 'gpt-5.4')
    expect(withoutEffort.reasoning).toBeUndefined()
  })

  it('serializes inline image blocks to input_image and throws LlmError on attachment-only image blocks', () => {
    const url = 'data:image/png;base64,iVBORw0KGgo='
    const ok = buildQwenworkResponsesBody(makeOptions({ messages: [userMsg([{ type: 'text', text: 'look' }, inlineImage(url)])] }), 'gpt-5.4')
    const input = ok.input as Array<{ content: Array<Record<string, unknown>> }>
    expect(input[0].content).toEqual([{ type: 'input_text', text: 'look' }, { type: 'input_image', image_url: url }])
    expect(() => buildQwenworkResponsesBody(makeOptions({ messages: [userMsg([attachmentOnlyImage()])] }), 'gpt-5.4')).toThrow(LlmError)
  })
})

describe('consumeQwenworkResponsesSse', () => {
  it('parses text deltas + response.completed with usage and closes block with full text', async () => {
    const res = sseResponse([
      'event: response.output_text.delta\n' + dataFrame({ type: 'response.output_text.delta', delta: 'Hello ' }).trimEnd(),
      dataFrame({ type: 'response.output_text.delta', delta: 'world' }),
      dataFrame({ type: 'response.completed', response: { usage: { input_tokens: 20, output_tokens: 7, total_tokens: 27, input_tokens_details: { cached_tokens: 5 } }, incomplete_details: null } }),
      'data: [DONE]\n\n',
    ])
    const chunks = await collect(consumeQwenworkResponsesSse(res, { label: 'qw-test' }))
    assertWellFormedLifecycle(chunks)
    const deltas = chunks.filter(c => c.type === 'text-delta')
    expect(deltas.map(c => (c as { text: string }).text).join('')).toBe('Hello world')
    const end = chunks.find(c => c.type === 'block-end') as { block: { type: string; text: string } }
    expect(end.block).toEqual({ type: 'text', text: 'Hello world' })
    const usage = chunks.find(c => c.type === 'usage') as { usage: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; totalTokens?: number } }
    expect(usage.usage.inputTokens).toBe(15)
    expect(usage.usage.cacheReadTokens).toBe(5)
    expect(usage.usage.outputTokens).toBe(7)
    expect(usage.usage.totalTokens).toBe(27)
    const finish = chunks[chunks.length - 1]
    expect(finish).toEqual({ type: 'finish', reason: { kind: 'stop' } })
  })

  it('does not reorder reasoning -> text -> reasoning across blocks (3 sequential blocks)', async () => {
    const res = sseResponse([
      dataFrame({ type: 'response.reasoning_summary_text.delta', delta: 'T1' }),
      dataFrame({ type: 'response.output_text.delta', delta: 'A1' }),
      dataFrame({ type: 'response.reasoning_text.delta', delta: 'T2' }),
      dataFrame({ type: 'response.completed', response: {} }),
    ])
    const chunks = await collect(consumeQwenworkResponsesSse(res, { label: 'qw' }))
    assertWellFormedLifecycle(chunks)
    const starts = chunks.filter(c => c.type === 'block-start')
    expect(starts.map(s => s.blockType)).toEqual(['reasoning', 'text', 'reasoning'])
    const ends = chunks.filter(c => c.type === 'block-end').map(c => c.block)
    expect(ends).toEqual([{ type: 'reasoning', text: 'T1' }, { type: 'text', text: 'A1' }, { type: 'reasoning', text: 'T2' }])
    const indices = starts.map(s => s.index)
    expect(indices[0]).toBeLessThan(indices[1])
    expect(indices[1]).toBeLessThan(indices[2])
  })

  it('maps reasoning_summary_text.delta and reasoning_text.delta to reasoning block', async () => {
    const res = sseResponse([
      dataFrame({ type: 'response.reasoning_summary_text.delta', delta: 'think1' }),
      dataFrame({ type: 'response.reasoning_text.delta', delta: 'think2' }),
      dataFrame({ type: 'response.output_text.delta', delta: 'answer' }),
      dataFrame({ type: 'response.completed', response: { usage: { input_tokens: 3, output_tokens: 4 } } }),
    ])
    const chunks = await collect(consumeQwenworkResponsesSse(res, { label: 'qw' }))
    assertWellFormedLifecycle(chunks)
    const rEnd = chunks.find(c => c.type === 'block-end' && c.block.type === 'reasoning') as { block: { text: string } }
    expect(rEnd.block.text).toBe('think1think2')
    const order = chunks.filter(c => c.type === 'block-end').map(c => (c as { block: { type: string } }).block.type)
    expect(order).toEqual(['reasoning', 'text'])
  })

  it('isolates multiple tool calls by index, emits block-start before tool-call-delta and concatenates valid JSON args', async () => {
    const res = sseResponse([
      dataFrame({ type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: 'fc_0', call_id: 'call_A', name: 'alpha' } }),
      dataFrame({ type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', id: 'fc_1', call_id: 'call_B', name: 'beta' } }),
      dataFrame({ type: 'response.function_call_arguments.delta', item_id: 'fc_0', output_index: 0, delta: '{"a":' }),
      dataFrame({ type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 1, delta: '{"b":2}' }),
      dataFrame({ type: 'response.function_call_arguments.delta', item_id: 'fc_0', output_index: 0, delta: '1}' }),
      dataFrame({ type: 'response.completed', response: { status: 'completed' } }),
    ])
    const chunks = await collect(consumeQwenworkResponsesSse(res, { label: 'qw' }))
    assertWellFormedLifecycle(chunks)
    const ends = chunks.filter(c => c.type === 'block-end').map(c => c.block)
    const tools = ends.filter(b => b.type === 'tool-call') as Array<{ id: string; name: string; arguments: string }>
    expect(tools).toHaveLength(2)
    expect(tools[0].name).toBe('alpha')
    expect(tools[0].id).toBe('call_A')
    expect(JSON.parse(tools[0].arguments)).toEqual({ a: 1 })
    expect(tools[1].name).toBe('beta')
    expect(JSON.parse(tools[1].arguments)).toEqual({ b: 2 })
    const firstToolDelta = chunks.findIndex(c => c.type === 'tool-call-delta')
    const firstToolStart = chunks.findIndex(c => c.type === 'block-start' && c.blockType === 'tool-call')
    expect(firstToolStart).toBeGreaterThanOrEqual(0)
    expect(firstToolStart).toBeLessThan(firstToolDelta)
    const finish = chunks[chunks.length - 1] as { type: 'finish'; reason: { kind: string } }
    expect(finish.reason.kind).toBe('tool-calls')
  })

  it('flushes buffered arguments when tool name arrives late in output_item.done without duplicating on completed', async () => {
    const res = sseResponse([
      dataFrame({ type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: 'fc_late', call_id: 'call_late' } }),
      dataFrame({ type: 'response.function_call_arguments.delta', item_id: 'fc_late', output_index: 0, delta: '{"a":' }),
      dataFrame({ type: 'response.function_call_arguments.delta', item_id: 'fc_late', output_index: 0, delta: '1}' }),
      dataFrame({ type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', id: 'fc_late', call_id: 'call_late', name: 'late_tool', arguments: '{"a":1}' } }),
      dataFrame({ type: 'response.completed', response: { output: [{ type: 'function_call', id: 'fc_late', call_id: 'call_late', name: 'late_tool', arguments: '{"a":1}' }] } }),
    ])
    const chunks = await collect(consumeQwenworkResponsesSse(res, { label: 'qw' }))
    assertWellFormedLifecycle(chunks)
    const deltas = chunks.filter(c => c.type === 'tool-call-delta')
    expect(deltas.map(d => d.argumentsDelta).join('')).toBe('{"a":1}')
    const toolEnds = chunks.filter(c => c.type === 'block-end' && c.block.type === 'tool-call')
    expect(toolEnds).toHaveLength(1)
    const end = toolEnds[0]
    if (end.type !== 'block-end' || end.block.type !== 'tool-call') throw new Error('expected tool-call block-end')
    expect(end.block.name).toBe('late_tool')
    expect(JSON.parse(end.block.arguments)).toEqual({ a: 1 })
    const finish = chunks[chunks.length - 1]
    expect(finish).toEqual({ type: 'finish', reason: { kind: 'tool-calls' } })
  })

  it('falls back to creating a tool block when function_call only appears in response.completed output or done arguments', async () => {
    const res = sseResponse([
      dataFrame({ type: 'response.completed', response: { output: [{ type: 'function_call', id: 'fc_c', call_id: 'call_C', name: 'from_completed', arguments: '{"ok":true}' }] } }),
    ])
    const chunks = await collect(consumeQwenworkResponsesSse(res, { label: 'qw' }))
    assertWellFormedLifecycle(chunks)
    const toolEnd = chunks.find(c => c.type === 'block-end' && c.block.type === 'tool-call')
    if (toolEnd?.type !== 'block-end' || toolEnd.block.type !== 'tool-call') throw new Error('expected tool block')
    expect(toolEnd.block.name).toBe('from_completed')
    expect(JSON.parse(toolEnd.block.arguments)).toEqual({ ok: true })
    expect(chunks[chunks.length - 1]).toEqual({ type: 'finish', reason: { kind: 'tool-calls' } })
  })

  it('never fabricates a tool block when tool name is never provided and finishes with max-tokens', async () => {
    const res = sseResponse([
      dataFrame({ type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: 'fc_x', call_id: 'call_X' } }),
      dataFrame({ type: 'response.function_call_arguments.delta', item_id: 'fc_x', output_index: 0, delta: '{"a":1}' }),
      dataFrame({ type: 'response.completed', response: {} }),
    ])
    // 残缺工具从未拿到 name，不伪造工具块；该响应无任何可产出内容块，按零内容块契约抛 EMPTY_RESPONSE。
    await expect(collect(consumeQwenworkResponsesSse(res, { label: 'qw' }))).rejects.toMatchObject({ code: 'EMPTY_RESPONSE' })
    // 若残缺无名调用之外还有正常正文，则保留正文并以 max-tokens 收尾（不误执行无名工具）。
    const withText = sseResponse([
      dataFrame({ type: 'response.output_text.delta', delta: 'partial answer' }),
      dataFrame({ type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: 'fc_y', call_id: 'call_Y' } }),
      dataFrame({ type: 'response.function_call_arguments.delta', item_id: 'fc_y', output_index: 0, delta: '{"a":1}' }),
      dataFrame({ type: 'response.completed', response: {} }),
    ])
    const chunks = await collect(consumeQwenworkResponsesSse(withText, { label: 'qw' }))
    expect(chunks.filter(c => c.type === 'tool-call-delta')).toHaveLength(0)
    expect(chunks.filter(c => c.type === 'block-end' && c.block.type === 'tool-call')).toHaveLength(0)
    assertWellFormedLifecycle(chunks)
    expect(chunks[chunks.length - 1]).toEqual({ type: 'finish', reason: { kind: 'max-tokens' } })
  })

  it('treats EOF without response.completed and unparsable tool args as max-tokens truncation', async () => {
    const res = sseResponse([
      dataFrame({ type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: 'fc_t', call_id: 'call_T', name: 'broken' } }),
      dataFrame({ type: 'response.function_call_arguments.delta', item_id: 'fc_t', output_index: 0, delta: '{"x":' }),
    ])
    const chunks = await collect(consumeQwenworkResponsesSse(res, { label: 'qw' }))
    assertWellFormedLifecycle(chunks)
    expect(chunks[chunks.length - 1]).toEqual({ type: 'finish', reason: { kind: 'max-tokens' } })
  })

  it('throws EMPTY_RESPONSE LlmError when stream completes with zero content blocks', async () => {
    const res = sseResponse([dataFrame({ type: 'response.completed', response: {} }), 'data: [DONE]\n\n'])
    await expect(collect(consumeQwenworkResponsesSse(res, { label: 'qw' }))).rejects.toMatchObject({ code: 'EMPTY_RESPONSE' })
  })

  it('maps max_output_tokens incomplete reason to max-tokens finish', async () => {
    const res = sseResponse([
      dataFrame({ type: 'response.output_text.delta', delta: 'partial' }),
      dataFrame({ type: 'response.incomplete', response: { incomplete_details: { reason: 'max_output_tokens' } } }),
    ])
    const chunks = await collect(consumeQwenworkResponsesSse(res, { label: 'qw' }))
    assertWellFormedLifecycle(chunks)
    expect(chunks[chunks.length - 1]).toEqual({ type: 'finish', reason: { kind: 'max-tokens' } })
  })

  it('throws LlmError on response.failed, response.error and error events', async () => {
    for (const type of ['response.failed', 'response.error', 'error']) {
      const frame = type === 'response.failed'
        ? JSON.stringify({ type, response: { error: { message: 'quota exhausted' } } })
        : JSON.stringify({ type, message: 'bad request detail' })
      const res = sseResponse([`data: ${frame}`])
      await expect(collect(consumeQwenworkResponsesSse(res, { label: 'qw' }))).rejects.toBeInstanceOf(LlmError)
    }
    const badStatus = new Response('upstream boom detail', { status: 503 })
    await expect(collect(consumeQwenworkResponsesSse(badStatus, { label: 'qw' }))).rejects.toThrow(/503/)
    await expect(collect(consumeQwenworkResponsesSse(new Response('upstream boom detail', { status: 503 }), { label: 'qw' }))).rejects.toThrow(/upstream boom detail/)
    const notSse = new Response('<html>gateway error page</html>', { status: 200, headers: { 'content-type': 'text/html' } })
    await expect(collect(consumeQwenworkResponsesSse(notSse, { label: 'qw' }))).rejects.toThrow(/gateway error page/)
  })

  it('throws when AbortSignal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    const res = sseResponse([dataFrame({ type: 'response.output_text.delta', delta: 'x' })])
    await expect(collect(consumeQwenworkResponsesSse(res, { label: 'qw', signal: controller.signal }))).rejects.toThrow()
  })
})

describe('buildQwenworkGeminiBody', () => {
  it('maps assistant to model, functionCall/functionResponse parts, systemInstruction and tools', () => {
    const options = makeOptions({
      maxTokens: 2048,
      temperature: 0.5,
      tools: [{ name: 'calc', description: 'calculate', parameters: { type: 'object', properties: { x: { type: 'number' } } } }],
      messages: [
        sysMsg('be concise'),
        userMsg('2+2?'),
        assistantMsg([{ type: 'text', text: 'let me check' }, { type: 'tool-call', id: ToolCallId('g_1'), name: 'calc', arguments: '{"x":2}' }]),
        toolMsg('g_1', '4'),
      ],
    })
    const body = buildQwenworkGeminiBody(options, 'gemini-3-pro')
    expect(body.model).toBe('gemini-3-pro')
    expect(body.stream).toBe(true)
    expect(body.systemInstruction).toEqual({ parts: [{ text: 'be concise' }] })
    expect(body.generationConfig).toMatchObject({ maxOutputTokens: 2048, temperature: 0.5 })
    expect(body.tools).toEqual([{ functionDeclarations: [{ name: 'calc', description: 'calculate', parameters: { type: 'object', properties: { x: { type: 'number' } } } }] }])
    const contents = body.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>
    expect(contents.map(c => c.role)).toEqual(['user', 'model', 'user'])
    expect(contents[1].parts).toContainEqual({ text: 'let me check' })
    expect(contents[1].parts).toContainEqual({ functionCall: { id: 'g_1', name: 'calc', args: { x: 2 } } })
    const fr = contents[2].parts[0].functionResponse as { name: string; response: { content: string } }
    expect(fr.name).toBe('calc')
    expect(fr.response.content).toBe('4')
  })

  it('maps reasoningEffort via buildThinkingConfig for gemini-2.5 (thinkingBudget) and gemini-3+ (thinkingLevel)', () => {
    const eff = (e: string) => e as NonNullable<GenerateOptions['reasoningEffort']>
    const g25High = buildQwenworkGeminiBody(makeOptions({ reasoningEffort: eff('high') }), 'gemini-2.5-pro')
    expect((g25High.generationConfig as Record<string, unknown>).thinkingConfig).toEqual({ includeThoughts: true, thinkingBudget: 16000 })
    const g25None = buildQwenworkGeminiBody(makeOptions({ reasoningEffort: eff('none') }), 'gemini-2.5-flash')
    expect((g25None.generationConfig as Record<string, unknown>).thinkingConfig).toEqual({ includeThoughts: false, thinkingBudget: 0 })
    const g25Max = buildQwenworkGeminiBody(makeOptions({ reasoningEffort: eff('max') }), 'gemini-2.5-pro')
    expect((g25Max.generationConfig as Record<string, unknown>).thinkingConfig).toEqual({ includeThoughts: true, thinkingBudget: 24576 })
    const g3High = buildQwenworkGeminiBody(makeOptions({ reasoningEffort: eff('high') }), 'gemini-3-pro')
    expect((g3High.generationConfig as Record<string, unknown>).thinkingConfig).toEqual({ includeThoughts: true, thinkingLevel: 'high' })
    const g3None = buildQwenworkGeminiBody(makeOptions({ reasoningEffort: eff('none') }), 'gemini-3-pro')
    expect((g3None.generationConfig as Record<string, unknown>).thinkingConfig).toEqual({ includeThoughts: false, thinkingLevel: 'minimal' })
    const g3Low = buildQwenworkGeminiBody(makeOptions({ reasoningEffort: eff('low') }), 'gemini-3-flash')
    expect((g3Low.generationConfig as Record<string, unknown>).thinkingConfig).toEqual({ includeThoughts: true, thinkingLevel: 'low' })
    // 参考默认：effort 缺省时仍 includeThoughts: true（2.5 默认 budget 16000，3+ 默认 high）
    const g25Default = buildQwenworkGeminiBody(makeOptions(), 'gemini-2.5-pro')
    expect((g25Default.generationConfig as Record<string, unknown>).thinkingConfig).toEqual({ includeThoughts: true, thinkingBudget: 16000 })
    const g3Default = buildQwenworkGeminiBody(makeOptions(), 'gemini-3-pro')
    expect((g3Default.generationConfig as Record<string, unknown>).thinkingConfig).toEqual({ includeThoughts: true, thinkingLevel: 'high' })
  })

  it('converts tool JSON schema to Gemini OpenAPI subset (nullable, const enum, multi-type anyOf, omit empty root object)', () => {
    const body = buildQwenworkGeminiBody(makeOptions({
      tools: [
        {
          name: 'schema_tool',
          description: 's',
          parameters: {
            type: 'object',
            properties: {
              nick: { type: ['string', 'null'] },
              role: { const: 'admin' },
              multi: { type: ['string', 'number', 'null'] },
            },
          },
        },
        { name: 'empty_tool', description: 'e', parameters: { type: 'object' } },
      ],
    }), 'gemini-3-pro')
    const tools = body.tools as Array<{ functionDeclarations: Array<Record<string, unknown>> }>
    const decls = tools[0].functionDeclarations
    const params = decls[0].parameters as { type: string; properties: Record<string, unknown> }
    expect(params.type).toBe('object')
    expect(params.properties.nick).toEqual({ type: 'string', nullable: true })
    expect(params.properties.role).toEqual({ enum: ['admin'] })
    expect(params.properties.multi).toEqual({ anyOf: [{ type: 'string' }, { type: 'number' }], nullable: true })
    expect('parameters' in decls[1]).toBe(false)
  })

  it('omits empty functionCall/functionResponse ids and joins multi-part tool text with newline', () => {
    const body = buildQwenworkGeminiBody(makeOptions({
      messages: [
        assistantMsg([
          { type: 'tool-call', id: ToolCallId(''), name: 'no_id_tool', arguments: '{}' },
        ]),
        toolMsg('', [{ type: 'text', text: 'part1' }, { type: 'text', text: 'part2' }]),
      ],
    }), 'gemini-3-pro')
    const contents = body.contents as Array<{ parts: Array<Record<string, unknown>> }>
    const fc = contents[0].parts[0].functionCall as Record<string, unknown>
    expect('id' in fc).toBe(false)
    const fr = contents[1].parts[0].functionResponse as { response: { content: string }; id?: string }
    expect('id' in fr).toBe(false)
    expect(fr.response.content).toBe('part1\npart2')
  })

  it('serializes inline image to inlineData and throws on unresolved attachment-only image', () => {
    const ok = buildQwenworkGeminiBody(makeOptions({ messages: [userMsg([inlineImage('data:image/jpeg;base64,AAAA')])] }), 'gemini-3-pro')
    const contents = ok.contents as Array<{ parts: Array<Record<string, unknown>> }>
    expect(contents[0].parts).toContainEqual({ inlineData: { mimeType: 'image/jpeg', data: 'AAAA' } })
    expect(() => buildQwenworkGeminiBody(makeOptions({ messages: [userMsg([attachmentOnlyImage()])] }), 'gemini-3-pro')).toThrow(LlmError)
  })

  it('builder 自身直接完整转换图片且不重复：覆盖 user dataUrl/data、tool-result 嵌套与 role:tool 内嵌图、相邻 user 各自归位', () => {
    const u1 = 'data:image/png;base64,Q0FBQQ=='
    const u2 = 'data:image/jpeg;base64,Q0JCUg=='
    const u3 = 'data:image/png;base64,Q0NDQw=='
    const messages = [
      { role: 'user', content: [{ type: 'text', text: 'q1' }, { type: 'image', dataUrl: u1 }] },
      { role: 'user', content: [{ type: 'text', text: 'q2' }, { type: 'tool-result', toolCallId: 't-1', content: [{ type: 'image', url: u2 }] }] },
      { role: 'tool', toolCallId: 't-2', content: [{ type: 'text', text: 'out' }, { type: 'image', dataUrl: u3 }] },
    ] as unknown as GenerateOptions['messages']

    const rBody = buildQwenworkResponsesBody(makeOptions({ messages }), 'gpt-5.4')
    const rInput = rBody.input as Array<Record<string, unknown>>
    const rUrls: string[] = []
    for (const item of rInput) {
      const c = Array.isArray(item['content']) ? (item['content'] as Array<Record<string, unknown>>) : []
      for (const p of c) if (p['type'] === 'input_image') rUrls.push(String(p['image_url']))
    }
    expect(rUrls.sort()).toEqual([u1, u2, u3].sort())
    const rFirst = rInput.find((i) => JSON.stringify(i).includes('q1'))!
    expect(JSON.stringify(rFirst)).toContain(u1)
    expect(JSON.stringify(rFirst)).not.toContain(u2)

    const gBody = buildQwenworkGeminiBody(makeOptions({ messages }), 'gemini-3-pro')
    const gContents = gBody.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>
    const gData: string[] = []
    for (const c of gContents) {
      for (const p of c.parts) {
        const inline = p['inlineData'] as { data?: string } | undefined
        if (inline?.data) gData.push(inline.data)
      }
    }
    expect(gData.sort()).toEqual(['Q0FBQQ==', 'Q0JCUg==', 'Q0NDQw=='].sort())
    const gFirst = gContents.find((c) => JSON.stringify(c).includes('q1'))!
    expect(JSON.stringify(gFirst)).toContain('Q0FBQQ==')
    expect(JSON.stringify(gFirst)).not.toContain('Q0JCUg==')
  })

  it('相邻纯图 user 消息在 Gemini builder 中不合并（仅含 functionResponse 的工具结果才合并）', () => {
    const i1 = 'data:image/png;base64,QUFB'
    const i2 = 'data:image/png;base64,QkJC'
    const messages = [
      { role: 'user', content: [{ type: 'image', dataUrl: i1 }] },
      { role: 'user', content: [{ type: 'image', dataUrl: i2 }] },
    ] as unknown as GenerateOptions['messages']
    const body = buildQwenworkGeminiBody(makeOptions({ messages }), 'gemini-3-pro')
    const contents = body.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>
    expect(contents.map((c) => c.role)).toEqual(['user', 'user'])
    const dataOf = (c: { parts: Array<Record<string, unknown>> }) =>
      c.parts.map((p) => (p['inlineData'] as { data?: string } | undefined)?.data ?? '')
    expect(dataOf(contents[0]!)).toEqual(['QUFB'])
    expect(dataOf(contents[1]!)).toEqual(['QkJC'])
  })
})

describe('consumeQwenworkGeminiSse', () => {
  it('parses multi-part text, thought reasoning, functionCall and usageMetadata into valid StreamChunks', async () => {
    const res = sseResponse([
      dataFrame({ candidates: [{ content: { role: 'model', parts: [{ thought: true, text: 'ponder' }, { text: 'Hello ' }] } }], usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 2 } }),
      dataFrame({ candidates: [{ content: { parts: [{ text: 'world' }, { functionCall: { name: 'do_it', args: { k: 1 } } }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 6, cachedContentTokenCount: 4, thoughtsTokenCount: 1, totalTokenCount: 19 } }),
      'data: [DONE]\n\n',
    ])
    const chunks = await collect(consumeQwenworkGeminiSse(res, { label: 'qw-gem' }))
    assertWellFormedLifecycle(chunks)
    const tDeltas = chunks.filter(c => c.type === 'text-delta').map(c => (c as { text: string }).text).join('')
    const rDeltas = chunks.filter(c => c.type === 'reasoning-delta').map(c => (c as { text: string }).text).join('')
    expect(tDeltas).toBe('Hello world')
    expect(rDeltas).toBe('ponder')
    const toolEnd = chunks.find(c => c.type === 'block-end' && c.block.type === 'tool-call') as { block: { id: string; name: string; arguments: string } }
    expect(toolEnd.block.name).toBe('do_it')
    expect(toolEnd.block.id.length).toBeGreaterThan(0)
    expect(JSON.parse(toolEnd.block.arguments)).toEqual({ k: 1 })
    const usage = chunks.find(c => c.type === 'usage') as { usage: { inputTokens: number; cacheReadTokens?: number; outputTokens: number; totalTokens?: number } }
    expect(usage.usage.inputTokens).toBe(8)
    expect(usage.usage.cacheReadTokens).toBe(4)
    expect(usage.usage.outputTokens).toBe(7)
    expect(usage.usage.totalTokens).toBeGreaterThanOrEqual(19)
    const finish = chunks[chunks.length - 1] as { type: 'finish'; reason: { kind: string } }
    expect(finish.reason.kind).toBe('tool-calls')
  })

  it('preserves thoughtSignature in DSH ReplayEnvelope on finish and replays parts on next Gemini request', async () => {
    const res = sseResponse([
      dataFrame({ candidates: [{ content: { role: 'model', parts: [{ thought: true, text: 'plan', thoughtSignature: 'sig-thought' }] } }] }),
      dataFrame({ candidates: [{ content: { parts: [{ functionCall: { id: 'fc_sig', name: 'calc', args: { a: 2 } }, thoughtSignature: 'sig-call' }] }, finishReason: 'STOP' }] }),
    ])
    const chunks = await collect(consumeQwenworkGeminiSse(res, { label: 'qw-gem' }))
    assertWellFormedLifecycle(chunks)
    const assembler = new BlockAssembler()
    for (const c of chunks) assembler.push(c)
    expect(assembler.replayState).toBeDefined()
    expect(assembler.replayState?.response).toMatchObject({ protocol: 'gemini' })
    const toolEnd = chunks.find(c => c.type === 'block-end' && c.block.type === 'tool-call')
    if (toolEnd?.type !== 'block-end' || toolEnd.block.type !== 'tool-call') throw new Error('expected tool block')

    const body = buildQwenworkGeminiBody(makeOptions({
      messages: [
        assistantMsg(assembler.blocks(), assembler.replayState),
        toolMsg(toolEnd.block.id, '4'),
      ],
    }), 'gemini-3-pro')
    const contents = body.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>
    const modelContent = contents.find(c => c.role === 'model')
    expect(modelContent?.parts).toContainEqual({ text: 'plan', thought: true, thoughtSignature: 'sig-thought' })
    expect(modelContent?.parts.some(p => (p.functionCall as { name?: string } | undefined)?.name === 'calc' && p.thoughtSignature === 'sig-call')).toBe(true)
  })

  it('does not throw on MALFORMED_FUNCTION_CALL when text was already produced, but throws when empty', async () => {
    const withText = sseResponse([
      dataFrame({ candidates: [{ content: { parts: [{ text: 'partial answer' }] } }] }),
      dataFrame({ candidates: [{ content: { parts: [] }, finishReason: 'MALFORMED_FUNCTION_CALL', finishMessage: 'bad fc' }] }),
    ])
    const okChunks = await collect(consumeQwenworkGeminiSse(withText, { label: 'qw-gem' }))
    assertWellFormedLifecycle(okChunks)
    expect(chunksFinishKind(okChunks)).toBe('stop')

    const empty = sseResponse([
      dataFrame({ candidates: [{ content: { parts: [] }, finishReason: 'MALFORMED_FUNCTION_CALL', finishMessage: 'bad fc' }] }),
    ])
    await expect(collect(consumeQwenworkGeminiSse(empty, { label: 'qw-gem' }))).rejects.toBeInstanceOf(LlmError)
  })

  it('does not reorder reasoning -> text -> reasoning and flags premature EOF with unparsable tool args as max-tokens', async () => {
    const orderRes = sseResponse([
      dataFrame({ candidates: [{ content: { parts: [{ thought: true, text: 'T1' }, { text: 'A1' }, { thought: true, text: 'T2' }] }, finishReason: 'STOP' }] }),
    ])
    const orderChunks = await collect(consumeQwenworkGeminiSse(orderRes, { label: 'qw-gem' }))
    assertWellFormedLifecycle(orderChunks)
    expect(orderChunks.filter(c => c.type === 'block-end').map(c => (c.block as { type: string }).type)).toEqual(['reasoning', 'text', 'reasoning'])

    const cutRes = sseResponse([
      dataFrame({ candidates: [{ content: { parts: [{ functionCall: { name: 'f', args: '{"bad":' } }] } }] }),
    ])
    const cutChunks = await collect(consumeQwenworkGeminiSse(cutRes, { label: 'qw-gem' }))
    expect(chunksFinishKind(cutChunks)).toBe('max-tokens')
  })

  it('throws EMPTY_RESPONSE LlmError when Gemini stream has no content blocks', async () => {
    await expect(collect(consumeQwenworkGeminiSse(sseResponse(['data: [DONE]\n\n']), { label: 'qw-gem' }))).rejects.toMatchObject({ code: 'EMPTY_RESPONSE' })
  })

  it('maps MAX_TOKENS finishReason to max-tokens', async () => {
    const res = sseResponse([
      dataFrame({ candidates: [{ content: { parts: [{ text: 'cut' }] }, finishReason: 'MAX_TOKENS' }] }),
    ])
    const chunks = await collect(consumeQwenworkGeminiSse(res, { label: 'qw-gem' }))
    assertWellFormedLifecycle(chunks)
    expect(chunks[chunks.length - 1]).toEqual({ type: 'finish', reason: { kind: 'max-tokens' } })
  })

  it('throws LlmError on Gemini error frame and non-200 status', async () => {
    const makeErrRes = () => sseResponse([
      dataFrame({ error: { code: 429, message: 'Resource exhausted', status: 'RESOURCE_EXHAUSTED' } }),
    ])
    await expect(collect(consumeQwenworkGeminiSse(makeErrRes(), { label: 'qw-gem' }))).rejects.toBeInstanceOf(LlmError)
    await expect(collect(consumeQwenworkGeminiSse(makeErrRes(), { label: 'qw-gem' }))).rejects.toThrow(/Resource exhausted/)
    const bad = new Response('nope bad gateway', { status: 502 })
    await expect(collect(consumeQwenworkGeminiSse(bad, { label: 'qw-gem' }))).rejects.toThrow(/502/)
  })

  it('throws LlmError on non-SSE 200 response with raw snippet', async () => {
    const res = new Response('plain text not sse', { status: 200 })
    await expect(collect(consumeQwenworkGeminiSse(res, { label: 'qw-gem' }))).rejects.toThrow(/plain text not sse/)
  })

  it('aborts when signal fires mid-stream instead of silently succeeding', async () => {
    const controller = new AbortController()
    const encoder = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(encoder.encode('data: {"candidates":[{"content":{"parts":[{"text":"first"}]}}]}\n\n'))
        setTimeout(() => controller.abort(), 10)
      },
    })
    const res = new Response(stream, { status: 200 })
    await expect(collect(consumeQwenworkGeminiSse(res, { label: 'qw-gem', signal: controller.signal }))).rejects.toThrow()
  })
})

function chunksFinishKind(chunks: StreamChunk[]): string {
  const finish = chunks[chunks.length - 1]
  if (finish.type !== 'finish') throw new Error('expected finish chunk')
  return finish.reason.kind
}

describe('Task5 Round2 boundary fixes', () => {
  it('Responses 收到 [DONE] 但无 response.completed 且参数合法时 finish 为 tool-calls', async () => {
    const res = sseResponse([
      dataFrame({ type: 'response.output_item.added', item: { type: 'function_call', id: 'item_1', call_id: 'call_1', name: 'foo' } }),
      dataFrame({ type: 'response.function_call_arguments.delta', item_id: 'item_1', delta: '{"a":1}' }),
      dataFrame({ type: 'response.output_item.done', item: { type: 'function_call', id: 'item_1', call_id: 'call_1', name: 'foo', arguments: '{"a":1}' } }),
      'data: [DONE]\n\n',
    ])
    const chunks = await collect(consumeQwenworkResponsesSse(res, { label: 'qw-test' }))
    expect(chunks[chunks.length - 1]).toEqual({ type: 'finish', reason: { kind: 'tool-calls' } })
  })
  it('非 gemini 模型走 Gemini 协议且未指定 reasoningEffort 时不强塞 thinkingConfig', () => {
    const body = buildQwenworkGeminiBody(makeOptions({ model: 'qwen3-max' }), 'qwen3-max') as { generationConfig?: Record<string, unknown> }
    expect(body.generationConfig?.thinkingConfig).toBeUndefined()
  })
  it('Gemini 3 系模型缺省 effort 时仍带默认 thinkingConfig', () => {
    const body = buildQwenworkGeminiBody(makeOptions({ model: 'gemini-3-pro' }), 'gemini-3-pro') as { generationConfig?: Record<string, unknown> }
    expect(body.generationConfig?.thinkingConfig).toBeDefined()
  })
})
