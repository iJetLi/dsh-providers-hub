import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  aliasCanSave,
  aliasConfigCount,
  aliasControlsDisabled,
  aliasExpectedOf,
  aliasOptionsOf,
  aliasPreviewOf,
  aliasProviderIdsOf,
  aliasSelectionOf,
  aliasSourceBadgeOf,
  aliasSourcesOf,
  aliasTargetOf,
  dropNeedsPreview,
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

  /**
   * ⚠️ **已在目标组里的候选必须从两份账里一起排除**（2026-12-19 双审 B4.4 探针⑤）。
   *
   * 修前：同一行既让来源组 `-1`（它其实没离开来源组 —— 来源就是目标组），
   * 又让目标组 `+2`（它本来就在 `before` 里数过一次）⇒ 预览数字偏大；
   * 且 `size === count` 时还会误报「原分组将不再提供服务」。
   */
  it('已在目标组的候选不参与计数（不 -1 也不 +2，也不误报停止服务）', () => {
    const pool = { canonicalId: 'pool', candidates: [{}, {}] }
    const other = { canonicalId: 'other', candidates: [{}, {}] }
    const impact = groupImpact([{ model: pool }, { model: other }], 'pool', pool)
    // pool 那一行原地不动 ⇒ 不出现「pool 2 → 1」，总量仍按「真正搬过来的 1 条」算
    expect(impact.changes).toEqual(['other 2 → 1', 'pool 2 → 3'])
    expect(impact.removed).toEqual([])
    // 全部都已在该组 ⇒ 两份账都不动，且绝不报「停止服务」
    const noop = groupImpact([{ model: pool }], 'pool', pool)
    expect(noop.changes).toEqual(['pool 2 → 2'])
    expect(noop.removed).toEqual([])
  })
})

/**
 * ## 跨组拖拽「先预览再确认」（2026-12-19 双审 B2，A4）
 *
 * 这是本 PR **破坏性最强**的操作：一次松手能把候选搬出原组，最后一个候选被搬走时
 * 那个聚合 ID 直接从目录消失（调用方拿到 `MISSING_CREDENTIAL`）。而组件的 `onDrop`
 * 在单测里跑不到（没有 react）⇒ 对抗实测把跨组路径改成直接 `setAlias` 提交，
 * **653 条全绿**。
 *
 * ⇒ 两半守卫都要有：① 纯函数逐格；② `jet-hub.js` 的接线源码断言。
 */
describe('跨组拖拽：判据（纯函数）+ 接线（源码级）', () => {
  it('跨组返回 true（必须开预览），同组返回 false（松手即存顺序）', () => {
    expect(dropNeedsPreview('qwen4-max', 'separate')).toBe(true)
    expect(dropNeedsPreview('qwen4-max', 'qwen4-max')).toBe(false)
    // 畸形值不得把「同组」判成跨组（那会让同组排序被弹窗拦下），反之亦然
    expect(dropNeedsPreview(undefined, undefined)).toBe(false)
    expect(dropNeedsPreview('a', undefined)).toBe(true)
  })

  const hub = read('plugin-src/client/jet-hub.js')
  // 卡片级 onDrop（跨组落点）：全文件只有这一处 `onDrop: event =>`
  const cardDropStart = hub.indexOf('onDrop: event => {')
  const cardDrop = hub.slice(cardDropStart, hub.indexOf('clearDrag();', cardDropStart) + 40)
  // 候选行级 onDrop（同组排序）与它提交的那个函数
  const commitStart = hub.indexOf('const commitOrder = React.useCallback')
  const commitOrder = hub.slice(commitStart, commitStart + 1200)
  const rowDropStart = hub.indexOf('onDrop: draggable')
  const rowDropEnd = hub.indexOf('void commitOrder(model, participatingNext)')
  const rowDrop = hub.slice(rowDropStart, rowDropEnd + 200)

  it('跨组落点必须走 editCandidate（开预览），不得直接提交 setAlias / commitOrder', () => {
    expect(cardDropStart).toBeGreaterThan(0)
    expect(cardDrop).toContain('dropNeedsPreview(')
    expect(cardDrop).toContain('editCandidate(')
    // ⚠️ 反面：跨组路径一旦直接提交，用户就没有「确认」这一步（本 PR 最危险的回归）
    expect(cardDrop).not.toContain('setAlias')
    expect(cardDrop).not.toContain('commitOrder')
  })

  it('同组拖动松手即保存：直接 commitOrder → aggregate.setOrder（不是开预览）', () => {
    expect(rowDropStart).toBeGreaterThan(0)
    expect(rowDrop).toContain('dropNeedsPreview(')
    expect(rowDrop).toContain('void commitOrder(model, participatingNext)')
    expect(rowDrop).not.toContain('editCandidate')
    // 保存时调的 RPC 方法名与 payload 由 commitOrder 决定（删掉这条就等于「拖了不落盘」）
    expect(commitOrder).toContain("rpcCall('aggregate.setOrder', { canonicalId: model.canonicalId, order })")
  })
})

