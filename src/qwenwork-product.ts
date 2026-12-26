/**
 * 千问办公（QwenWork）国内站与国际站产品常量。
 * 两站账号体系、网关与 client_id 相互独立，差异全部收敛到这两个常量。
 * @module src/qwenwork-product.ts
 */

export type QwenworkProtocol = 'openai/chat-completions' | 'anthropic/messages' | 'openai/responses' | 'gemini'

export interface QwenworkFallbackModel {
  id: string
  name: string
  protocol: QwenworkProtocol
  rateMultiplier?: number
  supportsImage?: boolean
  supportsReasoning?: boolean
  contextWindow?: number
}

export interface QwenworkProduct {
  readonly id: string
  readonly site: 'cn' | 'intl'
  readonly displayName: string
  readonly origin: string
  readonly gatewayBaseUrl: string
  readonly clientId: string
  readonly redirectUri: string
  readonly clientVersion: string
  readonly userAgent: string
  readonly defaultCredentialRef: string
  readonly settingsNamespace: string
  readonly desktopUserDataDirs: readonly string[]
  readonly fallbackModels: readonly QwenworkFallbackModel[]
}

/** 国内站离线兜底模型：取自真机 /api/desktop/chat-modes 实测目录。 */
const CN_FALLBACK_MODELS: readonly QwenworkFallbackModel[] = [
  { id: 'flash', name: '标准', protocol: 'openai/chat-completions', rateMultiplier: 0, supportsImage: true, supportsReasoning: true, contextWindow: 1000000 },
  { id: 'pro', name: '高级', protocol: 'openai/chat-completions', rateMultiplier: 1, supportsImage: false, supportsReasoning: true, contextWindow: 1000000 },
  { id: 'qwen4-max', name: 'Qwen4-Max', protocol: 'anthropic/messages', rateMultiplier: 1.6, supportsImage: true, supportsReasoning: true, contextWindow: 1000000 },
  { id: 'qwen3.8-max-preview', name: 'Qwen3.8-Max', protocol: 'openai/chat-completions', rateMultiplier: 1.8, supportsImage: true, supportsReasoning: true, contextWindow: 1000000 },
  { id: 'qwen3.8-flash', name: 'Qwen3.8-Flash', protocol: 'openai/chat-completions', rateMultiplier: 0.1, supportsImage: true, supportsReasoning: true, contextWindow: 1000000 },
  { id: 'kimi-k3.2-flash', name: 'Kimi-K3.2-Flash', protocol: 'openai/chat-completions', rateMultiplier: 0.35, supportsImage: true, supportsReasoning: true, contextWindow: 999963 },
  { id: 'minimax-m4', name: 'MiniMax-M4', protocol: 'anthropic/messages', rateMultiplier: 0.64, supportsImage: false, supportsReasoning: true, contextWindow: 500000 },
  { id: 'step-5', name: 'Step-5', protocol: 'openai/chat-completions', rateMultiplier: 0.7, supportsImage: true, supportsReasoning: true, contextWindow: 1000000 },
  { id: 'glm-5.4', name: 'GLM-5.4', protocol: 'openai/chat-completions', rateMultiplier: 1.2, supportsImage: false, supportsReasoning: true, contextWindow: 1000000 },
  { id: 'ling-3.1-flash', name: 'Ling-3.1-Flash', protocol: 'openai/chat-completions', rateMultiplier: 0.1, supportsImage: false, supportsReasoning: true, contextWindow: 1000000 },
  { id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash', protocol: 'openai/chat-completions', rateMultiplier: 0.1, supportsImage: true, supportsReasoning: true, contextWindow: 1000000 },
  { id: 'deepseek-v4-pro', name: 'Deepseek-V4-Pro', protocol: 'openai/chat-completions', rateMultiplier: 0.2, supportsImage: false, supportsReasoning: true, contextWindow: 1000000 },
  { id: 'glm-5.3', name: 'GLM-5.3', protocol: 'openai/chat-completions', rateMultiplier: 1.2, supportsImage: false, supportsReasoning: true, contextWindow: 1000000 },
  { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash', protocol: 'openai/chat-completions', rateMultiplier: 0.2, supportsImage: false, supportsReasoning: true, contextWindow: 1000000 },
  { id: 'kimi-k3.1-pro', name: 'Kimi-K3.1-Pro', protocol: 'openai/chat-completions', rateMultiplier: 2.4, supportsImage: true, supportsReasoning: true, contextWindow: 1000000 },
  { id: 'minimax-m3.1-flash', name: 'MiniMax-M3.1-Flash', protocol: 'anthropic/messages', rateMultiplier: 0.8, supportsImage: true, supportsReasoning: true, contextWindow: 1000000 },
]

// 国际站离线兜底清单：仅在网络不可达/拉取失败时兜底展示，在线时完全采信远端目录、不做本地白名单裁剪。
const INTL_FALLBACK_MODELS: readonly QwenworkFallbackModel[] = [
  { id: 'qwen3.8-flash', name: 'Qwen3.8-Flash', protocol: 'openai/chat-completions', rateMultiplier: 0.1, supportsImage: true, supportsReasoning: true, contextWindow: 1000000 },
  { id: 'glm-5.3', name: 'GLM-5.3', protocol: 'openai/chat-completions', rateMultiplier: 1.2, supportsImage: false, supportsReasoning: true, contextWindow: 1000000 },
  { id: 'gpt-6.1-sol', name: 'GPT-6.1-Sol', protocol: 'openai/chat-completions', rateMultiplier: 2.4, supportsImage: true, supportsReasoning: true, contextWindow: 400000 },
  { id: 'qwen3.8-max', name: 'Qwen3.8-Max', protocol: 'openai/chat-completions', rateMultiplier: 1.8, supportsImage: true, supportsReasoning: true, contextWindow: 1000000 },
  { id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash', protocol: 'openai/chat-completions', rateMultiplier: 0.1, supportsImage: true, supportsReasoning: true, contextWindow: 1000000 },
  { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash', protocol: 'openai/chat-completions', rateMultiplier: 0.2, supportsImage: false, supportsReasoning: true, contextWindow: 1000000 },
  { id: 'kimi-k3.1-pro', name: 'Kimi-K3.1-Pro', protocol: 'openai/chat-completions', rateMultiplier: 2.4, supportsImage: true, supportsReasoning: true, contextWindow: 1000000 },
  { id: 'qwen4-max', name: 'Qwen4-Max', protocol: 'anthropic/messages', rateMultiplier: 1.6, supportsImage: true, supportsReasoning: true, contextWindow: 1000000 },
  { id: 'minimax-m4', name: 'MiniMax-M4', protocol: 'anthropic/messages', rateMultiplier: 0.64, supportsImage: false, supportsReasoning: true, contextWindow: 500000 },
  { id: 'minimax-m3.1-flash', name: 'MiniMax-M3.1-Flash', protocol: 'anthropic/messages', rateMultiplier: 0.8, supportsImage: true, supportsReasoning: true, contextWindow: 1000000 },
]

export const QWENWORK: QwenworkProduct = {
  id: 'qwenwork',
  site: 'cn',
  displayName: '千问办公',
  origin: 'https://qwenwork.cn',
  gatewayBaseUrl: 'https://gateway.qwenwork.cn',
  clientId: 'e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb',
  redirectUri: 'qwenwork-cn://',
  clientVersion: '2.9.1',
  userAgent: 'QwenWork/2.9.1 (Windows; x64)',
  defaultCredentialRef: 'QWENWORK_ACCESS_TOKEN',
  settingsNamespace: 'llm-qwenwork',
  // 双站目录互不交叉：国内站只认自己的 `%APPDATA%\QwenWorkCN`。
  desktopUserDataDirs: ['QwenWorkCN'],
  fallbackModels: CN_FALLBACK_MODELS,
}

export const QWENWORKINTL: QwenworkProduct = {
  id: 'qwenworkintl',
  site: 'intl',
  displayName: '千问办公国际版',
  origin: 'https://qwenwork.ai',
  gatewayBaseUrl: 'https://gateway.qwenwork.ai',
  clientId: 'cc65e5fc-05bd-4f5d-a4e8-0df19aa3d75a',
  redirectUri: 'qwenwork://',
  clientVersion: '2.9.1',
  userAgent: 'QwenWork/2.9.1 (Windows; x64)',
  defaultCredentialRef: 'QWENWORKINTL_ACCESS_TOKEN',
  settingsNamespace: 'llm-qwenworkintl',
  // 国际站官方桌面端（global 2.1.0）把登录态写在 `%APPDATA%\QwenWork`（见参考实现
  // magpie-qwenwork-firee `docs/reverse/qwenwork-cn/endpoints.json` 的 `builds.global.userDataDir`）；
  // `QwenWorkIntl` 仅作历史候选保留。两者都不在国内站候选里 ⇒ 两站候选集合不相交。
  desktopUserDataDirs: ['QwenWork', 'QwenWorkIntl'],
  fallbackModels: INTL_FALLBACK_MODELS,
}

export function qwenworkProductById(id: string): QwenworkProduct | undefined {
  if (id === QWENWORK.id) return QWENWORK
  if (id === QWENWORKINTL.id) return QWENWORKINTL
  return undefined
}
