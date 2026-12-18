import * as React from 'react';
import { candidateKeyOf } from './aggregate-panel-logic.js';

const h = React.createElement;

/** 只编辑一条来源，列表同时保留暂时离线的渠道，便于清理旧规则。 */
export function AggregateAliases({ models, aliases, warning, providerLabel, rpcCall, reload, busy }) {
  const [provider, setProvider] = React.useState('');
  const [realId, setRealId] = React.useState('');
  const [input, setInput] = React.useState('');
  const [saving, setSaving] = React.useState(false);
  const [message, setMessage] = React.useState('');
  const sources = React.useMemo(() => {
    const rows = new Map();
    for (const model of models) {
      for (const c of model.candidates) rows.set(candidateKeyOf(c), { ...c, model });
    }
    return rows;
  }, [models]);
  const list = [...sources.values()];
  const providers = [...new Set(list.map(c => c.provider))].sort();
  const options = list.filter(c => c.provider === provider).sort((a, b) => a.realId.localeCompare(b.realId));
  const selected = sources.get(candidateKeyOf({ provider, realId }));
  const target = input.trim();
  const current = selected?.model.canonicalId;
  const original = selected?.defaultKey ?? current;
  const existing = models.find(m => m.canonicalId === target);
  const disabled = busy || saving || Boolean(warning);
  const canSave = selected && target && target !== current && target !== original;

  function choose(channel, id, value = '') {
    setProvider(channel);
    setRealId(id);
    setInput(value);
    setMessage('');
  }

  async function save(row, next) {
    if (disabled) return;
    setSaving(true);
    setMessage('');
    try {
      const expected = row.target ?? (row.defaultKey ? current : null);
      await rpcCall('aggregate.setAlias', { provider: row.provider, realId: row.realId, target: next, expected });
      choose('', '');
      setMessage(next === null ? '已恢复默认分组' : '映射已保存');
      await reload(false);
    } catch (error) {
      setMessage(error?.message ?? '保存映射失败');
    } finally {
      setSaving(false);
    }
  }

  return h('section', { className: 'dim-jh-aggAliases', 'aria-label': '自定义模型映射' },
    h('strong', null, '自定义模型映射'),
    h('div', null, '选择已有聚合 ID 可合并候选，输入新 ID 可拆分。仅影响聚合路由，请先确认模型版本和能力一致。'),
    warning && h('div', { role: 'alert' }, warning),
    h('div', { className: 'dim-jh-aliasFields' },
      h('label', null, '来源渠道',
        h('select', { value: provider, disabled, onChange: e => choose(e.target.value, '') },
          h('option', { value: '' }, '选择渠道'),
          providers.map(id => h('option', { key: id, value: id }, providerLabel(id) + ' · ' + id)))),
      h('label', null, '原始模型 ID',
        h('select', { value: realId, disabled: disabled || !provider, onChange: e => choose(provider, e.target.value) },
          h('option', { value: '' }, '选择模型'),
          options.map(c => h('option', { key: c.realId, value: c.realId }, c.realId)))),
      h('label', null, '目标聚合 ID',
        h('input', { list: 'dim-jh-aliasTargets', placeholder: '选择或输入 ID，无需 aggregate/ 前缀',
          disabled: disabled || !selected, value: input, maxLength: 128,
          onChange: e => { setInput(e.target.value); setMessage(''); } }),
        h('datalist', { id: 'dim-jh-aliasTargets' },
          models.map(m => h('option', { key: m.canonicalId, value: m.canonicalId }, m.name)))),
      h('button', { type: 'button', className: 'dim-jh-btn', disabled: disabled || !canSave,
        onClick: () => save(selected, target) }, saving ? '保存中…' : '保存映射')),
    selected && h('div', { 'aria-live': 'polite' },
      '当前分组 ' + current + (selected.defaultKey ? '（默认 ' + original + '）' : ''),
      canSave ? ' → ' + target + (existing ? '（合并后共 ' + (existing.candidates.length + 1) + ' 个候选）' : '（新建分组）') : '',
      canSave && selected.model.candidates.length === 1 ? '。原分组将不再提供服务，请同步更新调用方。' : '',
      target && target === original && selected.defaultKey ? '。请在下方点击「恢复默认」。' : ''),
    message && h('div', { role: 'status' }, message),
    aliases.map(rule => {
      const key = candidateKeyOf(rule);
      const source = sources.get(key);
      return h('div', { key, className: 'dim-jh-aliasRule' },
        h('code', null, rule.provider + '/' + rule.realId + ' → ' + rule.target,
          source ? '' : '（当前目录中无此模型）'),
        source && h('button', { type: 'button', className: 'dim-jh-btn', disabled,
          onClick: () => choose(rule.provider, rule.realId, rule.target) }, '编辑'),
        h('button', { type: 'button', className: 'dim-jh-btn', disabled,
          onClick: () => save(rule, null) }, '恢复默认'));
    }));
}
