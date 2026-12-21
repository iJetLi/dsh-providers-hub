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

import { createHash, createHmac, randomUUID } from 'node:crypto'
import type { DoubaoCredential } from './doubao.js'
import {
  DOUBAO_WEB_BASE_URL,
  doubaoErrorText,
  doubaoHeaders,
  doubaoQuery,
  doubaoUpstreamReasonOf,
  parseDoubaoEnvelope,
} from './doubao-upstream.js'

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
  options?: { signal?: AbortSignal; fetchImpl?: typeof fetch },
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

export interface DoubaoImageUploadOptions {
  signal?: AbortSignal
  timeoutMs?: number
  fetchImpl?: typeof fetch
  now?: () => number
}

const DOUBAO_PREPARE_UPLOAD_PATH = '/alice/resource/prepare_upload'
const DOUBAO_IMAGEX_ENDPOINT = 'https://www.doubao.com/top/v1'
const DOUBAO_IMAGEX_PATHNAME = '/top/v1'
const DOUBAO_IMAGEX_REGION = 'cn-north-1'
const DOUBAO_IMAGEX_SERVICE = 'imagex'
const DOUBAO_IMAGEX_VERSION = '2018-08-01'
const DOUBAO_IMAGE_UPLOAD_TIMEOUT_MS = 60_000
const DOUBAO_CLOCK_SKEW_THRESHOLD_MS = 60_000

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i += 1) {
    let c = i
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[i] = c >>> 0
  }
  return table
})()

export function doubaoCrc32Hex(data: Uint8Array): string {
  let crc = 0xffffffff
  for (let i = 0; i < data.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8)
  }
  return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0')
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function hmacSha256(key: string | Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest()
}

