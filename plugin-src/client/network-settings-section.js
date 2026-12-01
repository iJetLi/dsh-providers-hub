import * as React from 'react'

import {
  describeProxyOrigin,
  NETWORK_SETTINGS_CHANGED,
  redactProxyText,
} from './network-panel-ui.js'

function EffectiveStatus({ settings }) {
  const { global, channels } = settings
  const covered = Array.isArray(channels) ? channels.filter((channel) => channel.inheritsGlobal) : []
  const independent = Array.isArray(channels)
    ? channels.filter((channel) => channel.setting?.mode !== 'inherit').length
    : 0
  return React.createElement('div', { className: 'dim-jh-networkStatus', 'aria-live': 'polite' },
    React.createElement('p', null,
      '当前生效：',
      global.mode === 'proxy'
        ? React.createElement(React.Fragment, null,
            '全局代理 ',
            React.createElement('code', null, redactProxyText(global.label)))
        : global.mode === 'direct'
          ? '强制直连'
          : '直连'),
    React.createElement('p', null, '当前生效来源：' + describeProxyOrigin(global.origin)),
    React.createElement('p', null,
      '覆盖 ' + String(covered.length) + ' 个渠道'
      + (covered.length > 0
        ? '：' + covered.slice(0, 4).map((channel) => channel.name).join('、')
          + (covered.length > 4 ? '…' : '')
        : '')),
    covered.length > 0
      ? React.createElement('details', null,
          React.createElement('summary', null, '展开覆盖渠道'),
          React.createElement('ul', { className: 'dim-jh-networkList' },
            covered.map((channel) => React.createElement('li', { key: channel.id }, channel.name))))
      : null,
    React.createElement('p', null, '另有 ' + String(independent) + ' 个渠道已单独设置，不受影响'))
}

