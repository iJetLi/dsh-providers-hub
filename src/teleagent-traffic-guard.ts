import { createHash } from 'node:crypto'
import { setTimeout as nodeSleep } from 'node:timers/promises'
import { LlmError } from './llm-error-compat.js'
import type { TeleagentCredential } from './teleagent.js'

export const TELEAGENT_DEFAULT_MAX_CONCURRENCY = 3
export const TELEAGENT_MIN_REQUEST_GAP_MS = 500
export const TELEAGENT_RISK_40105_COOLDOWN_MS = 10 * 60 * 1000
export const TELEAGENT_MAX_CONCURRENCY_UPPER_BOUND = 100

const CONCURRENCY_CACHE_LIMIT = 256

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
  const explicit = typeof accountId === 'string' ? accountId.trim() : ''
  if (explicit !== '') return explicit
  return teleagentIdentityKeyOf(credential) ?? 'default'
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

export function isTeleagentRiskControl40105(text: string): boolean {
  return /"?code"?\s*:\s*"?40105"?/.test(text) || /疑似攻击/.test(text)
}

export function isTeleagentAccountBanned40109(text: string): boolean {
  return /"?code"?\s*:\s*"?40109"?/.test(text) || /current user is banned/i.test(text)
}

export const SLOT_BUSY = Symbol.for('dsh.teleagent.traffic.slot-busy')
export const ACCOUNT_COOLDOWN = Symbol.for('dsh.teleagent.traffic.cooldown')
export const ACCOUNT_BANNED = Symbol.for('dsh.teleagent.traffic.banned')

export function isTeleagentSlotBusy(error: unknown): boolean {
  return error instanceof LlmError
    && (error as unknown as Record<symbol, unknown>)[SLOT_BUSY] === true
}

export function isTeleagentAccountCooldown(error: unknown): boolean {
  return error instanceof LlmError
    && (error as unknown as Record<symbol, unknown>)[ACCOUNT_COOLDOWN] === true
}

export function isTeleagentAccountBanned(error: unknown): boolean {
  return error instanceof LlmError
    && (error as unknown as Record<symbol, unknown>)[ACCOUNT_BANNED] === true
}

export function markTeleagentTrafficError<T extends Error>(error: T, marker: symbol): T {
  Object.defineProperty(error, marker, { value: true, enumerable: false })
  return error
}

export interface TeleagentTrafficLease {
  release(): void
  markSuccess(): void
}

export interface TeleagentTrafficGuardOptions {
  defaultMaxConcurrency?: number
  minRequestGapMs?: number
  cooldown40105Ms?: number
  now?: () => number
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  resolveMaxConcurrency?: (credential: TeleagentCredential) => number | undefined
}

export interface TeleagentTrafficSnapshot {
  active: number
  cooldownUntilMs: number
  halfOpenProbeInFlight: boolean
  banned: boolean
  nextDispatchAtMs: number
}

export interface TeleagentTrafficAcquireInput {
  accountId?: string
  credential: TeleagentCredential
  maxConcurrency?: number
  signal?: AbortSignal
}

interface TeleagentTrafficState {
  active: number
  cooldownUntilMs: number
  halfOpenProbeInFlight: boolean
  bannedTokenHash: string | undefined
  nextDispatchAtMs: number
}

export function tokenFingerprint(accessToken: string): string {
  return createHash('sha256').update(accessToken, 'utf8').digest('hex')
}

function isConcurrencyLimit(value: unknown): value is number {
  return typeof value === 'number'
    && Number.isInteger(value)
    && value >= 1
    && value <= TELEAGENT_MAX_CONCURRENCY_UPPER_BOUND
}

