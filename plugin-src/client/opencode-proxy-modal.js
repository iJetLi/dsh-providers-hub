// React 是宿主注入的 external；使用命名空间导入以兼容 CJS 打包。
import * as React from 'react'
import {
  accountProxyFallbackSummary,
  channelProxyFallbackSummary,
  channelProxyFor,
  channelProxySummary,
  redactProxyText,
} from './network-panel-ui.js'

const LOCAL_PORT_PRESETS = [
  { port: 7897, label: '7897', url: 'http://127.0.0.1:7897', hint: 'Clash / mihomo 混合端口' },
  { port: 7890, label: '7890', url: 'http://127.0.0.1:7890', hint: 'Clash 旧版 HTTP 端口' },
  { port: 1080, label: '1080', url: 'socks5://127.0.0.1:1080', hint: 'SOCKS5' },
  { port: 10808, label: '10808', url: 'socks5://127.0.0.1:10808', hint: 'SOCKS5（v2rayN 等）' },
]

const MODES = [
  { id: 'local', label: '本地代理端口', hint: '本机已跑着 Clash / v2rayN 之类，直接填它的端口' },
  { id: 'http', label: 'HTTP(S)', hint: '形如 http://user:pass@host:port' },
  { id: 'socks5', label: 'SOCKS5', hint: '形如 socks5://user:pass@host:port' },
]

function guessMode(url) {
  if (!url || url === 'direct') return 'local'
  if (url.includes('127.0.0.1') || url.includes('localhost')) return 'local'
  return url.startsWith('socks5') ? 'socks5' : 'http'
}

