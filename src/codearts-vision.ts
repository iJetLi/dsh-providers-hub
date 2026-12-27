/**
 * codearts 的**视觉能力事实** + `analyzeImage` 的**可见性判据**（无依赖叶子模块）。
 *
 * ## ⚠️ 为什么这些事实要独立成一个叶子模块
 *
 * 本模块有两个消费者，而它们在依赖图上**分居两侧**：
 *
 * 1. `analyze-image.ts`（工具层）—— 注册工具、并在执行期判「当前路由还用不用得着它」；
 * 2. `llm-register-compat.ts`（**适配器注册期**包装）—— 逐请求把该工具从
 *    **非 codearts 路由**的工具表里摘掉（2026-10-23 真实报障的修法，见下）。
 *
 * 第 2 个点若直接从 `llm-adapter.ts` 取谓词就会**成环**
 *（`llm-register-compat → llm-adapter → llm-register-compat`）⇒ 把「事实」
 * 下沉到这个**不 import 任何模块**的叶子，`llm-adapter.ts` 再反向 re-export
 * 保持既有导入路径不变（全仓只有这一处定义，不是第二套同义判据）。
 *
 * ## ⚠️⚠️ 为什么必须「按路由摘掉」，而不只是修 schema（真实报障，2026-10-23）
 *
 * 用户对 **codebuddy / workbuddy** 发消息**每轮必失败**：
 *
 * ```
 * 本轮运行失败workbuddy: 工具定义不合规，请新建任务重试 invalid function call parameters
 * INVALID_REQUEST
 * ```
 *
 * 取证链（会话 `session-8e5481b1` / `session-0a073d28`，2026-10-23）：
 *
 * | 证据 | 内容 |
 * |---|---|
 * | 落盘 `request/header` | 280 个工具里**唯一**一个 `parameters` 不是 `{type:'object',…}` 的就是 `analyzeImage`（当时是 `{}`） |
 * | **同会话对照** | 同一份 283 工具清单：`qoder` / `codearts` / `loomy` 全部正常产出，只有 `workbuddy` / `buddy` 硬 400 |
 * | 上游原文 | `{"code":11129,"msg":"invalid function call parameters","displayTips":{"zh":"工具的参数结构不符合当前模型要求，被服务端拒绝…"}}` |
 * | **真机 A/B** | 同账号同消息，只改那一个 schema：`{}` → **400**；`{type:'object',properties:{}}` → **200**（两站各自复现） |
 * | **整份清单** | 280 个工具原样 → **400**；只把 `analyzeImage` 换成正确形状 → **200** ⇒ 清单里没有第二个不合规定义 |
 *
 * ⇒ 「空 schema」是**传输缺陷**（已在 `analyze-image.ts` 修掉），而「别家根本不该看到
 * 这个工具」是**作用域缺陷**（本模块负责）。两者都要修：只修 schema 的话，腾讯之外的
 * 严格上游、以及模型误调用（执行期必然抛「不属于 codearts」）仍然会发生。
 *
 * ## ⚠️⚠️⚠️ 同一个根因在**三个**上游复现，错误码/文案/失败形态各不相同（2026-10-23 实测）
 *
 * 用户先报 buddy/workbuddy，随后报 TRAE 的 `4027`。**那是同一个缺陷**，只是各家的
 * 校验器说法不同 —— 而**失败形态**的差异会直接改变排查难度：
 *
 * | 渠道 | 错误码 | 文案 | HTTP | 藏在哪 |
 * |---|---|---|---|---|
 * | buddy `copilot.tencent.com` | `11129` | `invalid function call parameters` | **400** | HTTP 体 |
 * | workbuddy `www.workbuddy.ai` | `11129` | 同上（`displayMsg.zh` = 工具定义不合规） | **400** | HTTP 体 |
 * | **trae** | **`4027`** | **`tools.0.function.parameters must be a JSON Schema of type object`** | **200** | **流内**（`event:progress_notice` 之后） |
 *
 * 三条可推广的教训：
 *
 * 1. **`tools.0` 不是「第 0 个工具有问题」的通例，而是「问题工具恰好排在第 0 位」** ——
 *    本仓工具按名排序，`analyzeImage` 恰在首位 ⇒ 换 20 个 provider 它都是
 *    `tools.0`。排查时**必须**先解出 `tools.N` 是哪个工具，别被 `0` 误导成
 *    「工具表整体非法」。
 * 2. **只看 HTTP 码会把 TRAE 这类误判成成功**：它的 4027 是 HTTP 200 + 流内错误，
 *    与本仓 TRAE 那条「流内 `code=4006` 不得归 SERVER」（见
 *    `docs/agent-notes/providers-trae.md`）**同一形态** ⇒ 判「成功」必须看流是否
 *    产出了正文，而不是状态码。
 * 3. **判别力来自「只改那一个变量」**：TRAE 上同样跑了 A/B（原样清单 → 逐字复现 4027；
 *    只把 `analyzeImage` 换成 `{type:'object',properties:{}}` → 正常收尾），
 *    并复核了作用域摘除后**实发 279/280 且未修清单也不再被拒**。
 *
 * ⚠️ 与 TRAE 的既有笔记不冲突：`providers-trae.md` 记的是 `4001`（auth）/
 * `4006`（体积超限）两个码，`4027`（工具定义不合规）是**第三个**，此前无记载。
 *
 * ## ⚠️⚠️ 为什么不是「按 agent 作用域 restrict」—— 时序上做不到
 *
 * `dsh-tools` 确实有 `restrict({deny:[…]})`（按调用者作用域收窄**全局**工具），
 * 但它在 `dsh-agent-loop` 里**永远晚一步**：
 *
 * - `preStep()` 先 `systemPrompt.assemble(...)`（**工具表在这一次组装里就固化了**），
 *   之后才派发 `agent/pre-step` 瀑布 ⇒ 在 pre-step 里 restrict 影响的是**下一步**；
 * - `agent/request` 瀑布更晚（其文档原文：「On step admission, this runs **after
 *   assembly**」）；
 * - 而「用户刚选的新模型」只存在于 `dsh-api-session-controller` 的
 *   `modelSelection` 投影里（`{lastUsed, pending}`），插件侧读不到 ⇒
 *   组装那一刻拿不到「即将使用」的路由。
 *
 * 结果就是「从 codearts 切到 buddy 的**第一步**仍然会 400」—— 正是用户报的这个症状。
 * 故判据下沉到**适配器层逐请求求值**：那里 `options.provider` / `options.model`
 * 就是**本次请求的真实路由**，零时序、零状态、零竞态，且与本插件注册的**全部 20 个
 * 渠道**（含 buddy 系）同时生效。
 *
 * ⚠️ 已知边界（如实登记）：**非本插件注册的 provider**（harness 自带的官方 deepseek /
 * anthropic 等）不经过我们的包装 ⇒ 它们仍会在工具表里看到 `analyzeImage`（那些上游
 * 不校验工具定义、也不会因此失败，但模型可能误调用并被执行期判据拒绝）。
 * harness 目前**没有**「按路由呈现工具」的机制：官方 `read_image` 的做法同样是
 * 「全局注册 + 执行期断言」（见 `analyze-image.ts` 的 `assertImageCapableRoute` 同款）。
 *
 * ⚠️ 另一处已知边界：**聚合渠道**（`aggregate`）路由 id 不是 `codearts`，故即便它
 * 轮换到 codearts 的文本模型，本工具也会被摘掉 —— 这与修前的**执行期判据一致**
 *（`shouldOfferAnalyzeImage` 同样只认 `provider === 'codearts'`），不是新引入的回归。
 *
 * @module
 */

