import * as React from 'react'
import { candidateKeyOf, isEmptyGroup } from './aggregate-panel-logic.js'
import {
  aliasSourcesOf, aliasOptionsOf, aliasProviderIdsOf, aliasSelectionOf, aliasExpectedOf,
  aliasControlsDisabled, aliasCanSave, aliasPreviewOf, aliasConfigCount, groupImpact, idError,
  normalizedId, splitIds, matchesAlias,
} from './aggregate-alias-logic.js'

const h = React.createElement
const button = (label, onClick, disabled, props) => h('button', {
  type: 'button', className: 'dim-jh-btn', onClick, disabled, ...props,
}, label)
const alert = text => text && h('div', { role: 'alert', className: 'dim-jh-aliasRisk' }, text)
const sourceFields = row => ({
  provider: row.provider, realId: row.realId, expected: aliasExpectedOf(row, row.model?.canonicalId),
})

export function useAliasManager({ models, config, rpcCall, load, busy, setNotice, locate }) {
  const [dialog, open] = React.useState(null)
  const [saving, setSaving] = React.useState(false)
  const [error, setError] = React.useState('')
  const [onlyCustom, filter] = React.useState(false)
  const disabled = !config || aliasControlsDisabled({ busy, saving, warning: config?.warning })
  const sources = React.useMemo(() => aliasSourcesOf(models), [models])
  // ⚠️ 计数走纯函数（`aliasConfigCount`）：空分组 + 自定义名指向**同一个 ID** 时只算 1 项。
  //    内联在这里的话「去重」这条判据零覆盖（本组件在单测里渲染不了），
  //    而那正是 2026-12-19 双审 B4.5 的真缺陷（标题 N 系统性偏大）。
  const count = aliasConfigCount(config, models)
  function show(next) {
    setError('')
    open(next)
  }
  async function submit(action, payload, focusId) {
    if (disabled) return
    setSaving(true)
    setError('')
    try {
      if (action === 'setAlias') await rpcCall('aggregate.setAlias', payload)
      else await rpcCall('aggregate.' + action, payload)
      show(null)
      setNotice('已保存模型分组设置')
      await load(false, { keepNotice: true })
      if (focusId) locate(focusId)
    } catch (e) {
      const message = e?.message ?? '保存失败，请刷新后重试'
      if (dialog) setError(message)
      else setNotice(message)
    } finally {
      setSaving(false)
    }
  }
  function save(row, target) {
    return submit('setAlias', { ...sourceFields(row), target }, target)
  }
  function remove(model) {
    const from = model.canonicalId
    const related = config.aliases.filter(rule => rule.target === from)
    if (!model.candidates.length && !related.length) return submit('deleteGroup', { from })
    show({ kind: 'delete', model })
  }
  return { show, dialog, count, onlyCustom, filter, disabled, saving, error, sources, models,
    config, locate, save, submit, remove }
}

