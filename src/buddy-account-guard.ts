/**
 * buddy（国内版 CodeBuddy）账号守护。
 *
 * 目标只有一个：**降低多账号并发/快速切换触发上游风控的概率**，同时不打断正在进行的请求。
 *
 * - 保守模式：任意时刻最多启用 1 个 buddy 账号；当前账号**免费模型额度耗尽**时，
 *   先落盘停用它，等一个守护间隔（默认 60s），再按面板手动顺序自动启用下一个
 *   标了「可轮换」的账号。
 * - 激情模式：最多启用 2 个；一个耗尽后另一个保持启用，等间隔后再补一个。
 * - 其它任何限流/风控信号（频率 429/6004、11140、渠道校验、模型饱和、非免费模型额度耗尽…）
 *   ⇒ 立即停用全部 buddy 账号并落盘风控锁定，只能人工「解除风控锁定」。
 * - 自动启用只考虑用户显式标了 `rotatable` 的账号；手动停用的账号进入 manualHold，
 *   不会被自动重新启用。手动关闭当前账号不会触发自动补位。
 *
 * 本模块**不 import 任何适配器**（`account-pool` 依赖它；适配器依赖 `account-pool`），
 * 失败报文分类在 `buddy-guard-signals.ts`，真正发请求/等待重试由 `buddy-adapter.ts`
 * 的 guarded 循环完成。状态落盘在 state.json 的 `buddyGuard` 键，由 `AccountPool`
 * 经同一条写队列整体保存（漏键会被其它写入抹掉，见 `queueStoreSave`）。
 */

import { nextUtc8DayStartMs } from './model-queue.js'
import { classifyBuddyFailure } from './buddy-guard-signals.js'

export type BuddyGuardMode = 'off' | 'conservative' | 'passion'

export const BUDDY_GUARD_MODES: readonly BuddyGuardMode[] = ['off', 'conservative', 'passion']
/** 守护只管国内 buddy；workbuddy 是另一个产品面，不接入。 */
export const BUDDY_GUARD_PROVIDER = 'buddy'
export const BUDDY_GUARD_DEFAULT_GAP_MS = 60_000
export const BUDDY_GUARD_MIN_GAP_MS = 1_000
export const BUDDY_GUARD_MAX_GAP_MS = 600_000

export interface BuddyGuardRiskLock {
  atMs: number
  reason: string
  accountId?: string
  model?: string
}

export interface BuddyGuardPending {
  /** 计划自动启用下一个账号的时刻（毫秒）。 */
  atMs: number
  /** 本次间隔的计时起点：最近一次自动启用或守护停用的时刻。改间隔时按它重算。 */
  baseMs: number
  /** 这次自动补位希望达到的启用数（<= 模式上限）。 */
  targetCount: number
  /** 触发轮换的模型；用于跳过在该模型上仍在额度冷却中的账号。arming 时为空。 */
  modelId?: string
}

export interface BuddyGuardState {
  mode: BuddyGuardMode
  gapMs: number
  /** 被用户手动停用的账号：在用户手动重新启用之前不参与任何自动启用。 */
  manualHold: Record<string, true>
  riskLock?: BuddyGuardRiskLock
  /** 最近一次**自动**启用账号的时刻（用于保证两次自动启用之间至少隔一个 gap）。 */
  lastAutoEnableAtMs?: number
  /** 最近一次守护自动停用账号（轮换/超限/锁定）的时刻。 */
  lastDisableAtMs?: number
  pending?: BuddyGuardPending
}

interface GuardSlot {
  /** 允许执行自动启用的最早时刻。 */
  atMs: number
  targetCount: number
  modelId?: string
}

export function emptyBuddyGuardState(): BuddyGuardState {
  return { mode: 'off', gapMs: BUDDY_GUARD_DEFAULT_GAP_MS, manualHold: {} }
}

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 8_640_000_000_000_000
}

function sanitizeTrueMap(raw: unknown): Record<string, true> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, true> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (key.length > 0 && value === true) out[key] = true
  }
  return out
}

/** 读侧闸门：备份/state.json 是用户可编辑输入，任何脏值都退回安全默认（关闭/默认间隔）。 */
export function sanitizeBuddyGuardState(raw: unknown): BuddyGuardState {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return emptyBuddyGuardState()
  const value = raw as Record<string, unknown>
  const mode = BUDDY_GUARD_MODES.includes(value.mode as BuddyGuardMode) ? value.mode as BuddyGuardMode : 'off'
  const gap = value.gapMs
  const gapMs = typeof gap === 'number' && Number.isInteger(gap) && gap >= BUDDY_GUARD_MIN_GAP_MS && gap <= BUDDY_GUARD_MAX_GAP_MS
    ? gap
    : BUDDY_GUARD_DEFAULT_GAP_MS
  const state: BuddyGuardState = {
    mode,
    gapMs,
    manualHold: sanitizeTrueMap(value.manualHold),
  }
  if (isTimestamp(value.lastAutoEnableAtMs)) state.lastAutoEnableAtMs = value.lastAutoEnableAtMs
  if (isTimestamp(value.lastDisableAtMs)) state.lastDisableAtMs = value.lastDisableAtMs
  const lock = value.riskLock
  if (lock !== null && typeof lock === 'object' && !Array.isArray(lock)) {
    const l = lock as Record<string, unknown>
    if (isTimestamp(l.atMs)) {
      state.riskLock = {
        atMs: l.atMs,
        reason: typeof l.reason === 'string' ? l.reason.slice(0, 300) : '上游风控信号',
        ...(typeof l.accountId === 'string' && l.accountId.length > 0 ? { accountId: l.accountId } : {}),
        ...(typeof l.model === 'string' && l.model.length > 0 ? { model: l.model } : {}),
      }
    }
  }
  const pending = value.pending
  if (pending !== null && typeof pending === 'object' && !Array.isArray(pending)) {
    const p = pending as Record<string, unknown>
    if (isTimestamp(p.atMs) && isTimestamp(p.baseMs) && typeof p.targetCount === 'number'
      && Number.isInteger(p.targetCount) && p.targetCount >= 1 && p.targetCount <= 2) {
      state.pending = {
        atMs: p.atMs,
        baseMs: p.baseMs,
        targetCount: p.targetCount,
        ...(typeof p.modelId === 'string' && p.modelId.length > 0 ? { modelId: p.modelId } : {}),
      }
    }
  }
  return state
}