/**
 * codearts 的 provider id。
 *
 * ⚠️ 这个字面量在 `llm-adapter.ts` 里以 `PROVIDER` 具名 re-export —— 全仓
 * **只有这一处定义**（两条腿不一致会让「摘掉」与「断言」分叉）。
 */
export const CODEARTS_PROVIDER = 'codearts'

/**
 * `analyzeImage` 的工具名。
 *
 * 与 IDE 的同名工具保持一致 —— 模型在 IDE 语境下已熟悉这个名字，
 * 换名会让它在已有对话历史里找不到对应关系。
 */
export const ANALYZE_IMAGE_TOOL = 'analyzeImage'

/**
 * 能**原生收图**的 codearts 模型（`/v1/model/builtin` 的 `supports_images` 实测）。
 *
 * | 模型 | `supports_images` | `model_category` | 实际能收图？ |
 * |---|---|---|---|
 * | `kimi-k2.6-vl` / `Qwen3-VL-235B` | **true** | 图片理解 | ✅ |
 * | `deepseek-v4.1-flash-1017` / `deepseek-v4.1-flash` | false（**目录过期**） | 文本生成 | ✅（wire 实测，见 {@link CODEARTS_IMAGE_CAPABLE_OVERRIDES}） |
 * | `glm-5.3` / `GLM-5.2` / `openpangu-*` | false | 文本生成 | ❌ 406 |
 *
 * 目录未标 `supports_images` 的模型发图会被上游拒：
 * `{"error_code":"InferHub.001001020.406","error_msg":"The request model is not multimodal"}`。
 *
 * ## ⚠️ 本表已降级为**兜底**，权威来源是远端目录（2026-10-26 修）
 *
 * 上游会**持续新增/替换**多模态模型，而这张静态表**不会自己更新** ⇒ 新模型
 * 一旦上线就必然被判成「不能收图」：`codeartsAcceptsImage` 返回 false ⇒
 * `inputModalities` 声明成 `['text']` ⇒ DSH 在**图片入库阶段**就拒掉，请求根本
 * 发不到上游。真实报障：`kimi-k3` 官方支持图片，但本表里没有它。
 *
 * ⇒ 现由 {@link setCodeartsImageModels} 把远端目录里 `supports_images: true` 的
 * id 灌进来，判据取**并集**（目录 ∪ 本表 ∪ 覆盖表）。
 */
