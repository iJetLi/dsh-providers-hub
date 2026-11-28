/**
 * ★★★ **豆包会话复用 + 增量**（2026-11-29，GitHub issue #194）。
 *
 * ## 报障原文
 *
 * > `buildDoubaoChatBody()` 把 `conversation_id` 恒设为空串、`need_create_conversation`
 * > 恒为 `true`，且从不解析 `SSE_ACK` 里回传的 `conversation_id`。
 * > 结果每轮请求都在豆包侧新建一个会话。
 *
 * ⚠️ **`need_create_conversation` 是硬开关**（报障者实测）：传了 `conversation_id`
 * 但这一位仍是 `true` 时，服务端**无视它另建新会话**：
 *
 * ```
 * needCreate=true,  conv=''                → conv=38000000000000003
 * needCreate=true,  conv=38000000000000003 → conv=38000000000000002   ← 另建，上下文丢失
 * needCreate=false, conv=38000000000000002 → 沿用
 * ```
 *
 * ⚠️ **两条必须一起改**：只加复用 ⇒ 历史重复（模型会把同一条 user 消息列两次）；
 * 只发增量 ⇒ 丢上下文。
 */
import { describe, expect, it, beforeEach } from 'vitest'
import {
  buildDoubaoChatBody,
  doubaoAckConversationIdOf,
  doubaoStreamErrorOf,
} from '../../src/doubao-adapter.js'
import {
  doubaoConversationKeyOf,
  getDoubaoConversation,
  resetDoubaoConversationCacheForTest,
  setDoubaoConversation,
} from '../../src/doubao-conversation.js'
import type { DoubaoRemoteModel } from '../../src/doubao-upstream.js'

const remote: DoubaoRemoteModel = { key: 'glm-5.3', name: 'GLM-5.3', modeId: '1', tags: [] }
const options = (texts: string[]) => ({
  model: 'glm-5.3',
  system: 'sys',
  messages: texts.map((t) => ({ role: 'user' as const, content: [{ type: 'text' as const, text: t }] })),
})

describe('★★★ 豆包会话复用（issue #194）', () => {
  beforeEach(() => resetDoubaoConversationCacheForTest())

  it('★★★ 首轮（无 session）⇒ conversation_id 空 + need_create_conversation true', () => {
    const body = JSON.parse(buildDoubaoChatBody(options(['你好']) as never, remote)) as {
      client_meta: { conversation_id: string }
      option: { need_create_conversation: boolean }
    }
    expect(body.client_meta.conversation_id).toBe('')
    expect(body.option.need_create_conversation).toBe(true)
  })

  it('★★★ 命中会话 ⇒ conversation_id 带上 + need_create_conversation **false**', () => {
    const body = JSON.parse(buildDoubaoChatBody(
      options(['你好', '继续']) as never,
      remote,
      { conversationId: '38000000000000004', sentMessageCount: 1 },
    )) as {
      client_meta: { conversation_id: string }
      option: { need_create_conversation: boolean }
    }
    expect(body.client_meta.conversation_id).toBe('38000000000000004')
    // ⚠️ 这一格是硬开关：true 会让服务端无视上面的 id 另建新会话
    expect(body.option.need_create_conversation).toBe(false)
  })

  it('★★★ 命中会话 ⇒ 只发**增量**（不得把全量历史再压一遍）', () => {
    const body = JSON.parse(buildDoubaoChatBody(
      options(['第一条', '第二条', '第三条']) as never,
      remote,
      { conversationId: '38000000000000004', sentMessageCount: 2 },
    )) as { messages: Array<{ content_block: Array<{ content: { text_block: { text: string } } }> }> }
    const text = body.messages[0]!.content_block[0]!.content.text_block.text
    // 已发过的前两条**不得**再出现（否则历史进上下文两次 ⇒ 报障者实测模型会重复列出）
    expect(text).not.toContain('第一条')
    expect(text).not.toContain('第二条')
    expect(text).toContain('第三条')
    // ⚠️ 命中时 `system` 也不重发（服务端已记着）
    expect(text).not.toContain('sys')
  })

  it('★★ 首轮（无 session）⇒ 发**全量**且带 system', () => {
    const body = JSON.parse(buildDoubaoChatBody(options(['第一条', '第二条']) as never, remote)) as {
      messages: Array<{ content_block: Array<{ content: { text_block: { text: string } } }> }>
    }
    const text = body.messages[0]!.content_block[0]!.content.text_block.text
    expect(text).toContain('第一条')
    expect(text).toContain('第二条')
    expect(text).toContain('sys')
  })

  it('★★★ 条数对不上（sentMessageCount ≥ 实际）⇒ 退回全量，不得丢上下文', () => {
    const body = JSON.parse(buildDoubaoChatBody(
      options(['只有一条']) as never,
      remote,
      { conversationId: '38000000000000004', sentMessageCount: 99 },
    )) as {
      messages: Array<{ content_block: Array<{ content: { text_block: { text: string } } }> }>
      option: { need_create_conversation: boolean }
    }
    const text = body.messages[0]!.content_block[0]!.content.text_block.text
    expect(text, '★ 判不准必须退回全量（宁可重复也不能丢上下文）').toContain('只有一条')
    expect(body.option.need_create_conversation).toBe(true)
  })
})

