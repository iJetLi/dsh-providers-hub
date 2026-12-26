/**
 * 全渠道出网代理与 HTTP 连接池配置解析（三层优先级 + noProxy + 格式 fail-fast）。
 *
 * ## 设计硬性约束
 *
 * 1. **严禁读取全局进程代理**：绝不读取 `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` /
 *    `NO_PROXY` / `NODE_USE_ENV_PROXY`（大小写均不读），避免污染国内直连渠道。
 * 2. **三层优先级（严格无借用兜底）**：账号级 > 渠道级 > 全局默认（默认直连）。
 *    彻底移除「借用同类已登录账号」的隐式回落。
 * 3. **三态代理语义**：
 *    - `""` / 缺省（未设置）：继承下一级（账号级 → 渠道级 → 全局默认 → 直连）；
 *    - `"direct"`（不区分大小写）：强制直连，立即阻断向下继承；
 *    - 代理 URL（`http://` / `https://` / `socks5://` / `socks5h://`，可选 `user:pass@`）：走该代理。
 * 4. **启动期只做格式校验与 fail-fast，绝不做网络可达性探测**：
 *    避免本地 Clash / mihomo 晚于本服务启动时触发容器健康检查失败或无限重启。
 * 5. **诚实边界**：仅 {@link PROXY_SUPPORTED_CHANNELS} 内的 11 个海外渠道支持代理配置；
 *    国内渠道（`codearts`、`qodercn`、`monkeycode`、`minimax`、`doubao`、`qwenwork`、`autoclaw` 等）保持严格直连，
 *    配置了代理会打印明确 WARN 告警并忽略，也不继承全局默认代理。
 * 6. **脱敏边界**：所有日志、摘要和校验报错都经过 {@link maskProxyPassword} 脱敏。
 */

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isIP } from 'node:net'
import { join } from 'node:path'
import { normalizeProxy, type NormalizedProxy } from './opencode.js'
import { maskProxyPassword } from './proxy-mask.js'

/** 本期已接入统一 HTTP Client 与三级代理支持的海外渠道白名单（精确 11 个海外渠道）。 */
export const PROXY_SUPPORTED_CHANNELS = [
  'gemini',
  'opencode',
  'minimaxintl',
  'qoder',
  'monkeycodeintl',
  'workbuddy',
  'agnescodeintl',
  'todayintl',
  'magicrewintl',
  'qwenworkintl',
  'autoclawintl',
] as const

export type SupportedProxyChannel = typeof PROXY_SUPPORTED_CHANNELS[number]

const SUPPORTED_CHANNEL_SET: ReadonlySet<string> = new Set(PROXY_SUPPORTED_CHANNELS)

/** 强制直连哨兵值（阻断向渠道级/全局默认级继承）。 */
export const DIRECT_PROXY_SENTINEL = 'direct'

/** 面板显式覆盖为继承上级配置（用于覆盖 YAML / C2A_* 基线，使之跟随全局默认）。 */
export const INHERIT_PROXY_SENTINEL = 'inherit'

const FORBIDDEN_CONFIG_KEYS: ReadonlySet<string> = new Set(['__proto__', 'prototype', 'constructor'])

/** 始终内置的本地回环直连保护名单（不可被移除，避免 OAuth 回调 / 本机网关误走代理）。 */
export const BUILTIN_NO_PROXY: readonly string[] = ['127.0.0.1', 'localhost', '::1']

export const DEFAULT_HTTP_CONNECT_TIMEOUT_MS = 15_000
export const DEFAULT_HTTP_TLS_TIMEOUT_MS = 15_000
export const DEFAULT_HTTP_KEEPALIVE_TIMEOUT_MS = 30_000
export const DEFAULT_HTTP_MAX_CONNECTIONS = 32
export const ACCOUNT_PROXY_CLOSE_GRACE_MS = 30_000

const NETWORK_YAML_FILENAME = 'network.yaml'

/** 三态配置项：`undefined` = 未配置（继承），`'direct'` = 强制直连，其余为归一代理。 */
export type TriStateProxySetting =
  | { readonly state: 'inherit' }
  | { readonly state: 'direct' }
  | { readonly state: 'proxy'; readonly proxy: NormalizedProxy }

export type ProxySettingOrigin = 'panel' | 'network.yaml' | 'environment' | 'builtin'

/** 只承载可安全回传给面板的固定输入校验文案。 */
export class NetworkPanelInputError extends Error {}

/** 只保存面板覆盖；缺键等价于继承同级的文件/环境配置。 */
export interface NetworkPanelSettings {
  readonly global?: string
  readonly channels?: Readonly<Partial<Record<SupportedProxyChannel, string>>>
  readonly noProxy?: readonly string[]
}

export interface HttpPoolSettings {
  readonly connectTimeoutMs: number
  readonly tlsHandshakeTimeoutMs: number
  readonly keepAliveTimeoutMs: number
  readonly maxConnections: number
}

export interface ChannelNetworkConfig {
  readonly proxy: TriStateProxySetting
  readonly proxyOrigin?: ProxySettingOrigin
  readonly connectTimeoutMs?: number
  readonly tlsHandshakeTimeoutMs?: number
  readonly keepAliveTimeoutMs?: number
  readonly maxConnections?: number
  /** YAML 中精确账号键 → 三态代理配置。 */
  readonly accounts: ReadonlyMap<string, TriStateProxySetting>
  /** 环境变量中按精确账号 ID（大小写敏感）匹配的覆盖表。 */
  readonly envAccounts?: ReadonlyMap<string, TriStateProxySetting>
  /** 环境变量中按归一化 ID（仅允许 `[A-Za-z0-9._-]`）匹配的覆盖表。 */
  readonly normalizedEnvAccounts: ReadonlyMap<string, TriStateProxySetting>
}

export interface NoProxyRule {
  readonly raw: string
  readonly kind: 'wildcard' | 'host_or_suffix' | 'cidr_v4' | 'cidr_v6'
  readonly host?: string
  readonly port?: string
  readonly cidrNetwork?: number
  readonly cidrV6Network?: bigint
  readonly cidrMaskBits?: number
}

export interface LoadedNetworkConfig {
  readonly configPath?: string
  readonly configFileLoaded: boolean
  readonly defaults: {
    readonly proxy: TriStateProxySetting
    readonly proxyOrigin?: ProxySettingOrigin
    readonly noProxy: readonly string[]
    readonly noProxyRules: readonly NoProxyRule[]
    readonly http: HttpPoolSettings
  }
  readonly channels: ReadonlyMap<SupportedProxyChannel, ChannelNetworkConfig>
  readonly warnings: readonly string[]
}

