import { maskProxyPassword } from '../../src/proxy-mask.js'

export const NETWORK_SETTINGS_CHANGED = 'dim-jh:network-settings-changed'
export const NETWORK_OPEN_SETTINGS = 'dim-jh:open-settings'

// 账号和渠道都不能在提示、测试结果或报错里展示认证信息。
export function redactProxyText(text) {
  return maskProxyPassword(String(text ?? '')).replace(/(\w+:\/\/)[^/@]+@/g, '$1')
}

const PROXY_ORIGIN = {
  panel: '管理面板',
  'network.yaml': 'network.yaml',
  environment: '环境变量',
  builtin: '内置默认',
}

export function describeProxyOrigin(origin) {
  return Object.hasOwn(PROXY_ORIGIN, origin) ? PROXY_ORIGIN[origin] : '未知'
}

export function channelProxyFor(network, provider) {
  // RPC 的 channels 本身就是封闭白名单；不从账号数、注册表或渠道名推断。
  return network?.channels?.find((entry) => entry.id === provider)
}

function tierSummary(tier) {
  const origin = Object.hasOwn(PROXY_ORIGIN, tier.origin) ? PROXY_ORIGIN[tier.origin] : '未知'
  const label = tier.mode === 'proxy' && tier.label ? `（${redactProxyText(tier.label)}）` : ''
  return `${tier.mode === 'proxy' ? `代理${label}` : '直连'} · 来源：${origin}`
}

function globalProxySummary(global) {
  if (!global) return '全局设置尚未读取'
  if (global.mode === 'inherit') return '全局未配置代理，使用本机直连 · 来源：内置默认'
  return `全局${tierSummary(global)}`
}

export function channelProxySummary(channel, global) {
  if (!channel) return '本渠道代理设置尚未读取'
  if (channel.setting.mode !== 'inherit') return `渠道${tierSummary(channel.setting)}`
  return globalProxySummary(global)
}

export function channelProxyFallbackSummary(channel, global) {
  const fallback = channel.fallback ?? (channel.setting.panelMode === 'inherit' ? channel.setting : null)
  if (!fallback) return '清除面板覆盖后，先使用本渠道的文件或环境变量配置；若都未设置，再跟随全局。'
  const next = fallback.mode === 'inherit' ? globalProxySummary(global) : `渠道${tierSummary(fallback)}`
  return `本面板留空或清除覆盖后：${next}。`
}

export function accountProxyFallbackSummary(tier, channel, global) {
  if (tier && tier.mode !== 'inherit') return `账号留空或清除覆盖后：账号${tierSummary(tier)}。`
  const next = channelProxySummary(channel, global)
  return tier
    ? `账号留空或清除覆盖后：${next}。`
    : `账号留空后先跟随账号级文件或环境变量配置；若没有这类配置，则跟随渠道（${next}）。`
}

export function inheritedGlobalProxyTitle(network, provider) {
  const channel = channelProxyFor(network, provider)
  if (channel?.inheritsGlobal !== true || network.global?.mode !== 'proxy') return null
  return `继承${globalProxySummary(network.global)}`
}

export function channelProxyBadge(network, provider) {
  const channel = channelProxyFor(network, provider)
  if (!channel) return null
  if (channel.setting.mode === 'proxy') {
    return { tier: 'channel', label: '渠道', title: `代理模式：${channelProxySummary(channel, network.global)}` }
  }
  if (channel.setting.mode === 'inherit' && network.global?.mode === 'proxy') {
    return { tier: 'global', label: '全局', title: `继承${globalProxySummary(network.global)}` }
  }
  return { tier: 'direct', label: '直连', title: `代理模式：${channelProxySummary(channel, network.global)}` }
}

export function accountProxyBadge(account, provider, network) {
  const channel = channelProxyFor(network, provider)
  if (!channel) return null
  const raw = String(
    account?.opencodeProxy ?? account?.minimaxIntlProxy ?? account?.geminiProxy ?? account?.qoderProxy ?? '',
  ).trim()
  if (raw === 'direct') {
    return { tier: 'direct', label: '账号直连', title: '代理模式：直连（账号级强制直连）' }
  }
  if (raw !== '') {
    return { tier: 'account', label: '账号代理', title: `代理模式：账号代理（${redactProxyText(raw)}）` }
  }
  if (channel.setting.mode === 'proxy') {
    return { tier: 'channel', label: '渠道代理', title: `代理模式：${channelProxySummary(channel, network.global)}` }
  }
  if (channel.setting.mode === 'direct') {
    return { tier: 'direct', label: '渠道直连', title: `代理模式：${channelProxySummary(channel, network.global)}` }
  }
  if (network.global?.mode === 'proxy') {
    return { tier: 'global', label: '全局代理', title: `代理模式：继承${globalProxySummary(network.global)}` }
  }
  if (network.global?.mode === 'direct') {
    return { tier: 'direct', label: '全局直连', title: `代理模式：${channelProxySummary(channel, network.global)}` }
  }
  return { tier: 'direct', label: '直连', title: '代理模式：直连（三级均未配置代理）' }
}

export function channelProxyIndicator(channel, global) {
  const mode = channel.setting.mode === 'inherit' ? global?.mode : channel.setting.mode
  return mode === 'proxy' ? 'proxy' : 'direct'
}