describe('★★ SSE_ACK 解析', () => {
  it('★★★ 取 ack_client_meta.conversation_id', () => {
    const id = doubaoAckConversationIdOf(JSON.stringify({
      ack_client_meta: { conversation_id: '38000000000000004', section_id: '38000000000000005' },
    }))
    expect(id).toBe('38000000000000004')
  })

  it('★★ 形状不符 / 空串 ⇒ undefined（ACK 是增强信息，解析失败不该让整轮挂掉）', () => {
    expect(doubaoAckConversationIdOf('not json')).toBeUndefined()
    expect(doubaoAckConversationIdOf('{}')).toBeUndefined()
    expect(doubaoAckConversationIdOf(JSON.stringify({ ack_client_meta: { conversation_id: '  ' } }))).toBeUndefined()
    expect(doubaoAckConversationIdOf(JSON.stringify({ ack_client_meta: null }))).toBeUndefined()
  })
})

describe('★★ 上游错误帧的 error_code / error_msg', () => {
  it('★★★ 必须识别 error_code（原来只认 code ⇒ 这种帧被当成「不是错误」吞掉）', () => {
    const err = doubaoStreamErrorOf(JSON.stringify({ error_code: 718013001, error_msg: '会话已失效' }))
    expect(err).toBeDefined()
    expect(err?.code).toBe(718013001)
    expect(err?.message).toBe('会话已失效')
  })

  it('★★ 既有 code / msg 仍工作（不得回归）', () => {
    expect(doubaoStreamErrorOf(JSON.stringify({ code: 710022004, msg: '当前对话人数过多' }))?.code).toBe(710022004)
    expect(doubaoStreamErrorOf(JSON.stringify({ code: 710022004, message: 'x' }))?.message).toBe('x')
  })
})

describe('★★ 会话缓存', () => {
  it('★★★ 不同账号 / 不同会话的键必须不同（否则两个对话会串上下文）', () => {
    expect(doubaoConversationKeyOf('a1', 's1')).not.toBe(doubaoConversationKeyOf('a2', 's1'))
    expect(doubaoConversationKeyOf('a1', 's1')).not.toBe(doubaoConversationKeyOf('a1', 's2'))
  })

  it('★★ 过期即未命中（避免对着失效 id 反复撞 718013001）', () => {
    const key = doubaoConversationKeyOf('a1', 's1')
    setDoubaoConversation(key, { conversationId: 'c1', sentUserCount: 1 }, 1000)
    expect(getDoubaoConversation(key, 1000)).toBeDefined()
    // 超过 TTL 30 分钟
    expect(getDoubaoConversation(key, 1000 + 31 * 60 * 1000)).toBeUndefined()
  })

  it('★★ sessionId 缺失时退化成单槽（仍比每轮新建好）', () => {
    expect(doubaoConversationKeyOf('a1', undefined)).toBe(doubaoConversationKeyOf('a1', ''))
  })
})
