import { createHash } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { setTimeout as nodeSleep } from 'node:timers/promises'
import { LlmError } from './llm-error-compat.js'
import type { TeleagentCredential } from './teleagent.js'

export const TELEAGENT_DEFAULT_MAX_CONCURRENCY = 3
export const TELEAGENT_MIN_REQUEST_GAP_MS = 500
export const TELEAGENT_RISK_40105_COOLDOWN_MS = 10 * 60 * 1000
export const TELEAGENT_BUSY_WAIT_MS = 2_000
export const TELEAGENT_MAX_CONCURRENCY_UPPER_BOUND = 100

const CONCURRENCY_CACHE_LIMIT = 256
const CODE_KEYS = ['code', 'errCode', 'err_code', 'subCode', 'sub_code'] as const
const NESTED_KEYS = ['error', 'data'] as const

const concurrencyCache = new Map<string, number>()

export function resolveTeleagentMaxConcurrency(record: Record<string, unknown>): number | undefined {
  const raw = record.max_concurrent_tasks ?? record.maxConcurrentTasks
  if (raw !== undefined && raw !== null) {
    let parsed = Number.NaN
    if (typeof raw === 'number') {
      parsed = raw
    } else if (typeof raw === 'string') {
      const trimmed = raw.trim()
      if (/^\d+$/.test(trimmed)) parsed = Number(trimmed)
    }
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= TELEAGENT_MAX_CONCURRENCY_UPPER_BOUND) {
      return parsed
    }
  }
  const planRaw = record.plan_display_name ?? record.planDisplayName
  if (typeof planRaw === 'string') {
    const plan = planRaw.trim()
    if (plan !== '') {
      if (plan.includes('高级版')) return 10
      if (plan.includes('标准版')) return 7
      if (plan.includes('基础版')) return 5
      if (plan.includes('体验版') || plan.includes('免费版')) return 3
    }
  }
  return undefined
}

function decodeJwtPayload(accessToken: string): Record<string, unknown> | undefined {
  const trimmed = accessToken.trim()
  if (trimmed === '') return undefined
  const jwt = trimmed.includes(':') ? trimmed.split(':').slice(1).join(':') : trimmed
  const segments = jwt.split('.')
  if (segments.length < 2) return undefined
  const payload = segments[1]
  if (payload === undefined || payload === '') return undefined
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
    return parsed as Record<string, unknown>
  } catch {
    return undefined
  }
}

function identityValue(raw: unknown): string | undefined {
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    return trimmed === '' ? undefined : trimmed
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw)
  return undefined
}

export function teleagentIdentityKeyOf(credential: TeleagentCredential): string | undefined {
  const accountId = identityValue(credential.account_id)
  if (accountId !== undefined) return accountId
  const payload = decodeJwtPayload(credential.access_token)
  if (payload === undefined) return undefined
  return identityValue(payload.accountId ?? payload.userId ?? payload.account_id ?? payload.uid)
}

export function teleagentGuardKeyOf(accountId: string | undefined, credential: TeleagentCredential): string {
  const identity = teleagentIdentityKeyOf(credential)
  if (identity !== undefined) return identity
  const explicit = typeof accountId === 'string' ? accountId.trim() : ''
  return explicit === '' ? 'default' : explicit
}

export function recordTeleagentAccountConcurrency(credential: TeleagentCredential, maxConcurrency: number): void {
  if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1 || maxConcurrency > TELEAGENT_MAX_CONCURRENCY_UPPER_BOUND) {
    return
  }
  const key = teleagentIdentityKeyOf(credential)
  if (key === undefined) return
  concurrencyCache.delete(key)
  concurrencyCache.set(key, maxConcurrency)
  while (concurrencyCache.size > CONCURRENCY_CACHE_LIMIT) {
    const oldest = concurrencyCache.keys().next()
    if (oldest.done === true) break
    concurrencyCache.delete(oldest.value)
  }
}

export function getTeleagentAccountConcurrency(credential: TeleagentCredential): number | undefined {
  const key = teleagentIdentityKeyOf(credential)
  if (key === undefined) return undefined
  return concurrencyCache.get(key)
}

export function clearTeleagentConcurrencyCache(): void {
  concurrencyCache.clear()
}

