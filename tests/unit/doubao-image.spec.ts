import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import {
  DOUBAO_FALLBACK_MODELS,
  DoubaoAdapter,
  buildDoubaoChatBody,
} from '../../src/doubao-adapter.js'
import { resetDoubaoConversationCacheForTest } from '../../src/doubao-conversation.js'
import { OFFLOADED_IMAGE_TEXT } from '../../src/openai-compat.js'
import {
  doubaoCrc32Hex,
  doubaoInputModalities,
  signDoubaoImageXRequest,
  uploadDoubaoImages,
  type DoubaoImageSource,
} from '../../src/doubao-image.js'

const PNG_BYTES = new Uint8Array([1, 2, 3, 4])

function imageBlock(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'image',
    attachment: { attachmentId: id, mediaType: 'image/png', width: 640, height: 480 },
    ...extra,
  }
}

function textMessage(text: string): Record<string, unknown> {
  return { role: 'user', content: [{ type: 'text', text }] }
}

function options(model: string, messages: unknown[]): GenerateOptions {
  return { provider: 'doubao', model, messages } as unknown as GenerateOptions
}

function frame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

function sseText(text = '蓝色'): Response {
  return new Response(
    frame('SSE_ACK', { ack_client_meta: { conversation_id: 'conv-image-test' } })
      + frame('STREAM_CHUNK', { patch_op: [{ patch_value: { content_block: [{
        block_type: 10000,
        block_id: 'answer',
        content: { text_block: { text } },
      }] } }] })
      + frame('SSE_REPLY_END', { end_type: 3 }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  )
}

function pathOf(input: unknown): string {
  return new URL(String(input)).pathname
}

async function collect(adapter: DoubaoAdapter, input: GenerateOptions): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of adapter.stream(input)) chunks.push(chunk)
  return chunks
}

function setup(overrides: Record<string, unknown> = {}) {
  const chatBodies: Array<Record<string, any>> = []
  const fetchImpl = vi.fn(async (input: unknown, init?: { body?: unknown }) => {
    const path = pathOf(input)
    if (path === '/alice/slot/action_bar_v3/brief_list') return Response.json({ code: 0, data: {} })
    if (path === '/chat/completion') {
      chatBodies.push(JSON.parse(String(init?.body ?? '{}')))
      return sseText()
    }
    throw new Error('unexpected path ' + path)
  })
  const readImageRequest = vi.fn(async () => ({ data: PNG_BYTES, mediaType: 'image/png' }))
  const uploadImages = vi.fn(async (_credential: unknown, images: readonly DoubaoImageSource[]) =>
    images.map((image) => ({
      sourceId: image.sourceId,
      uri: `tos-cn-i-a9rns2rl98/${image.sourceId}.png`,
      name: image.name,
      format: image.format,
    })))
  const adapter = new DoubaoAdapter({
    credentialRef: { name: 'DOUBAO_ACCOUNT_TEST' } as never,
    slots: async () => [{ accountId: 'a1', credential: { cookie: 'sessionid=test-cookie' } }],
    fetchImpl: fetchImpl as never,
    readImageRequest,
    uploadImages,
    ...overrides,
  } as never)
  return { adapter, chatBodies, fetchImpl, readImageRequest, uploadImages }
}

beforeEach(() => resetDoubaoConversationCacheForTest())

