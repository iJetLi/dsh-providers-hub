/**
 * Gemini 链路的**代理感知 fetcher**（Gitee issue IKLTZ2）。
 *
 * ## 缺陷背景
 *
 * Gemini（Cloud Code Assist）是本插件里**少数必须过墙**的渠道：令牌端点
 * （`oauth2.googleapis.com/token`）、userinfo、Cloud Code 的 `loadCodeAssist` /
 * `retrieveQuotaSummary` 与推理端点（`cloudcode-pa.googleapis.com`）全部在墙外。
 * 而本插件此前全链路用**裸 `fetch`**（Node 内置 undici），插件内**没有任何代理入口**：
 *
 * - undici **不读** Windows WinINET 系统代理（浏览器读，所以浏览器能打开授权页）；
 * - undici **不读** `HTTP(S)_PROXY`，除非额外开启 `NODE_USE_ENV_PROXY`（Node 22.21+/24+）。
 *
 * ⇒ 症状与 `gemini-oauth.ts` 文件头第 1 条注释（「浏览器显示授权成功，但面板里账号
 * 一直不出现」）**逐字同形**，极易被误判成 `client_secret` / `redirect_uri` 问题。
 *
 * ## 为什么复用 `opencode-proxy.ts` 的 `proxyFetch` 而不是自己写
 *
 * 缺陷 IKK4BY 已实测：外部 undici 的 Dispatcher 塞进**内置** fetch 的
 * `RequestInit.dispatcher` 会在 Node 22/24 上**恒抛** `UND_ERR_INVALID_ARG`
 * （两个 undici 版本的 handler 契约不同源）。故凡要传 dispatcher 的请求
 * **必须**走 `proxyFetch`（它内部用**同源**的 undici fetch）。这与 opencode
 * 是同一份实现，故直接复用，**不**写第二份。
 *
 * ## 作用域：**仅 Gemini**，不动全局 dispatcher
 *
 * opencode2dsh 的 R1 教训：两个插件抢全局槽位会互相短路整个路由层。
 * 宿主 DSH 启动器（`@deepseek-ai/dsh-http-proxy`）已在第一个插件加载前装过全局
 * dispatcher，用户导出 `HTTPS_PROXY` 时**裸 fetch 本来就被代理覆盖** —— 本模块
 * 补的是**宿主管不到的那一格**：只有环境变量、没有插件内出口时的 per-账号配置。
 */

import { asProxyText } from './account-pool.js'
import { getChannelFetcher } from './channel-http-client.js'
import { DIRECT_PROXY_SENTINEL } from './network-config.js'
import { networkBlockedHint } from './network-hint.js'
import { normalizeProxy } from './opencode.js'

export { normalizeProxy }

/**
 * 按**账号 id** 取该账号的代理串（读账号池字段；未配置时为空串 = 继承渠道默认）。
 */
export type GeminiProxyLookup = (accountId: string) => string

/**
 * 按账号取 fetcher 的工厂（各调用点在**用到那一刻**解析，不预先缓存）。
 */
export type GeminiFetcherResolver = (accountId: string) => typeof fetch

/**
 * 造「按账号取 fetcher」的解析器。
 * 统一委托给 {@link getChannelFetcher}('gemini', accountId)，遵循：
 *   账号级（支持 `'direct'` 强制直连） > 渠道级（`channels.gemini.proxy` / `C2A_PROXY_GEMINI`） > 全局默认。
 */
export function createGeminiFetcherResolver(
  lookup: GeminiProxyLookup,
): GeminiFetcherResolver {
  return (accountId: string): typeof fetch => {
    const accountProxy = accountId === '' ? '' : asProxyText(lookup(accountId)).trim()
    if (accountProxy.length > 0 && accountProxy.toLowerCase() !== DIRECT_PROXY_SENTINEL) {
      const normalized = normalizeProxy(accountProxy)
      if (!normalized.ok) {
        throw new Error(`gemini: 账号 ${accountId} 的代理地址无效 — ${normalized.reason}`)
      }
    }
    return getChannelFetcher('gemini', accountId, {
      poolAccountProxy: accountProxy,
      lookupAccountProxy: lookup,
    })
  }
}

let geminiPoolRef: GeminiProxyPoolLike | undefined

/** 解析器只需池子的「按账号读代理」这一个方法（结构化类型，便于单测注入）。 */
export interface GeminiProxyPoolLike {
  geminiProxyFor(accountId: string): string
}

