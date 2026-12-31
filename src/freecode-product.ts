/**
 * Freecode（freecode.sh）桌面中继产品常量。
 *
 * ## 接入边界（2026-12-31 对本机官方桌面端 0.1.0-rc.2046 的只读核对）
 *
 * Freecode 不发行 API Key，也没有公开的推理 API。本接入**只复用本机官方桌面端
 * 自带的中继**：桌面端登录后会在 `127.0.0.1` 的随机端口启动中继，并把地址与
 * 一次性 relayKey 写入 `~/.freecode/native/desktop/config/opencode/opencode.json`。
 * 本插件只读取该文件中的 `providers.freecode.settings.{baseURL,apiKey}` 与模型
 * 元数据，把标准 Anthropic Messages 请求交给官方桌面端；**不读取 session.json、
 * 不提取 Cookie/令牌、不伪造设备身份、不做多账号轮换或额度绕过**。
 *
 * ⚠️ 因此本渠道要求：官方 Freecode 桌面端正在运行且已登录。桌面端退出、切换账号
 * 或重启换端口后，下一次请求会重读配置；未运行时不提供模型（也不会缓存密钥）。
 * 免费额度、设备校验、用量限制全部由官方桌面端自行处理。
 *
 * @module freecode-product
 */

/** 一个由官方桌面中继声明的模型。 */
export interface FreecodeModel {
  readonly id: string
  readonly name: string
  readonly contextWindow?: number
  readonly maxTokens?: number
  /** 官方目录声明支持图片输入（本适配器首版仅文本，目录里仍保守声明 text）。 */
  readonly supportsImage?: boolean
}

/** Freecode 桌面中继产品常量。 */
export interface FreecodeProduct {
  readonly id: 'freecode'
  readonly displayName: string
  /** 官方桌面端配置目录（`~/.freecode/native/desktop/config/opencode`）。 */
  readonly relayConfigRelativePath: readonly string[]
  /** 官方桌面端配置的环境变量覆盖（与官方 `FREECODE_HOME` 对齐）。 */
  readonly homeEnv: string
  readonly defaultCredentialRef: string
  readonly requestTimeoutMs: number
  readonly fallbackModels: readonly FreecodeModel[]
}

export const FREECODE: FreecodeProduct = {
  id: 'freecode',
  displayName: 'Freecode',
  relayConfigRelativePath: Object.freeze(['.freecode', 'native', 'desktop', 'config', 'opencode', 'opencode.json']),
  homeEnv: 'FREECODE_HOME',
  defaultCredentialRef: 'FREECODE_ACCESS_TOKEN',
  requestTimeoutMs: 240_000,
  fallbackModels: Object.freeze([
    { id: 'free', name: 'DeepSeek 4.1 Flash 12-14' },
    { id: 'muse-ember', name: 'Muse Ember 1.1' },
  ]),
}

/** 上游路由前缀；桌面配置里的模型 id 不带前缀，请求体使用 `freecode/<id>`。 */
export const FREECODE_ROUTE_PREFIX = 'freecode/'

/** 去掉可选的 `freecode/` 前缀，得到目录里的裸模型 id。 */
export function normalizeFreecodeModelId(modelId: string): string {
  const trimmed = modelId.trim()
  return trimmed.startsWith(FREECODE_ROUTE_PREFIX)
    ? trimmed.slice(FREECODE_ROUTE_PREFIX.length)
    : trimmed
}