export class TeleagentTrafficGuard {
  private readonly defaultMaxConcurrency: number
  private readonly minRequestGapMs: number
  private readonly cooldown40105Ms: number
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
    this.now = options.now ?? Date.now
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
    }
    this.states.set(accountKey, created)
    return created
  }

  getSnapshot(accountKey: string): TeleagentTrafficSnapshot {
    const state = this.states.get(accountKey)
    if (state === undefined) {
      return {
        active: 0,
        cooldownUntilMs: 0,
        halfOpenProbeInFlight: false,
        banned: false,
        nextDispatchAtMs: 0,
      }
    }
    return {
      active: state.active,
      cooldownUntilMs: state.cooldownUntilMs,
      halfOpenProbeInFlight: state.halfOpenProbeInFlight,
      banned: state.bannedTokenHash !== undefined,
      nextDispatchAtMs: state.nextDispatchAtMs,
    }
  }

  recordRiskControl40105(accountKey: string): void {
    const state = this.stateOf(accountKey)
    state.cooldownUntilMs = this.now() + this.cooldown40105Ms
    state.halfOpenProbeInFlight = false
  }

  recordAccountBanned40109(accountKey: string, accessToken: string): void {
    const state = this.stateOf(accountKey)
    state.bannedTokenHash = tokenFingerprint(accessToken)
    state.cooldownUntilMs = 0
    state.halfOpenProbeInFlight = false
  }

  async acquire(input: TeleagentTrafficAcquireInput): Promise<TeleagentTrafficLease> {
    input.signal?.throwIfAborted()
    const accountKey = teleagentGuardKeyOf(input.accountId, input.credential)
    const state = this.stateOf(accountKey)
    const nowMs = this.now()

    if (state.bannedTokenHash !== undefined) {
      if (state.bannedTokenHash === tokenFingerprint(input.credential.access_token)) {
        const banned = new LlmError(
          'teleagent: 账号已被风控封禁（40109），请等待解封或重新登录更换凭据',
          'PERMISSION_DENIED',
        )
        Object.defineProperty(banned, ACCOUNT_BANNED, { value: true, enumerable: false })
        throw banned
      }
      state.bannedTokenHash = undefined
      state.cooldownUntilMs = 0
      state.halfOpenProbeInFlight = false
    }

    let isHalfOpenProbe = false
    if (state.cooldownUntilMs > 0) {
      if (nowMs < state.cooldownUntilMs) {
        const remainSec = Math.max(1, Math.ceil((state.cooldownUntilMs - nowMs) / 1000))
        const cooling = new LlmError(
          `teleagent: 触发风控 40105，账号冷却中（剩余 ${remainSec} 秒）`,
          'RATE_LIMIT',
        )
        Object.defineProperty(cooling, ACCOUNT_COOLDOWN, { value: true, enumerable: false })
        throw cooling
      }
      if (state.halfOpenProbeInFlight) {
        const probing = new LlmError(
          'teleagent: 账号处于风控冷却半开试探中，请稍后重试',
          'RATE_LIMIT',
        )
        Object.defineProperty(probing, ACCOUNT_COOLDOWN, { value: true, enumerable: false })
        throw probing
      }
      isHalfOpenProbe = true
    }

    let limit = this.defaultMaxConcurrency
    if (isConcurrencyLimit(input.maxConcurrency)) {
      limit = input.maxConcurrency
    } else {
      const resolved = this.resolveMaxConcurrency(input.credential)
      if (isConcurrencyLimit(resolved)) limit = resolved
    }
    const effectiveLimit = isHalfOpenProbe ? 1 : limit
    if (state.active >= effectiveLimit) {
      const busy = new LlmError(
        `teleagent: 本地账号并发已满（上限 ${effectiveLimit}），请稍后重试`,
        'QUEUE',
      )
      Object.defineProperty(busy, SLOT_BUSY, { value: true, enumerable: false })
      throw busy
    }

    state.active += 1
    if (isHalfOpenProbe) state.halfOpenProbeInFlight = true

    const scheduledAt = Math.max(nowMs, state.nextDispatchAtMs)
    state.nextDispatchAtMs = scheduledAt + this.minRequestGapMs
    const delayMs = scheduledAt - nowMs

    let released = false
    const release = (): void => {
      if (released) return
      released = true
      state.active = Math.max(0, state.active - 1)
      if (isHalfOpenProbe) state.halfOpenProbeInFlight = false
    }
    const lease: TeleagentTrafficLease = {
      release,
      markSuccess: (): void => {
        if (isHalfOpenProbe || state.cooldownUntilMs > 0) {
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
        release()
        throw error
      }
      const afterSleepMs = this.now()
      if (state.bannedTokenHash !== undefined
        && state.bannedTokenHash === tokenFingerprint(input.credential.access_token)) {
        release()
        throw markTeleagentTrafficError(
          new LlmError(
            'teleagent: 账号已被风控封禁（40109），请等待解封或重新登录更换凭据',
            'PERMISSION_DENIED',
          ),
          ACCOUNT_BANNED,
        )
      }
      if (!isHalfOpenProbe && state.cooldownUntilMs > 0 && afterSleepMs < state.cooldownUntilMs) {
        const remainSec = Math.max(1, Math.ceil((state.cooldownUntilMs - afterSleepMs) / 1000))
        release()
        throw markTeleagentTrafficError(
          new LlmError(
            `teleagent: 触发风控 40105，账号冷却中（剩余 ${remainSec} 秒）`,
            'RATE_LIMIT',
          ),
          ACCOUNT_COOLDOWN,
        )
      }
    }
    return lease
  }
}

export function createTeleagentTrafficGuard(options: TeleagentTrafficGuardOptions = {}): TeleagentTrafficGuard {
  return new TeleagentTrafficGuard(options)
}
