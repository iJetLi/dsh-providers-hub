/**
 * 渠道级 / 模型级**主动最小请求间隔**（GitHub issue #230）。
 *
 * ## 为什么需要
 *
 * Raccoon（商汤）渠道三个账号在用户实测中**同时**进入限流冷却，报
 * 「可用账号均在限流中」。根因是**逐级放大**：一个号撞限流 → 换下一个 →
 * 又撞 → 又冷却，而三个账号的 `modelRateLimits` 解禁时刻恰好连续错开
 *（21:34:44 / 21:34:46 / 21:52:29）—— 说明短时间内的连续请求把整个池
 * 一起打进了风控。
 *
 * 既有的被动冷却（`AccountPool.getAvailableAccount` 按 `modelRateLimits`
 * 过滤）是**兜底**，不是预防；Qoder 的「单账号限流」键是
 * **per-credentialRef** ⇒ 换号即可绕过间隔。本模块补的是**主动预防**：
 * 按 `providerId` 全局限速，换号绕不过去。
 *
 * ## 三条铁律（与实现逐条对应，改动时别破坏）
 *
 * 1. **失败请求也计入间隔**：请求一旦发出（2xx/4xx/5xx 都算），间隔就开始
 *    计时。风控 / 429 往往正是被「失败后立刻重试」触发的（issue #225 实测
 *    同一个免费号被 `dsh-peak-gate` 打了 7 次一样的坏请求）。本模块在
 *    **开始迭代适配器的流之前**就写下 lastSentAt，而不是等流成功结束。
 * 2. **绝不因为「正在等待」写账号冷却标记**：等待是**排队**，不是
 *    「账号被限流」。本模块**不引用 `AccountPool`、不碰 `modelRateLimits`**
 *    —— 主动限速负责预防、被动冷却负责兜底，两者互不改写。
 * 3. **绝不把间隔状态写进 `state.json`**：lastSentAt 只活在进程内存里，
 *    重启归零。只有**用户配置**（间隔毫秒数）走既有设置存储；本模块自身
 *    零落盘（本仓库有过「每请求写一次 state.json」的教训）。
 *
 * ## ⚠️ 多实例限制（如实登记，不要假装跨进程有效）
 *
 * 令牌桶 / lastSentAt 都是**进程内**的。同一台机器上 dsh web 与 desktop
 * 两个实例会**各自计时** ⇒ 用户配置的间隔在「两个实例都在发请求」时
 * **实际减半**（各发一次，合起来仍是每 N 毫秒一次，但单实例只看到自己那一半）。
 * 跨进程没有共享时钟；要真正全局生效需要外部代理/共享存储，超出本模块范围。
 *
 * ## 键的选择
 *
 * - 渠道级：`rateLimitKeyOf(providerId)` —— **只按渠道**，不含账号/凭据。
 *   这正是「换号不能绕过」的结构性原因：本模块的接入点（适配器注册包装层）
 *   根本拿不到账号 id。
 * - 模型级：`rateLimitKeyOf(providerId, model)` —— 渠道 + 模型。
 * - 两者同时配置时**各自计时、取较大者生效**：下一次请求必须同时满足
 *   「距渠道上一次发出 ≥ channelMs」和「距该模型上一次发出 ≥ modelMs」。
 *   等价于「更严格者胜」，但不会误伤同渠道的其它模型。
 */

import { setTimeout as delay } from 'node:timers/promises'

/** 单条间隔的上限（10 分钟）。防止脏配置（如 `1e308`）把请求挂死。 */
export const MAX_REQUEST_INTERVAL_MS = 600_000

/** 模型 id 的最大长度（与配置脏值过滤共用）。 */
const MAX_MODEL_ID_LENGTH = 200

