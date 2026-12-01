/** 已有管理员 Jet Hub RPC 上的代理面板；静态配置与账号配置仍采用原有网络底座。 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { AccountPool } from './account-pool.js'
import { activateChannelNetworkConfig, createTemporaryChannelFetcher } from './channel-http-client.js'
import {
  BUILTIN_NO_PROXY,
  DIRECT_PROXY_SENTINEL,
  INHERIT_PROXY_SENTINEL,
  NetworkPanelInputError,
  PROXY_SUPPORTED_CHANNELS,
  getBaseNetworkConfig,
  isProxySupportedChannel,
  mergeNetworkPanelSettings,
  normalizeEnvAccountKey,
  normalizePanelNoProxyRule,
  parsePanelProxy,
  resolveEffectiveProxy,
  sanitizeNetworkPanelSettings,
  type LoadedNetworkConfig,
  type NetworkPanelSettings,
  type ProxySettingOrigin,
  type SupportedProxyChannel,
  type TriStateProxySetting,
} from './network-config.js'
import { probeTarget, runNetworkExitProbe, type NetworkProbeDeps } from './network-probe-rpc.js'
import { descriptorOf } from './provider-registry.js'
import { safeProxyDestinationLabel } from './proxy-mask.js'

interface ProxyTier {
  panelMode: 'inherit' | 'direct' | 'proxy'
  mode: 'inherit' | 'direct' | 'proxy'
  label: string
  origin: ProxySettingOrigin
}

interface AffectedChannel { id: SupportedProxyChannel; name: string }
interface UnaffectedChannel { id: SupportedProxyChannel; name: string; origin: ProxySettingOrigin }

interface NetworkState {
  global: ProxyTier
  channels: Array<AffectedChannel & { setting: ProxyTier; fallback: ProxyTier; inheritsGlobal: boolean }>
  noProxy: string[]
  builtinNoProxy: string[]
  inheritedNoProxy: string[]
  accountFallback?: ProxyTier
}

type SettingsPool = Pick<AccountPool, 'getNetworkPanelSnapshot' | 'updateNetworkPanelSettings'>

const INHERIT_SETTING = { state: 'inherit' } as const
const confirmationKey = randomBytes(32)
const ok = <T>(value: T) => ({ ok: true as const, value })
const fail = (message: string, code = 'bad-request') => ({ ok: false as const, error: { code, message } })

class NetworkSettingsConflict extends Error {}

function tier(
  raw: string | undefined,
  setting: TriStateProxySetting = INHERIT_SETTING,
  origin: ProxySettingOrigin = 'builtin',
): ProxyTier {
  return {
    panelMode: raw === undefined || raw === INHERIT_PROXY_SENTINEL
      ? INHERIT_PROXY_SENTINEL
      : raw === DIRECT_PROXY_SENTINEL ? DIRECT_PROXY_SENTINEL : 'proxy',
    mode: setting.state,
    label: setting.state === 'proxy' ? safeProxyDestinationLabel(setting.proxy.url) : '',
    origin,
  }
}

function networkState(
  base: LoadedNetworkConfig,
  rawPanel: NetworkPanelSettings | undefined,
  account?: { channel: SupportedProxyChannel; accountId: string },
): NetworkState {
  const panel = sanitizeNetworkPanelSettings(rawPanel)
  const merged = mergeNetworkPanelSettings(base, panel)
  const global = tier(panel?.global, merged.defaults.proxy, merged.defaults.proxyOrigin)
  const channels = PROXY_SUPPORTED_CHANNELS.map((id) => {
    const channel = merged.channels.get(id)
    const lower = base.channels.get(id)
    const setting = tier(panel?.channels?.[id], channel?.proxy, channel?.proxyOrigin)
    return {
      id,
      name: descriptorOf(id)?.label ?? id,
      setting,
      fallback: tier(undefined, lower?.proxy, lower?.proxyOrigin),
      inheritsGlobal: setting.mode === 'inherit' && global.mode === 'proxy',
    }
  })
  const inheritedNoProxy = [...new Set(base.defaults.noProxy.flatMap((value) => {
    try {
      const rule = normalizePanelNoProxyRule(value)
      return rule === undefined ? [] : [rule]
    } catch { return [] }
  }))]
  let accountFallback: ProxyTier | undefined
  if (account !== undefined) {
    const channel = base.channels.get(account.channel)
    const exactEnv = channel?.envAccounts?.get(account.accountId)
    const normKey = normalizeEnvAccountKey(account.accountId)
    const normEnv = normKey.length > 0 ? channel?.normalizedEnvAccounts.get(normKey) : undefined
    const environment = exactEnv ?? normEnv
    const yaml = channel?.accounts.get(account.accountId)
    accountFallback = tier(undefined, environment ?? yaml, environment !== undefined ? 'environment'
      : yaml !== undefined ? 'network.yaml' : 'builtin')
  }
  return {
    global,
    channels,
    noProxy: [...(panel?.noProxy ?? [])],
    builtinNoProxy: [...BUILTIN_NO_PROXY],
    inheritedNoProxy,
    ...(accountFallback === undefined ? {} : { accountFallback }),
  }
}

function channelOf(raw: unknown): SupportedProxyChannel {
  if (typeof raw !== 'string' || !isProxySupportedChannel(raw)) throw new NetworkPanelInputError('该渠道不支持面板代理设置')
  return raw
}

function withChannelProxy(
  current: NetworkPanelSettings | undefined,
  channel: SupportedProxyChannel,
  proxy: string | undefined,
): NetworkPanelSettings | undefined {
  const channels = { ...current?.channels }
  if (proxy === undefined) delete channels[channel]
  else channels[channel] = proxy
  return sanitizeNetworkPanelSettings({ ...current, channels })
}

function globalDraft(input: Record<string, unknown>): { keepProxy: boolean; proxy?: string; noProxy: string[] } {
  if (!Array.isArray(input.noProxy) || input.noProxy.length > 256) throw new NetworkPanelInputError('noProxy 必须是最多 256 项的规则列表')
  const noProxy = new Set<string>()
  for (const raw of input.noProxy) {
    const rule = normalizePanelNoProxyRule(raw)
    if (rule !== undefined) noProxy.add(rule)
  }
  const keepProxy = input.proxy === undefined
  return { keepProxy, proxy: keepProxy ? undefined : parsePanelProxy(input.proxy), noProxy: [...noProxy] }
}

type GlobalSaveAction = 'save' | 'override_all' | 'direct'

function isGlobalSaveAction(raw: unknown): raw is GlobalSaveAction {
  return raw === 'save' || raw === 'override_all' || raw === 'direct'
}

function planGlobalSave(
  base: LoadedNetworkConfig,
  current: NetworkPanelSettings | undefined,
  revision: number,
  draft: ReturnType<typeof globalDraft>,
): {
  candidate: NetworkPanelSettings | undefined
  affected: AffectedChannel[]
  unaffected: UnaffectedChannel[]
  unaffectedCount: number
  confirmationFor: (action: GlobalSaveAction) => string
} {
  const candidate = sanitizeNetworkPanelSettings({
    ...current,
    global: draft.keepProxy ? current?.global : draft.proxy,
    noProxy: draft.noProxy,
  })
  const state = networkState(base, candidate)
  const affected = state.channels.filter((row) => row.inheritsGlobal).map(({ id, name }) => ({ id, name }))
  const unaffected = state.channels
    .filter((row) => row.setting.mode !== 'inherit')
    .map(({ id, name, setting }) => ({ id, name, origin: setting.origin }))
  const unaffectedCount = unaffected.length
  const merged = mergeNetworkPanelSettings(base, candidate)
  const proxySnapshot = PROXY_SUPPORTED_CHANNELS.map((id) => merged.channels.get(id)?.proxy)
  // HMAC 绑定 action 与实际候选（含认证信息）、低层配置、受影响与未受影响列表，防止「预览 A、执行 B」。
  const confirmationFor = (action: GlobalSaveAction): string => createHmac('sha256', confirmationKey).update(JSON.stringify([
    action, revision, current, draft.keepProxy, candidate, merged.defaults.proxy, merged.defaults.noProxy,
    proxySnapshot, affected, unaffected, unaffectedCount,
  ])).digest('hex')
  return { candidate, affected, unaffected, unaffectedCount, confirmationFor }
}

function sameConfirmation(submitted: string, expected: string): boolean {
  return /^[0-9a-f]{64}$/.test(submitted) && timingSafeEqual(Buffer.from(submitted, 'hex'), Buffer.from(expected, 'hex'))
}

/** 先保留低层基线，再令新请求读取面板合并的版本。 */
export function activateNetworkPanelSettings(
  panel: NetworkPanelSettings | undefined,
  options?: { clearAccountOverrides?: boolean },
): void {
  activateChannelNetworkConfig(mergeNetworkPanelSettings(getBaseNetworkConfig(), panel), options)
}

