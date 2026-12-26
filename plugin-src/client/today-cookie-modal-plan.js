/**
 * Today 双站登录弹窗的**判据层**（纯函数，零依赖）。
 *
 * ## 为什么单独成文件（PR #323 对抗审计 P0）
 *
 * 组件 `today-cookie-modal.js` 第一行就 `import * as React from 'react'`，而 **`react`
 * 不在 devDependencies** ⇒ 该文件在 vitest 里**无法 import**，测试只能
 * `readFileSync` + 文本断言。于是这四条变异此前**全绿**：
 *
 * | 变异 | 后果 |
 * |---|---|
 * | `siteLabel` 写死 `'Today (国内版)'` | 国际版弹窗显示国内版标题 |
 * | `showOtpTab` 由 `isIntl && !editing` 改成 `!editing` | **国内版**出现 OTP 页签，而 todayai.cn 上游已停用 OTP ⇒ 用户点了只会失败，报错还指向错误方向 |
 * | `onSubmitCookie(trimmed)` 改成 `(cookieText)` | 带首尾空白的 Cookie 被原样提交 |
 * | `onVerifyOtp(email, otp)` 实参对调 | 校验必然失败且无日志 |
 *
 * 抽到本文件后，判据可以**直接单测**（`tests/unit/today-cookie-modal-style.spec.ts`），
 * 组件行为逐字节不变（只是把内联表达式换成调用这些函数）。
 */

/**
 * Today 双站的**站点派生**（纯函数，可直接单测）。
 *
 * ## 为什么抽出来（PR #323 对抗审计 M10/M13 实测）
 *
 * 组件原来把 `isIntl / siteUrl / siteLabel / showOtpTab` 四件事各自内联在 JSX 闭包里，
 * 而 `react` 不在 devDependencies ⇒ 组件在本仓**根本无法 import**，测试只能 `readFileSync`
 * 做文本断言。于是这两条变异**全绿**：
 * - 把 `siteLabel` 写死成 `'Today (国内版)'` ⇒ 国际版弹窗显示国内版标题；
 * - 把 `showOtpTab` 从 `isIntl && !editing` 改成 `!editing` ⇒ **国内版**出现 OTP 页签，
 *   而 todayai.cn 上游已停用 OTP —— 用户点了只会失败，且报错指向错误方向。
 *
 * 抽成纯函数后，上面两条都能被行为级断言抓住，且组件行为逐字节不变。
 */
export function todaySiteOf(provider) {
  const isIntl = provider === 'todayintl'
  return {
    isIntl,
    siteUrl: isIntl ? 'https://today.ai' : 'https://todayai.cn',
    siteLabel: isIntl ? 'Today (国际版)' : 'Today',
  }
}

/** OTP 页签**只在国际站 + 非编辑态**出现（国内站上游已停用 OTP）。 */
export function todayShowOtpTab(provider, editing) {
  return provider === 'todayintl' && !editing
}

/** Cookie 提交判据：去空白后非空、且不忙 ⇒ 返回要提交的值，否则 `null`（不提交）。 */
export function planTodayCookieSubmit({ cookieText, busy }) {
  if (busy) return null
  const trimmed = typeof cookieText === 'string' ? cookieText.trim() : ''
  return trimmed.length === 0 ? null : trimmed
}

/** 发码判据：非空、未在发送、不忙 ⇒ 返回去空白后的邮箱，否则 `null`。 */
export function planTodayOtpSend({ email, sendingOtp, busy }) {
  if (busy || sendingOtp) return null
  const trimmed = typeof email === 'string' ? email.trim() : ''
  return trimmed.length === 0 ? null : trimmed
}

/**
 * OTP 校验判据：两个字段都非空、且不忙 ⇒ 返回**定序**的 `{ email, otp }`。
 *
 * ⚠️ 返回对象而不是两个位置参数，是为了锁死「实参顺序」—— 审计 M6a 把
 * `onVerifyOtp(trimmedEmail, trimmedOtp)` 对调成 `(otp, email)`，此前全绿。
 */
export function planTodayOtpVerify({ email, otp, busy }) {
  if (busy) return null
  const trimmedEmail = typeof email === 'string' ? email.trim() : ''
  const trimmedOtp = typeof otp === 'string' ? otp.trim() : ''
  if (trimmedEmail.length === 0 || trimmedOtp.length === 0) return null
  return { email: trimmedEmail, otp: trimmedOtp }
}
