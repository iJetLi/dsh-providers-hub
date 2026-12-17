/**
 * MiniMax 每日签到（`signin/status` 与 `signin/claim`）的官方客户端签名请求构造。
 *
 * ## 背景（2026-12-16 真机取证）
 *
 * `minimax-credits.ts` 的签到请求原先只带 `Authorization: Bearer` 与 `timezone_id`
 * query，没有任何官方客户端设备参数或签名头。2026-12-16 对两个中国版账号实测：
 * 这种裸 `POST signin/claim` 返回 HTTP 200、`claim_result: 1`、`points: 400`，
 * 响应内的 `panel.days[is_today].status = 3`，但**积分从未落账** ——
 * `signin/status` 仍显示今天 `status = 2`（可领），`credit/details` 不出现新积分包，
 * 余额不增长；再次裸请求仍返回 `claim_result: 1` 并换一个新的 `claim_id`。
 *
 * 换成官方 CLI `@minimax-ai/code@0.8.8` 的请求形态后，同样两个账号立即真正到账
 * （新增 400.00 积分包，到期 30 天后零点；`signin/status` 变为已领；再次请求返回
 * `claim_result: 2` 幂等）。因此签到两个端点必须发官方形态的请求。
 *
 * ## 算法（逐字对应官方 CLI 0.8.8 bundle 的 `bQe()`）
 *
 * - query：`device_platform=web&biz_id=3&app_id=3001&version_code=22201&is_desktop=1
 *   &desktop_version=0.8.8&unix=<nowMs>&timezone_offset=<秒>&sys_language=zh|en
 *   &lang=zh|en&device_id=0&os_name=<process.platform>&browser_name=mcode
 *   &user_id=<real_user_id 优先，缺失回退 user_id>&client=mcode`
 * - `yy`：`md5(encodeURIComponent(pathname + search) + '_' + '{}' + md5(String(nowMs)) + 'ooui')`
 * - `x-timestamp`：`String(Math.floor(nowMs / 1000))`
 * - `x-signature`：`md5(String(Math.floor(nowMs / 1000)) + 'I*7Cf%WZ#S&%1RlZJ&C2' + rawBody)`
 *
 * ⚠️ `nowMs` 同时用于 `unix`、`x-timestamp` 与 `yy`，必须来自同一次取值。
 * ⚠️ `yy` 里固定使用 `"{}"`；`x-signature` 使用请求体原文（POST 为 `"{}"`，GET 为 `""`）。
 * ⚠️ 官方 CLI 不发送 `timezone_id`；这里保留它（放在 query 末尾），既兼容既有测试与
 *    `resolveMinimaxTimezoneId()`，也经 2026-12-16 真机验证：官方 query + `timezone_id`
 *    的签名请求在已领账号上返回 `claim_result: 2`，服务端接受。
 *
 * ⚠️ **`user_id` 语义（2026-12-17 审计跟进）**：官方 `bQe()` 取的是
 *    `userInfo.realUserID`，而不是 `userID`。凭据里的 `user_id` 是 `userID`
 *    （同账号去重判据，不能改语义），故另存 `real_user_id` 并在签到时优先使用；
 *    存量凭据只有 `user_id` 时回退它（真机已证明服务端接受）。两者都缺失时
 *    **拒绝构造请求**（fail-closed），绝不回退到裸 Bearer 的「假成功」形态。
 */

import { createHash } from 'node:crypto'
import type { MinimaxCredential } from './minimax.js'
import type { MinimaxProduct } from './minimax-product.js'

/** 上游对「该账号当前不可领取每日签到积分」的业务码（HTTP 200 + `base_resp.status_code`）。 */
export const MINIMAX_CHECKIN_UNAVAILABLE_CODE = 1406010471

/** 与官方 CLI 0.8.8 对齐的 `desktop_version`；服务端用它参与 `yy` 签名校验。 */
export const MINIMAX_SIGNIN_DESKTOP_VERSION = '0.8.8'

/** 官方 `x-signature` 计算式里固定拼接的盐。 */
const MINIMAX_SIGNIN_SIGNATURE_SALT = 'I*7Cf%WZ#S&%1RlZJ&C2'

/** 凭据缺少 `user_id` / `real_user_id` 时的可操作错误文案（签到签名必需）。 */
export const MINIMAX_SIGNIN_USER_ID_MISSING_MESSAGE =
  '凭据缺少 user_id / real_user_id（官方签到签名必需）：请重启插件让启动自愈补写身份，或重新登录该账号'