export const CODEARTS_VL_MODELS: readonly string[] = ['kimi-k2.6-vl', 'Qwen3-VL-235B']

/**
 * 目录 `supports_images` 仍是 false、但 **wire 实测能收图**的主模型。
 *
 * ## 2026-11-05 真机实测（`image_url` 直发 `chat/completions`，4×4 纯色 PNG）
 *
 * | 模型 | 图片 | 结果 |
 * |---|---|---|
 * | `deepseek-v4.1-flash-1017` | 红 | **200**，正文「红色」 |
 * | `deepseek-v4.1-flash` | 蓝 | **200**，正文「蓝色」 |
 * | `glm-5.3`（对照） | — | **406** `The request model is not multimodal` |
 *
 * ⇒ 目录的 `supports_images: false` 对这两条**是过期数据**；而 DSH 的图片准入
 * 只看 `inputModalities`，声明成 `['text']` 会让图**在入库阶段**被换成占位文字
 * （插件侧根本没机会发出去）。
 *
 * ## ⚠️ 为什么不放进 {@link CODEARTS_VL_MODELS}
 *
 * 那张表同时被 {@link codeartsIsVisionModel} 当「专职 VL」判据 —— 放进去会把
 * 这两个**主模型**的 `analyzeImage` 摘掉（它们主业是主模型，不是专职识图）。
 * 所以这里另起一张表，只影响「能不能收图」，不影响「要不要挂识图工具」。
 */
export const CODEARTS_IMAGE_CAPABLE_OVERRIDES: readonly string[] = [
  'deepseek-v4.1-flash-1017',
  'deepseek-v4.1-flash',
]

/**
 * 远端 `/v1/model/builtin` 里 `supports_images` 为 true 的模型 id（小写归一）。
 *
 * `undefined` = **目录尚未加载成功过**（离线 / 请求失败）⇒ 判据回退到静态表。
 *
 * ⚠️ **只增不减**：空集不清空（见 {@link setCodeartsImageModels}）、「请求失败
 * 不灌入」由调用方（`models.ts`）负责 —— 一次网络抖动就让「刚刚还能收图」的
 * 模型变不能收，是不可接受的抖动。
 */
let catalogImageModels: ReadonlySet<string> | undefined

/**
 * 灌入远端目录里**能收图**的模型 id（由 `models.ts` 在目录拉取成功后调用）。
 *
 * ## ⚠️ 为什么用「注入」而不是让本模块 import 目录
 *
 * 本模块是**无依赖叶子**（理由见模块头：两侧消费者分居依赖图两端，import 会成环）。
 * 目录在 `models.ts` 里，而 `models.ts` 反过来依赖本模块的判据 ⇒ 只能由
 * `models.ts` **单向**把结果灌进来，本模块绝不反向 import。
 *
 * ## ⚠️ 「只增不减」由**本函数**兑现，不是调用方（2026-10-31 审计 P2 修）
 *
 * **空集不清空**：`ids` 归一化后为空、而当前已有非空集合时，**保持原集合不变**。
 * 理由：`builtinModels: []`（或 AgentCenter 列表为空）可能是「请求成功但该账号
 * 无下发」的合法状态，也可能只是上游该端点**临时**漏发 —— 无论哪种，把它当成
 * 「确认全部下架」去清空，都会让所有目录派生的多模态模型瞬间失去收图能力，
 * 只剩静态表两个兜底；而「真的全部下架」的代价只是发图被上游 406 拒（改动前
 * 的既有行为）。两害相权，宁可陈旧、不清空。
 *
 * ⚠️ 调用方**仍然**负责「请求失败不调用」（`models.ts` 在 `snapArr === undefined`
 * 时跳过）—— 本函数只兑现「成功但空 ⇒ 不清空」这半边。
 *
 * @param ids - 远端 `supports_images === true` 的模型 id（原始大小写均可）
 */
