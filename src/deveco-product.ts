/**
 * DevEco Code（华为 DevEco Studio 内置模型通道）产品常量与兜底模型表。
 *
 * ## 这条通道是什么
 *
 * 华为 DevEco Studio 的 AI 编程助手（CLI 名 `deveco`）自带一条**内置免费模型通道**：
 * 用户用华为账号（中国站 `siteId=1`）走网页登录拿到 `accessToken`，之后模型目录与
 * 推理请求都打 `https://cn.devecostudio.huawei.com`。它与本仓库已有的 `codearts`
 * 虽然同为华为系，但 `codearts` 走华为云 `SDK-HMAC-SHA256` 签名 + STS 换证，
 * 这里是「浏览器 OAuth 换证 + 自研 SSE 协议」⇒ **协议完全不同源**，独立适配器，
 * 不共用 `CodeArtsAdapter`（`AGENTS.md` 的「编排可抽象，协议不抽象」）。
 *
 * ## 证据等级（2026-12-12 本机真机实测）
 *
 * 权威记录：`docs/agent-notes/providers-deveco.md`（下文 `§N` 均指它）。
 *
 * - **实测**（本机真机探针跑出，探针脚本与原始报文**不入库**，结论见笔记 §1 与 §3）：
 *   `apiBase`、登录页路径、`appid=1008`、
 *   回调路径与成功/失败收尾页、模型目录形状与暴露模型、推理请求头字面量、
 *   「新建上游会话 ≈ 5 次/分钟」的限流形态。
 * - **推断**（二手实现 `deveco2api` / `dsh-deveco2api`，未经独立抓包）：
 *   目录字段语义（`context_window` = 上下文窗口、`output` = 单次输出上限）、
 *   会话复用 TTL 与「新建会话最小间隔」的取值、换证链用的浏览器 UA。
 *
 * ## 本模块职责
 *
 * **产品配置的唯一真源**，纯数据、零 import（与 `qurwork-product.ts` 同定位）：
 * 端点与登录入口、凭据 ref 命名、请求头字面量、兜底模型表、会话策略常量。
 * 协议函数（凭据、URL、ID、请求头、目录解析、错误归一、思维链切分）全部在
 * `src/deveco.ts`，本模块**不放任何逻辑**（唯一的例外是按 id 查兜底表的小助手，
 * 与 `qurwork-product.ts` 的 `qurworkFallbackModelOf` 同形）。
 *
 * @module src/deveco-product.ts
 */

/** DevEco 渠道 provider id（`provider-registry.ts` 要求纯小写字母、无连字符）。 */
export type DevecoProviderId = 'deveco'

/**
 * 兜底模型条目（远端目录不可用时的冷启动占位）。
 *
 * ⚠️ 字段名与语义对齐目录里的原始字段：`contextWindow` ← `context_window`，
 * `maxTokens` ← `output`（是**单次输出上限**，不是上下文窗口）。
 */
export interface DevecoFallbackModel {
  /** 上游 `model_id`（目录里唯一可信的模型 id，请求体 `model` 直接用它）。 */
  readonly id: string
  /** 上下文窗口（token）。DSH 以它换算压缩阈值，**不得编造**。 */
  readonly contextWindow: number
  /** 单次输出上限（token）= 目录里的 `output`。 */
  readonly maxTokens: number
  /** 是否思考模型（目录 `thinking_mode: "on"`）。 */
  readonly thinking: boolean
}