/**
 * ## 「模型映射 (N)」的 N 必须去重（2026-12-19 双审 B4.5）
 *
 * 原先组件里内联 `aliases.length + 空分组数 + 自定义名数`：**一个空分组同时带
 * 自定义名**时会被算两次（总览里它出现在两个分区，但那是**同一项配置**）⇒
 * 标题里的 N 系统性偏大，用户按 N 去数条目会对不上。
 */
describe('模型映射计数：空组与自定义名指向同一 ID 时只算一项', () => {
  const emptyNamed = { canonicalId: 'solo', customGroup: true, candidates: [], name: '单独' }
  const emptyPlain = { canonicalId: 'idle', customGroup: true, candidates: [] }
  const live = { canonicalId: 'qwen4-max', candidates: [{ provider: 'buddy', realId: 'x' }] }

  it('按「不同配置项」计数：每条映射 1 项 + 每个被自定义过的聚合 ID 1 项', () => {
    const config = { aliases: [{ provider: 'a', realId: 'b', target: 'c' }], names: { solo: '单独', 'qwen4-max': '主力' } }
    // 1 条映射 + {solo, qwen4-max} 两个 ID = 3（solo 的空组身份与展示名是同一项）
    expect(aliasConfigCount(config, [emptyNamed, emptyPlain, live])).toBe(4) // + idle 这个纯空组
    expect(aliasConfigCount({ aliases: [], names: { solo: '单独' } }, [emptyNamed])).toBe(1)
  })

  it('畸形输入不抛错（面板标题不能因一条坏数据整体崩掉）', () => {
    expect(aliasConfigCount(undefined, undefined)).toBe(0)
    expect(aliasConfigCount({ aliases: 'x', names: [] }, 'x')).toBe(0)
    expect(aliasConfigCount({ aliases: [], names: {} }, [null, {}, { customGroup: true }])).toBe(0)
  })
})