export function setCodeartsImageModels(ids: Iterable<string>): void {
  const next = new Set<string>()
  for (const id of ids) {
    if (typeof id !== 'string') continue
    const key = id.trim().toLowerCase()
    if (key.length > 0) next.add(key)
  }
  if (next.size === 0 && catalogImageModels !== undefined && catalogImageModels.size > 0) return
  catalogImageModels = next
}

/**
 * 清掉已灌入的目录集合（**仅供单测隔离**）。
 *
 * ⚠️ 生产不要调用：那会让判据退回静态表，等于把动态能力关掉。
 */
export function resetCodeartsImageModels(): void {
  catalogImageModels = undefined
}

/**
 * `analyzeImage` 用哪个 VL 模型。
 *
 * ⚠️ 取 `kimi-k2.6-vl` 的**依据是 IDE 自己的选择**（不是我们猜的）：本机内核日志
 * `builtin-model-service` 实测 11 次采样全部是
 * `[fetchMultimodalModelId] Success, selected multimodal model: kimi-k2.6-vl,
 *  candidates: kimi-k2.6-vl, Qwen3-VL-235B` ⇒ IDE 恒定选它，我们跟随。
 */
export const CODEARTS_VISION_MODEL = 'kimi-k2.6-vl'

/**
 * 该模型能否原生收图（大小写不敏感 —— 上游目录里两种写法都出现过）。
 *
 * 判据 = **远端目录 ∪ 静态表**（目录未加载时只剩静态表）：
 *
 * 1. 先查 {@link setCodeartsImageModels} 灌进来的目录集合 ⇒ 上游新上的多模态
 *    模型（如 `kimi-k3`）**自动跟随**，无需改代码；
 * 2. 再查 {@link CODEARTS_VL_MODELS} ⇒ 目录未加载成功过时的兜底。
 *
 * ## ⚠️ 为什么取**并集**而不是「目录加载后以目录为准」
 *
 * 以目录为准的话，只要上游某天**不再下发** `supports_images` 字段（或改成
 * `false`），`kimi-k2.6-vl` 就会**从能收图变成不能** ⇒ `analyzeImage` 借它识图
 * 的整条链路当场失效，而症状是「工具莫名其妙不工作了」。
 *
 * 取并集的代价：上游**真的下线**某个静态表里的模型时，本判据仍会说它能收图，
 * 发图会被上游 406 拒 —— **但那正是改动前的行为**，不引入新故障。两害相权，
 * 宁可保留旧行为、也不新增一条静默失效路径。
 */
export function codeartsAcceptsImage(modelId: string): boolean {
  const key = modelId.trim().toLowerCase()
  if (catalogImageModels !== undefined && catalogImageModels.has(key)) return true
  // 目录 `supports_images` 过期、但 wire 实测能收图的主模型（2026-11-05）。
  if (CODEARTS_IMAGE_CAPABLE_OVERRIDES.some((id) => id.toLowerCase() === key)) return true
  return CODEARTS_VL_MODELS.some((id) => id.toLowerCase() === key)
}

/** `analyzeImage` 用哪个 VL 模型（当前恒定返回 {@link CODEARTS_VISION_MODEL}）。 */
export function codeartsVisionModel(): string {
  return CODEARTS_VISION_MODEL
}