export type ProxyResolutionSource = 'account' | 'channel' | 'default' | 'no_proxy' | 'none'

export type EffectiveProxyResolution =
  | {
      readonly mode: 'direct'
      readonly source: ProxyResolutionSource
      readonly forcedDirect: boolean
      readonly bypassedProxyLabel?: string
    }
  | {
      readonly mode: 'proxy'
      readonly source: 'account' | 'channel' | 'default'
      readonly proxy: NormalizedProxy
    }

export interface NetworkLoggerLike {
  info?(message: string): void
  warn?(message: string): void
}

/** 判别该渠道是否在支持三级代理的白名单中。 */
export function isProxySupportedChannel(channel: string): channel is SupportedProxyChannel {
  return SUPPORTED_CHANNEL_SET.has(channel)
}

/**
 * 校验并解析单个三态代理值。
 * - `undefined` / 空串 → `inherit`
 * - `'direct'`（忽略大小写） → `direct`
 * - 合法 `http://` / `https://` / `socks5://` / `socks5h://`（或裸 `host:port`） → `proxy`
 * - 非法输入抛出脱敏后的明确错误（fail-fast）。
 */
export function parseTriStateProxy(raw: unknown, contextLabel: string): TriStateProxySetting {
  if (raw === undefined || raw === null) return { state: 'inherit' }
  if (typeof raw !== 'string') {
    throw new Error(`[network-config] ${contextLabel} 必须是字符串，收到 ${typeof raw}`)
  }
  const trimmed = raw.trim()
  if (trimmed.length === 0) return { state: 'inherit' }
  if (trimmed.toLowerCase() === DIRECT_PROXY_SENTINEL) {
    return { state: DIRECT_PROXY_SENTINEL }
  }
  const normalized = normalizeProxy(trimmed)
  if (!normalized.ok) {
    // 报错不拼接用户输入（含脱敏形式），避免无 scheme 或多 @ 脏输入导致口令泄漏。
    throw new Error(`[network-config] ${contextLabel} 的代理地址无效：${normalized.reason}`)
  }
  return { state: 'proxy', proxy: normalized.proxy }
}

/** 解析正整数配置（超时毫秒或连接数）；非法值立刻 fail-fast。 */
function parsePositiveIntOption(raw: unknown, contextLabel: string): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  let parsed: number
  if (typeof raw === 'number') {
    parsed = raw
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed.length === 0) return undefined
    if (!/^\d+$/.test(trimmed)) {
      throw new Error(`[network-config] ${contextLabel} 必须是正整数，收到：${trimmed}`)
    }
    parsed = Number.parseInt(trimmed, 10)
  } else {
    throw new Error(`[network-config] ${contextLabel} 必须是正整数`)
  }
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`[network-config] ${contextLabel} 必须是大于 0 的整数，收到：${String(raw)}`)
  }
  return parsed
}

/** 解析 IPv4 32 位无符号整数；非合法 IPv4 返回 undefined。 */
function ipv4ToUint32(ip: string): number | undefined {
  if (isIP(ip) !== 4) return undefined
  const parts = ip.split('.')
  if (parts.length !== 4) return undefined
  let value = 0
  for (const part of parts) {
    const octet = Number.parseInt(part, 10)
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return undefined
    value = ((value << 8) | octet) >>> 0
  }
  return value
}

/** 先用 URL 规范化展开方式和 IPv4 映射形式，再转成可按位比较的整数。 */
function ipv6ToBigInt(ip: string): bigint | undefined {
  if (isIP(ip) !== 6 || ip.includes('%')) return undefined
  const canonical = new URL(`http://[${ip}]`).hostname.slice(1, -1)
  const [head = '', tail] = canonical.split('::')
  const left = head === '' ? [] : head.split(':')
  const right = tail === undefined || tail === '' ? [] : tail.split(':')
  const groups = tail === undefined ? left : [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right]
  return groups.reduce((value, part) => (value << 16n) | BigInt(`0x${part}`), 0n)
}

/** 解析与校验单条 `noProxy` 规则。 */
export function parseNoProxyRule(rawEntry: string): NoProxyRule {
  const entry = rawEntry.trim().toLowerCase()
  if (entry === '*') return { raw: rawEntry, kind: 'wildcard' }

  // CIDR 仅匹配目标 URL 中的 IP 字面量，不额外解析 DNS。
  const slashIdx = entry.indexOf('/')
  if (slashIdx >= 0) {
    const ipPart = entry.slice(0, slashIdx)
    const prefixPart = entry.slice(slashIdx + 1)
    const ipInt = ipv4ToUint32(ipPart)
    const ipV6 = ipInt === undefined ? ipv6ToBigInt(ipPart.replace(/^\[|\]$/g, '')) : undefined
    if ((ipInt === undefined && ipV6 === undefined) || !/^\d+$/.test(prefixPart)) {
      throw new Error(`[network-config] noProxy CIDR 规则非法：${rawEntry}`)
    }
    const prefix = Number.parseInt(prefixPart, 10)
    if (ipV6 !== undefined) {
      if (prefix > 128) throw new Error(`[network-config] noProxy CIDR 掩码必须在 0..128 之间：${rawEntry}`)
      return { raw: rawEntry, kind: 'cidr_v6', cidrV6Network: ipV6 >> BigInt(128 - prefix), cidrMaskBits: prefix }
    }
    if (prefix < 0 || prefix > 32) {
      throw new Error(`[network-config] noProxy CIDR 掩码必须在 0..32 之间：${rawEntry}`)
    }
    const mask = prefix === 0 ? 0 : ((0xffffffff << (32 - prefix)) >>> 0)
    return {
      raw: rawEntry,
      kind: 'cidr_v4',
      cidrNetwork: (ipInt! & mask) >>> 0,
      cidrMaskBits: prefix,
    }
  }

  // 解析 [ipv6]:port 或 host:port 或 host
  let host = entry
  let port: string | undefined
  if (entry.startsWith('[')) {
    const end = entry.indexOf(']')
    if (end <= 0) {
      throw new Error(`[network-config] noProxy IPv6 规则缺少右括号：${rawEntry}`)
    }
    host = entry.slice(1, end)
    const rest = entry.slice(end + 1)
    if (rest.length > 0) {
      if (!/^:\d{1,5}$/.test(rest)) {
        throw new Error(`[network-config] noProxy 端口格式非法：${rawEntry}`)
      }
      port = rest.slice(1)
    }
  } else {
    const firstColon = entry.indexOf(':')
    if (firstColon >= 0 && firstColon === entry.lastIndexOf(':')) {
      const p = entry.slice(firstColon + 1)
      if (!/^\d{1,5}$/.test(p)) {
        throw new Error(`[network-config] noProxy 端口格式非法：${rawEntry}`)
      }
      host = entry.slice(0, firstColon)
      port = p
    }
  }

  const suffix = host.replace(/^\./, '').replace(/^\*\.?/, '').replace(/\.$/, '')
  if (suffix.length === 0) {
    throw new Error(`[network-config] noProxy 规则缺少主机名：${rawEntry}`)
  }
  return {
    raw: rawEntry,
    kind: 'host_or_suffix',
    host: isIP(suffix) === 6 && !suffix.includes('%') ? new URL(`http://[${suffix}]`).hostname.slice(1, -1) : suffix,
    ...(port === undefined ? {} : { port }),
  }
}

