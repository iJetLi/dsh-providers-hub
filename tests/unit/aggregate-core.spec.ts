import { describe, expect, it } from 'vitest'
import {
  NEVER,
  UNUSABLE,
  interleaveByProvider,
  pickSoonestProvider,
  priceFactorFromName,
  rankCandidates,
} from '../../src/aggregate-core.js'

describe('pickSoonestProvider（从 auto-adapter 抽出，行为必须不变）', () => {
  it('剔除 UNUSABLE，其余按失效时刻升序', () => {
    expect(pickSoonestProvider([['a', 300], ['b', UNUSABLE], ['c', 100]])).toBe('c')
  })

  it('全部 NEVER 时仍选出一个（NEVER 不是「没选中」的哨兵）', () => {
    expect(pickSoonestProvider([['a', NEVER], ['b', NEVER]])).toBe('a')
  })

  it('全部 UNUSABLE 时返回 undefined', () => {
    expect(pickSoonestProvider([['a', UNUSABLE], ['b', UNUSABLE]])).toBeUndefined()
  })

  it('并列时保留先出现的', () => {
    expect(pickSoonestProvider([['a', 100], ['b', 100]])).toBe('a')
  })
})

describe('priceFactorFromName（必须要求分隔符，否则模型名里的 x 会被当倍率）', () => {
  it('无倍率标注的名字返回 Infinity', () => {
    expect(priceFactorFromName('Spark X2.5')).toBe(Number.POSITIVE_INFINITY)
    expect(priceFactorFromName('GPT-X5')).toBe(Number.POSITIVE_INFINITY)
    expect(priceFactorFromName('Grok x4')).toBe(Number.POSITIVE_INFINITY)
  })

  it('真实倍率标注能解析（含促销箭头，取右侧）', () => {
    expect(priceFactorFromName('DeepSeek V4 Flash 0731 · x3.0')).toBe(3)
    expect(priceFactorFromName('GLM-5-3-Flash · x0.2→x0.1')).toBe(0.1)
    expect(priceFactorFromName('豆包 2.1 Lite · 限时优惠 · x0.01')).toBe(0.01)
    expect(priceFactorFromName('豆包 2.1 Pro · x0.65')).toBe(0.65)
  })

  it('「免费」按 0 算', () => {
    expect(priceFactorFromName('SenseNova-6.8-Flash · 免费')).toBe(0)
  })
})

describe('rankCandidates：临期升序 → 同档倍率升序 → 声明顺序兜底', () => {
  it('先按 expires 升序（临期优先）', () => {
    const ranked = rankCandidates([
      { provider: 'a', realId: 'm', expiry: 900, price: 1 },
      { provider: 'b', realId: 'm', expiry: 100, price: 99 },
    ])
    expect(ranked.map((c) => c.provider)).toEqual(['b', 'a'])
  })

  it('expiry 相同时按 price 升序（倍率低的先）', () => {
    const ranked = rankCandidates([
      { provider: 'a', realId: 'm', expiry: 100, price: 0.5 },
      { provider: 'b', realId: 'm', expiry: 100, price: 0.1 },
    ])
    expect(ranked.map((c) => c.provider)).toEqual(['b', 'a'])
  })

  it('完全并列时保持传入顺序（稳定排序）', () => {
    const ranked = rankCandidates([
      { provider: 'a', realId: 'm', expiry: 100, price: 1 },
      { provider: 'b', realId: 'm', expiry: 100, price: 1 },
    ])
    expect(ranked.map((c) => c.provider)).toEqual(['a', 'b'])
  })

  it('UNUSABLE 的候选被剔除', () => {
    const ranked = rankCandidates([
      { provider: 'a', realId: 'm', expiry: UNUSABLE, price: 0 },
      { provider: 'b', realId: 'm', expiry: 200, price: 5 },
    ])
    expect(ranked.map((c) => c.provider)).toEqual(['b'])
  })

  it('不修改传入数组（纯函数）', () => {
    const input = [
      { provider: 'a', realId: 'm', expiry: 900, price: 1 },
      { provider: 'b', realId: 'm', expiry: 100, price: 1 },
    ]
    rankCandidates(input)
    expect(input.map((c) => c.provider)).toEqual(['a', 'b'])
  })
})

describe('interleaveByProvider（跨渠道交错，避免同一家连续打转）', () => {
  it('★ 同一家多个候选时，不同渠道交叉出现（组内保序）', () => {
    // 排序后同一家连续（a,a,a,b）⇒ 交错后应变成 a,b,a,a，让别家提前出现。
    const input = [
      { provider: 'a', realId: 'm1', expiry: 100, price: 1 },
      { provider: 'a', realId: 'm2', expiry: 200, price: 1 },
      { provider: 'a', realId: 'm3', expiry: 300, price: 1 },
      { provider: 'b', realId: 'm4', expiry: 400, price: 1 },
    ]
    const out = interleaveByProvider(input)
    expect(out.map((c) => c.provider)).toEqual(['a', 'b', 'a', 'a'])
    // 组内保序：a 的三个候选相对顺序不变。
    expect(out.filter((c) => c.provider === 'a').map((c) => c.realId)).toEqual(['m1', 'm2', 'm3'])
  })

  it('★ 只有一家时退化为原序（逐字节不变，无行为变更）', () => {
    const input = [
      { provider: 'a', realId: 'm1', expiry: 100, price: 1 },
      { provider: 'a', realId: 'm2', expiry: 200, price: 1 },
    ]
    expect(interleaveByProvider(input).map((c) => c.provider)).toEqual(['a', 'a'])
    expect(interleaveByProvider(input).map((c) => c.realId)).toEqual(['m1', 'm2'])
  })

  it('★ 多家数量不等时，先各取一个再补齐，不丢任何候选', () => {
    const input = [
      { provider: 'a', realId: 'm1', expiry: 100, price: 1 },
      { provider: 'a', realId: 'm2', expiry: 200, price: 1 },
      { provider: 'a', realId: 'm3', expiry: 300, price: 1 },
      { provider: 'b', realId: 'm4', expiry: 400, price: 1 },
      { provider: 'c', realId: 'm5', expiry: 500, price: 1 },
    ]
    const out = interleaveByProvider(input)
    expect(out).toHaveLength(5)
    // 三家交叉：前三个位置各一家，b/c 提前出现，不会全被 a 占满。
    expect(out.slice(0, 3).map((c) => c.provider).sort()).toEqual(['a', 'b', 'c'])
    // 所有候选都保留。
    expect(new Set(out.map((c) => c.realId))).toEqual(new Set(input.map((c) => c.realId)))
  })

  it('不修改传入数组（纯函数）', () => {
    const input = [
      { provider: 'a', realId: 'm1', expiry: 100, price: 1 },
      { provider: 'b', realId: 'm2', expiry: 200, price: 1 },
    ]
    interleaveByProvider(input)
    expect(input.map((c) => c.provider)).toEqual(['a', 'b'])
  })
})