/** 严格写入校验（RPC）：不静默钳制/回落，不合法直接返回错误文案。 */
export function validateBuddyGuardGapMs(value: unknown): string | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < BUDDY_GUARD_MIN_GAP_MS || value > BUDDY_GUARD_MAX_GAP_MS) {
    return `轮换间隔必须是 ${BUDDY_GUARD_MIN_GAP_MS / 1000}–${BUDDY_GUARD_MAX_GAP_MS / 1000} 秒之间的整数毫秒值`
  }
  return undefined
}

export function buddyGuardCap(mode: BuddyGuardMode): number {
  return mode === 'conservative' ? 1 : mode === 'passion' ? 2 : 0
}

/** 用户可读的 RPC 视图（不含内部 manualHold 表以外的实现细节；manualHold 用于 UI 解释）。 */
export interface BuddyGuardView {
  mode: BuddyGuardMode
  gapMs: number
  rotatable: string[]
  manualHold: string[]
  riskLock: BuddyGuardRiskLock | null
  pending: { atMs: number; targetCount: number; modelId?: string } | null
  lastAutoEnableAtMs: number | null
  lastDisableAtMs: number | null
}

/** 手动启用被守护拒绝时抛出的错误（RPC 层转成 `{ok:false,error:{code:'buddy-guard-rejected',message}}`）。 */
export class BuddyGuardRejected extends Error {
  readonly code = 'buddy-guard-rejected'
  constructor(message: string) {
    super(message)
    this.name = 'BuddyGuardRejected'
  }
}

export type BuddyGuardExhaustionResult =
  | { kind: 'retry' }
  | { kind: 'exhausted'; message: string }
  | { kind: 'locked' }
  | { kind: 'off' }

export interface BuddyGuardAccount {
  id: string
  provider: string
  enabled?: boolean
  /** 是否允许被守护自动启用（只有显式 true 才可轮换）。 */
  rotatable?: boolean
  modelRateLimits?: Record<string, number>
  policyBlockedAtMs?: number
  [key: string]: unknown
}

/**
 * 守护宿主：由 AccountPool 实现。所有读取都走同一份缓存（保证「落盘成功」后才继续）；
 * 所有写入都 await 完成后才进入下一步（先确认停用落盘，再等间隔，再启用下一个）。
 */
export interface BuddyAccountGuardHost {
  now(): number
  log(message: string): void
  /** 当前 buddy 账号（池序 = 面板拖拽顺序）。 */
  buddyAccounts(): readonly BuddyGuardAccount[]
  readBuddyGuardState(): BuddyGuardState
  /** 写入并确认落盘（更新缓存 + 走 storeChain）。 */
  writeBuddyGuardState(next: BuddyGuardState): Promise<void>
  /** 只改 enabled 并确认落盘；不经过手动启用闸门（守护内部专用）。 */
  setBuddyAccountEnabledRaw(accountId: string, enabled: boolean): Promise<void>
  /** 记模型额度冷却（现有 modelRateLimits 机制）；失败不阻断停用。 */
  recordBuddyModelLimit(accountId: string, modelId: string, resetAtMs: number): Promise<void>
  /** 稳定排序（拖拽顺序持久化后账号缓存顺序）；缺省按缓存原序。 */
  persistBuddyOrder?(orderedIds: readonly string[]): Promise<void>
  /**
   * 可选：把可轮换勾选写回账号条目并落盘（`AccountPool` 注入）。
   * 视图 `rotatable` 从账号条目派生，所以没有这个钩子时勾选不会被记住。
   */
  writeBuddyRotatable?(accountId: string, rotatable: boolean): Promise<void>
}

/** 适配器看到的一次限流/风控失败。 */
export interface BuddyGuardFailureInput {
  accountId: string
  modelId: string
  status?: number
  /** 上游响应原文（已截断）。 */
  body: string
  /** 本次请求的模型是否免费（由适配器按远端目录倍率判定）。 */
  modelIsFree: boolean
}

/** 一次失败的处理结果；`retry` = 已有启用账号（可能刚自动切换），适配器应取当前账号重发同一请求。 */
export type BuddyGuardFailureOutcome =
  | { kind: 'off' }
  | { kind: 'retry' }
  | { kind: 'exhausted'; message: string }
  | { kind: 'locked'; label?: string }

/**
 * 适配器看到的守护面（`AccountPool.buddyGuard` 实现）。单独定义避免适配器 import 池实现。
 */
