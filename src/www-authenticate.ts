/**
 * 从 `WWW-Authenticate` 响应头里读取凭据失效的**服务端说明**。
 *
 * ## 为什么需要它
 *
 * CodeBuddy 的网关（APISIX）在会话被撤销时，响应是 **HTML 401 错误页**
 *（不是 JSON），真正的原因只在响应头里：
 *
 * ```
 * WWW-Authenticate: Bearer realm="copilot", error="invalid_token",
 *                  error_description="Session has been revoked, please login again"
 * ```
 *
 * 只报「凭据已失效（HTTP 401），请重新登录」会丢掉「**会话已撤销**」这条关键
 * 信息（用户会误以为是登录过期，反复刷新/重试）。本模块把该头的解析收在一处，
 * `buddy-compensation.ts` 与 `credits.ts` 各自的 `describeNonJsonResponse`
 * 共用同一份实现 —— 两处各写一份解析必然漂移。
 *
 * ## 解析纪律
 *
 * 按 RFC 7235 的 auth-param 逐段扫描，**不用宽正则**（宽正则容易把整个头甚至
 * 逗号后面的参数一起吞进值里）：
 * - 属性名大小写不敏感（`Error_Description` 也认）；
 * - 值可带引号（引号内允许逗号与反斜杠转义），也可不带引号；
 * - 头缺失 / 没有该参数 / 值为空 ⇒ `undefined`。
 *
 * 响应头名的大小写不敏感由 `Headers.get` 负责。
 */

/** 从 `WWW-Authenticate` 取 `error_description`（去引号）；取不到返回 `undefined`。 */
export function readWwwAuthenticateErrorDescription(headers?: Headers): string | undefined {
  const header = headers?.get('WWW-Authenticate')
  if (header === undefined || header === null || header.length === 0) return undefined
  return readAuthParam(header, 'error_description')
}

/**
 * 把「凭据已失效」的状态码与响应头整理成可读原因。
 *
 * - 401 / 403 默认就是凭据问题（网关的 HTML 错误页也走这里）；
 * - 读得到 `error_description` 就**附上上游原文**（排障唯一线索），并在
 *   描述表明 revoked 时补一句「会话已撤销」—— 那是「过期」与「被撤销」的区别。
 */
export function describeCredentialFailure(status: number, headers?: Headers): string {
  const description = readWwwAuthenticateErrorDescription(headers)
  if (description === undefined) {
    return `凭据已失效（HTTP ${status}），请重新登录该账号`
  }
  if (/revok/i.test(description)) {
    return `凭据已失效（HTTP ${status}，会话已撤销，请重新登录该账号）；服务端说明：${description}`
  }
  return `凭据已失效（HTTP ${status}），请重新登录该账号；服务端说明：${description}`
}

/** HTTP 头里的空白（RFC 7230 的 OWS，外加行折叠字符）。 */
function isAuthWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n'
}

/**
 * 在 auth 参数串里按**字面**查找一个参数值。
 *
 * 逐字符扫描而不是 split(',')：引号内的逗号是值的一部分
 *（`error_description="Session has been revoked, please login again"`）。
 */
function readAuthParam(header: string, name: string): string | undefined {
  const target = name.toLowerCase()
  let index = 0
  while (index < header.length) {
    // 跳过分隔符（逗号 / 空白）
    while (index < header.length && (header[index] === ',' || isAuthWhitespace(header[index]!))) index++
    if (index >= header.length) break
    // 读参数名：到 '='、',' 或空白为止
    const nameStart = index
    while (
      index < header.length
      && header[index] !== '='
      && header[index] !== ','
      && !isAuthWhitespace(header[index]!)
    ) index++
    const key = header.slice(nameStart, index)
    if (key.length === 0) {
      index++
      continue
    }
    // 跳过空白后必须紧跟 '='；"Bearer" 这种 scheme token 没有 '=' ⇒ 原样跳过
    while (index < header.length && isAuthWhitespace(header[index]!)) index++
    if (header[index] !== '=') continue
    index++
    while (index < header.length && isAuthWhitespace(header[index]!)) index++
    let value = ''
    if (header[index] === '"') {
      index++
      while (index < header.length) {
        const ch = header[index]!
        if (ch === '\\' && index + 1 < header.length) {
          value += header[index + 1]!
          index += 2
          continue
        }
        if (ch === '"') {
          index++
          break
        }
        value += ch
        index++
      }
    } else {
      // 不带引号：读到下一个逗号为止（HTTP token 本来就允许分号等字符）
      const valueStart = index
      while (index < header.length && header[index] !== ',') index++
      value = header.slice(valueStart, index).trim()
    }
    if (key.toLowerCase() === target) {
      const trimmed = value.trim()
      return trimmed.length > 0 ? trimmed : undefined
    }
  }
  return undefined
}