describe('豆包图片附件块与逐模型模态', () => {
  it('无图保持单个文本块；有图时附件与文本并列且字段完整', () => {
    const plain = JSON.parse(buildDoubaoChatBody(options('0', [textMessage('你好')]), DOUBAO_FALLBACK_MODELS[0]!))
    expect(plain.messages[0].content_block.map((block: any) => block.block_type)).toEqual([10000])

    const body = JSON.parse(buildDoubaoChatBody(
      options('0', [{ role: 'user', content: [{ type: 'text', text: '什么颜色' }, imageBlock('img-1')] }]),
      DOUBAO_FALLBACK_MODELS[0]!,
      undefined,
      [{ sourceId: 'img-1', uri: 'tos-cn-i-a9rns2rl98/abc.png', name: 'a.png', format: 'png' }],
    ))
    const blocks = body.messages[0].content_block
    expect(blocks.map((block: any) => block.block_type)).toEqual([10000, 10052])
    expect(blocks[0].content.text_block.text).not.toContain('[image omitted]')
    const attachment = blocks[1].content.attachment_block.attachments[0]
    expect(attachment).toMatchObject({
      type: 1,
      parse_state: 0,
      review_state: 1,
      upload_status: 1,
      progress: 100,
      src: '',
      image: {
        name: 'a.png',
        uri: 'tos-cn-i-a9rns2rl98/abc.png',
        image_ori: { url: '', width: 0, height: 0, format: 'png', url_formats: {} },
      },
    })
    expect(attachment.identifier).toEqual(expect.any(String))
  })

  it('纯图片不伪造空文本块，多图 identifier 不重复', () => {
    const body = JSON.parse(buildDoubaoChatBody(
      options('0', [{ role: 'user', content: [imageBlock('img-1'), imageBlock('img-2')] }]),
      DOUBAO_FALLBACK_MODELS[0]!,
      undefined,
      [
        { sourceId: 'img-1', uri: 'tos/a.png' },
        { sourceId: 'img-2', uri: 'tos/b.png' },
      ],
    ))
    const blocks = body.messages[0].content_block
    expect(blocks.map((block: any) => block.block_type)).toEqual([10052])
    const ids = blocks[0].content.attachment_block.attachments.map((item: any) => item.identifier)
    expect(new Set(ids).size).toBe(2)
  })

  it('所有目录项、DeepSeek / GLM Flash 与未知 id 都声明图片', async () => {
    expect(doubaoInputModalities('0')).toEqual(['text', 'image'])
    expect(doubaoInputModalities('3')).toEqual(['text', 'image'])
    expect(doubaoInputModalities('9')).toEqual(['text', 'image'])
    expect(doubaoInputModalities('seed-lite-7b')).toEqual(['text', 'image'])
    expect(doubaoInputModalities('person-minimax-m4')).toEqual(['text', 'image'])
    expect(doubaoInputModalities('5')).toEqual(['text', 'image'])
    expect(doubaoInputModalities('person-deepseek-v4-1-flash-261017')).toEqual(['text', 'image'])
    expect(doubaoInputModalities('person-glm-5-3-flash-261111')).toEqual(['text', 'image'])
    expect(doubaoInputModalities('unknown')).toEqual(['text', 'image'])

    const { adapter } = setup()
    const listed = await adapter.listModels('doubao')
    expect(listed.find((model) => model.id === '0')?.inputModalities).toEqual(['text', 'image'])
    expect(listed.find((model) => model.id === 'seed-lite-7b')?.inputModalities).toEqual(['text', 'image'])
    expect(listed.find((model) => model.id === '5')?.inputModalities).toEqual(['text', 'image'])
    expect((await adapter.resolveModel('doubao', '9')).inputModalities).toEqual(['text', 'image'])
    expect((await adapter.prepareCall('doubao', '0')).model.inputModalities).toEqual(['text', 'image'])
    expect((await adapter.resolveModel('doubao', 'unknown')).inputModalities).toEqual(['text', 'image'])
  })

  it('折叠图保留共享占位，本轮实图不写成 omitted', () => {
    const body = JSON.parse(buildDoubaoChatBody(
      options('0', [{ role: 'user', content: [
        { type: 'text', text: '对比两张图' },
        imageBlock('old', { offloaded: true }),
        imageBlock('live'),
      ] }]),
      DOUBAO_FALLBACK_MODELS[0]!,
      undefined,
      [{ sourceId: 'live', uri: 'tos/live.png' }],
    ))
    const prompt = body.messages[0].content_block[0].content.text_block.text as string
    expect(prompt).toContain(OFFLOADED_IMAGE_TEXT)
    expect(prompt.match(/\[image omitted\]/g)).toBeNull()
  })
})

