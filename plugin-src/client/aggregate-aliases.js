import * as React from 'react';
import {
  aliasCanSave,
  aliasControlsDisabled,
  aliasExpectedOf,
  aliasOptionsOf,
  aliasPreviewOf,
  aliasProviderIdsOf,
  aliasSelectionOf,
  aliasSourcesOf,
} from './aggregate-alias-logic.js';
import { candidateKeyOf } from './aggregate-panel-logic.js';

const h = React.createElement;

/**
 * 「聚合 → 模型映射」编辑区。
 *
 * ⚠️ 本组件**只做取值与渲染**：所有判据与文案都在 `./aggregate-alias-logic.js` 里
 * （单测环境没有 react ⇒ 组件本身不可测）。改判定请改那个文件并跑
 * `tests/unit/aggregate-aliases-panel.spec.ts`。
 */
export function AggregateAliases({ models, aliases, warning, providerLabel, rpcCall, reload, busy }) {
  const [provider, setProvider] = React.useState('');
  const [realId, setRealId] = React.useState('');
  const [input, setInput] = React.useState('');
  const [saving, setSaving] = React.useState(false);
  const [message, setMessage] = React.useState('');
  const sources = React.useMemo(() => aliasSourcesOf(models), [models]);
  const providers = React.useMemo(() => aliasProviderIdsOf(sources), [sources]);
  const options = React.useMemo(() => aliasOptionsOf(sources, provider), [sources, provider]);
  const { selected, target, current, original, existing } = aliasSelectionOf({
    sources, provider, realId, models, input,
  });
  const disabled = aliasControlsDisabled({ busy, saving, warning });
  const canSave = aliasCanSave({ selected, target, current, original });
  const preview = aliasPreviewOf({
    current, original, defaultKey: selected?.defaultKey, target, existing,
    candidateCount: selected?.model.candidates.length, canSave,
  });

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
      await rpcCall('aggregate.setAlias', {
        provider: row.provider, realId: row.realId, target: next, expected: aliasExpectedOf(row, current),
      });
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
    selected && h('div', { 'aria-live': 'polite' }, preview),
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