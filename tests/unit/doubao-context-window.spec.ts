/**
 * ★★★ **豆包适配器必须返回 `context.contextWindow`**（2026-11-29，GitHub issue #200）。
 *
 * ## 报障
 *
 * ```
 * Cannot switch to doubao/<model>: context compaction failed:
 * compaction-basic: no context capacity for doubao/<model>;
 * configure contextWindow on that adapter model
 * ```
 *
 * 失败发生在**发送任何请求之前的压缩预检阶段** ⇒ 豆包渠道的模型
 * **完全无法通过模型切换选用**。
 *
 * ## 为什么不能像 2026-11-23 那样留 `undefined`
 *
 * 那次修的是「`contextWindow ?? 131_072` 把没有依据的数字当成实测值」—— 方向对。
 * 但如果就此返回 `undefined`，DSH 压缩引擎**直接抛错**，等于把「虚构」
 * 换成「不可用」，**更糟**。
 *
 * ⇒ 正确形态是 issue 自己说的：**远端真实值优先，缺失时走保守兜底**。
 */
import { describe, expect, it, vi } from 'vitest'
import {
  DOUBAO_CONTEXT_WINDOW_FALLBACK,
  DOUBAO_INPUT_TOO_LONG_CODE,
  DoubaoAdapter,
  estimateDoubaoBodyTokens,
} from '../../src/doubao-adapter.js'
import { doubaoTotalWindowSize } from '../../src/doubao-upstream.js'
import { LlmError } from '../../src/llm-error-compat.js'

function makeAdapter(): DoubaoAdapter {
  return new DoubaoAdapter({
    credentialRef: { name: 'DOUBAO_ACCOUNT_TEST' } as never,
    slots: async () => [{ accountId: 'a1', credential: { cookie: 'c', sgcookie: 's' } as never }],
    fetchImpl: vi.fn(async () => new Response('', { status: 200 })) as never,
  } as never)
}

const remote = (extra: Record<string, unknown> = {}) => ({
  key: 'person-deepseek-v4-1-flash-261017',
  name: 'DeepSeek V4.1 Flash',
  modeId: '3',
  tags: [],
  ...extra,
})

describe('★★★ 豆包 resolvedModel 必须带 contextWindow（issue #200）', () => {
  it('★★★ 兜底：远端读不到窗口 ⇒ 返回**正整数**兜底值（否则压缩预检直接抛错）', () => {
    const resolved = (makeAdapter() as never as {
      resolvedModel: (p: string, m: unknown) => { context?: { contextWindow?: number } }
    }).resolvedModel('doubao', remote())
    expect(resolved.context, '★ 必须返回 context 对象').toBeDefined()
    const window = resolved.context?.contextWindow
    expect(typeof window).toBe('number')
    // DSH 硬要求正整数：0 / 负 / undefined / NaN 都会让模型切换失败
    expect(window).toBe(DOUBAO_CONTEXT_WINDOW_FALLBACK)
    expect(Number.isInteger(window)).toBe(true)
    expect(window! > 0).toBe(true)
  })

  it('★★★ 远端优先：上游给了 total_window_size ⇒ 用真实值，不用兜底', () => {
    const resolved = (makeAdapter() as never as {
      resolvedModel: (p: string, m: unknown) => { context?: { contextWindow?: number } }
    }).resolvedModel('doubao', remote({ contextWindow: 262_144 }))
    expect(resolved.context?.contextWindow).toBe(262_144)
    expect(resolved.context?.contextWindow).not.toBe(DOUBAO_CONTEXT_WINDOW_FALLBACK)
  })
})

describe('★★★ 目录外 id **不得**编造 contextWindow（issue #206）', () => {
  /**
   * master（`f300fa18`）上 `model-catalog-parity` **确定性红**：
   * `doubao 给未知 id 编造了 contextWindow: expected { contextWindow: 128000 } to be undefined`。
   * 根因是 `resolvedModel` 无条件套兜底，而 `resolveRemoteModel` 给目录外 id 合成的条目
   * 本来就没有窗口。修法：合成条目带 `synthesized: true`，兜底只对**非合成**条目生效。
   *
   * 为什么不干脆给 doubao 加对拍例外：那三家的例外理由是「窗口全部来自本地静态表 +
   * 缺窗口会让 ContextMeter 整条消失」；**doubao 远端是下发窗口的**（#200），
   * 目录外 id 我们根本不知道它多大 ⇒ 编造会让占用条按错的百分比渲染。
   */
  it('★★★ 合成条目（目录外 id）⇒ context 整块省略，绝不编 128000', () => {
    const resolved = (makeAdapter() as never as {
      resolvedModel: (p: string, m: unknown) => { context?: { contextWindow?: number } }
    }).resolvedModel('doubao', { ...remote({ key: 'totally-unknown-model' }), synthesized: true })
    expect(resolved.context, '★ 目录外 id 不得带 context（编造窗口 = parity 必红）').toBeUndefined()
  })

  it('★★ 对照：目录内但远端没给窗口 ⇒ 仍然兜底（#200 的修法不得被本次改回）', () => {
    const resolved = (makeAdapter() as never as {
      resolvedModel: (p: string, m: unknown) => { context?: { contextWindow?: number } }
    }).resolvedModel('doubao', remote())
    expect(resolved.context?.contextWindow, '★ 目录内缺窗口必须仍兜底，否则 #200 复发')
      .toBe(DOUBAO_CONTEXT_WINDOW_FALLBACK)
  })
})

