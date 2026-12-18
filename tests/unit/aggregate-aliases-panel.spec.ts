import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  aliasCanSave,
  aliasControlsDisabled,
  aliasExpectedOf,
  aliasOptionsOf,
  aliasPreviewOf,
  aliasProviderIdsOf,
  aliasSelectionOf,
  aliasSourceBadgeOf,
  aliasSourcesOf,
  aliasTargetOf,
  groupImpact,
  idError,
  normalizedId,
  splitIds,
} from '../../plugin-src/client/aggregate-alias-logic.js'

/**
 * 「聚合 → 模型映射」面板的**纯逻辑**回归。
 *
 * ⚠️ 为什么测的是纯函数而不是组件：`plugin-src/client/aggregate-aliases.js` 依赖
 * **宿主注入的 `react`**（esbuild external，`node_modules` 里没有）⇒ 本仓库的
 * `environment: 'node'` 下渲染不了它（**不要**为它引入 jsdom，见 `vitest.config.ts`）。
 * 先例：`aggregate-panel-logic.spec.ts` / `usage-badge-client.spec.ts`。
 *
 * ⇒ 判定与文案抽到 `aggregate-alias-logic.js`，**行为由本文件覆盖**；
 * 组件接线（默认收起、把 `expected` 交给 rpc）由文件末尾那组源码断言守住。
 */

const here = dirname(fileURLToPath(import.meta.url))
const read = (rel: string) => readFileSync(resolve(here, '../..', rel), 'utf8')

/**
 * 一份最小目录（**套用映射之后**的真实形状）：
 * `qwen4-max` 只剩 buddy 那条；doubao 那条已被映射搬到 `separate`（带 `defaultKey`）。
 *
 * ⚠️ 同一条来源**只能出现在一个组里** —— 别为了省事把它同时挂在两个组下：
 * `aliasSourcesOf` 以候选键去重，后者会覆盖前者，让「当前组」在这类用例里静默错位。
 */
const models = [
  {
    canonicalId: 'qwen4-max',
    name: 'Qwen4-Max',
    candidates: [{ provider: 'buddy', realId: 'qwen4-max', price: 1, via: 'id' }],
  },
  {
    canonicalId: 'separate',
    name: 'Separate',
    candidates: [
      { provider: 'doubao', realId: 'person-qwen4-max', price: 0.5, via: 'patch', defaultKey: 'qwen4-max' },
    ],
  },
]

describe('模型映射面板：选源', () => {
  it('候选摊平用 NUL 键，保留暂时离线的渠道，渠道与候选都按名字升序', () => {
    const sources = aliasSourcesOf(models)
    // 同一条来源在目录里只出现一次（它已被搬到 `separate`）。
    expect([...sources.keys()]).toEqual(['buddy\u0000qwen4-max', 'doubao\u0000person-qwen4-max'])
    expect(sources.get('buddy\u0000qwen4-max')?.model.canonicalId).toBe('qwen4-max')
    expect(sources.get('doubao\u0000person-qwen4-max')?.model.canonicalId).toBe('separate')
    expect(aliasProviderIdsOf(sources)).toEqual(['buddy', 'doubao'])
    expect(aliasOptionsOf(sources, 'doubao').map(c => c.realId)).toEqual(['person-qwen4-max'])
    expect(aliasOptionsOf(sources, 'nobody')).toEqual([])
    // 畸形输入退化为空表，不抛错（面板渲染不能因一条坏数据整体崩掉）。
    expect(aliasSourcesOf(null).size).toBe(0)
    expect(aliasProviderIdsOf(undefined)).toEqual([])
  })

  it('目标只 trim，不改大小写（大写由宿主校验报错，不静默改写）', () => {
    expect(aliasTargetOf('  separate  ')).toBe('separate')
    expect(aliasTargetOf('Separate')).toBe('Separate')
    expect(aliasTargetOf(undefined)).toBe('')
    expect(aliasTargetOf(42)).toBe('')
  })

  it('推导出 current / original / existing（合并提示要用目标组）', () => {
    const sources = aliasSourcesOf(models)
    const mapped = aliasSelectionOf({ sources, provider: 'doubao', realId: 'person-qwen4-max', models, input: ' qwen4-max ' })
    expect(mapped.target).toBe('qwen4-max')
    expect(mapped.current).toBe('separate') // 它**现在**挂在新组下
    expect(mapped.original).toBe('qwen4-max') // 有 defaultKey ⇒ 原组
    expect(mapped.existing?.canonicalId).toBe('qwen4-max')

    const fresh = aliasSelectionOf({ sources, provider: 'buddy', realId: 'qwen4-max', models, input: 'brand-new' })
    expect(fresh.current).toBe('qwen4-max')
    expect(fresh.original).toBe('qwen4-max') // 未覆盖 ⇒ 与 current 相同
    expect(fresh.existing).toBeUndefined() // 新 ID ⇒ 「新建分组」

    const none = aliasSelectionOf({ sources, provider: '', realId: '', models, input: '' })
    expect(none.selected).toBeUndefined()
    expect(none.current).toBeUndefined()
  })
})