/** 编译并合并去重 `noProxy` 名单（内置本地回环永远处于生效态）。 */
function compileNoProxyRules(extraEntries: readonly string[]): {
  readonly noProxy: readonly string[]
  readonly rules: readonly NoProxyRule[]
} {
  const seen = new Set<string>()
  const list: string[] = []
  const rules: NoProxyRule[] = []
  for (const item of [...BUILTIN_NO_PROXY, ...extraEntries]) {
    const trimmed = item.trim()
    if (trimmed.length === 0) continue
    const key = trimmed.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    list.push(trimmed)
    rules.push(parseNoProxyRule(trimmed))
  }
  return { noProxy: list, rules }
}

/** 面板接口从不回显原始输入；同一解析器也负责清洗手工编辑过的状态文档。 */
export function parsePanelProxy(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length > 4096) throw new NetworkPanelInputError('代理地址必须是有效字符串')
  const text = raw.trim()
  if (text === '') return undefined
  if (text.toLowerCase() === DIRECT_PROXY_SENTINEL) return DIRECT_PROXY_SENTINEL
  const authority = text.replace(/^[\w+.-]+:\/\//, '').replace(/\/$/, '')
  if (/[\s/\\?#]/.test(authority) || /:\*\*\*@/.test(authority)) {
    throw new NetworkPanelInputError('请填写完整的代理地址，不要使用脱敏占位符')
  }
  const parsed = normalizeProxy(text)
  if (!parsed.ok) throw new NetworkPanelInputError('代理地址不合法：请使用 HTTP、HTTPS 或 SOCKS5，并填写端口')
  return parsed.proxy.url
}

/** 只接收规则，不接收 URL、凭据或任意文案。低层旧配置不因这项面板校验改变路由。 */
export function normalizePanelNoProxyRule(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length > 256) throw new NetworkPanelInputError('noProxy 规则必须是有效字符串')
  const text = raw.trim().toLowerCase()
  if (text === '' || BUILTIN_NO_PROXY.includes(text)) return undefined
  try {
    const rule = parseNoProxyRule(text)
    if (rule.kind !== 'host_or_suffix') return text
    if (rule.port !== undefined && (Number(rule.port) < 1 || Number(rule.port) > 65_535)) throw new Error()
    if (rule.host !== undefined && (isIP(rule.host) !== 0 || /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/.test(rule.host))) {
      return text
    }
  } catch {
    // 不回显不合法输入；它可能包含代理凭据。
  }
  throw new NetworkPanelInputError('noProxy 规则格式不正确：请使用主机名、主机名:端口、IP、CIDR 或 *')
}

export function parsePanelChannelSetting(raw: unknown): string | undefined {
  if (typeof raw === 'string' && raw.trim().toLowerCase() === INHERIT_PROXY_SENTINEL) {
    return INHERIT_PROXY_SENTINEL
  }
  return parsePanelProxy(raw)
}

export function sanitizeNetworkPanelSettings(
  raw: unknown,
  options?: { onDrop?: (field: string) => void },
): NetworkPanelSettings | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    options?.onDrop?.('networkPanel')
    return undefined
  }
  const input = raw as Record<string, unknown>
  const onDrop = options?.onDrop
  const readProxy = (value: unknown, field: string): string | undefined => {
    try { return parsePanelProxy(value) } catch {
      onDrop?.(field)
      return undefined
    }
  }
  const readChannelProxy = (value: unknown, field: string): string | undefined => {
    try { return parsePanelChannelSetting(value) } catch {
      onDrop?.(field)
      return undefined
    }
  }
  const global = Object.hasOwn(input, 'global') && input.global !== undefined
    ? readProxy(input.global, 'global')
    : undefined
  const channels: Partial<Record<SupportedProxyChannel, string>> = {}
  if (Object.hasOwn(input, 'channels') && input.channels !== undefined) {
    if (typeof input.channels === 'object' && input.channels !== null && !Array.isArray(input.channels)) {
      for (const [id, rawProxy] of Object.entries(input.channels)) {
        if (FORBIDDEN_CONFIG_KEYS.has(id) || !isProxySupportedChannel(id)) {
          onDrop?.('channels.<unsupported>')
          continue
        }
        const proxy = rawProxy === undefined ? undefined : readChannelProxy(rawProxy, `channels.${id}`)
        if (proxy !== undefined) channels[id] = proxy
      }
    } else {
      onDrop?.('channels')
    }
  }
  const rules = new Set<string>()
  if (Object.hasOwn(input, 'noProxy') && input.noProxy !== undefined) {
    if (Array.isArray(input.noProxy)) {
      let droppedNoProxy = input.noProxy.length > 256
      for (const value of input.noProxy.slice(0, 256)) {
        try {
          const rule = normalizePanelNoProxyRule(value)
          if (rule !== undefined) rules.add(rule)
        } catch {
          droppedNoProxy = true
        }
      }
      if (droppedNoProxy) onDrop?.('noProxy')
    } else {
      onDrop?.('noProxy')
    }
  }
  const noProxy = [...rules]
  const hasChannels = Object.keys(channels).length > 0
  if (global === undefined && !hasChannels && noProxy.length === 0) return undefined
  return {
    ...(global === undefined ? {} : { global }),
    ...(hasChannels ? { channels } : {}),
    ...(noProxy.length === 0 ? {} : { noProxy }),
  }
}

