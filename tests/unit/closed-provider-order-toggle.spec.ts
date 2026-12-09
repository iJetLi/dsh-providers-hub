import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  closedProviderGroupRows,
  providerSwitchRows,
  sortOpenProvidersByOrder,
} from '../../plugin-src/client/provider-toggle.js'
import { sanitizeClosedProviderFollowsOrder } from '../../src/jet-hub-store.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const clientSource = readFileSync(resolve(HERE, '../../plugin-src/client/jet-hub.js'), 'utf8')
const toggleSource = readFileSync(resolve(HERE, '../../plugin-src/client/provider-toggle.js'), 'utf8')
const storeSource = readFileSync(resolve(HERE, '../../src/jet-hub-store.ts'), 'utf8')
const poolSource = readFileSync(resolve(HERE, '../../src/account-pool.ts'), 'utf8')

/**
 * 「已关闭供应商跟随手动排序」开关（opt-in，缺省关闭；2026-12-09）。
 *
 * ## 为什么必须有三层
 *
 * 这个开关是**对既有展示顺序的扩大**：2026-10-06 的口径是「已关闭组恒按声明
 * 顺序沉底」，默认打开会替所有老用户改掉他们没要求过的顺序。故守卫必须同时锁住
 * 「缺省不生效」与「打开后真生效」，只锁一侧等于没锁：
 *
 * 1. **缺省态**：不设字段 ⇒ rail 的已关闭组与升级前**逐字节相同**（乱序
 *    `providerOrder` 证明它没生效）；
 * 2. **打开态**：`true` ⇒ 按 `providerOrder` 排，`providerOrder` 为空回落声明序；
 * 3. **接线**：宿主三处（schema 默认值 / 读写两侧 sanitize / replace 载荷）与
 *    池的缓存/落盘都在位 —— 少一处就是「关了重启又回来」或「开了重启就没了」。
 *
 * ⚠️ 弹窗侧（`providerSwitchRows`）**不在本开关范围**：自 2026-10-26 起它无条件
 * 跟随 `providerOrder`，本节最后一条用例把这个边界锁死（防止有人「顺手统一」）。
 */

/** 注册表声明顺序；自定义顺序与它**不同**，才能区分「按 order」与「按声明」。 */
const DECLARED = ['aa', 'bb', 'cc', 'dd']
const asProviders = (ids: string[]): Array<{ id: string }> => ids.map(id => ({ id }))

describe('已关闭供应商跟随手动排序：缺省态（不设字段）', () => {
  it('sanitize：缺键 / false / 脏值一律按关闭；只有显式 true 才算开', () => {
    expect(sanitizeClosedProviderFollowsOrder(undefined)).toBe(false)
    expect(sanitizeClosedProviderFollowsOrder(null)).toBe(false)
    expect(sanitizeClosedProviderFollowsOrder(false)).toBe(false)
    expect(sanitizeClosedProviderFollowsOrder('true')).toBe(false)
    expect(sanitizeClosedProviderFollowsOrder(1)).toBe(false)
    expect(sanitizeClosedProviderFollowsOrder({ closedProviderFollowsOrder: true })).toBe(false)
    expect(sanitizeClosedProviderFollowsOrder(true)).toBe(true)
  })

  it('缺省态返回**同一个数组引用**：乱序 providerOrder 完全不生效', () => {
    const closed = asProviders(['bb', 'dd'])
    // 故意给一个「反着来」的自定义顺序：门控若失效，结果会变成 ['dd', 'bb']。
    const order = ['dd', 'cc', 'bb', 'aa']
    for (const flag of [false, undefined] as Array<boolean | undefined>) {
      const out = closedProviderGroupRows(closed, order, DECLARED, flag)
      expect(out, '开关关闭时必须原样返回（同一引用）').toBe(closed)
      expect(out.map((p: { id: string }) => p.id)).toEqual(['bb', 'dd'])
    }
  })

  it('rail 默认值 / 读取降级都是关闭（源码级闸门）', () => {
    // 初值 false：升级后第一次渲染就是旧顺序，不会先闪一下自定义顺序。
    expect(clientSource).toContain(
      'const [closedFollowsOrder, setClosedFollowsOrder] = React.useState(false);',
    )
    // 读取：只有宿主明确回 true 才算开（旧宿主没有该字段 ⇒ undefined ⇒ false）。
    expect(clientSource).toContain('setClosedFollowsOrder(res?.closedFollowsOrder === true);')
    // 读取失败：降级为关闭，不能猜成打开。
    expect(clientSource).toContain('setClosedFollowsOrder(false);')
  })
})

