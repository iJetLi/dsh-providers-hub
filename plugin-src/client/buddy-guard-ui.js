/**
 * buddy 账号守护的**纯逻辑/文案**（客户端半边；宿主见 `src/buddy-account-guard.ts`）。
 *
 * 单独成文件是为了能在没有 React 的单测里直接 import（`jet-hub.js` import 了 React，
 * 单测环境没有它）。组件只负责把这里的结果挂到 DOM / 发 RPC。
 */

export const BUDDY_GUARD_MODE_OPTIONS = Object.freeze([
  { value: 'off', label: '关闭守护', hint: '不限制同时启用数量，也不自动轮换。' },
  {
    value: 'conservative',
    label: '保守模式',
    hint: '最多同时启用 1 个账号。当前账号的免费模型额度耗尽 → 停用它，等间隔后按顺序自动启用下一个「可轮换」账号。',
  },
  {
    value: 'passion',
    label: '激情模式',
    hint: '最多同时启用 2 个账号。一个额度耗尽 → 停用它，等间隔后再补一个新的；两次自动启用之间同样隔一个完整间隔。',
  },
])

export const BUDDY_GUARD_DEFAULT_GAP_SECONDS = 60
export const BUDDY_GUARD_MIN_GAP_SECONDS = 1
export const BUDDY_GUARD_MAX_GAP_SECONDS = 600

const MODES = new Set(['off', 'conservative', 'passion'])

/**
 * 归一化 `buddyGuard.get` 的返回值。形状不对直接返回 null（调用方显示读取失败，
 * 绝不把缺字段当成「守护关闭」静默展示）。
 */
export function normalizeBuddyGuardView(raw) {
  const guard = raw && typeof raw === 'object' ? raw.guard : undefined
  if (!guard || typeof guard !== 'object') return null
  if (!MODES.has(guard.mode)) return null
  if (typeof guard.gapMs !== 'number' || !Number.isFinite(guard.gapMs) || guard.gapMs <= 0) return null
  const list = (value) => (Array.isArray(value) ? value.filter((x) => typeof x === 'string') : [])
  const lock = guard.riskLock && typeof guard.riskLock === 'object' ? guard.riskLock : null
  const pending = guard.pending && typeof guard.pending === 'object' && typeof guard.pending.atMs === 'number'
    ? { atMs: guard.pending.atMs, targetCount: numberOf(guard.pending.targetCount), modelId: typeof guard.pending.modelId === 'string' ? guard.pending.modelId : undefined }
    : null
  return {
    mode: guard.mode,
    gapMs: guard.gapMs,
    rotatable: list(guard.rotatable),
    manualHold: list(guard.manualHold),
    riskLock: lock === null ? null : {
      atMs: numberOf(lock.atMs),
      reason: typeof lock.reason === 'string' && lock.reason.length > 0 ? lock.reason : '上游风控信号',
      accountId: typeof lock.accountId === 'string' ? lock.accountId : undefined,
      model: typeof lock.model === 'string' ? lock.model : undefined,
    },
    pending,
    lastAutoEnableAtMs: numberOf(guard.lastAutoEnableAtMs),
    lastDisableAtMs: numberOf(guard.lastDisableAtMs),
  }
}

function numberOf(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** 毫秒 → 输入框里的秒数（整数；默认 60）。 */
export function gapMsToSeconds(gapMs) {
  if (typeof gapMs !== 'number' || !Number.isFinite(gapMs) || gapMs <= 0) return BUDDY_GUARD_DEFAULT_GAP_SECONDS
  return Math.round(gapMs / 1000)
}

/**
 * 把输入框文本解析成毫秒。接受整数秒（1–600）；不合法返回 `{error}`，不静默钳制。
 */
export function parseGapSecondsInput(text) {
  const trimmed = String(text ?? '').trim()
  if (!/^\d+$/.test(trimmed)) {
    return { error: `轮换间隔必须是 ${BUDDY_GUARD_MIN_GAP_SECONDS}–${BUDDY_GUARD_MAX_GAP_SECONDS} 秒之间的整数` }
  }
  const seconds = Number(trimmed)
  if (seconds < BUDDY_GUARD_MIN_GAP_SECONDS || seconds > BUDDY_GUARD_MAX_GAP_SECONDS) {
    return { error: `轮换间隔必须是 ${BUDDY_GUARD_MIN_GAP_SECONDS}–${BUDDY_GUARD_MAX_GAP_SECONDS} 秒之间的整数` }
  }
  return { gapMs: seconds * 1000, seconds }
}

/** 模式选项（供渲染；未知/缺失值按 off 展示，但 normalize 已先拒绝未知模式）。 */
export function buddyGuardModeOption(mode) {
  return BUDDY_GUARD_MODE_OPTIONS.find((o) => o.value === mode) || BUDDY_GUARD_MODE_OPTIONS[0]
}

/** 风险锁定的可读说明（用于红色横幅）。 */
export function buddyGuardLockText(lock) {
  if (!lock) return ''
  const where = [lock.accountId ? `账号 ${lock.accountId}` : '', lock.model ? `模型 ${lock.model}` : ''].filter(Boolean).join(' · ')
  return `buddy 渠道已触发风控锁定：${lock.reason}${where ? `（${where}）` : ''}。`
    + '全部 buddy 账号已停用并拒绝启用；确认风险解除后手动解锁，解锁不会自动启用任何账号。'
}

/** 待执行自动补位的倒计时（秒，向上取整，最小 0）。 */
export function buddyGuardPendingSeconds(pending, nowMs) {
  if (!pending || typeof pending.atMs !== 'number') return 0
  return Math.max(0, Math.ceil((pending.atMs - nowMs) / 1000))
}

/** 面板顶部一行状态摘要（按优先级：风控锁定 > 待执行补位 > 模式说明）。 */
export function buddyGuardSummaryLines(guard, nowMs) {
  if (!guard) return []
  const lines = []
  const option = buddyGuardModeOption(guard.mode)
  lines.push(`${option.label} · 最多同时启用 ${guard.mode === 'passion' ? 2 : guard.mode === 'conservative' ? 1 : '不限'} 个账号`)
  if (guard.riskLock) {
    lines.push(buddyGuardLockText(guard.riskLock))
  } else if (guard.pending) {
    const seconds = buddyGuardPendingSeconds(guard.pending, nowMs)
    lines.push(`等待间隔：${seconds}s 后自动启用下一个「可轮换」账号（目标同时启用 ${guard.pending.targetCount} 个）`)
  } else if (guard.mode !== 'off') {
    lines.push('免费模型额度耗尽才会轮换；其它限流/风控信号会立即锁定整个 buddy 渠道并停用全部账号。')
  }
  const rotatableCount = guard.rotatable.length
  if (guard.mode !== 'off' && rotatableCount === 0) {
    lines.push('还没有账号被勾选「可轮换」：守护不会自动启用任何账号。')
  }
  return lines
}

/** 账号卡片「可轮换」勾选框的提示文案。 */
export function buddyGuardRotatableTitle(rotatable) {
  return rotatable
    ? '已勾选「可轮换」：守护轮换时可按面板顺序自动启用此账号；取消勾选后不会自动启用。'
    : '未勾选「可轮换」：守护永远不会自动启用此账号（手动启用/停用仍可用）。'
}

/** 把 RPC 拒绝原因整理成用户可见的一句话（空原因也要说出来，不能静默）。 */
export function buddyGuardActionError(action, error) {
  const detail = error && typeof error.message === 'string' && error.message.length > 0 ? error.message : '未知错误'
  return `${action}失败：${detail}`
}