// ===== 「analyzeImage 识图工具」全局开关（2026-12-26 用户要求）=====
//
// ⚠️ **为什么住在这个叶子模块**：本模块是「无依赖叶子」，而开关的消费方
//（**注册/注销**、逐请求摘除包装 {@link withAnalyzeImageScoping}、工具自身
// `execute` 兜底）都需要读它；开关的**权威数据**在 `AccountPool`（持久化设置），
// 直接 import 会成环。故沿用本模块 {@link setCodeartsImageModels} 的既有先例：
// **运行时可变的进程级状态住在叶子模块，由接线层（`src/index.ts`）单向灌入**。
//
// ⚠️ **读取器必须每次现读**（与 `nativeWebSearchEnabled` 同一条约定）：
// `src/index.ts` 传入的是 `() => pool.analyzeImageEnabled()` 这个**函数**，不是
// 布尔快照 —— 用户随时可能在 Jet Hub 设置页切换。
//
// ⚠️⚠️ **必须动注册，不能只摘 `options.tools`**（2026-12-26 真实缺陷）：
//
// 曾以为「逐请求摘掉 `options.tools` 里的这一项」就等于工具对模型不可见 —— **错**。
// 宿主请求里的工具表**不是** `options.tools`，而是 agent-loop 的
// `buildRequest(config, preparedCall, assembly.tools)`：`assembly.tools` 由
// `systemPrompt.assemble()` 从 **tool registry**（`ToolStep.capture` →
// `tools.getAll(agent)`）编译而来，**在适配器 dispatch 之前就已定稿**；
// `dsh-llm` 的 `dispatch(options)` 拿到的 `options.tools` 只是它的下游副本。
// 真正致命的另一条是 **PTC 的 `tools:sdk` 系统提示段**（2026-12-26 正向审计补正）：
// `dsh-tool-registry-ptc` 把该 scope 的**全部注册**渲染成
// `interface ToolArgsMap { analyzeImage: … }` + description 直接进 system prompt。
// ⇒ 在 PTC 模式下，「注册着但从 `options.tools` 摘掉」会让模型在**系统提示里**看到
// 这个名字与入参，却发不出这个工具 —— 正是用户报的形态；原生注册表
//（`dsh-tool-registry-native`）不注入提示段，所以该缺陷在 PTC 下才致命，
// 这也解释了「只改适配器层」在不同人机器上表现不一致。
//
// ⚠️ **不要**再用「`buildRequest` 会追加 `developer/message`」当论据：那条只在
// **工具表真的变化**时才追加，而「只摘 `options.tools`、不动注册表」恰恰不会让它变化
//（`currentNames` 同样取自注册表）⇒ 拿它论证「strip-only 不够」方向是反的。
// `request/header` 记录同理：只摘 `options.tools` 不会改它。
//
// 症状（用户实测）：「设置里关了开关，会话里模型仍被告知有 `analyzeImage` 可用」。
//
// ⇒ 关闭的唯一正确做法是**真的不注册**：`tools.register()` 返回精确 disposer
//（宿主契约），关掉时调它撤销注册、打开时重新注册。见
// `analyze-image.ts` 的 {@link installAnalyzeImage}。
//
// 另外两道判据**保留**（纵深防御，不是替代）：
// ① 逐请求摘除（{@link withAnalyzeImageScoping} 的全局关分支）—— 覆盖「刚关掉、
//    本轮会话的工具表已固化」这类时序窗口，以及非本插件注册的 provider；
// ② 工具 `execute` 兜底 —— 覆盖 PTC `run_code` 之类直接点名调用的路径。
// 环境变量闸 `DSH_DISABLE_ANALYZE_IMAGE` 仍是「进程启动即不注册」的应急语义。

/** 全局开关读取器；`undefined` = 未接线（默认恒启用，与升级前行为一致）。 */
let analyzeImageEnabledReader: (() => boolean) | undefined

/**
 * 开关**变化**的订阅者（注册层用：关掉要注销、打开要重新注册）。
 *
 * ⚠️ 为什么需要它：注册是**一次性**动作，而设置页随时可能改。读取器只能回答
 * 「现在开不开」，无法通知「刚变了」。故另开一条轻量订阅：`src/index.ts` 在
 * 设置写入后调 {@link notifyAnalyzeImageEnabledChanged}，注册层据此增删工具。
 */
const analyzeImageEnabledListeners = new Set<() => void>()

/**
 * 订阅「开关变化」（返回退订函数）。
 *
 * 注册层订阅它来做真正的注册/注销；写入方（`src/jet-hub-rpc.ts` 的
 * `analyzeImage.setEnabled`）调 {@link notifyAnalyzeImageEnabledChanged}。
 */
export function onAnalyzeImageEnabledChanged(listener: () => void): () => void {
  analyzeImageEnabledListeners.add(listener)
  return () => { analyzeImageEnabledListeners.delete(listener) }
}

/**
 * 通知所有订阅者「开关刚变了」（由设置写入路径调用）。
 *
 * ⚠️ 单个订阅者抛错**不得**影响其余订阅者，也不得上抛到 RPC —— 设置已经落盘成功，
 * 因注册层异常而报「保存失败」会让用户以为没生效。
 */
export function notifyAnalyzeImageEnabledChanged(): void {
  for (const listener of [...analyzeImageEnabledListeners]) {
    try {
      listener()
    } catch {
      /* 订阅者各自的失败自行记日志；这里只保证不互相牵连。 */
    }
  }
}

/**
 * 灌入全局开关读取器（由 `src/index.ts` 在 `apply()` 里调用一次）。
 *
 * ⚠️ 传**函数**不是快照：见上方「读取器必须每次现读」的说明。
 */
export function setAnalyzeImageEnabledReader(reader: () => boolean): void {
  analyzeImageEnabledReader = reader
}

/** 清掉读取器（**仅供单测隔离**；生产不要调用）。 */
export function resetAnalyzeImageEnabledReader(): void {
  analyzeImageEnabledReader = undefined
  analyzeImageEnabledListeners.clear()
}

/**
 * 「analyzeImage 识图工具」全局开关当前是否启用。
 *
 * 未接线（单测 / 极早期）时恒为 `true` —— 宁可多挂一个工具，也不能因为接线
 * 缺席就静默砍掉在用的能力。
 */
