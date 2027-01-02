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
  /**
   * 官方桌面端配置文件的默认相对路径（相对 `$HOME`）：
   * `~/.freecode/native/desktop/config/opencode/opencode.json`。
   */
  readonly relayConfigRelativePath: readonly string[]
  /**
   * `FREECODE_HOME` 覆盖下的**候选**相对路径（相对 `$FREECODE_HOME`）。
   *
   * ⚠️ 官方运行时对同一个变量有**两种**用法，故这里两个布局都试：
   * - `join(FREECODE_HOME, 'config', 'opencode', 'opencode.json')` —— 视它替换
   *   `~/.freecode/native/desktop`（`runtime.mjs` 的 worktrees 根用的是这个读法）；
   * - `join(FREECODE_HOME, 'native', 'desktop', 'config', 'opencode', 'opencode.json')`
   *   —— 视它替换 `~/.freecode`（同文件里 scratch 根用的是这个读法）。
   * 两者**都出现在同一份官方产物里**（`FREECODE_HOME || join(homedir(), '.freecode',
   * 'native', 'desktop')` 与 `FREECODE_HOME ? join(FREECODE_HOME, 'scratch') : …`），
   * 无法从代码判定哪一个是「配置」的语义 ⇒ 不做猜测，按顺序尝试。
   */
  readonly homeOverrideRelativePaths: readonly (readonly string[])[]
  /** 官方桌面端配置的环境变量名。 */
  readonly homeEnv: string
  readonly requestTimeoutMs: number
}

export const FREECODE: FreecodeProduct = {
  id: 'freecode',
  displayName: 'Freecode',
  relayConfigRelativePath: Object.freeze(['.freecode', 'native', 'desktop', 'config', 'opencode', 'opencode.json']),
  homeOverrideRelativePaths: Object.freeze([
    Object.freeze(['config', 'opencode', 'opencode.json']),
    Object.freeze(['native', 'desktop', 'config', 'opencode', 'opencode.json']),
  ]),
  homeEnv: 'FREECODE_HOME',
  requestTimeoutMs: 240_000,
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