describe('★★ doubaoTotalWindowSize（解析上游 model_extra_params）', () => {
  it('★★★ 正常读取 total_window_size', () => {
    expect(doubaoTotalWindowSize({ total_window_size: 262_144 })).toBe(262_144)
    expect(doubaoTotalWindowSize({ total_window_size: '131072' })).toBe(131_072)
  })

  it('★★ 三种「读不到」都返 undefined，绝不造数', () => {
    expect(doubaoTotalWindowSize(undefined)).toBeUndefined()
    expect(doubaoTotalWindowSize(null)).toBeUndefined()
    expect(doubaoTotalWindowSize({})).toBeUndefined()
    expect(doubaoTotalWindowSize({ total_window_size: 0 })).toBeUndefined()
    expect(doubaoTotalWindowSize({ total_window_size: -1 })).toBeUndefined()
    expect(doubaoTotalWindowSize({ total_window_size: 'abc' })).toBeUndefined()
    expect(doubaoTotalWindowSize('not-an-object')).toBeUndefined()
  })
})

describe('★★★ 豆包上游错误 613020001 在超长输入下归因 CONTEXT_WINDOW_EXCEEDED', () => {
  const errFrame = `id: 1\nevent: SSE_ERROR\ndata: ${JSON.stringify({ code: DOUBAO_INPUT_TOO_LONG_CODE, message: '' })}\n\n`

  async function runWithText(text: string): Promise<unknown> {
    const adapter = new DoubaoAdapter({
      credentialRef: { name: 'DOUBAO_ACCOUNT_TEST' } as never,
      slots: async () => [{ accountId: 'a1', credential: { cookie: 'sessionid=fake', sgcookie: 's' } as never }],
      fetchImpl: vi.fn(async () => new Response(errFrame, { status: 200 })) as never,
    } as never)
    try {
      for await (const _ of adapter.stream({
        provider: 'doubao',
        model: 'person-glm-5-3-flash-261111',
        messages: [{ role: 'user', content: [{ type: 'text', text }] }] as never,
      } as never)) {
      }
      return undefined
    } catch (error) {
      return error
    }
  }

  /**
   * ⚠️⚠️ **中文场景才是主力，且原来的估算器对它等于不存在**（2026-12-27 对抗审计 P0）。
   *
   * 旧实现 `ceil(body.length / 4)`：128k 窗口下的中文对话（约 13 万字，**真实已超窗口**）
   * 估出来只有 32k token，永远低于门槛 96k ⇒ 613020001 永远归 `SERVER`
   * ⇒ 宿主不压缩、只白重试 5 轮。按窗口反算：32k/128k/256k 窗口分别需要
   * 96k/384k/384k 个**中文字**才能触发 —— 前两档根本不可能达到。
   *
   * 现在按 CJK 1 token/字 + 其余 4 字符/token，这条用例锁住中文路径。
   */
  it('★★ 中文超长（13 万字 ≈ 真实超窗）⇒ 同样归 CONTEXT_WINDOW_EXCEEDED（旧估算器在此恒 SERVER）', async () => {
    const chinese = '这是一段很长的中文输入，用于验证按字估算而不是按字节估算。'.repeat(5_000)
    expect(chinese.length).toBeGreaterThan(120_000)
    expect(estimateDoubaoBodyTokens(chinese), '中文必须按 ≈1 token/字 估').toBeGreaterThan(96_000)
    const err = await runWithText(chinese)
    expect(err).toBeInstanceOf(LlmError)
    expect((err as LlmError).code).toBe('CONTEXT_WINDOW_EXCEEDED')
  })

  it('超长输入命中 613020001 ⇒ 抛 CONTEXT_WINDOW_EXCEEDED 而非 SERVER', async () => {
    const hugeText = 'a'.repeat(420_000)
    expect(estimateDoubaoBodyTokens(hugeText)).toBeGreaterThanOrEqual(100_000)
    const err = await runWithText(hugeText)
    expect(err).toBeInstanceOf(LlmError)
    expect((err as LlmError).code).toBe('CONTEXT_WINDOW_EXCEEDED')
    expect((err as LlmError).message).toContain(String(DOUBAO_INPUT_TOO_LONG_CODE))
  })

  it('短输入命中 613020001 ⇒ 保持 SERVER，不误触发压缩', async () => {
    const err = await runWithText('hello')
    expect(err).toBeInstanceOf(LlmError)
    expect((err as LlmError).code).toBe('SERVER')
    expect((err as LlmError).message).toContain(String(DOUBAO_INPUT_TOO_LONG_CODE))
  })
})