function collectJsonErrorCodes(value: unknown, out: Set<string>, depth: number): void {
  if (depth > 3 || typeof value !== 'object' || value === null || Array.isArray(value)) return
  const record = value as Record<string, unknown>
  for (const key of CODE_KEYS) {
    const raw = record[key]
    if (typeof raw === 'number' && Number.isFinite(raw)) out.add(String(raw))
    else if (typeof raw === 'string') {
      const trimmed = raw.trim()
      if (trimmed !== '') out.add(trimmed)
    }
  }
  for (const nestedKey of NESTED_KEYS) {
    collectJsonErrorCodes(record[nestedKey], out, depth + 1)
  }
}

function hasJsonCode(text: string, target: string): boolean | undefined {
  const trimmed = text.trim()
  if (!trimmed.startsWith('{')) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return undefined
  }
  const codes = new Set<string>()
  collectJsonErrorCodes(parsed, codes, 0)
  return codes.has(target)
}

const RISK_40105_REGEX = /(?:"?(?:code|errCode|err_code|subCode|sub_code)"?\s*[:=]\s*"?40105(?![0-9])"?|\bcode=40105(?![0-9]))/i
const BANNED_40109_REGEX = /(?:"?(?:code|errCode|err_code|subCode|sub_code)"?\s*[:=]\s*"?40109(?![0-9])"?|\bcode=40109(?![0-9]))/i

export function isTeleagentRiskControl40105(text: string): boolean {
  const jsonHit = hasJsonCode(text, '40105')
  if (jsonHit === true) return true
  if (jsonHit === false) return /疑似攻击/.test(text)
  return RISK_40105_REGEX.test(text) || /疑似攻击/.test(text)
}

export function isTeleagentAccountBanned40109(text: string): boolean {
  const jsonHit = hasJsonCode(text, '40109')
  if (jsonHit === true) return true
  if (jsonHit === false) return /current user is banned/i.test(text)
  return BANNED_40109_REGEX.test(text) || /current user is banned/i.test(text)
}

const SLOT_BUSY = Symbol.for('dsh.teleagent.traffic.slot-busy')

export function isTeleagentSlotBusy(error: unknown): boolean {
  return error instanceof LlmError
    && (error as unknown as Record<symbol, unknown>)[SLOT_BUSY] === true
}

export interface TeleagentTrafficLease {
  release(): void
  markSuccess(): void
}

export interface TeleagentTrafficGuardOptions {
  defaultMaxConcurrency?: number
  minRequestGapMs?: number
  cooldown40105Ms?: number
  maxBusyWaitMs?: number
  now?: () => number
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  resolveMaxConcurrency?: (credential: TeleagentCredential) => number | undefined
}

export interface TeleagentTrafficAcquireInput {
  accountId?: string
  credential: TeleagentCredential
  signal?: AbortSignal
}

interface TeleagentTrafficState {
  active: number
  cooldownUntilMs: number
  halfOpenProbeInFlight: boolean
  bannedTokenHash: string | undefined
  nextDispatchAtMs: number
  waiters: Set<() => void>
}

function tokenFingerprint(accessToken: string): string {
  return createHash('sha256').update(accessToken, 'utf8').digest('hex')
}

function isConcurrencyLimit(value: unknown): value is number {
  return typeof value === 'number'
    && Number.isInteger(value)
    && value >= 1
    && value <= TELEAGENT_MAX_CONCURRENCY_UPPER_BOUND
}

function isAbortSignalError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted === true) return true
  return error instanceof Error && error.name === 'AbortError'
}

export class TeleagentTrafficGuard {
  private readonly defaultMaxConcurrency: number
  private readonly minRequestGapMs: number
  private readonly cooldown40105Ms: number
  private readonly maxBusyWaitMs: number
  private readonly now: () => number
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>
  private readonly resolveMaxConcurrency: (credential: TeleagentCredential) => number | undefined
  private readonly states = new Map<string, TeleagentTrafficState>()

