/**
 * 全仓统一的按「渠道 + 可选账号」隔离的 HTTP Client 工厂。
 *
 * ## 核心不变量
 *
 * 1. **每个 `(channel, accountId)` 持有完全独立的底层传输池实例**：
 *    即使两个渠道或两个账号配置了同一个代理 URL、或同为直连，它们在连接池映射表中
 *    也各自拥有独立条目，绝不互相干扰、不共用连接池。
 * 2. **绝不触碰全局默认传输层**：绝不调用 `setGlobalDispatcher()`，绝不读取
 *    `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` / `NODE_USE_ENV_PROXY`。
 * 3. **优雅关闭与排空等待**：账号级代理变更/淘汰时对旧池调用 `close()` 放行在途流
 *    与长连接 SSE；宿主卸载或临时探测场景额外传 `graceMs` 作为有界兜底 `destroy()`。
 * 4. **精准区分传输故障与上游 HTTP 4xx/5xx**：仅连接/握手/代理 407 阶段失败会标记为代理或直连传输失败
 *    （携带 `[channel=<channel>]` 与脱敏代理地址），收到上游 HTTP 4xx/5xx 原样交回渠道协议层处理。
 * 5. **敏感信息零泄漏**：异常消息均经 {@link maskProxyPassword} 处理，绝不打印账密/Cookie/Token。
 */

import { asProxyText } from './account-pool.js'
import {
  ACCOUNT_PROXY_CLOSE_GRACE_MS,
  getActiveNetworkConfig,
  httpSettingsForChannel,
  publishActiveNetworkConfig,
  resolveEffectiveProxy,
  type EffectiveProxyResolution,
  type LoadedNetworkConfig,
} from './network-config.js'
import {
  buildProxyDispatcher,
  proxyFetch,
  type IsolatedDispatcherOptions,
} from './opencode-proxy.js'
import { maskProxyPassword } from './proxy-mask.js'
import type { NormalizedProxy } from './opencode.js'

/** 进程启动时捕获的原生 `fetch` 引用（用于识别单测中 `vi.stubGlobal('fetch', ...)` 桩）。 */
const INITIAL_NATIVE_FETCH = globalThis.fetch

/** 每个 `(channel, accountId)` 缓存池上限，防止极端多账号场景无限增长。 */
const CHANNEL_POOL_LIMIT = 128

export type AccountProxyLookup = (accountId: string) => string

export interface IsolatedPoolHandle {
  close?: () => Promise<void> | void
  destroy?: () => Promise<void> | void
}

export interface ChannelFetchOptions {
  readonly config?: LoadedNetworkConfig
  readonly poolAccountProxy?: string
  readonly lookupAccountProxy?: AccountProxyLookup
  /** 测试用：即便 globalThis.fetch 被替换，也强制使用隔离连接池走真实网络层。 */
  readonly forceIsolatedPool?: boolean
  /** 测试或专用传输层用：自定义隔离池构造器（默认委托 `opencode-proxy` 的 `buildProxyDispatcher`）。 */
  readonly poolFactory?: (
    proxy: NormalizedProxy | undefined,
    opts?: IsolatedDispatcherOptions,
  ) => IsolatedPoolHandle
}

export class ChannelTransportError extends Error {
  readonly channel: string
  readonly kind: 'proxy_connect' | 'proxy_auth' | 'direct_connect'
  readonly proxyLabel?: string

  constructor(
    kind: 'proxy_connect' | 'proxy_auth' | 'direct_connect',
    channel: string,
    message: string,
    options: { cause?: unknown; proxyLabel?: string } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'ChannelTransportError'
    this.kind = kind
    this.channel = channel
    if (options.proxyLabel !== undefined) this.proxyLabel = options.proxyLabel
  }
}

interface PoolTableEntry {
  readonly compositeKey: string
  readonly channel: string
  readonly accountKey: string
  readonly specKey: string
  readonly httpKey: string
  readonly mode: 'proxy' | 'direct'
  noProxyBypass: boolean
  readonly transport: IsolatedPoolHandle
  /** 每个曾实际使用该池的目的地与账号级输入；只保存 origin，不保留业务 URL 或请求体。 */
  readonly liveRoutes: Map<string | undefined, { accountId: string; poolAccountProxy?: string }>
}

/** 注册的账号池代理读取钩子：channel -> (accountId) => proxyString */
const poolLookups = new Map<string, AccountProxyLookup>()

