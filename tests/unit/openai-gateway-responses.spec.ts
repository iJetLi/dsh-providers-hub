import { describe, expect, it } from 'vitest'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { OpenAiGatewayError } from '../../src/openai-gateway/messages.js'
import {
  collectResponsesResult,
  flatNamespaceToolName,
  responsesMaxOutputTokens,
  responsesNamespaceToolMap,
  responsesReasoningEffort,
  toResponsesGenerateOptions,
  toResponsesSse,
  type OpenAiResponsesRequest,
} from '../../src/openai-gateway/responses.js'

/** 请求转换用例里的假附件服务（与 `images.ts` 的注入形态一致）。 */
const bridge = {
  saveImage: async ({ data, mediaType }: { data: Uint8Array; mediaType: string }) => ({
    attachmentId: `sha256:${mediaType}:${data.length}`,
    mediaType,
  }),
}

const PNG = 'data:image/png;base64,iVBORw0KGgo='

function abort(): AbortSignal {
  return new AbortController().signal
}

async function* chunks(values: StreamChunk[]): AsyncIterable<StreamChunk> {
  yield* values
}

/** 把 SSE 文本解析成 `{ event, data }`，便于按协议断言而不是匹配字符串。 */
async function readSse(
  stream: AsyncIterable<StreamChunk>,
  request: OpenAiResponsesRequest = {},
  suggest?: (message: string) => string | undefined,
): Promise<Array<{ event: string; data: Record<string, any> }>> {
  const events: Array<{ event: string; data: Record<string, any> }> = []
  for await (const raw of toResponsesSse(stream, 'resp_test', 'qoder/qfmodel', request, suggest)) {
    const lines = raw.split('\n')
    const event = lines.find(line => line.startsWith('event: '))!.slice('event: '.length)
    const data = JSON.parse(lines.find(line => line.startsWith('data: '))!.slice('data: '.length))
    events.push({ event, data })
  }
  return events
}