export function analyzeImageGloballyEnabled(): boolean {
  if (analyzeImageEnabledReader === undefined) return true
  try {
    return analyzeImageEnabledReader() !== false
  } catch {
    /**
     * ⚠️⚠️ **读取器在每条 LLM 请求的热路径上**（`withRoutedProvider` 是每个 provider 的
     * `prepareCall` / `stream` 外层），而它的实现是 `pool.analyzeImageEnabled()` →
     * `ensureLoaded()` → `store.load()`，设计上**会抛**（读盘失败 / state.json 损坏）。
     * 不兜住的话，一次读盘失败会从「识图不可用」升级成「**所有渠道的每条请求**都在
     * 适配器入口抛异常」（正向审计 2026-12-26）。方向与「未接线恒启用」一致：
     * 宁可多挂一个工具，也不能让整条推理链断掉。
     */
    return true
  }
}

/**
 * 「专用 VL 模型」的 id 形态：`VL` 作为独立的一段（`kimi-k2.6-vl` / `Qwen3-VL-235B`）。
 *
 * ⚠️ **必须大小写不敏感**：真机 `kimi-k2.6-vl` 是**小写** `-vl`，而 `Qwen3-VL-235B`
 *    是大写 —— 只认大写的判据会让前者漏网（这个坑在别处已踩过，见
 *    `parseModelInfo` 的 `-VL` 过滤注释）。
 */
const VL_ID_PATTERN = /(?:^|-)vl(?:-|$)/i

/**
 * 该模型是不是**专用 VL 模型**（自己就是拿来识图的那个）。
 *
 * ## ⚠️ 与 {@link codeartsAcceptsImage} 是**两个不同的概念**（2026-10-26）
 *
 * 很容易混为一谈，但混了就会出事：
 *
 * | | 含义 | 用途 |
 * |---|---|---|
 * | `codeartsAcceptsImage` | 这个模型**能不能收图** | `inputModalities`、发图闸门 |
 * | `codeartsIsVisionModel` | 这个模型是不是**专职识图的 VL 模型** | 要不要给它挂 `analyzeImage` |
 *
 * 上游新一代多模态主模型（如 `kimi-k3`）**两头都沾**：它能收图（目录
 * `supports_images: true`），但它**不是**专用 VL 模型 —— 它的主业是当主模型。
 * 若用「能收图」当作「不该挂工具」的判据，这类模型就会**拿不到识图工具**，
 * 症状是「模型明明支持图片，却没有 analyze_image 可用」。
 *
 * ⇒ 挂不挂工具只看「是不是专职 VL」，与「能不能收图」**解耦**。
 */
export function codeartsIsVisionModel(modelId: string): boolean {
  const key = modelId.trim()
  if (VL_ID_PATTERN.test(key)) return true
  // 兜底：将来若出现 id 形态不带 VL 段、但确实登记为专用识图模型的
  return CODEARTS_VL_MODELS.some((id) => id.toLowerCase() === key.toLowerCase())
}

/**
 * 判断**当前路由**该不该看到 `analyzeImage`。
 *
 * 判据三条，缺一不可：
 * 1. 路由 provider 是 `codearts`（别家的图片直发上游，不需要这个中转）；
 * 2. 该模型**不是专用 VL 模型**（专职识图的模型自己就能看，给它这个工具是多余的）；
 * 3. 路由信息可解析（拿不到就**不挂** —— 宁可少一个工具，也不要挂一个用不了的）。
 *
 * ## ⚠️ 第 2 条曾用「**收不了图**」当判据，是错的（2026-10-26 修）
 *
 * 那时写作 `!accepts(model)`。对老模型（文本模型 `glm-5.3` 收不了图 ⇒ 挂；
 * VL 模型 `kimi-k2.6-vl` 收得了 ⇒ 不挂）**恰好等价**，所以一直没暴露。
 *
 * 但上游新一代多模态主模型（如 `kimi-k3`）**能收图却不是专用 VL 模型** ⇒
 * `!accepts` 判成「不需要工具」⇒ 它**拿不到 `analyzeImage`**，症状是
 * 「官方说支持图片，却只有直发、没有识图工具可用」。
 *
 * ⇒ 改用 {@link codeartsIsVisionModel}：只看「是不是专职识图的 VL」，
 *   与「能不能收图」**解耦**。文本模型照旧挂，`kimi-k3` 这类也挂，
 *   只有 `kimi-k2.6-vl` / `Qwen3-VL-235B` 这类专职 VL 不挂。
 *
 * ⚠️ 本函数是**唯一定义处**：工具注册（`analyze-image.ts`）、执行期断言、
 * 以及注册期逐请求摘除（{@link withAnalyzeImageScoping}）三处共用它。
 *
 * @param provider - 路由的 provider id
 * @param model - 路由的 model id
 * @param isVision - 「该模型是否专用 VL 模型」的判据（默认用 codearts 的实现；注入以便单测）
 */