export function AggregateAliases({ manager }) {
  const { models, sources, show, config, locate, disabled, onlyCustom, filter, save, remove, submit } = manager
  const [query, search] = React.useState('')
  const byId = new Map(models.map(m => [m.canonicalId, m]))
  const entry = (key, label, id, edit, reset, resetLabel) =>
    matchesAlias(query, label, id) && h('div', { className: 'dim-jh-aliasRule', key },
      h('code', null, label),
      byId.has(id) && button('定位', () => locate(id)),
      edit && button('修改', edit, disabled),
      button(resetLabel, reset, disabled))
  const section = (title, rows) => rows.some(Boolean) && h('section', null, h('strong', null, title), rows)
  return h('section', { className: 'dim-jh-aggAliases', 'aria-label': '自定义配置总览' },
    h('div', { className: 'dim-jh-aliasActions' },
      button('+ 搜索候选添加映射', () => show({ kind: 'search' }), disabled),
      button('+ 新建聚合模型', () => show({ kind: 'create' }), disabled),
      h('label', null, h('input', { type: 'checkbox', checked: onlyCustom, onChange: e => filter(e.target.checked) }), '仅看自定义项')),
    alert(config.warning),
    manager.count === 0 ? '还没有自定义项。展开模型，点击候选右侧的「移组 / 拆分」开始调整。'
      : h('input', { type: 'search', value: query, placeholder: '搜索配置、渠道或模型 ID', 'aria-label': '搜索配置', onChange: e => search(e.target.value) }),
    h('div', { className: 'dim-jh-aliasOverview' },
      section('自定义空分组', models.filter(isEmptyGroup).map(m =>
        entry(m.canonicalId, m.name + ' · ' + m.canonicalId, m.canonicalId,
          () => show({ kind: 'rename', model: m }), () => remove(m), '删除空分组'))),
      section('自定义展示名', Object.entries(config.names).map(([id, name]) =>
        entry(id, id + ' → ' + name, id, byId.has(id) && (() => show({ kind: 'rename', model: byId.get(id) })),
          () => submit('clearName', { from: id }), '恢复默认名'))),
      section('候选映射', config.aliases.map(rule => {
        const row = sources.get(candidateKeyOf(rule))
        return entry(candidateKeyOf(rule), rule.provider + '/' + rule.realId + ' → ' + rule.target + (row ? '' : '（已离线）'),
          rule.target, row && (() => show({ kind: 'move', model: row.model, row })),
          () => save(rule, null), row ? '恢复默认' : '清理')
      }))))
}

function searchBox(value, change, label) {
  return h('input', { type: 'search', placeholder: label, 'aria-label': label, value, onChange: e => change(e.target.value) })
}

function CandidatePicker({ manager, selected, toggle, providerLabel, ProviderLogo, exclude, single }) {
  const [query, search] = React.useState('')
  const sources = manager.sources
  const rows = React.useMemo(() => aliasProviderIdsOf(sources).flatMap(provider =>
    aliasOptionsOf(sources, provider)), [sources])
  const matches = rows.filter(row => row.model.canonicalId !== exclude && matchesAlias(query,
    row.provider, providerLabel(row.provider), row.realId, row.realName, row.model.canonicalId, row.model.name))
  return h('div', { className: 'dim-jh-aliasPicker' },
    searchBox(query, search, '搜索渠道、原始模型或当前分组'),
    h('div', { className: 'dim-jh-aliasList' }, matches.length ? matches.map(row => {
      const key = candidateKeyOf(row)
      const content = [h(ProviderLogo, { key: 'logo', provider: row.provider }), providerLabel(row.provider),
        h('code', { key: 'id', title: row.realName }, row.realId), h('small', { key: 'group' }, row.model.canonicalId)]
      return single ? button(content, () => toggle(row), false, { key, className: 'dim-jh-aliasOption' })
        : h('label', { key, className: 'dim-jh-aliasOption' },
          h('input', { type: 'checkbox', checked: selected.has(key), onChange: () => toggle(row) }), ...content)
    }) : '没有匹配的候选'))
}

function TargetPicker({ models, from, target, choose, ProviderLogo }) {
  const [query, search] = React.useState('')
  const matches = models.filter(m => m.canonicalId !== from && matchesAlias(query, m.name, m.canonicalId))
  return h('div', { className: 'dim-jh-aliasPicker' },
    searchBox(query, search, '搜索已有聚合模型或调用 ID'),
    h('div', { className: 'dim-jh-aliasList' }, matches.length ? matches.map(m => {
      const providers = [...new Set(m.candidates.map(c => c.provider))]
      return button([
        h('strong', { key: 'name' }, m.name), h('code', { key: 'id' }, m.canonicalId),
        h('span', { key: 'logos', className: 'dim-jh-aliasLogos' }, providers.slice(0, 5).map(provider =>
          h(ProviderLogo, { provider, key: provider }))),
        h('small', { key: 'count' }, isEmptyGroup(m) ? '空分组' : m.candidates.length + ' 个候选'),
      ], () => choose(m.canonicalId), false, { key: m.canonicalId, className: 'dim-jh-aliasOption', 'aria-pressed': target === m.canonicalId })
    }) : '没有匹配的分组'))
}

