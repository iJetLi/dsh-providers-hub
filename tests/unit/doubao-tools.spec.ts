/**
 * 豆包工具调用（2026-12-17）。
 *
 * 旧实现（2026-11-29 IKYQ5C）带工具直接抛 `INVALID_REQUEST`，用户截图里的报错
 * 就是那条：「豆包：本渠道只支持纯文本对话，不支持工具调用」。
 *
 * 现在统一为**提示词模拟**：任何模型（含 modeId 3 的工作任务目录项）都把工具清单
 * 写进提示词，模型输出 `doubao-tool` 围栏 → 解析成 DSH tool-call，由宿主执行。
 * 不发 `general_task_param`、不轮询 `tool_local`（那条腿把 agent 与执行交给豆包
 * 托管运行时，与「DSH 做 agent 和执行」的定位冲突，已移除）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { BlockAssembler, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { DoubaoAdapter, buildDoubaoChatBody, DOUBAO_FALLBACK_MODELS } from '../../src/doubao-adapter.js'
import { resetDoubaoConversationCacheForTest } from '../../src/doubao-conversation.js'
import {
  buildDoubaoToolContract,
  doubaoDeclaredToolsSignature,
  parseDoubaoToolReply,
  dedupeDoubaoEmulatedCalls,
} from '../../src/doubao-tools.js'

const READ_TOOL = {
  name: 'read',
  description: 'Read a UTF-8 text file',
  parameters: {
    type: 'object',
    properties: { file_path: { type: 'string' }, offset: { type: 'number' }, limit: { type: 'number' } },
    required: ['file_path'],
  },
}
const WRITE_TOOL = {
  name: 'write',
  description: 'Write a file',
  parameters: {
    type: 'object',
    properties: { file_path: { type: 'string' }, content: { type: 'string' } },
    required: ['file_path', 'content'],
  },
}
const PWSH_TOOL = {
  name: 'pwsh',
  description: 'Run PowerShell',
  parameters: {
    type: 'object',
    properties: { command: { type: 'string' }, description: { type: 'string' } },
    required: ['command', 'description'],
  },
}
function frame(event: string, data: unknown): string {
  return 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n'
}

function textFrame(text: string, id = 'answer'): string {
  return frame('STREAM_CHUNK', {
    patch_op: [{ patch_value: { content_block: [{
      block_type: 10000,
      block_id: id,
      content: { text_block: { text } },
    }] } }],
  })
}

function sseText(text: string): Response {
  return new Response(
    frame('SSE_ACK', { ack_client_meta: { conversation_id: 'conv-tool-test' } })
      + textFrame(text)
      + frame('SSE_REPLY_END', { end_type: 3 }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  )
}

function fence(name: string, args: Record<string, unknown>): string {
  return '```doubao-tool\n' + JSON.stringify({ name, arguments: args }) + '\n```'
}

function makeAdapter(fetchImpl: unknown): DoubaoAdapter {
  return new DoubaoAdapter({
    credentialRef: { name: 'DOUBAO_ACCOUNT_TEST' } as never,
    slots: async () => [{ accountId: 'a1', credential: { cookie: 'sessionid=test-cookie' } as never }],
    fetchImpl: fetchImpl as never,
  } as never)
}

function pathOf(input: unknown): string {
  return new URL(String(input)).pathname
}

async function collect(adapter: DoubaoAdapter, options: unknown): Promise<{
  chunks: StreamChunk[]
  blocks: Array<Record<string, any>>
}> {
  const chunks: StreamChunk[] = []
  for await (const chunk of adapter.stream(options as never)) chunks.push(chunk)
  const assembler = new BlockAssembler()
  for (const chunk of chunks) assembler.push(chunk)
  return { chunks, blocks: assembler.blocks() as Array<Record<string, any>> }
}

beforeEach(() => resetDoubaoConversationCacheForTest())

describe('★★★ 工具契约只在首轮 / 工具清单变化时重发（2026-12-17 优化）', () => {
  it('同一会话、同一工具清单：首轮带契约；下一轮只发增量，不再重复契约与 system', async () => {
    const chatBodies: Array<Record<string, any>> = []
    const fetchImpl = vi.fn(async (input: unknown, init?: { body?: unknown }) => {
      const path = pathOf(input)
      if (path === '/alice/slot/action_bar_v3/brief_list') return Response.json({ code: 0, data: {} })
      if (path === '/chat/completion') {
        chatBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, any>)
        return sseText('收到')
      }
      throw new Error('unexpected path ' + path)
    })
    const adapter = makeAdapter(fetchImpl)
    const system = '系统提示-只发首轮'
    const tools = [READ_TOOL]

    await collect(adapter, {
      provider: 'doubao',
      model: '0',
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: '第一问' }] }],
      tools,
    })
    await collect(adapter, {
      provider: 'doubao',
      model: '0',
      system,
      messages: [
        { role: 'user', content: [{ type: 'text', text: '第一问' }] },
        { role: 'assistant', content: [{ type: 'text', text: '收到' }] },
        { role: 'user', content: [{ type: 'text', text: '第二问' }] },
      ],
      tools,
    })

    expect(chatBodies).toHaveLength(2)
    const firstPrompt = chatBodies[0]!.messages[0].content_block[0].content.text_block.text as string
    const secondPrompt = chatBodies[1]!.messages[0].content_block[0].content.text_block.text as string
    expect(firstPrompt).toContain('doubao-tool')
    expect(firstPrompt).toContain(system)
    expect(secondPrompt).not.toContain('doubao-tool')
    expect(secondPrompt).not.toContain(system)
    expect(secondPrompt).toContain('第二问')
    expect(chatBodies[1]!.client_meta.conversation_id).toBe('conv-tool-test')
    expect(chatBodies[1]!.option.need_create_conversation).toBe(false)
  })

  it('工具清单变化 ⇒ 立即补发新契约；之后清单稳定又不再重复', async () => {
    const chatBodies: Array<Record<string, any>> = []
    const fetchImpl = vi.fn(async (input: unknown, init?: { body?: unknown }) => {
      const path = pathOf(input)
      if (path === '/alice/slot/action_bar_v3/brief_list') return Response.json({ code: 0, data: {} })
      if (path === '/chat/completion') {
        chatBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, any>)
        return sseText('收到')
      }
      throw new Error('unexpected path ' + path)
    })
    const adapter = makeAdapter(fetchImpl)
    const message = (text: string) => ({ role: 'user', content: [{ type: 'text', text }] })
    const assistant = (text: string) => ({ role: 'assistant', content: [{ type: 'text', text }] })

    await collect(adapter, {
      provider: 'doubao', model: '0', tools: [READ_TOOL],
      messages: [message('第一问')],
    })
    // 同会话（sentUserCount=1，本轮 3 条 ⇒ 命中增量），但工具从 [read] 变成 [read, write]。
    await collect(adapter, {
      provider: 'doubao', model: '0', tools: [READ_TOOL, WRITE_TOOL],
      messages: [message('第一问'), assistant('收到'), message('第二问')],
    })
    // 再下一轮工具不变（sentUserCount=3，本轮 5 条）⇒ 契约应再次省略。
    await collect(adapter, {
      provider: 'doubao', model: '0', tools: [READ_TOOL, WRITE_TOOL],
      messages: [message('第一问'), assistant('收到'), message('第二问'), assistant('收到'), message('第三问')],
    })

    expect(chatBodies).toHaveLength(3)
    const promptOf = (index: number): string => chatBodies[index]!.messages[0].content_block[0].content.text_block.text
    expect(promptOf(0)).toContain('doubao-tool')
    expect(promptOf(0)).toContain('- read —')
    expect(promptOf(0)).not.toContain('- write —')
    expect(promptOf(1)).toContain('doubao-tool')
    expect(promptOf(1)).toContain('- read —')
    expect(promptOf(1)).toContain('- write —')
    expect(promptOf(1)).toContain('第二问')
    expect(promptOf(2)).not.toContain('doubao-tool')
    expect(promptOf(2)).toContain('第三问')
    expect(chatBodies[1]!.option.need_create_conversation).toBe(false)
    expect(chatBodies[2]!.option.need_create_conversation).toBe(false)
  })

  it('旧会话缓存没有工具签名 ⇒ 保守补发一次契约；首轮无工具 ⇒ 不产生空契约', () => {
    const chatModel = DOUBAO_FALLBACK_MODELS.find((model) => model.key === '0')!
    const legacy = JSON.parse(buildDoubaoChatBody({
      provider: 'doubao',
      model: chatModel.key,
      messages: [
        { role: 'user', content: [{ type: 'text', text: '旧问题' }] },
        { role: 'assistant', content: [{ type: 'text', text: '旧回答' }] },
        { role: 'user', content: [{ type: 'text', text: '新问题' }] },
      ],
      tools: [READ_TOOL],
    } as never, chatModel, { conversationId: 'conv-legacy', sentMessageCount: 2 })) as {
      option: { need_create_conversation: boolean }
      messages: Array<{ content_block: Array<{ content: { text_block: { text: string } } }> }>
    }
    expect(legacy.option.need_create_conversation).toBe(false)
    expect(legacy.messages[0]!.content_block[0]!.content.text_block.text).toContain('doubao-tool')

    const noTools = JSON.parse(buildDoubaoChatBody({
      provider: 'doubao',
      model: chatModel.key,
      messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }],
    } as never, chatModel)) as {
      messages: Array<{ content_block: Array<{ content: { text_block: { text: string } } }> }>
    }
    expect(noTools.messages[0]!.content_block[0]!.content.text_block.text).not.toContain('doubao-tool')
  })

  it('工具签名稳定；工具增删或描述/schema 变化都会改变签名', () => {
    const same = doubaoDeclaredToolsSignature([READ_TOOL])
    expect(doubaoDeclaredToolsSignature([READ_TOOL])).toBe(same)
    expect(doubaoDeclaredToolsSignature([READ_TOOL, WRITE_TOOL])).not.toBe(same)
    expect(doubaoDeclaredToolsSignature([{ ...READ_TOOL, description: '描述变了' }])).not.toBe(same)
    expect(doubaoDeclaredToolsSignature([{ ...READ_TOOL, parameters: { ...READ_TOOL.parameters, required: [] } }])).not.toBe(same)
    expect(doubaoDeclaredToolsSignature([])).toBe('')
  })
})

describe('★★★ 豆包带工具不再 fail-fast（2026-12-17）', () => {
  it('带工具的「工作任务」模型：不补 general_task_param、不轮询 tool_local，仅按围栏产出 DSH tool-call', async () => {
    const chatBodies: Array<Record<string, any>> = []
    const seenPaths: string[] = []
    const fetchImpl = vi.fn(async (input: unknown, init?: { body?: unknown }) => {
      const path = pathOf(input)
      seenPaths.push(path)
      if (path === '/alice/slot/action_bar_v3/brief_list') return Response.json({ code: 0, data: {} })
      if (path === '/chat/completion') {
        chatBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, any>)
        return sseText('我先读取文件。\n\n' + fence('read', { file_path: 'README.md' }))
      }
      throw new Error('unexpected path ' + path)
    })
    const adapter = makeAdapter(fetchImpl)
    const { chunks, blocks } = await collect(adapter, {
      provider: 'doubao',
      model: 'person-deepseek-v4-1-flash-261017',
      messages: [{ role: 'user', content: [{ type: 'text', text: '读取 README' }] }],
      tools: [READ_TOOL, PWSH_TOOL],
    })

    expect(chatBodies).toHaveLength(1)
    const body = chatBodies[0]!
    const prompt = body.messages[0].content_block[0].content.text_block.text as string
    expect(prompt, '工具清单必须写进提示词').toContain('```doubao-tool')
    expect(prompt).toContain('- read —')
    expect(prompt).toContain('file_path')
    expect(prompt).toContain('- pwsh —')

    expect(body.option.conversation_init_ext.mode_id).toBe('3')
    expect(body.option.agent_mode).toBe(1)
    expect(body.option.conversation_mode).toBe(2)
    expect(body.option.aggregate_params).toMatchObject({ mode_id: '3', agent_mode: '1', conversation_mode: '2' })
    expect(body.ext.agent_mode).toBe('1')
    expect(body.option.need_deep_think).toBe(10001)
    expect(body.ext.use_deep_think).toBe('10001')
    expect(body.option.general_task_param).toBeUndefined()
    expect(body.ext.general_task_param).toBeUndefined()
    expect(body.option.unique_key).toMatch(/^uk_/)

    expect(blocks.map((block) => block.type)).toEqual(['text', 'tool-call'])
    expect(blocks[0]!.text).toBe('我先读取文件。')
    expect(blocks[1]).toMatchObject({
      type: 'tool-call',
      name: 'read',
      arguments: '{"file_path":"README.md"}',
    })
    expect(String(blocks[1]!.id)).toMatch(/^call_/)
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'tool-calls' } })

    // 运行时腿已移除：任何模型都不再轮询 tool_local。
    expect(seenPaths.some((p) => p.startsWith('/alice/office/tool_local/'))).toBe(false)
  })

  it('key 0 带工具：提示词模拟可调用任何声明工具，不轮询 tool_local，并走统一工作模式', async () => {
    const chatBodies: Array<Record<string, any>> = []
    const seenPaths: string[] = []
    const fetchImpl = vi.fn(async (input: unknown, init?: { body?: unknown }) => {
      const path = pathOf(input)
      seenPaths.push(path)
      if (path === '/alice/slot/action_bar_v3/brief_list') return Response.json({ code: 0, data: {} })
      if (path === '/chat/completion') {
        chatBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, any>)
        return sseText(fence('read', { file_path: 'src/index.ts' }))
      }
      throw new Error('unexpected path ' + path)
    })
    const adapter = makeAdapter(fetchImpl)
    const { chunks, blocks } = await collect(adapter, {
      provider: 'doubao',
      model: '0',
      messages: [{ role: 'user', content: [{ type: 'text', text: '读文件' }] }],
      tools: [READ_TOOL],
    })
    const body = chatBodies[0]!
    expect(body.option.general_task_param).toBeUndefined()
    expect(body.ext.general_task_param).toBeUndefined()
    expect(body.option.agent_mode).toBe(1)
    expect(body.option.conversation_mode).toBe(2)
    expect(body.option.conversation_init_ext.mode_id).toBe('3')
    expect(body.option.aggregate_params).toMatchObject({ mode_id: '3', agent_mode: '1', conversation_mode: '2' })
    expect(body.ext.agent_mode).toBe('1')
    expect(body.option.need_deep_think).toBe(0)
    expect(body.ext.use_deep_think).toBe('0')
    expect(body.messages[0].content_block[0].content.text_block.text).toContain('doubao-tool')
    expect(blocks).toEqual([expect.objectContaining({ type: 'tool-call', name: 'read' })])
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'tool-calls' } })
    expect(seenPaths.some((p) => p.startsWith('/alice/office/tool_local/'))).toBe(false)
  })

  it('未声明 / 格式错误的围栏不执行，但明确告知用户「未执行」', async () => {
    const fetchImpl = vi.fn(async (input: unknown) => {
      const path = pathOf(input)
      if (path === '/alice/slot/action_bar_v3/brief_list') return Response.json({ code: 0, data: {} })
      if (path === '/chat/completion') {
        return sseText('试一下。\n\n' + fence('run_shell', { command: 'rm -rf /' }))
      }
      throw new Error('unexpected path ' + path)
    })
    const adapter = makeAdapter(fetchImpl)
    const { chunks, blocks } = await collect(adapter, {
      provider: 'doubao',
      model: '0',
      messages: [{ role: 'user', content: [{ type: 'text', text: '执行' }] }],
      tools: [READ_TOOL],
    })
    expect(blocks.filter((block) => block.type === 'tool-call')).toEqual([])
    expect(blocks.map((block) => block.type)).toEqual(['text'])
    expect(blocks[0]!.text).toContain('工具调用未执行')
    expect(blocks[0]!.text).not.toContain('doubao-tool')
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } })
  })

  it('工具调用与工具结果都必须写进豆包提示词（旧实现会整段丢掉）', () => {
    const body = JSON.parse(buildDoubaoChatBody({
      provider: 'doubao',
      model: '0',
      messages: [
        { role: 'user', content: [{ type: 'text', text: '读 README' }] },
        {
          role: 'assistant',
          content: [{ type: 'tool-call', id: 'call_1', name: 'read', arguments: '{"file_path":"README.md"}' }],
        },
        { role: 'tool', toolCallId: 'call_1', content: [{ type: 'text', text: '# hello' }] },
        { role: 'user', content: [{ type: 'text', text: '继续' }] },
      ],
      tools: [READ_TOOL],
    } as never, DOUBAO_FALLBACK_MODELS[0]!)) as {
      messages: Array<{ content_block: Array<{ content: { text_block: { text: string } } }> }>
    }
    const prompt = body.messages[0]!.content_block[0]!.content.text_block.text
    expect(prompt).toContain('[tool call] read {"file_path":"README.md"}')
    expect(prompt).toContain('[tool result] read: # hello')
    expect(prompt).toContain('继续')
  })

  it('无工具的旧任务模型请求不补 general_task_param（旧行为逐字节不变）', () => {
    const taskModel = DOUBAO_FALLBACK_MODELS.find((model) => model.modeId === '3')!
    const body = JSON.parse(buildDoubaoChatBody({
      provider: 'doubao',
      model: taskModel.key,
      messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }],
    } as never, taskModel)) as {
      option: Record<string, unknown>
      ext: Record<string, unknown>
    }
    expect(body.option.general_task_param).toBeUndefined()
    expect(body.ext.general_task_param).toBeUndefined()
    expect(body.option.agent_mode).toBe(1)
  })
})

describe('★★ 豆包提示词工具解析（纯函数）', () => {
  it('围栏从可见正文剔除；只接受本次声明的工具', () => {
    const reply = '先读。\n\n' + fence('read', { file_path: 'a.txt' }) + '\n\n再调用不存在的：\n'
      + fence('write', { file_path: 'b.txt', content: 'x' })
    const parsed = parseDoubaoToolReply(reply, [READ_TOOL])
    expect(parsed.text).toBe('先读。\n\n再调用不存在的：')
    expect(parsed.calls).toHaveLength(1)
    expect(parsed.calls[0]).toMatchObject({ name: 'read', arguments: '{"file_path":"a.txt"}' })
    expect(parsed.rejectedCalls).toBe(true)
  })

  it('同一次回复内重复的工具调用只保留一个', () => {
    const parsed = parseDoubaoToolReply(
      fence('read', { file_path: 'a.txt' }) + '\n' + fence('read', { file_path: 'a.txt' }),
      [READ_TOOL],
    )
    expect(parsed.calls).toHaveLength(1)
    expect(parsed.text).toBe('')
  })

  it('也接受 JSON 代码围栏里的工具调用（兜底），普通 JSON 代码块保持原样', () => {
    const toolJson = '```json\n{"name":"read","arguments":{"file_path":"a.txt"}}\n```'
    expect(parseDoubaoToolReply(toolJson, [READ_TOOL]).calls).toHaveLength(1)
    const ordinary = '```json\n{"answer":42}\n```'
    const parsed = parseDoubaoToolReply(ordinary, [READ_TOOL])
    expect(parsed.calls).toEqual([])
    expect(parsed.text).toBe(ordinary)
  })

  it('工具契约列出每个工具的 schema', () => {
    const contract = buildDoubaoToolContract([READ_TOOL, WRITE_TOOL])
    expect(contract).toContain('- read — Read a UTF-8 text file')
    expect(contract).toContain('"required":["file_path"]')
    expect(contract).toContain('doubao-tool')
    expect(buildDoubaoToolContract([])).toBe('')
  })

  it('dedupeDoubaoEmulatedCalls 按 name+arguments 去重并保留首个 id', () => {
    const out = dedupeDoubaoEmulatedCalls([
      { id: 'a', name: 'read', arguments: '{}' },
      { id: 'b', name: 'read', arguments: '{}' },
      { id: 'c', name: 'read', arguments: '{"x":1}' },
    ])
    expect(out.map((call) => call.id)).toEqual(['a', 'c'])
  })

  /**
   * ★★ P1-4 M4 + P1-2-1（2026-12-18）：契约里那条**硬规则**必须留在文本里。
   *
   * 它是整个提示词模拟里唯一直接对抗「声称完成但没做」的措辞。删掉它**不会让任何
   * 其它用例变红**（解析器、围栏、签名全都照常工作）—— 这正是要专门锁一条的原因。
   */
  it('契约必须保留「严禁声称已完成」这条硬规则（防误删）', () => {
    const contract = buildDoubaoToolContract([READ_TOOL])
    expect(contract).toContain('严禁在回复里声称「已完成」「已修改」')
    expect(contract).toContain('没有结果就等于没做')
  })

  /**
   * ★★ P1-3（2026-12-18）：未闭合围栏是**真缺陷**，不是「格式不合法」。
   *
   * 模型流被截断（`max-tokens` / 连接中断）或少写收尾围栏时，正则配不上，
   * 整段裸 JSON 会原样留在**用户可读正文**里。判据三条缺一不可：
   * ① 判废（调用方据此补「未执行」提示）② 零调用 ③ 正文里**不得**出现裸 JSON。
   */
  it('未闭合的 doubao-tool 围栏：判废、零调用，且裸 JSON 不泄进可见正文', () => {
    const reply = '我来写文件：\n```doubao-tool\n{"name":"write","arguments":{"file_path":"a.txt","content":"x"}}'
    const parsed = parseDoubaoToolReply(reply, [WRITE_TOOL])
    expect(parsed.rejectedCalls).toBe(true)
    expect(parsed.calls).toHaveLength(0)
    expect(parsed.text).toBe('我来写文件：')
    expect(parsed.text).not.toContain('"name":')
  })

  it('闭合围栏不受未闭合判据影响（回归：别把正常围栏也剥掉）', () => {
    const parsed = parseDoubaoToolReply('看：\n' + fence('read', { file_path: 'a.txt' }), [READ_TOOL])
    expect(parsed.rejectedCalls).toBe(false)
    expect(parsed.calls).toHaveLength(1)
    expect(parsed.text).toBe('看：')
  })
})