describe('模型映射面板：保存判据', () => {
  it('expected 是乐观锁：规则行用它的 target，已映射的候选用当前组，未映射用 null', () => {
    // 规则行（「恢复默认」按钮走这条）—— 必须发磁盘上的现值。
    expect(aliasExpectedOf({ provider: 'buddy', realId: 'm', target: 'separate' }, 'separate')).toBe('separate')
    // 已映射的候选（有 defaultKey）⇒ 磁盘现值就是**当前组**。
    expect(aliasExpectedOf({ provider: 'buddy', realId: 'm', defaultKey: 'qwen4-max' }, 'separate')).toBe('separate')
    // 从未映射 ⇒ 宿主那边期望「没有规则」。
    expect(aliasExpectedOf({ provider: 'buddy', realId: 'm' }, 'qwen4-max')).toBe(null)
    // ⚠️ 反面：绝不能退化成 `defaultKey ? defaultKey : null`（那样每次编辑自己的规则都被判冲突）。
    expect(aliasExpectedOf({ provider: 'buddy', realId: 'm', defaultKey: 'qwen4-max' }, 'separate'))
      .not.toBe('qwen4-max')
  })

  it('canSave 有三道否定：没选来源 / 目标为空 / 目标等于当前组或原组', () => {
    const ok = { selected: {}, target: 'separate', current: 'qwen4-max', original: 'qwen4-max' }
    expect(aliasCanSave(ok)).toBe(true)
    expect(aliasCanSave({ ...ok, selected: undefined })).toBe(false)
    expect(aliasCanSave({ ...ok, target: '' })).toBe(false)
    expect(aliasCanSave({ ...ok, target: 'qwen4-max' })).toBe(false) // = 当前组
    // 已被覆盖的候选：目标 = 原组 ⇒ 那是「撤销覆盖」，走「恢复默认」而不是保存。
    expect(aliasCanSave({ ...ok, target: 'qwen4-max', current: 'separate' })).toBe(false)
  })

  it('warning / busy / saving 任一成立即整体禁用（含 warning 时按钮不可点）', () => {
    expect(aliasControlsDisabled({})).toBe(false)
    expect(aliasControlsDisabled({ warning: undefined })).toBe(false)
    expect(aliasControlsDisabled({ warning: '无法读取映射' })).toBe(true)
    expect(aliasControlsDisabled({ busy: true })).toBe(true)
    expect(aliasControlsDisabled({ saving: true })).toBe(true)
  })
})

describe('模型映射面板：预览文案', () => {
  it('拆分唯一候选时警告「原分组将不再提供服务」', () => {
    const text = aliasPreviewOf({
      current: 'qwen4-max', original: 'qwen4-max', target: 'separate',
      existing: undefined, candidateCount: 1, canSave: true,
    })
    expect(text).toBe('当前分组 qwen4-max → separate（新建分组）。原分组将不再提供服务，请同步更新调用方。')
    expect(text).toContain('原分组将不再提供服务')
    // 原组还有别的候选 ⇒ 不警告（那一组仍然可用）。
    expect(aliasPreviewOf({
      current: 'qwen4-max', original: 'qwen4-max', target: 'separate',
      existing: undefined, candidateCount: 2, canSave: true,
    })).not.toContain('原分组将不再提供服务')
  })

  it('合并时显示合并后的候选数；被覆盖过的候选带「（默认 x）」', () => {
    // 未覆盖的候选合并进一个**已存在**的组 ⇒ 预告合并后的候选数。
    expect(aliasPreviewOf({
      current: 'qwen4-max', original: 'qwen4-max', target: 'glm-5-3',
      existing: { candidates: [{}, {}] }, candidateCount: 2, canSave: true,
    })).toBe('当前分组 qwen4-max → glm-5-3（合并后共 3 个候选）')
    // 被覆盖过的候选：括号里带原分组。
    expect(aliasPreviewOf({
      current: 'separate', original: 'qwen4-max', defaultKey: 'qwen4-max', target: 'glm-5-3',
      existing: undefined, candidateCount: 3, canSave: true,
    })).toBe('当前分组 separate（默认 qwen4-max） → glm-5-3（新建分组）')
    // 不可保存时不预告「→ 目标」，只留当前状态。
    expect(aliasPreviewOf({
      current: 'qwen4-max', original: 'qwen4-max', target: '', existing: undefined, candidateCount: 2, canSave: false,
    })).toBe('当前分组 qwen4-max')
  })

  it('目标回到原组时指向「恢复默认」按钮', () => {
    const text = aliasPreviewOf({
      current: 'separate', original: 'qwen4-max', defaultKey: 'qwen4-max', target: 'qwen4-max',
      existing: undefined, candidateCount: 1, canSave: false,
    })
    expect(text).toBe('当前分组 separate（默认 qwen4-max）。请在下方点击「恢复默认」。')
  })
})