describe('聚合卡片头部：展示规范调用 ID 与一键复制', () => {
  const hub = read('plugin-src/client/jet-hub.js')
  const nameStart = hub.indexOf("React.createElement('span', { className: 'dim-jh-aggModelName' },")
  const nameEnd = hub.indexOf('badge && React.createElement(', nameStart)
  const nameExpr = hub.slice(nameStart, nameEnd).trim().replace(/,$/, '')

  const renderName = (model: { canonicalId: string; name?: string; hasCustomName?: boolean }) => {
    const React = {
      createElement: (tag: string, props: Record<string, unknown> | null, ...children: unknown[]) => ({
        tag,
        props,
        children,
      }),
    }
    const id = model.canonicalId
    const fn = new Function('React', 'model', 'id', `return (${nameExpr})`) as (
      r: typeof React,
      m: typeof model,
      i: string,
    ) => { tag: string; props: Record<string, unknown> | null; children: unknown[] }
    const tree = fn(React, model, id)
    const textOf = (node: unknown): string => {
      if (node === null || node === undefined || node === false || node === true) return ''
      if (typeof node === 'string' || typeof node === 'number') return String(node)
      if (Array.isArray(node)) return node.map(textOf).join('')
      if (typeof node === 'object' && 'children' in node) {
        return textOf((node as { children: unknown[] }).children)
      }
      return ''
    }
    const hasSmall = (node: unknown): boolean => {
      if (!node || typeof node !== 'object') return false
      if (Array.isArray(node)) return node.some(hasSmall)
      if ((node as { tag?: string }).tag === 'small') return true
      return hasSmall((node as { children?: unknown[] }).children)
    }
    return { text: textOf(tree), hasSmall: hasSmall(tree) }
  }

  it('内置展示名、自定义展示名与同名/空名场景均正确展示真实调用 ID', () => {
    expect(nameStart).toBeGreaterThan(0)
    expect(nameEnd).toBeGreaterThan(nameStart)

    const builtIn = renderName({ canonicalId: 'qwen3-8-flash', name: 'Qwen3.8-Flash', hasCustomName: false })
    expect(builtIn.text).toBe('Qwen3.8-Flash · qwen3-8-flash')
    expect(builtIn.hasSmall).toBe(true)

    const custom = renderName({ canonicalId: 'deepseek-v4-1-flash-1214', name: 'DeepSeek V4.1 Flash 1214', hasCustomName: true })
    expect(custom.text).toBe('DeepSeek V4.1 Flash 1214 · deepseek-v4-1-flash-1214')
    expect(custom.hasSmall).toBe(true)

    const same = renderName({ canonicalId: 'qwen-3-5', name: 'qwen-3-5', hasCustomName: false })
    expect(same.text).toBe('qwen-3-5')
    expect(same.hasSmall).toBe(false)

    const emptyName = renderName({ canonicalId: 'qwen-3-5', name: '', hasCustomName: false })
    expect(emptyName.text).toBe('qwen-3-5')
    expect(emptyName.hasSmall).toBe(false)
  })

  /**
   * 复制按钮的**真实渲染表达式**（从组件源码切出来，用迷你 React 替身执行）。
   *
   * 原先这里只断言源码包含若干字符串 —— 对抗实测把 `<button>` 换成 `<span>`、
   * 删掉 `type:'button'` / `className` / `aria-label`、加 `disabled: manager.disabled`、
   * 甚至在 onClick 里加 `setExpanded(...)`，**全部仍然全绿**。
   * ⇒ 直接执行表达式得到 { tag, props, children }，逐项断言真实产物。
   */
  const headStart = hub.indexOf("React.createElement('div', { className: 'dim-jh-aggModelHead' },")
  const toggleEnd = hub.indexOf('!empty && blockerNode),', headStart)
  const titleAt = hub.indexOf("title: '复制 aggregate/' + id", toggleEnd)
  const renameAt = titleAt > 0 ? hub.indexOf('aliasConfig && rename(model),', titleAt) : -1
  const buttonStart = titleAt > 0 ? hub.lastIndexOf('React.createElement(', titleAt) : -1
  const buttonExpr = buttonStart >= 0 && renameAt > buttonStart
    ? hub.slice(buttonStart, renameAt).trim().replace(/,$/, '')
    : ''

  type RenderedButton = { tag: string; props: Record<string, any>; children: unknown[] }

  const renderCopyButton = (options: {
    id?: string
    copiedId?: string | null
    copyModelId?: (id: string) => unknown
    setExpanded?: (...args: unknown[]) => void
    manager?: { disabled?: boolean }
  } = {}): RenderedButton => {
    expect(buttonStart, '必须定位到复制按钮的 React.createElement').toBeGreaterThan(toggleEnd)
    expect(renameAt).toBeGreaterThan(buttonStart)
    expect(buttonExpr.length).toBeGreaterThan(0)
    const React = {
      createElement: (tag: string, props: Record<string, unknown> | null, ...children: unknown[]) => ({
        tag,
        props: props ?? {},
        children,
      }),
    }
    const fn = new Function(
      'React', 'id', 'copyModelId', 'copiedId', 'setExpanded', 'manager', 'rename', 'aliasConfig',
      `return (${buttonExpr});`,
    ) as (...args: unknown[]) => RenderedButton
    return fn(
      React,
      options.id ?? 'qwen3-8-flash',
      options.copyModelId ?? (() => undefined),
      options.copiedId ?? null,
      options.setExpanded ?? (() => {}),
      options.manager ?? { disabled: false },
      () => undefined,
      {},
    )
  }

  it('复制按钮是原生 <button type="button">，带完整 title/aria-label 与既有两个类名，disabled 时仍可点', () => {
    const node = renderCopyButton({ copiedId: null, manager: { disabled: true } })
    expect(node.tag).toBe('button')
    expect(node.props.type).toBe('button')
    expect(node.props.className).toBe('dim-jh-btn dim-jh-aliasLink')
    expect(node.props.title).toBe('复制 aggregate/qwen3-8-flash')
    expect(node.props['aria-label']).toBe('复制 aggregate/qwen3-8-flash')
    expect(node.children).toEqual(['复制 ID'])
    // 复制是只读操作：manager.disabled 时也必须可点（不得加 disabled）
    expect(node.props.disabled).toBeUndefined()

    const copied = renderCopyButton({ copiedId: 'qwen3-8-flash', manager: { disabled: true } })
    expect(copied.children).toEqual(['已复制'])
    expect(copied.props['aria-label']).toBe('已复制 aggregate/qwen3-8-flash')
    expect(copied.props.disabled).toBeUndefined()

    // A 的「已复制」不能串到 B 的按钮上
    const other = renderCopyButton({ copiedId: 'another-id', manager: { disabled: true } })
    expect(other.children).toEqual(['复制 ID'])
    expect(other.props['aria-label']).toBe('复制 aggregate/qwen3-8-flash')
  })

  it('点击复制按钮：stopPropagation + copyModelId(id)，不折叠/不展开（setExpanded 未被调用）', () => {
    const calls: string[] = []
    let stopped = 0
    const expanded: unknown[] = []
    const node = renderCopyButton({
      id: 'qwen3-8-flash',
      copiedId: null,
      copyModelId: (id: string) => { calls.push(id); return Promise.resolve(true) },
      setExpanded: (...args: unknown[]) => { expanded.push(args) },
      manager: { disabled: true },
    })
    expect(typeof node.props.onClick).toBe('function')
    node.props.onClick({ stopPropagation: () => { stopped += 1 } })
    expect(stopped).toBe(1)
    expect(calls).toEqual(['qwen3-8-flash'])
    expect(expanded, '复制按钮不得动展开态（setExpanded 一次都不该被调用）').toEqual([])
  })

  it('复制按钮是 Toggle 的兄弟节点（位于 Toggle 之后、改名之前），且 AggregatePanel 复用 copyToClipboard 三层降级', () => {
    expect(buttonStart).toBeGreaterThan(toggleEnd)
    expect(renameAt).toBeGreaterThan(buttonStart)
    // 两段之间只有这一个按钮表达式（不含 Toggle 的尾巴）
    expect(buttonExpr.startsWith('React.createElement(')).toBe(true)
    expect(buttonExpr).not.toContain('dim-jh-aggModelToggle')

    const panelStart = hub.indexOf('function AggregatePanel(')
    const panelEnd = hub.indexOf('\nexport function ', panelStart)
    const body = hub.slice(panelStart, panelEnd > 0 ? panelEnd : undefined)
    // 复用文件里已 import 的 copyToClipboard（不传 silent：失败时要第三层手动面板）
    expect(body).toContain('useCopyFeedback(React, { copy: copyToClipboard, setNotice })')
    expect(body).not.toMatch(/copyToClipboard\([^)]*silent/)
    // 已删掉自写的两层 clipboard/textarea 逻辑（否则 execCommand 抛错会残留 textarea）
    expect(body).not.toContain('execCommand')
    expect(body).not.toContain('navigator')
    expect(body).not.toContain("createElement('textarea'")
    expect(body).not.toContain('copyTimerRef')
  })
})