  constructor(options: TeleagentTrafficGuardOptions = {}) {
    this.defaultMaxConcurrency = isConcurrencyLimit(options.defaultMaxConcurrency)
      ? options.defaultMaxConcurrency
      : TELEAGENT_DEFAULT_MAX_CONCURRENCY
    this.minRequestGapMs = typeof options.minRequestGapMs === 'number' && Number.isFinite(options.minRequestGapMs)
      ? Math.max(0, options.minRequestGapMs)
      : TELEAGENT_MIN_REQUEST_GAP_MS
    this.cooldown40105Ms = typeof options.cooldown40105Ms === 'number' && Number.isFinite(options.cooldown40105Ms)
      ? Math.max(0, options.cooldown40105Ms)
      : TELEAGENT_RISK_40105_COOLDOWN_MS
    this.maxBusyWaitMs = typeof options.maxBusyWaitMs === 'number' && Number.isFinite(options.maxBusyWaitMs)
      ? Math.max(0, options.maxBusyWaitMs)
      : TELEAGENT_BUSY_WAIT_MS
    this.now = options.now ?? (() => performance.now())
    this.sleep = options.sleep ?? (async (ms: number, signal?: AbortSignal) => {
      await nodeSleep(ms, undefined, { signal })
    })
    this.resolveMaxConcurrency = options.resolveMaxConcurrency ?? getTeleagentAccountConcurrency
  }

  private stateOf(accountKey: string): TeleagentTrafficState {
    const existing = this.states.get(accountKey)
    if (existing !== undefined) return existing
    const created: TeleagentTrafficState = {
      active: 0,
      cooldownUntilMs: 0,
      halfOpenProbeInFlight: false,
      bannedTokenHash: undefined,
      nextDispatchAtMs: 0,
      waiters: new Set<() => void>(),
    }
    this.states.set(accountKey, created)
    return created
  }

  private notifyWaiters(state: TeleagentTrafficState): void {
    if (state.waiters.size === 0) return
    const list = [...state.waiters]
    state.waiters.clear()
    for (const wake of list) wake()
  }

  recordRiskControl40105(accountKey: string): void {
    const state = this.stateOf(accountKey)
    state.cooldownUntilMs = this.now() + this.cooldown40105Ms
    state.halfOpenProbeInFlight = false
    this.notifyWaiters(state)
  }

  recordAccountBanned40109(accountKey: string, accessToken: string): void {
    const state = this.stateOf(accountKey)
    state.bannedTokenHash = tokenFingerprint(accessToken)
    state.cooldownUntilMs = 0
    state.halfOpenProbeInFlight = false
    this.notifyWaiters(state)
  }

