/**
 * 「聚合 → 模型映射」面板的**纯逻辑**（选源 / 目标推导 / 保存判据 / 预览文案 / 来源角标）。
 *
 * ## 为什么必须独立成文件（本仓库的既有约束）
 *
 * 单测环境**没有 react**（esbuild 把 react 当 external，`node_modules` 里也没有它）⇒
 * `aggregate-aliases.js` 那个组件渲染不了 ⇒ 它的判定与文案必须先抽成纯函数才能被覆盖。
 * 先例：`aggregate-panel-logic.js` / `provider-toggle.js` / `model-bulk.js` /
 * `checkin-panel-logic.js` 都因此独立成文件。
 *
 * ⚠️ 本文件**只放判据与文案**，不放渲染、不读全局、不碰 rpc —— 组件只做「取值 → 渲染」。
 *
 * ## 三条语义（改之前先读，都是审计过的坑）
 *
 * 1. **`expected` 是乐观锁**：宿主拿「面板最后看到的目标」比对磁盘上的现值，不一致就
 *    拒绝保存（`该映射已变更，请刷新后重试`）。所以推导口径必须与宿主的
 *    `read() !== this.raw` 判据**同源**：
 *    - 已存在的规则行 ⇒ 就用它的 `target`；
 *    - 候选行**已被映射**（有 `defaultKey`）⇒ 用**当前组**（= 磁盘上的目标）；
 *    - 候选行从未映射 ⇒ `null`（宿主那边期望的正是「没有规则」）。
 *    ⚠️ 写成 `row.defaultKey ? defaultKey : null` 是**错的**：那样「已映射的候选」会发
 *    `expected: 原组`，与磁盘现值（= 当前组）不符 ⇒ 每次编辑自己写的规则都被当成冲突。
 * 2. **`canSave` 有三道否定**：没选来源 / 目标为空 / 目标与当前组或原组相同。
 *    最后一条不是洁癖：目标 === 原组时保存等于「删规则」，界面另有「恢复默认」按钮
 *    （那条路径带 `target: null`，语义明确）⇒ 两个入口做同一件事会造出两种审计记录。
 * 3. **`warning` 时整个面板禁用**：宿主的 `update()` 在「配置文件有坏行/读不出来」时**直接抛**
 *    （`if (this.warning) throw`）。面板留一个可点的按钮只会让用户点出一个必失败的操作，
 *    且失败原因要在别处才看得到 ⇒ 宁可在界面上就禁掉（按钮旁那句告警本身就是原因）。
 */

import { candidateKeyOf, isEmptyGroup } from './aggregate-panel-logic.js'

/**
 * 把 `aggregate.catalog` 的模型摊平成「候选键 → 候选（含所属模型）」。
 *
 * ⚠️ 键必须用 `candidateKeyOf`（`provider\u0000realId`）：同一渠道下可能有两条
 * realId 归一后同名的候选，用 `provider + '/' + realId` 之类会撞键（本仓库红线：
 * 分隔符只有 NUL 这一份实现）。
 * ⚠️ **保留暂时离线的渠道**：候选表来自当前目录，而规则可能指向一条**已下架**的
 * 来源 —— 那些规则仍要能「恢复默认」清掉（组件据此显示「（当前目录中无此模型）」）。
 *
 * @param {Array<{ canonicalId?: string, candidates?: Array<object> }> | null | undefined} models
 * @returns {Map<string, object>} 候选键 → `{ ...candidate, model }`
 */
export function aliasSourcesOf(models) {
  const rows = new Map()
  if (!Array.isArray(models)) return rows
  for (const model of models) {
    if (typeof model !== 'object' || model === null) continue
    const candidates = model.candidates
    if (!Array.isArray(candidates)) continue
    for (const candidate of candidates) {
      if (typeof candidate !== 'object' || candidate === null) continue
      rows.set(candidateKeyOf(candidate), { ...candidate, model })
    }
  }
  return rows
}

/**
 * 下拉框里的渠道清单（去重 + 升序）。
 *
 * ⚠️ 排序是**展示约定**：渠道 id 的字母序与面板其它列表（候选按 `provider` 升序）一致，
 * 用户在两处看到同一家渠道的相对位置（不一致时「找龙虾在哪」要重新扫一遍）。
 *
 * @param {Map<string, object>} sources
 * @returns {string[]}
 */