export function signDoubaoImageXRequest(params: {
  method: 'GET' | 'POST'
  pathname: string
  query: Readonly<Record<string, string>>
  body?: string
  accessKey: string
  secretKey: string
  sessionToken: string
  date: Date
  region?: string
  service?: string
}): { queryString: string; headers: Record<string, string> } {
  const region = params.region ?? DOUBAO_IMAGEX_REGION
  const service = params.service ?? DOUBAO_IMAGEX_SERVICE
  const amzDate = params.date.toISOString().replace(/[:-]|\.\d{3}/g, '')
  const dateStamp = amzDate.slice(0, 8)
  const payloadHash = sha256Hex(params.body ?? '')
  const queryString = Object.entries(params.query)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${encodeRfc3986(key)}=${encodeRfc3986(value)}`)
    .join('&')
  const headersToSign: Array<[string, string]> = params.method === 'POST'
    ? [
        ['x-amz-content-sha256', payloadHash],
        ['x-amz-date', amzDate],
        ['x-amz-security-token', params.sessionToken],
      ]
    : [
        ['x-amz-date', amzDate],
        ['x-amz-security-token', params.sessionToken],
      ]
  const canonicalHeaders = headersToSign.map(([name, value]) => `${name}:${value}\n`).join('')
  const signedHeaders = headersToSign.map(([name]) => name).join(';')
  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`
  const canonicalRequest = [
    params.method,
    params.pathname,
    queryString,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n')
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n')
  const kDate = hmacSha256(`AWS4${params.secretKey}`, dateStamp)
  const kRegion = hmacSha256(kDate, region)
  const kService = hmacSha256(kRegion, service)
  const kSigning = hmacSha256(kService, 'aws4_request')
  const signature = hmacSha256(kSigning, stringToSign).toString('hex')
  const headers: Record<string, string> = {
    'X-Amz-Date': amzDate,
    'x-amz-security-token': params.sessionToken,
    Authorization: `AWS4-HMAC-SHA256 Credential=${params.accessKey}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  }
  if (params.method === 'POST') {
    headers['X-Amz-Content-Sha256'] = payloadHash
  }
  return { queryString, headers }
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function parseServerTimestampMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 1e12 ? value : value * 1000
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const trimmed = value.trim()
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const numeric = Number(trimmed)
      if (Number.isFinite(numeric)) return numeric > 1e12 ? numeric : numeric * 1000
    }
    const parsed = Date.parse(trimmed)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

function imageXErrorMessage(payload: unknown): string | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined
  const error = (payload as { ResponseMetadata?: { Error?: unknown } }).ResponseMetadata?.Error
  if (typeof error !== 'object' || error === null) return undefined
  const record = error as { Code?: unknown; Message?: unknown }
  const code = nonEmptyString(record.Code)
  const message = nonEmptyString(record.Message)?.slice(0, 200)
  if (code !== undefined && message !== undefined) return `${code}: ${message}`
  return message ?? code ?? '未知错误'
}

export async function uploadDoubaoImages(
  credential: DoubaoCredential,
  images: readonly DoubaoImageSource[],
  options: DoubaoImageUploadOptions = {},
): Promise<readonly DoubaoImageAttachment[]> {
  if (images.length === 0) return []
  if (typeof credential.cookie !== 'string' || credential.cookie.length === 0) {
    throw new Error('豆包图片上传需要有效的账号 Cookie')
  }
  const fetchImpl = options.fetchImpl ?? fetch
  const now = options.now ?? Date.now
  const timeout = AbortSignal.timeout(options.timeoutMs ?? DOUBAO_IMAGE_UPLOAD_TIMEOUT_MS)
  const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout])
  signal.throwIfAborted()
  let stage = '准备图片上传凭据'
  try {
    const prepareHeaders = doubaoHeaders(credential.cookie, { 'Content-Type': 'application/json' })
    const prepareUrl = `${DOUBAO_WEB_BASE_URL}${DOUBAO_PREPARE_UPLOAD_PATH}?${doubaoQuery(credential).toString()}`
    const prepareRes = await fetchImpl(prepareUrl, {
      method: 'POST',
      headers: prepareHeaders,
      body: JSON.stringify({ tenant_id: '5', scene_id: '5', resource_type: 2 }),
      signal,
    })
    const prepareText = await prepareRes.text()
    if (!prepareRes.ok) {
      const reason = doubaoUpstreamReasonOf(prepareText)
      throw new Error(`豆包图片上传：准备上传凭据失败（HTTP ${prepareRes.status}${reason.length > 0 ? `：${reason}` : ''}）`)
    }
    const prepareEnvelope = parseDoubaoEnvelope(prepareText)
    if (prepareEnvelope === undefined || prepareEnvelope.code !== 0) {
      const detail = doubaoErrorText(prepareEnvelope)
      throw new Error(`豆包图片上传：准备上传凭据失败${detail.length > 0 ? `（${detail}）` : ''}`)
    }
    const prepareData = prepareEnvelope.data as {
      service_id?: unknown
      upload_auth_token?: {
        access_key?: unknown
        secret_key?: unknown
        session_token?: unknown
        current_time?: unknown
      }
    } | null | undefined
    const serviceId = nonEmptyString(prepareData?.service_id)
    const token = prepareData?.upload_auth_token
    const accessKey = nonEmptyString(token?.access_key)
    const secretKey = nonEmptyString(token?.secret_key)
    const sessionToken = nonEmptyString(token?.session_token)
    if (serviceId === undefined || accessKey === undefined || secretKey === undefined || sessionToken === undefined) {
      throw new Error('豆包图片上传：准备上传凭据返回缺少必要字段')
    }
    const localNowMs = now()
    const serverTimeMs = parseServerTimestampMs(token?.current_time)
    const clockSkewMs = serverTimeMs !== undefined && Math.abs(serverTimeMs - localNowMs) > DOUBAO_CLOCK_SKEW_THRESHOLD_MS
      ? serverTimeMs - localNowMs
      : 0
    const imageXBaseHeaders: Record<string, string> = {
      'User-Agent': prepareHeaders['User-Agent']!,
      Referer: 'https://www.doubao.com/chat/',
      cookie: credential.cookie,
    }
    const uploaded: DoubaoImageAttachment[] = []
    for (let index = 0; index < images.length; index += 1) {
      signal.throwIfAborted()
      const image = images[index]!
      const label = `第 ${index + 1} 张图片`
      const fileExtension = image.format.startsWith('.') ? image.format : `.${image.format}`
      stage = `申请${label}上传地址`
      const applySigned = signDoubaoImageXRequest({
        method: 'GET',
        pathname: DOUBAO_IMAGEX_PATHNAME,
        query: {
          Action: 'ApplyImageUpload',
          Version: DOUBAO_IMAGEX_VERSION,
          ServiceId: serviceId,
          FileSize: String(image.data.byteLength),
          FileExtension: fileExtension,
        },
        accessKey,
        secretKey,
        sessionToken,
        date: new Date(now() + clockSkewMs),
      })
      const applyRes = await fetchImpl(`${DOUBAO_IMAGEX_ENDPOINT}?${applySigned.queryString}`, {
        method: 'GET',
        headers: { ...imageXBaseHeaders, ...applySigned.headers },
        signal,
      })
      const applyText = await applyRes.text()
      if (!applyRes.ok) {
        const reason = doubaoUpstreamReasonOf(applyText)
        throw new Error(`豆包图片上传：${label}申请上传地址失败（HTTP ${applyRes.status}${reason.length > 0 ? `：${reason}` : ''}）`)
      }
      let applyJson: Record<string, unknown> | undefined
      try { applyJson = JSON.parse(applyText) as Record<string, unknown> } catch { applyJson = undefined }
      const applyErr = imageXErrorMessage(applyJson)
      if (applyErr !== undefined) {
        throw new Error(`豆包图片上传：${label}申请上传地址失败（${applyErr}）`)
      }
      const uploadAddress = (applyJson?.Result as { UploadAddress?: unknown } | undefined)?.UploadAddress as {
        SessionKey?: unknown
        UploadHosts?: unknown
        StoreInfos?: unknown
      } | undefined
      const sessionKey = nonEmptyString(uploadAddress?.SessionKey)
      const uploadHost = Array.isArray(uploadAddress?.UploadHosts)
        ? nonEmptyString(uploadAddress.UploadHosts[0])
        : undefined
      const storeInfo = Array.isArray(uploadAddress?.StoreInfos)
        ? uploadAddress.StoreInfos[0] as { StoreUri?: unknown; Auth?: unknown } | undefined
        : undefined
      const storeUri = nonEmptyString(storeInfo?.StoreUri)
      const auth = nonEmptyString(storeInfo?.Auth)
      if (sessionKey === undefined || uploadHost === undefined || storeUri === undefined || auth === undefined) {
        throw new Error(`豆包图片上传：${label}申请上传地址返回缺少必要字段`)
      }

      stage = `上传${label}到对象存储`
      const normalizedHost = uploadHost.replace(/^https?:\/\//i, '').replace(/\/+$/, '')
      const bodyBytes = Buffer.from(image.data.buffer, image.data.byteOffset, image.data.byteLength)
      const tosRes = await fetchImpl(`https://${normalizedHost}/upload/v1/${storeUri}`, {
        method: 'POST',
        headers: {
          Authorization: auth,
          'Content-CRC32': doubaoCrc32Hex(image.data),
          'Content-Type': 'application/octet-stream',
        },
        body: bodyBytes,
        signal,
      })
      const tosText = await tosRes.text()
      if (!tosRes.ok) {
        throw new Error(`豆包图片上传：${label}对象存储返回 HTTP ${tosRes.status}`)
      }
      if (tosText.length > 0) {
        let tosJson: { code?: unknown; message?: unknown } | undefined
        try { tosJson = JSON.parse(tosText) as { code?: unknown; message?: unknown } } catch { tosJson = undefined }
        if (typeof tosJson?.code === 'number' && tosJson.code !== 2000 && tosJson.code !== 0) {
          const message = nonEmptyString(tosJson.message)?.slice(0, 200)
          throw new Error(`豆包图片上传：${label}对象存储上传失败（code ${tosJson.code}${message !== undefined ? `：${message}` : ''}）`)
        }
      }

      stage = `提交${label}上传结果`
      const commitBody = JSON.stringify({ SessionKey: sessionKey })
      const commitSigned = signDoubaoImageXRequest({
        method: 'POST',
        pathname: DOUBAO_IMAGEX_PATHNAME,
        query: {
          Action: 'CommitImageUpload',
          Version: DOUBAO_IMAGEX_VERSION,
          ServiceId: serviceId,
        },
        body: commitBody,
        accessKey,
        secretKey,
        sessionToken,
        date: new Date(now() + clockSkewMs),
      })
      const commitRes = await fetchImpl(`${DOUBAO_IMAGEX_ENDPOINT}?${commitSigned.queryString}`, {
        method: 'POST',
        headers: {
          ...imageXBaseHeaders,
          ...commitSigned.headers,
          'Content-Type': 'application/json',
        },
        body: commitBody,
        signal,
      })
      const commitText = await commitRes.text()
      if (!commitRes.ok) {
        const reason = doubaoUpstreamReasonOf(commitText)
        throw new Error(`豆包图片上传：${label}提交上传结果失败（HTTP ${commitRes.status}${reason.length > 0 ? `：${reason}` : ''}）`)
      }
      let commitJson: Record<string, unknown> | undefined
      try { commitJson = JSON.parse(commitText) as Record<string, unknown> } catch { commitJson = undefined }
      const commitErr = imageXErrorMessage(commitJson)
      if (commitErr !== undefined) {
        throw new Error(`豆包图片上传：${label}提交上传结果失败（${commitErr}）`)
      }
      const pluginResults = (commitJson?.Result as { PluginResult?: unknown } | undefined)?.PluginResult
      const plugin = Array.isArray(pluginResults)
        ? pluginResults[0] as {
            ImageUri?: unknown
            ImageWidth?: unknown
            ImageHeight?: unknown
            ImageFormat?: unknown
          } | undefined
        : undefined
      const uri = nonEmptyString(plugin?.ImageUri) ?? storeUri
      const width = typeof plugin?.ImageWidth === 'number' && plugin.ImageWidth > 0
        ? plugin.ImageWidth
        : undefined
      const height = typeof plugin?.ImageHeight === 'number' && plugin.ImageHeight > 0
        ? plugin.ImageHeight
        : undefined
      const format = nonEmptyString(plugin?.ImageFormat) ?? image.format
      uploaded.push({
        sourceId: image.sourceId,
        uri,
        name: image.name,
        format,
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
      })
    }
    return uploaded
  } catch (error) {
    if (options.signal?.aborted) throw error
    if (error instanceof Error && error.name === 'TimeoutError') {
      const wrapped = new Error(`豆包图片上传超时：${stage}`)
      wrapped.name = 'TimeoutError'
      Object.assign(wrapped, { cause: error })
      throw wrapped
    }
    throw error
  }
}