/** 文件/环境基线不变；面板覆盖同级配置，显式 inherit 时清掉低层渠道与账号基线。 */
export function mergeNetworkPanelSettings(base: LoadedNetworkConfig, panel?: NetworkPanelSettings): LoadedNetworkConfig {
  if (panel === undefined) return base
  const channels = new Map(base.channels)
  for (const channel of PROXY_SUPPORTED_CHANNELS) {
    const raw = panel.channels !== undefined && Object.hasOwn(panel.channels, channel) ? panel.channels[channel] : undefined
    if (raw === undefined) continue
    if (raw === INHERIT_PROXY_SENTINEL) {
      channels.set(channel, {
        accounts: new Map(),
        envAccounts: new Map(),
        normalizedEnvAccounts: new Map(),
        proxy: { state: 'inherit' },
        proxyOrigin: 'panel',
      })
      continue
    }
    const previous = base.channels.get(channel)
    channels.set(channel, {
      accounts: new Map(),
      envAccounts: new Map(),
      normalizedEnvAccounts: new Map(),
      ...previous,
      proxy: parseTriStateProxy(raw, '渠道面板'),
      proxyOrigin: 'panel',
    })
  }
  const compiled = compileNoProxyRules([...base.defaults.noProxy, ...(panel.noProxy ?? [])])
  return {
    ...base,
    channels,
    defaults: {
      ...base.defaults,
      ...(panel.global === undefined ? {} : {
        proxy: parseTriStateProxy(panel.global, '全局面板'),
        proxyOrigin: 'panel' as const,
      }),
      noProxy: compiled.noProxy,
      noProxyRules: compiled.rules,
    },
  }
}

/** 检查目标 URL 是否命中任意一条 `noProxy` 规则。 */
export function shouldBypassProxy(
  targetUrl: string | URL | undefined,
  rules: readonly NoProxyRule[],
): boolean {
  if (targetUrl === undefined || rules.length === 0) return false
  let parsed: URL
  try {
    parsed = targetUrl instanceof URL ? targetUrl : new URL(targetUrl)
  } catch {
    return false
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
  const port = parsed.port !== ''
    ? parsed.port
    : parsed.protocol === 'https:' || parsed.protocol === 'wss:'
      ? '443'
      : '80'
  const ipv4Int = ipv4ToUint32(hostname)

  for (const rule of rules) {
    if (rule.kind === 'wildcard') return true
    if (rule.kind === 'cidr_v6') {
      const value = ipv6ToBigInt(hostname)
      if (value !== undefined && rule.cidrMaskBits !== undefined
        && (value >> BigInt(128 - rule.cidrMaskBits)) === rule.cidrV6Network) return true
      continue
    }
    if (rule.kind === 'cidr_v4') {
      if (ipv4Int === undefined || rule.cidrNetwork === undefined || rule.cidrMaskBits === undefined) continue
      const mask = rule.cidrMaskBits === 0 ? 0 : ((0xffffffff << (32 - rule.cidrMaskBits)) >>> 0)
      if (((ipv4Int & mask) >>> 0) === rule.cidrNetwork) return true
      continue
    }
    if (rule.port !== undefined && rule.port !== port) continue
    if (rule.host !== undefined && (hostname === rule.host || hostname.endsWith(`.${rule.host}`))) {
      return true
    }
  }
  return false
}

// ---------------------------------------------------------------------------
// 轻量严谨 YAML 子集解析器（零新增 npm 依赖）
// ---------------------------------------------------------------------------

interface YamlTokenLine {
  readonly lineNumber: number
  readonly indent: number
  readonly content: string
}

/** 剥除不在单双引号内部的行尾 `#` 注释。 */
function stripYamlComment(line: string, lineNumber: number): string {
  let quote: '"' | '\'' | undefined
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!
    if (quote === '"') {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === '"') quote = undefined
      continue
    }
    if (quote === '\'') {
      if (ch === '\'') {
        if (line[i + 1] === '\'') {
          i += 1
          continue
        }
        quote = undefined
      }
      continue
    }
    if (ch === '"' || ch === '\'') {
      quote = ch
      continue
    }
    if (ch === '#') {
      // 仅当 `#` 在行首或前面为空白时按 YAML 规范视作注释（保护 URL 中无引号字符）。
      if (i === 0 || /\s/.test(line[i - 1]!)) {
        return line.slice(0, i).trimEnd()
      }
    }
  }
  if (quote !== undefined) {
    throw new Error(`[network-config] YAML 第 ${lineNumber} 行存在未闭合的引号`)
  }
  return line.trimEnd()
}

function unquoteScalar(raw: string, lineNumber: number): unknown {
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed === 'null' || trimmed === '~') return ''
  if (trimmed === 'true') return true
  if (trimmed === 'false') return false
  if (trimmed === '[]') return []
  if (trimmed === '{}') return {}

  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      return JSON.parse(trimmed) as string
    } catch {
      throw new Error(`[network-config] YAML 第 ${lineNumber} 行双引号字符串转义非法`)
    }
  }
  if (trimmed.startsWith('\'') && trimmed.endsWith('\'') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/''/g, '\'')
  }
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1).trim()
    if (inner === '') return []
    return inner.split(',').map((item) => unquoteScalar(item, lineNumber))
  }
  if (/^-?\d+$/.test(trimmed)) {
    return Number.parseInt(trimmed, 10)
  }
  return trimmed
}

function splitYamlKeyValue(content: string, lineNumber: number): { key: string; rest: string } {
  let quote: '"' | '\'' | undefined
  let colonIdx = -1
  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i]!
    if (quote === '"') {
      if (ch === '\\') { i += 1; continue }
      if (ch === '"') quote = undefined
      continue
    }
    if (quote === '\'') {
      if (ch === '\'') {
        if (content[i + 1] === '\'') { i += 1; continue }
        quote = undefined
      }
      continue
    }
    if (ch === '"' || ch === '\'') { quote = ch; continue }
    if (ch === ':' && (i === content.length - 1 || /\s/.test(content[i + 1]!))) {
      colonIdx = i
      break
    }
  }
  if (colonIdx <= 0) {
    throw new Error(`[network-config] YAML 第 ${lineNumber} 行缺少合法的 key: value 分隔符`)
  }
  const rawKey = content.slice(0, colonIdx).trim()
  const key = String(unquoteScalar(rawKey, lineNumber))
  if (key.length === 0) {
    throw new Error(`[network-config] YAML 第 ${lineNumber} 行键名不能为空`)
  }
  const rest = content.slice(colonIdx + 1).trim()
  return { key, rest }
}