export function aliasProviderIdsOf(sources) {
  const ids = new Set()
  for (const candidate of sources instanceof Map ? sources.values() : []) {
    if (typeof candidate?.provider === 'string' && candidate.provider.length > 0) {
      ids.add(candidate.provider)
    }
  }
  return [...ids].sort()
}

/**
 * 选定渠道下的候选（按 realId 升序）。
 *
 * @param {Map<string, object>} sources
 * @param {string} provider
 * @returns {object[]}
 */
export function aliasOptionsOf(sources, provider) {
  const rows = []
  for (const candidate of sources instanceof Map ? sources.values() : []) {
    if (candidate?.provider === provider) rows.push(candidate)
  }
  return rows.sort((a, b) => String(a.realId).localeCompare(String(b.realId)))
}

/**
 * 目标 ID 的**归一化口径**：只 `trim()`。
 *
 * ⚠️ **不**做 `toLowerCase()`：宿主 `validTarget` 只接受小写，但把用户输入静默改成小写
 * 会让「我明明输入了大写」变成一个看不见的改写（且预览文案会显示成另一个 ID）。
 * 大小写由宿主的校验报错承担（面板把错误原文显示出来）。
 *
 * @param {unknown} input
 * @returns {string}
 */
export function aliasTargetOf(input) {
  return typeof input === 'string' ? input.trim() : ''
}

/**
 * 由「当前选择 + 已映射状态」推出渲染与保存要用的那一组值。
 *
 * @param {{
 *   sources: Map<string, object>,
 *   provider?: string,
 *   realId?: string,
 *   models?: Array<{ canonicalId?: string, candidates?: unknown[] }>,
 *   input?: unknown,
 * }} selection
 * @returns {{
 *   selected: object | undefined,
 *   target: string,
 *   current: string | undefined,
 *   original: string | undefined,
 *   existing: object | undefined,
 * }}
 *   `current` = 它**现在**挂在哪个聚合 ID 下；`original` = 目录推导出来的原分组
 *   （被覆盖过的候选才有 `defaultKey`，未覆盖时与 `current` 相同）；
 *   `existing` = 目标 ID 已经存在时的那条虚拟模型（用于「合并后共 N 个候选」）。
 */
export function aliasSelectionOf(selection) {
  const { sources, provider = '', realId = '', models, input } = selection ?? {}
  const selected = sources instanceof Map
    ? sources.get(candidateKeyOf({ provider, realId }))
    : undefined
  const target = aliasTargetOf(input)
  const current = selected?.model?.canonicalId
  const original = selected?.defaultKey ?? current
  const existing = Array.isArray(models)
    ? models.find((model) => model?.canonicalId === target)
    : undefined
  return { selected, target, current, original, existing }
}

/**
 * 保存时要交给宿主的 `expected`（乐观锁的期望值）。
 *
 * @param {{ target?: unknown, defaultKey?: unknown }} row - 规则行（有 `target`）或候选行
 * @param {string | undefined} current - 该候选**当前**挂在的聚合 ID
 * @returns {string | null}
 */
export function aliasExpectedOf(row, current) {
  if (typeof row?.target === 'string') return row.target
  return row?.defaultKey ? (typeof current === 'string' ? current : null) : null
}

/**
 * 面板是否整体禁用（保存中 / 面板正忙 / 配置文件有坏行）。
 *
 * ⚠️ `warning` 参与禁用是**有意**的，不是保守：宿主的 `update()` 在有 warning 时**直接抛**
 * （见本文件头第 3 条），留可点的按钮只会让用户点出一个必失败的操作。
 *
 * @param {{ busy?: unknown, saving?: unknown, warning?: unknown }} state
 * @returns {boolean}
 */
export function aliasControlsDisabled(state) {
  const { busy, saving, warning } = state ?? {}
  return Boolean(busy) || Boolean(saving) || Boolean(warning)
}

/**
 * 「保存映射」按钮是否可点（禁用态另由 {@link aliasControlsDisabled} 管）。
 *
 * ⚠️ 目标与 `current` / `original` 相同时一律不可保存：与当前组相同 = 什么都没改；
 * 与 `original` 相同 = 「撤销覆盖」，界面另有「恢复默认」按钮走 `target: null`
 * 那条明确路径（见本文件头第 2 条）。
 *
 * @param {{ selected?: unknown, target?: unknown, current?: unknown, original?: unknown }} state
 * @returns {boolean}
 */