export interface BuddyGuardHandle {
  isArmed(): boolean
  /** 启动对账 + 等轮换间隙（期间没有启用账号则等到自动启用的账号落盘或轮换取消）。 */
  /** 等轮换间隙结束、有账号可用（或守护关闭/锁定/取消）。可选 abortSignal：用户取消本次请求时立刻醒。 */
  waitReady(abortSignal?: AbortSignal): Promise<void>
  reportFailure(input: BuddyGuardFailureInput): Promise<BuddyGuardFailureOutcome>
  hasEnabledAccount(): boolean
  /** RPC 读写面（供 `buddyGuard.*` 端点使用；返回值均为落盘后重读的视图）。 */
  view(): BuddyGuardView
  setMode(mode: BuddyGuardMode): Promise<BuddyGuardView>
  setGapMs(gapMs: number): Promise<BuddyGuardView>
  /**
   * 可轮换勾选本体：账号存在时调用宿主的可选落盘钩子（`AccountPool` 用它把
   * `rotatable` 写回账号条目）。未注入钩子的纯状态机替身只校验存在性。
   */
  setRotatable(accountId: string, rotatable: boolean): Promise<BuddyGuardView>
  unlockRisk(): Promise<BuddyGuardView>
}

function isPolicyBlocked(account: BuddyGuardAccount, now: number): boolean {
  return isTimestamp(account.policyBlockedAtMs) && now < account.policyBlockedAtMs
}

function hasActiveLimit(account: BuddyGuardAccount, now: number, modelId?: string): boolean {
  const limits = account.modelRateLimits
  if (limits === undefined) return false
  if (modelId !== undefined) {
    const resetAt = limits[modelId]
    return isTimestamp(resetAt) && now < resetAt
  }
  return Object.values(limits).some((resetAt) => isTimestamp(resetAt) && now < resetAt)
}

function modeLabel(mode: BuddyGuardMode): string {
  return mode === 'conservative' ? '保守模式' : mode === 'passion' ? '激情模式' : '关闭模式'
}

/**
 * buddy 账号守护引擎。每个 AccountPool 一个实例（懒创建），生命周期跟随插件；
 * 卸载时调用 {@link dispose} 清掉尚未触发的间隙定时器（落盘的 pending 在下次启动时续上）。
 */
export class BuddyAccountGuard implements BuddyGuardHandle {
  private chain: Promise<void> = Promise.resolve()
  private timer: ReturnType<typeof setTimeout> | undefined
  private waiters: Array<() => void> = []
  private disposed = false
  private started = false
  private pumping = false
  /**
   * 内存里的自动启用计划（**唯一**允许自动启用账号的执行路径）：每个槽代表一次
   * 「最早在 atMs 时自动启用一个可轮换账号，使启用数达到 targetCount」。
   * 落盘的 `pending` 始终镜像最早的那个槽（`atMs = slot.atMs`、`baseMs = slot.atMs - gapMs`），
   * 重启后据此重建本表；改间隔时按 baseMs 重算。
   */
  private plan: GuardSlot[] = []