/** 解析本模块所需的受限 YAML 子集（并兼容 JSON）。 */
export function parseNetworkYaml(text: string): Record<string, unknown> {
  const trimmedAll = text.trim()
  if (trimmedAll.length === 0) return {}
  if (trimmedAll.startsWith('{')) {
    const parsed = JSON.parse(trimmedAll) as unknown
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('[network-config] 配置文件根节点必须是对象映射')
    }
    return parsed as Record<string, unknown>
  }

  const rawLines = text.split(/\r?\n/)
  const tokens: YamlTokenLine[] = []
  for (let i = 0; i < rawLines.length; i += 1) {
    const lineNumber = i + 1
    const rawLine = rawLines[i]!
    const leadingMatch = /^([ \t]*)/.exec(rawLine)
    const leading = leadingMatch?.[1] ?? ''
    if (leading.includes('\t')) {
      throw new Error(`[network-config] YAML 第 ${lineNumber} 行不允许使用 Tab 缩进，请改为空格`)
    }
    const stripped = stripYamlComment(rawLine, lineNumber).trimStart()
    if (stripped.length === 0) continue
    if (stripped === '---' || stripped === '...') continue
    tokens.push({ lineNumber, indent: leading.length, content: stripped })
  }
  if (tokens.length === 0) return Object.create(null) as Record<string, unknown>

  let pos = 0

  function parseBlock(expectedIndent: number): unknown {
    const first = tokens[pos]
    if (first === undefined) return {}
    if (first.content.startsWith('- ') || first.content === '-') {
      return parseSequence(expectedIndent)
    }
    return parseMapping(expectedIndent)
  }

  function parseSequence(baseIndent: number): unknown[] {
    const arr: unknown[] = []
    while (pos < tokens.length) {
      const tok = tokens[pos]!
      if (tok.indent < baseIndent) break
      if (tok.indent > baseIndent) {
        throw new Error(`[network-config] YAML 第 ${tok.lineNumber} 行列表缩进错乱`)
      }
      if (!(tok.content.startsWith('- ') || tok.content === '-')) break
      const itemRest = tok.content.slice(1).trim()
      pos += 1
      if (itemRest.length === 0) {
        const next = tokens[pos]
        if (next !== undefined && next.indent > baseIndent) {
          arr.push(parseBlock(next.indent))
        } else {
          arr.push('')
        }
      } else {
        arr.push(unquoteScalar(itemRest, tok.lineNumber))
      }
    }
    return arr
  }

  function parseMapping(baseIndent: number): Record<string, unknown> {
    const obj = Object.create(null) as Record<string, unknown>
    while (pos < tokens.length) {
      const tok = tokens[pos]!
      if (tok.indent < baseIndent) break
      if (tok.indent > baseIndent) {
        throw new Error(`[network-config] YAML 第 ${tok.lineNumber} 行缩进不对齐`)
      }
      if (tok.content.startsWith('- ') || tok.content === '-') break
      const { key, rest } = splitYamlKeyValue(tok.content, tok.lineNumber)
      if (FORBIDDEN_CONFIG_KEYS.has(key)) {
        throw new Error(`[network-config] YAML 第 ${tok.lineNumber} 行不允许使用保留键名：${key}`)
      }
      if (Object.hasOwn(obj, key)) {
        throw new Error(`[network-config] YAML 第 ${tok.lineNumber} 行出现重复键：${key}`)
      }
      pos += 1
      if (rest.length > 0) {
        obj[key] = unquoteScalar(rest, tok.lineNumber)
      } else {
        const next = tokens[pos]
        if (next !== undefined && next.indent > baseIndent) {
          obj[key] = parseBlock(next.indent)
        } else {
          obj[key] = Object.create(null)
        }
      }
    }
    return obj
  }

  const rootIndent = tokens[0]!.indent
  const root = parseBlock(rootIndent)
  if (typeof root !== 'object' || root === null || Array.isArray(root)) {
    throw new Error('[network-config] YAML 根节点必须是键值对象（如 defaults / channels）')
  }
  return root as Record<string, unknown>
}

// ---------------------------------------------------------------------------
// 配置加载与三层优先级合并
// ---------------------------------------------------------------------------

/**
 * 归一化账号 ID 用于环境变量匹配（`C2A_PROXY_GEMINI_ACCOUNT_<KEY>`）。
 * 环境变量名只能包含字母、数字、下划线，故仅对 `[A-Za-z0-9._-]` 组成的账号 ID 做 `.`/`-` → `_` 映射；
 * 若账号 ID 含空格、斜杠、冒号等其它标点，则返回空串（只允许 exact env / YAML / 面板精确匹配），
 * 防止一条环境变量误命中 `A B` / `a/b` / `a:b` 等不同账号。
 */
export function normalizeEnvAccountKey(accountId: string): string {
  const trimmed = accountId.trim()
  if (trimmed.length === 0 || !/^[A-Za-z0-9._-]+$/.test(trimmed)) return ''
  return trimmed.toUpperCase().replace(/[._-]+/g, '_').replace(/^_+|_+$/g, '')
}

function asPlainObject(value: unknown, label: string): Record<string, unknown> {
  if (value === undefined || value === null) return Object.create(null) as Record<string, unknown>
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`[network-config] ${label} 必须是对象`)
  }
  const obj = value as Record<string, unknown>
  for (const k of Object.getOwnPropertyNames(obj)) {
    if (FORBIDDEN_CONFIG_KEYS.has(k)) {
      throw new Error(`[network-config] ${label} 不允许包含保留键名：${k}`)
    }
  }
  return obj
}

function parseNoProxyInput(raw: unknown, label: string): string[] {
  if (raw === undefined || raw === null || raw === '') return []
  if (typeof raw === 'string') {
    return raw.split(',').map((s) => s.trim()).filter((s) => s.length > 0)
  }
  if (Array.isArray(raw)) {
    return raw.map((item, idx) => {
      if (typeof item !== 'string') {
        throw new Error(`[network-config] ${label}[${idx}] 必须是字符串`)
      }
      return item.trim()
    }).filter((s) => s.length > 0)
  }
  throw new Error(`[network-config] ${label} 必须是字符串列表或逗号分隔字符串`)
}

function resolveNetworkConfigPath(
  explicitHome: string | undefined,
  env: Record<string, string | undefined>,
): { path?: string; explicit: boolean } {
  const override = env.C2A_NETWORK_CONFIG?.trim()
  if (override !== undefined && override.length > 0) {
    return { path: override, explicit: true }
  }
  const home = explicitHome
    ?? env.DSH_JET_HUB_STATE_DIR?.trim()
    ?? env.CODEARTS2API_HOME?.trim()
    ?? env.DSH_HOME?.trim()
    ?? join(homedir(), '.dsh')
  return { path: join(home, NETWORK_YAML_FILENAME), explicit: false }
}

export interface LoadNetworkConfigOptions {
  home?: string
  env?: Record<string, string | undefined>
  logger?: NetworkLoggerLike
}

/**
 * 启动期一次性读取与校验 `network.yaml` + `C2A_*` 环境变量（不读全局 HTTP(S)_PROXY）。
 * - 未找到默认 `network.yaml` 且无任何新 env → 全空直连配置，完全向后兼容；
 * - 显式指定 `C2A_NETWORK_CONFIG` 但文件不存在 → fail-fast 抛错；
 * - 未支持的冷门渠道配置 → 记 WARN 告警并忽略；
 * - 任意格式非法 → 立即抛出带脱敏信息的 Error，不做任何网络连接尝试。
 */