function GlobalImpactDialog({ impact, busy, error, onAction, onCancel }) {
  const affected = Array.isArray(impact?.affected) ? impact.affected : []
  const hasAffected = affected.length > 0
  const unaffected = Array.isArray(impact?.unaffected) ? impact.unaffected : []
  const unaffectedCount = Number(impact?.unaffectedCount ?? unaffected.length)
  const primaryRef = React.useRef(null)

  React.useEffect(() => {
    primaryRef.current?.focus?.()
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
    const onKeyDown = (event) => {
      if (event.key !== 'Escape') return
      event.preventDefault?.()
      event.stopPropagation?.()
      if (!busy) onCancel()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [busy, onCancel])

  return React.createElement('div', {
    className: 'dim-jh-modalOverlay dim-jh-networkImpactOverlay',
    onClick: (event) => {
      event.stopPropagation?.()
      if (event.target === event.currentTarget && !busy) onCancel()
    },
  },
  React.createElement('div', {
    className: 'dim-jh-modal dim-jh-networkImpactDialog',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-labelledby': 'dim-jh-global-impact-title',
    onClick: (event) => event.stopPropagation?.(),
  },
  React.createElement('h3', { id: 'dim-jh-global-impact-title', className: 'dim-jh-modalTitle' }, '确认全局代理影响面'),
  React.createElement('p', { className: 'dim-jh-networkImpactText' }, '将跟随本次全局设置的未配置渠道：' + String(affected.length) + ' 个'),
  hasAffected
    ? React.createElement(React.Fragment, null,
        React.createElement('ul', { className: 'dim-jh-networkList dim-jh-networkImpactList', 'aria-label': '受影响渠道' },
          affected.map((channel) => React.createElement('li', { key: channel.id }, channel.name))),
        React.createElement('p', { className: 'dim-jh-networkWarning' },
          '这些海外渠道将经代理出网，代理不可用时登录/推理会失败或变慢'))
    : React.createElement('p', { className: 'dim-jh-networkImpactText' }, '当前没有未单独配置的渠道。'),
  React.createElement('p', { className: 'dim-jh-networkImpactText' },
    '另有 ' + String(unaffectedCount) + ' 个渠道已单独设置（不会随「仅应用到未配置项」变动）：'),
  unaffected.length > 0
    ? React.createElement('ul', { className: 'dim-jh-networkList dim-jh-networkImpactList', 'aria-label': '未受影响渠道' },
        unaffected.map((channel) => React.createElement('li', { key: channel.id },
          `${channel.name}（${describeProxyOrigin(channel.origin)}）`)))
    : null,
  unaffectedCount > 0
    ? React.createElement('p', { className: 'dim-jh-settingsNote' },
        '选择「仅应用到未配置项」将保留以上独立配置；选择「保存并覆盖全部配置」会清零并覆盖所有渠道与账号级的单独配置（含 network.yaml 与 C2A_* 基线），统一跟随本次全局设置。')
    : null,
  error
    ? React.createElement('p', { className: 'dim-jh-networkError', role: 'alert' }, error)
    : null,
  React.createElement('div', { className: 'dim-jh-modalActions' },
    React.createElement('button', {
      ref: primaryRef,
      type: 'button',
      className: 'dim-jh-btn',
      'data-kind': 'primary',
      autoFocus: true,
      disabled: busy,
      onClick: () => onAction('save'),
    }, '保存（仅应用到未配置项）'),
    React.createElement('button', {
      type: 'button',
      className: 'dim-jh-btn',
      title: '清空所有渠道级与账号级的单独代理覆盖，全部统一跟随本次全局设置',
      disabled: busy,
      onClick: () => onAction('override_all'),
    }, '保存并覆盖全部配置'),
    React.createElement('button', {
      type: 'button',
      className: 'dim-jh-btn',
      disabled: busy,
      onClick: onCancel,
    }, '取消'))))
}

function NetworkProxyForm({ settings, onUpdated }) {
  const [proxy, setProxy] = React.useState(undefined)
  const [noProxy, setNoProxy] = React.useState(() => (settings.noProxy || []).join('\n'))
  const [error, setError] = React.useState('')
  const [notice, setNotice] = React.useState('')
  const [busy, setBusy] = React.useState(false)
  const [testing, setTesting] = React.useState(false)
  const [testNotice, setTestNotice] = React.useState('')
  const [testError, setTestError] = React.useState('')
  const [confirmation, setConfirmation] = React.useState(null)

  React.useEffect(() => {
    setNoProxy((settings.noProxy || []).join('\n'))
  }, [settings])

  const buildDraft = () => ({
    ...(proxy === undefined ? {} : { proxy: proxy.trim() }),
    noProxy: noProxy
      .split(/[\n,，]/)
      .map((rule) => rule.trim())
      .filter(Boolean),
  })

  async function testConnection() {
    if (busy || testing || confirmation) return
    const draft = buildDraft()
    setTesting(true)
    setTestError('')
    setTestNotice('')
    setError('')
    try {
      const r = await onUpdated.test(draft)
      setTestNotice(`${r.effectiveMode === 'proxy' ? '经代理' : '直连'} · 出口 IP ${r.exitIp} · ${r.latencyMs}ms`)
    } catch (err) {
      setTestError(redactProxyText(err?.message ?? err) || '代理测试失败')
    } finally {
      setTesting(false)
    }
  }

  async function preview() {
    if (busy || testing || confirmation) return
    const draft = buildDraft()
    setBusy(true)
    setError('')
    setNotice('')
    setTestError('')
    setTestNotice('')
    try {
      const impact = await onUpdated.preview(draft)
      setConfirmation({ draft, impact })
    } catch {
      // URL 可能含凭据；错误文案不用接口或浏览器抛出的原始文本。
      setError('无法预览影响面。请检查代理 URL 和 noProxy 格式，或刷新后重试。')
    } finally {
      setBusy(false)
    }
  }

  async function apply(action) {
    if (busy || !confirmation) return
    setBusy(true)
    setError('')
    try {
      const token = confirmation.impact?.confirmations?.[action]
        ?? (action === (confirmation.impact?.action ?? 'save') ? confirmation.impact?.confirmation : '')
      const next = await onUpdated.save(confirmation.draft, token, action)
      setProxy(undefined)
      if (Array.isArray(next?.noProxy)) setNoProxy(next.noProxy.join('\n'))
      setConfirmation(null)
      setNotice('已保存，设置即时生效。')
    } catch (err) {
      if (typeof err === 'object' && err !== null && 'code' in err && err.code === 'conflict') {
        setConfirmation(null)
        setError('渠道设置已变化，请重新预览后确认。')
        await onUpdated.reloadStatus()
      } else {
        setError('保存失败，当前设置未更新。请稍后再试。')
      }
    } finally {
      setBusy(false)
    }
  }

  return React.createElement(React.Fragment, null,
    React.createElement('form', {
      className: 'dim-jh-networkForm',
      onSubmit: (event) => {
        event?.preventDefault?.()
        return preview()
      },
    },
    React.createElement('label', { htmlFor: 'dim-jh-global-proxy', className: 'dim-jh-networkLabel' }, '全局代理 URL'),
    React.createElement('div', { className: 'dim-jh-networkInputRow' },
      React.createElement('input', {
        id: 'dim-jh-global-proxy',
        className: 'dim-jh-input',
        type: 'text',
        autoComplete: 'off',
        spellCheck: false,
        value: proxy === undefined
          ? (settings.global?.panelMode === 'proxy' && settings.global?.label
              ? redactProxyText(settings.global.label)
              : settings.global?.panelMode === 'direct'
                ? 'direct'
                : '')
          : proxy,
        placeholder: '代理 URL / direct / 留空',
        onChange: (event) => {
          setProxy(event.target.value)
          setTestNotice('')
          setTestError('')
        },
        'aria-describedby': 'dim-jh-global-proxy-hint',
      }),
      React.createElement('button', {
        type: 'button',
        className: 'dim-jh-btn',
        disabled: busy || testing,
        onClick: () => {
          setProxy('direct')
          setTestNotice('')
          setTestError('')
        },
      }, '设为直连'),
      React.createElement('button', {
        type: 'button',
        className: 'dim-jh-btn',
        disabled: busy || testing,
        onClick: () => {
          setProxy('')
          setTestNotice('')
          setTestError('')
        },
      }, '清空')),
    React.createElement('p', { id: 'dim-jh-global-proxy-hint', className: 'dim-jh-settingsNote' },
      '支持 http://、https://、socks5://、socks5h://。填写 direct 可强制直连；清空面板值后，回退到文件或环境变量，均未配置时直连。',
      proxy === '' ? ' 本次保存将清除面板代理地址。' : proxy === 'direct' ? ' 本次保存将强制直连。' : ''),
    React.createElement('label', { htmlFor: 'dim-jh-global-noproxy', className: 'dim-jh-networkLabel' }, 'noProxy 直连例外'),
    React.createElement('textarea', {
      id: 'dim-jh-global-noproxy',
      className: 'dim-jh-input dim-jh-networkTextarea',
      rows: 3,
      spellCheck: false,
      value: noProxy,
      onChange: (event) => {
        setNoProxy(event.target.value)
        setTestNotice('')
        setTestError('')
      },
      placeholder: '*.example.com\n192.168.1.0/24',
      'aria-describedby': 'dim-jh-global-noproxy-hint',
    }),
    React.createElement('p', { id: 'dim-jh-global-noproxy-hint', className: 'dim-jh-settingsNote' },
      '支持域名、通配后缀、IP、CIDR。每行一条，也可用逗号分隔。'),
    React.createElement('div', { className: 'dim-jh-settingsNote' },
      '内置直连（不可移除）：' + (settings.builtinNoProxy || []).join(' / ')),
    Array.isArray(settings.inheritedNoProxy) && settings.inheritedNoProxy.length > 0
      ? React.createElement('div', { className: 'dim-jh-settingsNote' },
          '来自文件或环境变量：' + settings.inheritedNoProxy.join(' / '))
      : null,
    testError
      ? React.createElement('p', { className: 'dim-jh-networkError', role: 'alert' }, testError)
      : null,
    testNotice
      ? React.createElement('p', { className: 'dim-jh-networkSaved', role: 'status' }, testNotice)
      : null,
    error && !confirmation
      ? React.createElement('p', { className: 'dim-jh-networkError', role: 'alert' }, error)
      : null,
    notice
      ? React.createElement('p', { className: 'dim-jh-networkSaved', role: 'status' }, notice)
      : null,
    React.createElement('div', { className: 'dim-jh-settingsSectionActions' },
      React.createElement('button', {
        type: 'submit',
        className: 'dim-jh-btn',
        'data-kind': 'primary',
        disabled: busy || testing,
      }, busy && !confirmation ? '正在计算…' : '保存'),
      React.createElement('button', {
        type: 'button',
        className: 'dim-jh-btn',
        disabled: busy || testing,
        onClick: () => testConnection(),
      }, testing ? '测试中…' : '测试连接'))),
    React.createElement(EffectiveStatus, { settings }),
    confirmation
      ? React.createElement(GlobalImpactDialog, {
          impact: confirmation.impact,
          busy,
          error,
          onAction: (action) => apply(action),
          onCancel: () => {
            setConfirmation(null)
            setError('')
          },
        })
      : null)
}

/**
 * Jet Hub「设置」弹窗中的「网络与代理」分段（原 codearts2api 顶栏 /settings 页迁移而来）。
 *
 * 保留三级继承、本地回环直连与生效口径说明，支持保存前预览影响面并二次确认，
 * 保存成功后广播 `dim-jh:network-settings-changed` 通知总览条与侧栏徽标同步刷新。
 */
export function NetworkProxySettingsSection({ rpcCall, initialSettings, onSaved }) {
  const [settings, setSettings] = React.useState(() =>
    Array.isArray(initialSettings?.channels) && initialSettings?.global ? initialSettings : null)
  const [failed, setFailed] = React.useState(false)
  const [attempt, setAttempt] = React.useState(0)

  React.useEffect(() => {
    if (Array.isArray(initialSettings?.channels) && initialSettings?.global) {
      setSettings((prev) => prev ?? initialSettings)
    }
  }, [initialSettings])

  React.useEffect(() => {
    let active = true
    const load = async () => {
      try {
        const value = await rpcCall('network.settings.get', {})
        if (active && Array.isArray(value?.channels) && value?.global) {
          setSettings(value)
          setFailed(false)
        } else if (active && !settings) {
          setFailed(true)
        }
      } catch {
        if (active) setFailed(true)
      }
    }
    void load()
    const eventTarget = typeof window !== 'undefined' && typeof window.addEventListener === 'function' ? window : null
    eventTarget?.addEventListener(NETWORK_SETTINGS_CHANGED, load)
    return () => {
      active = false
      eventTarget?.removeEventListener(NETWORK_SETTINGS_CHANGED, load)
    }
  }, [rpcCall, attempt])

  const handlers = React.useMemo(() => ({
    test(draft) {
      return rpcCall('network.settings.testGlobal', draft)
    },
    preview(draft) {
      return rpcCall('network.settings.previewGlobal', draft)
    },
    async save(draft, confirmation, action) {
      const next = await rpcCall('network.settings.setGlobal', { ...draft, confirmation, action })
      if (Array.isArray(next?.channels) && next?.global) setSettings(next)
      if (typeof onSaved === 'function') {
        onSaved(next, { refreshAccounts: action === 'override_all' })
      } else if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof Event === 'function') {
        window.dispatchEvent(new Event(NETWORK_SETTINGS_CHANGED))
      }
      return next
    },
    async reloadStatus() {
      try {
        const latest = await rpcCall('network.settings.get', {})
        if (Array.isArray(latest?.channels) && latest?.global) setSettings(latest)
      } catch {
        // 预览仍会使用服务器的最新状态。
      }
    },
  }), [rpcCall, onSaved])

  return React.createElement('div', {
    className: 'dim-jh-settingsSection',
    id: 'dim-jh-network-settings',
    'data-settings-section': 'network',
  },
  React.createElement('div', { className: 'dim-jh-settingsSectionTitle' }, '网络与代理'),
  React.createElement('div', { className: 'dim-jh-networkExplain' },
    React.createElement('p', null,
      '代理按三级继承：账号 > 渠道 > 全局。某一级留空则向上继承，全部为空时直连。'
      + '全局默认为空（直连），渠道级与账号级默认留空并跟随上级配置。'),
    React.createElement('ul', null,
      React.createElement('li', null, '账号级：账号卡片上的「代理」按钮'),
      React.createElement('li', null, '渠道级：渠道管理页头部的「渠道代理」按钮'),
      React.createElement('li', null,
        '全局级：此处。设置后，白名单内未单独配置渠道代理的渠道会经此代理出网。国内渠道固定直连，不受全局代理影响。')),
    React.createElement('p', null, '本地回环地址（127.0.0.1 / localhost / ::1）始终直连，不受代理影响。'),
    React.createElement('p', null,
      '面板内修改即时生效，无需重启；/data/network.yaml 的改动需重启容器。两者同时存在时以面板设置为准。')),
  React.createElement('div', { className: 'dim-jh-networkSubTitle' }, '全局级代理'),
  settings
    ? React.createElement(NetworkProxyForm, { settings, onUpdated: handlers })
    : failed
      ? React.createElement('div', { className: 'dim-jh-settingsInlineFail', role: 'alert' },
          React.createElement('p', { style: { margin: '0 0 6px' } }, '无法读取代理设置，请确认宿主已加载支持此功能的渠道插件。'),
          React.createElement('button', {
            type: 'button',
            className: 'dim-jh-btn',
            onClick: () => {
              setFailed(false)
              setAttempt((value) => value + 1)
            },
          }, '重试'))
      : React.createElement('p', { className: 'dim-jh-settingsNote', role: 'status' }, '正在读取代理设置…'))
}