  constructor(private readonly host: BuddyAccountGuardHost) {}

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.chain.then(task, task)
    this.chain = run.then(() => undefined, () => undefined)
    return run
  }

  private accounts(): readonly BuddyGuardAccount[] {
    return this.host.buddyAccounts()
  }

  private enabledAccounts(): BuddyGuardAccount[] {
    return this.accounts().filter((a) => a.enabled !== false)
  }

  private enabledCount(): number {
    return this.enabledAccounts().length
  }

  /** 当前可被自动启用的账号（面板/池顺序 = 优先级）。 */
  private eligibleCandidates(state: BuddyGuardState, modelId?: string): BuddyGuardAccount[] {
    const now = this.host.now()
    return this.accounts().filter((a) =>
      a.enabled === false
      && a.rotatable === true
      && state.manualHold[a.id] !== true
      && !isPolicyBlocked(a, now)
      && !hasActiveLimit(a, now, modelId))
  }

  private resolveWaiters(): void {
    const list = this.waiters
    this.waiters = []
    for (const resolve of list) resolve()
  }

  private cancelTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
  }

  private makeSlot(dueAtMs: number, targetCount: number, modelId?: string): GuardSlot {
    return { atMs: dueAtMs, targetCount, ...(modelId === undefined ? {} : { modelId }) }
  }

  /** 从 plan 中同步落盘的 pending（始终镜像最早槽；无槽则无 pending）。 */
  private pendingOf(state: BuddyGuardState, plan: readonly GuardSlot[]): BuddyGuardPending | undefined {
    if (plan.length === 0) return undefined
    const earliest = plan.reduce((a, b) => (b.atMs < a.atMs ? b : a))
    return {
      atMs: earliest.atMs,
      baseMs: earliest.atMs - state.gapMs,
      targetCount: earliest.targetCount,
      ...(earliest.modelId === undefined ? {} : { modelId: earliest.modelId }),
    }
  }

  private viewOf(state: BuddyGuardState): BuddyGuardView {
    const pending = this.pendingOf(state, this.plan)
    return {
      mode: state.mode,
      gapMs: state.gapMs,
      // 可轮换勾选是账号条目上的权威字段（`ProviderAccountEntry.rotatable`），视图从这里派生。
      rotatable: this.accounts().filter((a) => a.rotatable === true).map((a) => a.id),
      manualHold: Object.keys(state.manualHold),
      riskLock: state.riskLock === undefined ? null : { ...state.riskLock },
      pending: pending === undefined
        ? null
        : { atMs: pending.atMs, targetCount: pending.targetCount, ...(pending.modelId === undefined ? {} : { modelId: pending.modelId }) },
      lastAutoEnableAtMs: state.lastAutoEnableAtMs ?? null,
      lastDisableAtMs: state.lastDisableAtMs ?? null,
    }
  }

  /**
   * 按当前 plan 重置定时器（不立即执行已到期的槽 —— 到期槽只由 {@link pump} 在
   * 当前调用栈之外执行，避免在入队任务内部同步递归）。
   */
  private armTimer(): void {
    this.cancelTimer()
    if (this.disposed || this.plan.length === 0) return
    const now = this.host.now()
    const earliest = Math.min(...this.plan.map((slot) => slot.atMs))
    if (earliest <= now) {
      // 已到期：排到下一轮微任务执行（此时 enqueue 调用方已经让它自己的任务完成）。
      this.timer = setTimeout(() => {
        this.timer = undefined
        this.pump()
      }, 0)
    } else {
      this.timer = setTimeout(() => {
        this.timer = undefined
        this.pump()
      }, earliest - now)
    }
    this.timer.unref?.()
  }

  /** 启动/续跑：有到期槽则异步执行。由 armTimer 的定时回调或外部显式调用。 */
  private pump(): void {
    if (this.disposed || this.pumping) return
    const now = this.host.now()
    if (!this.plan.some((slot) => slot.atMs <= now)) {
      this.armTimer()
      return
    }
    this.pumping = true
    void this.enqueue(async () => {
      try {
        await this.runDueSlots()
      } catch (error) {
        this.host.log(`[buddy-guard] 自动轮换步骤失败：${String(error)}`)
        // 出错时丢弃已到期的槽（避免空转重试）；保留未来槽。
        this.plan = this.plan.filter((slot) => slot.atMs > this.host.now())
        this.resolveWaiters()
      } finally {
        this.pumping = false
        this.armTimer()
      }
    })
  }

  /**
   * 在写队列里同步一次 pending 到 state 并设置定时器。
   * 用 `queueMicrotask` 武装定时器：若当前正处于 `setMode`/`reportFailure` 任务里，
   * 先让本次改动落盘并返回视图，再在下一轮微任务启动到期的自动启用（不抢跑、不重入）。
   */
  private async commitPlan(state: BuddyGuardState): Promise<BuddyGuardState> {
    const pending = this.pendingOf(state, this.plan)
    // ⚠️ 对象字面量里 `pending: undefined` 仍是**自有键**：展开会被原样写进缓存/落盘。
    // 必须用 delete 让「无待执行轮换」态回到缺键（与 sanitize 读侧/等值断言一致）。
    const next: BuddyGuardState = { ...state, pending }
    delete next.pending
    if (pending !== undefined) next.pending = pending
    await this.host.writeBuddyGuardState(next)
    queueMicrotask(() => { this.armTimer() })
    if (this.plan.length === 0 && pending === undefined) this.resolveWaiters()
    return next
  }

  /**
   * 执行所有已到期的自动启用槽（必须在守护串行队列内调用）。
   * 每次只启用**一个**账号；启用后若仍需补更多（激情模式从 0 到 2），等满一个完整间隔
   * 才排下一个槽 —— 绝不快速连续自动启用。
   */
  private async runDueSlots(): Promise<void> {
    if (this.disposed) return
    for (;;) {
      let state = this.host.readBuddyGuardState()
      if (state.mode === 'off' || state.riskLock !== undefined) {
        this.plan = []
        await this.commitPlan(state)
        return
      }
      const now = this.host.now()
      const gap = state.gapMs
      const cap = buddyGuardCap(state.mode)
      const due = this.plan.filter((slot) => slot.atMs <= now).sort((a, b) => a.atMs - b.atMs)
      if (due.length === 0) {
        await this.commitPlan(state)
        return
      }
      const slot = due[0]!
      // 防御：距最近一次守护动作不足一个 gap 时，把该槽推迟到 base+gap（绝不提前启用）。
      const latest = Math.max(state.lastAutoEnableAtMs ?? 0, state.lastDisableAtMs ?? 0)
      if (latest + gap > now) {
        slot.atMs = latest + gap
        await this.commitPlan(state)
        return
      }
      // 移除已到期槽；若后续槽比这个时刻更早则保留原值。
      this.plan = this.plan.filter((s) => s !== slot)
      const wanted = Math.min(slot.targetCount, cap)
      if (this.enabledCount() >= wanted) {
        // 已满（例如用户手动启用了）：此槽无事可做，继续处理下一个到期槽。
        await this.commitPlan(state)
        continue
      }
      const candidate = this.eligibleCandidates({ ...state, pending: undefined }, slot.modelId)[0]
      if (candidate === undefined) {
        // 到点时已没有合格的可轮换账号：清掉该槽（等待它的是 exhausted，不会空转定时器）。
        await this.commitPlan(state)
        continue
      }
      await this.host.setBuddyAccountEnabledRaw(candidate.id, true)
      this.host.log(`[buddy-guard] ${modeLabel(state.mode)}：已自动启用 ${candidate.id}`)
      state = { ...state, lastAutoEnableAtMs: now }
      // 剩余空位（目标启用数 - 当前启用数）> 0：为下一格排一个完整间隔之后的槽。
      const remaining = wanted - this.enabledCount()
      if (remaining > 0 && !this.plan.some((s) => s.atMs <= now + gap)) {
        this.plan.push(this.makeSlot(now + gap, wanted, slot.modelId))
      }
      await this.commitPlan(state)
    }
  }

  /** 启动对账：风控锁定/超限时停用多余账号；把落盘 pending 重建为内存槽并续上。 */
  private ensureStarted(): void {
    if (this.started) return
    this.started = true
    void this.enqueue(async () => {
      if (this.disposed) return
      let state = this.host.readBuddyGuardState()
      const now = this.host.now()
      if (state.riskLock !== undefined || state.mode === 'off') {
        this.plan = []
        const enabled = this.enabledAccounts()
        let disabledAny = false
        if (state.riskLock !== undefined) {
          for (const account of enabled) {
            await this.host.setBuddyAccountEnabledRaw(account.id, false)
            disabledAny = true
          }
        }
        if (disabledAny) state = { ...state, lastDisableAtMs: now }
        await this.commitPlan(state)
        return
      }
      const cap = buddyGuardCap(state.mode)
      const enabled = this.enabledAccounts()
      if (enabled.length > cap) {
        const keep = new Set(enabled.slice(0, cap).map((a) => a.id))
        for (const account of enabled) {
          if (!keep.has(account.id)) await this.host.setBuddyAccountEnabledRaw(account.id, false)
        }
        state = { ...state, lastDisableAtMs: now }
        this.plan = []
        await this.commitPlan(state)
        return
      }
      const pending = state.pending
      this.plan = pending === undefined
        ? []
        : [this.makeSlot(pending.baseMs + state.gapMs, pending.targetCount, pending.modelId)]
      await this.commitPlan(state)
      if (this.plan.some((slot) => slot.atMs <= now)) {
        // 停机期间已经到了计划时刻：下一轮事件循环立即推进（不按过期时刻补发；
        // runDueSlots 仍受 `lastAutoEnable/lastDisable + gap` 防御约束，绝不提前启用）。
        setTimeout(() => { this.pump() }, 0).unref?.()
      }
    }).catch((error) => {
      this.host.log(`[buddy-guard] 启动对账失败：${String(error)}`)
    })
  }

  /**
   * 供请求入口等待：轮换间隙期间没有任何启用账号时，等到下一个账号真正落盘启用
   * （或轮换被取消/被锁定/守护被关闭）。等待期间**不发任何上游请求**。
   * 传入 `abortSignal` 时，用户取消本次生成会立刻醒来抛 AbortError；这不影响后台轮换。
   */
  async waitReady(abortSignal?: AbortSignal): Promise<void> {
    this.ensureStarted()
    for (;;) {
      if (abortSignal?.aborted === true) throw new DOMException('Aborted', 'AbortError')
      const state = this.host.readBuddyGuardState()
      if (this.disposed) return
      if (state.mode === 'off' || state.riskLock !== undefined) return
      if (this.enabledCount() > 0) return
      if (this.plan.length === 0 && state.pending === undefined) return
      await new Promise<void>((resolve) => {
        let settled = false
        const onAbort = (): void => { if (!settled) { settled = true; resolve() } }
        this.waiters.push(() => { if (!settled) { settled = true; abortSignal?.removeEventListener('abort', onAbort); resolve() } })
        abortSignal?.addEventListener('abort', onAbort, { once: true })
      })
    }
  }

  isArmed(): boolean {
    return this.host.readBuddyGuardState().mode !== 'off'
  }

  riskLocked(): boolean {
    return this.host.readBuddyGuardState().riskLock !== undefined
  }

  isRotatable(accountId: string): boolean {
    return this.accounts().some((a) => a.id === accountId && a.rotatable === true)
  }

  hasEnabledAccount(): boolean {
    return this.enabledCount() > 0
  }

  view(): BuddyGuardView {
    this.ensureStarted()
    const state = this.host.readBuddyGuardState()
    // 重启后首次读：ensureStarted 可能尚未把 pending 重建成 plan（异步排队），
    // 为保证面板看到的 pending 与落盘一致，这里把落盘 pending 合并进视图而不改状态。
    const view = this.viewOf(state)
    if (view.pending === null && state.pending !== undefined) {
      return {
        ...view,
        pending: {
          atMs: state.pending.baseMs + state.gapMs,
          targetCount: state.pending.targetCount,
          ...(state.pending.modelId === undefined ? {} : { modelId: state.pending.modelId }),
        },
      }
    }
    return view
  }

  /**
   * 适配器报告的限流/风控失败统一入口（buddy 专用）：
   * - 免费模型额度耗尽 → 停用该账号并按模式轮换（见 {@link onFreeQuotaExhausted}）。
   * - 其它限流/风控信号 → 立即锁渠道并停用全部 buddy 账号（幂等；只由人工解除）。
   * - 守护关闭 → `off`（适配器自行处理）。
   * 分类只用本地已拿到的报文与 `modelIsFree`，不发任何探测请求。
   */
  async reportFailure(input: BuddyGuardFailureInput): Promise<BuddyGuardFailureOutcome> {
    this.ensureStarted()
    if (!this.isArmed()) return { kind: 'off' }
    const signal = classifyBuddyFailure(input)
    if (signal.kind === 'free-quota-exhausted') {
      const resetAtMs = nextUtc8DayStartMs(this.host.now())
      const result = await this.onFreeQuotaExhausted({ accountId: input.accountId, modelId: input.modelId, resetAtMs })
      if (result.kind === 'off') return { kind: 'off' }
      if (result.kind === 'retry') return { kind: 'retry' }
      if (result.kind === 'exhausted') return { kind: 'exhausted', message: result.message }
      // locked / 其它
      return { kind: 'locked' }
    }
    await this.lockChannel({
      reason: `${signal.label}${input.status === undefined ? '' : `（HTTP ${input.status}）`}`,
      ...(input.accountId.length > 0 ? { accountId: input.accountId } : {}),
      model: input.modelId,
    })
    return { kind: 'locked', label: signal.label }
  }

  /**
   * 设置模式并执行「激活/切换」对账：
   * 1. 保留面板顺序里优先级最高的前 cap 个已启用账号，其余的守护停用；
   * 2. 需要补位时（激活 / 切换到更宽的模式）按面板顺序从可轮换账号里补到上限：
   *    距上次守护动作（自动启用/守护停用）已满一个间隔的，立即补第一格；否则从那个时刻
   *    起等满一个间隔。第二格（激情模式）永远再隔一个完整间隔。刚踢过超限账号时
   *    必须等满一个间隔才补位。
   * 风控锁定期间只改模式，不启用任何账号。关闭模式只取消待执行的自动启用，不动现有账号。
   */
  setMode(mode: BuddyGuardMode): Promise<BuddyGuardView> {
    this.ensureStarted()
    return this.enqueue(async () => {
      let state = this.host.readBuddyGuardState()
      if (state.mode === mode) return this.viewOf(state)
      state = { ...state, mode }
      if (mode === 'off' || state.riskLock !== undefined) {
        this.plan = []
        await this.commitPlan(state)
        return this.viewOf(this.host.readBuddyGuardState())
      }
      const cap = buddyGuardCap(mode)
      const now = this.host.now()
      this.plan = []
      const enabled = this.enabledAccounts()
      if (enabled.length > cap) {
        // 只保留面板顺序里优先级最高的前 cap 个；被停用的是超限账号。
        const keep = new Set(enabled.slice(0, cap).map((a) => a.id))
        for (const account of enabled) {
          if (!keep.has(account.id)) await this.host.setBuddyAccountEnabledRaw(account.id, false)
        }
        state = { ...state, lastDisableAtMs: now }
        await this.commitPlan(state)
        // 刚踢过账号：补位必须从停用时刻起等满一个间隔。
        if (cap - this.enabledCount() > 0 && this.eligibleCandidates({ ...state, pending: undefined }).length > 0) {
          this.plan.push(this.makeSlot(now + state.gapMs, cap))
          await this.commitPlan(state)
        }
        return this.viewOf(this.host.readBuddyGuardState())
      }
      const need = cap - this.enabledCount()
      if (need > 0) {
        const eligible = this.eligibleCandidates({ ...state, pending: undefined })
        if (eligible.length > 0) {
          const latest = Math.max(state.lastAutoEnableAtMs ?? 0, state.lastDisableAtMs ?? 0)
          let nextAt = latest + state.gapMs
          // 距上次守护动作已满一个间隔：激活/切模可以立即补第一格；之后的槽每次都隔一个完整间隔。
          if (nextAt <= now) {
            const first = eligible[0]!
            await this.host.setBuddyAccountEnabledRaw(first.id, true)
            this.host.log(`[buddy-guard] ${modeLabel(mode)}：已自动启用 ${first.id}`)
            state = { ...state, lastAutoEnableAtMs: now }
            nextAt = now + state.gapMs
          }
          if (this.enabledCount() < cap) {
            this.plan.push(this.makeSlot(nextAt, cap))
          }
        }
      }
      await this.commitPlan(state)
      return this.viewOf(this.host.readBuddyGuardState())
    })
  }

  async setGapMs(gapMs: number): Promise<BuddyGuardView> {
    this.ensureStarted()
    const invalid = validateBuddyGuardGapMs(gapMs)
    if (invalid !== undefined) throw new BuddyGuardRejected(invalid)
    return this.enqueue(async () => {
      let state = this.host.readBuddyGuardState()
      const oldGap = state.gapMs
      state = { ...state, gapMs }
      // 未到期的槽按 baseMs 重算到期时刻（等间隔语义以「最近一次守护动作 + 新间隔」为准）。
      const now = this.host.now()
      this.plan = this.plan.map((slot) => {
        if (slot.atMs <= now) return slot
        const base = slot.atMs - oldGap
        return { ...slot, atMs: base + gapMs }
      })
      await this.commitPlan(state)
      return this.viewOf(this.host.readBuddyGuardState())
    })
  }

  /**
   * 可轮换勾选：账号必须存在且属于 buddy（否则抛 BuddyGuardRejected），
   * 然后把 `rotatable` 写回账号条目（宿主 `writeBuddyRotatable` 的落盘事务）。
   * 勾选只影响「能否被自动启用」，不改变该账号当前的启停状态。
   */
  async setRotatable(accountId: string, rotatable: boolean): Promise<BuddyGuardView> {
    this.ensureStarted()
    return this.enqueue(async () => {
      const account = this.accounts().find((a) => a.id === accountId)
      if (account === undefined) throw new BuddyGuardRejected(`未找到 buddy 账号 ${accountId}`)
      if ((account.rotatable === true) !== rotatable) {
        if (this.host.writeBuddyRotatable === undefined) {
          throw new BuddyGuardRejected('当前宿主不支持持久化可轮换勾选')
        }
        await this.host.writeBuddyRotatable(accountId, rotatable)
        this.host.log(`[buddy-guard] ${rotatable ? '已勾选' : '已取消'} ${accountId} 的可轮换标记`)
      }
      return this.viewOf(this.host.readBuddyGuardState())
    })
  }

  /** 解除风控锁定：只清锁，不自动启用任何账号、不自动恢复任何轮换。 */
  async unlockRisk(): Promise<BuddyGuardView> {
    this.ensureStarted()
    return this.enqueue(async () => {
      let state = this.host.readBuddyGuardState()
      if (state.riskLock === undefined) return this.viewOf(state)
      const { riskLock: _removed, ...rest } = state
      this.plan = []
      state = { ...rest }
      await this.commitPlan(state)
      this.host.log('[buddy-guard] 已手动解除风控锁定（账号保持停用，等待手动启用）')
      return this.viewOf(this.host.readBuddyGuardState())
    })
  }

  /**
   * 手动启用的前置检查（单个或 provider 批量）：不修改任何状态，返回拒绝原因或 undefined。
   * 风控锁定 / 会超过模式上限 ⇒ 拒绝并说明原因；绝不踢掉现有账号。
   */
  async checkManualEnable(accountIds: readonly string[]): Promise<string | undefined> {
    this.ensureStarted()
    return this.enqueue(async () => {
      const state = this.host.readBuddyGuardState()
      const accounts = this.accounts()
      const toEnable = accountIds.filter((id) => accounts.some((a) => a.id === id && a.enabled === false))
      if (toEnable.length === 0) return undefined
      if (state.riskLock !== undefined) {
        return this.riskLockMessage(state.riskLock)
      }
      const cap = buddyGuardCap(state.mode)
      if (state.mode !== 'off') {
        const enabled = this.enabledCount()
        if (enabled + toEnable.length > cap) {
          return `${modeLabel(state.mode)}最多同时启用 ${cap} 个 buddy 账号（当前已有 ${enabled} 个启用），`
            + `本次启用 ${toEnable.length} 个会超过上限，已拒绝。请先手动停用其它账号，或切换守护模式。`
            + (state.mode === 'conservative' ? ' 激情模式（上限 2）也受同样限制。' : '')
        }
      }
      return undefined
    })
  }

  /** 手动启用/停用单个 buddy 账号。违规抛 BuddyGuardRejected；返回值表示是否实际改动。 */
  async manualSetEnabled(accountId: string, enabled: boolean): Promise<boolean> {
    this.ensureStarted()
    return this.enqueue(async () => {
      const account = this.accounts().find((a) => a.id === accountId)
      if (account === undefined) throw new BuddyGuardRejected(`未找到 buddy 账号 ${accountId}`)
      const currently = account.enabled !== false
      if (currently === enabled) return false
      let state = this.host.readBuddyGuardState()
      if (enabled) {
        if (state.riskLock !== undefined) throw new BuddyGuardRejected(this.riskLockMessage(state.riskLock))
        const cap = buddyGuardCap(state.mode)
        if (state.mode !== 'off' && this.enabledCount() + 1 > cap) {
          throw new BuddyGuardRejected(
            `${modeLabel(state.mode)}最多同时启用 ${cap} 个 buddy 账号（当前已有 ${this.enabledCount()} 个启用），`
            + '本次启用手动账号会超过上限，已拒绝；现有启用账号不会被停用。'
            + (state.mode === 'conservative' ? ' 可在面板切换为激情模式（上限 2）或先手动停用一个账号。' : ''),
          )
        }
        await this.host.setBuddyAccountEnabledRaw(accountId, true)
        const manualHold = { ...state.manualHold }
        delete manualHold[accountId]
        state = { ...state, manualHold }
        this.host.log(`[buddy-guard] 手动启用 ${accountId}（模式：${state.mode}）`)
        await this.commitPlan(state)
        return true
      }
      await this.host.setBuddyAccountEnabledRaw(accountId, false)
      // 手动关闭是明确意图：记录 manualHold（之后不自动启用该账号），取消所有待执行的自动补位/轮换。
      this.plan = []
      state = { ...state, manualHold: { ...state.manualHold, [accountId]: true } }
      await this.commitPlan(state)
      this.host.log(`[buddy-guard] 手动停用 ${accountId}（不触发自动补位）`)
      return true
    })
  }

  /**
   * provider 批量开关通过 `checkManualEnable` 且账号池已落盘后的状态登记。
   * 停用 = 手动关闭全部：取消待执行轮换并记为 manualHold；启用：清除 manualHold，若已到目标则撤销空槽。
   */
  async noteManualBulk(enabled: boolean, accountIds: readonly string[]): Promise<BuddyGuardView> {
    this.ensureStarted()
    return this.enqueue(async () => {
      let state = this.host.readBuddyGuardState()
      const manualHold = { ...state.manualHold }
      if (enabled) {
        for (const id of accountIds) delete manualHold[id]
        // 已启用的账号（含手动启用）满足（或超出）目标时，不再需要空槽。
        this.plan = this.plan.filter((slot) => this.enabledCount() < Math.min(slot.targetCount, buddyGuardCap(state.mode)))
      } else {
        for (const id of accountIds) manualHold[id] = true
        this.plan = []
      }
      state = { ...state, manualHold }
      await this.commitPlan(state)
      return this.viewOf(this.host.readBuddyGuardState())
    })
  }

  private riskLockMessage(lock: BuddyGuardRiskLock): string {
    return `buddy 渠道处于风控锁定状态（${lock.reason}）：全部 buddy 账号已停用，已拒绝启用。`
      + '请先确认风险已解除，并在 Jet Hub 的 buddy 面板手动点击「解除风控锁定」。'
  }

  /**
   * 整渠道风控锁定：先落盘锁（fail-closed），再逐个停用全部已启用 buddy 账号并确认落盘。
   * 幂等；只由非「免费模型额度耗尽」的限流/风控信号调用，不会自动解除。
   */
  lockChannel(input: { reason: string; accountId?: string; model?: string }): Promise<BuddyGuardView> {
    this.ensureStarted()
    return this.enqueue(async () => this.lockLocked(input))
  }

  private async lockLocked(input: { reason: string; accountId?: string; model?: string }): Promise<BuddyGuardView> {
    const now = this.host.now()
    let state = this.host.readBuddyGuardState()
    const lock: BuddyGuardRiskLock = {
      atMs: now,
      reason: input.reason.slice(0, 300),
      ...(input.accountId ? { accountId: input.accountId } : {}),
      ...(input.model ? { model: input.model } : {}),
    }
    this.plan = []
    // 先落盘锁：即使随后停用账号时崩溃/断电，重启后的启动对账也会按锁停用全部账号。
    state = { ...state, riskLock: lock, lastDisableAtMs: now }
    await this.commitPlan(state)
    for (const account of this.enabledAccounts()) {
      await this.host.setBuddyAccountEnabledRaw(account.id, false)
    }
    this.host.log(`[buddy-guard] 风控锁定：已停用全部 buddy 账号（${lock.reason}）`)
    this.resolveWaiters()
    return this.viewOf(this.host.readBuddyGuardState())
  }

  /**
   * 处理一次已由适配器确认的「buddy 免费模型额度耗尽」。
   *
   * - 当前账号仍启用：先记模型冷却并**落盘停用**，再排一个间隔后的自动补位；调用方等待
   *   到新账号落盘启用后返回 `retry`，适配器用同一个请求体重发。
   * - 同一账号的并发失败（已被前一个请求停用）：加入正在进行的轮换并等待同一结果。
   * - 没有合格的可轮换账号 / 轮换被手动关闭或关闭守护取消：返回 `exhausted`。
   * - 被风控锁定：返回 `locked`。
   */
  async onFreeQuotaExhausted(input: { accountId: string; modelId: string; resetAtMs: number }): Promise<BuddyGuardExhaustionResult> {
    this.ensureStarted()
    let outcome: 'scheduled' | 'wait' | 'retry' | 'exhausted' | 'locked' | 'off'
    try {
      outcome = await this.enqueue(async () => {
        let state = this.host.readBuddyGuardState()
        if (state.mode === 'off') return 'off'
        const now = this.host.now()
        if (state.riskLock !== undefined) return 'locked'
        const account = this.accounts().find((a) => a.id === input.accountId)
        if (account === undefined) {
          // 凭据没匹配到任何 buddy 池条目：无法定点停用，按最保守的整渠道锁定处理。
          await this.lockLocked({ reason: `未匹配到账号条目的凭据触发免费额度耗尽（模型 ${input.modelId}）`, model: input.modelId })
          return 'locked'
        }
        if (account.enabled === false) {
          // 并发的第二个失败：前一个请求已开始处理这个账号。
          return this.enabledCount() > 0 && this.plan.length === 0 ? 'retry' : 'wait'
        }
        const countBefore = this.enabledCount()
        try {
          await this.host.recordBuddyModelLimit(account.id, input.modelId, input.resetAtMs)
        } catch (error) {
          this.host.log(`[buddy-guard] 记录 ${account.id} 的额度冷却失败（继续停用）：${String(error)}`)
        }
        await this.host.setBuddyAccountEnabledRaw(account.id, false)
        const nowAfter = this.host.now()
        this.host.log(`[buddy-guard] ${account.id} 的免费模型 ${input.modelId} 额度耗尽，已落盘停用`)
        const cap = buddyGuardCap(state.mode)
        const targetCount = Math.max(1, Math.min(cap, countBefore))
        const enabledAfter = this.enabledCount()
        state = { ...state, lastDisableAtMs: nowAfter }
        // 同一时刻只保留一个轮换的槽：先清掉之前可能残留的空槽。
        this.plan = []
        let scheduled = false
        if (enabledAfter < targetCount && this.eligibleCandidates({ ...state, pending: undefined }, input.modelId).length > 0) {
          const due = Math.max(nowAfter, state.lastAutoEnableAtMs ?? 0) + state.gapMs
          this.plan.push(this.makeSlot(due, targetCount, input.modelId))
          scheduled = true
          this.host.log(
            `[buddy-guard] ${modeLabel(state.mode)}：${Math.round((due - nowAfter) / 100) / 10}s 后自动启用下一个可轮换账号`,
          )
        }
        await this.commitPlan(state)
        if (scheduled) return 'scheduled'
        return enabledAfter > 0 ? 'retry' : 'exhausted'
      })
    } catch (error) {
      this.host.log(`[buddy-guard] 处理免费额度耗尽失败：${String(error)}`)
      return { kind: 'exhausted', message: `buddy：处理额度耗尽轮换时出错（${String(error)}），已停止自动重试。` }
    }
    if (outcome === 'off') return { kind: 'off' }
    if (outcome === 'locked') return { kind: 'locked' }
    if (outcome === 'retry') return { kind: 'retry' }
    if (outcome === 'exhausted') return { kind: 'exhausted', message: this.exhaustedMessage(input) }
    // scheduled / wait：等到新账号落盘启用、或者轮换被取消/锁定/关闭。
    for (;;) {
      const state = this.host.readBuddyGuardState()
      if (this.disposed) break
      if (state.mode === 'off') return { kind: 'off' }
      if (state.riskLock !== undefined) return { kind: 'locked' }
      if (this.enabledCount() > 0) return { kind: 'retry' }
      if (this.plan.length === 0 && state.pending === undefined) break
      await new Promise<void>((resolve) => { this.waiters.push(resolve) })
    }
    if (this.enabledCount() > 0) return { kind: 'retry' }
    return { kind: 'exhausted', message: this.exhaustedMessage(input) }
  }

  private exhaustedMessage(input: { accountId: string; modelId: string }): string {
    const state = this.host.readBuddyGuardState()
    if (state.riskLock !== undefined) return this.riskLockMessage(state.riskLock)
    const rotatable = this.accounts().filter((a) => a.rotatable === true && state.manualHold[a.id] !== true && !isPolicyBlocked(a, this.host.now())).length
    return `buddy：账号 ${input.accountId} 的免费模型 ${input.modelId} 额度已耗尽，已停用该账号；`
      + (rotatable === 0
        ? '没有其他标了「可轮换」的账号可自动启用（请在面板勾选可轮换账号，或手动启用其它账号）。'
        : '当前没有可用的可轮换账号（其余可轮换账号可能已耗尽/冷却中，或处于手动停用状态）。')
  }

  /** 插件卸载：清定时器并唤醒所有等待者（等待中的请求随后自行看到 pending 状态并退出）。 */
  dispose(): void {
    this.disposed = true
    this.cancelTimer()
    this.plan = []
    this.resolveWaiters()
  }
}
