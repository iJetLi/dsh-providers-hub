/**
 * 出口 IP 诊断 RPC 端点（`network.probeExit`）。
 *
 * 用途：不修改全局代理、不消耗业务账号 token 的前提下，验证指定渠道（及可选账号）
 * 当前实际采用的出网路径（直连 vs 代理）和观测到的外网出口 IP。
 *
 * 安全边界：探测目标 URL 已硬编码为 {@link HARDCODED_PROBE_EXIT_URL}，
 * 禁止调用方通过请求载荷或环境变量传入自定义 URL（从根源消除 SSRF 面）。
 */

import { isIP } from 'node:net'
import type { Context } from '@deepseek-ai/cordis'
import { ChannelTransportError, closeAllChannelTransports, getChannelFetcher, resolveChannelRoute } from './channel-http-client.js'
import { isProxySupportedChannel, type EffectiveProxyResolution } from './network-config.js'
import { PROVIDER_REGISTRY } from './provider-registry.js'
import { safeProxyDestinationLabel } from './proxy-mask.js'

export const HARDCODED_PROBE_EXIT_URL = 'https://api.ipify.org?format=json'
const PROBE_EXIT_TIMEOUT_MS = 10_000
const REGISTERED_PROVIDER_IDS: ReadonlySet<string> = new Set(PROVIDER_REGISTRY.map((d) => d.id))

export interface NetworkProbePoolLike {
  geminiProxyFor?(accountId: string): string
  opencodeProxyFor?(accountId: string): string
  qoderProxyFor?(accountId: string): string
  minimaxIntlProxyFor?(accountId: string): string
}

export interface RpcNetworkProbeExitRequest {
  channel: string
  accountId?: string
}

export interface RpcNetworkProbeExitResponse {
  channel: string
  accountId: string
  effectiveMode: 'proxy' | 'direct'
  source: 'account' | 'channel' | 'global' | 'no_proxy' | 'none' | 'domestic_direct'
  proxyLabel: string
  exitIp: string
  status: number
  latencyMs: number
}

export interface NetworkProbeDeps {
  readonly fetcher?: typeof fetch
  /** 仅限仓内单测注入本地回显服务地址；生产 RPC 路径不得透传外部 URL。 */
  readonly unitTestProbeUrl?: string
}

function readPoolProxyForChannel(
  pool: NetworkProbePoolLike,
  channel: string,
  accountId: string,
): string | undefined {
  if (accountId === '') return undefined
  switch (channel) {
    case 'gemini':
      return pool.geminiProxyFor?.(accountId)
    case 'opencode':
      return pool.opencodeProxyFor?.(accountId)
    case 'qoder':
      return pool.qoderProxyFor?.(accountId)
    case 'minimaxintl':
      return pool.minimaxIntlProxyFor?.(accountId)
    default:
      return undefined
  }
}

const probeFail = (message: string, code = 'bad-request') => ({ ok: false as const, error: { code, message } })

function extractExitIpFromResponseBody(rawText: string): string | undefined {
  const text = rawText.trim()
  try {
    const parsed = JSON.parse(text) as Record<string, unknown> | null
    for (const key of ['ip', 'query', 'origin']) {
      const value = parsed?.[key]
      if (typeof value !== 'string') continue
      const ip = value.split(',')[0]!.trim()
      if (isIP(ip) !== 0) return ip
    }
  } catch { /* 回显也允许只返回 IP 字面量。 */ }
  return isIP(text) !== 0 ? text : undefined
}

/** 只需要短小 IP 响应；错误响应不读、不回显。 */
async function readShortProbeBody(response: Response): Promise<string> {
  const reader = response.body?.getReader()
  if (reader === undefined) return ''
  const decoder = new TextDecoder()
  let bytes = 0
  let text = ''
  try {
    while (true) {
      const result = await reader.read()
      if (result.done) return text + decoder.decode()
      bytes += result.value.length
      if (bytes > 1024) {
        void reader.cancel().catch(() => {})
        return ''
      }
      text += decoder.decode(result.value, { stream: true })
    }
  } finally {
    reader.releaseLock()
  }
}

export function probeTarget(deps: NetworkProbeDeps): URL {
  return new URL(deps.unitTestProbeUrl ?? HARDCODED_PROBE_EXIT_URL)
}

