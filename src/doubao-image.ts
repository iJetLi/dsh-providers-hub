/**
 * 豆包图片输入：附件块构造与官方页面上传。
 *
 * 豆包 `/chat/completion` 不接受 base64 图片字段。图片必须先经官方页面的
 * 上传器写入对象存储，再以 `block_type: 10052` 引用返回的资源 URI。
 * 本模块用一次性 ChromiumSession 驱动官方页面，上传批次结束后立即释放；
 * 不启动常驻 relay，也不主动把 Cookie 写入日志或独立临时文件；浏览器自己的
 * 一次性 profile 由 `dispose()` 清理。
 *
 * 协议依据：dsh-connect-doubao-plus 2026-12-06 抓包及其真机图片通路。
 *
 * @module src/doubao-image.ts
 */

import { randomUUID } from 'node:crypto'
import { unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { DoubaoCredential } from './doubao.js'
import {
  ChromiumSession,
  type CdpConnection,
  type CdpEvent,
} from './chromium-session.js'

/**
 * 按用户明确要求全量开放：目录模型与手填模型**一律**声明 `['text','image']`。
 *
 * ⚠️ 这是**产品决策**（主理人 2026-12-18 定），不是能力探测结果 —— 理由与登记见
 * `tests/unit/model-catalog-parity.spec.ts` 的 `DECLARE_IMAGE_FOR_UNKNOWN`：
 * 豆包是聚合网关，图片经官方页面上传后以 `block_type:10052` 附件块下发，
 * 客户端**无法**按模型判定是否收图。宁可放行（失败由上游/用户可见告警暴露）。
 *
 * ⚠️ **客户端准入只有「模态声明」这一层**：原先那个恒为 true 的准入函数与它
 * 后面那段 `throw` 分支是死代码（恒不触发），已删除。运行时的补偿是
 * `DOUBAO_IMAGE_VERIFIED_MODELS` 告警（见适配器发图前的那条 `warn`）——
 * **只告警、不拦截**。
 */
export function doubaoInputModalities(_modelId: string): Array<'text' | 'image'> {
  return ['text', 'image']
}

/**
 * 经**真机识图实测**确认收图的模型 id（其余 11 个目录模型与手填 id 未实测）。
 *
 * 用途**只有一个**：发图前若模型不在此清单内，打一条 `warn` 让「上游可能忽略图片」
 * 这件事在日志里可见。**不改行为** —— 不抛错、不拦截、不改 finish。
 */
export const DOUBAO_IMAGE_VERIFIED_MODELS: readonly string[] = [
  '0',
  '3',
  '9',
  'seed-lite-7b',
  'person-minimax-m4',
]

/** 与官方输入框一致的单图 / 单轮上限。 */
export const DOUBAO_IMAGE_MAX_BYTES = 10 * 1024 * 1024
export const DOUBAO_IMAGE_MAX_PER_TURN = 6

/** 请求版图片预算：优先由 DSH 附件服务缩放，取不到时才回退原图。 */
export const DOUBAO_IMAGE_PIXEL_BUDGET = 1_568 * 1_568
export const DOUBAO_IMAGE_REQUEST_MAX_BYTES = 1_200 * 1024

/** 已从 DSH 附件服务读出、等待上传的一张图片。 */
export interface DoubaoImageSource {
  readonly sourceId: string
  readonly data: Uint8Array
  readonly mediaType: string
  readonly format: string
  readonly name: string
}

/** 已上传、可放进 `10052` 附件块的一张图片。 */
export interface DoubaoImageAttachment {
  /** 对应 DSH 附件 id；用于避免提示词再把本轮实图写成 omitted。 */
  readonly sourceId?: string
  readonly uri: string
  readonly name?: string
  readonly width?: number
  readonly height?: number
  readonly format?: string
}

export type DoubaoImageUploader = (
  credential: DoubaoCredential,
  images: readonly DoubaoImageSource[],
  options?: { signal?: AbortSignal },
) => Promise<readonly DoubaoImageAttachment[]>

const FORMAT_OF_MEDIA_TYPE: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpeg',
  'image/jpg': 'jpeg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
}

