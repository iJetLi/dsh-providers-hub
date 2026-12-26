/**
 * `analyzeImage` —— 让**纯文本模型**也能"看图"的工具（2026-10-21）。
 *
 * ## 为什么需要它（用户诉求）
 *
 * CodeArts 的模型分两类（`/v1/model/builtin` 的 `supports_images` 实测）：
 * `kimi-k2.6-vl` / `Qwen3-VL-235B` 能收图，而 `glm-5.3` / `GLM-5.2` /
 * `openpangu-*` / `deepseek-v4.1-flash` **收不了**（上游原文
 * `InferHub.001001020.406 The request model is not multimodal`）。
 *
 * 用户明确要求：「继续做到 codearts 的只有文本的模型可以通过这个工具识图」，
 * 且「不需要直接选择 VL 模型（IDE 也不能选择）」。
 *
 * ## 与 IDE 同构的两段式
 *
 * 本机 IDE 内核日志实测：
 *
 * ```
 * [fetchMultimodalModelId] Success, selected multimodal model: kimi-k2.6-vl,
 *                          candidates: kimi-k2.6-vl, Qwen3-VL-235B   ← 11 次采样恒定
 * ```
 *
 * 即 IDE 也是「挑一个 VL 模型去服务 `analyzeImage` 工具」，主模型（文本）只读文字结果。
 * 本模块复刻这条路：主模型调工具 → 我们拿图片字节 → 发给 `kimi-k2.6-vl` → 返回文字。
 *
 * ## ⚠️⚠️ 最关键的约束：图片字节**不能**从 `options.messages` 里拿
 *
 * 纯文本模型发请求时，DSH 会在 **dispatch 之前**把图换成占位文字
 *（`dsh-llm/lib/index.js:2337` 的 `projectImagesForTextModel` →
 * `[image omitted because this model accepts text only; attachment sha256:…]`）。
 * ⇒ 适配器 `stream()` 里看到的已经是**文字**，图片字节早就不在了。
 *
 * 故本工具必须**自己去会话历史里取**：`session.deriveMessages()` 返回的是
 * **未投影**的派生历史（`dsh-session/lib/types/index.d.ts:344`），
 * `image` 块上的 `attachment` 引用完整保留，再经 `ctx.attachments.readImage()`
 * 读字节。
 *
 * ## 工具只在「当前路由是 codearts 且该模型收不了图」时才该存在
 *
 * 否则会给别家 provider 塞一个用不了的工具（它们的图片本来就直发上游）。
 * 判据见 {@link shouldOfferAnalyzeImage}。
 *
 * @module
 */

import type { Context } from '@deepseek-ai/cordis'
import { codeartsVisionModel } from './llm-adapter.js'
// ⚠️ 工具名与「该不该给这个路由」的判据**唯一定义在叶子模块** `codearts-vision.ts`：
//    注册期包装（`llm-register-compat.ts` 逐请求从非 codearts 路由的工具表里摘掉
//    本工具）要用同一份判据，而它不能 import 本文件/`llm-adapter.ts`（会成环）。
//    此处只做转出，既有导入路径（`from './analyze-image.js'`）保持不变。
import {
  ANALYZE_IMAGE_TOOL,
  shouldOfferAnalyzeImage,
  analyzeImageGloballyEnabled,
  onAnalyzeImageEnabledChanged,
} from './codearts-vision.js'

export { ANALYZE_IMAGE_TOOL, shouldOfferAnalyzeImage }

/** 单次调用最多分析几张图（防止模型一次塞几十张把上游打爆）。 */
export const ANALYZE_IMAGE_MAX_IMAGES = 8

/**
 * 发给 VL 模型的提示词。
 *
 * ⚠️ **必须要求「只描述看到的内容、不猜测」**：实测 VL 模型在图片被降采样或
 * 内容模糊时会**编造**细节（本仓 accio 那家记过 GLM 5.1 幻觉的同类事）。
 * 明确要求「看不清就说看不清」是唯一可靠的抑制手段。
 */
const ANALYZE_PROMPT = [
  '请详细描述这张图片的内容，包括：',
  '1. 整体画面与布局；',
  '2. 其中的文字（逐字转录，看不清的用「?」标注，不要猜测）；',
  '3. 关键对象、颜色、位置关系；',
  '4. 如果这是界面截图，说明它是什么软件/页面、有哪些可交互元素。',
  '只描述你实际看到的内容；看不清就直说看不清，不要编造。',
].join('\n')