/** 一个 provider 的请求间隔配置。 */
export interface RequestIntervalConfig {
  /**
   * 渠道级最小请求间隔（毫秒）。0 / 缺省 = **关闭**。
   *
   * ⚠️ 默认必须关闭：本功能不预置任何渠道的默认值（用户明确要求）。
   */
  channelMs?: number
  /**
   * 模型级最小请求间隔（毫秒），键 = 模型 id。空表 / 缺省 = 无模型级间隔。
   *
   * ⚠️ 与 {@link channelMs} 同时配置时取**较大**的间隔（更严格者胜）。
   */
  models?: Record<string, number>
}

/** 全量配置：providerId -> 配置。稀疏表，缺键 = 该渠道完全关闭。 */
export type RequestIntervalConfigMap = Record<string, RequestIntervalConfig>

/** 把用户输入的毫秒数归一化；`0` / 非数字 / 负数 = 关闭（`undefined`）。 */
export function normalizeRequestIntervalMs(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined
  if (raw <= 0) return undefined
  return Math.min(MAX_REQUEST_INTERVAL_MS, Math.round(raw))
}

/** `__proto__` 这类键会污染原型；用户可编辑的配置必须拒绝。 */
function isSafeKey(key: string): boolean {
  return key.length > 0
    && key.length <= MAX_MODEL_ID_LENGTH
    && key !== '__proto__'
    && key !== 'constructor'
    && key !== 'prototype'
}

/**
 * 归一化单个 provider 的配置。
 *
 * @returns `undefined` = 该 provider 无需限速（整条删键，不写空对象噪音）。
 */
export function sanitizeRequestIntervalConfig(raw: unknown): RequestIntervalConfig | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const candidate = raw as { channelMs?: unknown; models?: unknown }
  const channelMs = normalizeRequestIntervalMs(candidate.channelMs)
  const models: Record<string, number> = {}
  if (candidate.models !== null && typeof candidate.models === 'object' && !Array.isArray(candidate.models)) {
    for (const [key, value] of Object.entries(candidate.models as Record<string, unknown>)) {
      const model = key.trim()
      if (!isSafeKey(model)) continue
      const ms = normalizeRequestIntervalMs(value)
      if (ms !== undefined) models[model] = ms
    }
  }
  const hasModels = Object.keys(models).length > 0
  if (channelMs === undefined && !hasModels) return undefined
  return {
    ...(channelMs === undefined ? {} : { channelMs }),
    ...(hasModels ? { models } : {}),
  }
}

/** 归一化全量配置表（读盘 / RPC / 测试共用同一份判据）。 */
export function sanitizeRequestIntervals(raw: unknown): RequestIntervalConfigMap {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const result: RequestIntervalConfigMap = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const provider = key.trim()
    if (!isSafeKey(provider)) continue
    const config = sanitizeRequestIntervalConfig(value)
    if (config !== undefined) result[provider] = config
  }
  return result
}

/**
 * 构造限速键。
 *
 * - `model` 缺省 / 空串 ⇒ **渠道级**键（`providerId`）；
 * - 有 `model` ⇒ **模型级**键（`providerId + NUL + model`）。
 *
 * ⚠️ **绝不能**把 accountId / credentialRef 拼进来 —— 那正是本模块要修的
 * 缺陷形态（换号绕过间隔）。分隔符用 NUL：provider id 与模型 id 都不可能含它。
 */
export function rateLimitKeyOf(providerId: string, model?: string): string {
  const provider = providerId.trim()
  const id = typeof model === 'string' ? model.trim() : ''
  return id.length === 0 ? provider : `${provider}\u0000${id}`
}

/**
 * 距离下一次允许发送还要等多少毫秒（纯函数）。
 *
 * @param lastSentAt 上一次**发出**请求的时刻（`undefined` = 从未发过）。
 * @param now 当前时刻。
 * @param minIntervalMs 最小间隔；`<= 0` / 非有限值 = 不等待。
 * @returns 0 表示可以立即发送；否则为向上取整的等待毫秒数。
 */