export function aliasCanSave(state) {
  const { selected, target, current, original } = state ?? {}
  if (!selected) return false
  if (typeof target !== 'string' || target.length === 0) return false
  return target !== current && target !== original
}

/**
 * 选源区下方那段**预览/提示文案**（单一字符串，逐字）。
 *
 * 四段拼接，判据见函数体：
 *  - 「当前分组 x（默认 y）」—— 被覆盖过的候选才带括号；
 *  - 可保存时追加「 → 目标（合并后共 N 个候选）/（新建分组）」；
 *  - **原分组只剩这一条候选**时警告「原分组将不再提供服务」——
 *    这条最容易漏：整组的最后一个候选被搬走 ⇒ 那个聚合 ID **从目录里消失**，
 *    调用方拿到的会是 `MISSING_CREDENTIAL` 而不是「模型名写错」；
 *  - 目标 = 原组（且该候选被覆盖过）时指向「恢复默认」按钮。
 *
 * @param {{
 *   current?: unknown, original?: unknown, defaultKey?: unknown, target?: unknown,
 *   existing?: { candidates?: unknown[] }, candidateCount?: unknown, canSave?: unknown,
 * }} preview
 * @returns {string}
 */
export function aliasPreviewOf(preview) {
  const {
    current, original, defaultKey, target, existing, candidateCount, canSave,
  } = preview ?? {}
  let text = '当前分组 ' + String(current)
    + (defaultKey ? '（默认 ' + String(original) + '）' : '')
  if (canSave) {
    const siblings = Array.isArray(existing?.candidates) ? existing.candidates.length : 0
    text += ' → ' + String(target) + (existing ? '（合并后共 ' + (siblings + 1) + ' 个候选）' : '（新建分组）')
  }
  if (canSave && candidateCount === 1) text += '。原分组将不再提供服务，请同步更新调用方。'
  if (target && target === original && defaultKey) text += '。请在下方点击「恢复默认」。'
  return text
}

/**
 * 候选行末尾那枚**来源角标**（`null` = 不渲染）。
 *
 * 四档，**顺序不可交换**：
 *
 * | 判据 | 文案 | 含义 |
 * |---|---|---|
 * | 有 `defaultKey` | `自定义` | 这条候选被**自定义映射**搬到了别的聚合 ID 下 |
 * | `viaPatch` | `内置补丁` | 归属来自 `canonical-models.ts` 的显式补丁 |
 * | `via === 'name'` | `展示名` | 该渠道走 name 通道（id 是内部代号） |
 * | `via === 'id'` | `模型 ID` | 按 id 字面归一 |
 *
 * ⚠️ **`自定义` 必须排第一**：被覆盖过的候选，其 `via` 是它在**原组**里的归属来源 ——
 * 若先判 `viaPatch`，一条被用户搬走的补丁候选会显示「内置补丁」，用户会以为自己的
 * 映射没生效（本文件头第 1 条的反面）。
 * ⚠️ `viaPatch` 与 `via === 'patch'` 是同义的（宿主两个字段一起下发），两处都认，
 * 免得老宿主/新客户端组合下角标消失。
 * ⚠️ 样式类名在这里定：`自定义` 与两类字面来源同用一个次要色小字，**只有**补丁用
 * warning 色块（补丁不是错误，是需要核查）。
 *
 * @param {{
 *   defaultKey?: unknown, via?: unknown, viaPatch?: unknown,
 * }} candidate
 * @returns {{ className: string, label: string, title?: string } | null}
 */
export function aliasSourceBadgeOf(candidate) {
  if (typeof candidate !== 'object' || candidate === null) return null
  const defaultKey = candidate.defaultKey
  if (typeof defaultKey === 'string' && defaultKey.length > 0) {
    return { className: 'dim-jh-aggSource', label: '自定义', title: '默认分组 ' + defaultKey }
  }
  const via = candidate.via
  if (candidate.viaPatch === true || via === 'patch') {
    return {
      className: 'dim-jh-aggCandidatePatch',
      label: '内置补丁',
      title: '这条候选来自显式映射补丁（不是字面推导出来的）'
        + '—— 规格 §7.1 要求对这种来源人工核查一次。',
    }
  }
  if (via === 'name') return { className: 'dim-jh-aggSource', label: '展示名' }
  if (via === 'id') return { className: 'dim-jh-aggSource', label: '模型 ID' }
  return null
}

