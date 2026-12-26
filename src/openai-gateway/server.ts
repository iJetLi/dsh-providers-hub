import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { GenerateOptions, LlmModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import { loadOrCreateApiKey, type ApiKeySource } from './auth.js'
import { gatewayHttpUrl, isLoopbackHost, resolveGatewayConfig, type OpenAiGatewayConfig } from './config.js'
import { markGatewayChannel } from './channel.js'
import { toGenerateOptions, OpenAiGatewayError, parseModelRoute, normalizeReasoningEffort, normalizeMaxTokens, type OpenAiChatRequest, type ReasoningEffortNotice } from './messages.js'
import type { AttachmentBridge, ImageLimits } from './images.js'
import { applyGatewayContextWindows, collectGatewayCatalogSnapshot, toGatewayModelIds, toOpenAiModels } from './models.js'
import { effortResolutions } from './effort-view.js'
import { CANONICAL_REASONING_EFFORTS } from '../reasoning-ladder.js'
import { findCaseInsensitiveSuggestion, looksLikeMissingModel, upstreamStatusOrFallback } from './model-errors.js'
import { resolveGatewayModelId } from './model-id.js'
import {
  collectResponsesResult,
  responsesMaxOutputTokens,
  responsesReasoningEffort,
  toResponsesGenerateOptions,
  toResponsesSse,
  type OpenAiResponsesRequest,
} from './responses.js'
import { collectOpenAiCompletion, failureToOpenAiError, toOpenAiSse } from './stream.js'

// 魔搭的限流、无服务商等错误常发生于首帧前。若已发送 SSE 200，
// 只解析 choices 的客户端会把错误当成空回答。两个入口共用同一迭代器，
// 只预读一帧，后续错误仍交给各自的流式协议处理。
export async function primeModelscopeStream(stream: AsyncIterable<StreamChunk>): Promise<AsyncIterable<StreamChunk>> {
  const iterator = stream[Symbol.asyncIterator]()
  const first = await iterator.next()
  if (first.done) throw new OpenAiGatewayError('modelscope: 上游没有返回数据', 502, 'server_error', 'empty_response')
  const chunk = first.value
  if (chunk.type === 'finish' && (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted')) {
    await iterator.return?.()
    const { message, status, code } = chunk.reason.failure
    // 上游 status 不能直接当网关 HTTP 状态：200/110 这类非错误码会造出
    // 「HTTP 200 + error body」，非法值也不该透出。统一走 400–599 归一，
    // 之外的退 502。401/403 在这里是**魔搭凭据失效**（网关自己的 key 已验过），
    // 原样返回会被客户端误读成「网关 API Key 无效」、引导用户去改错的配置，
    // 故归为 502（server_error）—— 与 5xx 一样属可重试的上游失败。
    const normalized = upstreamStatusOrFallback(status)
    const httpStatus = normalized === 401 || normalized === 403 ? 502 : normalized
    throw new OpenAiGatewayError(message, httpStatus, 'server_error', code)
  }
  return (async function* () {
    try {
      yield chunk
      for (;;) {
        const next = await iterator.next()
        if (next.done) return
        yield next.value
      }
    } finally {
      await iterator.return?.()
    }
  })()
}

export interface GatewayLogger {
  info(message: string): void
  warn(message: string): void
  error(message: string): void
}

export interface LlmRuntimeLike {
  listProviders(): readonly { id: string }[]
  listModels(provider: string): Promise<readonly LlmModelInfo[]>
  resolveModelInfo(provider: string, model: string, signal?: AbortSignal): Promise<unknown>
  stream(options: GenerateOptions): AsyncIterable<StreamChunk>
}

export interface OpenAiGatewayOptions {
  ctx?: Context
  llm: LlmRuntimeLike
  /**
   * 附件服务桥接（`ctx.attachments.saveImage`）。
   *
   * 缺失时收到图片会明确回「未装载附件服务」而不是静默丢图 —— 静默丢弃会让用户
   * 以为模型看到了图，而答案其实是基于文本生成的。
   */
  attachments?: AttachmentBridge
  /** 图片限制；缺省用 `images.ts` 里附件服务的实测默认值。 */
  imageLimits?: ImageLimits
  /**
   * 请求体上限（字节）；缺省 {@link BODY_LIMIT}。
   *
   * 存在的唯一理由是**可测**：默认上限是 300 MiB，真发一个超限请求既慢又吃内存，
   * 而「超限时客户端拿到的是 413 而不是连接重置」（Issue IKKUBJ）这条回归用例
   * 必须有真实 HTTP 往返才立得住。它不是面向用户的配置项，插件调用方不传。
   */
  maxBodyBytes?: number
  /**
   * 请求体读取的总时长 deadline（毫秒）；缺省 {@link BODY_READ_DEADLINE_MS}。
   *
   * 存在的唯一理由是**可测**（评审 #194 第四版）：默认 30s，「超限但客户端不发完」
   * 的回归用例不可能真等 30s。它不是面向用户的配置项，插件调用方不传。
   */
  bodyReadDeadlineMs?: number
  sseKeepaliveIntervalMs?: number
  home?: string
  env?: NodeJS.ProcessEnv
  logger?: GatewayLogger
  /**
   * 「目录之外仍应参与大小写归一」的模型 ID，按渠道**惰性**读取。
   *
   * 语义见 `resolveGatewayModelId` 的同名参数：用户在设置页关掉的模型仍可被
   * 显式请求（网关不预检白名单），但它们必须在大小写归一里**算作存在** ——
   * 否则隐藏 `Foo`、目录里剩 `foo` 时，`demo/Foo` 会被悄悄改写成 `demo/foo`，
   * 用户拿到一个自己没指定的模型（这是在 PR #261 之前不存在的**行为回退**）。
   *
   * 缺省 = 不额外考虑黑名单项（显式请求照常发出）。插件接线的落点是
   * `src/openai-gateway/index.ts` 的 `createOpenAiGateway({ hiddenModelIds })`。
   */
  hiddenModelIds?: (provider: string) => ReadonlySet<string> | undefined
  /**
   * 「允许局域网访问」设置页开关（默认 `false`）。
   *
   * `true` 且 env 未显式给 `DSH_OPENAI_GATEWAY_HOST` 时绑定 `0.0.0.0`（全部
   * 网卡）——语义与安全边界见 `config.ts` 的 `ResolveGatewayConfigOptions`。
   */
  allowLan?: boolean
}

export interface OpenAiGateway {
  start(): Promise<void>
  /**
   * 关闭实例。
   *
   * @param options.drainActiveMs 允许**在途请求**跑完的窗口（毫秒）。
   *   - `0`（缺省）：立刻中断在途请求 —— **用户主动关网关**的语义（「我要它现在停」）；
   *   - `> 0`：先停接入、再等 `active` 排空到该上限，只有超时才 abort。
   *     **换绑/热重载**用它（见 {@link OpenAiGateway.detachListen} 的理由）。
   */
  close(options?: { drainActiveMs?: number }): Promise<void>
  /**
   * **只交出监听端口**，把在途请求留给后台排水（Gitee issue IKQODR 缺陷 2）。
   *
   * ## 为什么需要它
   *
   * `listen()` 的绑定地址在创建时定格，所以「允许局域网访问」翻转只能**重建实例**。
   * 而换绑原先是「先 `await close()`、再起新实例」⇒ 两者叠加出两个用户可见后果：
   *
   * 1. **在途流被当场砍断**（`close()` 第一行就 `abort()`，250ms 只够刷缓冲，
   *    实测一轮 6 帧的流只收到 3 帧就被 abort）；
   * 2. **空窗期下游全被拒**（实测换绑窗口内探测到 `ECONNREFUSED`）。
   *
   * 本方法把「交端口」与「关实例」拆开：
   * - `closeIdleConnections()`：清掉空闲 keep-alive（它们不承载在途响应，却会让
   *   close 回调等满 `keepAliveTimeout` 的 120s）；
   * - `close()`：**停止 accept、释放端口**（实测 Node 24：之后同端口可立即重新
   *   `listen()`，已建立的连接不受影响）；
   * - **不 abort**：在途响应继续跑，由后续 `close({ drainActiveMs })` 排水。
   *
   * ⇒ 换绑流程变成「旧实例 detachListen() → 新实例 start() 接管新连接 →
   *   旧实例后台排水」，**端口空窗期缩到近乎为零**，且不砍断在途请求。
   */
  detachListen(): void
  address(): { host: string; port: number }
  /**
   * 密钥来源（含本体与文件路径）。
   *
   * 刻意**只经由 `createOpenAiGateway()` 拿**（runtime 已持有实例），而不是
   * 另开一条读密钥的通道：多一个入口就多一处「读到的和网关在用的不是同一个」
   * 的可能，而那种偏差会表现为「设置页复制的 key 一律 401」。
   */
  apiKey: ApiKeySource
}

/**
 * 请求体上限。
 *
 * ⚠️ **必须容得下自家图片声明所能产生的请求体**（Issue IKKUBJ）。原先的 16 MiB
 * 与 `DEFAULT_IMAGE_LIMITS` 自相矛盾：那里允许一条消息带 200 MiB 图片（**原始**
 * 字节），而 JSON 里图片以 base64 承载、膨胀 4/3 ⇒ 光图片就是 266.7 MiB。结果是
 * 「单张图片 20 MiB」这句声明在真实链路上**永不可达** —— 实测连 12 MiB 的图片
 * 都已经在读到 body 这一步就被拒，压根走不到图片体积校验。
 *
 * 300 MiB = 200 MiB 图片的 base64 形态（266.7 MiB）+ 约 35 MiB 余量给文本与
 * tools。取值上限由 `DEFAULT_IMAGE_LIMITS` 反推，故**改图片声明时必须回来核对**
 * —— `tests/unit/openai-gateway-server.spec.ts` 有一条纯算术用例锁住这个关系。
 */
export const BODY_LIMIT = 300 * 1024 * 1024

export const SSE_KEEPALIVE_INTERVAL_MS = 15_000

/**
 * 请求体读取的**总时长** deadline（毫秒）。
 *
 * ## 为什么需要它（评审 #194 第四版补）
 *
 * 413 的写出被延迟到 `request` 的 `end` 之后（避免与对端 FIN 抢跑导致
 * `ECONNRESET`，见 {@link readJson} 里的说明）。但如果客户端**超限后始终不发完**，
 * 那就永远等不到 `end` —— 旧实现最长挂到 Node 默认 `requestTimeout`（300s）
 * 才静默断链；而更早的实现此时是**立刻**回 413。
 *
 * ⇒ 这里给「读取请求体」加一个总时长上限：
 * - **已超限 + deadline 到点** ⇒ reject 413（与读完时同形状，客户端能稳定收到
 *   `request_too_large`）；
 * - **未超限 + deadline 到点** ⇒ 什么都不做，交给 Node 自身的 `requestTimeout`
 *   （不在本函数里重复实现一套空闲/总时长超时）。
 *
 * 取 30s：正常本地完整请求体远小于此；超过者要么是极大负载（读 30s 也该够了），
 * 要么是对端已经卡住。它是兜底而不是性能策略，不阻塞任何正常路径。
 */
export const BODY_READ_DEADLINE_MS = 30_000

/**
 * `close()` 等待在途连接自行收尾的宽限窗口。
 *
 * ⚠️ 存在的理由（Issue #11 的根因）：`server.close()` 的回调**只在所有 socket
 * 都关掉之后**才触发，而 `controller.abort()` 只是让业务逻辑停止，**不会主动
 * 断连**。在途的 SSE 响应即使已经被 `end()`，对应的 socket 仍可能停在 keep-alive
 * 状态，要等 `keepAliveTimeout`（本网关设的是 120s）才被内核回收。
 *
 * 实测：翻「允许局域网访问」触发换绑时 `close()` 挂了 **121 秒**（= 120s + 1s），
 * 这期间网关已停、`running` 已是 `undefined`、且**一行日志都没有** —— 用户看到的
 * 就是「网关静默消失」，下游全部 connection refused。
 *
 * 取值：足够让刚被 abort 的流把已缓冲的帧刷给客户端（避免连接重置），又短到
 * 用户感知不到延迟。超时后由 `closeAllConnections()` 强制断开。
 *
 * ⚠️ **光有这个窗口不够**（2026-10-26 审计实测）：窗口期内若只是干等，它
 * **结构性 100% 失效** —— `= 0` 与 `= 250` 的客户端输出逐字节相同，每一次都
 * 走到强制断开。必须配合 {@link CLOSE_IDLE_POLL_MS} 的轮询才能真正「救下」
 * 正常收尾的连接。
 */
export const CLOSE_GRACE_MS = 250

/**
 * 宽限期内**轮询 `closeIdleConnections()`** 的间隔。
 *
 * ⚠️⚠️ 存在的理由（2026-10-26 审计打穿「宽限窗口」的实现）：
 *
 * `server.close()` 在返回前会**自己**调一次 `closeIdleConnections()`，但那一刻
 * 响应通常还在写（`response.end()` 发生在 `close()` 之后几毫秒）⇒ socket 不算
 * idle ⇒ **那一次调用无效**。此后上一版代码再也不调，只能干等到
 * {@link CLOSE_GRACE_MS} 超时 ⇒ 每一次带在途连接的 close 都强制断开。
 *
 * 实测证据（审计 V1/V2）：`CLOSE_GRACE_MS = 0` 与 `= 250` 两种配置下，客户端
 * 收到的**字节数逐字节相同**（4979527B）、`err = null`、`ended = true`
 * ⇒ 250ms 是**纯延迟**，注释里「绝大多数情况在这里就完事」「避免连接重置」
 * 两句都不成立。
 *
 * 加上轮询后（审计 V3 实证）：每 20ms 扫一次 ⇒ 流一收尾 socket 立刻被回收
 * ⇒ `close()` 回调 **1ms** 就触发，**根本走不到强制断开**。
 *
 * 取值 20ms：远小于宽限窗口（250ms）⇒ 窗口内能扫 12 次，足够覆盖「流收尾 →
 * socket 变 idle」的任意时刻；又不会让定时器本身成为可测的 CPU 开销。
 */
export const CLOSE_IDLE_POLL_MS = 20

/**
 * **换绑/热重载**时给在途请求的排水窗口（毫秒）。
 *
 * ⚠️ 存在的理由（Gitee issue IKQODR 缺陷 2）：原先 `close()` 第一行就
 * `controller.abort()`，250ms 宽限只够把已缓冲的帧刷出去，**不够任何一轮真实
 * 请求跑完**。实测：一轮 6 帧（每帧 100ms）的流，换绑时只收到 **3 帧**就被砍断，
 * 内容半截。
 *
 * 换绑与「用户主动关网关」是**两种不同语义**：
 * - 用户关网关：「我要它现在就停」⇒ 立刻中断是预期行为（`drainActiveMs: 0`）；
 * - 换绑/热重载：**用户没想中断任何请求**，只是改了监听地址 ⇒ 应当让在途请求
 *   跑完。而且因为端口已经交给新实例（`detachListen()`），让旧实例多活一会儿
 *   **没有任何用户可见成本** —— 它防的只是「一个已无人在读的请求永久占住实例」。
 *
 * 取值 10 分钟：外部 agent 一轮含多次工具调用、跑几十分钟很正常。这个值只决定
 * 「什么时候放弃等待并 abort」，不阻塞任何用户可见路径（新实例已接管）。
 */
export const CLOSE_DRAIN_ACTIVE_MS = 10 * 60 * 1000

/**
 * 强制断开之后，等底层确认关闭的**上限**。
 *
 * ⚠️ 存在的理由（对抗审计发现的 P1）：`close()` 对外承诺「一定在有限时间内
 * 返回」，而「强制断开后等回调」那一步若没有上限，一旦底层不触发回调
 * （被 patch 的 server、异常 socket 状态、或 fallback 到 `closeIdleConnections`
 * 时它对在途 socket 无效），`close()` 就**永不返回**。
 *
 * 后果比原 bug 更糟：`close()` 的调用方是收敛队列 ⇒ 队列永久卡死 ⇒ **用户再也
 * 打不开网关，且没有自愈路径**（`disposeGatewayRuntime` 只挂在插件卸载上）。
 * 原 bug 至少 120s 后自愈。
 *
 * 取值 1000ms：强制断开是同步生效的，正常情况下回调在同一轮事件循环内就触发
 * （实测整个 close 是 266ms）；1 秒足够吸收调度抖动，又短到用户无感。
 */
export const CLOSE_DRAIN_MS = 1000

const defaultLogger: GatewayLogger = {
  info: (message) => console.info(message),
  warn: (message) => console.warn(message),
  error: (message) => console.error(message),
}

function jsonResponse(response: ServerResponse, status: number, value: unknown): void {
  if (response.headersSent) return
  const body = JSON.stringify(value)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
  })
  response.end(body)
}