/** 活跃连接池表：compositeKey -> PoolTableEntry */
const activePools = new Map<string, PoolTableEntry>()

/** 已摘除、正在优雅关闭旧连接池的句柄集合（可选附带兜底销毁定时器）。 */
const drainingTimers = new Map<IsolatedPoolHandle, ReturnType<typeof setTimeout> | undefined>()

/** 按渠道注册账号池的代理读取函数（在 `apply()` 中由插件接线调用）。 */
export function registerChannelAccountProxyLookup(
  channel: string,
  lookup: AccountProxyLookup | undefined,
): void {
  if (lookup === undefined) {
    poolLookups.delete(channel)
    return
  }
  poolLookups.set(channel, lookup)
}

export function clearChannelAccountProxyLookups(): void {
  poolLookups.clear()
}

function accountKeyOf(accountId: string): string {
  return accountId
}

function httpSpecKeyOf(http: {
  connectTimeoutMs: number
  tlsHandshakeTimeoutMs: number
  keepAliveTimeoutMs: number
  maxConnections: number
}): string {
  return `c=${http.connectTimeoutMs}|t=${http.tlsHandshakeTimeoutMs}|k=${http.keepAliveTimeoutMs}|n=${http.maxConnections}`
}

function poolSpecKeyOf(
  effective: EffectiveProxyResolution,
  http: {
    connectTimeoutMs: number
    tlsHandshakeTimeoutMs: number
    keepAliveTimeoutMs: number
    maxConnections: number
  },
): string {
  const route = effective.mode === 'proxy' ? `proxy:${effective.proxy.url}` : 'direct'
  return `${route}|${httpSpecKeyOf(http)}`
}

function gracefulClosePool(
  transport: IsolatedPoolHandle,
  graceMs?: number,
): Promise<void> {
  if (drainingTimers.has(transport)) return Promise.resolve()
  const destroy = (): void => {
    try { void Promise.resolve(transport.destroy?.()).catch(() => {}) } catch { /* 尽力回收。 */ }
  }
  if (transport.close === undefined) {
    destroy()
    return Promise.resolve()
  }
  return new Promise<void>((resolve) => {
    let finished = false
    const finish = (force: boolean): void => {
      if (finished) return
      finished = true
      if (timer !== undefined) clearTimeout(timer)
      drainingTimers.delete(transport)
      if (force) destroy()
      resolve()
    }
    // 运行期换池不设固定 30s 强杀定时器，等长连接/SSE 自然结束后随 close() 释放；
    // 仅在显式传入超时预算（关闭宿主、一次性探测）时启用兜底 destroy()。
    const timer = graceMs === undefined ? undefined : setTimeout(() => finish(true), graceMs)
    timer?.unref?.()
    drainingTimers.set(transport, timer)
    void Promise.resolve().then(() => transport.close?.()).then(() => finish(false), () => finish(true))
  })
}

/** 替换运行配置并同步摘除已失效的池；不等在途响应排空，也不触碰路由不变的池。 */
export function activateChannelNetworkConfig(
  config: LoadedNetworkConfig,
  options?: { clearAccountOverrides?: boolean },
): void {
  publishActiveNetworkConfig(config)
  for (const [key, entry] of activePools) {
    const http = httpSettingsForChannel(config, entry.channel)
    for (const [origin, route] of entry.liveRoutes) {
      const next = resolveEffectiveProxy(config, entry.channel, route.accountId, {
        poolAccountProxy: options?.clearAccountOverrides ? undefined : route.poolAccountProxy,
        targetUrl: origin,
      })
      if (poolSpecKeyOf(next, http) === entry.specKey) continue
      activePools.delete(key)
      void gracefulClosePool(entry.transport)
      break
    }
  }
}

/**
 * 优雅淘汰指定 `(channel, accountId)` 之前缓存的隔离连接池。
 * 账号级代理变更或删号时调用：从活跃表摘除并调用 `close()`（可选传 `graceMs` 兜底 `destroy()`）。
 */
export function evictAccountTransports(
  channel: string,
  accountId: string = '',
  graceMs?: number,
): Promise<void[]> {
  const targetAccountKey = accountKeyOf(accountId)
  const closing: Promise<void>[] = []
  for (const [key, entry] of activePools.entries()) {
    if (entry.channel === channel && entry.accountKey === targetAccountKey) {
      activePools.delete(key)
      closing.push(gracefulClosePool(entry.transport, graceMs))
    }
  }
  return Promise.all(closing)
}