describe('豆包适配器图片通路', () => {
  it('读取请求版图片、按当前账号上传，并把 URI 发进 chat body', async () => {
    const { adapter, chatBodies, readImageRequest, uploadImages } = setup()
    await collect(adapter, options('0', [{
      role: 'user',
      content: [{ type: 'text', text: '看图回答' }, imageBlock('img-1')],
    }]))
    expect(readImageRequest).toHaveBeenCalledTimes(1)
    expect(readImageRequest.mock.calls[0]![1]).toMatchObject({ maxBytes: 1_200 * 1024 })
    expect(uploadImages).toHaveBeenCalledTimes(1)
    expect(uploadImages.mock.calls[0]![0]).toMatchObject({ cookie: 'sessionid=test-cookie' })
    const blocks = chatBodies[0]!.messages[0].content_block
    expect(blocks).toHaveLength(2)
    expect(blocks[1].content.attachment_block.attachments[0].image.uri)
      .toBe('tos-cn-i-a9rns2rl98/img-1.png')
  })

  it.each(['5', 'person-deepseek-v4-1-flash-261017', 'person-glm-5-3-flash-261111'])(
    '模型 %s 带图不再被本地模态门禁拒绝', async (model) => {
      const { adapter, chatBodies, readImageRequest, uploadImages } = setup()
      await collect(adapter, options(model, [{ role: 'user', content: [imageBlock('img-1')] }]))
      expect(readImageRequest).toHaveBeenCalledTimes(1)
      expect(uploadImages).toHaveBeenCalledTimes(1)
      expect(chatBodies).toHaveLength(1)
      expect(chatBodies[0]!.messages[0].content_block[0].block_type).toBe(10052)
    },
  )

  it('附件桥缺失时明确失败，不上传也不发纯文本 chat', async () => {
    const uploadImages = vi.fn()
    const { adapter, fetchImpl } = setup({
      readImage: undefined,
      readImageRequest: undefined,
      uploadImages,
    })
    await expect(collect(adapter, options('0', [{ role: 'user', content: [imageBlock('img-1')] }])))
      .rejects.toMatchObject({ code: 'UNSUPPORTED_CONTENT' })
    expect(uploadImages).not.toHaveBeenCalled()
    expect(fetchImpl.mock.calls.filter((call) => pathOf(call[0]) === '/chat/completion')).toHaveLength(0)
  })

  it('会话命中只传 delta：图片后的纯文本续聊不重传旧图且继续复用会话', async () => {
    const { adapter, chatBodies, uploadImages } = setup()
    const first = { role: 'user', content: [{ type: 'text', text: '第一问' }, imageBlock('img-1')] }
    await collect(adapter, options('0', [first]))
    await collect(adapter, options('0', [
      first,
      { role: 'assistant', content: [{ type: 'text', text: '蓝色' }] },
      textMessage('第二问'),
    ]))
    expect(uploadImages).toHaveBeenCalledTimes(1)
    expect(chatBodies).toHaveLength(2)
    expect(chatBodies[1]!.option.need_create_conversation).toBe(false)
    expect(chatBodies[1]!.client_meta.conversation_id).toBe('conv-image-test')
    expect(chatBodies[1]!.messages[0].content_block.map((block: any) => block.block_type)).toEqual([10000])
    expect(chatBodies[1]!.messages[0].content_block[0].content.text_block.text).toContain('第二问')
  })

  it('缓存失效后的全量回退会重传历史活图，不只取最新 user', async () => {
    const { adapter, chatBodies, uploadImages } = setup()
    await collect(adapter, options('0', [
      { role: 'user', content: [{ type: 'text', text: '旧图问题' }, imageBlock('old-image')] },
      { role: 'assistant', content: [{ type: 'text', text: '旧回答' }] },
      textMessage('请再看一次旧图'),
    ]))
    expect(uploadImages).toHaveBeenCalledTimes(1)
    const blocks = chatBodies[0]!.messages[0].content_block
    expect(blocks.map((block: any) => block.block_type)).toEqual([10000, 10052])
    expect(blocks[1].content.attachment_block.attachments[0].image.uri).toContain('old-image')
  })

  it('同一 session 的并发请求串行：第二个看到第一个 ACK 后的计数', async () => {
    const chatBodies: Array<Record<string, any>> = []
    let chatCalls = 0
    let releaseFirst = (): void => {}
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve })
    const fetchImpl = vi.fn(async (input: unknown, init?: { body?: unknown }) => {
      const path = pathOf(input)
      if (path === '/alice/slot/action_bar_v3/brief_list') return Response.json({ code: 0, data: {} })
      if (path === '/chat/completion') {
        chatBodies.push(JSON.parse(String(init?.body ?? '{}')))
        chatCalls += 1
        if (chatCalls === 1) await firstGate
        return sseText('收到')
      }
      throw new Error('unexpected path')
    })
    const { adapter } = setup({ fetchImpl })
    const firstInput = { ...options('0', [textMessage('第一问')]), sessionId: 'same-session' } as GenerateOptions
    const secondInput = {
      ...options('0', [textMessage('第一问'), { role: 'assistant', content: [{ type: 'text', text: '收到' }] }, textMessage('第二问')]),
      sessionId: 'same-session',
    } as GenerateOptions
    const first = collect(adapter, firstInput)
    await vi.waitFor(() => { expect(chatCalls).toBe(1) })
    const second = collect(adapter, secondInput)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(chatCalls, '第二个请求必须等第一个 ACK，不能拿旧计数并发发全量').toBe(1)
    releaseFirst()
    await Promise.all([first, second])
    expect(chatBodies).toHaveLength(2)
    expect(chatBodies[1]!.option.need_create_conversation).toBe(false)
    expect(chatBodies[1]!.messages[0].content_block[0].content.text_block.text).toContain('第二问')
  })

  it('一等 role:tool 内嵌图片会递归收集并与该轮提示一起上传', async () => {
    const { adapter, chatBodies, uploadImages } = setup()
    await collect(adapter, options('0', [
      { role: 'assistant', content: [{ type: 'tool-call', id: 'call-1', name: 'read_image', arguments: '{}' }] },
      { role: 'tool', toolCallId: 'call-1', content: [{ type: 'text', text: '截图' }, imageBlock('tool-image')] },
    ]))
    expect(uploadImages).toHaveBeenCalledTimes(1)
    const blocks = chatBodies[0]!.messages[0].content_block
    expect(blocks.map((block: any) => block.block_type)).toEqual([10000, 10052])
    expect(blocks[1].content.attachment_block.attachments[0].image.uri).toContain('tool-image')
  })

  it('offloaded 图不读字节、不上传，只发送显式占位', async () => {
    const { adapter, chatBodies, readImageRequest, uploadImages } = setup()
    await collect(adapter, options('0', [{ role: 'user', content: [imageBlock('old', { offloaded: true })] }]))
    expect(readImageRequest).not.toHaveBeenCalled()
    expect(uploadImages).not.toHaveBeenCalled()
    expect(chatBodies[0]!.messages[0].content_block).toHaveLength(1)
    expect(chatBodies[0]!.messages[0].content_block[0].content.text_block.text).toContain(OFFLOADED_IMAGE_TEXT)
  })

  /**
   * ⚠️ P1-4 M7（2026-12-18）：**不许拿常量当尺子**。
   *
   * 原写法 `Array.from({ length: DOUBAO_IMAGE_MAX_PER_TURN + 1 })` 与源码里的判据
   * 用**同一个常量** ⇒ 把上限从 6 改成 100，用例会跟着造 101 张图，照样绿。
   * 这里改用**字面量 7 / 6**，常量被改大就立刻红（变异复核已实测）。
   */
  it('超过单轮张数上限（字面量 7 张 > 6）显式失败，不静默 slice', async () => {
    const blocks = Array.from({ length: 7 }, (_, index) => imageBlock(`img-${index}`))
    const { adapter, uploadImages, fetchImpl } = setup()
    await expect(collect(adapter, options('0', [{ role: 'user', content: blocks }])))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    expect(uploadImages).not.toHaveBeenCalled()
    expect(fetchImpl.mock.calls.filter((call) => pathOf(call[0]) === '/chat/completion')).toHaveLength(0)
  })

  it('恰好 6 张必须通过（上限是「最多 6」而不是「少于 6」）', async () => {
    const blocks = Array.from({ length: 6 }, (_, index) => imageBlock(`img-${index}`))
    const { adapter, uploadImages, chatBodies } = setup()
    await collect(adapter, options('0', [{ role: 'user', content: [{ type: 'text', text: '六张图' }, ...blocks] }]))
    expect(uploadImages).toHaveBeenCalledTimes(1)
    expect((uploadImages.mock.calls[0]![1] as readonly DoubaoImageSource[])).toHaveLength(6)
    expect(chatBodies).toHaveLength(1)
    expect(chatBodies[0]!.messages[0].content_block.map((block: any) => block.block_type)).toEqual([10000, 10052])
  })

  /**
   * ★★ P1-4 M6（2026-12-18）：单图字节上限**没有任何用例**，等于没牙。
   *
   * ⚠️ 这里刻意写**字面量** `10 * 1024 * 1024 + 1`：用 `DOUBAO_IMAGE_MAX_BYTES + 1`
   * 会与源码判据共用同一把尺子 —— 把上限改成 100 MiB 时用例会造 100 MiB+1 的数据，
   * 依旧抛 INVALID_REQUEST，变异仍然绿（实测过）。字面量才咬得住。
   */
  it('单图超过 10 MiB 显式失败（INVALID_REQUEST），不上传也不发 chat', async () => {
    const tooBig = new Uint8Array(10 * 1024 * 1024 + 1)
    const readImageRequest = vi.fn(async () => ({ data: tooBig, mediaType: 'image/png' }))
    const { adapter, uploadImages, fetchImpl } = setup({ readImageRequest })
    await expect(collect(adapter, options('0', [{ role: 'user', content: [imageBlock('img-1')] }])))
      .rejects.toMatchObject({ code: 'INVALID_REQUEST', message: expect.stringContaining('10 MiB') })
    expect(uploadImages).not.toHaveBeenCalled()
    expect(fetchImpl.mock.calls.filter((call) => pathOf(call[0]) === '/chat/completion')).toHaveLength(0)
  })

  /**
   * ★★ P1-1（2026-12-18）：全模型放开图片是**产品决策**，补偿是「未实测识图就告警」。
   * ⚠️ 断言里同时锁「照常发 chat」：这条 warn **不许**演变成拦截。
   */
  it('未实测识图的模型：发图前打一条 warn，但照常上传并发 chat', async () => {
    const warns: string[] = []
    const { adapter, chatBodies, uploadImages } = setup({ warn: (message: string) => warns.push(message) })
    await collect(adapter, options('5', [{
      role: 'user',
      content: [{ type: 'text', text: '看图' }, imageBlock('img-1')],
    }]))
    expect(warns.some((line) => line.includes('未验证识图') && line.includes('模型 5，'))).toBe(true)
    expect(uploadImages).toHaveBeenCalledTimes(1)
    expect(chatBodies).toHaveLength(1)
    expect(chatBodies[0]!.messages[0].content_block.map((block: any) => block.block_type)).toEqual([10000, 10052])
  })

  it('已实测识图的模型（0 / seed-lite-7b）不告警', async () => {
    const warns: string[] = []
    const { adapter } = setup({ warn: (message: string) => warns.push(message) })
    await collect(adapter, options('0', [{ role: 'user', content: [imageBlock('img-1')] }]))
    await collect(adapter, options('seed-lite-7b', [{ role: 'user', content: [imageBlock('img-2')] }]))
    expect(warns.filter((line) => line.includes('未验证识图'))).toHaveLength(0)
  })

  it('上传失败不得发 chat 或写会话缓存', async () => {
    const uploadImages = vi.fn(async () => { throw new Error('upload failed') })
    const { adapter, fetchImpl } = setup({ uploadImages })
    await expect(collect(adapter, options('0', [{ role: 'user', content: [imageBlock('img-1')] }])))
      .rejects.toMatchObject({ code: 'SERVER', message: expect.stringContaining('upload failed') })
    expect(fetchImpl.mock.calls.filter((call) => pathOf(call[0]) === '/chat/completion')).toHaveLength(0)
  })

  it('A 账号 chat 失败后，B 账号必须用自己的 cookie 重新上传，不能复用 A URI', async () => {
    const chatBodies: Array<Record<string, any>> = []
    let chatCount = 0
    const fetchImpl = vi.fn(async (input: unknown, init?: { body?: unknown }) => {
      const path = pathOf(input)
      if (path === '/alice/slot/action_bar_v3/brief_list') return Response.json({ code: 0, data: {} })
      if (path === '/chat/completion') {
        chatBodies.push(JSON.parse(String(init?.body ?? '{}')))
        chatCount += 1
        return chatCount === 1 ? Response.json({ msg: 'bad account' }, { status: 500 }) : sseText()
      }
      throw new Error('unexpected path')
    })
    const uploadImages = vi.fn(async (credential: { cookie: string }, images: readonly DoubaoImageSource[]) =>
      images.map((image) => ({ sourceId: image.sourceId, uri: `tos/${credential.cookie}/${image.sourceId}` })))
    const adapter = new DoubaoAdapter({
      credentialRef: { name: 'DOUBAO_ACCOUNT_TEST' } as never,
      slots: async () => [
        { accountId: 'a', credential: { cookie: 'account-a' } },
        { accountId: 'b', credential: { cookie: 'account-b' } },
      ],
      fetchImpl: fetchImpl as never,
      readImageRequest: async () => ({ data: PNG_BYTES, mediaType: 'image/png' }),
      uploadImages,
    } as never)
    await collect(adapter, options('0', [{ role: 'user', content: [imageBlock('img-1')] }]))
    expect(uploadImages.mock.calls.map((call) => (call[0] as { cookie: string }).cookie)).toEqual(['account-a', 'account-b'])
    expect(chatBodies).toHaveLength(2)
    const attachmentOf = (body: Record<string, any>) => body.messages[0].content_block
      .find((block: any) => block.block_type === 10052)
      .content.attachment_block.attachments[0]
    expect(attachmentOf(chatBodies[0]!).image.uri).toContain('account-a')
    expect(attachmentOf(chatBodies[1]!).image.uri).toContain('account-b')
  })

  it('默认上传器通过 fetchImpl 完成四步 HTTP 上传并回填真实尺寸与格式', async () => {
    const chatBodies: Array<Record<string, any>> = []
    const steps: string[] = []
    const fetchImpl = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input))
      if (url.pathname === '/alice/slot/action_bar_v3/brief_list') return Response.json({ code: 0, data: {} })
      if (url.pathname === '/alice/resource/prepare_upload') {
        steps.push('prepare')
        return Response.json({
          code: 0,
          data: {
            service_id: 'svc-123456',
            upload_auth_token: {
              access_key: 'ak-test',
              secret_key: 'sk-test',
              session_token: 'st-test',
              current_time: new Date().toISOString(),
            },
          },
        })
      }
      if (url.pathname === '/top/v1' && url.searchParams.get('Action') === 'ApplyImageUpload') {
        steps.push('apply')
        return Response.json({
          Result: {
            UploadAddress: {
              SessionKey: 'sess-key-1',
              UploadHosts: ['tos.example.com'],
              StoreInfos: [{ StoreUri: 'tos-cn-i-test/raw-uri', Auth: 'tos-auth-1' }],
            },
          },
        })
      }
      if (url.hostname === 'tos.example.com' && url.pathname === '/upload/v1/tos-cn-i-test/raw-uri') {
        steps.push('tos')
        return Response.json({ code: 2000, message: 'Success' })
      }
      if (url.pathname === '/top/v1' && url.searchParams.get('Action') === 'CommitImageUpload') {
        steps.push('commit')
        return Response.json({
          Result: {
            PluginResult: [{
              ImageUri: 'tos-cn-i-test/committed-uri',
              ImageWidth: 64,
              ImageHeight: 48,
              ImageFormat: 'png',
            }],
          },
        })
      }
      if (url.pathname === '/chat/completion') {
        steps.push('chat')
        chatBodies.push(JSON.parse(String(init?.body ?? '{}')))
        return sseText('红色')
      }
      throw new Error(`unexpected url ${url.toString()}`)
    })
    const { adapter } = setup({ fetchImpl, uploadImages: undefined })
    await collect(adapter, options('0', [{ role: 'user', content: [{ type: 'text', text: '什么颜色' }, imageBlock('img-1')] }]))
    expect(steps).toEqual(['prepare', 'apply', 'tos', 'commit', 'chat'])
    const attachment = chatBodies[0]!.messages[0].content_block[1].content.attachment_block.attachments[0]
    expect(attachment.image).toMatchObject({
      uri: 'tos-cn-i-test/committed-uri',
      image_ori: { width: 64, height: 48, format: 'png' },
    })
  })
})