export function loadNetworkConfig(options: LoadNetworkConfigOptions = {}): LoadedNetworkConfig {
  const env = options.env ?? process.env
  const warnings: string[] = []
  const warn = (msg: string): void => {
    warnings.push(msg)
    options.logger?.warn?.(msg)
  }

  const resolvedFile = resolveNetworkConfigPath(options.home, env)
  let rawDoc: Record<string, unknown> = {}
  let configFileLoaded = false
  if (resolvedFile.path !== undefined) {
    if (existsSync(resolvedFile.path)) {
      const content = readFileSync(resolvedFile.path, 'utf8')
      rawDoc = parseNetworkYaml(content)
      configFileLoaded = true
    } else if (resolvedFile.explicit) {
      throw new Error(`[network-config] 显式指定的 C2A_NETWORK_CONFIG 文件不存在：${resolvedFile.path}`)
    }
  }

  const allowedRootKeys = new Set(['defaults', 'channels'])
  for (const key of Object.keys(rawDoc)) {
    if (FORBIDDEN_CONFIG_KEYS.has(key) || !allowedRootKeys.has(key)) {
      throw new Error(`[network-config] 未知的顶级配置字段 "${key}"（仅支持 defaults / channels）`)
    }
  }

  const rawDefaults = asPlainObject(rawDoc.defaults, 'defaults')
  const allowedDefaultKeys = new Set([
    'proxy',
    'noProxy',
    'connectTimeoutMs',
    'tlsHandshakeTimeoutMs',
    'keepAliveTimeoutMs',
    'maxConnections',
  ])
  for (const key of Object.keys(rawDefaults)) {
    if (FORBIDDEN_CONFIG_KEYS.has(key) || !allowedDefaultKeys.has(key)) {
      throw new Error(`[network-config] defaults.${key} 不是有效字段`)
    }
  }

  const yamlDefaultProxy = parseTriStateProxy(rawDefaults.proxy, 'defaults.proxy')
  const envDefaultProxy = env.C2A_PROXY_DEFAULT !== undefined
    ? parseTriStateProxy(env.C2A_PROXY_DEFAULT, 'C2A_PROXY_DEFAULT')
    : undefined
  const defaultProxy = envDefaultProxy ?? yamlDefaultProxy
  const defaultProxyOrigin = envDefaultProxy !== undefined ? 'environment'
    : Object.hasOwn(rawDefaults, 'proxy') ? 'network.yaml' : 'builtin'

  const yamlNoProxy = parseNoProxyInput(rawDefaults.noProxy, 'defaults.noProxy')
  const envNoProxy = parseNoProxyInput(env.C2A_NO_PROXY, 'C2A_NO_PROXY')
  const compiledNoProxy = compileNoProxyRules([...yamlNoProxy, ...envNoProxy])

  const defaultHttp: HttpPoolSettings = {
    connectTimeoutMs:
      parsePositiveIntOption(env.C2A_HTTP_CONNECT_TIMEOUT_MS, 'C2A_HTTP_CONNECT_TIMEOUT_MS')
      ?? parsePositiveIntOption(rawDefaults.connectTimeoutMs, 'defaults.connectTimeoutMs')
      ?? DEFAULT_HTTP_CONNECT_TIMEOUT_MS,
    tlsHandshakeTimeoutMs:
      parsePositiveIntOption(env.C2A_HTTP_TLS_TIMEOUT_MS, 'C2A_HTTP_TLS_TIMEOUT_MS')
      ?? parsePositiveIntOption(rawDefaults.tlsHandshakeTimeoutMs, 'defaults.tlsHandshakeTimeoutMs')
      ?? DEFAULT_HTTP_TLS_TIMEOUT_MS,
    keepAliveTimeoutMs:
      parsePositiveIntOption(env.C2A_HTTP_KEEPALIVE_TIMEOUT_MS, 'C2A_HTTP_KEEPALIVE_TIMEOUT_MS')
      ?? parsePositiveIntOption(rawDefaults.keepAliveTimeoutMs, 'defaults.keepAliveTimeoutMs')
      ?? DEFAULT_HTTP_KEEPALIVE_TIMEOUT_MS,
    maxConnections:
      parsePositiveIntOption(env.C2A_HTTP_MAX_CONNECTIONS, 'C2A_HTTP_MAX_CONNECTIONS')
      ?? parsePositiveIntOption(rawDefaults.maxConnections, 'defaults.maxConnections')
      ?? DEFAULT_HTTP_MAX_CONNECTIONS,
  }

  // 解析 YAML channels
  const channelBuilders = new Map<
    SupportedProxyChannel,
    {
      proxy: TriStateProxySetting
      proxyOrigin?: ProxySettingOrigin
      connectTimeoutMs?: number
      tlsHandshakeTimeoutMs?: number
      keepAliveTimeoutMs?: number
      maxConnections?: number
      accounts: Map<string, TriStateProxySetting>
      envAccounts: Map<string, TriStateProxySetting>
      normalizedEnvAccounts: Map<string, TriStateProxySetting>
      normalizedEnvSources: Map<string, string>
    }
  >()
  const ensureBuilder = (ch: SupportedProxyChannel) => {
    let b = channelBuilders.get(ch)
    if (b === undefined) {
      b = {
        proxy: { state: 'inherit' },
        accounts: new Map(),
        envAccounts: new Map(),
        normalizedEnvAccounts: new Map(),
        normalizedEnvSources: new Map(),
      }
      channelBuilders.set(ch, b)
    }
    return b
  }

  const rawChannels = asPlainObject(rawDoc.channels, 'channels')
  const seenYamlChannels = new Set<string>()
  const allowedChannelKeys = new Set([
    'proxy',
    'connectTimeoutMs',
    'tlsHandshakeTimeoutMs',
    'keepAliveTimeoutMs',
    'maxConnections',
    'accounts',
  ])
  for (const [channelName, rawEntry] of Object.entries(rawChannels)) {
    const ch = channelName.trim().toLowerCase()
    if (seenYamlChannels.has(ch)) {
      throw new Error(`[network-config] channels 下出现大小写重复的渠道键：${channelName}`)
    }
    seenYamlChannels.add(ch)
    if (!isProxySupportedChannel(ch)) {
      warn(`[network-config] 渠道 "${channelName}" 本期不支持代理，配置已告警忽略`)
      continue
    }
    const chObj = asPlainObject(rawEntry, `channels.${channelName}`)
    for (const k of Object.keys(chObj)) {
      if (FORBIDDEN_CONFIG_KEYS.has(k) || !allowedChannelKeys.has(k)) {
        throw new Error(`[network-config] channels.${channelName}.${k} 不是有效字段`)
      }
    }
    const builder = ensureBuilder(ch)
    builder.proxy = parseTriStateProxy(chObj.proxy, `channels.${channelName}.proxy`)
    if (Object.hasOwn(chObj, 'proxy')) builder.proxyOrigin = 'network.yaml'
    builder.connectTimeoutMs = parsePositiveIntOption(chObj.connectTimeoutMs, `channels.${channelName}.connectTimeoutMs`)
    builder.tlsHandshakeTimeoutMs = parsePositiveIntOption(chObj.tlsHandshakeTimeoutMs, `channels.${channelName}.tlsHandshakeTimeoutMs`)
    builder.keepAliveTimeoutMs = parsePositiveIntOption(chObj.keepAliveTimeoutMs, `channels.${channelName}.keepAliveTimeoutMs`)
    builder.maxConnections = parsePositiveIntOption(chObj.maxConnections, `channels.${channelName}.maxConnections`)

    const rawAccounts = asPlainObject(chObj.accounts, `channels.${channelName}.accounts`)
    for (const [accId, accVal] of Object.entries(rawAccounts)) {
      let proxyRaw: unknown = accVal
      if (typeof accVal === 'object' && accVal !== null && !Array.isArray(accVal)) {
        const accObj = asPlainObject(accVal, `channels.${channelName}.accounts.${accId}`)
        for (const k of Object.keys(accObj)) {
          if (k !== 'proxy') {
            throw new Error(`[network-config] channels.${channelName}.accounts.${accId}.${k} 不是有效字段（仅支持 proxy）`)
          }
        }
        proxyRaw = accObj.proxy
      }
      builder.accounts.set(accId, parseTriStateProxy(proxyRaw, `channels.${channelName}.accounts.${accId}.proxy`))
    }
  }

  // 解析环境变量 C2A_PROXY_<CHANNEL> 与 C2A_PROXY_<CHANNEL>_ACCOUNT_<ID>
  for (const [envKey, envVal] of Object.entries(env)) {
    if (!envKey.startsWith('C2A_PROXY_') || envKey === 'C2A_PROXY_DEFAULT') continue
    if (envVal === undefined) continue

    const accountMarker = envKey.indexOf('_ACCOUNT_', 'C2A_PROXY_'.length)
    if (accountMarker > 0) {
      const ch = envKey.slice('C2A_PROXY_'.length, accountMarker).toLowerCase()
      const accSuffix = envKey.slice(accountMarker + '_ACCOUNT_'.length)
      if (!isProxySupportedChannel(ch)) {
        warn(`[network-config] 环境变量 ${envKey} 对应的渠道 "${ch}" 本期不支持代理，配置已告警忽略`)
        continue
      }
      if (accSuffix.length === 0) {
        throw new Error(`[network-config] 环境变量 ${envKey} 缺少账号标识`)
      }
      const parsed = parseTriStateProxy(envVal, envKey)
      const builder = ensureBuilder(ch)
      builder.envAccounts.set(accSuffix, parsed)
      const normKey = normalizeEnvAccountKey(accSuffix)
      if (normKey.length > 0) {
        const prevEnvKey = builder.normalizedEnvSources.get(normKey)
        if (prevEnvKey !== undefined && prevEnvKey !== envKey) {
          throw new Error(
            `[network-config] 环境变量 ${prevEnvKey} 与 ${envKey} 归一化后均映射到同一账号键 "${normKey}"，请改用 network.yaml 的精确 accounts 键区分`,
          )
        }
        builder.normalizedEnvSources.set(normKey, envKey)
        builder.normalizedEnvAccounts.set(normKey, parsed)
      }
      continue
    }

    const ch = envKey.slice('C2A_PROXY_'.length).toLowerCase()
    if (!isProxySupportedChannel(ch)) {
      warn(`[network-config] 环境变量 ${envKey} 对应的渠道 "${ch}" 本期不支持代理，配置已告警忽略`)
      continue
    }
    const parsed = parseTriStateProxy(envVal, envKey)
    const builder = ensureBuilder(ch)
    builder.proxy = parsed
    builder.proxyOrigin = 'environment'
  }

  const channels = new Map<SupportedProxyChannel, ChannelNetworkConfig>()
  for (const [ch, b] of channelBuilders.entries()) {
    channels.set(ch, {
      proxy: b.proxy,
      ...(b.proxyOrigin === undefined ? {} : { proxyOrigin: b.proxyOrigin }),
      ...(b.connectTimeoutMs === undefined ? {} : { connectTimeoutMs: b.connectTimeoutMs }),
      ...(b.tlsHandshakeTimeoutMs === undefined ? {} : { tlsHandshakeTimeoutMs: b.tlsHandshakeTimeoutMs }),
      ...(b.keepAliveTimeoutMs === undefined ? {} : { keepAliveTimeoutMs: b.keepAliveTimeoutMs }),
      ...(b.maxConnections === undefined ? {} : { maxConnections: b.maxConnections }),
      accounts: b.accounts,
      envAccounts: b.envAccounts,
      normalizedEnvAccounts: b.normalizedEnvAccounts,
    })
  }

  return {
    ...(resolvedFile.path === undefined ? {} : { configPath: resolvedFile.path }),
    configFileLoaded,
    defaults: {
      proxy: defaultProxy,
      proxyOrigin: defaultProxyOrigin,
      noProxy: compiledNoProxy.noProxy,
      noProxyRules: compiledNoProxy.rules,
      http: defaultHttp,
    },
    channels,
    warnings,
  }
}