/** 清空并优雅关闭全仓全部渠道/账号的独立连接池（插件卸载 / 进程关闭时调用）。 */
export async function closeAllChannelTransports(
  graceMs: number = ACCOUNT_PROXY_CLOSE_GRACE_MS,
): Promise<void> {
  const entries = [...activePools.values()]
  activePools.clear()
  await Promise.allSettled(
    entries.map((entry) => gracefulClosePool(entry.transport, graceMs)),
  )
}

/** 返回当前活跃隔离连接池数量（按渠道可选过滤，测试/诊断用）。 */
export function activeChannelPoolCount(channel?: string): number {
  if (channel === undefined) return activePools.size
  let count = 0
  for (const entry of activePools.values()) {
    if (entry.channel === channel) count += 1
  }
  return count
}

/** 计算给定 `(channel, accountId, targetUrl)` 的有效路由决策（可供诊断端点复用）。 */
export function resolveChannelRoute(
  channel: string,
  accountId: string = '',
  targetUrl?: string | URL,
  options: ChannelFetchOptions = {},
): EffectiveProxyResolution {
  const config = options.config ?? getActiveNetworkConfig()
  const poolAccountProxy = accountProxyInput(channel, accountId, options)
  return resolveEffectiveProxy(config, channel, accountId, {
    ...(poolAccountProxy === undefined ? {} : { poolAccountProxy }),
    ...(targetUrl === undefined ? {} : { targetUrl }),
  })
}

function accountProxyInput(channel: string, accountId: string, options: ChannelFetchOptions): string | undefined {
  const lookup = options.lookupAccountProxy ?? poolLookups.get(channel)
  return options.poolAccountProxy
    ?? (accountId !== '' && lookup !== undefined ? asProxyText(lookup(accountId)) : undefined)
}

function effectiveTargetOrigin(target: string | URL | undefined): string | undefined {
  if (target === undefined) return undefined
  try { return new URL(target).origin } catch { return undefined }
}

function buildChannelDispatcher(
  effective: EffectiveProxyResolution,
  http: ReturnType<typeof httpSettingsForChannel>,
  builder: NonNullable<ChannelFetchOptions['poolFactory']> = buildProxyDispatcher,
): IsolatedPoolHandle {
  return builder(effective.mode === 'proxy' ? effective.proxy : undefined, { isolated: true, ...http })
}

/** 为一次性探测构建独立路径，既不查真实缓存，也不向其中写入临时传输。 */
export function createTemporaryChannelFetcher(
  channel: string,
  config: LoadedNetworkConfig,
  effective: EffectiveProxyResolution,
): { fetcher: typeof fetch; close: () => Promise<void> } {
  const transport = buildChannelDispatcher(effective, httpSettingsForChannel(config, channel))
  const proxy = effective.mode === 'proxy' ? effective.proxy : undefined
  return {
    fetcher: ((input: string | URL, init?: RequestInit) => proxyFetch(String(input), init ?? {}, proxy, transport as never)) as typeof fetch,
    close: () => gracefulClosePool(transport, 500),
  }
}

function evictStaleForAccount(
  channel: string,
  accountKey: string,
  keepCompositeKey: string,
  effective: EffectiveProxyResolution,
  httpKey: string,
  isNoProxyBypass: boolean,
): void {
  for (const [k, oldEntry] of activePools.entries()) {
    if (oldEntry.channel !== channel || oldEntry.accountKey !== accountKey || k === keepCompositeKey) {
      continue
    }
    // 同一 (channel, accountKey) 下允许「当前代理池」与「命中 noProxy 的直连旁路池」并存，
    // 避免同一账号在代理目标与直连目标间交替时每请求重建并销毁连接池。
    const keepForNoProxyCoexistence = oldEntry.httpKey === httpKey && (
      (isNoProxyBypass && oldEntry.mode === 'proxy')
      || (effective.mode === 'proxy' && oldEntry.noProxyBypass)
    )
    if (keepForNoProxyCoexistence) continue
    activePools.delete(k)
    void gracefulClosePool(oldEntry.transport)
  }
}

/**
 * 获取 `(channel, accountId)` 专属的独立传输池实例。
 * 同一 `(channel, accountId)` 路由变更时自动优雅淘汰旧池，同时允许代理池与 `noProxy` 直连旁路池共存并受 LRU 上限约束。
 */