  async waitForAnyRelease(accountKeys: readonly string[], signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted()
    if (this.maxBusyWaitMs <= 0 || accountKeys.length === 0) return false
    const uniqueKeys = [...new Set(accountKeys)]
    const states = uniqueKeys.map((key) => this.stateOf(key))
    const timerController = new AbortController()
    let settled = false
    let wakeFn: (() => void) | undefined
    let onAbort: (() => void) | undefined

    const cleanup = (): void => {
      if (wakeFn !== undefined) {
        for (const state of states) state.waiters.delete(wakeFn)
      }
      if (signal !== undefined && onAbort !== undefined) {
        signal.removeEventListener('abort', onAbort)
      }
    }

    return await new Promise<boolean>((resolve, reject) => {
      const finish = (ok: boolean): void => {
        if (settled) return
        settled = true
        cleanup()
        timerController.abort()
        resolve(ok)
      }
      const fail = (error: unknown): void => {
        if (settled) return
        settled = true
        cleanup()
        timerController.abort()
        reject(error)
      }
      wakeFn = (): void => finish(true)
      for (const state of states) state.waiters.add(wakeFn)
      if (signal !== undefined) {
        onAbort = (): void => {
          fail(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
        }
        signal.addEventListener('abort', onAbort, { once: true })
        if (signal.aborted) {
          onAbort()
          return
        }
      }
      Promise.resolve()
        .then(() => this.sleep(this.maxBusyWaitMs, timerController.signal))
        .then(
          () => finish(false),
          (error: unknown) => {
            if (settled) return
            if (signal?.aborted === true) {
              fail(signal.reason ?? error)
              return
            }
            if (isAbortSignalError(error, timerController.signal)) {
              finish(false)
              return
            }
            finish(false)
          },
        )
    })
  }

  async acquire(input: TeleagentTrafficAcquireInput): Promise<TeleagentTrafficLease> {
    input.signal?.throwIfAborted()
    const accountKey = teleagentGuardKeyOf(input.accountId, input.credential)
    const state = this.stateOf(accountKey)
    const nowMs = this.now()

    if (state.bannedTokenHash !== undefined) {
      if (state.bannedTokenHash === tokenFingerprint(input.credential.access_token)) {
        throw new LlmError(
          'teleagent: 账号已被风控封禁（40109），请等待解封或重新登录更换凭据',
          'PERMISSION_DENIED',
        )
      }
      state.bannedTokenHash = undefined
      state.cooldownUntilMs = 0
      state.halfOpenProbeInFlight = false
    }

    let isHalfOpenProbe = false
    if (state.cooldownUntilMs > 0) {
      if (nowMs < state.cooldownUntilMs) {
        const remainSec = Math.max(1, Math.ceil((state.cooldownUntilMs - nowMs) / 1000))
        throw new LlmError(
          `teleagent: 触发风控 40105，账号冷却中（剩余 ${remainSec} 秒）`,
          'RATE_LIMIT',
        )
      }
      if (state.halfOpenProbeInFlight) {
        throw new LlmError(
          'teleagent: 账号处于风控冷却半开试探中，请稍后重试',
          'RATE_LIMIT',
        )
      }
      isHalfOpenProbe = true
    }

    const resolved = this.resolveMaxConcurrency(input.credential)
    const limit = isConcurrencyLimit(resolved) ? resolved : this.defaultMaxConcurrency
    if (state.active >= limit) {
      const busy = new LlmError(
        `teleagent: 本地账号并发已满（上限 ${limit}），请稍后重试`,
        'QUEUE',
      )
      Object.defineProperty(busy, SLOT_BUSY, { value: true, enumerable: false })
      throw busy
    }

    state.active += 1
    if (isHalfOpenProbe) state.halfOpenProbeInFlight = true

    const scheduledAt = Math.max(nowMs, state.nextDispatchAtMs)
    const reservedNextDispatchAtMs = scheduledAt + this.minRequestGapMs
    state.nextDispatchAtMs = reservedNextDispatchAtMs
    const maxDelay = Math.max(this.minRequestGapMs, limit * this.minRequestGapMs)
    const rawDelay = Math.max(0, scheduledAt - nowMs)
    const delayMs = Math.min(rawDelay, maxDelay)

    let released = false
    const release = (): void => {
      if (released) return
      released = true
      state.active = Math.max(0, state.active - 1)
      if (isHalfOpenProbe) state.halfOpenProbeInFlight = false
      this.notifyWaiters(state)
    }
    const lease: TeleagentTrafficLease = {
      release,
      markSuccess: (): void => {
        if (isHalfOpenProbe) {
          state.cooldownUntilMs = 0
          state.halfOpenProbeInFlight = false
        }
      },
    }

    if (delayMs > 0) {
      try {
        await this.sleep(delayMs, input.signal)
        input.signal?.throwIfAborted()
      } catch (error) {
        if (state.nextDispatchAtMs === reservedNextDispatchAtMs) {
          state.nextDispatchAtMs = scheduledAt
        }
        release()
        throw error
      }
      const afterSleepMs = this.now()
      if (state.bannedTokenHash !== undefined
        && state.bannedTokenHash === tokenFingerprint(input.credential.access_token)) {
        release()
        throw new LlmError(
          'teleagent: 账号已被风控封禁（40109），请等待解封或重新登录更换凭据',
          'PERMISSION_DENIED',
        )
      }
      if (!isHalfOpenProbe && state.cooldownUntilMs > 0 && afterSleepMs < state.cooldownUntilMs) {
        const remainSec = Math.max(1, Math.ceil((state.cooldownUntilMs - afterSleepMs) / 1000))
        release()
        throw new LlmError(
          `teleagent: 触发风控 40105，账号冷却中（剩余 ${remainSec} 秒）`,
          'RATE_LIMIT',
        )
      }
    }
    return lease
  }
}

export function createTeleagentTrafficGuard(options: TeleagentTrafficGuardOptions = {}): TeleagentTrafficGuard {
  return new TeleagentTrafficGuard(options)
}