describe('豆包纯 HTTP 图片上传器', () => {
  const source: DoubaoImageSource = {
    sourceId: 'img-1',
    data: new TextEncoder().encode('123456789'),
    mediaType: 'image/png',
    format: 'png',
    name: 'a.png',
  }

  function prepareResponse(currentTime = '2026-12-21T12:00:00.000Z') {
    return Response.json({
      code: 0,
      data: {
        service_id: 'svc-001',
        upload_host: 'imagex.bytedanceapi.com',
        upload_auth_token: {
          access_key: 'AKTEST',
          secret_key: 'SKTEST',
          session_token: 'STTEST',
          current_time: currentTime,
        },
      },
    })
  }

  function applyResponse(storeUri = 'tos-cn-i-abc/img1', sessionKey = 'sess-1') {
    return Response.json({
      Result: {
        UploadAddress: {
          SessionKey: sessionKey,
          UploadHosts: ['tos-lf-x.snssdk.com'],
          StoreInfos: [{ StoreUri: storeUri, Auth: 'TOS-AUTH-TOKEN' }],
        },
      },
    })
  }

  function commitResponse(plugin?: Record<string, unknown>) {
    return Response.json({
      Result: {
        PluginResult: plugin === undefined ? [] : [plugin],
      },
    })
  }

  it('doubaoCrc32Hex 匹配 IEEE 802.3 标准测试向量', () => {
    expect(doubaoCrc32Hex(new Uint8Array())).toBe('00000000')
    expect(doubaoCrc32Hex(new TextEncoder().encode('123456789'))).toBe('cbf43926')
  })

  it('signDoubaoImageXRequest 对 GET 和 POST 正确生成 AWS4 签名头与排序 query', () => {
    const date = new Date('2026-12-21T12:34:56.789Z')
    const getSigned = signDoubaoImageXRequest({
      method: 'GET',
      pathname: '/top/v1',
      query: { Version: '2018-08-01', Action: 'ApplyImageUpload', ServiceId: 'svc-001' },
      accessKey: 'AKTEST',
      secretKey: 'SKTEST',
      sessionToken: 'STTEST',
      date,
    })
    expect(getSigned.queryString).toBe('Action=ApplyImageUpload&ServiceId=svc-001&Version=2018-08-01')
    expect(getSigned.headers['X-Amz-Date']).toBe('20261221T123456Z')
    expect(getSigned.headers['x-amz-security-token']).toBe('STTEST')
    expect(getSigned.headers['X-Amz-Content-Sha256']).toBeUndefined()
    expect(getSigned.headers.Authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKTEST\/20261221\/cn-north-1\/imagex\/aws4_request, SignedHeaders=x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/,
    )

    const postSigned = signDoubaoImageXRequest({
      method: 'POST',
      pathname: '/top/v1',
      query: { Version: '2018-08-01', Action: 'CommitImageUpload', ServiceId: 'svc-001' },
      body: '{"SessionKey":"sess-1"}',
      accessKey: 'AKTEST',
      secretKey: 'SKTEST',
      sessionToken: 'STTEST',
      date,
    })
    expect(postSigned.headers['X-Amz-Content-Sha256']).toMatch(/^[0-9a-f]{64}$/)
    expect(postSigned.headers.Authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKTEST\/20261221\/cn-north-1\/imagex\/aws4_request, SignedHeaders=x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=[0-9a-f]{64}$/,
    )
  })

  it('空图片数组直接返回空数组且不要求 Cookie 或发请求', async () => {
    const fetchImpl = vi.fn()
    await expect(uploadDoubaoImages({ cookie: '' }, [], { fetchImpl: fetchImpl as never })).resolves.toEqual([])
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('缺少 Cookie 时明确失败', async () => {
    const fetchImpl = vi.fn()
    await expect(uploadDoubaoImages({ cookie: '' }, [source], { fetchImpl: fetchImpl as never }))
      .rejects.toThrow('豆包图片上传需要有效的账号 Cookie')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('完整四步上传返回提交后的 URI、宽高与格式，并正确附带 CRC32 与鉴权头', async () => {
    const calls: Array<{ url: URL; init?: RequestInit }> = []
    const fetchImpl = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input))
      calls.push({ url, init })
      if (url.pathname === '/alice/resource/prepare_upload') {
        expect(JSON.parse(String(init?.body))).toEqual({ tenant_id: '5', scene_id: '5', resource_type: 2 })
        return prepareResponse()
      }
      if (url.pathname === '/top/v1' && url.searchParams.get('Action') === 'ApplyImageUpload') {
        expect(url.searchParams.get('FileExtension')).toBe('.png')
        expect(url.searchParams.get('FileSize')).toBe('9')
        expect(url.searchParams.get('ServiceId')).toBe('svc-001')
        const headers = new Headers(init?.headers)
        expect(headers.get('cookie')).toBe('sessionid=test')
        expect(headers.get('referer')).toBe('https://www.doubao.com/chat/')
        expect(headers.get('authorization')).toContain('AWS4-HMAC-SHA256')
        return applyResponse()
      }
      if (url.hostname === 'tos-lf-x.snssdk.com' && url.pathname === '/upload/v1/tos-cn-i-abc/img1') {
        const headers = new Headers(init?.headers)
        expect(headers.get('authorization')).toBe('TOS-AUTH-TOKEN')
        expect(headers.get('content-crc32')).toBe('cbf43926')
        expect(headers.get('content-type')).toBe('application/octet-stream')
        return Response.json({ code: 2000, message: 'Success' })
      }
      if (url.pathname === '/top/v1' && url.searchParams.get('Action') === 'CommitImageUpload') {
        expect(JSON.parse(String(init?.body))).toEqual({ SessionKey: 'sess-1' })
        const headers = new Headers(init?.headers)
        expect(headers.get('content-type')).toBe('application/json')
        expect(headers.get('x-amz-content-sha256')).toMatch(/^[0-9a-f]{64}$/)
        return commitResponse({
          ImageUri: 'tos-cn-i-abc/final-img1',
          ImageWidth: 64,
          ImageHeight: 32,
          ImageFormat: 'webp',
        })
      }
      throw new Error(`unexpected ${url.toString()}`)
    })
    const uploaded = await uploadDoubaoImages(
      { cookie: 'sessionid=test' },
      [source],
      { fetchImpl: fetchImpl as never, now: () => Date.parse('2026-12-21T12:00:00.000Z') },
    )
    expect(uploaded).toEqual([{
      sourceId: 'img-1',
      uri: 'tos-cn-i-abc/final-img1',
      name: 'a.png',
      format: 'webp',
      width: 64,
      height: 32,
    }])
    expect(calls).toHaveLength(4)
  })

  it('多图批次只调用一次 prepare_upload 并复用 STS 凭据', async () => {
    const actions: string[] = []
    const fetchImpl = vi.fn(async (input: unknown) => {
      const url = new URL(String(input))
      if (url.pathname === '/alice/resource/prepare_upload') {
        actions.push('prepare')
        return prepareResponse()
      }
      if (url.pathname === '/top/v1' && url.searchParams.get('Action') === 'ApplyImageUpload') {
        const idx = actions.filter((a) => a === 'apply').length + 1
        actions.push('apply')
        return applyResponse(`tos-cn-i-abc/img${idx}`, `sess-${idx}`)
      }
      if (url.hostname === 'tos-lf-x.snssdk.com') {
        actions.push('tos')
        return Response.json({ code: 2000, message: 'Success' })
      }
      if (url.pathname === '/top/v1' && url.searchParams.get('Action') === 'CommitImageUpload') {
        const idx = actions.filter((a) => a === 'commit').length + 1
        actions.push('commit')
        return commitResponse({ ImageUri: `tos-cn-i-abc/final-${idx}`, ImageWidth: 10, ImageHeight: 20, ImageFormat: 'png' })
      }
      throw new Error(`unexpected ${url.toString()}`)
    })
    const uploaded = await uploadDoubaoImages(
      { cookie: 'sessionid=test' },
      [source, { ...source, sourceId: 'img-2', name: 'b.png' }],
      { fetchImpl: fetchImpl as never, now: () => Date.parse('2026-12-21T12:00:00.000Z') },
    )
    expect(actions).toEqual(['prepare', 'apply', 'tos', 'commit', 'apply', 'tos', 'commit'])
    expect(uploaded.map((item) => item.uri)).toEqual(['tos-cn-i-abc/final-1', 'tos-cn-i-abc/final-2'])
  })

  it('服务端时钟与本地偏差超过 60s 时使用校正后的时间签发 ImageX 请求', async () => {
    const amzDates: string[] = []
    const fetchImpl = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input))
      if (url.pathname === '/alice/resource/prepare_upload') {
        return prepareResponse('2026-12-21T12:10:00.000Z')
      }
      if (url.pathname === '/top/v1') {
        amzDates.push(new Headers(init?.headers).get('x-amz-date') ?? '')
        if (url.searchParams.get('Action') === 'ApplyImageUpload') return applyResponse()
        return commitResponse({ ImageUri: 'tos-cn-i-abc/img1' })
      }
      return Response.json({ code: 2000, message: 'Success' })
    })
    await uploadDoubaoImages(
      { cookie: 'sessionid=test' },
      [source],
      { fetchImpl: fetchImpl as never, now: () => Date.parse('2026-12-21T12:00:00.000Z') },
    )
    expect(amzDates).toEqual(['20261221T121000Z', '20261221T121000Z'])
  })

  it('prepare_upload 返回非 0 业务码或 HTTP 错误时明确失败且不泄漏 Cookie', async () => {
    const fetchBizErr = vi.fn(async () => Response.json({ code: 710010, msg: '登录态失效' }))
    await expect(uploadDoubaoImages({ cookie: 'sessionid=super-secret-cookie' }, [source], { fetchImpl: fetchBizErr as never }))
      .rejects.toSatisfy((error: unknown) => {
        const msg = error instanceof Error ? error.message : String(error)
        return msg.includes('登录态失效') && !msg.includes('super-secret-cookie')
      })

    const fetchHttpErr = vi.fn(async () => new Response('{"msg":"rate limited"}', { status: 429 }))
    await expect(uploadDoubaoImages({ cookie: 'sessionid=super-secret-cookie' }, [source], { fetchImpl: fetchHttpErr as never }))
      .rejects.toSatisfy((error: unknown) => {
        const msg = error instanceof Error ? error.message : String(error)
        return msg.includes('HTTP 429') && msg.includes('rate limited') && !msg.includes('super-secret-cookie')
      })
  })

  it('ApplyImageUpload 返回 ResponseMetadata.Error 时明确失败', async () => {
    const fetchImpl = vi.fn(async (input: unknown) => {
      const url = new URL(String(input))
      if (url.pathname === '/alice/resource/prepare_upload') return prepareResponse()
      return Response.json({ ResponseMetadata: { Error: { Code: 'AccessDenied', Message: 'token expired' } } })
    })
    await expect(uploadDoubaoImages({ cookie: 'sessionid=test' }, [source], { fetchImpl: fetchImpl as never }))
      .rejects.toThrow(/AccessDenied: token expired/)
  })

  it('TOS 非 2xx 或非 2000 业务码时失败且不调用 CommitImageUpload', async () => {
    let commitCalled = false
    const fetchHttpErr = vi.fn(async (input: unknown) => {
      const url = new URL(String(input))
      if (url.pathname === '/alice/resource/prepare_upload') return prepareResponse()
      if (url.pathname === '/top/v1' && url.searchParams.get('Action') === 'ApplyImageUpload') return applyResponse()
      if (url.hostname === 'tos-lf-x.snssdk.com') return new Response('forbidden', { status: 403 })
      commitCalled = true
      return commitResponse()
    })
    await expect(uploadDoubaoImages({ cookie: 'sessionid=test' }, [source], { fetchImpl: fetchHttpErr as never }))
      .rejects.toThrow(/HTTP 403/)
    expect(commitCalled).toBe(false)

    const fetchCodeErr = vi.fn(async (input: unknown) => {
      const url = new URL(String(input))
      if (url.pathname === '/alice/resource/prepare_upload') return prepareResponse()
      if (url.pathname === '/top/v1' && url.searchParams.get('Action') === 'ApplyImageUpload') return applyResponse()
      if (url.hostname === 'tos-lf-x.snssdk.com') return Response.json({ code: 4001, message: 'crc mismatch' })
      commitCalled = true
      return commitResponse()
    })
    await expect(uploadDoubaoImages({ cookie: 'sessionid=test' }, [source], { fetchImpl: fetchCodeErr as never }))
      .rejects.toThrow(/code 4001.*crc mismatch/)
    expect(commitCalled).toBe(false)
  })

  it('CommitImageUpload 报错时失败；未返回 ImageUri 时回退到 StoreUri', async () => {
    const fetchCommitErr = vi.fn(async (input: unknown) => {
      const url = new URL(String(input))
      if (url.pathname === '/alice/resource/prepare_upload') return prepareResponse()
      if (url.pathname === '/top/v1' && url.searchParams.get('Action') === 'ApplyImageUpload') return applyResponse()
      if (url.hostname === 'tos-lf-x.snssdk.com') return Response.json({ code: 2000, message: 'Success' })
      return Response.json({ ResponseMetadata: { Error: { Code: 'CommitFailed', Message: 'bad session' } } })
    })
    await expect(uploadDoubaoImages({ cookie: 'sessionid=test' }, [source], { fetchImpl: fetchCommitErr as never }))
      .rejects.toThrow(/CommitFailed: bad session/)

    const fetchFallback = vi.fn(async (input: unknown) => {
      const url = new URL(String(input))
      if (url.pathname === '/alice/resource/prepare_upload') return prepareResponse()
      if (url.pathname === '/top/v1' && url.searchParams.get('Action') === 'ApplyImageUpload') return applyResponse('tos-cn-i-abc/fallback-uri')
      if (url.hostname === 'tos-lf-x.snssdk.com') return Response.json({ code: 2000, message: 'Success' })
      return commitResponse()
    })
    const uploaded = await uploadDoubaoImages({ cookie: 'sessionid=test' }, [source], { fetchImpl: fetchFallback as never })
    expect(uploaded).toEqual([{
      sourceId: 'img-1',
      uri: 'tos-cn-i-abc/fallback-uri',
      name: 'a.png',
      format: 'png',
    }])
  })

  it('内部超时包装为带阶段信息的 TimeoutError；外部 AbortSignal 原样抛出', async () => {
    const fetchTimeout = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input))
      if (url.pathname === '/alice/resource/prepare_upload') return prepareResponse()
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason))
      })
    })
    await expect(uploadDoubaoImages(
      { cookie: 'sessionid=test' },
      [source],
      { fetchImpl: fetchTimeout as never, timeoutMs: 30 },
    )).rejects.toMatchObject({ name: 'TimeoutError', message: expect.stringContaining('申请第 1 张图片上传地址') })

    const controller = new AbortController()
    const callerAbort = new Error('caller cancelled')
    const fetchAbort = vi.fn(async (_input: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal!.reason))
    }))
    const pending = uploadDoubaoImages(
      { cookie: 'sessionid=test' },
      [source],
      { fetchImpl: fetchAbort as never, signal: controller.signal },
    )
    controller.abort(callerAbort)
    await expect(pending).rejects.toBe(callerAbort)
  })
})