/**
 * `tools.register` 的最小形状（本插件不依赖 `dsh-tools`，见模块头）。
 *
 * ⚠️ **`register()` 必须返回 disposer**（宿主契约：`register(tool): () => void`，
 * 返回的就是撤销该工具（含其 guidance section）的**精确** disposer）。
 * 设置页的「analyzeImage 识图工具」开关靠它做真正的注册/注销 —— 见下方
 * {@link installAnalyzeImage} 的模块头「为什么必须动注册」。
 *
 * ⚠️ 宿主真实返回值是函数；但本仓库的单测替身可能 `return undefined`，
 * 故类型上放宽为可选，接线处再判。
 */
interface ToolRegistrar {
  register(tool: unknown): (() => void) | undefined
  get?(name: string, scope?: unknown): unknown
}

/** `defineTool` 的替身：本插件只产出宿主能接受的字面量，不引入该包。 */
function defineToolLiteral(spec: unknown): unknown {
  return spec
}

/** `exec` 里本模块用到的字段（宿主会传完整对象，这里只声明读到的部分）。 */
interface AnalyzeExec {
  readonly signal: AbortSignal
  readonly agent?: {
    readonly session?: {
      deriveMessages?: () => readonly {
        readonly role: string
        readonly content: readonly unknown[]
      }[]
    }
  }
}

/** 会话历史里的一张图（引用 + 展示元数据）。 */
interface SessionImage {
  readonly attachmentId: string
  readonly mediaType: string
}

/**
 * 从会话派生历史里收集**当前这一轮**的图片引用。
 *
 * ⚠️ 只取**最后一条 user 消息**里的图：用户问「这张图是什么」时，指的是他刚发的那张。
 * 取全部历史会把之前对话里的图也一起送去分析（既慢又费额度，还会让模型答错图）。
 *
 * ⚠️ **不处理 `offloaded` 块**：那是 DSH 为省 token 做的图片卸载，字节可能已不在
 * 本地。这类块直接跳过 —— 让模型收到「有几张图但我拿不到」比送一张空图更诚实。
 *
 * @param messages - `session.deriveMessages()` 的结果
 * @returns 图片引用列表（可能为空）
 */
export function collectTurnImages(
  messages: readonly { readonly role: string; readonly content: readonly unknown[] }[],
): SessionImage[] {
  // 从后往前找最后一条**带图**的 user 消息。
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!
    if (message.role !== 'user') continue
    const images: SessionImage[] = []
    for (const raw of message.content) {
      if (typeof raw !== 'object' || raw === null) continue
      const block = raw as {
        type?: unknown
        offloaded?: unknown
        attachment?: { attachmentId?: unknown; mediaType?: unknown }
      }
      if (block.type !== 'image') continue
      if (block.offloaded === true) continue
      const id = block.attachment?.attachmentId
      const mediaType = block.attachment?.mediaType
      if (typeof id !== 'string' || id.length === 0) continue
      images.push({
        attachmentId: id,
        mediaType: typeof mediaType === 'string' && mediaType.length > 0 ? mediaType : 'image/png',
      })
    }
    // ⚠️ 一旦找到**最近一条 user 消息**就停：即便它没有图，也不该再往前翻
    //（用户这句话没带图 ⇒ 他要分析的图不存在，不该拿上一轮的去凑）。
    return images
  }
  return []
}

/**
 * 把图片字节拼成上游接受的 data URL。
 *
 * ⚠️ 形态必须与 `codeartsImagePart` 一致（`image_url` 对象套 url）——
 * 实测另外三种形态全部被拒（见 `llm-adapter.ts` 的 `codeartsImagePart` 注释）。
 */
export function imageDataUrl(data: Uint8Array, mediaType: string): string {
  return `data:${mediaType};base64,${Buffer.from(data).toString('base64')}`
}

