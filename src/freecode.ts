/**
 * Freecode 官方桌面端本地中继：配置读取、校验与脱敏。
 *
 * ## 安全边界
 *
 * - 只读官方桌面端生成的 `opencode.json` 中的 relay 地址、临时 relayKey 与模型元数据；
 *   不读取 `session.json`、Cookie、令牌或账号信息。
 * - relayKey **只发往本机回环地址**：`baseURL` 不是 `http://127.0.0.1|localhost|[::1]`
 *   时直接拒绝，避免配置文件被替换后把密钥外泄到远端。
 * - relayKey 不写日志、不落 Jet Hub 凭据库；每次现读配置，桌面端重启换端口/密钥后自动跟上。
 * - **上游回显也要脱敏**：错误体可能把被拒的 key 原样回显（`invalid key …`），故所有
 *   进入 `LlmError` / 日志的文本都必须先过 {@link redactFreecodeSecrets}。
 *
 * @module freecode
 */

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { FREECODE, type FreecodeModel, type FreecodeProduct } from './freecode-product.js'

/** 官方桌面端本地中继的已校验配置。 */
export interface FreecodeRelayConfig {
  /** 已去掉尾斜杠的 `http://127.0.0.1:<port>/v1`。 */
  readonly baseURL: string
  /** 桌面端每次启动生成的临时 Bearer 密钥（仅驻留内存）。 */
  readonly apiKey: string
  /** 目录里的模型；官方配置没给模型时是**空数组**（绝不编造）。 */
  readonly models: readonly FreecodeModel[]
  /** 裸模型 id（不含 `freecode/` 前缀）；目录为空时是空串。 */
  readonly defaultModel: string
  readonly configPath: string
}

/** 中继配置不可用（未安装/未运行/格式变化/非本机地址）。 */
export class FreecodeRelayUnavailableError extends Error {
  constructor(
    message: string,
    readonly code: 'not-found' | 'invalid' | 'unsafe-origin',
  ) {
    super(message)
    this.name = 'FreecodeRelayUnavailableError'
  }
}

/**
 * 官方桌面端配置文件路径**候选**（按顺序尝试）。
 *
 * 未设 `FREECODE_HOME` 时只有默认路径一个候选；设了则先试「它替换
 * `~/.freecode/native/desktop`」与「它替换 `~/.freecode`」两种布局
 * （依据见 `FreecodeProduct.homeOverrideRelativePaths` 的注释）。
 */
export function freecodeRelayConfigCandidates(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
  product: FreecodeProduct = FREECODE,
): string[] {
  const override = env[product.homeEnv]?.trim()
  if (override !== undefined && override.length > 0) {
    return product.homeOverrideRelativePaths.map((parts) => join(override, ...parts))
  }
  return [join(home, ...product.relayConfigRelativePath)]
}

/** 默认（第一个）候选路径；保留此导出供错误文案与既有调用方使用。 */
export function freecodeRelayConfigPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
  product: FreecodeProduct = FREECODE,
): string {
  return freecodeRelayConfigCandidates(env, home, product)[0]!
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined
}

/**
 * 校验 baseURL 是否指向本机回环 HTTP 中继。
 *
 * 只允许 `http:`：官方中继是明文回环 HTTP；拒绝带用户信息、查询串或片段的地址。
 */
export function isFreecodeLoopbackRelayUrl(raw: string): boolean {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return false
  }
  if (url.protocol !== 'http:') return false
  if (url.username !== '' || url.password !== '') return false
  if (url.search !== '' || url.hash !== '') return false
  return url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]' || url.hostname === '::1'
}

/**
 * 把文本里出现的凭据抹掉（**上游回显防线**）。
 *
 * 覆盖两种形态：① 明文 key 本身；② `Bearer <任意>` 形式（中继/网关可能在 401/403
 * 回显被拒的 Authorization）。处理顺序要紧：先抹 `Bearer …`，再抹裸 key —— 反过来的话
 * `Bearer <key>` 会先被替换成 `Bearer [redacted]` 之后第二轮又命中不到裸 key
 *（那其实无害，但先抹 Bearer 能让 `Bearer` 前缀也一起消失，输出更干净）。
 */
export function redactFreecodeSecrets(text: string, apiKey?: string): string {
  let out = text.replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [redacted]')
  const key = apiKey?.trim()
  if (key !== undefined && key.length > 0) {
    // 不用正则：key 可能含正则元字符，`split/join` 是纯字面量替换。
    out = out.split(key).join('[redacted]')
  }
  return out
}

/**
 * 解析官方 `opencode.json`。只读取 `providers.freecode` 与顶层 `model`，
 * 其余字段（plugins 里的 relayKey、account 等）一律忽略且不复制进返回值。
 */