export function computeWaitMs(
  lastSentAt: number | undefined,
  now: number,
  minIntervalMs: number,
): number {
  if (!Number.isFinite(minIntervalMs) || minIntervalMs <= 0) return 0
  if (lastSentAt === undefined || !Number.isFinite(lastSentAt)) return 0
  if (!Number.isFinite(now)) return 0
  const elapsed = now - lastSentAt
  if (!Number.isFinite(elapsed) || elapsed >= minIntervalMs) return 0
  return Math.ceil(minIntervalMs - elapsed)
}

/**
 * 某次请求真正要满足的所有计时器：渠道级 + 模型级（各自独立）。
 *
 * ⚠️ 不能用「取较大值后只记一个键」的实现：那会让模型级配置退化成
 * 渠道级（同渠道其它模型被连坐）。两者都要计时，等待取两者的最大值。
 */
export function resolveRequestIntervals(
  config: RequestIntervalConfigMap | undefined,
  providerId: string,
  model?: string,
): { channelMs: number; modelMs: number; effectiveMs: number } {
  const entry = config?.[providerId.trim()]
  const channelMs = normalizeRequestIntervalMs(entry?.channelMs) ?? 0
  const id = typeof model === 'string' ? model.trim() : ''
  const modelMs = id.length === 0
    ? 0
    : normalizeRequestIntervalMs(entry?.models?.[id]) ?? 0
  return { channelMs, modelMs, effectiveMs: Math.max(channelMs, modelMs) }
}

/** 是否至少配置了一条间隔（用于默认关闭时**完全绕过**包装层）。 */
export function hasRequestInterval(
  config: RequestIntervalConfigMap | undefined,
  providerId: string,
  model?: string,
): boolean {
  return resolveRequestIntervals(config, providerId, model).effectiveMs > 0
}

/** 取当前生效的间隔（渠道级与模型级中较大者）。 */
export function effectiveRequestIntervalMs(
  config: RequestIntervalConfigMap | undefined,
  providerId: string,
  model?: string,
): number {
  return resolveRequestIntervals(config, providerId, model).effectiveMs
}

/** 限速器的时钟依赖（测试注入假时钟，避免真等）。 */
export interface RequestRateLimiterDeps {
  /** 每次现读配置：用户在面板里改完必须立即生效，不能缓存快照。 */
  config: () => RequestIntervalConfigMap | undefined
  now?: () => number
  /** 可中止的睡眠；`signal` 中止时必须 reject（AbortError）。 */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}

/**
 * 进程内限速器。
 *
 * - `lastSentAt`：**只存内存**（见模块头第 3 条），重启归零；
 * - 按 provider 串行化「判断 + 等待 + 记账」这一步，避免两个并发请求同时
 *   看到「还没到间隔」而一起发出（那会让最小间隔形同虚设）；
 * - 只锁到「请求开始」为止，**不锁整个流** —— 长 SSE 不会阻塞下一次请求。
 */
export class RequestRateLimiter {
  private readonly lastSentAt = new Map<string, number>()
  /** providerId -> 队尾 Promise。 */
  private readonly tail = new Map<string, Promise<void>>()
  private readonly now: () => number
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>

  constructor(private readonly deps: RequestRateLimiterDeps) {
    this.now = deps.now ?? Date.now
    this.sleep = deps.sleep ?? ((ms, signal) => signal === undefined
      ? delay(ms)
      : delay(ms, undefined, { signal }))
  }

  /** 读取当前配置下某 provider + model 的生效间隔（测试/诊断用）。 */
  intervalMs(providerId: string, model?: string): number {
    return resolveRequestIntervals(this.deps.config(), providerId, model).effectiveMs
  }