/** 仅共享表单与交互；合法性由宿主校验，账号探测与渠道草稿探测各走自己的 RPC。 */
function ProxySettingsModal({
  title, status, hint, fallback, extraHint, radioName, current, savedLabel,
  isChannel = false, onSave, onTest, formatResult, onClose,
}) {
  const [mode, setMode] = React.useState(() => guessMode(savedLabel || current))
  // 在输入框直接明文展示当前代理 URL（或 direct），用 edited 区分是否修改过草稿。
  const [url, setUrl] = React.useState(() => {
    if (isChannel) {
      if (current === 'proxy') return savedLabel || ''
      if (current === 'direct') return 'direct'
      return ''
    }
    return current || ''
  })
  const [edited, setEdited] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [testing, setTesting] = React.useState(false)
  const [error, setError] = React.useState('')
  const [result, setResult] = React.useState(null)
  const pending = React.useRef(false)
  const close = () => { if (!pending.current) onClose?.() }
  const draft = isChannel && !edited ? '' : url.trim()
  const testValue = draft || (isChannel ? undefined : current !== 'direct' ? current : '')
  const canTest = Boolean(isChannel || (testValue && !testValue.includes(':***@')))

  const run = async (operation, value, save = false) => {
    if (pending.current) return
    pending.current = true
    const setPending = save ? setBusy : setTesting
    setPending(true)
    setError('')
    setResult(null)
    try {
      const response = await operation(value)
      if (save) onClose?.(true)
      else setResult(response)
    } catch (err) {
      setError(redactProxyText(err?.message ?? err) || '代理操作失败')
    } finally {
      pending.current = false
      setPending(false)
    }
  }

  const updateUrl = (value) => { setUrl(value); setEdited(true); setError(''); setResult(null) }
  const activeHint = MODES.find((m) => m.id === mode)?.hint ?? ''
  const testResult = result ? formatResult(result) : null
  const clearLabel = isChannel ? '清除渠道覆盖' : '清除代理（继承默认）'

  return React.createElement('div', {
    className: 'dim-jh-modalOverlay',
    onClick: (e) => { if (e.target === e.currentTarget) close() },
    onKeyDown: (e) => { if (e.key === 'Escape') close() },
  },
    React.createElement('div', {
      className: 'dim-jh-modal dim-jh-proxyModal',
      role: 'dialog',
      'aria-label': title,
      'aria-modal': 'true',
    },
      React.createElement('div', { className: 'dim-jh-modalHead dim-jh-proxyHead' },
        React.createElement('div', { className: 'dim-jh-modalTitle' }, title),
        React.createElement('button', {
          type: 'button',
          className: 'dim-jh-btn dim-jh-proxyCloseBtn',
          'aria-label': '关闭',
          disabled: busy || testing,
          onClick: close,
        }, '×'),
      ),
      React.createElement('div', { className: 'dim-jh-modalBody dim-jh-proxyBody' },
        React.createElement('div', { className: 'dim-jh-proxyStatusCard' },
          React.createElement('div', { className: 'dim-jh-proxyStatusLine' }, status),
          React.createElement('p', { className: 'dim-jh-proxyFallback' }, fallback),
          React.createElement('p', { className: 'dim-jh-proxyHint' }, hint),
          extraHint && React.createElement('p', { className: 'dim-jh-proxyHint' }, extraHint),
        ),
        React.createElement('div', { className: 'dim-jh-proxyFormBlock' },
          React.createElement('div', { className: 'dim-jh-proxyModeGroup', role: 'radiogroup', 'aria-label': '代理协议类型' },
            MODES.map((m) => React.createElement('label', {
              key: m.id,
              className: 'dim-jh-proxyModeTab',
              'data-active': mode === m.id ? 'true' : 'false',
            },
              React.createElement('input', {
                type: 'radio',
                name: radioName,
                checked: mode === m.id,
                disabled: busy || testing,
                onChange: () => { setMode(m.id); setError(''); setResult(null) },
              }),
              React.createElement('span', null, m.label),
            )),
          ),
          mode === 'local' && React.createElement('div', { className: 'dim-jh-presetRow' },
            React.createElement('span', { className: 'dim-jh-presetLabel' }, '常用端口'),
            LOCAL_PORT_PRESETS.map((p) => React.createElement('button', {
              key: p.port,
              type: 'button',
              className: 'dim-jh-btn dim-jh-presetBtn',
              'data-active': url.trim() === p.url ? 'true' : 'false',
              title: p.hint,
              disabled: busy || testing,
              onClick: () => updateUrl(p.url),
            }, p.label)),
          ),
          React.createElement('div', { className: 'dim-jh-proxyField' },
            React.createElement('div', { className: 'dim-jh-proxyFieldHead' },
              React.createElement('label', { className: 'dim-jh-proxyFieldLabel', htmlFor: `${radioName}-url` }, '代理地址'),
              React.createElement('span', { className: 'dim-jh-proxyFieldHint' }, activeHint),
            ),
            React.createElement('input', {
              id: `${radioName}-url`,
              className: 'dim-jh-input dim-jh-proxyInput',
              'aria-label': '代理地址',
              placeholder: mode === 'socks5' ? 'socks5://user:pass@host:port' : 'http://user:pass@host:port',
              value: url,
              type: 'text',
              autoComplete: 'off',
              autoFocus: true,
              spellCheck: false,
              disabled: busy || testing,
              onChange: (e) => updateUrl(e.target.value),
            }),
          ),
        ),
        testResult && React.createElement('p', {
          className: 'dim-jh-proxyResult',
          'data-tone': testResult.warning ? 'warn' : 'ok',
          role: 'status',
        }, redactProxyText(testResult.text)),
        error && React.createElement('p', { className: 'dim-jh-proxyError', role: 'alert' }, error),
      ),
      React.createElement('div', { className: 'dim-jh-modalActions dim-jh-proxyFooter' },
        React.createElement('div', { className: 'dim-jh-proxyFooterTools' },
          React.createElement('button', {
            type: 'button', className: 'dim-jh-btn',
            disabled: testing || busy || !canTest,
            onClick: () => run(onTest, testValue),
          }, testing ? '测试中…' : (isChannel && !draft ? '测试当前连接' : '测试连接')),
          current ? React.createElement('button', {
            type: 'button', className: 'dim-jh-btn', disabled: busy || testing,
            onClick: () => run(onSave, '', true),
          }, clearLabel) : null,
          current !== 'direct' ? React.createElement('button', {
            type: 'button', className: 'dim-jh-btn', disabled: busy || testing,
            onClick: () => run(onSave, 'direct', true),
          }, '强制直连') : null,
        ),
        React.createElement('div', { className: 'dim-jh-proxyFooterMain' },
          React.createElement('button', {
            type: 'button', className: 'dim-jh-btn', disabled: busy || testing, onClick: close,
          }, '取消'),
          React.createElement('button', {
            type: 'button', className: 'dim-jh-btn', 'data-kind': 'primary',
            disabled: busy || testing || !draft || draft.includes(':***@'),
            onClick: () => run(onSave, draft, true),
          }, busy ? '保存中…' : '保存'),
        ),
      ),
    ),
  )
}