describe('模型映射面板：来源角标', () => {
  it('四档映射：自定义 > 内置补丁 > 展示名 > 模型 ID，无关字段为 null', () => {
    // ⚠️ `自定义` 必须排第一：被搬走的补丁候选若先判 viaPatch 会显示「内置补丁」，
    //    用户会以为自己写的映射没生效。
    expect(aliasSourceBadgeOf({ defaultKey: 'qwen4-max', via: 'patch', viaPatch: true }))
      .toEqual({ className: 'dim-jh-aggSource', label: '自定义', title: '默认分组 qwen4-max' })
    expect(aliasSourceBadgeOf({ via: 'patch', viaPatch: true })?.label).toBe('内置补丁')
    expect(aliasSourceBadgeOf({ via: 'patch' })?.label).toBe('内置补丁') // 老宿主没 viaPatch 也认
    expect(aliasSourceBadgeOf({ via: 'name' })).toEqual({ className: 'dim-jh-aggSource', label: '展示名' })
    expect(aliasSourceBadgeOf({ via: 'id' })).toEqual({ className: 'dim-jh-aggSource', label: '模型 ID' })
    // 老宿主（没配映射）⇒ 不渲染角标，与升级前逐字一致。
    expect(aliasSourceBadgeOf({})).toBe(null)
    expect(aliasSourceBadgeOf(null)).toBe(null)
    // 补丁角标用自己的 warning 色类名（不是 .dim-jh-aggSource）。
    expect(aliasSourceBadgeOf({ viaPatch: true })?.className).toBe('dim-jh-aggCandidatePatch')
  })
})

describe('模型映射面板：接线守卫（源码级）', () => {
  const panel = read('plugin-src/client/aggregate-aliases.js')
  const logic = read('plugin-src/client/aggregate-alias-logic.js')
  const hub = read('plugin-src/client/jet-hub.js')

  it('组件只消费纯逻辑，判据不内联回组件', () => {
    for (const name of [
      'aliasSourcesOf', 'aliasProviderIdsOf', 'aliasOptionsOf', 'aliasSelectionOf',
      'aliasExpectedOf', 'aliasControlsDisabled', 'aliasCanSave', 'aliasPreviewOf',
    ]) {
      expect(logic).toContain('export function ' + name)
      expect(panel).toContain(name)
    }
    // ⚠️ 反面：这三条判据一旦内联回组件就没有任何用例看得见它们（react 不可渲染）。
    expect(panel).not.toContain('target !== current')
    expect(panel).not.toContain('Boolean(warning)')
    expect(panel).not.toContain('原分组将不再提供服务')
  })

  it('保存走 rpcCall(aggregate.setAlias) 并带上纯逻辑算出的 expected', () => {
    expect(panel).toMatch(/rpcCall\('aggregate\.setAlias'/)
    expect(panel).toMatch(/expected:\s*aliasExpectedOf\(/)
    // 「恢复默认」传 target: null（不是删按钮、也不是写空串）。
    expect(panel).toMatch(/save\(rule, null\)/)
  })

  it('映射区默认收起、由宿主下发的 aliases 驱动、来源角标走纯函数', () => {
    expect(hub).toContain('const [aliasOpen, setAliasOpen] = React.useState(false)')
    expect(hub).toContain("setAliasConfig(Array.isArray(res?.aliases) ? { aliases: res.aliases, warning: res.aliasWarning, names: res.customNames ?? {} } : null)")
    expect(hub).toContain('aggregateSourceBadgeOf(candidate)')
    // ⚠️ 角标四档的三元链**不得**再内联回 jet-hub.js（顺序有语义，见纯函数注释）。
    expect(hub).not.toContain("'dim-jh-aggSource', title: '默认分组 '")
  })
})

describe('可视化映射的 ID 与跨组预览', () => {
  it('生成不冲突的合法 ID，拒绝保留名、路径和超长输入', () => {
    const model = { canonicalId: 'pool' }
    const existing = [model, { canonicalId: 'pool-trae' }]
    expect(normalizedId(' Aggregate/Test Pool ')).toBe('test-pool')
    for (const bad of ['auto', 'constructor', '__proto__', 'Pool', 'a/b', 'a'.repeat(129), 'pool']) {
      expect(idError(bad, existing)).not.toBe('')
    }
    const ids = splitIds(model, { provider: 'trae', realId: 'Pool/Trae' }, existing)
    expect(new Set(ids).size).toBe(3)
    for (const id of ids) expect(idError(id, existing)).toBe('')
  })

  it('批量迁入只警告全部移走的来源，目标计数不漏候选', () => {
    const first = { canonicalId: 'one', candidates: [{}, {}] }
    const second = { canonicalId: 'two', candidates: [{}, {}] }
    const impact = groupImpact([{ model: first }, { model: first }, { model: second }], 'pool', { candidates: [{}] })
    expect(impact.changes).toEqual(['one 2 → 0', 'two 2 → 1', 'pool 1 → 4'])
    expect(impact.removed).toEqual(['aggregate/one'])
  })
})
