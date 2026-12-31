/**
 * Freecode 官方桌面端本地中继：配置读取与校验。
 *
 * ## 安全边界
 *
 * - 只读官方桌面端生成的 `opencode.json` 中的 relay 地址、临时 relayKey 与模型元数据；
 *   不读取 `session.json`、Cookie、令牌或账号信息。
 * - relayKey **只发往本机回环地址**：`baseURL` 不是 `http://127.0.0.1|localhost|[::1]`
 *   时直接拒绝，避免配置文件被替换后把密钥外泄到远端。
 * - relayKey 不写日志、不进错误文案、不落 Jet Hub 凭据库；每次现读配置，桌面端重启
 *   换端口/密钥后自动跟上。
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
  readonly models: readonly FreecodeModel[]
  /** 裸模型 id（不含 `freecode/` 前缀）。 */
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

/** 定位官方桌面端配置文件（支持 `FREECODE_HOME`，与官方运行时一致）。 */
export function freecodeRelayConfigPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
): string {
  const override = env[FREECODE.homeEnv]?.trim()
  if (override !== undefined && override.length > 0) {
    return join(override, 'config', 'opencode', 'opencode.json')
  }
  return join(home, ...FREECODE.relayConfigRelativePath)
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
  const catalog = models.length > 0 ? models : product.fallbackModels
  const rawDefault = typeof raw['model'] === 'string' ? raw['model'].trim() : ''
  const defaultCandidate = rawDefault.startsWith('freecode/') ? rawDefault.slice('freecode/'.length) : rawDefault
  const defaultModel = catalog.some((m) => m.id === defaultCandidate) ? defaultCandidate : catalog[0]!.id
  return { baseURL, apiKey: apiKey.trim(), models: catalog, defaultModel, configPath }
}

/** 同步读取并校验本机官方桌面端中继配置；失败抛出 {@link FreecodeRelayUnavailableError}。 */
export function readFreecodeRelayConfigSync(options: {
  env?: Readonly<Record<string, string | undefined>>
  home?: string
  configPath?: string
  product?: FreecodeProduct
} = {}): FreecodeRelayConfig {
  const configPath = options.configPath ?? freecodeRelayConfigPath(options.env, options.home)
  let text: string
  try {
    text = readFileSync(configPath, 'utf8')
  } catch {
    throw new FreecodeRelayUnavailableError(
      '未找到本机 Freecode 桌面端中继配置。请安装、启动并登录官方 Freecode 桌面端后重试。',
      'not-found',
    )
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new FreecodeRelayUnavailableError('Freecode 桌面端配置文件不是合法 JSON（桌面端可能正在启动，请稍后重试）', 'invalid')
  }
  return parseFreecodeRelayConfig(parsed, configPath, options.product ?? FREECODE)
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