function AccountProxyModal({ rpcCall, provider, accountId, current, network, hint, ...form }) {
  const [accountConfig, setAccountConfig] = React.useState(null)
  React.useEffect(() => {
    if (!rpcCall) return
    let active = true
    setAccountConfig(null)
    rpcCall('network.settings.get', { channel: provider, accountId }).then((snapshot) => {
      if (active) setAccountConfig(snapshot)
    }).catch(() => {
      // 旧宿主可能没有这条 RPC；保留账号代理的原有保存与探测能力。
    })
    return () => { active = false }
  }, [rpcCall, provider, accountId, network])
  const snapshot = accountConfig ?? network
  const fallback = accountProxyFallbackSummary(
    accountConfig?.accountFallback, channelProxyFor(snapshot, provider), snapshot?.global,
  )
  return React.createElement(ProxySettingsModal, {
    ...form,
    current,
    radioName: `${provider}-proxy-mode`,
    status: !current ? '当前：账号面板未配置代理' : current === 'direct'
      ? '当前：账号强制直连' : `当前：账号代理（${current}）`,
    hint: `${hint} 填入代理地址可覆盖账号出口；强制直连会忽略渠道与全局配置。`,
    fallback,
  })
}

// 保留各账号渠道的独立入口、RPC、探测结果语义；只共用弹窗本体。
export function OpencodeProxyModal({ ctx, accountId, onClose, ...props }) {
  return React.createElement(AccountProxyModal, {
    ...props, provider: 'opencode', accountId, onClose,
    title: '设置出口代理',
    hint: 'OpenCode 的免费通道按出口 IP 限流，共用出口的账号共享额度。',
    onSave: (proxy) => ctx.rpc({ method: 'opencode.setProxy', payload: { accountId, proxy } }),
    onTest: (proxy) => ctx.rpc({ method: 'opencode.testProxy', payload: { proxy } }),
    formatResult: (r) => ({ text: `出口 IP ${r.exitIp}（${r.country || '未知地区'}）· ${r.latencyMs}ms` }),
  })
}

export function GeminiProxyModal({ ctx, accountId, onClose, ...props }) {
  return React.createElement(AccountProxyModal, {
    ...props, provider: 'gemini', accountId, onClose,
    title: '设置 Gemini 出口代理',
    hint: 'Google 的登录与接口都在墙外，插件进程不读系统代理。',
    onSave: (proxy) => ctx.rpc({ method: 'gemini.setProxy', payload: { accountId, proxy } }),
    onTest: (proxy) => ctx.rpc({ method: 'gemini.testProxy', payload: { proxy } }),
    formatResult: (r) => ({ text: `已连通 Google（HTTP ${r.status}）· ${r.latencyMs}ms` }),
  })
}

export function QoderProxyModal({ ctx, accountId, onClose, provider = 'qoder', ...props }) {
  const isCn = provider === 'qodercn'
  return React.createElement(AccountProxyModal, {
    ...props, provider, accountId, onClose,
    title: isCn ? '设置 Qoder（中国版）出口代理' : '设置 Qoder 出口代理',
    hint: isCn ? 'Qoder 中国版固定直连。' : 'Qoder 国际版在中国大陆可能无法直连；插件进程不读系统代理。',
    onSave: (proxy) => ctx.rpc({ method: 'qoder.setProxy', payload: { accountId, proxy } }),
    onTest: (proxy) => ctx.rpc({ method: 'qoder.testProxy', payload: { proxy, provider: isCn ? 'qodercn' : 'qoder' } }),
    formatResult: (r) => ({
      text: `已连通 ${r.host || (isCn ? 'openapi.qoder.com.cn' : 'openapi.qoder.sh')}（HTTP ${r.status}）· ${r.latencyMs}ms`,
    }),
  })
}