export function doubaoImageFormat(mediaType: string | undefined): string | undefined {
  return FORMAT_OF_MEDIA_TYPE[(mediaType ?? '').toLowerCase()]
}

/**
 * 与文本块并列的图片附件块。
 *
 * 这些状态字段一个都不能省：参考实现的抓包对照显示，缺字段时服务端可能
 * 接受请求却忽略附件，症状正是「模型说看不到图片」。
 */
export function buildDoubaoImageAttachmentBlock(
  images: readonly DoubaoImageAttachment[],
): Record<string, unknown> {
  return {
    block_type: 10052,
    block_id: randomUUID(),
    parent_id: '',
    meta_info: [],
    extra_info: {},
    append_fields: [],
    content: {
      attachment_block: {
        attachments: images.map((image) => ({
          type: 1,
          identifier: randomUUID(),
          image: {
            name: image.name ?? 'image.png',
            uri: image.uri,
            image_ori: {
              url: '',
              width: image.width ?? 0,
              height: image.height ?? 0,
              format: image.format ?? 'png',
              url_formats: {},
            },
          },
          parse_state: 0,
          review_state: 1,
          upload_status: 1,
          progress: 100,
          src: '',
        })),
      },
      pc_event_block: '',
    },
  }
}

interface DoubaoCookieParam {
  name: string
  value: string
  domain: string
  path: string
  secure: boolean
  httpOnly: boolean
}

/** 把凭据里的 Cookie 请求头转换成浏览器级 `Storage.setCookies` 参数。 */
export function doubaoCookieParams(cookieHeader: string): DoubaoCookieParam[] {
  const out: DoubaoCookieParam[] = []
  for (const item of cookieHeader.split(';')) {
    const trimmed = item.trim()
    const equals = trimmed.indexOf('=')
    if (equals <= 0) continue
    const name = trimmed.slice(0, equals).trim()
    const value = trimmed.slice(equals + 1).trim()
    if (name.length === 0) continue
    // 沿用本仓旧签到页面腿的真机注入映射：msToken 不在 doubao.com 域；
    // 其余 Cookie 也不能一律写成 secure，否则与浏览器实际登录态不一致。
    const domain = name === 'msToken' ? '.bytedance.com' : '.doubao.com'
    const secure = name.endsWith('_ss')
      || name === 'ttwid' || name === 'sid_ucp_v1' || name === 'ssid_ucp_v1'
    out.push({ name, value, domain, path: '/', secure, httpOnly: false })
  }
  return out
}

const DOUBAO_UPLOAD_PATH = '/upload/v1/'

/** 从对象存储上传 URL 提取聊天附件真正需要的资源 URI。 */
export function doubaoUploadUriOf(url: string): string | undefined {
  const at = url.indexOf(DOUBAO_UPLOAD_PATH)
  if (at === -1) return undefined
  const uri = url.slice(at + DOUBAO_UPLOAD_PATH.length).split('?')[0] ?? ''
  return uri.includes('/') ? uri : undefined
}

/** 上传器依赖的最小 CDP / Chromium 接口，便于用真实事件序列做离线回归。 */
export interface DoubaoImageUploadSession {
  cdp: Pick<CdpConnection, 'send' | 'subscribe'> | undefined
  start(): Promise<void>
  dispose(): void
}

export interface DoubaoImageUploadOptions {
  signal?: AbortSignal
  timeoutMs?: number
  /** 仅测试注入；生产缺省创建一次性隐藏 Chromium。 */
  sessionFactory?: () => DoubaoImageUploadSession
}

const DOUBAO_CHAT_PAGE_URL = 'https://www.doubao.com/chat/'
const DOUBAO_IMAGE_UPLOAD_TIMEOUT_MS = 120_000
const CDP_CALL_TIMEOUT_MS = 15_000

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('豆包图片上传已取消')
}