export function shouldOfferAnalyzeImage(
  provider: string | undefined,
  model: string | undefined,
  isVision: (id: string) => boolean = codeartsIsVisionModel,
): boolean {
  if (provider !== CODEARTS_PROVIDER) return false
  if (model === undefined || model.length === 0) return false
  return !isVision(model)
}

/**
 * 把 `analyzeImage` 从工具表里**无条件**摘掉（纯函数；不判路由）。
 *
 * ⚠️ 这是 {@link stripAnalyzeImageTool} 的「无条件」半边，二者共用同一段摘除
 * 实现（唯一实现，避免两处判据漂移）；全局开关关闭时由
 * {@link withAnalyzeImageScoping} 对**所有**路由走本函数。
 *
 * ⚠️ 三条纪律与 {@link stripAnalyzeImageTool} 完全一致：
 * 1. **不原地改**调用方的对象与数组；只在真的要摘时才产生新对象；
 * 2. **该保留时返回同一个对象**（引用相等）；
 * 3. **只动这一个名字**，其余工具逐字透传。
 */
export function stripAnalyzeImageToolEverywhere<T extends AnalyzeImageScopedOptions>(options: T): T {
  // ⚠️ `options?.tools` 容忍 undefined（宿主极小概率直传空）：此时无事可摘，
  //    原样返回 —— 与 `withRoutedProvider` 对空 options 的透传取向一致。
  const tools = options?.tools
  if (tools === undefined || tools.length === 0) return options
  const kept = tools.filter((tool) => tool?.name !== ANALYZE_IMAGE_TOOL)
  // 本来就没有这一项 ⇒ 不要为了「空操作」制造新对象
  if (kept.length === tools.length) return options
  return { ...options, tools: kept }
}

/** {@link stripAnalyzeImageTool} 读到的字段（`GenerateOptions` 的最小形状）。 */
export interface AnalyzeImageScopedOptions {
  readonly provider?: string
  readonly model?: string
  readonly tools?: readonly { readonly name?: unknown }[]
}

/**
 * 把一个**不该看到 `analyzeImage` 的路由**的工具表里那一项摘掉（纯函数）。
 *
 * ⚠️ 三条纪律：
 * 1. **不原地改**调用方的对象与数组（工具表可能被宿主复用/比对）；只在真的要摘时
 *    才产生新对象；
 * 2. **该保留时返回同一个对象**（引用相等）—— 身份不变才不会让宿主的
 *    「工具表是否变化」判据产生假变化；
 * 3. **只动这一个名字**，其余工具（含 `read_image`）逐字透传。
 *
 * @param options - 本次 dispatch 的请求参数
 * @returns 原对象（保留）或摘掉该项后的浅拷贝
 */
export function stripAnalyzeImageTool<T extends AnalyzeImageScopedOptions>(options: T): T {
  if (shouldOfferAnalyzeImage(options.provider, options.model)) return options
  return stripAnalyzeImageToolEverywhere(options)
}

/** {@link withAnalyzeImageScoping} 需要的适配器形状（只声明用到的成员）。 */
interface ScopedAdapter {
  prepareCall?: (...args: unknown[]) => Promise<unknown>
  stream?: (...args: unknown[]) => unknown
}

/**
 * 把「非 codearts 路由的工具表里摘掉 `analyzeImage`」包到适配器上（**注册期**接线）。
 *
 * ## ⚠️ 为什么包在 `prepareCall` 返回的 `call.stream`（与 `dead-model-store` 同款）
 *
 * 宿主的生产路径是 `prepareCall(provider, model, signal)` → `call.stream(options)`；
 * 只包适配器自己的 `stream` 会被这条路绕开（PR !66 的教训：包装适配器必须包
 * `prepareCall`）。同时**也**包一份裸 `stream`：单测/诊断脚本（如
 * `scripts/dump-buddy-wire.mts`）会直接调它，两条口径必须一致。
 *
 * ⚠️ 路由取 `options.provider ?? prepareCall 的第一实参 ?? 注册的 ids[0]`：
 * dispatch 时的 `options.provider` 最贴近真实路由（`dsh-llm` 会带上），
 * `prepareCall` 的实参是次优来源（多路由适配器上它只是「本实例注册的其中之一」）。
 *
 * @param providers - 该注册持有的路由集合（用于兜底归属）
 * @param adapter - 原始适配器实例
 * @returns 包装后的适配器（**同一个实例身份要求**由调用方保证：这里返回 Proxy）
 */