/**
 * 判断是否该给当前路由挂这个工具。
 *
 * ⚠️ **实现已下沉到 `codearts-vision.ts`**（`shouldOfferAnalyzeImage`），因为注册期
 * 包装需要同一份判据而不能 import 本文件。本函数保留为**转出**，既有调用方不变。
 *
 * 判据三条，缺一不可：
 * 1. 路由 provider 是 `codearts`（别家的图片直发上游，不需要这个中转）；
 * 2. 该模型**收不了图**（VL 模型自己就能看，给它这个工具是多余的）；
 * 3. 路由信息可解析（拿不到就**不挂** —— 宁可少一个工具，也不要挂一个用不了的工具）。
 *
 * @param provider - 当前会话路由的 provider id
 * @param model - 当前会话路由的 model id
 * @param acceptsImage - 「该模型能否收图」的判据（默认用 codearts 的实现；注入以便单测）
 */

/** 识图依赖（注入以便单测；生产由 {@link installAnalyzeImage} 从 ctx 取）。 */
export interface AnalyzeImageDeps {
  /** 读图片字节（`ctx.attachments.readImage`）。 */
  readImage(attachment: unknown): Promise<{ data: Uint8Array; mediaType: string }>
  /**
   * 用 VL 模型跑一次识图，返回文字描述。
   *
   * ⚠️ 由接线层注入（而不是本模块直接调 llm 服务）：本模块不依赖 `dsh-llm`，
   * 且调用参数（provider/model/signal）的形状属于宿主契约，集中在一处更好维护。
   */
  describe(imageDataUrls: readonly string[], prompt: string, signal: AbortSignal): Promise<string>
}

/**
 * 执行一次识图：收集本轮的图 → 读字节 → 交给 VL 模型 → 返回文字。
 *
 * @param exec - 工具执行上下文（取会话历史与取消信号）
 * @param deps - 识图依赖
 * @returns 给模型看的文字结果
 */
export async function runAnalyzeImage(exec: AnalyzeExec, deps: AnalyzeImageDeps): Promise<string> {
  const session = exec.agent?.session
  if (session?.deriveMessages === undefined) {
    throw new Error(`${ANALYZE_IMAGE_TOOL}: 无法读取会话历史（当前执行上下文没有 session）`)
  }
  const images = collectTurnImages(session.deriveMessages())
  if (images.length === 0) {
    // ⚠️ 这条文案是**给模型看的出路**：告诉它「这一轮没有图」，
    // 让它去问用户重新发图，而不是反复重试这个工具。
    return '这一轮消息里没有找到图片。请让用户把图片重新附上再试。'
  }
  if (images.length > ANALYZE_IMAGE_MAX_IMAGES) {
    throw new Error(
      `${ANALYZE_IMAGE_TOOL}: 本轮有 ${images.length} 张图片，超过单次上限 ${ANALYZE_IMAGE_MAX_IMAGES} 张；`
      + '请让用户分批发送。',
    )
  }
  const urls: string[] = []
  for (const image of images) {
    try {
      const stored = await deps.readImage(image)
      urls.push(imageDataUrl(stored.data, stored.mediaType))
    } catch (error) {
      // ⚠️ 单张读失败**不拖垮整次调用**：其余图片照常分析，
      // 失败的那张在结果里如实点名（与适配器 `stream()` 里读图的取向一致）。
      urls.push('')
    }
  }
  const usable = urls.filter((url) => url.length > 0)
  if (usable.length === 0) {
    return `找到了 ${images.length} 张图片，但都读不到字节（附件可能已被清理）。请让用户重新发送图片。`
  }
  const description = await deps.describe(usable, ANALYZE_PROMPT, exec.signal)
  const missing = images.length - usable.length
  return missing > 0
    ? `${description}\n\n（注意：本轮共 ${images.length} 张图片，其中 ${missing} 张读不到字节，未纳入分析。）`
    : description
}

/**
 * 临时禁用开关的环境变量名。
 *
 * ⚠️ **这是应急闸，不是长期配置**（2026-10-23 应用户要求加）：
 * 设成 `1` / `true` / `yes` 时**根本不注册**该工具（而不是「注册了但请求时摘除」）。
 * 用途：① 线上出问题时能立刻把嫌疑项摘干净；② 验证「工具数是否是慢的成因」。
 * 长期形态仍以 {@link installAnalyzeImage} 的无条件注册 + 逐请求作用域摘除为准。
 */
export const ANALYZE_IMAGE_DISABLE_ENV = 'DSH_DISABLE_ANALYZE_IMAGE'