function readJson(
  request: IncomingMessage,
  signal: AbortSignal,
  limit: number,
  deadlineMs: number,
): Promise<OpenAiChatRequest> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let tooLarge = false
    let settled = false
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined
    function cleanup(): void {
      if (deadlineTimer !== undefined) {
        clearTimeout(deadlineTimer)
        deadlineTimer = undefined
      }
      signal.removeEventListener('abort', abort)
    }
    function fail(error: unknown): void {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }
    function succeed(value: OpenAiChatRequest): void {
      if (settled) return
      settled = true
      cleanup()
      resolve(value)
    }
    function abort(): void {
      fail(new OpenAiGatewayError('request was aborted', 499, 'aborted', 'aborted'))
    }
    signal.addEventListener('abort', abort, { once: true })

    // ⚠️ **总时长 deadline**（评审 #194 第四版补）：超限后我们只标记 `tooLarge`、
    //    等 `end` 才 reject 413（避免中途写响应与对端 FIN 抢跑，见下方）。
    //    但客户端**超限后始终不发完**时永远等不到 `end` ⇒ 最长挂到 Node 默认
    //    `requestTimeout`（300s）才静默断链；而旧实现在此时是**立刻** 413。
    //    ⇒ 到点后：已超限 ⇒ reject 413；未超限 ⇒ 交给 Node 的 requestTimeout。
    deadlineTimer = setTimeout(() => {
      deadlineTimer = undefined
      if (tooLarge) {
        fail(new OpenAiGatewayError(
          `request body is too large: limit is ${limit} bytes`,
          413,
          'invalid_request_error',
          'request_too_large',
        ))
      }
    }, deadlineMs)

    request.on('data', (chunk: Buffer | string) => {
      // ⚠️ 判超限后**排空但不累积，且绝不销毁 socket**（Issue IKKUBJ）。
      //
      // 这里原先在 reject 之后销毁请求：socket 当场死掉，而这条 413 要等
      // `withRequest` 的 catch 才写出，于是**永远发不出去** —— 客户端只看到连接
      // 重置（RST）。后果远不止「一次请求失败」：Codex 这类每轮回传全量历史的
      // 客户端，历史一旦越过上限就再也回不去，而它的自动压缩只看 token 不看字节，
      // 于是永不触发，会话永久不可用。把「请求过大」伪装成「网络故障」会让排查
      // 方向彻底跑偏（该 issue 报告的实际排查耗时以小时计）。
      //
      // `'data'` 监听器本身就使流处于 flowing 模式 ⇒ 超限后剩下的数据会被读走并
      // 丢弃，客户端不会因背压卡在写入里（这正是那条 413 能送达的前提）。
      if (tooLarge) return
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += data.length
      if (size > limit) {
        // ⚠️⚠️ **只标记，不在这里 reject**（2026-12-12 修，实测 ECONNRESET）。
        //
        // ## 现象
        //
        // 「超出上限很多倍（跨多个 TCP 分片）」用例**偶发** `ECONNRESET`
        // （全文件跑 5~8 次红 1 次；单独跑该用例 8/8 绿）。
        //
        // ## 根因（隔离实验，40 次/组）
        //
        // 触发条件是**客户端带 `Connection: close` + 请求体远大于上限**
        // （该用例正是如此，测试辅助函数显式发了这个头）。客户端把 512 KiB
        // 一次性灌完后**立刻关掉自己那一侧**；而服务端此时：
        //
        // | 超限后的处理 | 结果 |
        // |---|---|
        // | 中途 `res.writeHead(413); res.end()`，然后继续读（**本函数原实现**） | 37 ok / **3 reset** |
        // | 中途写 413 并 `req.destroy()`（即 IKKUBJ 修复前的写法） | 9 ok / **31 reset** |
        // | **读到 `end` 之后再写 413**（现在这个） | **40 ok / 0 reset** |
        //
        // 机制：服务端在**数据流中途**写响应，会和客户端「写完就关」的 FIN 抢跑；
        // 一旦响应字节还没落到客户端就撞上对端 FIN/RST，内核会把它报成
        // `ECONNRESET`——于是**已经判对的 413 送达不了**，和 IKKUBJ 当初的症状同形。
        // 继续排空（`resume`）**不能**解决它：实验里 A 组排空了照样 3/40 重置。
        //
        // ⇒ 正确顺序是「先把这个请求体读完丢弃，再写 413」。代价是要读走整段
        // 超限负载（本来 flowing 模式下也会被读走），换来的是 413 稳定送达。
        // ⚠️ 唯一的例外是**读取 deadline 到点**（见 {@link BODY_READ_DEADLINE_MS}）：
        //    客户端超限后始终不发完时不能无限等 `end`，此时宁可中途写 413
        //    （否则会挂到 Node 默认 300s 的 `requestTimeout` 后静默断链）。
        tooLarge = true
        return
      }
      chunks.push(data)
    })
    request.on('error', (error) => fail(error))
    request.on('end', () => {
      // 超限的判定**推迟到这里**才 reject —— 理由见上面 `tooLarge = true` 处。
      if (tooLarge) {
        fail(new OpenAiGatewayError(
          `request body is too large: limit is ${limit} bytes`,
          413,
          'invalid_request_error',
          'request_too_large',
        ))
        return
      }
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('body must be an object')
        succeed(value as OpenAiChatRequest)
      } catch {
        fail(new OpenAiGatewayError('request body must be valid JSON'))
      }
    })
  })
}

