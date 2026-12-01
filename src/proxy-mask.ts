/**
 * 代理 URL 的**脱敏**（全仓唯一一份）。
 *
 * ## 为什么单独一个中立模块
 *
 * 它的两个消费侧在依赖图上**方向相反**：
 *
 * - `src/opencode.ts`（provider 实现）—— 造 `NormalizedProxy.label` 时用；
 * - `src/account-pool.ts`（底层池）—— 写「代理已更新」日志时用。
 *
 * 池**不能** import provider 实现（那会让底层依赖上层，并可能成环），
 * 而复制一份到池里就正是本仓库的红线「**同一语义两套判据**」
 * （2026-10-25 审计 A2-02 实测：四家 `set*Proxy` 都明文打印代理口令，
 * 而 `opencode.ts` 里**早就**有脱敏实现 —— 池拿不到它，于是各打各的）。
 *
 * ⇒ 判据住在这个**双方都能依赖**的中立文件里，两侧都只 import 它。
 *
 * ## ⚠️ 只做一件事：把 userinfo 里的口令换成 `***`
 *
 * 保留 scheme、用户名、host、port（排查时全靠这些信息），只吃掉 `:` 与 `@`
 * 之间的口令。**不做** `new URL()` 解析：那个 API 会把显式默认端口抹掉
 * （`new URL('https://h:443').port === ''`），也会对非法输入整体抛错 ——
 * 而本函数的调用点常在**错误路径**上（要展示「你填的这个地址有问题」），
 * 那里更不能因为「地址本身不合法」而再抛一次。
 */
export function maskProxyPassword(url: string): string {
  /**
   * ⚠️ **不能锚定 `^`**（2026-10-31 加固）且覆盖三种常见凭据形态：
   * 1. 带 scheme 的 `scheme://user:pass@host`（pass 内部允许含 `@`，用 `(?!\w+:\/\/)` 防跨段吞字）；
   * 2. 带 scheme 的纯 token userinfo（如 `http://secretToken@host:1`）；
   * 3. 缺 scheme 的 `user:pass@host:port`（`normalizeProxy` 允许缺 scheme 时自动补 `http://`，
   *    报错日志或脏输入里若不含 `scheme://` 也必须遮住冒号后的口令，且不误伤无冒号的邮箱 `a@b.com`）。
   */
  return url
    .replace(/(\w+:\/\/[^:@/]+):(?:(?!\w+:\/\/)[^/])*@/g, '$1:***@')
    .replace(/(\w+:\/\/)[^:@/\s]+@/g, '$1***@')
    .replace(/(^|[\s（(\['"])([^:@/\s（(\['"]+):(?:(?!\w+:\/\/)[^/\s])+@/g, '$1$2:***@')
}

/** 面板与出口探测只显示规范化 URL 的目的地，认证信息整体移除。 */
export function safeProxyDestinationLabel(normalizedUrl: string): string {
  return normalizedUrl.replace(/^([a-z0-9+.-]+:\/\/)[^/]*@/i, '$1')
}