/**
 * 候选键（`provider\u0000realId`）—— 与宿主**逐字相同**的那一份。
 *
 * ⚠️ 这里 re-export 而不是自己拼：本文件与 `aggregate-panel-logic.js` 都要它，
 * 两处各拼一份必然分叉（本仓库对「同一语义两套判据」有红线）。
 */
export { candidateKeyOf }

/**
 * 把一条候选**拖到另一个卡片**上松手时，必须先弹预览确认吗？（`fromModelId !== toModelId`）
 *
 * ## ⚠️⚠️ 为什么这是一条**独立纯函数**，而不是内联在组件的 `onDrop` 里
 *
 * 这是本 PR **破坏性最强**的操作（一次松手能把候选搬出原组，最后一个候选被搬走时
 * 那个聚合 ID **直接从目录消失**，调用方拿到的是 `MISSING_CREDENTIAL`）。而组件的
 * `onDrop` 在单测里**根本跑不到**（本仓库单测环境没有 react，见本文件头）⇒ 判据内联
 * 在组件里就**零覆盖**。
 *
 * 对抗实测的原形态：把跨组路径改成直接 `setAlias` 提交（跳过预览），**653 条全绿**
 * —— 因为它只改了组件里一行，没有任何用例看得见。⇒ 判据必须住在这里：
 *  ① 纯函数用例逐格锁 跨组 / 同组；
 *  ② `jet-hub.js` 的 `onDrop` 接线源码断言锁「跨组只能开预览、同组才提交顺序」。
 *
 * ## 语义（与交互设计的对应）
 *
 * | 拖动 | 返回 | 组件行为 |
 * |---|---|---|
 * | 跨组（拖到别的卡片） | `true` | 打开「调整模型分组」预览，**等用户点确认**才提交 |
 * | 同组（组内拖排序） | `false` | 松手即提交 `aggregate.setOrder`（与本仓库另两处拖动一致） |
 *
 * ⚠️ 同组松手即提交是**用户验收过**的行为（2026-10-16：「拖动好像是不生效的」——
 * 那时先「预览 + 点保存」，关窗再开顺序就丢了）。别为了「统一都预览」把它改回去。
 *
 * @param {unknown} fromModelId 拖动来源所在的聚合 ID
 * @param {unknown} toModelId 落点卡片的聚合 ID
 * @returns {boolean}
 */
export function dropNeedsPreview(fromModelId, toModelId) {
  return String(fromModelId ?? '') !== String(toModelId ?? '')
}

/**
 * 「模型映射 (N)」里的 **N**：自定义项的**去重**条数。
 *
 * ## ⚠️ 为什么必须去重（真实缺陷，2026-12-19 双审 B4.5）
 *
 * 原先在组件里直接拼：`aliases.length + 空分组数 + 自定义展示名数`。而**一个空分组
 * 同时带自定义名**时，它会被**算两次**（`自定义空分组` 与 `自定义展示名` 两个分区都列它，
 * 总览里确实是两行，但那是**同一项配置**）⇒ 标题里的 N 系统性偏大，用户按 N 去数
 * 总览条目会对不上。
 *
 * ⚠️ 判据的口径：N = 「不同配置项的条数」= 每条候选映射 1 项 + 每个被自定义过的
 * **聚合 ID** 1 项（空分组与展示名指向同一个 ID 时合并成 1 项）。
 *
 * @param {{ aliases?: unknown, names?: unknown } | null | undefined} config 宿主下发的映射配置
 * @param {Array<{ canonicalId?: string }> | null | undefined} models 面板拿到的模型列表
 * @returns {number}
 */
export function aliasConfigCount(config, models) {
  const rules = Array.isArray(config?.aliases) ? config.aliases.length : 0
  const ids = new Set()
  for (const model of Array.isArray(models) ? models : []) {
    if (isEmptyGroup(model) && typeof model?.canonicalId === 'string') ids.add(model.canonicalId)
  }
  const names = config?.names
  if (names && typeof names === 'object' && !Array.isArray(names)) {
    for (const id of Object.keys(names)) ids.add(id)
  }
  return rules + ids.size
}