  /**
   * 等到允许发送，并**在返回前**记下本次发出时刻。
   *
   * ⚠️ 记账发生在调用方真正开始迭代流**之前**（见 {@link withProviderRequestRateLimit}），
   * 因此 4xx/5xx/网络失败也都计入间隔。
   *
   * 中止行为：等待期间 signal 中止 ⇒ reject，且**不写入** lastSentAt
   *（请求并没有发出）。
   */
  async waitTurn(providerId: string, model?: string, signal?: AbortSignal): Promise<void> {
    const provider = providerId.trim()
    if (provider.length === 0) return
    signal?.throwIfAborted()

    /**
     * 按 provider 串行化。即使只配置了模型级间隔，也按 provider 排一次队：
     * 同一渠道的并发请求在「开始」处排队不会改变结果，却让实现只有一条路径
     *（少一个「渠道级/模型级两套并发逻辑」的分叉）。
     */
    const gate = this.tail.get(provider) ?? Promise.resolve()
    let release!: () => void
    const done = new Promise<void>((resolve) => { release = resolve })
    const tail = gate.then(() => done)
    this.tail.set(provider, tail)
    void tail.then(() => {
      if (this.tail.get(provider) === tail) this.tail.delete(provider)
    })

    await gate
    try {
      signal?.throwIfAborted()
      const { channelMs, modelMs } = resolveRequestIntervals(this.deps.config(), provider, model)
      const timers: Array<{ key: string; intervalMs: number }> = []
      if (channelMs > 0) timers.push({ key: rateLimitKeyOf(provider), intervalMs: channelMs })
      if (modelMs > 0) timers.push({ key: rateLimitKeyOf(provider, model), intervalMs: modelMs })
      if (timers.length === 0) return

      const now = this.now()
      let waitMs = 0
      for (const timer of timers) {
        waitMs = Math.max(waitMs, computeWaitMs(this.lastSentAt.get(timer.key), now, timer.intervalMs))
      }
      if (waitMs > 0) await this.sleep(waitMs, signal)
      signal?.throwIfAborted()

      /**
       * ⚠️ 用**醒来后的真实时刻**记账，不是 `now + waitMs`：`sleep` 可能
       * 超时（事件循环繁忙）或多等；写小值会让下一次间隔被低估。
       */
      const sentAt = this.now()
      for (const timer of timers) this.lastSentAt.set(timer.key, sentAt)
    } finally {
      release()
    }
  }

  /** 清空全部计时（测试隔离；生产进程退出自然释放）。 */
  reset(): void {
    this.lastSentAt.clear()
    this.tail.clear()
  }
}

/** 全局配置来源：由 `apply()` 接到 `AccountPool` 的既有设置读取上。 */
let configSource: () => RequestIntervalConfigMap | undefined = () => undefined
let limiter: RequestRateLimiter | undefined
let limiterForTest: RequestRateLimiter | undefined

function currentLimiter(): RequestRateLimiter {
  if (limiterForTest !== undefined) return limiterForTest
  if (limiter === undefined) limiter = new RequestRateLimiter({ config: () => configSource() })
  return limiter
}

/**
 * 接线：把配置来源指向既有设置服务（`AccountPool`）。
 *
 * ⚠️ 传的是**函数**不是快照：面板里改完必须对下一次请求立即生效。
 */
export function setRequestIntervalConfigSource(
  source: () => RequestIntervalConfigMap | undefined,
): void {
  configSource = source
  limiter = undefined
}

/** 清空配置来源与计时（**测试隔离用**；生产不在 fiber 卸载时调用，见 `index.ts` 的说明）。 */
export function resetRequestIntervalRuntime(): void {
  configSource = () => undefined
  limiterForTest = undefined
  limiter?.reset()
  limiter = undefined
}

/** **仅测试**：注入带假时钟的限速器；传 `undefined` 恢复默认。 */
export function setRequestRateLimiterForTest(next: RequestRateLimiter | undefined): void {
  limiterForTest = next
}

/** 从 `GenerateOptions` 形状里安全读 model。 */
function modelOf(options: unknown): string {
  const model = (options as { model?: unknown } | undefined)?.model
  return typeof model === 'string' ? model : ''
}