export function MinimaxIntlProxyModal({ ctx, accountId, onClose, ...props }) {
  return React.createElement(AccountProxyModal, {
    ...props, provider: 'minimaxintl', accountId, onClose,
    title: '设置 MiniMax 国际站出口代理',
    hint: '国际站按出口 IP 分流：中国大陆来源会被转到中国站，而中国站不认国际站账号。',
    extraHint: '另有「MiniMax 国际站分流设置」（X-Forwarded-For）：它只声明海外 IP；本设置真正改变出口，两者可叠加。',
    onSave: (proxy) => ctx.rpc({ method: 'minimaxintl.setProxy', payload: { accountId, proxy } }),
    onTest: (proxy) => ctx.rpc({ method: 'minimaxintl.testProxy', payload: { proxy } }),
    formatResult: (r) => ({
      warning: r.geoRouted,
      text: r.geoRouted
        ? `代理可用，但出口仍被判定为中国大陆（HTTP ${r.status}）· ${r.latencyMs}ms —— 换个海外出口的代理再试`
        : `出口已在海外，未被分流（HTTP ${r.status}）· ${r.latencyMs}ms`,
    }),
  })
}

export function ChannelProxyModal({ channel, global, rpcCall, onSaved, onClose }) {
  const { id, name, setting } = channel
  // 这是面板自己有没有存覆盖，仅供按钮判定。脱敏 label 永不进入草稿或保存载荷。
  const current = setting.panelMode === 'inherit' ? '' : setting.panelMode
  const test = (proxy) => rpcCall('network.settings.testChannel', {
    channel: id,
    ...(proxy === undefined ? {} : { proxy }),
  })
  return React.createElement(ProxySettingsModal, {
    title: `设置 ${name} 渠道代理`,
    isChannel: true,
    current,
    savedLabel: redactProxyText(setting.label),
    radioName: 'channel-proxy-mode',
    status: `当前：${channelProxySummary(channel, global)}`,
    fallback: channelProxyFallbackSummary(channel, global),
    hint: '渠道代理影响没单独设出口的账号及渠道请求；账号级设置优先。强制直连会忽略全局设置。',
    onSave: async (proxy) => { onSaved?.(await rpcCall('network.settings.setChannel', { channel: id, proxy })) },
    onTest: test,
    onClose,
    formatResult: (r) => ({
      text: `${r.effectiveMode === 'proxy' ? '经代理' : '直连'} · 出口 IP ${r.exitIp} · ${r.latencyMs}ms`,
    }),
  })
}


/**
 * 「添加 OpenCode 账号」弹窗（**组件**，用 `React.createElement(OpencodeKeyModal, props)` 渲染）。
 *
 * ## ⚠️⚠️ 同样是组件，不能直接函数调用
 *
 * 见上方 {@link OpencodeProxyModal} 的说明：直接调用会让本组件的 `useState`
 * 被算进 ProviderPanel，React 抛 #310 并让整个设置页白屏（真实事故 2026-10-02）。
 *
 * ## ⚠️ 为什么不用 `window.prompt`
 *
 * DSH 客户端跑在**沙箱**环境里，`prompt()` 直接抛
 * `prompt() is not supported`（真机报障 2026-10-01：
 * 「添加账号失败：prompt() is not supported」）。本仓库其余交互一律
 * 自绘 modal（见 `jet-hub.js` 的 BackupPanel），这里保持一致。
 *
 * ## 为什么输入框内容不进 React state
 *
 * API key 是凭据。放进 `useState` 会让它随每次父组件重渲染经过整棵组件树，
 * 也可能被 devtools 的组件树检查器读到 —— 与「key 存 credentials、
 * 不进明文」的口径不符。故用 `inputRef` + DOM 读值。
 * 只有**错误信息**进 state（它需要触发重渲染显示）。
 *
 * @param props { error, busy, inputRef, onSubmit(value), onSubmitAnonymous(), onClose }
 */