export function parseFreecodeRelayConfig(
  raw: unknown,
  configPath = '',
  product: FreecodeProduct = FREECODE,
): FreecodeRelayConfig {
  if (!isRecord(raw)) throw new FreecodeRelayUnavailableError('Freecode 桌面端配置不是 JSON 对象', 'invalid')
  const providers = raw['providers']
  const provider = isRecord(providers) ? providers['freecode'] : undefined
  if (!isRecord(provider)) {
    throw new FreecodeRelayUnavailableError('Freecode 桌面端配置中没有 providers.freecode（请更新或重新登录官方桌面端）', 'invalid')
  }
  const settings = isRecord(provider['settings']) ? provider['settings'] : undefined
  const rawBaseURL = settings?.['baseURL']
  const apiKey = settings?.['apiKey']
  if (typeof rawBaseURL !== 'string' || rawBaseURL.trim() === '') {
    throw new FreecodeRelayUnavailableError('Freecode 桌面端配置缺少中继地址', 'invalid')
  }
  if (typeof apiKey !== 'string' || apiKey.trim() === '') {
    throw new FreecodeRelayUnavailableError('Freecode 桌面端配置缺少中继密钥（请确认官方桌面端已登录）', 'invalid')
  }
  const baseURL = rawBaseURL.trim().replace(/\/+$/, '')
  if (!isFreecodeLoopbackRelayUrl(baseURL)) {
    throw new FreecodeRelayUnavailableError('Freecode 中继地址不是本机回环 HTTP，已拒绝发送凭据', 'unsafe-origin')
  }

  const models: FreecodeModel[] = []
  const seen = new Set<string>()
  const rawModels = provider['models']
  if (isRecord(rawModels)) {
    for (const [id, value] of Object.entries(rawModels)) {
      const trimmed = id.trim()
      if (trimmed === '' || seen.has(trimmed)) continue
      seen.add(trimmed)
      const meta = isRecord(value) ? value : {}
      const name = typeof meta['name'] === 'string' && meta['name'].trim() !== '' ? meta['name'].trim() : trimmed
      const limit = isRecord(meta['limit']) ? meta['limit'] : {}
      const contextWindow = positiveNumber(limit['context'])
      const maxTokens = positiveNumber(limit['output'])
      const capabilities = isRecord(meta['capabilities']) ? meta['capabilities'] : {}
      const inputs = Array.isArray(capabilities['input']) ? capabilities['input'] : []
      models.push({
        id: trimmed,
        name,
        ...(contextWindow === undefined ? {} : { contextWindow }),
        ...(maxTokens === undefined ? {} : { maxTokens }),
        ...(inputs.includes('image') ? { supportsImage: true } : {}),
      })
    }
  }
  /**
   * ⚠️ **目录为空就如实为空**，不回落到内置列表。
   *
   * 曾经的兜底表（`free` / `muse-ember`）与「不编造在线目录」这条约定**直接矛盾**：
   * 上游模型按账号、地区、活动变化（社区实测同一时间不同账号看到的目录都不同），
   * 编一份静态表只会让选择器里出现**上游根本不认**的模型 id。
   * 空目录的后果是「选择器里没有 Freecode」，那是**诚实**的。
   */
  const rawDefault = typeof raw['model'] === 'string' ? raw['model'].trim() : ''
  const defaultCandidate = rawDefault.startsWith('freecode/') ? rawDefault.slice('freecode/'.length) : rawDefault
  const defaultModel = models.some((m) => m.id === defaultCandidate) ? defaultCandidate : (models[0]?.id ?? '')
  return { baseURL, apiKey: apiKey.trim(), models, defaultModel, configPath }
}

/** 同步读取并校验本机官方桌面端中继配置；失败抛出 {@link FreecodeRelayUnavailableError}。 */
export function readFreecodeRelayConfigSync(options: {
  env?: Readonly<Record<string, string | undefined>>
  home?: string
  configPath?: string
  product?: FreecodeProduct
} = {}): FreecodeRelayConfig {
  const product = options.product ?? FREECODE
  const candidates = options.configPath !== undefined
    ? [options.configPath]
    : freecodeRelayConfigCandidates(options.env, options.home, product)

  // 记录「找到了文件但内容有问题」的那一次：它比「文件不存在」更有诊断价值。
  let firstContentError: FreecodeRelayUnavailableError | undefined
  for (const configPath of candidates) {
    let text: string
    try {
      text = readFileSync(configPath, 'utf8')
    } catch {
      continue
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new FreecodeRelayUnavailableError(
        `Freecode 桌面端配置不是合法 JSON（${configPath}；桌面端可能正在启动，请稍后重试）`,
        'invalid',
      )
    }
    try {
      return parseFreecodeRelayConfig(parsed, configPath, product)
    } catch (error) {
      if (error instanceof FreecodeRelayUnavailableError) {
        firstContentError ??= error
        continue
      }
      throw error
    }
  }
  if (firstContentError !== undefined) throw firstContentError
  throw new FreecodeRelayUnavailableError(
    '未找到本机 Freecode 桌面端中继配置。请安装、启动并登录官方 Freecode 桌面端后重试。',
    'not-found',
  )
}

/** 同步读取，失败返回 `{ error }` 而不抛错（目录查询用）。 */
export function tryReadFreecodeRelayConfigSync(options: Parameters<typeof readFreecodeRelayConfigSync>[0] = {}): {
  config?: FreecodeRelayConfig
  error?: FreecodeRelayUnavailableError
} {
  try {
    return { config: readFreecodeRelayConfigSync(options) }
  } catch (error) {
    return {
      error: error instanceof FreecodeRelayUnavailableError
        ? error
        : new FreecodeRelayUnavailableError(error instanceof Error ? error.message : String(error), 'invalid'),
    }
  }
}
