/**
 * GitHub #335：**只有 reasoning 的半截 assistant 消息不得发成 `content: ''`**。
 *
 * ## 报障（2026-12-28，@Doudou-coderer，真机日志齐全）
 *
 * 在某一轮只流出思考内容时点「停止」，历史里留下唯一一条
 * `content=[{type:'reasoning', len:559}]` 的 assistant 消息（无正文、无 tool_calls）。
 * 之后切到 `kimi-k3.2-flash`（buddy 与 workbuddy 两个入口都试过）每轮都回
 * `400 INVALID_REQUEST: 存在空白消息 / a message has empty content`，
 * 而同一份脏历史在 `deepseek-v4.1-flash` 与 ollama 上都正常 ⇒ 是**序列化形态**
 * 撞上了严格上游的空内容校验，不是账号/额度/上游故障。
 *
 * ## 修法（本文件锁的就是它）
 *
 * 正文与 `tool_calls` **都为空** ⇒ 整条不发。有 `tool_calls` 但正文为空的那条
 * **必须保留**（`content: null`）—— 那是 OpenAI 规范里 tool_calls 的正常形态，
 * 删掉会破坏 assistant/tool 配对。
 *
 * ## ⚠️ 为什么必须**跨四个序列化器**一起锁
 *
 * 同一行判据在仓库里有四处逐字相同（buddy / lobsterai / openai-compat / trae），
 * 只修一家等于「换一家渠道继续复发」。这里对四家喂同一份历史，逐家断言。
 */
import { describe, expect, it } from 'vitest'
import { serializeMessages as serializeBuddy } from '../../src/buddy-adapter.js'
import { serializeMessages as serializeOpenAiCompat } from '../../src/openai-compat.js'
import { serializeMessages as serializeLobsterai } from '../../src/lobsterai-adapter.js'
import { serializeTraeMessages } from '../../src/trae-adapter.js'

const user = (text: string) => ({ role: 'user', content: [{ type: 'text', text }] })
/** 只有 reasoning 的半截 assistant（用户点「停止」后的真实形态）。 */
const reasoningOnly = () => ({ role: 'assistant', content: [{ type: 'reasoning', text: '我应该先算 1+1。' }] })
/** 正文 + 工具调用（正常形态，必须保留）。 */
const textAndToolCall = () => ({
  role: 'assistant',
  content: [
    { type: 'text', text: '我先查一下。' },
    { type: 'tool-call', id: 'call-1', name: 'read_file', arguments: '{"path":"a.txt"}' },
  ],
})
const toolResult = () => ({
  role: 'tool',
  toolCallId: 'call-1',
  content: [{ type: 'text', text: 'file body' }],
})

const serializers: Array<[string, (messages: unknown[]) => Array<Record<string, unknown>>]> = [
  ['buddy', (m) => serializeBuddy(m as never, undefined, 'buddy')],
  ['openai-compat', (m) => serializeOpenAiCompat(m as never)],
  ['lobsterai', (m) => serializeLobsterai(m as never)],
  ['trae', (m) => serializeTraeMessages(m as never)],
]

describe('GitHub #335：reasoning-only 的 assistant 半截消息必须整条丢弃', () => {
  it.each(serializers)('★ %s：脏历史里那条不产生空的 assistant 消息', (_name, serialize) => {
    const wire = serialize([user('1+1=?'), reasoningOnly(), user('继续')])
    const assistants = wire.filter((m) => m.role === 'assistant')
    expect(assistants, '只剩 reasoning 的 assistant 不得出现在 wire 里').toHaveLength(0)
    // ⚠️ 关键判据：**不得**出现 content 为空串的 assistant（正是上游 400 的触发形态）
    for (const m of wire) {
      if (m.role !== 'assistant') continue
      expect(m.content, 'assistant 的 content 不得是空串').not.toBe('')
    }
    // 其余消息必须原样保留（不能顺手把 user 也吞了）
    expect(wire.filter((m) => m.role === 'user')).toHaveLength(2)
  })

  it.each(serializers)('★ %s：有 tool_calls 但无正文的 assistant 必须保留且 content=null', (_name, serialize) => {
    // 单条 assistant 消息（无正文）在**没有工具结果**时会被配对逻辑剔除，
    // 那是既有语义，不是本用例的对象；这里给完整配对。
    const wire = serialize([
      user('读一下 a.txt'),
      { role: 'assistant', content: [{ type: 'tool-call', id: 'call-1', name: 'read_file', arguments: '{"path":"a.txt"}' }] },
      toolResult(),
    ])
    const assistants = wire.filter((m) => m.role === 'assistant')
    expect(assistants, '工具调用那条必须保留').toHaveLength(1)
    expect(assistants[0]?.content, '纯 tool_calls 的 assistant content 必须是 null').toBeNull()
  })

  it.each(serializers)('★ %s：正常正文的 assistant 逐字节不变（含工具调用）', (_name, serialize) => {
    const wire = serialize([user('读一下 a.txt'), textAndToolCall(), toolResult()])
    const assistants = wire.filter((m) => m.role === 'assistant')
    expect(assistants).toHaveLength(1)
    expect(String(assistants[0]?.content)).toContain('我先查一下。')
  })

  /**
   * ⚠️ **字符串 content 的 assistant 不得被这条修法牵连**（实测踩到）：
   * 本层的块提取只认数组，`content: '这是旧图'` 会得到空块列表 ⇒ text 为空。
   * 若判据写成「text 为空且无 tool_calls 就丢」，这类消息会被静默删除，
   * 而 trae 的「当前轮」判定依赖 assistant 在历史里的位置 ⇒ 历史轮图片被重跑上传
   * （`trae-agent-task.spec.ts` 的 E 端到端用例当场变红）。
   */
  it.each(serializers)('★ %s：字符串 content 的 assistant 必须保留（不被当空正文丢掉）', (_name, serialize) => {
    const wire = serialize([user('起点'), { role: 'assistant', content: '这是旧图' }, user('继续')])
    const assistants = wire.filter((m) => m.role === 'assistant')
    expect(assistants, '字符串 content 的 assistant 不得被删除').toHaveLength(1)
  })

  it.each(serializers)('★ %s：整段历史只有 user 时不受影响', (_name, serialize) => {
    const wire = serialize([user('你好')])
    expect(wire).toHaveLength(1)
    expect(wire[0]?.role).toBe('user')
  })
})