export function OpencodeKeyModal({ error, busy, inputRef, onSubmit, onSubmitAnonymous, onClose }) {
  const [mode, setMode] = React.useState('key')
  const submit = () => {
    if (mode === 'anonymous') {
      onSubmitAnonymous()
      return
    }
    // 空串 = 没填就点确认：静默关弹窗，不报错（免费通道本来就能用）。
    const value = inputRef && inputRef.current ? inputRef.current.value : ''
    if (String(value).trim() === '') return
    onSubmit(value)
  }
  return React.createElement('div', {
    className: 'dim-jh-modalOverlay',
    onClick: (e) => { if (e.target === e.currentTarget && !busy && onClose) onClose() },
  },
    React.createElement('div', {
      className: 'dim-jh-modal',
      role: 'dialog',
      'aria-modal': 'true',
      style: { maxWidth: '520px' },
    },
      React.createElement('div', { className: 'dim-jh-modalHead' },
        React.createElement('div', { className: 'dim-jh-modalTitle' }, '添加 OpenCode 账号'),
      ),
      // 两种身份：API key 账号 / 匿名通道（无需凭据）。
      React.createElement('div', { className: 'dim-jh-fieldRow' },
        [
          { id: 'key', label: 'API key 账号' },
          { id: 'anonymous', label: '匿名通道' },
        ].map((m) => React.createElement('label', { key: m.id, className: 'dim-jh-radio' },
          React.createElement('input', {
            type: 'radio',
            name: 'opencode-add-mode',
            checked: mode === m.id,
            onChange: () => setMode(m.id),
          }),
          m.label,
        )),
      ),
      mode === 'key'
        ? React.createElement(React.Fragment, null,
            React.createElement('p', { className: 'dim-jh-modalHint' },
              // ⚠️ 前缀**两种都要提**：opencode 2026-10-22 起签发 `oc_sk_…`
              // （Gitee IKPLRU），旧号手里仍是 `sk-…`；只写一种会让另一种的人
              // 以为自己的 key 不对。生成地址也从旧的 `/auth` 更正到控制台账号页。
              '在 opencode.ai/console/account 生成 API key 后粘贴到下方'
              + '（旧 key 形如 sk-…，新 key 形如 oc_sk_…）。'
              + '可启用付费模型，并为每个账号单独设置出口代理。'),
            // ⚠️ 内容必须在 modalBody 里（flex:1; min-height:0; overflow-y:auto），
            // 否则弹窗内容会被裁掉（见 jet-hub.js 既有 modal 的注释）。
            React.createElement('div', { className: 'dim-jh-modalBody' },
              React.createElement('div', { className: 'dim-jh-formRows' },
                React.createElement('input', {
                  ref: inputRef,
                  className: 'dim-jh-input',
                  // ⚠️ password 类型：API key 是凭据，不该在屏幕上裸显。
                  type: 'password',
                  placeholder: 'sk-… / oc_sk_…',
                  autoFocus: true,
                  // Enter 直接提交：粘贴 key 后最自然的动作就是回车。
                  onKeyDown: (e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      submit();
                    }
                  },
                }),
              ),
              // ⚠️ 错误留在弹窗内：把整个账号列表切成错误态会让用户刚填的 key
              // 与错误信息一起消失，只能刷新重试。
              error
                ? React.createElement('p', { className: 'dim-jh-error', role: 'alert' }, '添加失败：' + error)
                : null,
            ))
        : React.createElement('div', { className: 'dim-jh-modalBody' },
            React.createElement('p', { className: 'dim-jh-modalHint' },
              '匿名通道无需任何凭据（上游认字面量 public），用于免费模型。'
              + '可以添加多条，每条可单独设置出口代理。'),
            // ⚠️⚠️ **诚实说明指纹不增加配额**：匿名通道按出口 IP 限额
            // （实测：换 key、换伪装头、换指纹全部无效）。要多份额度只能给
            // 不同匿名通道配**不同代理**；指纹分离的价值是防关联。
            // 不说清楚的话，用户加 5 条匿名通道却只看到一份额度，会以为坏了。
            React.createElement('p', { className: 'dim-jh-hint' },
              '注意：匿名通道的额度按「出口 IP」计算。多条匿名通道若共用同一个出口，'
              + '额度不会增加；给它们分别配置不同代理，才会各自获得独立额度。'),
            error
              ? React.createElement('p', { className: 'dim-jh-error', role: 'alert' }, '添加失败：' + error)
              : null,
          ),
      React.createElement('div', { className: 'dim-jh-modalActions' },
        React.createElement('button', {
          type: 'button',
          className: 'dim-jh-btn dim-jh-btnPrimary',
          disabled: busy,
          onClick: submit,
        }, busy ? '添加中…' : '添加'),
        React.createElement('button', {
          type: 'button',
          className: 'dim-jh-btn',
          disabled: busy,
          onClick: () => { if (onClose) onClose() },
        }, '取消'),
      ),
    ),
  )
}