/** 由 `apply()` 在池子就绪后注入（未注入 / 传 `undefined` 时仍走渠道级 / 全局配置）。 */
export function setGeminiProxyPool(pool: GeminiProxyPoolLike | undefined): void {
  geminiPoolRef = pool
}

/**
 * 进程内共用的 Gemini fetcher 解析器（认证 / 续期 / 配额 / 项目 / 推理共用同一入口）。
 */
export const geminiFetchForAccount: GeminiFetcherResolver = createGeminiFetcherResolver(
  (accountId) => (geminiPoolRef === undefined ? '' : geminiPoolRef.geminiProxyFor(accountId)),
)

/**
 * 登录专用的 Gemini fetcher 解析器。
 * 严格遵循三层优先级：账号级 → 渠道级（`channels.gemini.proxy` / `C2A_PROXY_GEMINI`）→ 全局默认，
 * **不再借用池内其它已登录账号的代理**。
 */
export const geminiLoginFetchForAccount: GeminiFetcherResolver = geminiFetchForAccount

export const GEMINI_LOGIN_NETWORK_FALLBACK =
  '[channel=gemini] 连不上 Google（未配置可用的 Gemini 代理或代理不可达）。'
  + 'Gemini 全部端点都在墙外，插件进程不走系统代理，也不读全局 HTTP_PROXY / HTTPS_PROXY。'
  + '解决办法：①在 /data/network.yaml 中配置 channels.gemini.proxy（推荐，修改后重启容器生效），'
  + '或在环境变量配置 C2A_PROXY_GEMINI（修改 Compose env 需 docker compose up -d 重建）；'
  + '②若账号已在面板存在，可在账号卡片的「代理」按钮配置独立出口。'
  + '⚠️ 浏览器能打开授权页是因为浏览器读系统代理 —— 插件进程不读，这不是同一个通道。'

/** `true` = 这是个**没有可用错误码**的网络层失败（用于挑兜底文案）。 */
export function isBareFetchFailure(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error)
  if (!/fetch failed/i.test(text)) return false
  // 有 cause 且 cause 带 code ⇒ 交给 `geminiNetworkHint` 的码表（那份更有信息量）
  const cause = error instanceof Error ? (error as { cause?: unknown }).cause : undefined
  const code = typeof cause === 'object' && cause !== null
    ? (cause as { code?: unknown }).code
    : undefined
  return typeof code !== 'string' || code.length === 0
}

export function geminiNetworkHint(error: unknown, aborted: boolean): string | undefined {
  // 判据与码表在 `network-hint.ts`（全仓唯一一份）—— 这里只负责 Gemini 专属的出路文案。
  // 曾经的重复实现见 git 历史：同一码表在 `refresh.ts` / 此处各有一份，改一处漏一处。
  return networkBlockedHint({
    error,
    aborted,
    subject: 'Google',
    /**
     * ⚠️⚠️ **文案的每一条都必须是「此刻真的能做」的动作**（2026-11-26，issue #170 审计 P2）。
     *
     * 原来的第一出路写的是「账号卡片上的『代理』按钮」—— **那是假出路**：
     * `failLogin` 在记录终态的同时**会把占位账号删掉**（不留幽灵账号），
     * 所以用户读到这句话时**那张卡片已经不存在了**，找不到按钮。
     *
     * ⇒ 现在的顺序是「先有一个能配代理的地方，再谈这个新账号」：
     *   ① 给**任一已登录的 Gemini 账号**配代理（登录专用回落会借它 —— 见
     *      `geminiLoginFetchForAccount`）→ 然后重试；
     *   ② 一个 Gemini 账号都没有 / 不想借 ⇒ 启动 DSH 前导出 `HTTPS_PROXY`
     *      （宿主内置 fetch 在 Node 24+ 支持 `NODE_USE_ENV_PROXY`）。
     */
    remedy: 'Gemini 全部端点都在墙外，插件进程不走系统代理（也不读全局 HTTP_PROXY / HTTPS_PROXY）。'
      + '请配置可用的 Gemini 代理：①在 /data/network.yaml 设置 channels.gemini.proxy（推荐，重启容器生效）'
      + '或在环境变量设 C2A_PROXY_GEMINI（修改后需 docker compose up -d 重建）；'
      + '②已登录账号也可在账号卡片点击「代理」单独配置（若需忽略渠道代理则填 direct）。'
      + '⚠️ 浏览器能打开授权页是因为浏览器读系统代理 —— 插件进程不读，这不是同一个通道。',
  })
}
