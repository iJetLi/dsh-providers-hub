/**
 * `tokensOfText` 的**精确值**表（2026-12-28 双审 a1029adv 要求补）。
 *
 * ## 为什么必须是精确值
 *
 * 原来只有一条 `'一'.repeat(120_000) >= 110_000` 的下界断言。对抗审计实测：
 * 把 CJK 系数改成 **100**、或把判据改成 `ch === '一'`，`tests/unit/trae*`（15 files / 672 tests）
 * 与 `tests/unit/buddy*`（22 files / 944 tests）**全绿** —— 也就是说这条「中文要按字计」
 * 的修法实际上**没有守卫**。这里用精确值把口径钉死。
 *
 * ## 口径（保守方向：高估比低估安全）
 *
 * - CJK 统一表意（含扩展 A/B+）、CJK 标点、假名、韩文音节、全角形式 ⇒ **1 token/码点**；
 * - 其余 ⇒ **4 码点/token**（注意是**码点**，不是 UTF-16 单元：emoji/扩展 B 不再被拆半）；
 * - 结果向上取整（单串）。
 */
import { describe, expect, it } from 'vitest'
import { tokensOfText } from '../../src/token-estimate.js'

describe('tokensOfText：按码点 + CJK/宽字符加权', () => {
  const cases: Array<[string, string, number]> = [
    ['纯 ASCII 400', 'a'.repeat(400), 100],
    ['纯中文 100', '中'.repeat(100), 100],
    ['中文标点 100（全角逗号句号）', '，。'.repeat(50), 100],
    ['全角字母数字 11', 'ＡＢ１２３４５６７８９', 11],
    ['平假名 10', 'あ'.repeat(10), 10],
    ['韩文 10', '한'.repeat(10), 10],
    ['emoji 100（代理对，按码点）', '😀'.repeat(100), 100],
    ['CJK 扩展 B 10（U+20000，代理对）', '𠀀'.repeat(10), 10],
    ['中英混排「中文abc」×100', '中文abc'.repeat(100), 275],
    ['空串', '', 0],
  ]

  it.each(cases)('%s ⇒ %i', (_name, text, expected) => {
    expect(tokensOfText(text)).toBe(expected)
  })

  it('★ 单调性：同一段文本里把 ASCII 换成中文，估算只能变大', () => {
    const ascii = tokensOfText('a'.repeat(400))
    const mixed = tokensOfText('a'.repeat(300) + '中'.repeat(100))
    const chinese = tokensOfText('中'.repeat(400))
    expect(ascii).toBeLessThan(mixed)
    expect(mixed).toBeLessThan(chinese)
  })

  it('★★ 长中文标点/emoji 必须越过 110k 闸门（旧口径只估 65k / 100k）', () => {
    expect(tokensOfText('，。'.repeat(130_000))).toBeGreaterThanOrEqual(110_000)
    expect(tokensOfText('😀'.repeat(130_000))).toBeGreaterThanOrEqual(110_000)
  })
})
