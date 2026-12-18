import { existsSync } from 'node:fs'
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
  buildDoubaoImageAttachmentBlock,
  doubaoCookieParams,
  doubaoInputModalities,
  doubaoUploadUriOf,
  uploadDoubaoImagesViaBrowser,
  type DoubaoImageSource,
  type DoubaoImageUploadSession,
} from '../../src/doubao-image.js'
import type { CdpEvent } from '../../src/chromium-session.js'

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
})

describe('豆包官方页面上传器', () => {
  it('Cookie 域与 secure 映射沿用历史实测', () => {
    expect(doubaoCookieParams('sessionid=a=b; msToken=m; ttwid=t; odd')).toEqual([
      { name: 'sessionid', value: 'a=b', domain: '.doubao.com', path: '/', secure: false, httpOnly: false },
      { name: 'msToken', value: 'm', domain: '.bytedance.com', path: '/', secure: false, httpOnly: false },
      { name: 'ttwid', value: 't', domain: '.doubao.com', path: '/', secure: true, httpOnly: false },
    ])
  })

  it('只从 /upload/v1/ URL 提取带斜杠的资源 URI', () => {
    expect(doubaoUploadUriOf('https://tos.example/upload/v1/tos-cn-i-a9rns2rl98/a.png?x=1'))
      .toBe('tos-cn-i-a9rns2rl98/a.png')
    expect(doubaoUploadUriOf('https://tos.example/other/a.png')).toBeUndefined()
    expect(doubaoUploadUriOf('https://tos.example/upload/v1/a.png')).toBeUndefined()
  })

  function fakeSession(behavior: {
    status?: number
    finish?: boolean
    emit?: boolean
    respond?: boolean
    skipDrops?: number
  } = {}) {
    const listeners = new Set<(event: CdpEvent) => void>()
    const calls: Array<{ method: string; params: Record<string, unknown>; sessionId?: string }> = []
    const files: string[] = []
    let dropCount = 0
    const session = {
      cdp: undefined as unknown,
      disposed: 0,
      async start() {},
      dispose() { session.disposed += 1 },
    }
    const emit = (method: string, params: Record<string, unknown>) => {
      for (const listener of [...listeners]) listener({ method, params, sessionId: 'page-session' })
    }
    const cdp = {
      async send(method: string, params: Record<string, unknown> = {}, _timeout?: number, sessionId?: string) {
        calls.push({ method, params, ...(sessionId === undefined ? {} : { sessionId }) })
        if (method === 'Target.createTarget') return { targetId: 'page-target' }
        if (method === 'Target.attachToTarget') return { sessionId: 'page-session' }
        if (method === 'Runtime.evaluate') return { result: { value: { x: 20, y: 30 } } }
        if (method === 'Input.dispatchDragEvent') {
          if (params.type === 'drop') {
            dropCount += 1
            const file = ((params.data as { files: string[] }).files)[0]!
            files.push(file)
            expect(existsSync(file)).toBe(true)
            if (behavior.emit !== false && dropCount > (behavior.skipDrops ?? 0)) queueMicrotask(() => {
              emit('Network.requestWillBeSent', {
                requestId: 'upload-1',
                request: { method: 'POST', url: 'https://tos.example/upload/v1/tos-cn-i-a9rns2rl98/abc.png?x=1' },
              })
              if (behavior.respond !== false) {
                emit('Network.responseReceived', {
                  requestId: 'upload-1', response: { status: behavior.status ?? 200 },
                })
                if (behavior.finish !== false) emit('Network.loadingFinished', { requestId: 'upload-1' })
              }
            })
          }
        }
        return {}
      },
      subscribe(listener: (event: CdpEvent) => void) {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    }
    session.cdp = cdp
    return { session: session as unknown as DoubaoImageUploadSession, calls, files, listeners }
  }

  const source: DoubaoImageSource = {
    sourceId: 'img-1', data: PNG_BYTES, mediaType: 'image/png', format: 'png', name: 'a.png',
  }

  it('先注入 Cookie 再开页面；拖放后等成功响应和 loadingFinished 才返回并清理', async () => {
    const fake = fakeSession()
    const uploaded = await uploadDoubaoImagesViaBrowser(
      { cookie: 'sessionid=test' },
      [source],
      { sessionFactory: () => fake.session },
    )
    expect(uploaded).toEqual([{
      sourceId: 'img-1', uri: 'tos-cn-i-a9rns2rl98/abc.png', name: 'a.png', format: 'png',
    }])
    const methods = fake.calls.map((call) => call.method)
    expect(methods.indexOf('Storage.setCookies')).toBeLessThan(methods.indexOf('Target.createTarget'))
    expect(fake.calls.filter((call) => call.method === 'Input.dispatchDragEvent').map((call) => call.params.type))
      .toEqual(['dragEnter', 'dragOver', 'drop'])
    expect(fake.calls.filter((call) => ['Network.enable', 'Runtime.enable', 'Input.dispatchDragEvent'].includes(call.method))
      .every((call) => call.sessionId === 'page-session')).toBe(true)
    expect(fake.listeners.size).toBe(0)
    expect(fake.files.every((file) => !existsSync(file))).toBe(true)
    expect((fake.session as unknown as { disposed: number }).disposed).toBe(1)
  })

  it('第一次拖放被忽略时，只在尚未见请求的前提下重试第二次', async () => {
    const fake = fakeSession({ skipDrops: 1 })
    const uploaded = await uploadDoubaoImagesViaBrowser(
      { cookie: 'sessionid=test' },
      [source],
      { sessionFactory: () => fake.session, timeoutMs: 5_000 },
    )
    expect(uploaded[0]?.uri).toBe('tos-cn-i-a9rns2rl98/abc.png')
    expect(fake.calls.filter((call) => call.method === 'Input.dispatchDragEvent').map((call) => call.params.type))
      .toEqual(['dragEnter', 'dragOver', 'drop', 'dragEnter', 'dragOver', 'drop'])
    expect(fake.files.every((file) => !existsSync(file))).toBe(true)
    expect((fake.session as unknown as { disposed: number }).disposed).toBe(1)
  })

  it('只有 requestWillBeSent 不算完成；超时也清理临时文件与浏览器', async () => {
    const fake = fakeSession({ respond: false })
    await expect(uploadDoubaoImagesViaBrowser(
      { cookie: 'sessionid=test' },
      [source],
      { sessionFactory: () => fake.session, timeoutMs: 1_500 },
    )).rejects.toMatchObject({ name: 'TimeoutError', message: expect.stringContaining('对象存储完成事件') })
    expect(fake.files.every((file) => !existsSync(file))).toBe(true)
    expect(fake.listeners.size).toBe(0)
    expect((fake.session as unknown as { disposed: number }).disposed).toBe(1)
  })

  it('对象存储非 2xx 明确失败，不返回 URI', async () => {
    const fake = fakeSession({ status: 403 })
    await expect(uploadDoubaoImagesViaBrowser(
      { cookie: 'sessionid=test' },
      [source],
      { sessionFactory: () => fake.session },
    )).rejects.toThrow(/403/)
    expect(fake.files.every((file) => !existsSync(file))).toBe(true)
    expect((fake.session as unknown as { disposed: number }).disposed).toBe(1)
  })
})