/** 读该开关（`1` / `true` / `yes` 大小写不敏感 ⇒ 禁用）。 */
export function analyzeImageDisabledByEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const raw = env[ANALYZE_IMAGE_DISABLE_ENV]
  if (raw === undefined) return false
  const key = raw.trim().toLowerCase()
  return key === '1' || key === 'true' || key === 'yes'
}

/**
 * 把 `analyzeImage` 注册到宿主。
 *
 * ## ⚠️ 为什么用 `ctx.inject(['tools', 'attachments'])`
 *
 * 两个服务缺一不可：`tools` 用来注册，`attachments` 用来读图片字节。
 * 缺任一个都**不注册**（而不是注册一个会报错的工具）—— 本仓纪律：
 * 「装不上的能力不要露出来」。
 *
 * ## ⚠️ 工具是否出现是**逐次求值**的
 *
 * `describe` 由调用方注入，且是否挂载由 {@link shouldOfferAnalyzeImage} 决定；
 * 用户在会话里切模型时，工具列表会随 `tools` 服务重新求值 —— 故这里把
 * 「当前路由能不能用」的判据放进工具**自身的 execute** 里再判一次，
 * 避免「工具挂上了但当前模型换了」时给出一个奇怪的失败。
 *
 * @param ctx - 插件上下文
 * @param deps - 识图依赖
 * @param routeOf - 读当前会话路由（provider/model）；返回 undefined 表示不可判定
 * @param log - 可选日志（禁用时记一条，便于事后确认是「闸关着」而不是「注册失败」）
 */
