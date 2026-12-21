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

// 旧客户端仍可读写跟随开关。保留接口和持久化测试，当前侧栏不再消费这个偏好。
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

  it('侧栏不再从旧宿主开关恢复其他排序', () => {
    expect(clientSource).not.toContain('res?.closedFollowsOrder')
    expect(clientSource).not.toContain('setClosedFollowsOrder(')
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

  it('侧栏没有旧开关入口，已关闭组也按名称排列', () => {
    expect(clientSource).not.toContain('closedProviderGroupRows(')
    expect(clientSource).not.toContain('provider.setClosedFollowsOrder')
    expect(clientSource).toContain("sections.closed, 'closed')")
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