export const hasOverrides = model => model.customGroup || model.hasCustomName
  || model.candidates.some(c => c.defaultKey)

export function normalizedId(input) {
  return String(input).toLowerCase().trim().replace(/^aggregate\//, '')
    .replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '').slice(0, 128)
}

const reserved = new Set(['auto', 'default-model', 'fast-model', 'balanced-model', 'primary-model', 'deep-model'])
export function idError(id, models, from) {
  if (!/^[a-z0-9][a-z0-9._-]{0,127}$/.test(id)) return '请用小写字母或数字开头，仅允许小写字母、数字及 . _ -，最多 128 个字符'
  if (reserved.has(id) || Object.hasOwn(Object.prototype, id)) return '这个 ID 已保留'
  if (id !== from && models.some(m => m.canonicalId === id)) return '目标 ID 已存在，如需并入请使用整组合并'
  return ''
}

export function splitIds(model, row, models) {
  const suggestions = new Set()
  for (const value of [model.canonicalId + '-' + (row?.provider ?? 'new'), row?.realId ?? model.name, model.canonicalId + '-split']) {
    const base = normalizedId(value).slice(0, 116) || 'model'
    let id = base
    for (let i = 2; idError(id, models) || suggestions.has(id); i++) id = base + '-' + i
    suggestions.add(id)
  }
  return [...suggestions]
}

export function matchesAlias(query, ...fields) {
  const text = fields.join(' ').toLowerCase()
  return query.trim().toLowerCase().split(/\s+/).every(part => text.includes(part))
}

/**
 * 以每组的候选总数预览变动，避免多选时漏报即将断流的分组。
 *
 * ## ⚠️ **已在目标组里的候选必须先排除**（真实缺陷，2026-12-19 双审 B4.4 探针⑤）
 *
 * `rows` 是「要被搬走的候选」列表，而它可能**混进当前就挂在目标组里的行**
 *（「移组 / 拆分」弹窗对 `model.candidates` 全量建 `rows`，用户完全可能选中一条
 * 属于目标组的候选；整组合并 `mergeGroup` 也可能两端有交集）。
 *
 * 原先的实现不做区分，于是同一行**既 -1 又 +2**：
 *
 * | 账 | 原先 | 为什么错 |
 * |---|---|---|
 * | 来源组 | `size → size-1` | 它并没有离开来源组（来源就是目标组） |
 * | 目标组 | `before → before+rows.length` | 它已经在 `before` 里被数过一次了 |
 * | `removed` | 可能误报「停止服务」 | `size === count` 时把整组判成搬空 |
 *
 * ⇒ 判据：**只统计 `model.canonicalId !== target` 的行**（`groupImpact` 比对的是
 * 行所属的聚合 ID 与目标 ID —— 两者相同即「原地不动」）。原地不动的行**从两份账里
 * 一起排除**，`removed` 也只看真正搬走的那些。
 *
 * @param {Array<{ model: { canonicalId?: string, candidates?: unknown[] } }>} rows
 * @param {string} target 目标聚合 ID
 * @param {{ candidates?: unknown[] } | undefined} existing 目标组当前对象（不存在 = 新建）
 * @returns {{ changes: string[], removed: string[] }}
 */
export function groupImpact(rows, target, existing) {
  // ⚠️ 先把「本来就在目标组里」的行剔掉（见上方那张错账表）。
  const movers = (Array.isArray(rows) ? rows : [])
    .filter((row) => row?.model && row.model.canonicalId !== target)
  const moved = new Map()
  for (const { model } of movers) moved.set(model, (moved.get(model) ?? 0) + 1)
  const changes = []
  const removed = []
  for (const [model, count] of moved) {
    const size = Array.isArray(model.candidates) ? model.candidates.length : 0
    changes.push(model.canonicalId + ' ' + size + ' → ' + (size - count))
    if (size === count) removed.push('aggregate/' + model.canonicalId)
  }
  const before = existing?.candidates?.length ?? 0
  if (target) changes.push(target + ' ' + before + ' → ' + (before + movers.length))
  return { changes, removed }
}