/** 两种探测使用同一固定目标、禁止重定向，并只在结果中返回 IP、状态与安全标签。 */
export async function runNetworkExitProbe(
  channel: string,
  accountId: string,
  target: URL,
  effective: EffectiveProxyResolution | undefined,
  fetcher: typeof fetch,
): Promise<unknown> {
  const startedAt = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), PROBE_EXIT_TIMEOUT_MS)
  try {
    const response = await fetcher(target.toString(), {
      method: 'GET',
      redirect: 'error',
      headers: { accept: 'application/json, text/plain' },
      signal: controller.signal,
    })
    if (!response.ok) {
      void response.body?.cancel().catch(() => {})
      if (response.status === 407 && effective?.mode === 'proxy') {
        return probeFail(`[channel=${channel}] 代理认证失败（HTTP 407）`, 'probe-network-error')
      }
      return probeFail(`[channel=${channel}] 探测端点返回 HTTP ${response.status}`, 'probe-upstream-error')
    }
    const exitIp = extractExitIpFromResponseBody(await readShortProbeBody(response))
    if (exitIp === undefined) {
      return probeFail(`[channel=${channel}] 无法从探测响应中解析出口 IP`, 'probe-parse-error')
    }
    return {
      ok: true as const,
      value: {
        channel,
        accountId,
        effectiveMode: effective?.mode ?? 'direct',
        source: effective?.source === 'default' ? 'global' : effective?.source ?? 'domestic_direct',
        proxyLabel: effective?.mode === 'proxy' ? safeProxyDestinationLabel(effective.proxy.url) : 'direct',
        exitIp,
        status: response.status,
        latencyMs: Date.now() - startedAt,
      } satisfies RpcNetworkProbeExitResponse,
    }
  } catch (error) {
    const reason = controller.signal.aborted ? `出口探测超时（${PROBE_EXIT_TIMEOUT_MS}ms）`
      : error instanceof ChannelTransportError && error.kind === 'proxy_auth' ? '代理认证失败（HTTP 407）'
      : effective?.mode === 'proxy' ? '代理出口探测失败，请检查代理地址、认证和连通性'
      : '直连出口探测失败，请检查网络连通性'
    return probeFail(`[channel=${channel}] ${reason}`, 'probe-network-error')
  } finally {
    clearTimeout(timer)
  }
}

/** 处理 `network.probeExit` RPC 请求（不认识的方法返回 undefined 让路）。 */
export async function handleNetworkProbeRpc(
  _ctx: Context,
  pool: NetworkProbePoolLike,
  method: string,
  payload: unknown,
  deps: NetworkProbeDeps = {},
): Promise<unknown> {
  if (method !== 'network.probeExit') return undefined

  const reqObj = typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>) : {}
  if ('probeUrl' in reqObj && reqObj.probeUrl !== undefined) {
    return probeFail('probeUrl 参数已禁用：出口探测目标已硬编码固定，不支持外部传入')
  }

  const req = reqObj as Partial<RpcNetworkProbeExitRequest>
  const channel = typeof req.channel === 'string' ? req.channel.trim().toLowerCase() : ''
  if (channel.length === 0) return probeFail('缺少 channel 参数')
  const supported = isProxySupportedChannel(channel)
  if (!supported && !REGISTERED_PROVIDER_IDS.has(channel)) return probeFail('未知渠道，无法执行出口探测')

  try {
    const accountId = typeof req.accountId === 'string' ? req.accountId.trim() : ''
    const target = probeTarget(deps)
    const poolAccountProxy = supported ? readPoolProxyForChannel(pool, channel, accountId) : undefined
    const effective = supported ? resolveChannelRoute(channel, accountId, target, { poolAccountProxy }) : undefined
    // 国内与未改造渠道也必须走 channelFetch（强制 direct 的隔离 Agent），绝不退回可能读取 NODE_USE_ENV_PROXY 的全局 fetch
    const fetcher = deps.fetcher ?? getChannelFetcher(channel, accountId, supported ? { poolAccountProxy } : {})
    return await runNetworkExitProbe(channel, accountId, target, effective, fetcher)
  } catch {
    return probeFail('无法解析当前出口设置，请检查渠道代理配置', 'probe-network-error')
  }
}

export { closeAllChannelTransports }