/** 取某渠道的有效连接池/超时设置（渠道覆盖优先于全局默认）。 */
export function httpSettingsForChannel(
  config: LoadedNetworkConfig,
  channel: string,
): HttpPoolSettings {
  const chCfg = isProxySupportedChannel(channel) ? config.channels.get(channel) : undefined
  return {
    connectTimeoutMs: chCfg?.connectTimeoutMs ?? config.defaults.http.connectTimeoutMs,
    tlsHandshakeTimeoutMs: chCfg?.tlsHandshakeTimeoutMs ?? config.defaults.http.tlsHandshakeTimeoutMs,
    keepAliveTimeoutMs: chCfg?.keepAliveTimeoutMs ?? config.defaults.http.keepAliveTimeoutMs,
    maxConnections: chCfg?.maxConnections ?? config.defaults.http.maxConnections,
  }
}

/**
 * 严格按三层优先级解析有效代理：
 * 1. **账号级**（`poolAccountProxy` > `C2A_PROXY_<CH>_ACCOUNT_<ID>` > YAML `accounts[id]`）
 * 2. **渠道级**（`C2A_PROXY_<CH>` > YAML `channels[ch].proxy`）
 * 3. **全局默认级**（`C2A_PROXY_DEFAULT` > YAML `defaults.proxy`）
 *
 * 任一层出现 `'direct'` 即强制直连，终止向下继承；走代理前若目标 URL 命中 `noProxy` 则切为直连。
 */