describe('Responses API 请求转换', () => {
  it('input 字符串 + instructions：instructions 变成 system 消息，input 变成 user 消息', async () => {
    const options = await toResponsesGenerateOptions({
      model: 'qoder/qfmodel',
      instructions: '你是助手',
      input: '你好',
    }, abort())
    expect(options.provider).toBe('qoder')
    expect(options.model).toBe('qfmodel')
    expect(options.messages).toHaveLength(2)
    expect(options.messages[0].role).toBe('system')
    expect(options.messages[0].content).toEqual([{ type: 'text', text: '你是助手' }])
    expect(options.messages[1].role).toBe('user')
    expect(options.messages[1].content).toEqual([{ type: 'text', text: '你好' }])
  })

  it('input 数组：文本 / 图片 / 工具调用 / 工具结果 / 推理项各归其位', async () => {
    const options = await toResponsesGenerateOptions({
      model: 'qoder/qfmodel',
      input: [
        { type: 'message', role: 'user', content: [
          { type: 'input_text', text: '看图' },
          { type: 'input_image', image_url: PNG },
        ] },
        { type: 'reasoning', id: 'rs_1', encrypted_content: 'xxx' },
        { type: 'function_call', id: 'fc_1', call_id: 'call-1', name: 'read', arguments: '{"path":"a"}' },
        { type: 'function_call_output', call_id: 'call-1', output: 'file content' },
      ],
    }, abort(), undefined, undefined, { bridge })

    // 图片经附件服务落成 ImageBlock（与 Chat 路径同一份实现）。
    expect(options.messages[0].content[1]).toMatchObject({ type: 'image' })
    // 推理项**刻意丢弃**：网关拿不到可回放的等价物。
    expect(options.messages.some(message => JSON.stringify(message.content).includes('encrypted'))).toBe(false)
    expect(options.messages[1].content).toContainEqual(expect.objectContaining({
      type: 'tool-call', id: 'call-1', name: 'read', arguments: '{"path":"a"}',
    }))
    expect(options.messages[2]).toMatchObject({
      role: 'tool', toolCallId: 'call-1', source: { kind: 'tool', callId: 'call-1' },
      content: [{ type: 'text', text: 'file content' }],
    })
  })

  // ⚠️⚠️ **真实缺陷回归**（2026-10-04，用户报障）：「codex 里用 trae 出现
  // tool 消息的内容不能包含图片」。Codex 的 `view_image` 把读到的图直接放进
  // `function_call_output.output`（`[{type:'input_image',image_url:'data:…'}]`），
  // 而网关原先对工具结果只走 `textFromContent` —— 它对图片**一律抛错** ⇒
  // 一让模型看图整轮就 400，且坏报文落进历史被每次重放，换 provider 才能恢复。
  //
  // 图片必须保留在工具结果消息中。
  // 静默压成文本/丢掉同样是缺陷（用户以为模型看到了图）。
  it('工具结果的 output 带图时保留图片块', async () => {
    const saved: string[] = []
    const imageBridge = {
      saveImage: async ({ data, mediaType }: { data: Uint8Array; mediaType: string }) => {
        saved.push(mediaType)
        return { attachmentId: `sha256:${mediaType}:${data.length}`, mediaType }
      },
    }
    const options = await toResponsesGenerateOptions({
      model: 'trae/deepseek-v4.1-flash',
      input: [
        { type: 'function_call', id: 'fc_1', call_id: 'call-1', name: 'view_image', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call-1', output: [
          { type: 'input_image', image_url: PNG, detail: 'high' },
        ] },
      ],
    }, abort(), undefined, undefined, { bridge: imageBridge })

    const results = options.messages.filter(message => message.role === 'tool')
    expect(results).toHaveLength(1)
    expect(results[0].content.map(block => block.type)).toEqual(['image'])
    expect(results[0].content[0]).toMatchObject({ type: 'image' })
    // 图片真的经附件服务落盘了（不是凭空造一个块）。
    expect(saved).toEqual(['image/png'])
  })

  it('★ 工具结果 output 为「文字 + 图」时两类块都在且顺序保持', async () => {
    const options = await toResponsesGenerateOptions({
      model: 'trae/deepseek-v4.1-flash',
      input: [
        { type: 'function_call', id: 'fc_1', call_id: 'call-1', name: 'view_image', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call-1', output: [
          { type: 'input_text', text: '截图如下' },
          { type: 'input_image', image_url: PNG },
        ] },
      ],
    }, abort(), undefined, undefined, { bridge })

    const results = options.messages.filter(message => message.role === 'tool')
    expect(results[0].content.map(block => block.type)).toEqual(['text', 'image'])
    expect(results[0].content[0]).toMatchObject({ type: 'text', text: '截图如下' })
  })

  it('★ 连续的 assistant 项合并成一条消息（否则每个用过工具的会话都会给上游留下两条连续 assistant）', async () => {
    const options = await toResponsesGenerateOptions({
      model: 'qoder/qfmodel',
      input: [
        { type: 'message', role: 'user', content: '开始' },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '我看看' }] },
        { type: 'function_call', call_id: 'call-1', name: 'read', arguments: '{}' },
      ],
    }, abort())

    expect(options.messages).toHaveLength(2)
    expect(options.messages[1].role).toBe('assistant')
    expect(options.messages[1].content).toEqual([
      { type: 'text', text: '我看看' },
      expect.objectContaining({ type: 'tool-call', id: 'call-1' }),
    ])
  })

  it('工具定义：扁平（Responses）与嵌套（Chat）两种形状都认，转成 DSH 的 ToolSchema', async () => {
    const flat = await toResponsesGenerateOptions({
      model: 'qoder/qfmodel',
      input: 'hi',
      tools: [{ type: 'function', name: 'read', description: '读文件', parameters: { type: 'object' } }],
    }, abort())
    expect(flat.tools).toEqual([{ name: 'read', description: '读文件', parameters: { type: 'object' } }])

    const nested = await toResponsesGenerateOptions({
      model: 'qoder/qfmodel',
      input: 'hi',
      tools: [{ type: 'function', function: { name: 'read', parameters: {} } }],
    }, abort())
    expect(nested.tools).toEqual([{ name: 'read', description: '', parameters: {} }])
  })

  it('max_output_tokens 与 reasoning.effort 透传；档位归一化的三态不被抵消', async () => {
    const options = await toResponsesGenerateOptions({
      model: 'qoder/qfmodel',
      input: 'hi',
      max_output_tokens: 1234,
      reasoning: { effort: 'high' },
    }, abort(), 'high')
    expect(options.maxTokens).toBe(1234)
    expect(options.reasoningEffort).toBe('high')

    // `null` = 明确不下发（模型未声明思考档位）：不得让请求体里的 effort 复活。
    const suppressed = await toResponsesGenerateOptions({
      model: 'qoder/qfmodel',
      input: 'hi',
      reasoning: { effort: 'high' },
    }, abort(), null)
    expect('reasoningEffort' in suppressed).toBe(false)

    expect(responsesReasoningEffort({ reasoning: { effort: 'low' } })).toBe('low')
    expect(responsesReasoningEffort({})).toBeUndefined()
    expect(responsesMaxOutputTokens({ max_output_tokens: 12 })).toBe(12)
    // SDK 常把「未设置」序列化成 null：按没给处理，而不是回 400。
    expect(responsesMaxOutputTokens({ max_output_tokens: null })).toBeUndefined()
  })

  it('★ 语义会变的字段必须明确报错，不静默忽略', async () => {
    const cases: Array<[string, OpenAiResponsesRequest]> = [
      ['previous_response_id', { model: 'qoder/qfmodel', input: 'hi', previous_response_id: 'resp_1' }],
      ['background', { model: 'qoder/qfmodel', input: 'hi', background: true }],
      ['text.format', { model: 'qoder/qfmodel', input: 'hi', text: { format: { type: 'json_schema' } } }],
      // ⚠️ 漏写 `type` 的结构化输出请求：响应固定回 `text:{format:{type:'text'}}`，
      // 静默放行等于骗客户端说「拿到的是纯文本」，用户会拿到不合规的 JSON 而不知情。
      ['text.format 缺 type', { model: 'qoder/qfmodel', input: 'hi', text: { format: { name: 'x', schema: { type: 'object' } } } }],
      ['top_p', { model: 'qoder/qfmodel', input: 'hi', top_p: 0.5 }],
      ['item_reference', { model: 'qoder/qfmodel', input: [{ type: 'item_reference', id: 'msg_1' }] }],
      ['file_id 图片', { model: 'qoder/qfmodel', input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', file_id: 'file-1' }] }] }],
      ['tool_choice required', { model: 'qoder/qfmodel', input: 'hi', tool_choice: 'required' }],
      ['input 为空', { model: 'qoder/qfmodel', input: [] }],
      ['temperature 非数字', { model: 'qoder/qfmodel', input: 'hi', temperature: 'hot' }],
    ]
    for (const [name, body] of cases) {
      await expect(toResponsesGenerateOptions(body, abort()), name).rejects.toThrow(OpenAiGatewayError)
    }
    // top_p: 1 是默认值，等价于不设置 ⇒ 必须放行（否则常见客户端一律 400）。
    await expect(toResponsesGenerateOptions({ model: 'qoder/qfmodel', input: 'hi', top_p: 1 }, abort())).resolves.toBeTruthy()
    // text.format 'text' 是默认值，同样放行。
    await expect(toResponsesGenerateOptions({
      model: 'qoder/qfmodel', input: 'hi', text: { format: { type: 'text' }, verbosity: 'low' },
    }, abort())).resolves.toBeTruthy()
  })

  /**
   * Codex 0.142+ 的工具声明形状（**真实报障，2026-10-03**）。
   *
   * 报障原文：`tool type namespace is not supported（网关只提供 function 工具）`
   * —— 代价是**整轮对话不可用**，而 namespace 只是**分组容器**，里面的 function
   * 完全可以表达给模型。故这里锁死「摊平 + 响应侧还原 + 表达不了的丢弃」三条。
   */
  it('★ namespace 工具必须摊平（不是报错）：子工具以 <namespace>__<child> 声明给上游', async () => {
    const dropped: string[] = []
    const options = await toResponsesGenerateOptions({
      model: 'qoder/qfmodel',
      input: 'hi',
      tools: [
        { type: 'function', name: 'plain_tool', parameters: {} },
        {
          type: 'namespace',
          name: 'mcp__files__',
          description: '文件相关',
          tools: [
            { type: 'function', name: 'read', description: '读文件', parameters: { type: 'object' } },
            { type: 'function', name: 'write', parameters: {} },
            // `defer_loading`（延迟加载，本应由 tool_search 搜出来）：那套机制我们
            // 表达不了，**照样摊平**给模型 —— 否则工具等于凭空消失。
            { type: 'function', name: 'deferred', parameters: {}, defer_loading: true },
            // namespace 里的非 function 子工具（如 custom）无法表达 ⇒ 丢弃 + 上报。
            { type: 'custom', name: 'apply_patch' },
          ],
        },
      ],
    }, abort(), undefined, undefined, {}, (tool) => dropped.push(`${tool.type}/${tool.name}`))

    expect(options.tools?.map(tool => tool.name)).toEqual([
      'plain_tool',
      'mcp__files____read',
      'mcp__files____write',
      'mcp__files____deferred',
    ])
    expect(options.tools?.[1]).toEqual({
      name: 'mcp__files____read', description: '读文件', parameters: { type: 'object' },
    })
    expect(dropped).toEqual(['custom/apply_patch'])
  })

  it('★ 顶层无法表达的工具类型：丢弃 + 上报，绝不 400（否则 Codex 整轮失败）', async () => {
    const dropped: string[] = []
    const options = await toResponsesGenerateOptions({
      model: 'qoder/qfmodel',
      input: 'hi',
      tools: [
        { type: 'tool_search' },
        { type: 'custom', name: 'apply_patch', format: { type: 'grammar' } },
        { type: 'web_search' },
        { type: 'function', name: 'shell', parameters: {} },
      ],
    }, abort(), undefined, undefined, {}, (tool) => dropped.push(tool.type))
    expect(options.tools?.map(tool => tool.name)).toEqual(['shell'])
    expect(dropped).toEqual(['tool_search', 'custom', 'web_search'])
  })

  it('tool_choice 为 namespace 时降级成 auto（而不是让整轮 400）', async () => {
    const options = await toResponsesGenerateOptions({
      model: 'qoder/qfmodel',
      input: 'hi',
      tool_choice: { type: 'namespace', name: 'mcp__files__' },
      tools: [{ type: 'namespace', name: 'mcp__files__', tools: [{ type: 'function', name: 'read', parameters: {} }] }],
    }, abort())
    // DSH 只认 auto/none：降级后模型仍能从已摊平的工具里挑（cc-switch / sub2api 同款）。
    expect(options.tools?.map(tool => tool.name)).toEqual(['mcp__files____read'])
  })

  it('扁平名确定性：两侧各自算也一致，超 64 字符时截断且不碰撞', () => {
    expect(flatNamespaceToolName('mcp__files__', 'read')).toBe('mcp__files____read')
    // 请求侧摊平与响应侧还原是两次独立计算，必须逐字符一致。
    const map = responsesNamespaceToolMap({
      tools: [{
        type: 'namespace',
        name: 'mcp__files__',
        tools: [{ type: 'function', name: 'read', parameters: {} }],
      }],
    })
    expect(map.get(flatNamespaceToolName('mcp__files__', 'read'))).toEqual({
      namespace: 'mcp__files__', name: 'read',
    })

    const longA = 'a'.repeat(80)
    const longB = `${'a'.repeat(79)}b`
    const flatA = flatNamespaceToolName('ns', longA)
    const flatB = flatNamespaceToolName('ns', longB)
    expect(flatA.length).toBeLessThanOrEqual(64)
    expect(flatB.length).toBeLessThanOrEqual(64)
    // 纯截断会让这两个长名字撞在一起 —— 8 位哈希后缀就是为了防这个。
    expect(flatA).not.toBe(flatB)
  })

  // ⚠️ 下面三条锁的是「工具名清洗口径必须三处一致」这个不变式。修复前摊平侧用
  // `String(child.name ?? '')`（不 trim）、还原表 trim、历史回放两者都不管 —— 三套口径
  // 两两不等，症状是模型调通了、客户端却收到一个自己没声明过的工具名。
  it('★ 工具名带首尾空白时：摊平 / 还原表 / 历史回放三处必须逐字符一致', async () => {
    const tools = [{
      type: 'namespace', name: 'mcp__files__',
      tools: [{ type: 'function', name: ' read ', parameters: {} }],
    }]
    const options = await toResponsesGenerateOptions({ model: 'qoder/qfmodel', input: 'hi', tools }, abort())
    const flat = options.tools?.map(tool => tool.name)
    // 发给上游的名字是 trim 后的（与客户端声明的语义一致）
    expect(flat).toEqual(['mcp__files____read'])
    // 还原表的键必须就是那个**实际发出去**的名字，否则响应侧永远配不上
    expect([...responsesNamespaceToolMap({ tools }).keys()]).toEqual(flat)
    // 历史回放也要换回同一个扁平名
    const replay = await toResponsesGenerateOptions({
      model: 'qoder/qfmodel',
      input: [{ type: 'function_call', call_id: 'c1', name: ' read ', namespace: 'mcp__files__', arguments: '{}' }],
    }, abort())
    expect(replay.messages[0].content).toContainEqual(expect.objectContaining({
      type: 'tool-call', name: flat![0],
    }))
  })

  it('★ 子工具名为空时不得凭空造出 `ns____` 幽灵工具（还原表永远配不上它）', async () => {
    const dropped: Array<{ type: string; name?: string }> = []
    const options = await toResponsesGenerateOptions({
      model: 'qoder/qfmodel',
      input: 'hi',
      tools: [{
        type: 'namespace', name: 'mcp__files__',
        tools: [{ type: 'function', name: '', parameters: {} }, { type: 'function', name: '  ', parameters: {} }],
      }],
    }, abort(), undefined, undefined, {}, tool => dropped.push(tool))
    // 空名与纯空白名都表达不了工具 —— 丢弃，且**一个都不能发出去**
    expect(options.tools).toEqual([])
    expect(dropped).toEqual([{ type: 'function', name: undefined }, { type: 'function', name: undefined }])
    expect(JSON.stringify(options.messages)).not.toContain('mcp__files____')
  })

  it('★ 顶层工具与摊平名撞车时先来先到，且被丢弃的那个不得进还原表（否则静默误路由）', async () => {
    const tools = [
      // 顶层普通工具**故意**取 namespace 摊平后会得到的那个名字
      { type: 'function', name: 'mcp__files____read', parameters: {} },
      { type: 'namespace', name: 'mcp__files__', tools: [{ type: 'function', name: 'read', parameters: {} }] },
    ]
    const options = await toResponsesGenerateOptions({ model: 'qoder/qfmodel', input: 'hi', tools }, abort())
    expect(options.tools?.map(tool => tool.name)).toEqual(['mcp__files____read'])
    // ⚠️ 若还原表仍把 `mcp__files____read` 映射回 `{namespace:'mcp__files__'}`，
    // 上游对**那个顶层工具**的调用就会被报成 namespace 里的另一个工具。
    expect(responsesNamespaceToolMap({ tools }).has('mcp__files____read')).toBe(false)
  })

  it('★ 反向验证：还原表对「请求里没发出去的工具」一律为空', async () => {
    // 只声明 namespace 里的非 function 子工具 —— 全被丢弃，还原表必须为空
    const tools = [{ type: 'namespace', name: 'mcp__files__', tools: [{ type: 'custom', name: 'apply_patch' }] }]
    const options = await toResponsesGenerateOptions({ model: 'qoder/qfmodel', input: 'hi', tools }, abort())
    expect(options.tools).toEqual([])
    expect(responsesNamespaceToolMap({ tools }).size).toBe(0)
  })

  it('历史里带 namespace 的 function_call 必须换回扁平名（否则上游认为调了个没见过的工具）', async () => {
    const options = await toResponsesGenerateOptions({
      model: 'qoder/qfmodel',
      input: [
        { type: 'message', role: 'user', content: '读一下' },
        { type: 'function_call', call_id: 'call-1', name: 'read', namespace: 'mcp__files__', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call-1', output: '内容' },
      ],
    }, abort())
    expect(options.messages[1].content).toContainEqual(expect.objectContaining({
      type: 'tool-call', id: 'call-1', name: 'mcp__files____read',
    }))
  })

  // ⚠️⚠️ **真实缺陷回归**（Gitee issue IKLRIK）：历史里一条 `name: ""` 的
  // `function_call` 让 `/v1/responses` 直接 400（`function_call requires call_id,
  // name and string arguments`，实测 21ms），而把同一个字段换成 `name: "Bash"`
  // 就是 200。坏块一旦落进客户端会话就被每轮原样重放 ⇒ **该会话永久不可用**。
  // 下游（`resolveToolPairing`）对同一份数据是「剔除并继续」，网关必须同取舍。
  describe('★ 空名 function_call 是剔除而不是 400（Issue IKLRIK）', () => {
    it('name 为空串：剔除该调用与配对的 function_call_output，请求不再 400', async () => {
      const options = await toResponsesGenerateOptions({
        model: 'hub/hub-deepseek-v4.1-flash',
        input: [
          { type: 'message', role: 'user', content: 'ping' },
          { type: 'function_call', call_id: 'rs_bad', name: '', arguments: '{"command":"ls"}' },
          { type: 'function_call_output', call_id: 'rs_bad', output: 'No such tool available: ' },
        ],
        tools: [{ type: 'function', name: 'Bash', description: 'run a command', parameters: {} }],
      }, abort())

      expect(options.messages[0].role).toBe('user')
      const blocks = options.messages.flatMap(message => message.content ?? [])
      // 坏调用被剔除。
      expect(blocks.filter(block => block.type === 'tool-call')).toHaveLength(0)
      // ⚠️ 配对的工具结果**必须一并**剔除：留下孤儿结果上游照样拒（两侧都管同因）。
      expect(options.messages.filter(message => message.role === 'tool')).toHaveLength(0)
    })

    it('同批的其它调用及其结果不受影响（按条剔除，不是整批）', async () => {
      const options = await toResponsesGenerateOptions({
        model: 'hub/hub-deepseek-v4.1-flash',
        input: [
          { type: 'message', role: 'user', content: 'ping' },
          { type: 'function_call', call_id: 'rs_bad', name: '', arguments: '{}' },
          { type: 'function_call', call_id: 'rs_ok', name: 'Bash', arguments: '{"command":"ls"}' },
          { type: 'function_call_output', call_id: 'rs_bad', output: 'No such tool available: ' },
          { type: 'function_call_output', call_id: 'rs_ok', output: 'file list' },
        ],
      }, abort())

      const blocks = options.messages.flatMap(message => message.content ?? [])
      expect(blocks.filter(block => block.type === 'tool-call')).toEqual([
        { type: 'tool-call', id: 'rs_ok', name: 'Bash', arguments: '{"command":"ls"}' },
      ])
      // 好调用的结果**不能**被连带剔掉。
      expect(options.messages.filter(message => message.role === 'tool').map(message => message.toolCallId))
        .toEqual(['rs_ok'])
    })

    it('全空白名同样剔除（判据是 trim 后非空，与适配器共享同一份）', async () => {
      const options = await toResponsesGenerateOptions({
        model: 'hub/hub-deepseek-v4.1-flash',
        input: [
          { type: 'message', role: 'user', content: 'ping' },
          { type: 'function_call', call_id: 'rs_blank', name: '  ', arguments: '{}' },
          { type: 'function_call_output', call_id: 'rs_blank', output: 'nope' },
        ],
      }, abort())
      expect(JSON.stringify(options.messages)).not.toContain('rs_blank')
    })

    // ⚠️ 反向边界：**只放宽「名字」这一格**。名字**可用**却没有 `call_id` 仍是
    // 真·形状错误（无从配对），必须照旧 400 —— 否则这条用例会退化成「什么都放过」
    // 的空断言，而这正是本 issue 要求「不要一刀切放宽」的地方。
    it('名字可用但 call_id 缺失仍然报错（放宽的只有 name 这一格）', async () => {
      await expect(toResponsesGenerateOptions({
        model: 'hub/hub-deepseek-v4.1-flash',
        input: [
          { type: 'message', role: 'user', content: 'ping' },
          { type: 'function_call', name: 'Bash', arguments: '{}' },
        ],
      }, abort())).rejects.toThrow(/requires call_id, name and string arguments/)
    })

    // ⚠️ **两处都坏时的方向是刻意的**（判断顺序本身有语义）：`name` 与 `call_id`
    // **同时**不可用时取「剔除」而不是 400。理由是名字不可用的调用本就无法回放，
    // 而它正是本 issue 里让会话报废的那条数据 —— 对它的方向必须取「不 400」。
    it('name 与 call_id 同时缺失时取剔除（不 400）：这正是会报废会话的那条数据', async () => {
      const options = await toResponsesGenerateOptions({
        model: 'hub/hub-deepseek-v4.1-flash',
        input: [
          { type: 'message', role: 'user', content: 'ping' },
          { type: 'function_call', name: '', arguments: '{}' },
        ],
      }, abort())
      expect(options.messages).toHaveLength(1)
      expect(options.messages[0].role).toBe('user')
    })

    it('名字可用但 arguments 不是字符串仍然报错', async () => {
      await expect(toResponsesGenerateOptions({
        model: 'hub/hub-deepseek-v4.1-flash',
        input: [
          { type: 'message', role: 'user', content: 'ping' },
          { type: 'function_call', call_id: 'rs_1', name: 'Bash', arguments: { command: 'ls' } },
        ],
      }, abort())).rejects.toThrow(/requires call_id, name and string arguments/)
    })

    // ⚠️ 剔除到最后一条不剩时，必须报**原有的**「没有可用消息」错误，
    // 而不是静默发一个空 messages 数组给上游。
    it('坏块是唯一内容时仍明确报错（不是静默发空历史）', async () => {
      await expect(toResponsesGenerateOptions({
        model: 'hub/hub-deepseek-v4.1-flash',
        input: [
          { type: 'function_call', call_id: 'rs_bad', name: '', arguments: '{}' },
        ],
      }, abort())).rejects.toThrow(/no usable message/)
    })
  })

  // ⚠️⚠️ **真实缺陷回归**（Issue IKLRSH）：Codex 桌面端内置的 goal 扩展会往历史里
  // 注入一条 `function_call_output`，它**没有 `call_id`** —— 因为它不是模型工具调用
  // 的回执，而是客户端自己塞进上下文的「当前目标」附加文本（Codex 侧标记为
  // `additional_context_tool_output`，字段只有 `id` / `name` / `namespace` / `output`）。
  // 该条目被客户端**每轮原样重放** ⇒ 网关原先直接回 400
  // （`function_call_output requires call_id`）⇒ **整条 Codex 会话永久不可用**
  // （实测同一会话连续两次调用均 400，且报的是「请求错误」而非可自愈的形态）。
  //
  // 处置方向与 `name: ""` 那条同源：下游（`resolveToolPairing`）对这类坏数据是
  // 「剔除并继续」，网关是最后一道防线 ⇒ 必须同取「剔除」，不取「400」。
  describe('★ 缺 call_id 的 function_call_output 是剔除而不是 400（Issue IKLRSH）', () => {
    // ⚠️ 形状取自**真机抓包**（Codex 桌面端 26.1218 的 rollout 日志），
    // 不是自造：真实条目的 `id` 是 `fco_…` 形态（与 `fc_…` 的 function_call 不同），
    // 且带 `namespace`。自造形状会漏掉「字段名恰好落在某条既有判据上」的巧合。
    const goalObjectiveItem = {
      type: 'function_call_output',
      id: 'fco_01a2a5dc-1260-7373-9946-4d0791a1f33b',
      name: 'goal_objective',
      namespace: 'agent',
      output: '把主菜单改造成手游化布局（底栏导航 + 中间关卡挑战选择）',
    }

    it('客户端注入的目标条目被剔除，请求不再 400', async () => {
      const options = await toResponsesGenerateOptions({
        model: 'minimax/MiniMax-M3.1-Flash',
        input: [
          { type: 'message', role: 'user', content: '继续任务' },
          goalObjectiveItem,
        ],
      }, abort())

      expect(options.messages).toHaveLength(1)
      expect(options.messages[0].role).toBe('user')
      // 剔除后不得残留任何工具结果（孤儿结果上游照样拒）。
      expect(options.messages.filter(message => message.role === 'tool')).toHaveLength(0)
      // ⚠️ 只断言条数/role 不够（对抗补测 X2）：若把目标文本并进上一条 user 的
      // content，条数仍是 1、role 仍是 user，模型却照样看得到它 ——
      // 探针实测这种变异下原断言仍全绿。必须直接断言目标文本不在任何消息内容里。
      expect(JSON.stringify(options.messages)).not.toContain(goalObjectiveItem.output)
    })

    it('剔除**按条**进行：同批其它工具调用与结果不受影响', async () => {
      const options = await toResponsesGenerateOptions({
        model: 'minimax/MiniMax-M3.1-Flash',
        input: [
          { type: 'message', role: 'user', content: '继续任务' },
          goalObjectiveItem,
          { type: 'function_call', call_id: 'call_ok', name: 'read', arguments: '{}' },
          { type: 'function_call_output', call_id: 'call_ok', output: 'file content' },
        ],
      }, abort())

      const blocks = options.messages.flatMap(message => message.content ?? [])
      expect(blocks.filter(block => block.type === 'tool-call')).toEqual([
        { type: 'tool-call', id: 'call_ok', name: 'read', arguments: '{}' },
      ])
      // 好调用的回执**不能**被连带剔掉。
      expect(options.messages.filter(message => message.role === 'tool').map(message => message.toolCallId))
        .toEqual(['call_ok'])
    })

    it('带 call_id 的结果仍受配对约束（该 id 因坏调用失去配对时一并剔除）', async () => {
      const options = await toResponsesGenerateOptions({
        model: 'minimax/MiniMax-M3.1-Flash',
        input: [
          { type: 'message', role: 'user', content: '继续任务' },
          { type: 'function_call', call_id: 'rs_bad', name: '', arguments: '{}' },
          { type: 'function_call_output', call_id: 'rs_bad', output: 'nope' },
        ],
      }, abort())

      expect(options.messages.filter(message => message.role === 'tool')).toHaveLength(0)
    })

    // ⚠️ **反向边界**：本次只放宽「缺 call_id」这一格。若某天把它放宽成
    // 「凡是 function_call_output 都放过」，本例会红 —— 它守着「带 call_id 的
    // 结果**仍**要经过配对校验」这条线。
    it('带 call_id 但无任何调用引用的结果仍照常保留（既有行为，本次不收紧）', async () => {
      const options = await toResponsesGenerateOptions({
        model: 'minimax/MiniMax-M3.1-Flash',
        input: [
          { type: 'message', role: 'user', content: '继续任务' },
          { type: 'function_call_output', call_id: 'call_unpaired', output: 'kept' },
        ],
      }, abort())

      expect(options.messages.filter(message => message.role === 'tool').map(message => message.toolCallId))
        .toEqual(['call_unpaired'])
    })

    // ⚠️ 对抗补测（X1）：上面 5 条共用同一条真机形状（带 id / name / namespace）。
    // 若判据被特化成「只剔 goal_objective 这条」，别的缺失形状就漏网。
    // 这里补**只有 type + output** 的最小缺失形状（无 id / name / namespace）：
    // 它同样没有 call_id，必须一并剔除。
    it('第二种缺失形状：只有 type + output（无 id/name/namespace）同样剔除', async () => {
      const options = await toResponsesGenerateOptions({
        model: 'minimax/MiniMax-M3.1-Flash',
        input: [
          { type: 'message', role: 'user', content: '继续任务' },
          { type: 'function_call_output', output: '无 id 的孤儿结果文本' },
        ],
      }, abort())

      expect(options.messages).toHaveLength(1)
      expect(options.messages[0].role).toBe('user')
      expect(options.messages.filter(message => message.role === 'tool')).toHaveLength(0)
      expect(JSON.stringify(options.messages)).not.toContain('无 id 的孤儿结果文本')
    })

    // ⚠️ 对抗补测（M10c）：把 `if (callId === undefined) continue` 写成
    // `if (raw.call_id === undefined) continue` 也能全绿 —— 空串 / null / 数字 /
    // false / 对象 / 数组 会绕过 `nonEmptyString` 的判据，变成 toolCallId 为
    // undefined（或被强转）的 tool 消息。判据必须落在**归一化结果**上：
    // 只有非空字符串才算 id，其余一律剔除。
    const badCallIds: Array<[string, unknown]> = [
      ['空串', ''],
      ['null', null],
      ['数字', 123],
      ['false', false],
      ['对象', { id: 'x' }],
      ['数组', []],
    ]
    it.each(badCallIds)('call_id 为 %s 的 function_call_output 也被剔除（只有非空字符串才算 id）',
      async (_label, callId) => {
        const options = await toResponsesGenerateOptions({
          model: 'minimax/MiniMax-M3.1-Flash',
          input: [
            { type: 'message', role: 'user', content: '继续任务' },
            { type: 'function_call_output', call_id: callId, output: 'nope' },
          ],
        }, abort())

        expect(options.messages).toHaveLength(1)
        expect(options.messages[0].role).toBe('user')
        expect(options.messages.filter(message => message.role === 'tool')).toHaveLength(0)
      })

    // ⚠️ 对抗补测（M10b）：把判据改成 `callId.trim() === ''` 也全绿，但那会**改变**
    // 既有行为 —— `nonEmptyString` 不 trim，纯空白 `call_id` 在改前改后都是
    // 「有效 id」（只是配对不上任何调用，按既有「孤儿结果仍保留」规则照常保留）。
    // 本 PR 只放宽「缺 call_id」这一格，**不改**空白 id 的现状 ⇒ 用用例锁死它。
    it('call_id 为纯空白仍是有效 id：按既有「孤儿结果保留」规则保留（不改现状）', async () => {
      const options = await toResponsesGenerateOptions({
        model: 'minimax/MiniMax-M3.1-Flash',
        input: [
          { type: 'message', role: 'user', content: '继续任务' },
          { type: 'function_call_output', call_id: '   ', output: 'kept' },
        ],
      }, abort())

      const tools = options.messages.filter(message => message.role === 'tool')
      expect(tools).toHaveLength(1)
      expect(tools[0].toolCallId).toBe('   ')
      expect(tools[0].content).toEqual([{ type: 'text', text: 'kept' }])
    })

    // ⚠️ 剔除到最后一条不剩时，必须报**原有的**「没有可用消息」错误，
    // 而不是静默发一个空 messages 数组给上游。
    it('目标条目是唯一内容时仍明确报错（不是静默发空历史）', async () => {
      await expect(toResponsesGenerateOptions({
        model: 'minimax/MiniMax-M3.1-Flash',
        input: [goalObjectiveItem],
      }, abort())).rejects.toThrow(/no usable message/)
    })
  })

  // ⚠️⚠️ **真实缺陷回归**（Issue IKLRTX）：Codex 在 `view_image` 的工具结果之后会
  // 注入一条 `developer` 消息（`<image_resize_notice>`，内容是「图片被缩放到多少
  // 像素」的提示）。它**恰好落在工具调用与其结果之间** ⇒ 网关把 `developer` 转成
  // system 消息后，wire 上出现「未配对的 tool-call → system → 它的结果」⇒
  // 腾讯系上游直接回 **400 / 11148**（`displayMsg.zh`=「工具记录不完整，请新建任务」，
  // 英文 `tool calls and tool results do not match`），Codex 侧显示为
  // 「stream disconnected before completion」。
  //
  // ⚠️ **报错文案在骗人**：实测同一份失败会话里 `function_call` 与
  // `function_call_output` 数量相等、无孤儿、无重复 id ⇒ 配对根本没坏。
  //
  // ⚠️ **判据是「有没有未配对的 tool-call 悬在前面」**（真机单变量对照）：
  // `call → system → result` 触发；`call → result → assistant → system` 不触发；
  // `call → assistant → system`（调用未配对）触发；同位置改挂 `user` 不触发；
  // 同位置同角色只换普通文本内容**仍触发** ⇒ 与文案、与 notice 内容都无关。
  describe('★ system/developer 不得插在未配对的 tool-call 与其结果之间（Issue IKLRTX）', () => {
    /** 真机形态：Codex 注入的「图片被缩放」提示（developer 角色）。 */
    const resizeNotice = {
      type: 'message',
      role: 'developer',
      content: '<image_resize_notice>\nImage 1 of 1 in the preceding tool output was resized from 1179x2556 to 945x2048 pixels.\n</image_resize_notice>',
    }

    it('system 夹在调用与结果之间时，被推迟到结果之后（内容一字不改）', async () => {
      const options = await toResponsesGenerateOptions({
        model: 'buddy/kimi-k3.2-flash',
        input: [
          { type: 'message', role: 'system', content: 'You are a coding agent.' },
          { type: 'message', role: 'user', content: '看这张图' },
          { type: 'function_call', call_id: 'c1', name: 'view_image', arguments: '{"path":"/tmp/1.png"}' },
          { type: 'message', role: 'system', content: '中间的 system' },
          { type: 'function_call_output', call_id: 'c1', output: '图片内容' },
          { type: 'message', role: 'user', content: '继续' },
        ],
      }, abort())

      // ⚠️ **核心不变式**：wire 上不得出现「tool-call → system → tool 结果」。
      // ⚠️ **断言完整 roles**（不是 count / index 的弱断言）：
      // - 只看 count 或「第二条 system 在 tool 之后」时，**忘记 delete / 忘记 flush**
      //   的变异会把 system 留到末尾、照样「在 tool 之后」而存活；
      // - 末尾补一条 user U2 ⇒ 暂存的 system 必须**紧接 tool、在 U2 之前**，
      //   否则「拖到末尾」会被精确顺序一眼抓住。
      const roles = options.messages.map(message => message.role)
      expect(roles).toEqual(['system', 'user', 'assistant', 'tool', 'system', 'user'])
      // 内容一字不改（位置调整，不是丢弃，也不是改写）。
      const systems = options.messages.filter(message => message.role === 'system')
      expect(systems.map(message => message.content[0])).toEqual([
        { type: 'text', text: 'You are a coding agent.' },
        { type: 'text', text: '中间的 system' },
      ])
    })

    it('developer 角色同样被推迟（真机形态：image_resize_notice）', async () => {
      const options = await toResponsesGenerateOptions({
        model: 'buddy/kimi-k3.2-flash',
        input: [
          { type: 'message', role: 'system', content: 'You are a coding agent.' },
          { type: 'message', role: 'user', content: '看这张图' },
          { type: 'function_call', call_id: 'c1', name: 'view_image', arguments: '{"path":"/tmp/1.png"}' },
          resizeNotice,
          { type: 'function_call_output', call_id: 'c1', output: '图片内容' },
          { type: 'message', role: 'user', content: '继续' },
        ],
      }, abort())

      const roles = options.messages.map(message => message.role)
      // system（developer 转来的）紧接 tool 结果、在后续 user **之前**。
      expect(roles).toEqual(['system', 'user', 'assistant', 'tool', 'system', 'user'])
      // notice 内容**保留**（不能丢：模型要靠它知道图片被缩放过）。
      const systems = options.messages.filter(message => message.role === 'system')
      expect(systems.some(message => JSON.stringify(message.content).includes('image_resize_notice'))).toBe(true)
    })

    it('调用已配对时，system 的位置不变（不被无故挪动）', async () => {
      const options = await toResponsesGenerateOptions({
        model: 'buddy/kimi-k3.2-flash',
        input: [
          { type: 'message', role: 'system', content: 'You are a coding agent.' },
          { type: 'message', role: 'user', content: '看这张图' },
          { type: 'function_call', call_id: 'c1', name: 'view_image', arguments: '{"path":"/tmp/1.png"}' },
          { type: 'function_call_output', call_id: 'c1', output: '图片内容' },
          { type: 'message', role: 'system', content: '调用之后的 system' },
          { type: 'message', role: 'user', content: '继续' },
        ],
      }, abort())

      const roles = options.messages.map(message => message.role)
      // ⚠️ 完整 roles：已配对时 system **原地不动** —— 紧接 tool、仍在 U2 之前。
      // 只断言数量 / 「在 tool 之后」时，system 分支漏 flush（被拖到末尾）也过。
      expect(roles).toEqual(['system', 'user', 'assistant', 'tool', 'system', 'user'])
    })

    it('多个未配对调用时，system 一律等到**全部**配对完成后才插入', async () => {
      const options = await toResponsesGenerateOptions({
        model: 'buddy/kimi-k3.2-flash',
        input: [
          { type: 'message', role: 'system', content: 'You are a coding agent.' },
          { type: 'message', role: 'user', content: '看这几张图' },
          { type: 'function_call', call_id: 'c1', name: 'view_image', arguments: '{"path":"/tmp/1.png"}' },
          { type: 'function_call', call_id: 'c2', name: 'view_image', arguments: '{"path":"/tmp/2.png"}' },
          { type: 'message', role: 'system', content: '中间的 system' },
          { type: 'function_call_output', call_id: 'c1', output: '图一' },
          { type: 'function_call_output', call_id: 'c2', output: '图二' },
          { type: 'message', role: 'user', content: '继续' },
        ],
      }, abort())

      const roles = options.messages.map(message => message.role)
      // 两个 tool 结果都在中间那条 system **之前**，且 system 在后续 user 之前。
      expect(roles).toEqual(['system', 'user', 'assistant', 'tool', 'tool', 'system', 'user'])
    })

    // ⚠️ **反向边界**：历史**本来就残缺**（调用没有结果可配对）时，暂存的 system
    // 不能被整条丢掉 —— 模型仍要读到它（图片缩放说明是有用的上下文）。
    // ⚠️ 这条路径下 wire 上仍是「调用 → system」，那是历史残缺导致的、上游如实
    // 报错即可；本用例只保证**内容不丢**。
    it('调用始终未配对时，system 落到末尾而不是被丢掉', async () => {
      const options = await toResponsesGenerateOptions({
        model: 'buddy/kimi-k3.2-flash',
        input: [
          { type: 'message', role: 'system', content: 'You are a coding agent.' },
          { type: 'message', role: 'user', content: '看这张图' },
          { type: 'function_call', call_id: 'c1', name: 'view_image', arguments: '{"path":"/tmp/1.png"}' },
          { type: 'message', role: 'system', content: '末尾的 system' },
        ],
      }, abort())

      const systems = options.messages.filter(message => message.role === 'system')
      expect(systems.map(message => message.content[0])).toEqual([
        { type: 'text', text: 'You are a coding agent.' },
        { type: 'text', text: '末尾的 system' },
      ])
      expect(options.messages.map(message => message.role))
        .toEqual(['system', 'user', 'assistant', 'system'])
    })

    it('多条暂存的 system 保持 FIFO 顺序（不得 reverse）', async () => {
      const options = await toResponsesGenerateOptions({
        model: 'buddy/kimi-k3.2-flash',
        input: [
          { type: 'message', role: 'system', content: 'S0' },
          { type: 'message', role: 'user', content: '开始' },
          { type: 'function_call', call_id: 'c1', name: 'view_image', arguments: '{}' },
          { type: 'message', role: 'system', content: 'S A' },
          { type: 'message', role: 'system', content: 'S B' },
          { type: 'function_call_output', call_id: 'c1', output: '图' },
          { type: 'message', role: 'user', content: '继续' },
        ],
      }, abort())

      expect(options.messages.map(message => message.role))
        .toEqual(['system', 'user', 'assistant', 'tool', 'system', 'system', 'user'])
      expect(options.messages.filter(message => message.role === 'system'))
        .toEqual([
          expect.objectContaining({ content: [{ type: 'text', text: 'S0' }] }),
          expect.objectContaining({ content: [{ type: 'text', text: 'S A' }] }),
          expect.objectContaining({ content: [{ type: 'text', text: 'S B' }] }),
        ])
    })

    it('名字不可用被 drop 的调用不污染 pending（S1 不被拖到末尾）', async () => {
      const options = await toResponsesGenerateOptions({
        model: 'buddy/kimi-k3.2-flash',
        input: [
          { type: 'message', role: 'user', content: '开始' },
          { type: 'function_call', call_id: 'c1', name: '', arguments: '{}' },
          { type: 'message', role: 'system', content: 'S1' },
          { type: 'message', role: 'user', content: 'U2' },
        ],
      }, abort())

      // 被 drop 的调用从未登记 ⇒ S1 立即落在原位（U2 之前）。
      expect(options.messages.map(message => message.role)).toEqual(['user', 'system', 'user'])
      expect(options.messages.filter(message => message.role === 'system'))
        .toEqual([expect.objectContaining({ content: [{ type: 'text', text: 'S1' }] })])
    })

    it('重复 call_id：两个调用一个结果时，S 须等第二个结果或落末尾', async () => {
      const input = (outputs: number) => [
        { type: 'message', role: 'system' as const, content: 'S0' },
        { type: 'message', role: 'user' as const, content: '开始' },
        { type: 'function_call' as const, call_id: 'c1', name: 'view_image', arguments: '{}' },
        { type: 'function_call' as const, call_id: 'c1', name: 'view_image', arguments: '{}' },
        { type: 'message' as const, role: 'system', content: 'S1' },
        ...Array.from({ length: outputs }, () => (
          { type: 'function_call_output' as const, call_id: 'c1', output: '图' }
        )),
        { type: 'message' as const, role: 'user', content: 'U2' },
      ]
      const one = await toResponsesGenerateOptions({
        model: 'buddy/kimi-k3.2-flash', input: input(1),
      }, abort())
      // 一个结果 → 仍剩一个未配对调用 ⇒ S1 不得提前插入，落到末尾（U2 之后）。
      expect(one.messages.map(message => message.role))
        .toEqual(['system', 'user', 'assistant', 'tool', 'user', 'system'])
      const two = await toResponsesGenerateOptions({
        model: 'buddy/kimi-k3.2-flash', input: input(2),
      }, abort())
      // 两个结果 → pending 清空 ⇒ S1 紧接第二个 tool、在 U2 之前。
      expect(two.messages.map(message => message.role))
        .toEqual(['system', 'user', 'assistant', 'tool', 'tool', 'system', 'user'])
    })

    it('开头的 system 不被无故挪动（[S0, U] 原样）', async () => {
      const options = await toResponsesGenerateOptions({
        model: 'buddy/kimi-k3.2-flash',
        input: [
          { type: 'message', role: 'system', content: 'S0' },
          { type: 'message', role: 'user', content: '你好' },
        ],
      }, abort())

      expect(options.messages.map(message => message.role)).toEqual(['system', 'user'])
    })
  })
})

describe('Responses API 输出（非流式）', () => {
  const request: OpenAiResponsesRequest = { model: 'qoder/qfmodel', input: 'hi' }

  it('文本 + usage + stop：组装成完整的 response 对象', async () => {
    const result = await collectResponsesResult(chunks([
      { type: 'text-delta', index: 0, text: '你' },
      { type: 'text-delta', index: 0, text: '好' },
      { type: 'usage', usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5, cacheReadTokens: 1, reasoningTokens: 1 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ]), 'resp_1', 'qoder/qfmodel', request)

    expect(result).toMatchObject({
      id: 'resp_1',
      object: 'response',
      status: 'completed',
      model: 'qoder/qfmodel',
      error: null,
      incomplete_details: null,
      store: false,
      previous_response_id: null,
    })
    const output = result.output as Array<Record<string, any>>
    expect(output).toHaveLength(1)
    expect(output[0]).toMatchObject({ type: 'message', status: 'completed', role: 'assistant' })
    expect(output[0].content[0]).toMatchObject({ type: 'output_text', text: '你好' })
    expect(result.usage).toEqual({
      // ⚠️ DSH 的 inputTokens(3) 是**未命中**部分，官方口径要加上命中(1) → 4。
      input_tokens: 4,
      input_tokens_details: { cached_tokens: 1 },
      output_tokens: 2,
      output_tokens_details: { reasoning_tokens: 1 },
      // 上游报的 totalTokens(5) 比「含缓存拼出来的 6」小 —— 取较大者（见 usage.ts）。
      total_tokens: 6,
    })
  })

  it('max-tokens：status 是 incomplete 并给出 incomplete_details（不是 completed）', async () => {
    const result = await collectResponsesResult(chunks([
      { type: 'text-delta', index: 0, text: '半句' },
      { type: 'finish', reason: { kind: 'max-tokens' } },
    ]), 'resp_2', 'qoder/qfmodel', request)
    expect(result.status).toBe('incomplete')
    expect(result.incomplete_details).toEqual({ reason: 'max_output_tokens' })
  })

  it('★ block-end 是权威覆盖：死循环截断后的文本才是最终文本', async () => {
    const result = await collectResponsesResult(chunks([
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: '重复重复重复' },
      { type: 'block-end', index: 0, block: { type: 'text', text: '重复' } },
      { type: 'finish', reason: { kind: 'stop' } },
    ]), 'resp_3', 'qoder/qfmodel', request)
    const output = result.output as Array<Record<string, any>>
    expect(output[0].content[0].text).toBe('重复')
  })

  // ⚠️ 上面那条只锁了**非流式**。流式侧的 done 事件（output_text.done /
  // content_part.done / output_item.done）走的是另一条组装路径，而「正文以 block-end
  // 为权威」正是本 PR 声明的两处有意差异之一 —— 少了这条，差一个实现就会静默地
  // 把截断后的文本又放回去（Chat 端点确实那样，但那是本 PR 之外的行为）。
  it('★ 流式侧同样以 block-end 为权威（done 事件与 completed 都不能放回未截断的文本）', async () => {
    const events = await readSse(chunks([
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: '重复重复重复' },
      { type: 'block-end', index: 0, block: { type: 'text', text: '重复' } },
      { type: 'finish', reason: { kind: 'stop' } },
    ]))
    const textDone = events.find(event => event.event === 'response.output_text.done')
    expect(textDone?.data.text).toBe('重复')
    const itemDone = events.find(event => event.event === 'response.output_item.done')
    expect(itemDone?.data.item.content[0].text).toBe('重复')
    const completed = events.find(event => event.event === 'response.completed')
    expect(completed?.data.response.output[0].content[0].text).toBe('重复')
  })

  // ⚠️ 锁住「首帧 call_id 为空也能被 block-end 修正」这一自愈路径（见 responses.ts
  // 里 tool-call-delta 分支的注释）：added 事件带的是空串，但 done 与最终 output
  // 必须是真实 id —— 官方 SDK 以这两者为准。
  it('首帧 call_id 为空时：output_item.done 与最终 output 必须被 block-end 修正为真实 id', async () => {
    const events = await readSse(chunks([
      { type: 'tool-call-delta', index: 0, id: '' as never, name: 'read', argumentsDelta: '{"pa' },
      { type: 'tool-call-delta', index: 0, id: '' as never, name: undefined, argumentsDelta: 'th":"a"}' },
      { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call-real' as never, name: 'read', arguments: '{"path":"a"}' } },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ]))
    const added = events.find(event => event.event === 'response.output_item.added')
    // 首帧没有 id ⇒ added 只能带空串（该事件发出去就改不了，见实现里的注释）
    expect(added?.data.item.call_id).toBe('')
    const done = events.find(event => event.event === 'response.output_item.done')
    expect(done?.data.item.call_id).toBe('call-real')
    expect(done?.data.item.arguments).toBe('{"path":"a"}')
    const completed = events.find(event => event.event === 'response.completed')
    expect(completed?.data.response.output[0].call_id).toBe('call-real')
  })

  it('工具调用：function_call 项带 call_id / name / arguments（block-end 覆盖参数）', async () => {
    const result = await collectResponsesResult(chunks([
      { type: 'tool-call-delta', index: 0, id: 'call-1' as never, name: 'read', argumentsDelta: '{"path":"a","x":1}' },
      { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call-1' as never, name: 'read', arguments: '{"path":"a"}' } },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ]), 'resp_4', 'qoder/qfmodel', request)
    const output = result.output as Array<Record<string, any>>
    expect(output).toHaveLength(1)
    expect(output[0]).toMatchObject({
      type: 'function_call', status: 'completed', call_id: 'call-1', name: 'read', arguments: '{"path":"a"}',
    })
  })

  it('★ namespace 工具的调用要还原成 {name, namespace}（Codex 按 (namespace, name) 索引工具）', async () => {
    const nsRequest: OpenAiResponsesRequest = {
      model: 'qoder/qfmodel',
      input: 'hi',
      tools: [{
        type: 'namespace',
        name: 'mcp__files__',
        tools: [{ type: 'function', name: 'read', parameters: {} }],
      }],
    }
    const result = await collectResponsesResult(chunks([
      { type: 'tool-call-delta', index: 0, id: 'call-1' as never, name: 'mcp__files____read', argumentsDelta: '{"path":"a"}' },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ]), 'resp_ns', 'qoder/qfmodel', nsRequest)
    const output = result.output as Array<Record<string, any>>
    // ⚠️ 只回扁平名 `mcp__files____read` 的话，Codex 会认为「模型调了一个不存在的工具」。
    expect(output[0]).toMatchObject({
      type: 'function_call', call_id: 'call-1', name: 'read', namespace: 'mcp__files__',
    })
    expect(JSON.stringify(result)).not.toContain('mcp__files____read')
  })

  it('模型只给了思考：output 里出现 reasoning 项（summary_text）而不是丢失', async () => {
    const result = await collectResponsesResult(chunks([
      { type: 'reasoning-delta', index: 0, text: '想一想' },
      { type: 'finish', reason: { kind: 'stop' } },
    ]), 'resp_5', 'qoder/qfmodel', request)
    const output = result.output as Array<Record<string, any>>
    expect(output[0].type).toBe('reasoning')
    expect(output[0].summary).toEqual([{ type: 'summary_text', text: '想一想' }])
  })

  // 与上面那条流式用例同因同修：非流式路径同样有「提前收尾 ⇒ 新建重复项」的缺陷。
  it('★ 并行工具调用（非流式）：不得出现重复 call_id，且参数取 block-end 权威值', async () => {
    const result = await collectResponsesResult(chunks([
      { type: 'block-start', index: 0, blockType: 'tool-call' },
      { type: 'tool-call-delta', index: 0, id: 'call_A' as never, name: 'read', argumentsDelta: '{"p"' },
      { type: 'block-start', index: 1, blockType: 'tool-call' },
      { type: 'tool-call-delta', index: 1, id: 'call_B' as never, name: 'read', argumentsDelta: '{"p"' },
      { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call_A' as never, name: 'read', arguments: '{"path":"a"}' } },
      { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'call_B' as never, name: 'read', arguments: '{"path":"b"}' } },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ]), 'resp_par', 'qoder/qfmodel', request)
    const calls = (result.output as Array<Record<string, any>>).filter(item => item.type === 'function_call')
    expect(calls.map(call => call.call_id)).toEqual(['call_A', 'call_B'])
    expect(calls.map(call => call.arguments)).toEqual(['{"path":"a"}', '{"path":"b"}'])
  })

  it('畸形流（非流式）：重复的 block-end 不得变成两个项', async () => {
    const result = await collectResponsesResult(chunks([
      { type: 'tool-call-delta', index: 0, id: 'call-1' as never, name: 'read', argumentsDelta: '{"p"' },
      { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call-1' as never, name: 'read', arguments: '{"path":"a"}' } },
      { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call-1' as never, name: 'read', arguments: '{"path":"CLOBBERED"}' } },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ]), 'resp_dup', 'qoder/qfmodel', request)
    const calls = (result.output as Array<Record<string, any>>).filter(item => item.type === 'function_call')
    expect(calls).toHaveLength(1)
    expect(calls[0].arguments).toBe('{"path":"a"}')
  })

  it('畸形流（非流式）：block-end 之后的 delta 不得再开一个新项', async () => {
    const result = await collectResponsesResult(chunks([
      { type: 'text-delta', index: 0, text: '你好' },
      { type: 'block-end', index: 0, block: { type: 'text', text: '你好' } },
      { type: 'text-delta', index: 0, text: '（散帧）' },
      { type: 'tool-call-delta', index: 1, id: 'call-1' as never, name: 'read', argumentsDelta: '{}' },
      { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'call-1' as never, name: 'read', arguments: '{}' } },
      { type: 'tool-call-delta', index: 1, id: 'call-1' as never, name: 'read', argumentsDelta: 'garbage' },
      { type: 'finish', reason: { kind: 'stop' } },
    ]), 'resp_stray', 'qoder/qfmodel', request)
    const output = result.output as Array<Record<string, any>>
    expect(output).toHaveLength(2)
    expect(output.filter(item => item.type === 'message')).toHaveLength(1)
    expect(output.filter(item => item.type === 'function_call')).toHaveLength(1)
    expect(output.find(item => item.type === 'message').content[0].text).toBe('你好')
    expect(output.find(item => item.type === 'function_call').arguments).toBe('{}')
  })

  it('上游「模型不存在」翻成 404 + 纠错建议（不是会被重试的 502）', async () => {
    await expect(collectResponsesResult(chunks([
      { type: 'finish', reason: { kind: 'error', failure: { code: 'INVALID_REQUEST', message: 'codearts: The model is not registered' } } },
    ]), 'resp_6', 'codearts/wrong', request, () => '你是不是想用 codearts/glm-5.3-flash')).rejects.toMatchObject({
      status: 404,
      code: 'model_not_found',
      message: expect.stringContaining('你是不是想用 codearts/glm-5.3-flash'),
    })
  })

  it('上游没给 finish 就断了：报 incomplete_stream，而不是「干净地停在半句话上」', async () => {
    await expect(collectResponsesResult(chunks([
      { type: 'text-delta', index: 0, text: '半句' },
    ]), 'resp_7', 'qoder/qfmodel', request)).rejects.toMatchObject({ status: 502, code: 'incomplete_stream' })
  })
})

describe('Responses API 输出（流式）', () => {
  const request: OpenAiResponsesRequest = { model: 'qoder/qfmodel', input: 'hi' }

  it('事件序列与 sequence_number：created → in_progress → item/part/delta/done → completed', async () => {
    const events = await readSse(chunks([
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: '你好' },
      { type: 'block-end', index: 0, block: { type: 'text', text: '你好' } },
      { type: 'usage', usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ]), request)

    expect(events.map(event => event.event)).toEqual([
      'response.created',
      'response.in_progress',
      'response.output_item.added',
      'response.content_part.added',
      'response.output_text.delta',
      'response.output_text.done',
      'response.content_part.done',
      'response.output_item.done',
      'response.completed',
    ])
    expect(events.map(event => event.data.sequence_number)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8])
    expect(events[4].data).toMatchObject({ type: 'response.output_text.delta', delta: '你好', content_index: 0 })
    const completed = events.at(-1)!.data.response
    expect(completed.status).toBe('completed')
    expect(completed.output[0].content[0].text).toBe('你好')
    expect(completed.usage).toMatchObject({ input_tokens: 1, output_tokens: 2, total_tokens: 3 })
  })

  it('★ 不发 data: [DONE]（那是 Chat Completions 的收尾约定）', async () => {
    const raw: string[] = []
    for await (const item of toResponsesSse(chunks([
      { type: 'text-delta', index: 0, text: 'hi' },
      { type: 'finish', reason: { kind: 'stop' } },
    ]), 'resp_x', 'qoder/qfmodel', request)) raw.push(item)
    expect(raw.join('')).not.toContain('[DONE]')
    expect(raw.at(-1)).toContain('event: response.completed')
  })

  it('推理与正文各成一项：reasoning 用 summary 事件，正文用 output_text 事件', async () => {
    const events = await readSse(chunks([
      { type: 'reasoning-delta', index: 0, text: '思考' },
      { type: 'block-start', index: 1, blockType: 'text' },
      { type: 'text-delta', index: 1, text: '答案' },
      { type: 'finish', reason: { kind: 'stop' } },
    ]), request)

    const names = events.map(event => event.event)
    expect(names).toContain('response.reasoning_summary_text.delta')
    expect(names).toContain('response.output_text.delta')
    // ⚠️ 这里**不再**断言「reasoning 的 done 排在正文的 added 之前」（2026-10-04 改）。
    // 那条断言锁的是旧实现「一遇到 block-start 就把还开着的块收尾」的行为，而那个行为
    // 正是并行工具调用发出重复 `function_call` 的成因（见下方 `★ 并行工具调用` 两条）。
    // 块现在可以并行开启、各自等自己的 `block-end` 收尾；本用例的 reasoning 没有
    // `block-end`，故它到流末尾才收尾。断言改为锁**意图**：两个块各成一个项。
    const doneIndexes = events
      .filter(event => event.event === 'response.output_item.done')
      .map(event => event.data.output_index)
    expect([...doneIndexes].sort((a, b) => a - b)).toEqual([0, 1])
    expect(events.at(-1)!.data.response.output.map((item: any) => item.type)).toEqual(['reasoning', 'message'])
    expect(events.find(event => event.event === 'response.reasoning_summary_text.delta')!.data.output_index).toBe(0)
    expect(events.find(event => event.event === 'response.output_text.delta')!.data.output_index).toBe(1)
  })

  it('工具调用：added 事件里就带上了 call_id / name（延迟到第一帧 delta 才打开）', async () => {
    const events = await readSse(chunks([
      { type: 'tool-call-delta', index: 0, id: 'call-9' as never, name: 'read', argumentsDelta: '{"a"' },
      { type: 'tool-call-delta', index: 0, id: 'call-9' as never, argumentsDelta: ':1}' },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ]), request)

    const added = events.find(event => event.event === 'response.output_item.added')!.data.item
    expect(added).toMatchObject({ type: 'function_call', call_id: 'call-9', name: 'read' })
    const deltas = events.filter(event => event.event === 'response.function_call_arguments.delta')
    expect(deltas.map(event => event.data.delta).join('')).toBe('{"a":1}')
    const done = events.find(event => event.event === 'response.function_call_arguments.done')!.data
    expect(done.arguments).toBe('{"a":1}')
    const completed = events.at(-1)!.data.response
    expect(completed.status).toBe('completed')
    expect(completed.output[0]).toMatchObject({ type: 'function_call', call_id: 'call-9', name: 'read' })
  })

  // ⚠️⚠️ **真实缺陷回归**（2026-10-04，用户报障「开启网关在 Codex 里用 CodeBuddy」）：
  // Codex 报 `tool calls and tool results do not match, please start a new conversation and retry`
  // 并**终止整轮对话**。根因是网关在每个 `block-start` 上把**还开着的**块提前收尾，
  // 于是同一个块真正的 `block-end` 到达时找不到已收尾的项、**又新建了一个** ——
  // 同一次工具调用发出两个 `function_call`、共用同一个 `call_id`。
  //
  // 这不是边角：各适配器的 `block-end` **全部集中在流末尾补发**
  // （见 `buddy-adapter.ts` 的 `toolOrder` 段：先发全部工具块，再发正文/思考块），
  // 所以**只要有两个并行工具调用就必然触发**。
  it('★ 并行工具调用：每个调用只能有一个 function_call 项（重复 call_id 会让 Codex 终止整轮对话）', async () => {
    const events = await readSse(chunks([
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: '我先看一下两个目录。' },
      { type: 'block-start', index: 1, blockType: 'tool-call' },
      // ⚠️ 参数故意只给一半：真正的完整参数在下面的 `block-end` 里（权威覆盖）。
      { type: 'tool-call-delta', index: 1, id: 'call_A' as never, name: 'exec_command', argumentsDelta: '{"cmd"' },
      { type: 'block-start', index: 2, blockType: 'tool-call' },
      { type: 'tool-call-delta', index: 2, id: 'call_B' as never, name: 'exec_command', argumentsDelta: '{"cmd"' },
      // 工具块的 block-end 先到（与真实适配器的收尾顺序一致），正文块最后。
      { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'call_A' as never, name: 'exec_command', arguments: '{"cmd":"a"}' } },
      { type: 'block-end', index: 2, block: { type: 'tool-call', id: 'call_B' as never, name: 'exec_command', arguments: '{"cmd":"b"}' } },
      { type: 'block-end', index: 0, block: { type: 'text', text: '我先看一下两个目录。' } },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ]), request)

    const doneItems = events
      .filter(event => event.event === 'response.output_item.done')
      .map(event => event.data.item)
    const calls = doneItems.filter(item => item.type === 'function_call')
    // 两个调用、两个不同的 call_id —— 重复的那个正是 Codex 判定「对不上」的原因。
    expect(calls.map(call => call.call_id)).toEqual(['call_A', 'call_B'])
    expect(new Set(calls.map(call => call.call_id)).size).toBe(calls.length)
    // 正文块也只成一个项（旧实现同样会把它复制一份）。
    expect(doneItems.filter(item => item.type === 'message')).toHaveLength(1)

    const completed = events.at(-1)!.data.response
    // `output` 必须按模型真实产出顺序（正文在前、工具在后），而不是按收尾顺序。
    expect(completed.output.map((item: any) => item.type)).toEqual(['message', 'function_call', 'function_call'])
    expect(completed.output.filter((item: any) => item.type === 'function_call').map((item: any) => item.call_id))
      .toEqual(['call_A', 'call_B'])
    // ⚠️ 参数取 `block-end` 的权威值：提前收尾会丢掉它、退回只到一半的 delta。
    expect(completed.output.map((item: any) => item.arguments).filter(Boolean)).toEqual(['{"cmd":"a"}', '{"cmd":"b"}'])
  })

  // ⚠️ 与上面那条同属「同一索引被收尾两次」的另一条通道：重复的 `block-end`。
  // 少了 `closed` 闸门时，第二次 `block-end` 找不到已收尾的项、**又新建一个**，
  // 于是同一次调用出现两个 `function_call`（参数还可能被第二帧覆盖成残缺值）。
  it('畸形流：重复的 block-end 不得再开一个新项', async () => {
    const events = await readSse(chunks([
      { type: 'tool-call-delta', index: 0, id: 'call-1' as never, name: 'read', argumentsDelta: '{"p"' },
      { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call-1' as never, name: 'read', arguments: '{"path":"a"}' } },
      { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call-1' as never, name: 'read', arguments: '{"path":"CLOBBERED"}' } },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ]), request)
    const doneItems = events
      .filter(event => event.event === 'response.output_item.done')
      .map(event => event.data.item)
    expect(doneItems).toHaveLength(1)
    // `BlockAssembler` 的契约是「first close wins」：第二次收尾不得改写参数。
    expect(doneItems[0].arguments).toBe('{"path":"a"}')
    const completed = events.at(-1)!.data.response
    expect(completed.output.filter((item: any) => item.type === 'function_call')).toHaveLength(1)
  })

  it('畸形流：block-end 之后又来的 delta 不得再开一个新项', async () => {
    const events = await readSse(chunks([
      { type: 'tool-call-delta', index: 0, id: 'call-1' as never, name: 'read', argumentsDelta: '{}' },
      { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call-1' as never, name: 'read', arguments: '{}' } },
      { type: 'tool-call-delta', index: 0, id: 'call-1' as never, name: 'read', argumentsDelta: 'garbage' },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ]), request)
    expect(events.filter(event => event.event === 'response.output_item.done')).toHaveLength(1)
  })

  // ⚠️ 与上一条同因：正文块已收尾后又来 `text-delta`。少了 delta 分支的 `closed`
  // 闸门，它会再开一个新正文项，客户端看到的是**同一段话出现两次**。
  it('畸形流：block-end 之后的正文 delta 不得再开一个新项', async () => {
    const events = await readSse(chunks([
      { type: 'text-delta', index: 0, text: '你好' },
      { type: 'block-end', index: 0, block: { type: 'text', text: '你好' } },
      { type: 'text-delta', index: 0, text: '（散帧）' },
      { type: 'finish', reason: { kind: 'stop' } },
    ]), request)
    expect(events.filter(event => event.event === 'response.output_item.done')).toHaveLength(1)
    const completed = events.at(-1)!.data.response
    expect(completed.output).toHaveLength(1)
    expect(completed.output[0].content[0].text).toBe('你好')
  })

  it('畸形流：重复的 block-end（正文）同样只成一个项', async () => {
    const events = await readSse(chunks([
      { type: 'text-delta', index: 0, text: '你好' },
      { type: 'block-end', index: 0, block: { type: 'text', text: '你好' } },
      { type: 'block-end', index: 0, block: { type: 'text', text: 'CLOBBERED' } },
      { type: 'finish', reason: { kind: 'stop' } },
    ]), request)
    const completed = events.at(-1)!.data.response
    expect(completed.output).toHaveLength(1)
    expect(completed.output[0].content[0].text).toBe('你好')
  })

  it('★ 流式：namespace 工具的三个 function_call 事件都要还原（added / arguments.done / done）', async () => {
    const nsRequest: OpenAiResponsesRequest = {
      model: 'qoder/qfmodel',
      input: 'hi',
      tools: [{
        type: 'namespace',
        name: 'mcp__files__',
        tools: [{ type: 'function', name: 'read', parameters: {} }],
      }],
    }
    const events = await readSse(chunks([
      { type: 'tool-call-delta', index: 0, id: 'call-1' as never, name: 'mcp__files____read', argumentsDelta: '{}' },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ]), nsRequest)

    const added = events.find(event => event.event === 'response.output_item.added')!.data.item
    expect(added).toMatchObject({ name: 'read', namespace: 'mcp__files__' })
    const argsDone = events.find(event => event.event === 'response.function_call_arguments.done')!.data
    expect(argsDone).toMatchObject({ name: 'read', namespace: 'mcp__files__' })
    const itemDone = events.find(event => event.event === 'response.output_item.done')!.data.item
    expect(itemDone).toMatchObject({ name: 'read', namespace: 'mcp__files__' })
    // 扁平名是对上游的中间表示，绝不能漏给客户端。
    expect(events.map(event => JSON.stringify(event.data)).join('')).not.toContain('mcp__files____read')
  })

  it('上游在流里报错：以 response.failed 收尾（HTTP 已经 200，状态码改不了）', async () => {
    const events = await readSse(chunks([
      { type: 'text-delta', index: 0, text: '半句' },
      { type: 'finish', reason: { kind: 'error', failure: { code: 'SERVER', message: 'upstream exploded' } } },
    ]), request)
    const last = events.at(-1)!
    expect(last.event).toBe('response.failed')
    // ⚠️ `code` 必须是官方枚举里的值（`server_error`）：DSH 的内部码（`SERVER`）
    // 会让按 Literal 校验的 SDK 在解析失败事件时抛错，用户看到「客户端崩了」。
    expect(last.data.response).toMatchObject({
      status: 'failed',
      error: { code: 'server_error', message: 'upstream exploded', status: 502, dsh_code: 'SERVER' },
    })
  })

  it('没有 finish 就断流：同样是 response.failed + incomplete_stream', async () => {
    const events = await readSse(chunks([{ type: 'text-delta', index: 0, text: '半句' }]), request)
    const last = events.at(-1)!
    expect(last.event).toBe('response.failed')
    expect(last.data.response.error).toMatchObject({ code: 'server_error', status: 502, dsh_code: 'incomplete_stream' })
  })

  it('只发 block-end（没有 delta）的块不会被丢掉（Chat 路径正是这么丢的）', async () => {
    const events = await readSse(chunks([
      { type: 'block-end', index: 0, block: { type: 'text', text: '只有结束帧' } },
      { type: 'finish', reason: { kind: 'stop' } },
    ]), request)
    const completed = events.at(-1)!.data.response
    expect(completed.output[0].content[0].text).toBe('只有结束帧')
  })

  // ⚠️⚠️ **真实缺陷回归**（Gitee issue IKLRIK 第 3 条，响应向的对称缺口）：
  // 名字始终不可用的 `function_call` 若把 `output_item.added` 发出去，客户端就会
  // 照着建行并**持久化进会话**；之后每轮把这条 `{name:''}` 回传，网关入站再 400
  // ⇒ 会话报废（这正是本次报障会话报废的起点）。
  // ⇒ 判据：**名字不可用的工具调用一个事件都不发**（连 done 也不发），
  //   并且不得进 `response.completed.output`。
  describe('★ 空名 function_call 不得发给客户端（Issue IKLRIK 第 3 条）', () => {
    it('名字始终不可用：不发任何 function_call 事件，且不进 output', async () => {
      const events = await readSse(chunks([
        { type: 'tool-call-delta', index: 0, id: 'call_bad' as never, name: '' as never, argumentsDelta: '{"command":"ls"}' },
        { type: 'tool-call-delta', index: 0, id: 'call_bad' as never, name: undefined, argumentsDelta: '' },
        { type: 'finish', reason: { kind: 'tool-calls' } },
      ]), request)

      const names = events.map(event => event.event)
      expect(names).not.toContain('response.output_item.added')
      expect(names).not.toContain('response.output_item.done')
      expect(names).not.toContain('response.function_call_arguments.delta')
      expect(names).not.toContain('response.function_call_arguments.done')
      const completed = events.at(-1)!.data.response
      expect(completed.output.filter((item: any) => item.type === 'function_call')).toHaveLength(0)
      // ⚠️ 整条流里都不得出现那个坏名字/id（否则客户端照样能持久化它）。
      const wire = events.map(event => JSON.stringify(event.data)).join('')
      expect(wire).not.toContain('call_bad')
    })

    // ⚠️ 非流式是与流式**另一条组装路径**（`hasContent` 过滤），必须单独锁：
    // 只修一条等于「同一份历史在 stream:true 上放行、在 stream:false 上泄漏」。
    it('非流式：同样不进 output（两条组装路径都要守）', async () => {
      const result = await collectResponsesResult(chunks([
        { type: 'tool-call-delta', index: 0, id: 'call_bad' as never, name: '' as never, argumentsDelta: '{}' },
        { type: 'finish', reason: { kind: 'tool-calls' } },
      ]), 'resp_bad', 'qoder/qfmodel', request)
      const output = result.output as Array<Record<string, any>>
      expect(output.filter(item => item.type === 'function_call')).toHaveLength(0)
      expect(JSON.stringify(result)).not.toContain('call_bad')
    })

    // ⚠️ 名字在**后续分片**才到是合法形态（首片只给 id/参数）：added 必须延后到
    // 那一刻补发，且**此前攒下的参数要全量补发**，否则参数会整段丢掉。
    it('名字在后续分片才到：added 延后补发，且已攒参数全量补发（不丢参数）', async () => {
      const events = await readSse(chunks([
        { type: 'tool-call-delta', index: 0, id: 'call_ok' as never, name: '' as never, argumentsDelta: '{"comm' },
        { type: 'tool-call-delta', index: 0, id: 'call_ok' as never, name: undefined, argumentsDelta: 'and":"ls"}' },
        { type: 'tool-call-delta', index: 0, id: 'call_ok' as never, name: 'Bash' as never, argumentsDelta: '' },
        { type: 'finish', reason: { kind: 'tool-calls' } },
      ]), request)

      const addedIndex = events.findIndex(event => event.event === 'response.output_item.added')
      const deltaIndex = events.findIndex(event => event.event === 'response.function_call_arguments.delta')
      // ⚠️ **顺序有牙**：added 必须排在任何 arguments.delta **之前** ——
      // 否则客户端收到一个未知 item_id 的增量，严格实现会判协议错误。
      expect(addedIndex).toBeGreaterThanOrEqual(0)
      expect(deltaIndex).toBeGreaterThan(addedIndex)
      expect(events[addedIndex].data.item).toMatchObject({ type: 'function_call', call_id: 'call_ok', name: 'Bash' })
      // 参数一条都不能丢：分片拼接结果必须是完整的 JSON。
      const deltas = events
        .filter(event => event.event === 'response.function_call_arguments.delta')
        .map(event => event.data.delta)
        .join('')
      expect(deltas).toBe('{"command":"ls"}')
      const done = events.find(event => event.event === 'response.function_call_arguments.done')!.data
      expect(done).toMatchObject({ name: 'Bash', arguments: '{"command":"ls"}' })
      expect(events.at(-1)!.data.response.output[0]).toMatchObject({ type: 'function_call', name: 'Bash' })
    })

    // ⚠️⚠️ **名字的非空守卫**（issue 第 3 条点名的三处覆盖）：
    // 分片带空串会盖掉已识别的名字 —— 而空串**不是 undefined**，旧判据
    // `chunk.name !== undefined` 会放它过去，出站即 `unknown tool ""`。
    it('★ 空串分片不得盖掉已识别的名字（delta 与 block-end 两处都要守）', async () => {
      const events = await readSse(chunks([
        { type: 'tool-call-delta', index: 0, id: 'call_1' as never, name: 'Bash' as never, argumentsDelta: '{"a"' },
        // 后续分片带空串名字（实测形态）：无条件覆盖会把 Bash 抹成 ''。
        { type: 'tool-call-delta', index: 0, id: 'call_1' as never, name: '' as never, argumentsDelta: ':1}' },
        // block-end 同样带空串名字，且它是**权威覆盖**（后面不会再有帧来修）。
        { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call_1' as never, name: '' as never, arguments: '{"a":1}' } },
        { type: 'finish', reason: { kind: 'tool-calls' } },
      ]), request)

      const added = events.find(event => event.event === 'response.output_item.added')!.data.item
      expect(added.name).toBe('Bash')
      const done = events.find(event => event.event === 'response.output_item.done')!.data.item
      expect(done).toMatchObject({ type: 'function_call', name: 'Bash' })
      // 关键：整条流里不得出现 `"name":""`（那正是会报废会话的形态）。
      expect(events.map(event => JSON.stringify(event.data)).join('')).not.toContain('"name":""')
    })

    // ⚠️⚠️ **本修复自身的回归锁**（我第一版就是这么写错的，探针实测抓到）：
    // `closeItem` 若以「**曾经**发过 added（`announced`）」为判据，则「首帧名字为空、
    // `block-end` 才带真名」这种**正常形态**会被**整条丢弃** —— 而 `block-end` 正是
    // 名字的权威来源（各适配器都在收尾循环里补发它）。
    // ⇒ 判据必须是「名字**现在**是否可用」。丢一条名字与参数都齐全的真实调用，
    //   比改前的坏形态更糟（用户看到工具调用凭空消失）。
    it('★ 名字只在 block-end 才到（权威来源）：调用必须保留，不得整条丢弃', async () => {
      const events = await readSse(chunks([
        { type: 'tool-call-delta', index: 0, id: 'call_late' as never, name: '' as never, argumentsDelta: '{"cmd"' },
        // `block-end` 才给出真实名字与完整参数（权威覆盖）。
        { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call_late' as never, name: 'Bash' as never, arguments: '{"cmd":"ls"}' } },
        { type: 'finish', reason: { kind: 'tool-calls' } },
      ]), request)

      const completed = events.at(-1)!.data.response
      const calls = completed.output.filter((item: any) => item.type === 'function_call')
      expect(calls).toHaveLength(1)
      expect(calls[0]).toMatchObject({ call_id: 'call_late', name: 'Bash', arguments: '{"cmd":"ls"}' })
      // `added` 与 `done` 仍必须成对补齐（客户端按 added 建行、按 done 定稿）。
      expect(events.filter(event => event.event === 'response.output_item.added')).toHaveLength(1)
      expect(events.filter(event => event.event === 'response.output_item.done')).toHaveLength(1)
    })

    // ⚠️⚠️ **issue 附录第一条现场观察的正是这个形态**（既有缺陷，非本次引入，
    // `git show HEAD` 可证旧代码无条件发出该增量）：
    // 某 index 上**已经开着 reasoning 项**，随后又来 `tool-call-delta`（上游/聚合层
    // 重试时 index 从 0 重排会这样）。旧代码会**用 reasoning 项的 `rs_…` id** 发出
    // `function_call_arguments.delta` ⇒ 客户端组装出 `{id:'rs_…', name:''}` 并持久化，
    // 每轮回传就是本 issue 的起点。
    it('★ 同 index 已开 reasoning 项时来的 tool-call-delta：不得用 rs_ id 发 function_call 事件', async () => {
      const events = await readSse(chunks([
        { type: 'reasoning-delta', index: 0, text: '思考中' },
        { type: 'tool-call-delta', index: 0, id: 'call_x' as never, name: 'Bash' as never, argumentsDelta: '{"cmd":"ls"}' },
        { type: 'finish', reason: { kind: 'tool-calls' } },
      ]), request)

      // 该 index 属于 reasoning ⇒ 不得出现任何 `function_call` 形态的事件。
      const callEvents = events.filter(event =>
        event.event.includes('function_call') || event.data.item?.type === 'function_call')
      expect(callEvents).toHaveLength(0)
      // ⚠️ 关键判据：不得有 `function_call` 增量（正是客户端组装出坏块的入口）。
      expect(events.filter(event => event.event === 'response.function_call_arguments.delta')).toHaveLength(0)
      // reasoning 项本身照常收尾，不受污染。
      const completed = events.at(-1)!.data.response
      expect(completed.output.map((item: any) => item.type)).toEqual(['reasoning'])
    })

    // ⚠️ **同一缺陷的对称方向**（同因同源，一起锁）：文本帧落在已开的**工具项**上。
    // 旧行为会用 `fc_…` id 发出 `output_text.delta`，而正文在两处都不出现 ⇒
    // **正文静默丢失**，客户端还可能把这段文本挂到工具调用行上。
    it('★ 同 index 已开 function_call 项时来的 text-delta：不得用 fc_ id 发 output_text 事件', async () => {
      const events = await readSse(chunks([
        { type: 'tool-call-delta', index: 0, id: 'call_x' as never, name: 'Bash' as never, argumentsDelta: '{}' },
        { type: 'text-delta', index: 0, text: '混进来的正文' },
        { type: 'finish', reason: { kind: 'stop' } },
      ]), request)

      expect(events.filter(event => event.event === 'response.output_text.delta')).toHaveLength(0)
      const completed = events.at(-1)!.data.response
      // ⚠️ **关键判据是「不得挂错项」**：正文与工具调用是两件事，不能靠
      // 「有没有 output_text.delta」一条断言就交代过去 —— 这里锁住 output 里
      // 就是那一条工具调用，没有多出被污染的文本项。
      expect(completed.output.map((item: any) => item.type)).toEqual(['function_call'])
    })

    // ⚠️ **刻意不写「方向 C」（异类 `block-end` 撞上已开项）的用例**：反向验证实测
    // 「删掉该守卫 → 用例仍全绿」⇒ 那条守卫**没有可观测效果**（异类 `block-end` 被
    // 灌进 reasoning 项后，`closeItem`/`outputItemJson` 仍按 `item.kind` 输出，
    // `response.output` 逐字节相同）。写了就是恒真的虚假安全感。
    // 守卫本身保留（与 `BlockAssembler` 同语义、且流式与非流式共用同一份判据），
    // 但**不假装它有牙** —— 详见 `responses.ts` 的 `sameKind` 注释里那张证据表。
  })

  // ⚠️⚠️ **两条对抗审计实测打穿的回归**（我第一版修法引入的，都已修）。
  describe('★ 对抗审计实测出的两条回归（Issue IKLRIK）', () => {
    // ⚠️⚠️ **`output_index` 空洞**（P1）：`output_index` 的语义是「本项在 `output`
    // 数组里的下标」。而 `outputOf` 会按 `hasContent` **过滤**掉无内容项 ——
    // 原先对 `function_call` **恒**判 `true`（不会被过滤），故不产生空洞；本次修法
    // 让它改按**名字是否可用**判 ⇒ 「名字不可用的工具项」会被过滤，若它仍在开项时
    // **占掉了 `output_index 0`**，后面好项就从 1 开始而数组只有 1 项 ⇒ **下标越界**。
    // 实测（对抗审计探针）：`added = [{oi:1, message}]` 而 `output.length === 1`。
    // ⇒ 修法是**工具项的 `output_index` 延迟到真正发出/保留时才分配**。
    it('★ 坏工具项不得占掉 output_index（否则后续项下标越界）', async () => {
      const events = await readSse(chunks([
        // index 0：空名工具调用（一个事件都不发、不进 output）
        { type: 'tool-call-delta', index: 0, id: 'call_bad' as never, name: '' as never, argumentsDelta: '{}' },
        // index 1：正常正文
        { type: 'text-delta', index: 1, text: 'hello' },
        { type: 'finish', reason: { kind: 'stop' } },
      ]), request)

      const completed = events.at(-1)!.data.response
      const output = completed.output as Array<Record<string, any>>
      expect(output).toHaveLength(1)
      // 不变式：每个 `added` 事件的 `output_index` 必须**指向它自己的那一项**。
      for (const event of events.filter(e => e.event === 'response.output_item.added')) {
        const oi = event.data.output_index as number
        expect(output[oi]).toBeDefined()
        expect(output[oi].id).toBe(event.data.item.id)
      }
      // 该消息的 output_index 必须是 0（不是 1）。
      expect(events.find(e => e.event === 'response.output_item.added')!.data.output_index).toBe(0)
    })

    it('★ 非流式同款：坏工具项不得占号（两条组装路径都要守）', async () => {
      const result = await collectResponsesResult(chunks([
        { type: 'tool-call-delta', index: 0, id: 'call_bad' as never, name: '' as never, argumentsDelta: '{}' },
        { type: 'text-delta', index: 1, text: 'hello' },
        { type: 'finish', reason: { kind: 'stop' } },
      ]), 'resp_p1', 'qoder/qfmodel', request)
      const output = result.output as Array<Record<string, any>>
      expect(output.map(item => item.type)).toEqual(['message'])
    })

    // ⚠️⚠️ **重复 `call_id` 时好调用的回执被连带剔除**（P2）：第一版的剔除判据是
    // 「结果 id 在**坏调用** id 集合里」，当同一个 `call_id` 上**既有坏调用、又有好
    // 调用**时，它无法区分两者 ⇒ 好调用的回执也被剔掉 ⇒ **留下孤儿 `tool-call`**
    // （上游照样拒）。实测（对抗审计探针，两端同形）：`tool-calls=["dup"],
    // results=[]`。
    // ⇒ 正确判据是「**该 id 上是否还有任何可用调用**」（`dropped && !kept`），
    // 与下游 `resolveToolPairing` 的既有语义同一份。
    it('★ 重复 call_id：坏调用不得连带剔掉好调用的回执（否则好调用变孤儿）', async () => {
      const options = await toResponsesGenerateOptions({
        model: 'hub/hub-deepseek-v4.1-flash',
        input: [
          { type: 'message', role: 'user', content: 'ping' },
          { type: 'function_call', call_id: 'dup', name: '', arguments: '{}' },
          { type: 'function_call', call_id: 'dup', name: 'Bash', arguments: '{"cmd":"ls"}' },
          { type: 'function_call_output', call_id: 'dup', output: 'file list' },
        ],
      }, abort())

      const blocks = options.messages.flatMap(message => message.content ?? [])
      const calls = blocks.filter(block => block.type === 'tool-call')
      const results = options.messages.filter(message => message.role === 'tool')
      // 好调用保留，且它的回执**必须一起保留**（否则 tool-call 无回执 = 孤儿）。
      expect(calls).toEqual([{ type: 'tool-call', id: 'dup', name: 'Bash', arguments: '{"cmd":"ls"}' }])
      expect(results.map(message => message.toolCallId)).toEqual(['dup'])
    })

    // ⚠️⚠️ **B1：两条组装路径的 `output_index` 分配时刻必须同一份**（对抗审计以
    // 并行工具 + **收尾逆序**实测打穿的回归）。`output_index` 的语义是「本项在
    // `output[]` 里的下标」＝**开项顺序**；而各适配器的收尾顺序与开项顺序**相反**
    //（工具块的 `block-end` 集中在流末尾补发，见 `buddy-adapter.ts` 的 `toolOrder` 段）。
    // 我第一版让非流式在**收尾时**才占号 ⇒ 非流式退化成收尾顺序、与流式分叉
    //（实测三工具场景：流式 `["cA","cB","cC"]` vs 非流式 `["cC","cB","cA"]`）。
    //
    // ⚠️ 判据必须是「**两条路径给出相同顺序**」，而不是各自内部自洽 ——
    // 我原先那三条用例只覆盖「坏项被剔后不占号」，**锁不住分配时刻的漂移**。
    // 且输入必须含**并行工具 + 收尾逆序**（顺序正确的单工具场景是恒真的）。
    it('★ 并行工具 + 收尾逆序：流式与非流式必须给出同一顺序（= 开项顺序）', async () => {
      const parallel = (): StreamChunk[] => [
        { type: 'tool-call-delta', index: 0, id: 'cA' as never, name: 'Bash' as never, argumentsDelta: '{}' },
        { type: 'tool-call-delta', index: 1, id: 'cB' as never, name: 'Bash' as never, argumentsDelta: '{}' },
        { type: 'tool-call-delta', index: 2, id: 'cC' as never, name: 'Bash' as never, argumentsDelta: '{}' },
        // ⚠️ 收尾完全逆序 2→1→0（与适配器的真实收尾形态一致）。
        { type: 'block-end', index: 2, block: { type: 'tool-call', id: 'cC' as never, name: 'Bash' as never, arguments: '{}' } },
        { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'cB' as never, name: 'Bash' as never, arguments: '{}' } },
        { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'cA' as never, name: 'Bash' as never, arguments: '{}' } },
        { type: 'finish', reason: { kind: 'tool-calls' } },
      ]
      const events = await readSse(chunks(parallel()), request)
      const streamIds = (events.at(-1)!.data.response.output as Array<Record<string, any>>)
        .filter(item => item.type === 'function_call')
        .map(item => item.call_id)
      const nonstream = await collectResponsesResult(chunks(parallel()), 'resp_ord', 'qoder/qfmodel', request)
      const nonstreamIds = (nonstream.output as Array<Record<string, any>>)
        .filter(item => item.type === 'function_call')
        .map(item => item.call_id)
      // 顺序必须是**开项顺序**（不是收尾顺序）。
      expect(streamIds).toEqual(['cA', 'cB', 'cC'])
      // ⚠️ 核心不变式：两条路径**逐项相同**。
      expect(nonstreamIds).toEqual(streamIds)
    })

    it('★ 工具先开、正文后开：两条路径的 output 顺序都必须取开项顺序', async () => {
      const mixed = (): StreamChunk[] => [
        { type: 'tool-call-delta', index: 0, id: 'cA' as never, name: 'Bash' as never, argumentsDelta: '{}' },
        { type: 'text-delta', index: 1, text: '答案' },
        // 工具先收尾、正文后收尾。
        { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'cA' as never, name: 'Bash' as never, arguments: '{}' } },
        { type: 'block-end', index: 1, block: { type: 'text', text: '答案' } },
        { type: 'finish', reason: { kind: 'tool-calls' } },
      ]
      const events = await readSse(chunks(mixed()), request)
      const streamTypes = (events.at(-1)!.data.response.output as Array<Record<string, any>>).map(item => item.type)
      const nonstream = await collectResponsesResult(chunks(mixed()), 'resp_mix', 'qoder/qfmodel', request)
      const nonstreamTypes = (nonstream.output as Array<Record<string, any>>).map(item => item.type)
      expect(streamTypes).toEqual(['function_call', 'message'])
      expect(nonstreamTypes).toEqual(streamTypes)
    })
  })
})