function IdField({ id, change, error, suggestions }) {
  const fixed = normalizedId(id)
  return h('div', null,
    h('label', null, '聚合模型 ID', h('input', { type: 'text', placeholder: '无需 aggregate/ 前缀',
      value: id, 'aria-invalid': Boolean(error), onChange: e => change(e.target.value) })),
    fixed && fixed !== id && button('一键转为规范 ID：' + fixed, () => change(fixed)),
    id && error && alert(error),
    suggestions && h('div', { className: 'dim-jh-aliasActions' }, suggestions.map(value =>
      button(value, () => change(value), false, { key: value, 'aria-pressed': id === value }))))
}

const titles = {
  create: '新建聚合模型', rename: '重命名聚合模型', move: '调整模型分组', merge: '整组合并',
  add: '添加候选', search: '搜索候选添加映射', delete: '解散自定义分组',
}

export function AliasDialog({ manager, providerLabel, ProviderLogo }) {
  const { dialog, show, models, sources, save, submit, saving, disabled } = manager
  const { kind, model, row } = dialog
  const from = model?.canonicalId
  const size = model?.candidates.length ?? 0
  const moving = kind === 'move' || kind === 'merge'
  const renaming = kind === 'rename'
  const [split, setSplit] = React.useState(false)
  const [to, choose] = React.useState(dialog.target ?? '')
  const [selected, select] = React.useState(new Set())
  const suggestions = moving ? splitIds(model, row, models) : []
  const [id, change] = React.useState(renaming ? from : suggestions[0] ?? '')
  const [name, setName] = React.useState(renaming ? model.name : '')
  const root = React.useRef(null)
  React.useEffect(() => {
    const prev = document.activeElement
    root.current?.querySelector('input,button')?.focus()
    return () => prev?.focus?.()
  }, [])
  const close = () => { if (!saving) show(null) }
  const creating = split || kind === 'create'
  const target = creating || renaming ? id : kind === 'add' ? from : to
  const invalid = creating || renaming ? idError(id, models, renaming ? from : undefined) : ''
  const rows = moving ? (row ? [row] : model.candidates.map(c => ({ ...c, model })))
    : [...selected].map(key => sources.get(key)).filter(Boolean)
  const { current, original, existing } = aliasSelectionOf({ sources, ...row, models, input: target })
  const restoring = row?.defaultKey && !split && original === target
  const impact = groupImpact(rows, target, existing)
  const canSave = aliasCanSave({ selected: row, current, original, target })
  const blocked = disabled || invalid || (moving && (!target || (row && !canSave && !restoring)))
    || (kind === 'add' && !rows.length) || (renaming && id === from && name === model.name)
  function toggle(c) {
    if (kind === 'search') return show({ kind: 'move', row: c, model: c.model })
    const key = candidateKeyOf(c)
    const next = new Set(selected)
    if (!next.delete(key)) next.add(key)
    select(next)
  }
  function confirm() {
    if (blocked) return
    const candidates = rows.map(sourceFields)
    if (creating) return submit('createGroup', { target, name, candidates }, target)
    if (renaming) return submit('renameGroup', { from, to: id, name }, id)
    if (kind === 'delete') return submit('deleteGroup', { from, dissolve: true })
    if (kind === 'add') return submit('moveCandidates', { target, candidates }, target)
    if (kind === 'merge') return submit('mergeGroup', { from, to: target }, target)
    return save(row, restoring ? null : target)
  }
  const primary = creating ? (rows.length ? '创建并迁入 (' + rows.length + ')' : '创建空分组')
    : renaming ? '保存修改' : kind === 'add' ? '添加候选 (' + rows.length + ')'
      : kind === 'delete' ? '确认解散' : restoring ? '恢复默认' : '确认合并'
  const idField = h(IdField, { id, change, error: invalid, suggestions: split ? suggestions : null })
  const nameField = h('div', null,
    h('label', null, '展示名称', h('input', { type: 'text', maxLength: 128, placeholder: '选填，留空使用默认展示名',
      value: name, onChange: e => setName(e.target.value) })),
    renaming && model.hasCustomName && button('恢复默认名 ' + model.defaultName, () => setName(model.defaultName)))
  const preview = rows.length > 0 && target && !invalid && h('div', { 'aria-live': 'polite' },
    row && h('div', null, aliasPreviewOf({ current, original, defaultKey: row.defaultKey, target, existing, canSave })),
    h('div', null, impact.changes.join(' · ')),
    impact.removed.length > 0 && alert(impact.removed.join('、') + ' 将停止服务，请同步更新调用方配置。'))
  return h('div', { className: 'dim-jh-modalOverlay',
    onClick: e => { if (e.target === e.currentTarget) close() },
    onKeyDown: e => {
      if (e.key === 'Escape') { e.stopPropagation(); close() }
      if (e.key === 'Tab') {
        const els = [...root.current.querySelectorAll('input:not(:disabled),button:not(:disabled)')]
        if (document.activeElement === (e.shiftKey ? els[0] : els.at(-1))) {
          e.preventDefault()
          const next = e.shiftKey ? els.at(-1) : els[0]
          next?.focus()
        }
      }
    },
  }, h('section', { className: 'dim-jh-modal dim-jh-aliasModal', role: 'dialog', 'aria-modal': true, 'aria-label': titles[kind], ref: root },
    h('div', { className: 'dim-jh-modalHead' }, h('strong', { className: 'dim-jh-modalTitle' }, titles[kind])),
    h('div', { className: 'dim-jh-modalBody' },
      row ? h('div', { className: 'dim-jh-aliasActions' }, h(ProviderLogo, { provider: row.provider }),
        providerLabel(row.provider), h('code', null, row.realId), '当前组 ' + from + ' · 默认组 ' + original)
        : model && h('div', null, 'aggregate/' + from + ' · 默认展示名 ' + model.defaultName + ' · ' + size + ' 个候选'),
      moving && h('div', { className: 'dim-jh-aliasActions' },
        button('合并到已有分组', () => setSplit(false), false, { 'aria-pressed': !split }),
        button('拆分为独立新分组', () => setSplit(true), false, { 'aria-pressed': split })),
      moving && !split && h(TargetPicker, { models, from, target, choose, ProviderLogo }),
      creating && h('div', { className: 'dim-jh-aliasFields' }, idField, nameField),
      renaming && h('div', { className: 'dim-jh-aliasFields' }, nameField, idField),
      ['create', 'add', 'search'].includes(kind) && h(CandidatePicker, {
        manager, selected, toggle, providerLabel, ProviderLogo, single: kind === 'search', exclude: from,
      }),
      creating && !invalid && h('div', null, rows.length
        ? '将创建 aggregate/' + id + ' 并迁入 ' + rows.length + ' 个渠道候选'
        : '将创建空聚合模型占位卡片「' + (name.trim() || id) + '」(aggregate/' + id + ')，创建后置顶展示，可随时拖入或添加候选，有可用候选前不会对外暴露'),
      renaming && (id === from
        ? '仅更新面板与模型选择器展示名称，调用入口 aggregate/' + from + ' 保持不变，不影响现有调用方'
        : size > 0 && !invalid && alert('将把当前组内全部 ' + size + ' 个候选迁移至新入口 aggregate/' + id
          + '，原调用入口 aggregate/' + from + ' 将停止服务，请确认并同步更新调用方配置')),
      kind === 'delete' && alert('将删除分组、展示名及其映射（含离线来源），组内候选将恢复默认分组。'),
      preview),
    alert(manager.error),
    h('div', { className: 'dim-jh-aliasActions' }, button('取消', close, saving),
      kind !== 'search' && button(saving ? '保存中…' : primary, confirm, Boolean(blocked), { className: 'dim-jh-btn dim-jh-aliasPrimary' }))))
}