export function withAnalyzeImageScoping<T extends object>(
  providers: readonly string[],
  adapter: T,
): T {
  const ids = providers.filter((id) => typeof id === 'string' && id.length > 0)
  const target = adapter as T & ScopedAdapter
  const bound = new Map<PropertyKey, unknown>()
  /** 懒建一次并缓存，保证每次访问返回同一个函数（下游按函数身份缓存时不会失配）。 */
  const wrapOnce = <K extends PropertyKey>(key: K, make: () => unknown): unknown => {
    if (!bound.has(key)) bound.set(key, make())
    return bound.get(key)
  }
  /** 归属：优先 dispatch 的 options.provider，其次 prepareCall 实参，最后注册 id。 */
  const providerOf = (preparedProvider: unknown): string | undefined => {
    if (typeof preparedProvider === 'string' && preparedProvider.length > 0) return preparedProvider
    return ids[0]
  }
  /**
   * 补上归属用的 `provider` 后再摘工具。
   *
   * ⚠️ `options.provider` 已有时**原样透传**（不加一层浅拷贝）—— 保留对象身份，
   * 宿主的「工具表/配置是否变化」判据才不会看到假变化；只有它缺席时才回退到
   * `prepareCall` 实参 / 注册 id。
   *
   * ⚠️⚠️ **这条回退腿实测无守卫（2026-10-23 变异验证，如实登记）**：把它换成
   * `if (false)` 后本组 30 条用例**全绿**。原因已查清：`dsh-llm` 的 `adapterStream`
   * （`@deepseek-ai/dsh-llm/lib/index.js:2321`）派发的是
   * `dispatch = (options) => adapterCall.stream(options)`，而那个 `options` 就是宿主
   * 组装好的 `GenerateOptions`（`provider` **必有**）⇒ 生产环境里这条腿**不可达**；
   * 只有「绕过 `prepareCall` 直接调裸 `stream`」的路径才会缺 `provider`，而那条路径
   * 又回落到 `ids[0]`（本仓 14 处注册都是单元素 ⇒ 即真值）⇒ 结果仍然正确。
   * ⇒ **不为它造恒真用例**（本仓老教训：无牙要如实登记，别编用例把它「修绿」）。
   * 若将来出现「provider 为空也真发上游」的路径，这腿失效会表现为
   * 「工具被误摘」而不是 400 —— 那种失败比 400 更难查，届时需补真机凭据。
   */
  const withRoutedProvider = (
    options: AnalyzeImageScopedOptions,
    preparedProvider: unknown,
  ): AnalyzeImageScopedOptions => {
    // ⚠️ **全局开关关闭 ⇒ 任何路由都摘**（无条件）：这是「analyzeImage 识图工具」
    //    设置开关的运行时执行点 —— 每次请求现读（热切换立即生效），不再看路由。
    //    ⚠️ 放在路由判断**之前**：关闭时连 codearts 路由也要摘，且不需要 provider
    //    归属（摘除本身不依赖路由），也别为它制造 `{...options}` 浅拷贝。
    if (!analyzeImageGloballyEnabled()) {
      if (options === undefined || options === null) return options as AnalyzeImageScopedOptions
      return stripAnalyzeImageToolEverywhere(options)
    }
    if (typeof options?.provider === 'string' && options.provider.length > 0) {
      return stripAnalyzeImageTool(options)
    }
    return stripAnalyzeImageTool({ ...options, provider: providerOf(preparedProvider) })
  }

  return new Proxy(adapter, {
    get(obj, prop, receiver) {
      if (prop === 'prepareCall' && typeof target.prepareCall === 'function') {
        return wrapOnce(prop, () => async (...args: unknown[]): Promise<unknown> => {
          const call = await target.prepareCall!.apply(obj, args) as
            { stream?: (...inner: unknown[]) => unknown } | null
          if (call === null || typeof call !== 'object' || typeof call.stream !== 'function') return call
          return {
            ...call,
            stream: (options: AnalyzeImageScopedOptions): unknown =>
              call.stream!(withRoutedProvider(options, args[0])),
          }
        })
      }
      if (prop === 'stream' && typeof target.stream === 'function') {
        return wrapOnce(prop, () => (options: AnalyzeImageScopedOptions): unknown =>
          target.stream!.apply(obj, [withRoutedProvider(options, undefined)]))
      }
      // 其余成员原样透传；方法需绑定原对象作为 this（Proxy 上没有私有字段，
      // 直接用 proxy 当 this 会让 `this.#x` 抛 TypeError；缓存绑定结果避免函数身份失配）。
      const value = Reflect.get(obj, prop, receiver) as unknown
      if (typeof value !== 'function') return value
      return wrapOnce(prop, () => value.bind(obj))
    },
  })
}