export function resolveEffectiveProxy(
  config: LoadedNetworkConfig,
  channel: string,
  accountId: string = '',
  options: {
    readonly poolAccountProxy?: string
    readonly targetUrl?: string | URL
  } = {},
): EffectiveProxyResolution {
  const ch = typeof channel === 'string' ? channel.trim().toLowerCase() : ''
  // 国内渠道及未接入代理的渠道始终强制直连，绝不继承 defaults.proxy / C2A_PROXY_DEFAULT
  if (!isProxySupportedChannel(ch)) {
    return { mode: 'direct', source: 'none', forcedDirect: false }
  }
  const chCfg = config.channels.get(ch)

  // 1. 账号级
  if (accountId !== '') {
    let accountSetting: TriStateProxySetting = { state: 'inherit' }
    if (typeof options.poolAccountProxy === 'string' && options.poolAccountProxy.trim().length > 0) {
      accountSetting = parseTriStateProxy(options.poolAccountProxy, `${channel}.accounts.${accountId}(pool)`)
    } else if (chCfg !== undefined) {
      const normKey = normalizeEnvAccountKey(accountId)
      const exactEnvMatch = chCfg.envAccounts?.get(accountId)
      const normEnvMatch = normKey.length > 0 ? chCfg.normalizedEnvAccounts.get(normKey) : undefined
      const yamlMatch = chCfg.accounts.get(accountId)
      accountSetting = exactEnvMatch ?? normEnvMatch ?? yamlMatch ?? { state: 'inherit' }
    }
    if (accountSetting.state === 'direct') {
      return { mode: 'direct', source: 'account', forcedDirect: true }
    }
    if (accountSetting.state === 'proxy') {
      return applyNoProxy(accountSetting.proxy, 'account', config.defaults.noProxyRules, options.targetUrl)
    }
  }

  // 2. 渠道级
  if (chCfg !== undefined) {
    if (chCfg.proxy.state === 'direct') {
      return { mode: 'direct', source: 'channel', forcedDirect: true }
    }
    if (chCfg.proxy.state === 'proxy') {
      return applyNoProxy(chCfg.proxy.proxy, 'channel', config.defaults.noProxyRules, options.targetUrl)
    }
  }

  // 3. 全局默认级
  if (config.defaults.proxy.state === 'direct') {
    return { mode: 'direct', source: 'default', forcedDirect: true }
  }
  if (config.defaults.proxy.state === 'proxy') {
    return applyNoProxy(config.defaults.proxy.proxy, 'default', config.defaults.noProxyRules, options.targetUrl)
  }

  return { mode: 'direct', source: 'none', forcedDirect: false }
}

function applyNoProxy(
  proxy: NormalizedProxy,
  source: 'account' | 'channel' | 'default',
  rules: readonly NoProxyRule[],
  targetUrl: string | URL | undefined,
): EffectiveProxyResolution {
  if (shouldBypassProxy(targetUrl, rules)) {
    return {
      mode: 'direct',
      source: 'no_proxy',
      forcedDirect: false,
      bypassedProxyLabel: proxy.label,
    }
  }
  return { mode: 'proxy', source, proxy }
}

/** 格式化脱敏代理状态文案（供启动摘要日志使用）。 */
export function describeTriStateSetting(setting: TriStateProxySetting): string {
  if (setting.state === 'inherit') return '未设（继承/直连）'
  if (setting.state === 'direct') return 'direct（强制直连）'
  return setting.proxy.label
}

/** 生成脱敏后的启动期代理配置摘要（绝不含任何口令、cookie、token）。 */
export function summarizeNetworkConfig(config: LoadedNetworkConfig): string {
  const parts: string[] = []
  for (const ch of PROXY_SUPPORTED_CHANNELS) {
    const chCfg = config.channels.get(ch)
    if (chCfg === undefined) continue
    if (chCfg.proxy.state !== 'inherit' || chCfg.accounts.size > 0 || chCfg.normalizedEnvAccounts.size > 0) {
      const accCount = chCfg.accounts.size + chCfg.normalizedEnvAccounts.size
      const accSuffix = accCount > 0 ? `(+${accCount}账号覆盖)` : ''
      parts.push(`${ch}=${describeTriStateSetting(chCfg.proxy)}${accSuffix}`)
    }
  }
  const defaultDesc = config.defaults.proxy.state === 'inherit'
    ? '直连'
    : describeTriStateSetting(config.defaults.proxy)
  const fileDesc = config.configFileLoaded && config.configPath !== undefined
    ? config.configPath
    : '未加载YAML（默认/ENV）'
  return `[network-config] 已就绪（来源: ${fileDesc}; 全局默认=${defaultDesc}; 渠道覆盖=[${parts.join(', ') || '无'}]; noProxy=${config.defaults.noProxy.join(',')}）`
}

// ---------------------------------------------------------------------------
// 进程级配置单例（启动期一次性加载，不监听磁盘变更）
// ---------------------------------------------------------------------------

let baseConfig: LoadedNetworkConfig | undefined
let activeConfig: LoadedNetworkConfig | undefined

/**
 * 启动期显式加载并校验网络配置，同时输出脱敏摘要日志。
 * 不做任何代理网络连接探测（fail-fast 仅针对配置格式与静态合法性）。
 */
export function initNetworkConfig(options: LoadNetworkConfigOptions = {}): LoadedNetworkConfig {
  const loaded = loadNetworkConfig(options)
  baseConfig = activeConfig = loaded
  options.logger?.info?.(summarizeNetworkConfig(loaded))
  return loaded
}

/** 取当前激活的网络配置（未显式 init 时按当前 env 惰性加载一次并缓存）。 */
export function getActiveNetworkConfig(): LoadedNetworkConfig {
  if (activeConfig === undefined) {
    activeConfig = getBaseNetworkConfig()
  }
  return activeConfig
}

/** 测试或显式重置配置用。 */
export function setActiveNetworkConfig(config: LoadedNetworkConfig | undefined): void {
  baseConfig = activeConfig = config
}

/** 取启动加载的文件/环境基线。草稿和清除覆盖都从这里重算，不修改基线。 */
export function getBaseNetworkConfig(): LoadedNetworkConfig {
  baseConfig ??= loadNetworkConfig()
  return baseConfig
}

export function publishActiveNetworkConfig(config: LoadedNetworkConfig): void {
  activeConfig = config
}
