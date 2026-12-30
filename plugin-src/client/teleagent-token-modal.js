/**
 * TeleAgent（天翼 AI）登录弹窗 —— **导入本机旧连接器登录 / 粘贴 token**。
 *
 * ## 两条路
 *
 * 1. 「导入本机已有登录」：读旧连接器 `dsh-connect-teleagent` 的
 *    `TELEAGENT_ACCESS_TOKEN`（不覆盖，保留回滚），沿用它的设备 id；
 * 2. 「粘贴登录」：粘贴官方登录流程里的 token / `teleai-cowork://auth?token=…`
 *    深链 / 旧连接器导出的凭据 JSON。
 *
 * ## 三条纪律
 *
 * 1. **纯展示组件**：不调 RPC。副作用（导入 / 关闭）全在 `jet-hub.js`；
 * 2. **粘贴格式全交给宿主归一**（`src/teleagent.ts`）⇒ 这里只判空；
 * 3. **写清 token 从哪来**：官方登录后的地址栏只有授权 `code`（不是 token，
 *    也不能换 token），token 只出现在 `cowork/auth?code=…` 请求的 Location 响应头
 *    或随后换 token 请求的响应体里 —— 不写清用户会粘一个 code 进来。
 *
 * 宿主没有可用的刷新接口：token 约 30 天有效，过期后回这个弹窗重新导入。
 *
 * @module plugin-src/client/teleagent-token-modal.js
 */

import React from 'react'

/**
 * @param {object} props
 * @param {() => void} [props.onClose] 取消（只关弹窗，不产生账号）
 * @param {() => void} [props.onImportExisting] 导入本机旧连接器登录
 * @param {(tokenText: string) => void} [props.onSubmitToken] 粘贴 token / 深链 / 旧凭据 JSON
 * @param {boolean} [props.busy] 正在导入（禁用按钮）
 * @param {string} [props.importError] 导入失败文案
 */
export function TeleagentTokenModal({ onClose, onImportExisting, onSubmitToken, busy, importError }) {
  const [tokenText, setTokenText] = React.useState('')
  const ready = tokenText.trim().length > 0 && !busy

  return React.createElement('div', {
    className: 'dim-jh-modalOverlay',
    onClick: (e) => { if (e.target === e.currentTarget && !busy && onClose) onClose() },
  },
  React.createElement('div', {
    className: 'dim-jh-modal',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': '登录 TeleAgent (天翼 AI)',
    style: { maxWidth: '480px' },
  },
  React.createElement('div', { className: 'dim-jh-modalHead' },
    React.createElement('div', { className: 'dim-jh-modalTitle' }, '登录 TeleAgent (天翼 AI)'),
  ),
  React.createElement('div', { className: 'dim-jh-modalBody', style: { textAlign: 'left' } },
    React.createElement('p', { className: 'dim-jh-modalHint' },
      '方式一：如果本机之前用旧 TeleAgent 连接器登录过，直接点下面按钮即可（会沿用原来的设备指纹，不覆盖旧登录，便于回滚）：'),
    React.createElement('button', {
      type: 'button',
      className: 'dim-jh-btn',
      'data-kind': 'primary',
      disabled: !!busy,
      onClick: () => { if (!busy && onImportExisting) onImportExisting() },
      style: { marginTop: '6px' },
    }, busy ? '处理中…' : '导入本机已有登录'),
    React.createElement('p', { className: 'dim-jh-modalHint', style: { marginTop: '12px' } },
      '方式二：粘贴新的登录 token。支持裸 token、teleai-cowork://auth?token=… 链接，或旧连接器导出的凭据 JSON：'),
    React.createElement('textarea', {
      value: tokenText,
      onChange: (e) => setTokenText(e.target.value),
      rows: 5,
      placeholder: 'eyJ… 或 teleai-cowork://auth?token=… 或 { "token": "…" }',
      style: {
        width: '100%',
        boxSizing: 'border-box',
        marginTop: '8px',
        fontFamily: 'monospace',
        fontSize: '12px',
        resize: 'vertical',
      },
    }),
    React.createElement('p', { className: 'dim-jh-modalHint', style: { marginTop: '8px' } },
      'token 怎么来：官方登录完成的地址栏里只有授权 code，不是 token。请在浏览器开发者工具 → Network 勾选「保留日志（Preserve log）」，重新授权一次，查看 cowork/auth?code=… 请求的响应头 Location，或随后换 token 请求的响应体，复制里面的 teleai-cowork:// 链接或 token。'),
    importError
      ? React.createElement('p', { className: 'dim-jh-error', role: 'alert' }, importError)
      : null,
  ),
  React.createElement('div', { className: 'dim-jh-modalActions' },
    React.createElement('button', {
      type: 'button',
      className: 'dim-jh-btn',
      'data-kind': 'primary',
      disabled: !ready,
      onClick: () => { if (ready && onSubmitToken) onSubmitToken(tokenText.trim()) },
    }, busy ? '处理中…' : '粘贴登录'),
    React.createElement('button', {
      type: 'button',
      className: 'dim-jh-btn',
      disabled: !!busy,
      onClick: () => { if (onClose) onClose() },
    }, '取消'),
  )))
}

export default TeleagentTokenModal