/** DevEco 渠道产品配置（纯数据）。 */
export interface DevecoProduct {
  readonly id: DevecoProviderId
  /** 产品展示名（账号默认昵称、错误文案用；**不是** registry 的 `label`）。 */
  readonly displayName: string
  /** Jet Hub 左栏显示名（`ProviderDescriptor.label` 那一列）。 */
  readonly label: string
  /** 站点 origin，**不带**尾斜杠（所有端点都拼在它后面）。 */
  readonly apiBase: string
  /** 登录拉起页路径（浏览器打开，带 `port`/`appid`/`code` 三个 query）。 */
  readonly loginApplyPath: string
  /** 本地回调路径（授权页把 `tempToken` 送到 `http://localhost:<port>` + 本路径）。 */
  readonly callbackPath: string
  /** 登录成功后浏览器收尾页（**不参与换证**，只为让用户看到结果、不白屏）。 */
  readonly loginSuccessPath: string
  /** 登录失败/取消后浏览器收尾页（同样不参与换证）。 */
  readonly loginFailedPath: string
  /** OAuth client 标识（固定值，不是秘钥）。 */
  readonly appId: string
  /** 默认凭据 ref 名。 */
  readonly defaultCredentialRef: string
  /** 账号池 ref 前缀（账号 ref 形如 `DEVECO_ACCOUNT_<后缀>`）。 */
  readonly refPrefix: string
  /** 推理请求的 UA（目录与对话都用它）。 */
  readonly userAgent: string
  /**
   * 换证链（`temptoken/check` → `jwToken/check`）用的**浏览器** UA。
   *
   * ⚠️ 与 `userAgent` 刻意不同：换证端点按浏览器特征校验，推理端点认 CLI 特征
   * （笔记 §1「UA 用 `deveco/0.2.0` 可用（推理头）；
   * 换证用浏览器 UA」）。混用会让换证链在某个环节被拒，且**报错形态很含糊**。
   */
  readonly browserUserAgent: string
  /** `x-deveco-client` 请求头的值。 */
  readonly xDevecoClient: string
  /** `x-deveco-project` 请求头的值。 */
  readonly xDevecoProject: string
  /** 模型目录 query 里的 `pluginVersion`（`CLI.<ver>` 形态）。 */
  readonly pluginVersion: string
  /**
   * 上游会话（`Session-Id`）的复用 TTL（毫秒）。
   *
   * 「新建上游会话」有独立且更严的闸（≈5 次/分钟），复用同一 `Session-Id` 时实测
   * 12 连发、6 并发全部 200 ⇒ 会话池按本 TTL 轮换，而不是每请求新开。
   */
  readonly sessionTtlMs: number
  /**
   * 新建上游会话之间的**最小间隔**（毫秒）。
   *
   * 12 s ≈ 5 次/分钟，正好贴着实测闸门（笔记 §3 的限流复现序列）
   * 再留一点余量；低于它就会周期性撞 `UserSessionLimitExceeded`（表现为「空回复」）。
   */
  readonly newSessionMinGapMs: number
}

/** DevEco 渠道产品常量（唯一真相源）。 */
export const DEVECO: DevecoProduct = {
  id: 'deveco',
  displayName: 'DevEco Code',
  // ⚠️ 与客户端 `plugin-src/client/jet-hub.js` 的 `PROVIDERS` 里 deveco 那条 label 逐字一致。
  label: 'DevEco Code (华为)',
  apiBase: 'https://cn.devecostudio.huawei.com',
  // 注意两处路径前缀不同：拉起页在 `console/DevEcoIDE/apply`，收尾页在
  // `console/DevEcoCode/loginSuccess`（实测如此，不是笔误；照抄即可）。
  loginApplyPath: '/console/DevEcoIDE/apply',
  callbackPath: '/callback',
  loginSuccessPath: '/console/DevEcoCode/loginSuccess',
  loginFailedPath: '/console/DevEcoCode/loginFailed',
  appId: '1008',
  // ⚠️ 前缀必须与 `src/jet-hub-store.ts` 的 `REF_PREFIX_TO_PROVIDER` 左侧逐字一致：
  //    否则 `state.json` 缺失/损坏时无法从凭据 ref 反推 provider ⇒ 账号**静默消失**。
  defaultCredentialRef: 'DEVECO_ACCOUNT',
  refPrefix: 'DEVECO',
  // 推理 UA：实测可用（`deveco/0.2.0`）。换证链用下面的浏览器 UA。
  userAgent: 'deveco/0.2.0',
  // 换证链实测可用的浏览器 UA（本机登录探针用的就是这串，探针不入库；见笔记 §1）。
  browserUserAgent:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  xDevecoClient: 'cli',
  xDevecoProject: 'global',
  // 实测 `CLI.0.2.0`；上游对该值**不敏感**（`CLI.0.0.0` / `CLI.0.3.0-stable` 返回同一份
  // 目录），但 `localVersion` 必须恒 `0` —— 用真实版本号当 `localVersion` 会让服务端
  // 返回「空增量目录」。
  pluginVersion: 'CLI.0.2.0',
  // 30 min：二手实现（Python 代理的 `session_ttl_minutes`）的既有取值，本机实测
  // 只验证了「同会话连发/并发全 200」，未验证 TTL 边界 ⇒ 按保守值起步。
  sessionTtlMs: 30 * 60 * 1000,
  // 12 s ≈ 5 次新会话/分钟（实测阈值下限），贴着闸门再留余量。
  newSessionMinGapMs: 12_000,
}