async function withAbort<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return await operation
  if (signal.aborted) throw abortReason(signal)
  let onAbort: (() => void) | undefined
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(abortReason(signal))
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([operation, aborted])
  } finally {
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
  }
}

async function sleep(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(abortReason(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

async function composerRect(
  call: (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<unknown>,
  pageSessionId: string,
  signal: AbortSignal,
): Promise<{ x: number; y: number }> {
  for (;;) {
    signal.throwIfAborted()
    const probe = await call('Runtime.evaluate', {
      expression: `(() => {
        const el = document.querySelector('.ProseMirror') || document.querySelector('[contenteditable="true"]')
        if (!el) return null
        const r = el.getBoundingClientRect()
        if (!r.width || !r.height) return null
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
      })()`,
      returnByValue: true,
    }, pageSessionId) as { result?: { value?: { x?: unknown; y?: unknown } | null } }
    const value = probe.result?.value
    if (typeof value?.x === 'number' && typeof value.y === 'number') {
      return { x: value.x, y: value.y }
    }
    await sleep(250, signal)
  }
}

/**
 * 上传一批图片并返回资源 URI。
 *
 * 合成 ClipboardEvent 会被 `isTrusted` 检查拒绝，因此使用 CDP 的真实拖放。
 * 与参考实现相比，这里还多等 `responseReceived + loadingFinished`：一次性
 * 浏览器若在上传请求刚发出时就被销毁，可能把对象存储上传一并取消。
 */
export async function uploadDoubaoImagesViaBrowser(
  credential: DoubaoCredential,
  images: readonly DoubaoImageSource[],
  options: DoubaoImageUploadOptions = {},
): Promise<readonly DoubaoImageAttachment[]> {
  if (images.length === 0) return []
  if (typeof credential.cookie !== 'string' || credential.cookie.length === 0) {
    throw new Error('豆包图片上传需要有效的账号 Cookie')
  }
  const timeout = AbortSignal.timeout(options.timeoutMs ?? DOUBAO_IMAGE_UPLOAD_TIMEOUT_MS)
  const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout])
  signal.throwIfAborted()
  const session = (options.sessionFactory ?? (() => new ChromiumSession({
    hideWindow: true,
    profilePrefix: 'doubao-image-upload-',
    label: '豆包图片上传',
    notFoundHint: '（图片需经豆包官方页面上传，需要 Chromium 内核浏览器）',
    overrideEnvName: 'DOUBAO_CHROME_PATH',
  })))()
  let stage = '启动浏览器'
  try {
    stage = '启动浏览器'
    await withAbort(session.start(), signal)
    const cdp = session.cdp
    if (cdp === undefined) throw new Error('豆包图片上传：浏览器调试通道未就绪')
    const call = (
      method: string,
      params: Record<string, unknown> = {},
      sessionId?: string,
    ): Promise<unknown> => withAbort(
      cdp.send(method, params, CDP_CALL_TIMEOUT_MS, sessionId),
      signal,
    )
    stage = '注入账号 Cookie'
    await call('Storage.setCookies', { cookies: doubaoCookieParams(credential.cookie) })
    stage = '创建官方聊天页面'
    const created = await call('Target.createTarget', { url: DOUBAO_CHAT_PAGE_URL }) as { targetId?: unknown }
    if (typeof created.targetId !== 'string') throw new Error('豆包图片上传：无法创建官方聊天页面')
    const attached = await call('Target.attachToTarget', {
      targetId: created.targetId,
      flatten: true,
    }) as { sessionId?: unknown }
    if (typeof attached.sessionId !== 'string') throw new Error('豆包图片上传：无法连接官方聊天页面')
    const pageSessionId = attached.sessionId
    stage = '启用页面调试事件'
    await call('Page.enable', {}, pageSessionId)
    await call('Network.enable', {}, pageSessionId)
    await call('Runtime.enable', {}, pageSessionId)

    const uploaded: DoubaoImageAttachment[] = []
    for (const image of images) {
      signal.throwIfAborted()
      const file = join(tmpdir(), `dsh-doubao-image-${Date.now()}-${randomUUID()}.${image.format}`)
      let unsubscribe: (() => void) | undefined
      try {
        writeFileSync(file, image.data)
        let requestId: string | undefined
        let uri: string | undefined
        let responseOk = false
        let responseStatus: number | undefined
        let completed = false
        let failure: string | undefined
        unsubscribe = cdp.subscribe((event: CdpEvent) => {
          if (event.sessionId !== pageSessionId) return
          if (event.method === 'Network.requestWillBeSent') {
            const params = event.params as {
              requestId?: unknown
              request?: { method?: unknown; url?: unknown }
            }
            const method = params.request?.method
            if (method !== 'POST' && method !== 'PUT') return
            const candidate = typeof params.request?.url === 'string'
              ? doubaoUploadUriOf(params.request.url)
              : undefined
            if (candidate === undefined || typeof params.requestId !== 'string') return
            requestId = params.requestId
            uri = candidate
            return
          }
          if (requestId === undefined || event.params.requestId !== requestId) return
          if (event.method === 'Network.responseReceived') {
            const status = (event.params.response as { status?: unknown } | undefined)?.status
            responseStatus = typeof status === 'number' ? status : undefined
            responseOk = typeof status === 'number' && status >= 200 && status < 300
            if (!responseOk) failure = `对象存储返回 HTTP ${String(status)}`
          } else if (event.method === 'Network.loadingFinished') {
            completed = responseOk
            if (!responseOk) failure ??= '上传响应未确认成功'
          } else if (event.method === 'Network.loadingFailed') {
            failure = '对象存储上传连接中断'
          }
        })
        stage = `等待第 ${uploaded.length + 1} 张图片的对话输入框`
        const rect = await composerRect(call, pageSessionId, signal)
        const data = { items: [], files: [file], dragOperationsMask: 1 }
        // 新页面可能先渲染输入框、后挂上传统处理器。第一次 drop 没产生任何
        // 上传请求时做有界重试；一旦见到请求就绝不重复拖放，避免重复附件。
        for (let attempt = 1; attempt <= 3 && requestId === undefined; attempt += 1) {
          for (const type of ['dragEnter', 'dragOver', 'drop']) {
            stage = `拖放第 ${uploaded.length + 1} 张图片（第 ${attempt} 次，${type}）`
            await call('Input.dispatchDragEvent', { type, x: rect.x, y: rect.y, data }, pageSessionId)
            await sleep(120, signal)
          }
          const retryDeadline = Date.now() + 2_500
          while (requestId === undefined && Date.now() < retryDeadline) {
            signal.throwIfAborted()
            stage = `等待第 ${uploaded.length + 1} 张图片的上传请求（第 ${attempt} 次拖放后）`
            await sleep(150, signal)
          }
        }
        stage = `等待第 ${uploaded.length + 1} 张图片的对象存储完成事件`
        while (!completed) {
          signal.throwIfAborted()
          if (failure !== undefined) throw new Error(`豆包图片上传失败：${failure}`)
          const detail = requestId === undefined
            ? '尚未捕获上传请求'
            : `已捕获上传请求，HTTP=${responseStatus ?? '待响应'}，完成事件=${completed ? '已到' : '未到'}`
          stage = `等待第 ${uploaded.length + 1} 张图片的对象存储完成事件（${detail}）`
          await sleep(150, signal)
        }
        if (uri === undefined) throw new Error('豆包图片上传没有返回资源 URI')
        uploaded.push({
          sourceId: image.sourceId,
          uri,
          name: image.name,
          format: image.format,
        })
      } finally {
        unsubscribe?.()
        try { unlinkSync(file) } catch { /* 临时目录最终会回收 */ }
      }
    }
    return uploaded
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') {
      const wrapped = new Error(`豆包图片上传超时：${stage}`)
      wrapped.name = 'TimeoutError'
      Object.assign(wrapped, { cause: error })
      throw wrapped
    }
    throw error
  } finally {
    session.dispose()
  }
}