describe('已关闭供应商跟随手动排序：打开态', () => {
  it('true ⇒ 已关闭组按 providerOrder 排（未知 id 跳过）', () => {
    const closed = asProviders(['aa', 'bb', 'dd'])
    const order = ['dd', 'zz', 'bb', 'aa']
    const out = closedProviderGroupRows(closed, order, DECLARED, true)
    expect(out.map((p: { id: string }) => p.id)).toEqual(['dd', 'bb', 'aa'])
    expect(out).not.toBe(closed)
  })

  it('true 且 providerOrder 为空 / null ⇒ 回落声明顺序', () => {
    const closed = asProviders(['bb', 'aa'])
    for (const order of [[], null, undefined] as Array<string[] | null | undefined>) {
      expect(closedProviderGroupRows(closed, order, DECLARED, true).map((p: { id: string }) => p.id))
        .toEqual(['bb', 'aa'])
    }
  })

  it('true 且 providerOrder 缺项 ⇒ 按声明位置补位，不缀尾', () => {
    // `cc` 不在 order 里：声明序里它的锚点（前一个已定位项）是 `bb` ⇒ 应排在
    // `bb` 之后，即 `cc` 在 `aa` 前面；「缀尾」会得到 ['aa', 'cc']。
    const closed = asProviders(['aa', 'cc'])
    const out = closedProviderGroupRows(closed, ['bb', 'aa'], DECLARED, true)
    expect(out.map((p: { id: string }) => p.id)).toEqual(['cc', 'aa'])
  })

  it('打开态不自造语义：与直接调用 sortOpenProvidersByOrder 逐项一致', () => {
    const closed = asProviders(['dd', 'bb', 'aa', 'cc'])
    const order = ['bb', 'aa', 'cc', 'dd']
    expect(closedProviderGroupRows(closed, order, DECLARED, true).map((p: { id: string }) => p.id))
      .toEqual(sortOpenProvidersByOrder(closed, order, DECLARED).map((p: { id: string }) => p.id))
  })

  it('rail 调用点带了开关值（源码级闸门：漏第 4 个实参 = 静默恒声明序）', () => {
    expect(clientSource).toMatch(
      /closedProviderGroupRows\(\s*sections\.closed,\s*providerOrder,\s*PROVIDERS\.map\(p => p\.id\),\s*closedFollowsOrder\b/,
    )
    // 设置页开关必须真的接到同一个 toggle（否则开关点了没反应）。
    expect(clientSource).toContain('onChange: (event) => void toggleClosedFollowsOrder(event.target.checked)')
    expect(clientSource).toContain("rpcCall('provider.setClosedFollowsOrder', { enabled: nextEnabled })")
  })
})

describe('已关闭供应商跟随手动排序：宿主持久化接线（三处）', () => {
  it('schema 缺省 false，且读写两侧共用同一份 sanitize', () => {
    expect(storeSource).toContain('closedProviderFollowsOrder: Schema.boolean().default(false),')
    const sanitized = storeSource.match(
      /closedProviderFollowsOrder: sanitizeClosedProviderFollowsOrder\(value\.closedProviderFollowsOrder\)/g,
    )
    // 读站点 + 写站点各一处；少一处就会「读回时是脏值」或「写盘时洗掉开关」。
    expect(sanitized).toHaveLength(2)
  })

  it('replace 载荷带上本键（整体替换陷阱），恢复默认写 false', () => {
    expect(storeSource).toContain('closedProviderFollowsOrder: state.closedProviderFollowsOrder === true,')
    expect(storeSource).toContain('closedProviderFollowsOrder: false,')
  })

  it('账号池：缓存 / 载入 / 写载荷 / 读写方法都在位', () => {
    expect(poolSource).toContain('private closedProviderFollowsOrderCache = false')
    expect(poolSource).toContain('this.closedProviderFollowsOrderCache = state.closedProviderFollowsOrder === true')
    expect(poolSource).toContain('closedProviderFollowsOrder: this.closedProviderFollowsOrderCache,')
    expect(poolSource).toContain('closedProviderFollowsOrder(): boolean {')
    expect(poolSource).toContain('async setClosedProviderFollowsOrder(enabled: boolean): Promise<void> {')
  })
})

describe('边界：弹窗侧不受本开关影响（2026-10-26 起无条件跟随）', () => {
  it('providerSwitchRows 仍按 order 排已关闭组，且完全不读开关', () => {
    // 行为：order 把 cc 排在 bb 前 ⇒ 弹窗里已关闭组也按 cc、bb 显示（开关无关）。
    const rows = providerSwitchRows(
      asProviders(['aa', 'bb', 'cc']),
      { aa: { closed: false }, bb: { closed: true }, cc: { closed: true } },
      ['cc', 'bb', 'aa'],
    )
    expect(rows.map(r => r.id)).toEqual(['aa', 'cc', 'bb'])
    // 接线：`provider-toggle.js` 里不该出现开关名 —— 出现即意味着有人把弹窗也
    // 挂上了门控，那会把 2026-10-26 已发布的行为**倒退**回声明序。
    expect(toggleSource).not.toContain('closedFollowsOrder')
    expect(toggleSource).toContain('const orderedClosed = sortOpenProvidersByOrder(closed, order);')
  })
})