/** 构造官方形态请求所需的可变输入（测试可注入固定时间与时区）。 */
export interface MinimaxSignedSigninOptions {
  /** IANA 时区名；默认取本机 `Intl` 时区（与 `resolveMinimaxTimezoneId` 同口径）。 */
  timezoneId?: string
  /** 毫秒时间戳；默认 `Date.now()`。 */
  nowMs?: number
  /**
   * `timezone_offset` 的秒数（东八区为 `28800`）。
   *
   * 默认由 `nowMs` 在本机时区下算出（`-getTimezoneOffset() * 60`）；测试可显式注入，
   * 避免期望值依赖运行机器的 `TZ`（UTC 机器上符号翻转变异会逃过守卫）。
   */
  timezoneOffsetSeconds?: number
}

/** 官方形态的签到请求。 */
export interface MinimaxSignedSigninRequest {
  url: string
  headers: Headers
  body?: string
}

function md5Hex(text: string): string {
  return createHash('md5').update(text).digest('hex')
}

function resolveTimezoneId(): string {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    return typeof zone === 'string' && zone.trim().length > 0 ? zone.trim() : 'UTC'
  } catch {
    return 'UTC'
  }
}

/**
 * 构造官方形态的签到请求（`signin/status` 或 `signin/claim`）。
 *
 * @param product 产品配置（决定主机、区域与语言）
 * @param credential 已解析的凭据（`access_token` 与 `real_user_id` / `user_id`）
 * @param pathName 端点路径（`/minimax-cloud/api/v1/signin/status` 或 `.../claim`）
 * @param method HTTP 方法
 * @param body 请求体原文；POST 传 `'{}'`，GET 不传
 * @param options 可选：固定时区与时间戳
 */
export function buildMinimaxSignedSigninRequest(
  product: MinimaxProduct,
  credential: MinimaxCredential,
  pathName: string,
  method: string,
  body?: string,
  options: MinimaxSignedSigninOptions = {},
): MinimaxSignedSigninRequest {
  const nowMs = options.nowMs ?? Date.now()
  const timezoneId = options.timezoneId ?? resolveTimezoneId()
  const region = product.id === 'minimaxintl' || product.region === 'en' ? 'en' : 'cn'
  const lang = region === 'cn' ? 'zh' : 'en'
  // ⚠️ 官方 `bQe()` 取 `realUserID`；存量凭据只有 `userID`（`user_id`）时回退它。
  const realUserId = typeof credential.real_user_id === 'string' ? credential.real_user_id.trim() : ''
  const fallbackUserId = typeof credential.user_id === 'string' ? credential.user_id.trim() : ''
  const userId = realUserId !== '' ? realUserId : fallbackUserId
  if (userId === '') throw new Error(MINIMAX_SIGNIN_USER_ID_MISSING_MESSAGE)
  const timezoneOffsetSeconds = options.timezoneOffsetSeconds
    ?? -new Date(nowMs).getTimezoneOffset() * 60

  const url = new URL(`${product.apiHost}${pathName}`)
  url.search = new URLSearchParams({
    device_platform: 'web',
    biz_id: '3',
    app_id: '3001',
    version_code: '22201',
    is_desktop: '1',
    desktop_version: MINIMAX_SIGNIN_DESKTOP_VERSION,
    unix: String(nowMs),
    timezone_offset: String(timezoneOffsetSeconds),
    sys_language: lang,
    lang,
    device_id: '0',
    os_name: process.platform,
    browser_name: 'mcode',
    user_id: userId,
    client: 'mcode',
    timezone_id: timezoneId,
  }).toString()

  const rawBody = body ?? ''
  const yyBody = body ?? '{}'
  const timestampSec = Math.floor(nowMs / 1000)
  const signedPath = `${url.pathname}${url.search}`

  const headers = new Headers()
  headers.set('Accept', 'application/json')
  headers.set('Content-Type', 'application/json')
  headers.set('User-Agent', 'MiniMaxCode')
  headers.set('Authorization', `Bearer ${credential.access_token}`)
  headers.set('yy', md5Hex(`${encodeURIComponent(signedPath)}_${yyBody}${md5Hex(String(nowMs))}ooui`))
  headers.set('x-timestamp', String(timestampSec))
  headers.set('x-signature', md5Hex(`${timestampSec}${MINIMAX_SIGNIN_SIGNATURE_SALT}${rawBody}`))

  return {
    url: url.toString(),
    headers,
    ...(body === undefined ? {} : { body }),
  }
}
