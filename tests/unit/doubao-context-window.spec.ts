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
import { DOUBAO_CONTEXT_WINDOW_FALLBACK, DoubaoAdapter } from '../../src/doubao-adapter.js'
import { doubaoTotalWindowSize } from '../../src/doubao-upstream.js'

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