export async function handleNetworkSettingsRpc(
  pool: SettingsPool,
  method: string,
  payload: unknown,
  deps: NetworkProbeDeps = {},
): Promise<unknown> {
  if (!['network.settings.get', 'network.settings.previewGlobal', 'network.settings.setChannel',
    'network.settings.setGlobal', 'network.settings.testChannel', 'network.settings.testGlobal'].includes(method)) return undefined
  const input = typeof payload === 'object' && payload !== null && !Array.isArray(payload)
    ? payload as Record<string, unknown> : {}
  try {
    const base = getBaseNetworkConfig()
    if (method === 'network.settings.get') {
      let account: { channel: SupportedProxyChannel; accountId: string } | undefined
      if (input.accountId !== undefined) {
        if (typeof input.accountId !== 'string' || input.accountId.trim() === '' || input.accountId.length > 256) {
          return fail('账号标识不合法')
        }
        account = { channel: channelOf(input.channel), accountId: input.accountId.trim() }
      }
      return ok(networkState(base, pool.getNetworkPanelSnapshot().settings, account))
    }
    if (method === 'network.settings.previewGlobal') {
      const draft = globalDraft(input)
      if (input.action !== undefined && !isGlobalSaveAction(input.action)) {
        return fail('不支持的全局代理保存操作')
      }
      const { settings, revision } = pool.getNetworkPanelSnapshot()
      const { affected, unaffected, unaffectedCount, confirmationFor } = planGlobalSave(base, settings, revision, draft)
      if (input.action !== undefined) {
        const token = confirmationFor(input.action)
        return ok({
          affected,
          unaffected,
          unaffectedCount,
          action: input.action,
          confirmation: token,
          confirmations: { [input.action]: token },
        })
      }
      const confirmations: Record<GlobalSaveAction, string> = {
        save: confirmationFor('save'),
        override_all: confirmationFor('override_all'),
        direct: confirmationFor('direct'),
      }
      return ok({
        affected,
        unaffected,
        unaffectedCount,
        action: 'save' as const,
        confirmation: confirmations.save,
        confirmations,
      })
    }
    if (method === 'network.settings.testChannel') {
      if (Object.hasOwn(input, 'probeUrl') || Object.hasOwn(input, 'url')) return fail('探测目标固定，不接受自定义 URL')
      const channel = channelOf(input.channel)
      const current = pool.getNetworkPanelSnapshot().settings
      const panel = input.proxy === undefined ? current : withChannelProxy(current, channel, parsePanelProxy(input.proxy))
      const merged = mergeNetworkPanelSettings(base, panel)
      const target = probeTarget(deps)
      const effective = resolveEffectiveProxy(merged, channel, '', { targetUrl: target })
      if (deps.fetcher !== undefined) return await runNetworkExitProbe(channel, '', target, effective, deps.fetcher)
      try {
        const probe = createTemporaryChannelFetcher(channel, merged, effective)
        try { return await runNetworkExitProbe(channel, '', target, effective, probe.fetcher) }
        finally { await probe.close() }
      } catch {
        return fail('无法建立临时探测连接，请检查代理地址和连通性', 'probe-network-error')
      }
    }
    if (method === 'network.settings.testGlobal') {
      if (Object.hasOwn(input, 'probeUrl') || Object.hasOwn(input, 'url')) return fail('探测目标固定，不接受自定义 URL')
      const current = pool.getNetworkPanelSnapshot().settings
      const draft = input.noProxy !== undefined
        ? globalDraft(input)
        : {
            keepProxy: input.proxy === undefined,
            proxy: input.proxy === undefined ? undefined : parsePanelProxy(input.proxy),
            noProxy: current?.noProxy ?? [],
          }
      const panel = sanitizeNetworkPanelSettings({
        ...current,
        global: draft.keepProxy ? current?.global : draft.proxy,
        noProxy: draft.noProxy,
      })
      const merged = mergeNetworkPanelSettings(base, panel)
      const mergedForGlobal: LoadedNetworkConfig = { ...merged, channels: new Map() }
      const target = probeTarget(deps)
      const probeChannel = PROXY_SUPPORTED_CHANNELS[0]
      const effective = resolveEffectiveProxy(mergedForGlobal, probeChannel, '', { targetUrl: target })
      if (deps.fetcher !== undefined) return await runNetworkExitProbe('global', '', target, effective, deps.fetcher)
      try {
        const probe = createTemporaryChannelFetcher(probeChannel, mergedForGlobal, effective)
        try { return await runNetworkExitProbe('global', '', target, effective, probe.fetcher) }
        finally { await probe.close() }
      } catch {
        return fail('无法建立临时探测连接，请检查代理地址和连通性', 'probe-network-error')
      }
    }

    let clearAccountProxies = false
    let mutate: Parameters<SettingsPool['updateNetworkPanelSettings']>[0]
    if (method === 'network.settings.setChannel') {
      const channel = channelOf(input.channel)
      const proxy = parsePanelProxy(input.proxy)
      mutate = (current) => withChannelProxy(current, channel, proxy)
    } else {
      const draft = globalDraft(input)
      const { action, confirmation } = input
      if (!isGlobalSaveAction(action)) return fail('不支持的全局代理保存操作')
      if (typeof confirmation !== 'string') return fail('请先预览全局代理影响范围')
      clearAccountProxies = action === 'override_all'
      mutate = (current, revision) => {
        const baseCfg = getBaseNetworkConfig()
        const plan = planGlobalSave(baseCfg, current, revision, draft)
        if (!sameConfirmation(confirmation, plan.confirmationFor(action))) throw new NetworkSettingsConflict()
        if (action === 'override_all') {
          // 对底层 network.yaml / C2A_* 已设过渠道级或账号级代理的渠道写入显式 inherit，真正覆盖全部渠道与账号
          const channels: Partial<Record<SupportedProxyChannel, string>> = {}
          for (const id of PROXY_SUPPORTED_CHANNELS) {
            const baseCh = baseCfg.channels.get(id)
            const hasLowerOverride = baseCh !== undefined && (
              baseCh.proxy.state !== 'inherit'
              || baseCh.accounts.size > 0
              || baseCh.normalizedEnvAccounts.size > 0
              || (baseCh.envAccounts?.size ?? 0) > 0
            )
            if (hasLowerOverride) channels[id] = INHERIT_PROXY_SENTINEL
          }
          return sanitizeNetworkPanelSettings({
            ...plan.candidate,
            channels: Object.keys(channels).length > 0 ? channels : undefined,
          })
        }
        if (action !== 'direct' || plan.affected.length === 0) return plan.candidate
        const channels = { ...plan.candidate?.channels }
        for (const { id } of plan.affected) channels[id] = DIRECT_PROXY_SENTINEL
        return sanitizeNetworkPanelSettings({ ...plan.candidate, channels })
      }
    }
    try {
      await pool.updateNetworkPanelSettings(
        mutate,
        (next) => activateNetworkPanelSettings(next, clearAccountProxies ? { clearAccountOverrides: true } : undefined),
        clearAccountProxies ? { clearAccountProxies: true } : undefined,
      )
    } catch (error) {
      if (error instanceof NetworkSettingsConflict) return fail('代理设置已变化，请重新预览并确认。', 'conflict')
      return fail('代理设置未能保存，请检查状态文件。', 'save-failed')
    }
    return ok(networkState(getBaseNetworkConfig(), pool.getNetworkPanelSnapshot().settings))
  } catch (error) {
    // 只回传这里显式定义的安全输入错误。文件、组件或上游原文可能包含认证信息。
    if (error instanceof NetworkPanelInputError) return fail(error.message)
    return fail('无法读取或解析代理设置，请检查状态文件。', 'settings-failed')
  }
}