/**
 * 兜底模型表（**2026-12-12 本机实测目录的暴露列表**，目录版本 `version: 19`）。
 *
 * ## ⚠️ 兜底表只用于冷启动占位，运行期一律采信远端目录
 *
 * 目录**会变**，而且已经变过：二手材料的快照是 `GLM-5.1` / `GLM-5.3` /
 * `Qwen3_VL_235B`，2026-12-12 本机实测已是 `DeepSeek-V4.1-Flash-1017` /
 * `GLM-5.3` / `Qwen3_5_397B_A17B_w8a8_single`（且 Qwen 在 `blacklist` 里 ⇒
 * **暴露列表只有前两个**）。所以：
 *
 * - 本表只承接「远端目录不可用且无缓存」的冷启动；
 * - 远端目录一旦可用，窗口/输出上限/思考标记**全部以远端为准**（本地值不得盖过权威值）；
 * - 本表数字**逐条照抄**实测目录，不四舍五入、不取整。`contextWindow` 是 DSH
 *   自动压缩阈值的分母：编大了压缩几乎不触发、编小了还剩一半上下文就强行压缩。
 *
 * ## 为什么只有两个模型
 *
 * 暴露列表 = 服务端目录全部 `model_configs` − `task_default_model_map.blacklist`。
 * 本次实测 `blacklist` 命中的是 `Qwen3_5_397B_A17B_w8a8_single` ⇒ 只剩这两个。
 * ⚠️ `blacklist` 是「UI 暴露名单/合规名单」，**不是权限闸**（二手实测过：
 * 名单里的模型直调仍能成功）。要不要越过它取视觉能力，是适配器层的显式决策，
 * 不在本表体现。
 */
export const DEVECO_FALLBACK_MODELS: readonly DevecoFallbackModel[] = Object.freeze([
  {
    // 上下文 1 048 576、输出 131 072、thinking_mode "on"（实测；目录里它同时声明
    // input_modalities: ["text","image","video"]，且 2026-12-12 第二轮实测确认
    // **data URL 图片能收**（prompt_tokens 9 → 199，回答正确））。
    id: 'DeepSeek-V4.1-Flash-1017',
    contextWindow: 1_048_576,
    maxTokens: 131_072,
    thinking: true,
  },
  {
    // 上下文 170 000、输出 32 000、thinking_mode "on"（实测；纯文本模型，
    // 带图会被上游以 `BadRequest` + `param.originalMessage: "… is not a multimodal model"` 拒掉）。
    id: 'GLM-5.3',
    contextWindow: 170_000,
    maxTokens: 32_000,
    thinking: true,
  },
])

/** 按 id 查兜底模型元数据（大小写敏感；上游 model id 是大小写敏感的精确串）。 */
export function devecoFallbackModelOf(id: string): DevecoFallbackModel | undefined {
  return DEVECO_FALLBACK_MODELS.find((model) => model.id === id)
}

/**
 * 启用**结构化思考**（请求体 `thinking: { type: "enabled" }`）所需的最小输出预算（token）。
 *
 * ## 为什么需要这个门限
 *
 * 实测（2026-12-12 第三轮探针）：传 `thinking: { type: "enabled" }` 时，两个模型都会把
 * 推理放进 `delta.reasoning_content`、`content` 只出正文，且流里**没有** `</think>`
 * —— 这是推荐路径。但思考内容**同样计入 `completion_tokens`** ⇒ 预算极小时会出现
 * `finish_reason: "length"` + `content` 为空 + `reasoning_content` 非空，
 * 表现为「想了很久，一个字没回」。
 *
 * 512 是「低于它一定不值得开结构化思考」的保守门限：实测 512 档仍可能被思考吃满，
 * 所以适配器可以上调本值，**不要**下调；`max_tokens` 本身的下限另见
 * `src/deveco.ts` 的 `DEVECO_MIN_MAX_TOKENS`（这里是「何时开思考」，那里是「预算的地板」）。
 */
export const DEVECO_MIN_THINKING_MAX_TOKENS = 512