export function getChannelTransport(
  channel: string,
  accountId: string = '',
  targetUrl?: string | URL,
  options: ChannelFetchOptions = {},
): { transport: IsolatedPoolHandle; effective: EffectiveProxyResolution } {
  const config = options.config ?? getActiveNetworkConfig()
  const poolAccountProxy = accountProxyInput(channel, accountId, options)
  const effective = resolveEffectiveProxy(config, channel, accountId, { poolAccountProxy, targetUrl })
  const http = httpSettingsForChannel(config, channel)
  const accountKey = accountKeyOf(accountId)
  const httpKey = httpSpecKeyOf(http)
  const specKey = poolSpecKeyOf(effective, http)
  const compositeKey = `${channel}\u0000${accountKey}\u0000${specKey}`
  const isNoProxyBypass = effective.mode === 'direct' && effective.source === 'no_proxy'

  const liveOrigin = options.config === undefined ? effectiveTargetOrigin(targetUrl) : undefined
  const existing = activePools.get(compositeKey)
  if (existing !== undefined) {
    if (options.config === undefined) existing.liveRoutes.set(liveOrigin, { accountId, poolAccountProxy })
    if (!isNoProxyBypass) {
      existing.noProxyBypass = false
      evictStaleForAccount(channel, accountKey, compositeKey, effective, httpKey, isNoProxyBypass)
    }
    // LRU touch
    activePools.delete(compositeKey)
    activePools.set(compositeKey, existing)
    return { transport: existing.transport, effective }
  }

  evictStaleForAccount(channel, accountKey, compositeKey, effective, httpKey, isNoProxyBypass)

  const transport = buildChannelDispatcher(effective, http, options.poolFactory)
  const liveRoutes: PoolTableEntry['liveRoutes'] = new Map()
  if (options.config === undefined) liveRoutes.set(liveOrigin, { accountId, poolAccountProxy })
  activePools.set(compositeKey, {
    compositeKey,
    channel,
    accountKey,
    specKey,
    httpKey,
    mode: effective.mode,
    noProxyBypass: isNoProxyBypass,
    transport,
    liveRoutes,
  })

  while (activePools.size > CHANNEL_POOL_LIMIT) {
    const oldest = activePools.keys().next()
    if (oldest.done === true) break
    const victim = activePools.get(oldest.value)
    activePools.delete(oldest.value)
    if (victim !== undefined) {
      void gracefulClosePool(victim.transport)
    }
  }

  return { transport, effective }
}

function isTestRuntime(): boolean {
  return process.env.VITEST === 'true'
    || process.env.VITEST === '1'
    || process.env.NODE_ENV === 'test'
}

/**
 * 判断全局 `fetch` 是否仅在测试环境中被单测替身（如 `vi.stubGlobal('fetch', ...)`）替换。
 *
 * ## 谁有资格走这条全局 `fetch` 旁路
 * - **仅限单测运行时**（`VITEST === 'true' | '1'` 或 `NODE_ENV === 'test'`）下被显式替换或 mock 的 `globalThis.fetch`；
 * - **生产环境恒返回 `false`**：即便宿主其他插件、框架补丁或 `undici.install()` 在运行期包装/替换了全局 `fetch`，
 *   也不允许绕过本模块的隔离直连传输层，从而守住国内渠道免疫环境代理及按 `(channel, accountId)` 隔离连接池的不变量。
 */
export function isGlobalFetchStubbed(): boolean {
  if (!isTestRuntime()) return false
  const current = globalThis.fetch
  if (current !== INITIAL_NATIVE_FETCH) return true
  const maybeMock = (current as unknown as { mock?: unknown }).mock
  return maybeMock !== undefined
}

function isProxyFetchMocked(): boolean {
  const maybeMock = (proxyFetch as unknown as { mock?: unknown }).mock
  return maybeMock !== undefined
}

function describeRawTransportError(error: unknown): string {
  const parts: string[] = []
  let current: unknown = error
  for (let i = 0; i < 6 && current !== null && current !== undefined; i += 1) {
    if (current instanceof Error) {
      const code = (current as { code?: unknown }).code
      const piece = typeof code === 'string' && code.length > 0 && !current.message.includes(code)
        ? `${code}: ${current.message}`
        : current.message
      if (piece.length > 0 && !parts.includes(piece)) parts.push(piece)
      current = (current as { cause?: unknown }).cause
    } else {
      const s = String(current)
      if (s.length > 0 && !parts.includes(s)) parts.push(s)
      break
    }
  }
  return maskProxyPassword(parts.join(' <- ') || '未知网络错误')
}

