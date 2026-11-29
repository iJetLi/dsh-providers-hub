/**
 * ⚠️⚠️ **带工具就当场报错，绝不静默丢弃**（2026-11-29，Gitee IKYQ5C）。
 *
 * ## 现场（报障者证据链完整）
 *
 * 宿主把 **106 个工具定义**（序列化 73,581 B）塞进 `options.tools`，本适配器
 * **一个都不上行**，但**也没人告诉模型「你没有工具」** ⇒ 模型据训练分布
 * **编了一份「已完成」的执行摘要**（246 字，声称写完文件、跑过截图自检），
 * 而本机**零产出**、会话里 `tool-call` 块 **0 个**。
 *
 * ⚠️ 现状是**最坏的形态**：请求成功、回复体面、用户以为活干完了。
 * 报错至少给的是可行动的信息。
 */
import { describe, expect, it, vi } from 'vitest'
import { DoubaoAdapter } from '../../src/doubao-adapter.js'

function makeAdapter(fetchImpl: unknown): DoubaoAdapter {
  return new DoubaoAdapter({
    credentialRef: { name: 'DOUBAO_ACCOUNT_TEST' } as never,
    slots: async () => [{ accountId: 'a1', credential: { cookie: 'c', sgcookie: 's' } as never }],
    fetchImpl,
  } as never)
}

const htmlResponse = () => new Response('', { status: 200, headers: { 'content-type': 'text/event-stream' } })

describe('⚠️⚠️ 豆包带工具必须 fail-fast（IKYQ5C）', () => {
  it('★★★ 带 106 个工具 ⇒ 抛 INVALID_REQUEST，且文案点明「不支持工具调用」', async () => {
    const fetchImpl = vi.fn(async () => htmlResponse())
    const adapter = makeAdapter(fetchImpl)
    const tools = Array.from({ length: 106 }, (_, i) => ({
      name: `tool_${i}`,
      description: 'd',
      parameters: { type: 'object', properties: {} },
    }))
    let caught: unknown
    try {
      for await (const _ of adapter.stream({
        model: 'person-deepseek-v4-1-flash-261017',
        messages: [{ role: 'user', content: [{ type: 'text', text: '做一个测试网页' }] }],
        tools,
      } as never)) { /* 不应产出任何 chunk */ }
    } catch (error) {
      caught = error
    }
    expect(caught, '★ 带工具必须抛错，不得静默丢弃').toBeDefined()
    const err = caught as { message?: string; code?: string }
    expect(String(err.message)).toContain('不支持工具调用')
    expect(String(err.message)).toContain('106')
    // 不可重试：让用户立刻知道该换渠道，而不是白重试 5 次
    expect(String(err.code)).toBe('INVALID_REQUEST')
    /**
     * ⚠️ 不断言「fetch 一次都没调」—— `modelForCall` 会**拉模型目录**（那也是 fetch）。
     * 真正要锁的是：**没有发推理请求**（不含 `chat/completions` 一类路径）。
     */
    const urls = (fetchImpl as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .map((c) => String(c[0] ?? ''))
    expect(urls.some((u) => /chat|completion|generation/i.test(u)), '★ 不得发出推理请求').toBe(false)
  })

  it('★★ 不带工具 ⇒ 正常放行（不得误伤纯文本问答）', async () => {
    const fetchImpl = vi.fn(async () => htmlResponse())
    const adapter = makeAdapter(fetchImpl)
    let caught: unknown
    try {
      for await (const _ of adapter.stream({
        model: 'person-deepseek-v4-1-flash-261017',
        messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }],
      } as never)) { /* 空流 */ }
    } catch (error) {
      caught = error
    }
    // 允许因「空流/其他原因」失败，但**不得**是「不支持工具调用」那条
    expect(String((caught as { message?: string })?.message ?? '')).not.toContain('不支持工具调用')
  })
})