/** 从 `GenerateOptions` 形状里安全读 signal。 */
function signalOf(options: unknown): AbortSignal | undefined {
  const signal = (options as { signal?: unknown } | undefined)?.signal
  return signal instanceof AbortSignal ? signal : undefined
}

/**
 * 把一次流包装成「先等间隔、再开始」的异步迭代器。
 *
 * ⚠️ `waitTurn()` 成功返回即写下发出时刻，然后才调用 `open()`。若 `open()`
 * 抛错（4xx/5xx/连接失败），时间**已经记下** —— 失败请求同样占住间隔。
 */
async function* rateLimitedStream(
  provider: string,
  model: string,
  signal: AbortSignal | undefined,
  open: () => AsyncIterable<unknown>,
): AsyncIterable<unknown> {
  await currentLimiter().waitTurn(provider, model, signal)
  yield* open()
}

/**
 * 给适配器包上**渠道级 / 模型级最小请求间隔**。
 *
 * ## 为什么包在适配器注册层（`registerAdapterIdempotent`）
 *
 * 那是全部渠道（含 `aggregate` 派发到的子渠道）的**唯一**注册入口，也是
 * dsh-llm 真实的 `prepareCall → call.stream` 调用链经过的地方。放在这里：
 * - 不用逐家改 20 多个适配器；
 * - 聚合路由 `ctx.llm.stream(candidate)` 最终也会命中**该候选渠道自己的**
 *   包装层 ⇒ 自动遵守该渠道的间隔；
 * - 本层拿不到账号 id ⇒ 结构上无法把账号拼进键（换号绕过不了）。
 *
 * ## 默认关闭时**必须完全绕过**
 *
 * 未配置间隔时直接返回原迭代器（同一个对象、零微任务）。这不只是性能：
 * 本包装层处于所有请求的热路径上，任何额外异步步都会改变既有测试的时序。
 */
export function withProviderRequestRateLimit<T extends object>(
  providers: readonly string[],
  adapter: T,
): T {
  const provider = providers[0]?.trim() ?? ''
  if (provider.length === 0) return adapter

  const openWithGate = (
    options: unknown,
    open: () => AsyncIterable<unknown>,
  ): AsyncIterable<unknown> => {
    const model = modelOf(options)
    if (!hasRequestInterval(configSource(), provider, model)) return open()
    return rateLimitedStream(provider, model, signalOf(options), open)
  }

  return new Proxy(adapter, {
    get(target, prop) {
      if (prop === 'stream') {
        return (options: unknown) => openWithGate(
          options,
          () => (target as unknown as { stream: (o: unknown) => AsyncIterable<unknown> }).stream.call(target, options),
        )
      }
      /**
       * 生产路径走 `prepareCall(...).stream(options)`（dsh-llm 的
       * `dispatch = (options) => adapterCall.stream(options)`），必须**同时**
       * 包装这里 —— 只包顶层 `stream` 会让限速在生产环境完全不生效
       *（单测却绿，因为测试直接调了 `proxy.stream`）。同款教训见
       * `llm-register-compat.ts` 与 `dead-model-store.ts`。
       */
      if (prop === 'prepareCall') {
        const original = Reflect.get(target, prop, target) as unknown
        if (typeof original !== 'function') return original
        return async (...args: unknown[]): Promise<unknown> => {
          const call = await (original as (...a: unknown[]) => Promise<unknown>).apply(target, args)
          if (call === null || typeof call !== 'object') return call
          const inner = (call as { stream?: unknown }).stream
          if (typeof inner !== 'function') return call
          return {
            ...(call as object),
            stream: (options: unknown) => openWithGate(
              options,
              () => (inner as (o: unknown) => AsyncIterable<unknown>).call(target, options),
            ),
          }
        }
      }
      return Reflect.get(target, prop, target)
    },
  })
}