function isSignalAborted(signal: AbortSignal | null | undefined): boolean {
  return signal?.aborted === true
}

/**
 * 统一出网执行器：根据 `(channel, accountId)` 路由选择代理或直连，使用隔离连接池发请求。
 */
export async function channelFetch(
  channel: string,
  accountId: string,
  input: string | URL,
  init: RequestInit = {},
  options: ChannelFetchOptions = {},
): Promise<Response> {
  if (init instanceof Request) {
    throw new TypeError(
      `[${channel}] channelFetch 不接受 Request 对象作为 init：请传递普通对象（避免 method/body/headers 静默丢失）`,
    )
  }
  const urlStr = input instanceof URL ? input.toString() : String(input)
  if (isSignalAborted(init.signal)) {
    throw new DOMException('The operation was aborted', 'AbortError')
  }

  const effectivePreview = resolveChannelRoute(channel, accountId, urlStr, options)
  // 单测中全局 fetch 被 vi.stubGlobal('fetch') 替换且路由为直连时，走测试替身以免真发外网
  if (
    effectivePreview.mode === 'direct'
    && options.forceIsolatedPool !== true
    && isGlobalFetchStubbed()
  ) {
    return await globalThis.fetch(urlStr, init)
  }

  const { transport, effective } = getChannelTransport(channel, accountId, urlStr, options)
  let response: Response
  try {
    const proxyArg = effective.mode === 'proxy' ? effective.proxy : undefined
    // 单测 vi.doMock('opencode-proxy') 时只期望 3 个实参 (url, init, proxy)
    response = isProxyFetchMocked()
      ? await proxyFetch(urlStr, init, proxyArg)
      : await proxyFetch(urlStr, init, proxyArg, transport as never)
  } catch (error) {
    if (isSignalAborted(init.signal)) {
      throw error
    }
    const detail = describeRawTransportError(error)
    if (effective.mode === 'proxy') {
      const statusCode = typeof error === 'object' && error !== null ? (error as { statusCode?: unknown }).statusCode : undefined
      const isProxy407 = statusCode === 407 || /\b407\b|Proxy response \(?407\)?/i.test(detail)
      if (isProxy407) {
        throw new ChannelTransportError(
          'proxy_auth',
          channel,
          `[channel=${channel}] 代理认证失败 (HTTP 407, ${effective.proxy.label}): ${detail}`,
          { cause: error, proxyLabel: effective.proxy.label },
        )
      }
      throw new ChannelTransportError(
        'proxy_connect',
        channel,
        `[channel=${channel}] 代理连接失败 (${effective.proxy.label}): ${detail}`,
        { cause: error, proxyLabel: effective.proxy.label },
      )
    }
    const reasonTag = effective.forcedDirect
      ? '已强制直连'
      : effective.source === 'no_proxy'
        ? '命中 noProxy 直连'
        : '未配置代理'
    throw new ChannelTransportError(
      'direct_connect',
      channel,
      `[channel=${channel}] 直连连接失败（${reasonTag}）: fetch failed（${detail}）`,
      { cause: error },
    )
  }

  if (effective.mode === 'proxy' && response.status === 407) {
    try {
      await response.body?.cancel?.()
    } catch {
      // 忽略取消残留流错误
    }
    throw new ChannelTransportError(
      'proxy_auth',
      channel,
      `[channel=${channel}] 代理认证失败 (HTTP 407, ${effective.proxy.label})`,
      { proxyLabel: effective.proxy.label },
    )
  }

  // 上游 2xx/3xx/4xx/5xx 一律原样交回协议层处理，不与代理失败混淆
  return response
}

/**
 * 统一入口：为指定 `(channel, accountId)` 创建符合 `typeof fetch` 签名的绑定客户端。
 */
export function getChannelFetcher(
  channel: string,
  accountId: string = '',
  options: ChannelFetchOptions = {},
): typeof fetch {
  const bound = (input: string | URL, init?: RequestInit): Promise<Response> =>
    channelFetch(channel, accountId, input, init ?? {}, options)
  return bound as typeof fetch
}