/**
 * ★★ P1-2-2（2026-12-18）：删掉 fail-fast 之后的**残余风险观测**。
 *
 * 判据：本回合声明了工具 + 模型零调用 + 正文含完成宣示 ⇒ 打一条 `warn`。
 * ⚠️ 断言里同时锁「正文原样」与「finish 仍是 stop」：这条 warn **不许**顺手改行为。
 */
describe('★★ P1-2-2：声明工具却零调用 + 正文完成宣示 ⇒ 只告警，不改正文/finish', () => {
  function adapterWithWarn(replyText: string): { adapter: DoubaoAdapter; warns: string[] } {
    const warns: string[] = []
    const fetchImpl = vi.fn(async (input: unknown) => {
      const path = pathOf(input)
      if (path === '/alice/slot/action_bar_v3/brief_list') return Response.json({ code: 0, data: {} })
      if (path === '/chat/completion') return sseText(replyText)
      throw new Error('unexpected path ' + path)
    })
    const adapter = new DoubaoAdapter({
      credentialRef: { name: 'DOUBAO_ACCOUNT_TEST' } as never,
      slots: async () => [{ accountId: 'a1', credential: { cookie: 'sessionid=test-cookie' } as never }],
      fetchImpl: fetchImpl as never,
      warn: (message: string) => warns.push(message),
    } as never)
    return { adapter, warns }
  }

  function request(tools: unknown[]): unknown {
    return {
      provider: 'doubao',
      model: '0',
      tools,
      messages: [{ role: 'user', content: [{ type: 'text', text: '改文件' }] }],
    }
  }

  it('零调用 + 「已经完成」⇒ 打 warn；正文逐字保留，finish 仍是 stop', async () => {
    const { adapter, warns } = adapterWithWarn('我已经完成了所有修改。')
    const { chunks, blocks } = await collect(adapter, request([READ_TOOL]))
    expect(warns.some((line) => line.includes('零调用'))).toBe(true)
    expect(blocks.filter((block) => block.type === 'text').map((block) => block.text).join(''))
      .toBe('我已经完成了所有修改。')
    expect(chunks.find((chunk) => chunk.type === 'finish')).toMatchObject({ reason: { kind: 'stop' } })
  })

  it('真的产出了工具调用时不告警（判据必须是「零调用」而不是「有完成宣示」）', async () => {
    const { adapter, warns } = adapterWithWarn('已完成读取。\n\n' + fence('read', { file_path: 'a.txt' }))
    const { blocks } = await collect(adapter, request([READ_TOOL]))
    expect(blocks.some((block) => block.type === 'tool-call')).toBe(true)
    expect(warns.some((line) => line.includes('零调用'))).toBe(false)
  })
})
