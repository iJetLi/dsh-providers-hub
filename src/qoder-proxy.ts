/**
 * Qoder 链路的**代理感知 fetcher**（真实报障 2026-10-21）。
 *
 * ## 缺陷背景
 *
 * Qoder **国际版**（`openapi.qoder.sh`）在本机被 SNI 阻断：DNS 正常、TCP 443
 * 握手正常，但 **TLS ClientHello 被丢**（典型 GFW 行为）。实测两个真实账号：
 *
 * - 余额端点 `GET /sash/api/v2/me/usage` ⇒ 10.7–11.3s 后 `UND_ERR_CONNECT_TIMEOUT`
 * - 推理通道 `/api/v1/agent_chat_generation` ⇒ 同样 10.7s `TRANSPORT: fetch failed`
 *
 * ⇒ 整个渠道**没有实际推理能力**。而**中国版**（`openapi.qoder.com.cn`）完全
 * 正常（余额 160ms、推理 434ms）。
 *
 * 在本模块之前，Qoder 是本插件里**唯一**有墙外端点却没有 per-账号代理入口的
 * 渠道（opencode 有 `opencodeProxy`、Gemini 有 `geminiProxy`）—— 用户唯一出路
 * 是在启动 DSH 前导出 `HTTPS_PROXY`，而那会**让所有渠道一起走代理**，
 * 包括本来直连只要 160ms 的中国版。
 *
 * ## 为什么复用 `opencode-proxy.ts` 的 `proxyFetch` 而不是自己写
 *
 * 与 Gemini 那份同因（缺陷 IKK4BY 实测）：外部 undici 的 Dispatcher 塞进
 * **内置** fetch 的 `RequestInit.dispatcher` 会在 Node 22/24 上**恒抛**
 * `UND_ERR_INVALID_ARG`（两个 undici 版本的 handler 契约不同源）。故凡要传
 * dispatcher 的请求**必须**走 `proxyFetch`（它内部用**同源**的 undici fetch）。
 * 同一份实现已在 opencode / Gemini 用着，**不**写第三份。
 *
 * ## 与 Gemini 那份的三点差异（不要照抄）
 *
 * ① **不导出 `normalizeProxy`**：Qoder 的调用点（`qoder-rpc.ts`）直接从
 *   `opencode.js` 取 —— Gemini 那份转导出是为了让 `gemini-rpc.ts` 少一个 import，
 *   照抄只会多一条无意义的转发。
 * ② **空账号 id 的语义**：Gemini 传空 id 时**刻意直连**（探测路径拿不到 id）。
 *   Qoder 另有一条「**登录时还没有账号**」的路径（见 `types.ts` 的
 *   `geminiProxy` 注释所记的死锁），故本模块额外提供
 *   {@link QODER_PENDING_PROXY_KEY} 作为「占位账号」的键，让登录也能走代理。
 * ③ 本模块**不做** `networkBlockedHint` —— 那是 `qoder-credits.ts` 的
 *   `fetchQoderBalanceDetailed` 与 `qoder-adapter.ts` 的传输层各自的事，
 *   本文件只负责「按账号选出口」这一件事。
 */

import { asProxyText } from './account-pool.js'
import { getChannelFetcher } from './channel-http-client.js'
import { DIRECT_PROXY_SENTINEL } from './network-config.js'
import { normalizeProxy } from './opencode.js'

/** 「还没有账号 id」时用的代理键（登录流程专用）。 */
export const QODER_PENDING_PROXY_KEY = '__qoder_pending__'

/** 按**账号 id** 取该账号的代理串（读账号池字段；未配置时为空串 = 继承渠道默认）。 */
export type QoderProxyLookup = (accountId: string) => string

/** 按账号取 fetcher 的工厂（各调用点在**用到那一刻**解析，不预先缓存）。 */
export type QoderFetcherResolver = (accountId: string, channel?: 'qoder' | 'qodercn') => typeof fetch

/**
 * 造「按账号取 fetcher」的解析器。
 * 统一走 {@link getChannelFetcher}，严格遵循三层优先级：
 * 账号级（含 pending 预置与 `'direct'`） > 渠道级（`channels.qoder/qodercn.proxy`） > 全局默认。
 */
export function createQoderFetcherResolver(
  lookup: QoderProxyLookup,
  channel: 'qoder' | 'qodercn' = 'qoder',
): QoderFetcherResolver {
  return (accountId: string): typeof fetch => {
    const key = accountId === '' ? QODER_PENDING_PROXY_KEY : accountId
    const raw = asProxyText(lookup(key)).trim()
    if (raw.length > 0 && raw.toLowerCase() !== DIRECT_PROXY_SENTINEL) {
      const normalized = normalizeProxy(raw)
      if (!normalized.ok) {
        throw new Error(`${channel}: 账号 ${accountId === '' ? key : accountId} 的代理地址无效 — ${normalized.reason}`)
      }
    }
    const effectiveLookup = accountId === '' ? () => raw : lookup
    return getChannelFetcher(channel, key, {
      poolAccountProxy: raw,
      lookupAccountProxy: effectiveLookup,
    })
  }
}

let qoderPoolRef: QoderProxyPoolLike | undefined

/** 解析器只需池子的「按账号读代理」与可选「按 provider 列表」（区分 qoder / qodercn）。 */
export interface QoderProxyPoolLike {
  qoderProxyFor(accountId: string): string
  listAccountsByProvider?(provider: string): ReadonlyArray<{ id: string }>
}

/** 由 `apply()` 在池子就绪后注入（未注入 / 传 `undefined` 时仍走渠道级 / 全局配置）。 */
export function setQoderProxyPool(pool: QoderProxyPoolLike | undefined): void {
  qoderPoolRef = pool
}

function channelForQoderAccount(accountId: string): 'qoder' | 'qodercn' {
  if (accountId !== '' && qoderPoolRef?.listAccountsByProvider?.('qodercn')?.some((entry) => entry.id === accountId) === true) {
    return 'qodercn'
  }
  return 'qoder'
}

/**
 * Qoder 共用 fetcher 解析器：国际版 `qoder` 按三层代理路由；中国版 `qodercn` 走固定直连的隔离连接池（不读 `NODE_USE_ENV_PROXY`）。
 */
export const qoderFetchForAccount: QoderFetcherResolver = (
  accountId: string,
  explicitChannel?: 'qoder' | 'qodercn',
): typeof fetch => {
  const channel = explicitChannel ?? channelForQoderAccount(accountId)
  if (channel === 'qodercn') {
    return getChannelFetcher('qodercn', accountId)
  }
  const resolver = createQoderFetcherResolver(
    (id) => (qoderPoolRef === undefined ? '' : qoderPoolRef.qoderProxyFor(id)),
    'qoder',
  )
  return resolver(accountId)
}