function authorized(request: IncomingMessage, key: string): boolean {
  const value = request.headers.authorization
  return typeof value === 'string' && value === `Bearer ${key}`
}

function getHome(options: OpenAiGatewayOptions): string {
  return options.home ?? options.env?.DSH_HOME ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')
}

export function createOpenAiGateway(options: OpenAiGatewayOptions): OpenAiGateway {
  const env = options.env ?? process.env
  const config: OpenAiGatewayConfig = resolveGatewayConfig(env, { allowLan: options.allowLan === true })
  // 密钥在**创建时**解析（而不是 start 时）：设置页要能在网关未运行时也能
  // 读到它，用户才能配置外部客户端。
  const apiKey = loadOrCreateApiKey(getHome(options), env)
  const key = apiKey.value
  const bodyLimit = options.maxBodyBytes ?? BODY_LIMIT
  const bodyDeadlineMs = options.bodyReadDeadlineMs ?? BODY_READ_DEADLINE_MS
  const sseKeepaliveMs = options.sseKeepaliveIntervalMs ?? SSE_KEEPALIVE_INTERVAL_MS
  const logger = options.logger ?? defaultLogger
  let server: Server | undefined
  /**
   * **是否正在监听**（`server` 句柄存在 ≠ 在监听）。
   *
   * ⚠️⚠️ 引入理由（对抗审计 P0）：`detachListen()` 必须让「端口已交出」，但
   * **不能丢掉 `server` 句柄** —— 那是 `close()` 唯一能调 `closeAllConnections()`
   * 强制断开的手段。上一版把 `server = undefined`，于是已 detach 的实例走
   * `closeActiveOnly()`，**只 abort 不断连**：`abort()` 是**拉模型**，上游若卡住
   * （永不 resolve 的 await）就永远读不到 `signal.aborted` ⇒ `active` 永不清空
   * ⇒ **socket 永不断开、客户端永久静默**（实测等满 20s 仍挂着），而 `close()`
   * 还打「已关闭」+「将中断剩余 N 个」两句谎话。
   *
   * ⇒ 拆成两个概念：`server` = 句柄（用于强制断开，detach 后仍保留）；
   *   `listening` = 是否在 accept 新连接（detach 后置 false）。
   */
  let listening = false
  /**
   * **已摘除但可能仍有在途 socket** 的 server 句柄。
   *
   * ⚠️⚠️ 存在的理由（对抗审计 P1-b）：`close()` 一旦把 `server` 置 `undefined`，
   * 后续再调 `close()` 就走 `closeActiveOnly()` —— 那里**没有任何句柄**可以调
   * `closeAllConnections()`。于是「先排水 10 分钟的旧实例，后来想强关它」这件事
   * 做不到：实测第二次 `close({drainActiveMs:0})` 之后客户端仍挂着
   * （事件只有 `status:200`、没有 `aborted`）。
   *
   * ⇒ 记住最后一个句柄，让「再次 close」仍能强制断开。
   */
  let retired: Server | undefined
  /**
   * 正在启动中（已 `listen()` 但还没收到 `listening`）的实例。
   *
   * ⚠️ 存在的理由（对抗审计 P1）：`close()` 只看 `server` 槽位，而槽位现在只在
   * listen **成功后**才赋值（否则 `close()` 会把一个尚未监听的 server 关掉，
   * 导致 `start()` 等的 `listening` 永不到来 ⇒ 永久挂起）。因此 `close()` 必须
   * 另有途径找到「正在启动中」的那一个并请求它放弃，否则「启动中关掉」会变成
   * 「start 永挂」。
   */
  let pendingStart: { cancel: () => void } | undefined
  let boundPort = config.port
  const active = new Set<AbortController>()

  const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error))

  /**
   * 目录降级告警的**按渠道去重**集合。
   *
   * ⚠️ 去重是必需的，不是优化：目录读超时/读失败是**上游状态**，而客户端每一轮
   * 请求都会再撞一次。不去重时一个掉线的渠道会把日志刷成一片，真正要看的信息被
   * 埋掉（本仓库已有同型教训：思考档位的 `translated` 走 `info` 正是为了不刷屏）。
   *
   * 键里带上 `reason`：同一渠道「超时」与「失败」是两件不同的事，混成一个键会
   * 让后发生的那一种永远看不见。
   */
  const degradedReported = new Set<string>()
  const reportDegrade = (provider: string, reason: 'timeout' | 'error'): void => {
    const key = `${reason}:${provider}`
    if (degradedReported.has(key)) return
    degradedReported.add(key)
    logger.warn(
      `[openai-gateway] ${provider} 目录${reason === 'timeout' ? '读取超时（2s）' : '读取失败'}：`
      + '本次请求按客户端给出的模型名原样路由（未能纠正大小写）',
    )
  }

  const handleModels = async (response: ServerResponse): Promise<void> => {
    // ⚠️ 走 collectGatewayCatalogSnapshot 而不是裸采集：这条链路上有四个调用点
    // （本端点、`/v1/reasoning-efforts`、设置页 `gateway.getEnabled`、`sync.preview`），
    // 每次都全量采集一次 = 12 个 `listModels` + 每个模型一次 `resolveModelInfo`
    // （实测 369 次）。缓存 30 秒后，客户端反复扫目录不再放大上游请求。
    //
    // 逐个 catch 的容错在 collectGatewayModels 里（设置页的 RPC 复用同一份，
    // 两处各写一遍必然漂移）；档位/窗口是**附加信息**，某个模型解析不出来
    // 只是它没有该字段，绝不能让整份目录跟着失败。
    const catalog = await collectGatewayCatalogSnapshot(options.llm, {
      onError: (provider, error) => {
        logger.warn(`[openai-gateway] ${provider}：${describe(error)}`)
      },
    })
    jsonResponse(response, 200, {
      object: 'list',
      data: toOpenAiModels(
        applyGatewayContextWindows(catalog.groups, catalog.details.contextWindows),
        catalog.details.effortViews,
      ),
    })
  }

  /**
   * `GET /v1/reasoning-efforts`：**思考档位对照表**（本网关特有的只读端点）。
   *
   * ## 为什么需要它（真实缺陷）
   *
   * 各 provider 的档位 id 是上游 wire 值（`light` / `extra_high` / `xhigh` / `on`），
   * 而走 OpenAI 协议的客户端只有固定 8 档词汇。客户端**无法表达**那些私有 id，
   * 用户只能照 DSH 界面上显示的名字（Max / Extra / Extra High）猜着填，
   * 猜错就是 400。翻译层让「猜错也不会失败」，本端点让「不必猜」：
   * 每个模型的 `openai_efforts` 就是可以直接抄进客户端的那一组，
   * `resolutions` 则把 8 个规范名逐一的结局说清（原样 / 就近 / 无法表达 / 不下发）。
   *
   * ⚠️ `/v1/models` 里也带同一份视图（`reasoning` 字段）。两处**必须同源**：
   * 这里给人和脚本查，那里给会自动扫目录的工具查；各算一遍必然漂移。
   */
  const handleReasoningEfforts = async (response: ServerResponse): Promise<void> => {
    // 与 `/v1/models` 共用同一份缓存快照 —— 两个端点**必须同源**（各算一遍
    // 必然漂移，而漂移的症状正是「这里说有两档、那里说没有」）。
    const catalog = await collectGatewayCatalogSnapshot(options.llm, {
      onError: (provider, error) => {
        logger.warn(`[openai-gateway] ${provider}：${describe(error)}`)
      },
    })
    jsonResponse(response, 200, {
      object: 'list',
      // 客户端能说出口的全部档位名（由弱到强）。CC Switch 的档位多选器就是这 8 个。
      canonical: [...CANONICAL_REASONING_EFFORTS],
      data: toGatewayModelIds(catalog.groups, catalog.details.effortViews).map((model) => {
        const reasoning = model.reasoning
        const declared = reasoning?.efforts.map((effort) => effort.id) ?? []
        return {
          id: model.id,
          efforts: reasoning?.efforts ?? [],
          ...reasoning?.default === undefined ? {} : { default: reasoning.default },
          // 可以直接抄进 OpenAI 客户端的规范名；`efforts` 为空时它也为空
          // （该模型不声明档位 → 网关不下发任何档位，按模型默认走）。
          openai_efforts: reasoning?.openai_efforts ?? [],
          resolutions: effortResolutions(declared, model.provider),
        }
      }),
    })
  }

  /**
   * 解析模型元信息。失败按「模型不可解析」回 404，而不是笼统的 502 ——
   * OpenAI 客户端据此区分「换个模型名重试」与「上游故障」，前者不该被当作可重试错误。
   */
  const resolveModelInfo = async (
    route: { provider: string; model: string },
    signal: AbortSignal,
  ): Promise<unknown> => {
    try {
      return await options.llm.resolveModelInfo(route.provider, route.model, signal)
    } catch (error) {
      // 取消导致的抛错不是「模型不存在」，不能被改写成 404。
      if (signal.aborted) throw new OpenAiGatewayError('request was aborted', 499, 'aborted', 'aborted')
      throw new OpenAiGatewayError(
        `model ${route.provider}/${route.model} could not be resolved: ${describe(error)}`,
        404,
        'invalid_request_error',
        'model_not_found',
      )
    }
  }

  /**
   * 失败时给出「你是不是想用 X」的建议。
   *
   * ⚠️ **全量纠错目录只在出错时才去查**，且用的是与
   * `/v1/models` 完全相同的采集器 —— 建议里给出的 ID 必须真能被网关接受，
   * 两处各查一遍必然漂移，而漂移的症状是「按提示改了还是不行」。
   */
  const makeSuggestion = (requestedId: string) => async (message: string): Promise<string | undefined> => {
    if (!looksLikeMissingModel(message)) return undefined
    const catalog = await loadModelIdsHint()
    const found = findCaseInsensitiveSuggestion(requestedId, catalog)
    return found === undefined ? undefined : `你是不是想用 ${found}`
  }

  /**
   * 纠错建议用的模型 ID 清单。
   *
   * 惰性 + 只取一次：出错是少数情况，正常路径连这个数组都不会构造。
   * 取失败（某个 provider 未登录）时退化为空清单 —— 拿不到建议只是少一句
   * 提示，绝不能因此把真正的错误盖掉。
   */
  let hintLoaded = false
  let modelIdsHint: readonly string[] = []
  const loadModelIdsHint = async (): Promise<readonly string[]> => {
    if (!hintLoaded) {
      hintLoaded = true
      try {
        // 复用目录缓存：这条提示是少数路径，但没必要为此再打一遍 12 个 provider。
        modelIdsHint = toGatewayModelIds((await collectGatewayCatalogSnapshot(options.llm)).groups)
          .map((model) => model.id)
      } catch {
        modelIdsHint = []
      }
    }
    return modelIdsHint
  }

  /**
   * 启动「周期性清理空闲连接」的定时器（见 `close()` 里的长注释）。
   *
   * ⚠️ 首个 tick 前**手动补扫一次**：`setInterval` 的第一个回调要等一个周期，
   * 而「响应刚 end、socket 变 idle」这个瞬间往往就落在那个周期内 —— 不补扫的话
   * 白等一个周期，宽限窗口被浪费掉 {@link CLOSE_IDLE_POLL_MS} 毫秒。
   *
   * @returns 定时器句柄；宿主没有该 API 时返回 `undefined`（调用方需 `clearInterval`）
   */
  const startIdleSweeper = (target: Server): ReturnType<typeof setInterval> | undefined => {
    if (typeof target.closeIdleConnections !== 'function') return undefined
    target.closeIdleConnections()
    const timer = setInterval(() => {
      // ⚠️ 目标可能已被强制断开/关闭，`closeIdleConnections` 在那种状态下仍是安全
      // 的空操作（Node 实测不抛）；仍包一层是因为我们**不能**让定时器里的异常
      // 变成 uncaughtException（那会打死整个 DSH 进程）。
      try { target.closeIdleConnections() } catch { /* 已关闭，忽略 */ }
    }, CLOSE_IDLE_POLL_MS)
    timer.unref?.()
    return timer
  }

  /**
   * 等在途请求排空，最多等 `budgetMs`。
   *
   * @returns `true` = 已排空；`false` = 预算耗尽仍有在途
   *
   * ⚠️ 用**轮询**而不是事件通知：`active` 是 `Set<AbortController>`，`withRequest`
   * 的 `finally` 里 `delete`，但没有「集合变空」的事件。加一套事件机制的复杂度
   * 远高于每 {@link CLOSE_IDLE_POLL_MS} 看一眼（而且这个值已经被验证足够细）。
   */
  const awaitActiveDrained = async (budgetMs: number): Promise<boolean> => {
    const deadline = Date.now() + budgetMs
    while (active.size > 0) {
      if (Date.now() >= deadline) return false
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, CLOSE_IDLE_POLL_MS)
        timer.unref?.()
      })
    }
    return true
  }

  /**
   * 只处理在途请求（监听已由 `detachListen()` 交出）。
   *
   * 换绑流程：`detachListen()` 交端口 → 新实例接管 → 旧实例调本函数排水。
   * 此时 `server === undefined`，但 `active` 可能非空 —— 早退会让排水静默失效
   * （在途请求永久占着实例，且没人再管它们）。
   */
  const closeActiveOnly = async (drainActiveMs: number): Promise<void> => {
    if (drainActiveMs > 0) {
      const drained = await awaitActiveDrained(drainActiveMs)
      if (!drained) {
        logger.warn(
          `[openai-gateway] 在途请求未在 ${drainActiveMs}ms 内跑完，将中断剩余 ${active.size} 个`,
        )
      }
    }
    for (const controller of active) controller.abort()
    // ⚠️ abort 是**拉模型**，上游卡住时它永远读不到 ⇒ 必须有**强制断开**兜底
    // （对抗审计 P0/P1-b）。句柄取自 `retired`（`server` 已被摘除）。
    if (active.size > 0 && retired !== undefined) {
      try {
        if (typeof retired.closeAllConnections === 'function') retired.closeAllConnections()
        else if (typeof retired.closeIdleConnections === 'function') retired.closeIdleConnections()
        logger.warn('[openai-gateway] 在途请求未自行收尾，已强制断开')
      } catch { /* 已关闭，忽略 */ }
    }
    logger.info('[openai-gateway] 已关闭')
  }

  /**
   * 两个端点共用的「请求生命周期」外壳：绑定取消、统一错误翻译。
   *
   * ⚠️ **必须共用**：`/v1/chat/completions` 与 `/v1/responses` 的错误出口若各写
   * 一遍，迟早出现「同一个错误在一个 URL 上回 404、在另一个上回 502」——
   * 而 502 会被客户端当可重试故障白耗额度，这正是当初引入 404 翻译要修的问题。
   */
  const withRequest = async (
    request: IncomingMessage,
    response: ServerResponse,
    run: (signal: AbortSignal) => Promise<void>,
  ): Promise<void> => {
    const controller = new AbortController()
    active.add(controller)
    const abort = () => controller.abort()
    const onClose = () => {
      if (!response.writableEnded) controller.abort()
    }
    request.once('aborted', abort)
    response.once('close', onClose)
    try {
      await run(controller.signal)
    } catch (error) {
      if (!response.headersSent && !response.destroyed) {
        const converted = failureToOpenAiError(error)
        jsonResponse(response, converted.status, converted.body)
      }
    } finally {
      request.removeListener('aborted', abort)
      response.removeListener('close', onClose)
      active.delete(controller)
    }
  }

  /** SSE 响应头（两个端点的流式出口一致）。 */
  const writeSseHead = (response: ServerResponse): void => {
    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'access-control-allow-origin': '*',
    })
    response.flushHeaders?.()
  }

  const pipeSseEvents = async (
    events: AsyncIterable<string>,
    response: ServerResponse,
    signal: AbortSignal,
  ): Promise<boolean> => {
    let interrupted = false
    let closed = false
    let keepaliveTimer: ReturnType<typeof setTimeout> | undefined
    const clearKeepalive = (): void => {
      if (keepaliveTimer !== undefined) {
        clearTimeout(keepaliveTimer)
        keepaliveTimer = undefined
      }
    }
    const scheduleKeepalive = (): void => {
      clearKeepalive()
      if (closed || sseKeepaliveMs <= 0) return
      keepaliveTimer = setTimeout(() => {
        keepaliveTimer = undefined
        if (closed || signal.aborted || response.destroyed || response.writableEnded) return
        try {
          response.write(': keepalive\n\n')
          scheduleKeepalive()
        } catch {
          closed = true
        }
      }, sseKeepaliveMs)
      ;(keepaliveTimer as unknown as { unref?: () => void }).unref?.()
    }
    scheduleKeepalive()
    try {
      for await (const event of events) {
        if (signal.aborted || response.destroyed) {
          interrupted = true
          break
        }
        response.write(event)
        scheduleKeepalive()
      }
      return interrupted
    } finally {
      closed = true
      clearKeepalive()
    }
  }

  /**
   * 档位被「翻译」或「丢弃」时记一条日志。
   *
   * ⚠️ 两种情况必须分开记，且**级别不同**：
   *
   * - `translated`（客户端给的是通用名、模型用的是私有 id，已就近下发）用 `info`：
   *   加了翻译层之后这是**正常路径**（CC Switch 给 TRAE 的 `low` 每一轮都会被翻译），
   *   用 warn 会把日志刷满，反而掩盖真正的异常；
   * - `unexpressible`（模型根本没有这一族的档位，本次不下发）用 `warn`：
   *   用户的设置确实没生效，这是需要被看见的事。
   *
   * 两件事都不回给客户端（OpenAI 协议里没有承载它的位置），故日志 + 对照表端点
   * （`GET /v1/reasoning-efforts`）是它们唯一的出口。
   */
  const logEffortNotice = (route: { provider: string; model: string }, notice: ReasoningEffortNotice): void => {
    const target = `${route.provider}/${route.model}`
    if (notice.outcome === 'translated') {
      logger.info(
        `[openai-gateway] ${target}：思考档位 ${notice.requested} 不是该模型声明的 id，`
        + `已按强度就近下发 ${notice.applied}`,
      )
      return
    }
    logger.warn(
      `[openai-gateway] ${target}：思考档位 ${notice.requested} 无法表达`
      + '（该模型没有这一族的档位），本次不下发该参数、按模型默认走',
    )
  }

  const resolveRoute = async (body: { model?: unknown }, signal: AbortSignal) => {
    // 两种请求转换器都会再次读取 body.model，必须与元信息、响应和用量使用同一 ID。
    if (typeof body.model === 'string') {
      const id = await resolveGatewayModelId(options.llm, body.model, options.hiddenModelIds, reportDegrade)
      if (signal.aborted) throw new OpenAiGatewayError('request was aborted', 499, 'aborted', 'aborted')
      if (id === null) {
        // ⚠️ 文案是**英文**且带「渠道前缀」：这条 message 会原样展示给终端用户，
        // 而它是整个网关唯一的中文文案（其余 60+ 条全英文）。歧义可以发生在
        // 渠道段（`Demo` vs `demo`）也可以发生在模型段，故两个位置都点名。
        throw new OpenAiGatewayError(
          'model id (or provider prefix) is ambiguous: several candidates differ only by case; '
          + 'use the exact spelling from /v1/models',
          400, 'invalid_request_error', 'ambiguous_model')
      }
      body.model = id
    }
    return parseModelRoute(body.model)
  }

  const handleChat = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    await withRequest(request, response, async (signal) => {
      const body = await readJson(request, signal, bodyLimit, bodyDeadlineMs)
      const route = await resolveRoute(body, signal)
      const modelInfo = await resolveModelInfo(route, signal)
      const reasoningEffort = normalizeReasoningEffort(
        body.reasoning_effort, modelInfo, route.provider, route.model, (notice) => logEffortNotice(route, notice),
      )
      const requestedMaxTokens = body.max_completion_tokens ?? body.max_tokens
      const maxTokens = typeof requestedMaxTokens === 'number'
        ? normalizeMaxTokens(requestedMaxTokens, route.provider, route.model)
        : undefined
      const generate = await toGenerateOptions(body, signal, reasoningEffort, maxTokens, {
        bridge: options.attachments,
        limits: options.imageLimits,
      })
      let stream = options.llm.stream(markGatewayChannel(generate))
      const fullId = `${route.provider}/${route.model}`
      if (body.stream === true) {
        /**
         * ⚠️⚠️ **`modelscope` 这条路由上，心跳救不了宽度**（2026-12-27 对抗审计实测）。
         *
         * `primeModelscopeStream()` 会 `await iterator.next()` —— 也就是**先把上游首帧
         * 等回来**，之后才 `writeSseHead()`。所以首帧之前**一个字节都发不出去**，
         * 心跳定时器根本没机会写（实测：workbuddy 首字节 4ms + `ccccddd`；
         * modelscope 首字节 312ms、零注释帧）。
         *
         * 为什么**刻意不改**（不是忘了）：prime 的存在是为了在**提交 200 之前**把握手期
         * 失败（凭据失效 / 上游 5xx / 空响应）变成真正的 HTTP 状态码 + JSON 错误体。
         * 一旦把 `writeSseHead()` 提前，这些失败就只能退化成 SSE 里的错误帧 ——
         * 而 `502 + error body` 是既有用例（`openai-gateway-server.spec.ts` 的
         * 401/403→502、空响应）与客户端重试策略的判据，改它就等于改协议。
         *
         * ⇒ 记入后续：若 modelscope 也需要「等首帧期间不断链」，正确做法是给它一个
         * ≤ keepalive 间隔的预读时限，**超时后先发头再继续等**（而不是无条件提前发头）。
         */
        if (route.provider === 'modelscope') stream = await primeModelscopeStream(stream)
        writeSseHead(response)
        // ⚠️⚠️ 同 `handleResponses` 的缺陷（Gitee issue IKQODR 缺陷 1 §4.3）：
        //
        // `toOpenAiSse` 的**四个出口都会发** `[DONE]`（上游错误 / 缺 finish /
        // 正常结束 / catch 分支各一条）。而上一版在循环之后再无条件补发一条
        // ⇒ **正常结束时客户端收到两个 `[DONE]`**（实测确认）。
        //
        // 多数客户端读到一个就结束、能容忍重复；但严格按协议解析的实现会把它当
        // 异常收尾。两个端点必须**同口径**（都是「只在真被打断时才补」）。
        const interrupted = await pipeSseEvents(
          toOpenAiSse(stream, undefined, fullId, makeSuggestion(fullId)),
          response,
          signal,
        )
        // 只在**真的被打断**（网关换绑/关闭）时补发终止帧：
        // 否则客户端收到**没有 `data: [DONE]` 的半截 SSE**，严格按 OpenAI 协议
        // 解析的客户端会把这次收尾当成**异常截断**（它等的正是 `[DONE]`）。
        //
        // ⚠️ 这里**不是**在掩盖错误：abort 是调用方主动发起的（换绑/关闭），
        // 补 `[DONE]` 等于告诉客户端「这轮到此为止」，是协议要求的最小收尾。
        if (interrupted && !response.destroyed && !response.writableEnded) {
          try { response.write('data: [DONE]\n\n') } catch { /* socket 已断，忽略 */ }
        }
        if (!response.writableEnded) response.end()
      } else {
        const result = await collectOpenAiCompletion(stream, undefined, fullId, makeSuggestion(fullId))
        jsonResponse(response, 200, result)
      }
    })
  }

  /**
   * `POST /v1/responses`（OpenAI Responses API）。
   *
   * 与 `handleChat` 的差别**只在协议外壳**：模型路由、思考档位归一化、输出预算
   * 钳制（`normalizeMaxTokens`）、纠错建议、取消与错误翻译全部同源 —— 换了个
   * URL 就换了套行为是最难排查的一类缺陷。
   */
  const handleResponses = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    await withRequest(request, response, async (signal) => {
      const body = await readJson(request, signal, bodyLimit, bodyDeadlineMs) as OpenAiResponsesRequest
      const route = await resolveRoute(body, signal)
      const modelInfo = await resolveModelInfo(route, signal)
      const reasoningEffort = normalizeReasoningEffort(
        responsesReasoningEffort(body), modelInfo, route.provider, route.model,
        (notice) => logEffortNotice(route, notice),
      )
      const requestedMaxTokens = responsesMaxOutputTokens(body)
      const maxTokens = requestedMaxTokens === undefined
        ? undefined
        : normalizeMaxTokens(requestedMaxTokens, route.provider, route.model)
      const generate = await toResponsesGenerateOptions(body, signal, reasoningEffort, maxTokens, {
        bridge: options.attachments,
        limits: options.imageLimits,
      }, (dropped) => {
        // ⚠️ 丢弃是**有意**的降级（拒绝会让 Codex 这类客户端的整轮对话直接失败，
        // 见 responses.ts 文件头「工具」一节），但绝不能连日志都没有 ——
        // 否则「模型看不到某个工具」这件事在事后无从解释。
        logger.warn(
          `[openai-gateway] /v1/responses：工具类型 ${dropped.type}`
          + `${dropped.name === undefined ? '' : `（${dropped.name}）`}`
          + ' 无法用 DSH 的 ToolSchema 表达，已从本次请求丢弃',
        )
      })
      let stream = options.llm.stream(markGatewayChannel(generate))
      const fullId = `${route.provider}/${route.model}`
      // 响应 id 由网关生成：本网关**无状态**，这个 id 只用于客户端关联，
      // 不能拿它回来查（`GET /v1/responses/{id}` 一律 404）。
      const responseId = `resp_${randomUUID().replaceAll('-', '')}`
      if (body.stream === true) {
        /**
         * ⚠️⚠️ **`modelscope` 这条路由上，心跳救不了宽度**（2026-12-27 对抗审计实测）。
         *
         * `primeModelscopeStream()` 会 `await iterator.next()` —— 也就是**先把上游首帧
         * 等回来**，之后才 `writeSseHead()`。所以首帧之前**一个字节都发不出去**，
         * 心跳定时器根本没机会写（实测：workbuddy 首字节 4ms + `ccccddd`；
         * modelscope 首字节 312ms、零注释帧）。
         *
         * 为什么**刻意不改**（不是忘了）：prime 的存在是为了在**提交 200 之前**把握手期
         * 失败（凭据失效 / 上游 5xx / 空响应）变成真正的 HTTP 状态码 + JSON 错误体。
         * 一旦把 `writeSseHead()` 提前，这些失败就只能退化成 SSE 里的错误帧 ——
         * 而 `502 + error body` 是既有用例（`openai-gateway-server.spec.ts` 的
         * 401/403→502、空响应）与客户端重试策略的判据，改它就等于改协议。
         *
         * ⇒ 记入后续：若 modelscope 也需要「等首帧期间不断链」，正确做法是给它一个
         * ≤ keepalive 间隔的预读时限，**超时后先发头再继续等**（而不是无条件提前发头）。
         */
        if (route.provider === 'modelscope') stream = await primeModelscopeStream(stream)
        writeSseHead(response)
        // ⚠️⚠️ 必须区分「循环为什么结束」（Gitee issue IKQODR 缺陷 1，用户报障）：
        //
        // `for await` 结束有**两种**成因，而上一版没区分：
        //   ① 上游流**自然收尾** —— `toResponsesSse` 已经 yield 了
        //      `response.completed`（截断时是 `response.incomplete`，上游失败时是
        //      `response.failed`，都由它负责）；
        //   ② 本轮**被中断**（`signal.aborted` / `response.destroyed`）——
        //      生成器被提前 return，流里**没有任何终止事件**。
        //
        // 上一版只检查 `!response.writableEnded`，而**自然收尾时它同样是 false**
        // （此时还没调 `end()`）⇒ ① 也命中 ⇒ **每一次成功的请求都被追加一条
        // `response.failed`，客户端把已经完整收到的一轮判为失败**，且文案谎称
        // 「网关已关闭」而网关根本没关。实测（issue 复现）：事件序列末尾是
        // `response.completed` → `response.failed`。
        //
        // ⚠️ 这个坑极易误导排查：原注释写的是「被 abort 时补发」——读起来像条件
        //   已经存在，而代码里没有。**注释描述意图，不等于实现了意图。**
        const interrupted = await pipeSseEvents(
          toResponsesSse(stream, responseId, fullId, body, makeSuggestion(fullId)),
          response,
          signal,
        )
        // 只在**真的被打断**时补发终止事件（原意图完整保留）：否则客户端会停在
        // 一个没有终止事件的半截流上。Responses 的流必须以 `response.completed`
        // 或 `response.failed` 之一结束（见 `responses.ts` 的注释）。
        //
        // ⚠️ 用 `response.failed` 而不是 `completed`：本轮确实被中途取消了，
        // 谎报 `completed` 会让客户端把半截输出当完整结果持久化。
        if (interrupted && !response.destroyed && !response.writableEnded) {
          try {
            response.write(`event: response.failed\ndata: ${JSON.stringify({
              type: 'response.failed',
              response: {
                id: responseId,
                object: 'response',
                status: 'failed',
                error: { code: 'server_error', message: '网关已关闭，本轮被中止' },
              },
            })}\n\n`)
          } catch { /* socket 已断，忽略 */ }
        }
        if (!response.writableEnded) response.end()
      } else {
        const result = await collectResponsesResult(stream, responseId, fullId, body, makeSuggestion(fullId))
        jsonResponse(response, 200, result)
      }
    })
  }

  const requestHandler = (request: IncomingMessage, response: ServerResponse): void => {
    if (request.method === 'OPTIONS') {
      response.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-headers': 'Authorization, Content-Type',
        'access-control-allow-methods': 'GET, POST, OPTIONS',
      })
      response.end()
      return
    }
    if (!authorized(request, key)) {
      jsonResponse(response, 401, { error: { message: 'Missing or invalid API key', type: 'authentication_error', code: 'invalid_api_key' } })
      return
    }
    const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
    if (path === '/v1/models' && request.method === 'GET') {
      void handleModels(response).catch(error => jsonResponse(response, 502, { error: { message: String(error), type: 'server_error', code: 'model_list_failed' } }))
      return
    }
    // 本网关特有的只读端点：思考档位对照表（见 handleReasoningEfforts 的理由）。
    // ⚠️ 路径不放在 `/v1/models/…` 之下：客户端会把那些路径当模型 ID 解析。
    if (path === '/v1/reasoning-efforts' && request.method === 'GET') {
      void handleReasoningEfforts(response).catch(error => jsonResponse(response, 502, { error: { message: String(error), type: 'server_error', code: 'model_list_failed' } }))
      return
    }
    if ((path === '/v1/chat/completions' || path === '/v1/responses') && request.method === 'POST') {
      if (!request.headers['content-type']?.toLowerCase().startsWith('application/json')) {
        jsonResponse(response, 415, { error: { message: 'Content-Type must be application/json', type: 'invalid_request_error', code: 'invalid_content_type' } })
        return
      }
      void (path === '/v1/responses' ? handleResponses(request, response) : handleChat(request, response))
      return
    }
    jsonResponse(response, 404, { error: { message: 'Not found', type: 'invalid_request_error', code: 'not_found' } })
  }

  return {
    async start(): Promise<void> {
      if (listening) return
      const current = createServer(requestHandler)
      // ⚠️ **必须显式设置**（Issue IKKUBJ）：不设就落到 Node 默认的 5 秒，而那个
      // 默认值对「人读着回复、隔几分钟再问一句」的用法完全不够 —— 服务端已发 FIN，
      // 客户端再复用这条连接就是 Connection reset（实测响应头会写明
      // `Keep-Alive: timeout=5`，是外部可观测的证据，用例据此断言）。
      current.keepAliveTimeout = 120000
      // 必须 **>** keepAliveTimeout：它管「连接上收到完整请求头」的时限，
      // 若更短，长连接会在 keep-alive 窗口内被提前掐断，症状与上一条相同。
      current.headersTimeout = 130000
      // ⚠️⚠️ `server` 槽位必须**在 listen 成功之后**才赋值（对抗审计发现的 P1）。
      //
      // 原实现在 `listen()` **之前**就 `server = current`，于是存在这个竞态：
      // `start()` 挂起等 `listening` 事件期间，若 `close()` 抢先执行，它会把这个
      // **尚未监听的** server 当作当前实例：置 `server = undefined`，然后调
      // `current.close(...)` ⇒ 该回调收到 `Error: Server is not running.`（实测）
      // ⇒ `close()` 正常返回，但 `start()` 等的 `listening` **永远不会触发**
      // （server 从未 listen 成功）⇒ **`start()` 的 Promise 永久挂起**。
      //
      // 实测证据（对抗审计 A9）：`close() = closed` 而 `start() = PENDING > 2000ms`。
      // 后果：收敛队列被那个永挂的 `start()` 卡住 ⇒ 用户再也打不开网关。
      //
      // 修法：① 槽位只在 listen 成功后赋值；② 用 `pendingStart` 让 `close()` 能
      // 找到「正在启动中」的实例并请求它放弃（否则 `close()` 看不见它）。
      server = undefined
      let cancelled = false
      pendingStart = {
        cancel: () => {
          cancelled = true
          // 从未 listen 成功 ⇒ close 回调会回 `Server is not running.`，刻意忽略。
          current.close(() => {})
          resolvePending?.()
        },
      }
      let resolvePending: (() => void) | undefined
      await new Promise<void>((resolve, reject) => {
        resolvePending = resolve
        const onError = (error: Error) => {
          current.off('listening', onListening)
          reject(error)
        }
        const onListening = () => {
          current.off('error', onError)
          if (cancelled) {
            // 启动途中被关闭：把刚拿到的监听立刻关掉，避免泄漏一个无人持有的
            // socket，然后按「已取消」结束（不是错误 —— 是调用方主动关的）。
            current.close(() => {})
            resolve()
            return
          }
          const address = current.address()
          boundPort = typeof address === 'object' && address !== null ? address.port : config.port
          // 只在真正监听成功后占槽位（见上面的竞态说明）。
          server = current
          listening = true
          resolve()
        }
        current.once('error', onError)
        current.once('listening', onListening)
        current.listen(config.port, config.host)
      }).catch((error) => {
        logger.error(`[openai-gateway] 启动失败 ${config.host}:${config.port}：${error instanceof Error ? error.message : String(error)}`)
        throw error
      }).finally(() => {
        pendingStart = undefined
      })
      logger.info(`[openai-gateway] 已监听 ${gatewayHttpUrl(config.host, boundPort, '/v1')}`)
      // ⚠️ 绑非回环地址时必须留痕（IKL7UN 的 UI/日志文案守则：暴露面变了要明说）。
      // 这是服务端侧的唯一提示点 —— 设置页有同款警告（gatewayFootnote 的非回环分支）。
      if (!isLoopbackHost(config.host)) {
        logger.warn(
          `[openai-gateway] 网关绑定在 ${config.host}（非回环）：同一网络的其它设备都能连到该端口，`
          + '隔离只靠 API Key——不要把它配置进任何浏览器端工具或扩展。',
        )
      }
    },
    /**
     * 关闭监听并**确保一定在有限时间内返回**。
     *
     * ## 为什么不能直接 `await new Promise(r => server.close(r))`（Issue #11）
     *
     * `server.close()` 的回调只在**所有** socket 关闭后触发。`abort()` 只停业务
     * 逻辑、不断连；在途 SSE 的 socket 会停在 keep-alive 状态等
     * `keepAliveTimeout`（本网关 120s）。实测换绑时 `close()` 挂 **121 秒**，
     * 期间 `running` 已置 `undefined`、网关不监听、**零日志** ⇒ 用户看到「网关
     * 静默消失」，下游全 connection refused（看起来像 API-key 错误）。
     *
     * ## 三段式：abort → 宽限 → 强制断开
     *
     * 1. `abort()`：通知业务逻辑停止，让它在宽限窗口内把已产生的帧刷出去
     *    （直接断连会让客户端拿到连接重置，而不是一个干净的流结束）；
     * 2. 等 {@link CLOSE_GRACE_MS}：给正常收尾留时间，**绝大多数情况在这里就完事**；
     * 3. 仍在等 ⇒ `closeAllConnections()` 强制断开。
     *
     * ⚠️ 这里**刻意不用** `closeIdleConnections()`：实测它对「正在承载在途响应」
     * 的 socket 无效（那些 socket 不算 idle），只有 `closeAllConnections()` 能解除
     * —— 两种方法在 Issue #11 的复现里分别是「永不返回」与「1ms 返回」。
     *
     * ⚠️ `closeAllConnections` 需要 Node ≥ 18.2；本包 `engines` 是
     * `^22.19.0 || >=24.0.0`，且仍做特性检测以兼容被裁剪的运行环境。
     */
    /**
     * 关闭实例；`drainActiveMs > 0` 时先给在途请求排水的窗口（见接口注释）。
     *
     * ## 语义分层（Gitee issue IKQODR 缺陷 2）
     *
     * | 调用方 | `drainActiveMs` | 行为 |
     * |---|---|---|
     * | 用户主动关网关 | `0`（缺省） | **立刻 abort** 在途请求（预期行为） |
     * | 换绑 / 插件卸载 | `CLOSE_DRAIN_ACTIVE_MS` | 先停接入、等在途跑完，超时才 abort |
     *
     * ⚠️ 排水顺序很重要：**先 `close()` 停接入、再等 active 排空、最后才 abort**。
     * 反过来（先 abort）就退化成原行为 —— 那正是本 issue 报的「在途被砍」。
     */
    async close(options?: { drainActiveMs?: number }): Promise<void> {
      const drainActiveMs = options?.drainActiveMs ?? 0
      // ⚠️ 先请求「正在启动中」的实例放弃（见 pendingStart 的理由）：否则那个
      // `start()` 会永远等一个不会到来的 `listening` 事件。
      if (pendingStart !== undefined) {
        pendingStart.cancel()
        pendingStart = undefined
      }
      if (server === undefined) {
        // 从未成功 listen 过（连句柄都没有）⇒ 没有 socket 可断，只需处理在途。
        if (active.size === 0) return
        await closeActiveOnly(drainActiveMs)
        return
      }
      // ⚠️⚠️ `current` 可能来自**已 detachListen** 的实例（`listening === false`）：
      // 此时它已不 accept 新连接，但 `server` 句柄**仍在**（那是下面
      // `closeAllConnections()` 唯一的抓手）。detach 后调用 `current.close()` 会
      // 回 `Server is not running.`，被下面的 `settled` 吞成 'err'，不影响流程。
      const current = server
      const wasListening = listening
      server = undefined
      listening = false
      retired = current
      // 三态结果：'closed' 正常收尾；'forced' 宽限超时后强制断开；
      // 'failed' close() 本身抛错（例如 server 从未成功 listen）。
      let outcome: 'closed' | 'forced' | 'failed' = 'closed'
      const closed = new Promise<void>((resolve, reject) => {
        // ⚠️ `close()` 在「server 未在监听」时会回一个 Error 给回调（而不是抛）。
        // 按契约 `close()` 不向调用方抛错 —— 调用方是 runtime 的收敛链，抛出去会
        // 让「关闭」这一步失败，进而把后续的重建也跳过（见 runtime 的注释）。
        //
        // ⚠️ 已 detach 的实例（`wasListening === false`）调 `close()` 会立刻回
        // `Server is not running.` —— 直接 resolve 而不是 reject：那是**预期状态**
        // （端口早就交出去了），不是错误。
        if (!wasListening) { resolve(); return }
        current.close((error?: Error) => (error === undefined ? resolve() : reject(error)))
      })
      // 先挂上 catch，避免宽限竞速期间产生 unhandledRejection。
      const settled = closed.then(() => 'ok' as const, () => 'err' as const)
      // ⚠️⚠️ **宽限期内必须周期性调 `closeIdleConnections()`**（2026-10-26 审计）。
      //
      // 上一版只是「干等 250ms」——实测那个窗口**结构性 100% 失效**：
      // `CLOSE_GRACE_MS = 0` 与 `= 250` 的客户端输出**逐字节相同**（4979527B），
      // 即每一次带在途连接的 close 都必然走到强制断开，注释里「绝大多数情况在
      // 这里就完事」「避免连接重置」两句都不成立。
      //
      // 根因：`server.close()` 返回前会**自己**调一次 `closeIdleConnections()`，
      // 但那一刻响应还在写（`response.end()` 发生在 `close()` 之后几毫秒）⇒
      // socket 不是 idle ⇒ 那一次调用无效。之后代码**再也不调**，只能干等超时。
      //
      // ⇒ 修法：宽限期内每 {@link CLOSE_IDLE_POLL_MS} 轮询一次。流一旦收尾、
      //   socket 变 idle，下一次轮询就把它回收 ⇒ `close()` 回调随即触发，
      //   根本走不到强制断开。审计已实证：轮询后 close 回调 **1ms** 就触发。
      // ⚠️⚠️ **定时器必须在 `finally` 里清理**（对抗审计 P1-1）：
      // 下面每一步都可能抛（最现实的是 `logger.warn` —— 宿主 logger 由外部注入，
      // 不保证不抛）。上一版把 `clearInterval` 放在 `await Promise.race` **之后**，
      // 一旦中间抛错它就永不执行 ⇒ 20ms 定时器**永久空转**，且泄漏的 interval
      // 钉住已关闭的 Server 引用（该 Server 永不回收）。
      // 实测：让 `logger.warn` 抛错 ⇒ close 抛错后 400ms 内 `closeIdleConnections`
      // 又被调用 13 次、永不停止（`unref` 只保证不钉住进程，不保证不空转）。
      const idleSweeper = startIdleSweeper(current)
      try {
        // ⚠️ 排水窗口：`drainActiveMs > 0` 时**先等 active 排空**，再走宽限。
        // 顺序不能反 —— 先 abort 就退化成原行为（issue 报的「在途被砍」）。
        if (drainActiveMs > 0 && active.size > 0) {
          const drained = await awaitActiveDrained(drainActiveMs)
          if (!drained) {
            logger.warn(
              `[openai-gateway] 在途请求未在 ${drainActiveMs}ms 内跑完，将中断剩余 ${active.size} 个`,
            )
          }
        }
        // 排水结束后（或 drainActiveMs === 0 的立即路径）才 abort 剩余的。
        for (const controller of active) controller.abort()
        // ⚠️⚠️ **已 detach 的实例不能靠 `settled` 判「是否还需要强制断开」**
        // （对抗审计 P0 的修法要点）：detach 后 `current.close()` 立刻回
        // `Server is not running.` ⇒ `settled` 立即 resolve ⇒ `raced` 永远是 'ok'
        // ⇒ **永不进入强制断开分支** ⇒ 上游卡住时 socket 永久泄漏。
        //
        // 判据改为「**还有没有在途请求**」：有就等宽限，宽限后仍未清空就强制断开。
        // 这才是 `close()` 该有的语义 —— 它承诺的是「在有限时间内关闭」，
        // 而不是「调了 server.close() 就算完」。
        const raced = await Promise.race([
          settled,
          new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), CLOSE_GRACE_MS).unref?.()),
        ])
        // detach 路径的补充判据（见上）：`settled` 已 resolve 但仍有在途 ⇒ 也要强制断开。
        const needsForce = raced === 'timeout'
          || (!wasListening && active.size > 0)
        if (needsForce) {
          outcome = 'forced'
          // ⚠️ 强制断开后**仍要等 close 的回调**：否则下一次 `listen()` 可能与尚未
          // 释放的端口撞车（EADDRINUSE），把一个可恢复的换绑变成永久失效。
          // 强制断开本身是同步生效的，这里只是等内核确认，耗时可忽略。
          if (typeof current.closeAllConnections === 'function') current.closeAllConnections()
          else if (typeof current.closeIdleConnections === 'function') current.closeIdleConnections()
          // ⚠️⚠️ 这个等待**必须有上限**（审计发现，P1）：`close()` 的对外承诺是
          // 「一定在有限时间内返回」，而上一版这里是裸 `await settled` —— 一旦底层
          // 回调不触发（被 patch 的 server、异常 socket 状态、或 fallback 分支下
          // `closeIdleConnections` 对在途 socket 无效），`close()` 就**永不返回**。
          // 而 `close()` 的调用方是收敛队列：队列会因此永久卡死 ⇒ **用户再也打不开
          // 网关，且无任何自愈路径**（`disposeGatewayRuntime` 只挂在插件卸载上，
          // 生产路径里没人调）。那比原 bug 更糟 —— 原 bug 至少 120s 后会自愈。
          // 宁可留下一个已强制断开的僵尸 server 槽位（下面已置 undefined，
          // 下次 listen 会新建），也不能让调用方永久悬挂。
          const drain = await Promise.race([
            settled,
            new Promise<'drain-timeout'>((resolve) => setTimeout(() => resolve('drain-timeout'), CLOSE_DRAIN_MS).unref?.()),
          ])
          if (drain === 'drain-timeout') {
            // 留痕：这说明内核/底层没有在强制断开后确认关闭，属于需要排查的异常。
            logger.warn(
              `[openai-gateway] 强制断开后底层仍未在 ${CLOSE_DRAIN_MS}ms 内确认关闭，已放弃等待（下次启动会新建监听）`,
            )
          }
        } else if (raced === 'err') {
          outcome = 'failed'
        }
        if (outcome === 'forced') {
          // 这条日志是**诊断的出口**：不记的话，用户在 Issue #11 里看到的就是
          // 「网关没了但什么都没说」。warn 而非 info —— 说明有请求被强制中断。
          logger.warn(
            `[openai-gateway] 关闭时仍有在途连接未在 ${CLOSE_GRACE_MS}ms 内收尾，已强制断开`,
          )
        } else if (outcome === 'failed') {
          // ⚠️ 实测可达：对**从未成功 listen** 的 server 调 close()，回调会收到
          // `Error: Server is not running.`。这不影响后续重建（实例已从 server 槽位
          // 摘除），但必须留痕 —— 静默吞掉会让「为什么上一轮没起来」无从排查。
          logger.warn('[openai-gateway] 关闭时底层 server 报错（通常意味着它从未成功监听），已忽略')
        }
      } finally {
        if (idleSweeper !== undefined) clearInterval(idleSweeper)
      }
      logger.info('[openai-gateway] 已关闭')
    },

    /**
     * 只交出监听端口，**不 abort 在途请求**（见接口注释的完整理由）。
     *
     * ⚠️ 必须**同步**完成：换绑路径要求「交端口」与「新实例 listen」之间尽可能近，
     * 中间再让出事件循环会把空窗期放大。
     */
    detachListen(): void {
      if (pendingStart !== undefined) {
        pendingStart.cancel()
        pendingStart = undefined
      }
      const current = server
      if (current === undefined) return
      // ⚠️⚠️ **句柄必须保留**（对抗审计 P0）：`server` 是 `close()` 唯一能调
      // `closeAllConnections()` 强制断开的抓手。上一版这里置了 `server = undefined`，
      // 于是已 detach 的实例在 `close()` 里走 `closeActiveOnly()` —— **只 abort
      // 不断连**，而上游卡住时 abort 永远读不到 ⇒ socket 永久泄漏、客户端永久静默。
      // 只把 `listening` 置 false（表示「不再 accept」）。
      listening = false
      // 只清空闲连接：它们不承载在途响应，却会让 close 回调等满 keepAliveTimeout。
      if (typeof current.closeIdleConnections === 'function') current.closeIdleConnections()
      // 停止 accept 并释放端口；回调里的错误按契约忽略（未监听时会有
      // `Server is not running.`，不影响任何状态）。
      try {
        current.close(() => {})
      } catch { /* 已关闭，忽略 */ }
      logger.info('[openai-gateway] 已交出监听端口（在途请求继续跑）')
    },
    address(): { host: string; port: number } {
      return { host: config.host, port: boundPort }
    },
    apiKey,
  }
}