export function installAnalyzeImage(
  ctx: Context,
  deps: AnalyzeImageDeps,
  routeOf: (exec: AnalyzeExec) => { provider?: string; model?: string } | undefined,
  log?: { info?: (message: string) => void },
): void {
  ctx.inject(['tools', 'attachments'], (scope) => {
    const tools = (scope as unknown as { tools: ToolRegistrar }).tools
    if (tools === undefined || typeof tools.register !== 'function') return

    // ⚠️⚠️ 应急闸（环境变量）是**进程级**的：设了就整个生命周期都不注册，不看设置开关。
    if (analyzeImageDisabledByEnv()) {
      // ⚠️ 必须**留一条日志**：否则「工具不见了」与「注册静默失败」两种形态同形，
      //    而后者正是本工具栽过一次的坑（`tools.register()` 中断 ⇒ 零日志）。
      log?.info?.(
        `[codearts-auth] ${ANALYZE_IMAGE_TOOL} 已按 ${ANALYZE_IMAGE_DISABLE_ENV} 跳过注册（临时禁用）。`,
      )
      return
    }

    /**
     * 当前注册出来的工具的**精确 disposer**（`tools.register()` 的返回值）。
     *
     * ⚠️ 不能用「disposer 是否为 undefined」判断「是否已注册」：宿主契约返回函数，
     * 但单测替身可能 `return undefined` —— 那样会被误判成「未注册」而反复重注册。
     * 故另用 {@link registered} 这个**独立的**状态位。
     */
    let disposeTool: (() => void) | undefined
    /** 是否已注册（与 `disposeTool` 是否为 undefined 解耦，理由见上）。 */
    let registered = false

    /**
     * 按**当前设置**对齐注册状态（幂等）。
     *
     * ⚠️⚠️ 这是「设置页开关」唯一的正经执行点（2026-12-26 用户实测缺陷）：
     * 只摘适配器层的 `options.tools` **改不到注入上下文的工具声明** —— 宿主的
     * 工具表来自 `systemPrompt.assemble()` 编译的 `assembly.tools`（tool registry），
     * 且 `buildRequest` 会据工具表变化追加 `tool-addition` / `tool-removal` 的
     * `developer/message`。详见 `codearts-vision.ts` 的模块头长注释。
     */
    const syncRegistration = (): void => {
      const shouldRegister = analyzeImageGloballyEnabled()
      if (shouldRegister && !registered) {
        disposeTool = tools.register(defineToolLiteral({
          name: ANALYZE_IMAGE_TOOL,
          description:
            'Analyse image or images the user attached in this turn and return a text description '
            + '(OCR text, objects, layout, colors). Use it when the current model cannot read images '
            + 'directly and the user attached a picture.',
          // ⚠️⚠️ 这里**必须**是完整的空对象 schema `{type:'object',properties:{}}`，
          //    **不能**写 `{}`（2026-10-23 真实报障，buddy/workbuddy 每轮 400）。
          //    取证链见 `codearts-vision.ts` 模块头与 `docs/agent-notes/providers-trae.md`。
          parameters: { type: 'object', properties: {} },
          output: {
            schema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                description: { type: 'string' },
              },
              // ⚠️⚠️ `required` 是 **object 节点**的关键字，取值是**字符串数组**；
              //   写在 `type: 'string'` 的子节点上不合法（Gitee IKPZW7）。
              required: ['description'],
            },
            // ⚠️⚠️ `output.render` 的返回契约是 `ContentBlock[]`，**不是字符串**
            //   （Gitee IL3R2D）：PTC 的 `commit()` 直接对 `parked.result.content`
            //   调 `.some()`，返回字符串 ⇒ `TypeError` ⇒ 宿主 fatal。
            render: (_args: unknown, value: { description: string }): Array<{ type: 'text'; text: string }> => [
              { type: 'text', text: value.description },
            ],
          },
          isConcurrencySafe: () => false,
          async execute(_args: unknown, exec: AnalyzeExec) {
            // ⚠️ 全局开关兜底：注册已随开关注销，这里是 PTC `run_code` 之类
            //    直接点名调用路径的最后闸门（判据与 `codearts-vision.ts` 同源）。
            if (!analyzeImageGloballyEnabled()) {
              throw new Error(
                `${ANALYZE_IMAGE_TOOL}: 已在 Jet Hub 设置中关闭（识图工具总开关）。`
                + '如需使用，请在 Jet Hub 设置页重新打开「analyzeImage 识图工具」。',
              )
            }
            // ⚠️ 逐次再判一次路由：工具在列表里存在 ≠ 当前模型还需要它。
            //    （VL 模型自己就能看图，给它这个工具是多余的一次往返。）
            const route = routeOf(exec)
            if (!shouldOfferAnalyzeImage(route?.provider, route?.model)) {
              throw new Error(
                `${ANALYZE_IMAGE_TOOL}: 当前模型（${route?.provider ?? '?'}/${route?.model ?? '?'}）`
                + '不需要这个工具 —— 它能直接读图，或不属于 codearts。',
              )
            }
            return { description: await runAnalyzeImage(exec, deps) }
          },
        }))
        registered = true
        log?.info?.(`[codearts-auth] ${ANALYZE_IMAGE_TOOL} 已注册。`)
      } else if (!shouldRegister && registered) {
        // ⚠️ 必须调 disposer 真正撤销：只置状态位会让工具留在注册表里。
        // ⚠️⚠️ **注销失败时必须保留 `registered = true`**（正向审计 2026-12-26）：
        //    宿主对「同名已注册」是**抛错**（不是覆盖），若失败后仍把状态位清成 false，
        //    用户再打开开关会 `register()` 撞名抛错（被 notify 的 catch 吞掉）⇒ 开关显示
        //    「开」而工具永久缺席，没有任何自救路径。保留 true 则下次通知会再试一次注销。
        try {
          disposeTool?.()
          disposeTool = undefined
          registered = false
          log?.info?.(
            `[codearts-auth] ${ANALYZE_IMAGE_TOOL} 已按设置关闭并从注册表注销（对话里不再出现该工具）。`,
          )
        } catch (error) {
          log?.info?.(
            `[codearts-auth] ${ANALYZE_IMAGE_TOOL} 注销失败（保留已注册状态，下次通知重试）：${String(error)}`,
          )
        }
      }
    }

    // 启动即对齐一次（关闭态下根本不注册 ⇒ 不存在「先注册再撤」的窗口）。
    syncRegistration()
    // 设置页每次切换都会通知；同步执行，保证下一次 `systemPrompt.assemble()` 已生效。
    const off = onAnalyzeImageEnabledChanged(syncRegistration)
    // ⚠️ 订阅必须随 scope 卸载回收（本仓纪律：自建监听一律挂卸载钩子）。
    if (typeof (scope as { effect?: unknown }).effect === 'function') {
      ;(scope as unknown as { effect: (fn: () => () => void) => void }).effect(() => off)
    }
  })
}

/** 识图时使用的 VL 模型（转发，便于接线层与单测共用一处）。 */
export { codeartsVisionModel }
