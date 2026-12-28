/**
 * 豆包（Doubao，字节跳动）模型适配器。
 *
 * ## 为什么有这个文件
 *
 * 上游把豆包登记成**纯签到渠道**（`provider-registry.ts` 的 `channel: false`），
 * 没有任何适配器 ⇒ 模型选择器里选不到豆包、也发不出消息。
 * 本适配器复用已有扫码登录会话，接入额度、模型目录与对话。
 *
 * ## 协议要点（详见 src/doubao-upstream.ts）
 *
 * - **目录**：POST /alice/slot/action_bar_v3/brief_list，`{bot_id, language_code}`；
 *   响应是一棵嵌套树，模型散在 `model_item_key` 节点里，按 key 去重。
 * - **对话**：POST /chat/completion，响应不是标准 SSE，
 *   是三行帧 `id:` / `event:` / `data:` + 空行；正文在 STREAM_CHUNK 的
 *   `patch_op[].patch_value` 及通知里，另有 `CHUNK_DELTA`；`10040` 下面的 `10000` 是思考文本。
 * - **路由**（2026-12-28 用户拍板后的口径）：
 *   - 工作模式：`mode_id='3'` / `agent_mode=1` / `conversation_mode=2` / `ext.agent_mode='1'`
 *     —— **只有真的出现在工作菜单里的模型**（`remote.modeId === '3'`）才走；
 *   - 对话模式：`mode_id='1'` / `agent_mode=2` / `conversation_mode=1`
 *     —— **只在对话菜单里存在的模型**与**目录外自定义 id（合成条目）**走这条，避免误烧会员额度。
 *
 *   ⚠️ 上一版（`v0.3.0-rc.30`）曾把**所有**请求统一成工作模式，导致自定义 id 与仅对话菜单模型
 *   也消耗会员付费额度；用户明确**不接受**，故按「目录里的工作模式模型才走工作模式」收敛。
 *   #331 的原始缺陷（同模型双菜单、`default_mode` 不唯一时一律 chat 优先）仍然被修掉。
 *
 * ## 图片输入
 *
 * 按用户明确要求，豆包目录模型与手填模型统一声明 `['text','image']`，不做白名单
 * 客户端准入；请求通过 `src/doubao-image.ts` 先经 ImageX/TOS 纯 HTTP 四步上传，再把资源 URI 放进
 * `block_type: 10052` 附件块。
 *
 * 工具调用（2026-12-17）：豆包没有 OpenAI function-calling 通道，故统一走
 * **提示词模拟**（`doubao-tool` 围栏，见 `src/doubao-tools.ts`）——本仓接入豆包的
 * 定位是「豆包仅作大模型 API，DSH 做 agent 循环与工具执行」。曾经的「工作任务」
 * `general_task_param` + `tool_local` 应答器腿已移除：那条路把 agent 循环与执行
 * 交给豆包托管运行时（桌面客户端 / 云端沙箱），与定位冲突，且客户端不在线时
 * 请求会挂起至超时（真机实测，协议发现见 `docs/agent-notes/providers-doubao.md`）。
 * 带工具的请求不再 fail-fast；未声明 / 格式错误的围栏会明确提示未执行。
 *
 * @module src/doubao-adapter.ts
 */

import { randomUUID } from 'node:crypto'
import {
  deleteDoubaoConversation,
  doubaoConversationKeyOf,
  getDoubaoConversation,
  setDoubaoConversation,
} from './doubao-conversation.js'
import { LlmError } from './llm-error-compat.js'
import { LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { Context } from '@deepseek-ai/cordis'
import type { CredentialRef } from '@deepseek-ai/dsh-credentials'

import { createModelCatalog, type CatalogEntry, type ModelCatalog } from './model-catalog.js'
import type { AccountPool } from './account-pool.js'
import { RemoteCatalogGate } from './remote-catalog-gate.js'
import { collectImages, contentToText } from './openai-compat.js'
import { projectRequestImage, type ImageRequestTarget } from './image-budget.js'
import {
  buildDoubaoImageAttachmentBlock,
  DOUBAO_IMAGE_MAX_BYTES,
  DOUBAO_IMAGE_MAX_PER_TURN,
  DOUBAO_IMAGE_PIXEL_BUDGET,
  DOUBAO_IMAGE_REQUEST_MAX_BYTES,
  DOUBAO_IMAGE_VERIFIED_MODELS,
  doubaoImageFormat,
  doubaoInputModalities,
  uploadDoubaoImages,
  type DoubaoImageAttachment,
  type DoubaoImageSource,
  type DoubaoImageUploader,
} from './doubao-image.js'
import { createDsmlMarkerNormalizer } from './sse.js'
import { normalizeHarnessMessages, type HarnessMessageLike } from './message-shape.js'
import { registerAdapterIdempotent } from './llm-register-compat.js'
import { RATE_TEXT } from './rate-limit-resume.js'
import { reportLedgerAccount } from './token-ledger.js'
import { parseDoubaoCredential, type DoubaoCredential } from './doubao.js'
import {
  buildDoubaoToolContract,
  doubaoContractSignature,
  doubaoDeclaredToolsSignature,
  doubaoFlattenContent,
  parseDoubaoToolReply,
  type DoubaoEmulatedToolCall,
} from './doubao-tools.js'
import {
  DOUBAO_BOT_ID,
  DOUBAO_BRIEF_LIST_PATH,
  DOUBAO_CHAT_PATH,
  DOUBAO_CHAT_TIMEOUT_MS,
  DOUBAO_HTTP_TIMEOUT_MS,
  doubaoUpstreamReasonOf,
  DOUBAO_WEB_BASE_URL,
  doubaoHeaders,
  doubaoQuery,
  doubaoRemoteModels,
  doubaoTagSuffix,
  parseDoubaoEnvelope,
  type DoubaoRemoteModel,
} from './doubao-upstream.js'

/** provider id（必须是纯小写字母，registry 的要求）。 */
export const DOUBAO_PROVIDER = 'doubao'

/** 展示名。 */
export const DOUBAO_DISPLAY_NAME = '豆包（Doubao）'

/**
 * 兜底目录：2026-11-22 真机从 brief_list 抓到的 14 条。
 *
 * ⚠️ **只在远端读取失败时使用**，且这是快照（上游加模型后不会自动更新）。
 * 值来自实测响应，不是猜的。
 */
/**
 * **豆包渠道的保守上下文窗口兜底**（GitHub issue #200）。
 *
 * ⚠️ **这不是实测值**，是「宁可偏小也不要不可用」的假设：
 * DSH 的压缩预检要求 `context.contextWindow` 是**正整数**，缺失就抛
 * `no context capacity`（模型切换直接失败）。
 *
 * 取值 128K 的理由：豆包网页端主流模型实测窗口在 128K~256K 量级，
 * 取 128K 是**下界** —— 容量算小了最坏结果是稍早触发压缩，算大了才会真的超限。
 *
 * ⚠️ 上游下发 `model_extra_params.total_window_size` 时**一律以远端为准**，
 * 这个常量只在读不到时生效。
 */
export const DOUBAO_CONTEXT_WINDOW_FALLBACK = 128_000

/**
 * 上游「输入过长」业务码（HTTP 200 + 流内错误帧，不是 HTTP 413）。
 *
 * ⚠️ 与 `DOUBAO_RATE_LIMIT_CODE`（710022004）**必须分开**：两者都是 200 + 业务码，
 * 但一个该压缩、一个该换号，混了就是两个方向都错。
 */
export const DOUBAO_INPUT_TOO_LONG_CODE = 613020001

/**
 * 「输入大概率已超窗口」的门槛（token）。
 *
 * ⚠️ **这个数字没有实测出处**，它是「比最小的已知窗口（32k）宽松、比 128k 保守」的折中，
 * 配合下面的 `min(window × 0.75, 本常量)` 保证：小窗口模型的判据更早触发。
 * 之所以敢用「宁可判超限」的松阈值：判据只在**上游已经回了 613020001**（确实太长）时才跑，
 * 误判的代价只是「提前压缩一次」，漏判的代价是 `SERVER` + 宿主白重试 5 轮且不压缩。
 */
export const DOUBAO_LIKELY_CONTEXT_LIMIT_TOKENS = 96_000

/**
 * 估 `body` 的输入 token。
 *
 * ⚠️⚠️ **必须按 CJK 加权**（2026-12-27 对抗审计 P0）：原来写的是 `len / 4`，
 * 对中文**低估约 2–4 倍** ⇒ 128k 窗口下的中文对话（约 13 万字）估出来只有 32k，
 * 永远低于门槛 ⇒ 613020001 永远得不到 `CONTEXT_WINDOW_EXCEEDED`，
 * 宿主也就不压缩、只白重试 5 轮。**判据在中文场景等于不存在**，而中文正是主力场景。
 *
 * 口径：CJK 字符按 **1 token/字**（DeepSeek 官方约 0.6，这里取高估 —— 见上「宁可判超限」），
 * 其余按 4 字符/token。与 `aggregate-adapter` 的估算器同向，但**刻意不同值**：
 * 那边用于「选候选」需要少误杀（偏低），这边用于「认输」需要少漏判（偏高）。
 */
export function estimateDoubaoBodyTokens(body: string): number {
  const cjk = (body.match(/[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff]/g) ?? []).length
  return Math.ceil(cjk + (body.length - cjk) / 4)
}

export const DOUBAO_FALLBACK_MODELS: readonly DoubaoRemoteModel[] = [
  { key: '0', name: '豆包 快速', modeId: '1', itemId: 0, tags: [] },

  { key: '3', name: '豆包 专家', modeId: '1', itemId: 3, tags: [] },
  { key: '9', name: '豆包 2.1 Auto', modeId: '3', tags: ['小额免费'] },
  { key: 'seed-lite-7b', name: '豆包 2.1 Lite', modeId: '3', tags: ['限时优惠 0.01x'] },
  { key: '5', name: '豆包 2.1 Pro', modeId: '3', tags: ['0.65x'] },
  { key: 'person-deepseek-v4-1-flash-261017', name: 'DeepSeek V4.1 Flash', modeId: '3', tags: ['限时优惠 0.01x'], reasoning: { efforts: [{ id: '3', name: '低' }, { id: '4', name: '中' }, { id: '5', name: '高' }, { id: '6', name: '极高' }, { id: '7', name: '最高' }] } },
  { key: 'person-qwen4-max', name: 'Qwen 4 Max', modeId: '3', tags: ['新上线 0.47x'] },
  { key: 'person-kimi-k3-1-pro-261111', name: 'Kimi K3.1 Pro', modeId: '3', tags: ['0.95x'] },
  { key: 'person-kimi-k3-1-pro-highspeed-261111', name: 'Kimi K3.1 Pro 高速', modeId: '3', tags: ['1.44x'] },
  { key: 'person-kimi-k3-261111', name: 'Kimi K3', modeId: '3', tags: ['1.48x'] },
  { key: 'person-glm-5-3-261111', name: 'GLM 5.3', modeId: '3', tags: ['0.80x'] },
  { key: 'person-glm-5-3-flash-261111', name: 'GLM 5.3 Flash', modeId: '3', tags: ['0.08x'] },
  { key: 'person-deepseek-v4-pro-ga-260813', name: 'DeepSeek V4 Pro', modeId: '3', tags: ['0.46x'] },
  { key: 'person-qwen3-8-max', name: 'Qwen 3.8 Max', modeId: '3', tags: ['0.74x'] },
  { key: 'person-qwen3-8-flash', name: 'Qwen 3.8 Flash', modeId: '3', tags: ['0.05x'] },
]

/** 一个可用账号。 */
export interface DoubaoSlot {
  readonly accountId: string
  readonly credential: DoubaoCredential
}

/** 适配器构造选项。 */
export interface DoubaoAdapterOptions {
  readonly credentialRef: CredentialRef
  readonly slots: () => Promise<readonly DoubaoSlot[]>
  readonly accountPool?: AccountPool
  readonly onCatalogLoaded?: () => void
  readonly warn?: (message: string) => void
  /** 读取原始图片；优先使用下面的请求版投影，取不到再回退到这里。 */
  readonly readImage?: (attachment: unknown) => Promise<{ data: Uint8Array; mediaType: string }>
  /** 按豆包图片预算读取缩放后的请求版本。 */
  readonly readImageRequest?: (
    attachment: unknown,
    target: ImageRequestTarget,
  ) => Promise<{ data: Uint8Array; mediaType: string } | undefined>
  /** 缺省走 `uploadDoubaoImages`（纯 Node HTTP 的 ImageX/TOS 四步上传）；单测可注入内存实现。 */
  readonly uploadImages?: DoubaoImageUploader
  /** 仅单测注入。 */
  readonly fetchImpl?: typeof fetch
  readonly now?: () => number
  readonly rateLimitCooldownMs?: number
  readonly rateLimitRetryDelayMs?: number
}

/** 解析一个字节流为 ByteDance 三行帧的事件序列。 */
export interface DoubaoFrame {
  readonly event: string
  readonly data: string
}

/**
 * 逐帧解析 `id:` / `event:` / `data:` + 空行的变体流。
 *
 * ⚠️ 这是**纯函数**：把整段响应文本切帧，单测可以直接喂抓包样本。
 * 真机上 `data:` 可能是多行 JSON（prettified），这里按「一个事件块内所有
 * `data:` 行拼起来」处理，与浏览器 EventSource 的行为一致。
 */
export function parseDoubaoFrames(raw: string): readonly DoubaoFrame[] {
  const out: DoubaoFrame[] = []
  let event = ''
  let dataLines: string[] = []
  const flush = (): void => {
    if (event.length === 0 && dataLines.length === 0) return
    out.push({ event, data: dataLines.join('\n') })
    event = ''
    dataLines = []
  }
  for (const rawLine of raw.split('\n')) {
    const line = rawLine.replace(/\r$/, '')
    if (line === '') { flush(); continue }
    if (line.startsWith('event:')) event = line.slice(6).trim()
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
    // id: 行不携带正文，忽略
  }
  flush()
  return out
}

/** Extract answer data from one standalone patch frame. */
export function doubaoTextDeltaOf(data: string): string {
  let parsed: unknown
  try { parsed = JSON.parse(data) } catch { return '' }
  if (typeof parsed !== 'object' || parsed === null) return ''
  const record = parsed as Record<string, unknown>
  const operations = Array.isArray(record.patch_op) ? record.patch_op : []
  let text = ''
  for (const operation of operations) {
    if (typeof operation !== 'object' || operation === null) continue
    const op = operation as Record<string, unknown>
    if (String(op.patch_object) === '111') continue
    for (const block of doubaoContentBlocks(op.patch_value)) {
      const content = block.content as { text_block?: { text?: unknown } } | null | undefined
      if (block.block_type === 10000 && typeof content?.text_block?.text === 'string') text += content.text_block.text
    }
  }
  return text
}

/**
 * 从一帧里抽业务错误码（流内错误也在 200 的响应里）。
 */
/**
 * 会话失效/被删的上游业务码（2026-11-29，issue #194 实测）。
 *
 * 接入会话复用后这一格**必然发生**：会话过期、用户在网页端删掉它、或换设备。
 */
export const DOUBAO_CONVERSATION_GONE_CODE = 718013001
export const DOUBAO_RATE_LIMIT_CODE = 710022004
export const DOUBAO_RATE_LIMIT_COOLDOWN_MS = 60_000
export const DOUBAO_RATE_LIMIT_RETRY_DELAY_MS = 1_500

export function isDoubaoStreamRateLimited(error: { code: number; message: string }): boolean {
  if (error.code === DOUBAO_RATE_LIMIT_CODE) return true
  /**
   * ⚠️ 文案判据**复用 `rate-limit-resume.ts` 的 `RATE_TEXT`**（全仓唯一一份），
   * 再补一个豆包特有的「人数过多」。别在这里另写一条更窄的正则 —— 那会让
   * 同一句「当前模型限流中」在适配器判 `SERVER`、在宿主判 `rate`（§5.1 的同型复发）。
   */
  return RATE_TEXT.test(error.message) || /人数过多/.test(error.message)
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException('The operation was aborted', 'AbortError'))
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    ;(timer as unknown as { unref?: () => void }).unref?.()
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason ?? new DOMException('The operation was aborted', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * ★★ 从 `SSE_ACK` 帧里取 `ack_client_meta.conversation_id`（issue #194）。
 *
 * 帧形状（报障者实测）：
 * ```
 * event: SSE_ACK
 * data: {"ack_client_meta":{"conversation_id":"38000000000000004","section_id":"…"}}
 * ```
 * ⚠️ 只取 `conversation_id` —— 实测 `section_id` / `last_message_index` /
 * `local_conversation_id` 续聊时**都可以不传**。
 *
 * ⚠️ 形状不符一律返 `undefined`（不猜、不抛）：ACK 是**增强信息**，
 * 解析失败不该让整轮对话挂掉 —— 那就退化成「这轮没记住会话」，下一轮再建。
 */
export function doubaoAckConversationIdOf(data: string): string | undefined {
  let parsed: unknown
  try { parsed = JSON.parse(data) } catch { return undefined }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const meta = (parsed as { ack_client_meta?: unknown }).ack_client_meta
  if (typeof meta !== 'object' || meta === null) return undefined
  const id = (meta as { conversation_id?: unknown }).conversation_id
  return typeof id === 'string' && id.trim().length > 0 ? id.trim() : undefined
}
export function doubaoStreamErrorOf(data: string): { code: number; message: string } | undefined {
  let parsed: unknown
  try { parsed = JSON.parse(data) } catch { return undefined }
  if (typeof parsed !== 'object' || parsed === null) return undefined
  /**
   * ⚠️⚠️ **必须也读 `error_code` / `error_msg`**（2026-11-29，GitHub issue #194）。
   *
   * 上游的部分错误帧用的是 `error_code` / `error_msg`，而这里原来只认
   * `code` / `message` / `msg` ⇒ 那种帧被**当成「不是错误」吞掉** ⇒ 零正文 ⇒
   * 落 `EMPTY_RESPONSE`（在 `DEFAULT_RETRYABLE_CODES` 里）⇒ **账号数 × 宿主 5 次白重发**。
   *
   * 这个缺口在「每轮新建会话」时代不常触发，但一旦接入会话复用，
   * **会话过期/被删就必然发生**（`error_code === 718013001`）⇒ 必须先补上。
   */
  const record = parsed as { code?: unknown; msg?: unknown; message?: unknown; error_code?: unknown; error_msg?: unknown }
  const code = typeof record.code === 'number' ? record.code
    : typeof record.error_code === 'number' ? record.error_code : 0
  if (code === 0) return undefined
  const message = typeof record.message === 'string' ? record.message
    : typeof record.msg === 'string' ? record.msg
      : typeof record.error_msg === 'string' ? record.error_msg : ''
  return { code, message: message.length > 0 ? message : 'code ' + code }
}

/** 模型 id → 上游 model_item_key + mode。 */
function resolveRemoteModel(model: string, catalog: readonly DoubaoRemoteModel[]): DoubaoRemoteModel {
  const found = catalog.find((m) => m.key === model)
  if (found !== undefined) return found
  // ⚠️ 历史：这里曾写「目录外的 id 保守按对话模式处理（避免误烧会员额度）」。
  //    自 2026-12-27（#331）起路由统一为工作模式 ⇒ 该「保守」已不存在，
  //    自定义 id 同样走工作模式（= 会员付费额度）。如需恢复保守语义，
  //    必须连同文档与用例一起改，别只改这一行。
  //
  // ⚠️⚠️ **必须带 `synthesized: true`**（GitHub #206）：它让 `resolvedModel` 知道
  // 「这条是合成的、我们并不知道它的真实窗口」⇒ 不给窗口兜底。
  // 删掉这个标记 = 给未知 id 编造 `contextWindow: 128000`，`model-catalog-parity`
  // 会**确定性地红**（不是 flaky，实测连续 3 次复现）。
  //
  // ⚠️⚠️ 用户拍板（2026-12-28）：**目录外自定义 id 一律走对话模式**，绝不烧会员付费额度。
  return { key: model, name: model, modeId: '1', tags: [], synthesized: true }
}

interface DoubaoChatSession {
  readonly conversationId: string
  readonly sentMessageCount: number
  readonly toolContractSignature?: string
}

interface DoubaoTurnPlan {
  readonly allMessages: readonly HarnessMessageLike[]
  readonly activeMessages: readonly HarnessMessageLike[]
  readonly hit: boolean
}

/** prompt 与图片收集共用的唯一 turn 计划，防止两边对「本轮」定义漂移。 */
function doubaoTurnPlan(options: GenerateOptions, session?: DoubaoChatSession): DoubaoTurnPlan {
  const allMessages = normalizeHarnessMessages(options.messages as unknown as readonly HarnessMessageLike[])
  const hit = session !== undefined
    && session.conversationId.length > 0
    && session.sentMessageCount > 0
    && session.sentMessageCount < allMessages.length
  return {
    allMessages,
    activeMessages: hit ? allMessages.slice(session.sentMessageCount) : allMessages,
    hit,
  }
}

/**
 * 收集本轮真正会重放的全部活图：命中时只看 delta；全量回退时连历史活图一起带上。
 * `collectImages` 会递归工具结果并跳过 offloaded，避免旧图 / 已清理截图被漏掉或误读。
 */
function doubaoTurnImageRefs(turn: DoubaoTurnPlan): Map<string, unknown> {
  const refs = new Map<string, unknown>()
  for (const message of turn.activeMessages) {
    if (Array.isArray(message.content)) collectImages(message.content, refs)
  }
  return refs
}

/**
 * 模型「声称已经做完」的典型措辞（**只用于告警观测**，见 P1-2-2）。
 *
 * 提示词模拟是软约束：模型可能一个围栏都不写，却在正文里写「已完成 / 已改好」。
 * 旧实现用 fail-fast 回避这个形态（带工具直接报错），现在只能观测 —— 故本判据
 * **不得**参与文本改写，也**不得**参与 `finish` 判定。
 */
const DOUBAO_COMPLETION_CLAIM_RE = /已经?(完成|改好|修改|创建|写入|写好|更新|删除)/

async function awaitDoubaoTurn(previous: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (signal === undefined) return await previous
  if (signal.aborted) throw signal.reason
  let onAbort: (() => void) | undefined
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    await Promise.race([previous, aborted])
  } finally {
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
  }
}

/** 构造对话请求体。 */
/**
 * ★★ **会话复用 + 增量发送**（2026-11-29，GitHub issue #194）。
 *
 * ## 为什么需要 `session`
 *
 * 报障原文：`conversation_id` 恒空、`need_create_conversation` 恒 `true`
 * ⇒ **每轮在豆包侧新建会话** ⇒ ① 上下文只能每轮重塞、反复触发压缩；
 * ② 会话列表被灌满。
 *
 * 而 `need_create_conversation` 是**硬开关**（报障者实测）：
 * 传了 `conversation_id` 但这一位仍是 `true` 时，服务端**无视它另建新会话**。
 *
 * ## 为什么同时要裁剪 `messages`
 *
 * **只复用会话、但每轮仍压全量，会让同一份历史进上下文两次** —— 报障者让模型列出
 * 「本次对话里见过的用户消息原文」，复用+全量时同一条被列了**两次**；
 * 复用+只发增量时正常。
 *
 * ⇒ **两条必须一起改**：只加复用 ⇒ 重复；只发增量 ⇒ 丢上下文。
 *
 * ## 裁剪规则
 *
 * - `session === undefined`（首轮 / 过期 / 失效）⇒ **全量** + `need_create_conversation: true`
 * - 命中 ⇒ `messages.slice(sentMessageCount)`；**裁完为空**（条数对不上）⇒ **退回全量**
 *   （宁可重复也不能丢上下文 —— 丢上下文是静默的质量塌陷，重复至少是可见的）
 */
export function buildDoubaoChatBody(
  options: GenerateOptions,
  remote: DoubaoRemoteModel,
  session?: DoubaoChatSession,
  images: readonly DoubaoImageAttachment[] = [],
): string {
  const { activeMessages: messages, hit } = doubaoTurnPlan(options, session)
  const tools = Array.isArray(options.tools) ? options.tools : []
  // 豆包网页端用 content_block 承载文本；把整段历史压成一条 user 消息。
  // ⚠️ 这会丢掉多轮角色边界。工具块（tool-call / tool-result）也必须显式展平，
  //    否则模型看不到上一轮调用了什么、更看不到工具结果。
  const parts: string[] = []
  // ⚠️ `system` 只在**全量**那一轮发：会话命中时服务端已记着它，重复发会再占一次上下文。
  if (options.system !== undefined && !hit) parts.push(contentToText(options.system))
  const toolCallNames = new Map<string, string>()
  const attachedImageIds = new Set(images.flatMap((image) => image.sourceId === undefined ? [] : [image.sourceId]))
  for (const message of messages) {
    const text = doubaoFlattenContent(message.content, toolCallNames, 0, attachedImageIds)
    if (text.length === 0) continue
    parts.push((message.role === 'assistant' ? ' assistant: ' : ' user: ') + text)
  }
  // 豆包没有 function-calling 通道：工具清单必须进提示词，回复再用围栏解析回 DSH 调用。
  const toolContract = buildDoubaoToolContract(tools)
  const toolContractSignature = doubaoContractSignature(toolContract)
  /**
   * ★★ 2026-12-17：工具契约**只在首轮 / 工具清单变化时发送**。
   * 豆包服务端会话已记着上次的契约；每轮重发（数万字符的 schema）只会白占上下文、
   * 稀释指令。旧缓存条目没有签名 ⇒ `undefined !== hash` ⇒ 保守补发一次。
   */
  if (toolContract.length > 0 && (!hit || session?.toolContractSignature !== toolContractSignature)) {
    parts.push(toolContract)
  }
  const prompt = parts.join('\n').trim()
  /**
   * ⚠️⚠️ **按目录/兜底给出的模式选路由**（2026-12-28 用户拍板，修订 #331 首版）：
   *
   * - `remote.modeId === '3'`（**目录里确实有工作菜单行**）⇒ 工作模式
   *   `mode_id='3'` / `agent_mode=1` / `conversation_mode=2` / `ext.agent_mode='1'`；
   * - 否则（只在对话菜单的模型、**目录外合成条目**、兜底表里 `'0'`/`'3'`）⇒ 对话模式
   *   `mode_id='1'` / `agent_mode=2` / `conversation_mode=1`。
   *
   * 为什么不是「一律工作模式」：工作模式消耗**会员付费额度**。`v0.3.0-rc.30` 曾把
   * 所有请求统一成工作模式（含自定义 id），用户明确**不接受** —— 自定义 id 与仅对话菜单的
   * 模型必须留在对话模式。`#331` 的原始缺陷（同模型双菜单时「一律 chat 优先」）仍被修掉：
   * 现在「工作菜单里有它 ⇒ 走工作模式」。
   *
   * ⚠️ `need_deep_think` / `use_deep_think` 的兜底规则保持统一（`0/3/5/9` 取自身、其余
   * `10001`）—— 它是另一套语义，随模式切换**不**改。
   */
  const isTask = remote.modeId === '3'
  const modeId = isTask ? '3' : '1'
  const agentMode = isTask ? 1 : 2
  const conversationMode = isTask ? 2 : 1
  const localMessageId = 'msg_' + randomUUID()
  const uniqueKey = 'uk_' + randomUUID()
  let reasoningEffort = '4'
  // ⚠️ `0 / 3 / 5 / 9` 取自身，其余一律 `10001`（统一规则，两种模式共用）。
  //    兜底表已给 `'0'`/`'3'` 显式 `itemId`，所以对话模式下它们仍是 `0`/`3`。
  const fallbackItemId = ['0', '3', '5', '9'].includes(remote.key) ? Number(remote.key) : 10001
  const needDeepThink = remote.itemId ?? fallbackItemId
  if (options.reasoningEffort !== undefined) {
    const selected = String(options.reasoningEffort)
    if (!remote.reasoning?.efforts.some((item) => item.id === selected)) {
      throw new LlmError('豆包：该模型未声明所选思考档位 ' + selected, 'UNSUPPORTED_REASONING_EFFORT')
    }
    reasoningEffort = selected
  }
  const textBlock = {
    block_type: 10000,
    content: { text_block: { text: prompt, icon_url: '', icon_url_dark: '', summary: '' }, pc_event_block: '' },
    block_id: 'blk_0',
    parent_id: '',
    meta_info: [],
    extra_info: {},
    append_fields: [],
  }
  const contentBlocks = [
    // 纯图片消息不伪造空文本块；无图空消息则保留旧形状。
    ...(prompt.length > 0 || images.length === 0 ? [textBlock] : []),
    ...(images.length > 0 ? [buildDoubaoImageAttachmentBlock(images)] : []),
  ]
  return JSON.stringify({
    client_meta: {
      local_conversation_id: hit
        ? 'local_' + session!.conversationId
        : 'local_' + randomUUID(),
      // ⚠️ 命中时带上去的 `conversation_id` **必须**配 `need_create_conversation: false`，
      //    否则服务端会无视它另建新会话（报障者实测的硬开关语义）。
      conversation_id: hit ? session!.conversationId : '',
      bot_id: DOUBAO_BOT_ID,
      last_section_id: '',
      last_message_index: null,
    },
    messages: [{
      local_message_id: localMessageId,
      content_block: contentBlocks,
      message_status: 0,
    }],
    option: {
      agent_mode: agentMode,
      need_deep_think: needDeepThink,
      scene_type: 0,
      need_create_conversation: !hit,
      conversation_init_option: { need_ack_conversation: true },
      conversation_init_ext: { model_item_key: remote.key, reasoning_effort: reasoningEffort, mode_id: modeId },
      sse_recv_event_options: { support_chunk_delta: true },
      support_lazy_fetch_stream: true,
      is_old_user: true,
      recovery_option: { is_recovery: false, req_create_time_sec: Math.floor(Date.now() / 1000), append_sse_event_scene: 0 },
      model_config: { model_item_key: remote.key, model_extra_params: {}, reasoning_effort: reasoningEffort },
      aggregate_params: {
        mention_skill_list: '[]',
        mention_plugin_list: '[]',
        mention_ext: '[{}]',
        conversation_mode: String(conversationMode),
        mode_id: modeId,
        model_item_key: remote.key,
        agent_mode: String(agentMode),
        reasoning_effort: reasoningEffort,
        provider_id: '',
      },
      conversation_mode: conversationMode,
      unique_key: uniqueKey,
    },
    user_context: [],
    ext: {
      agent_mode: String(agentMode),
      use_deep_think: String(needDeepThink),
      sub_conv_firstmet_type: '1',
      collection_id: '',
      is_finish: '1',
      conversation_init_option: '{"need_ack_conversation":true}',
      commerce_credit_config_enable: '0',
    },
  })
}

type DoubaoTextKind = 'reasoning' | 'text'

interface DoubaoAccumulatedBlock {
  readonly index: number
  readonly type: DoubaoTextKind
  text: string
}

function doubaoContentBlocks(value: unknown, out: Record<string, unknown>[] = []): Record<string, unknown>[] {
  if (Array.isArray(value)) {
    for (const item of value) doubaoContentBlocks(item, out)
    return out
  }
  if (typeof value !== 'object' || value === null) return out
  const record = value as Record<string, unknown>
  if (record.block_type === 10000 || record.block_type === 10040) {
    out.push(record)
    return out
  }
  for (const child of Object.values(record)) doubaoContentBlocks(child, out)
  return out
}

function doubaoBlockId(value: unknown): string | undefined {
  if ((typeof value === 'string' || typeof value === 'number') && String(value) !== '' && String(value) !== '0') return String(value)
  return undefined
}

/** Stream-local owner-aware accumulator for Doubao reasoning and answer blocks. */
class DoubaoTextTracker {
  modelChoice?: string
  private readonly thinkingHeaders = new Set<string>()
  private readonly blocks = new Map<DoubaoTextKind, DoubaoAccumulatedBlock>()
  private readonly owners = new Map<string, DoubaoTextKind>()
  private readonly upstreamText = new Map<string, string>()
  private readonly dsmlFix = createDsmlMarkerNormalizer()
  private readonly reasoningFix = createDsmlMarkerNormalizer()
  private hasAnswerText = false
  /** 只收到思考、没有正文（issue #150 第 4 条：这也算「有内容」，不得判空重发）。 */
  private hasReasoningText = false
  private current: { kind: DoubaoTextKind; id?: string } = { kind: 'text' }

  /**
   * ★★★ **判据：必须有正文**（2026-11-23 四改，对抗审计打了 P0）。
   *
   * ## 我上一版把它改成「思考也算内容」，那是**错的**
   *
   * 实测后果：reasoning-only 响应被当作**成功**交给宿主，而宿主对「只有 reasoning 块、
   * 没有 text 块」的 assistant 消息判为 **无答复** ⇒ 用户看到**零输出**，
   * 而且**不报错、不重试**。比原来的「判空重发」更糟：后者至少还有错误可看。
   *
   * ## 但原来的「判空重发」也是真缺陷
   *
   * 它会让 `stream()` 认为这个账号不行、换下一个账号重发（实测 2 账号 ⇒ 2 次带满思考
   * 正文的请求）⇒ 白烧额度。
   *
   * ## 正解（本版）
   *
   * **保留「必须有正文」这个判据**（不把半个响应当成功），但把失败码换成
   * **不可重试**的那一类 ⇒ 既不会交给宿主一个空答复，也不会逐账号重发。
   */
  get hasAnswer(): boolean { return this.hasAnswerText }

  /** 是否收到了思考（只用于把错误文案说清楚，不参与「有没有答复」的判定）。 */
  get hasReasoning(): boolean { return this.hasReasoningText }

  /** 当前累积的可见正文（工具围栏解析要以完整文本为输入，不能在流中边到边解析）。 */
  get answerText(): string { return this.blocks.get('text')?.text ?? '' }

  push(frame: DoubaoFrame): StreamChunk[] {
    if (frame.event !== 'STREAM_MSG_NOTIFY' && frame.event !== 'FULL_MSG_NOTIFY'
      && frame.event !== 'STREAM_CHUNK' && frame.event !== 'CHUNK_DELTA') return []
    let payload: unknown
    try { payload = JSON.parse(frame.data) } catch { return [] }
    if (typeof payload !== 'object' || payload === null) return []
    const record = payload as Record<string, unknown>
    const out: StreamChunk[] = []

    if (frame.event === 'STREAM_MSG_NOTIFY' || frame.event === 'FULL_MSG_NOTIFY') {
      const message = typeof record.message === 'object' && record.message !== null
        ? record.message as Record<string, unknown> : record
      if (String(message.user_type) === '1' || message.role === 'user') return out
      this.pushBlocks(doubaoContentBlocks(message.content ?? record.content), true, out)
    } else if (frame.event === 'STREAM_CHUNK') {
      const operations = Array.isArray(record.patch_op) ? record.patch_op : []
      for (const operation of operations) {
        if (typeof operation !== 'object' || operation === null) continue
        const op = operation as Record<string, unknown>
        const choice = (op.patch_value as { ext?: { model_choice?: unknown } } | null)?.ext?.model_choice
        if (typeof choice === 'string' && choice.length > 0) this.modelChoice = choice
        if (String(op.patch_object) === '111') continue
        this.pushBlocks(doubaoContentBlocks(op.patch_value), false, out)
      }
    } else if (typeof record.text === 'string' && record.text.length > 0) {
      this.append(this.current.kind, record.text, this.current.id, out)
    }
    return out
  }

  flush(out: StreamChunk[]): void {
    this.emit('text', this.dsmlFix.flush(), out)
    this.emit('reasoning', this.reasoningFix.flush(), out)
  }

  *finish(): Iterable<StreamChunk> {
    for (const block of this.blocks.values()) {
      // DSH treats the final block as authoritative over the deltas.
      yield { type: 'block-end', index: block.index, block: { type: block.type, text: block.text } }
    }
  }

  private pushBlocks(blocks: readonly Record<string, unknown>[], snapshot: boolean, out: StreamChunk[]): void {
    // Known parent IDs are authoritative; a header carries status, never its own text.
    for (const block of blocks) {
      const id = doubaoBlockId(block.block_id)
      if (block.block_type === 10040 && id !== undefined) this.thinkingHeaders.add(id)
    }
    for (const block of blocks) {
      if (block.block_type !== 10000) continue
      const id = doubaoBlockId(block.block_id)
      const parentId = doubaoBlockId(block.parent_id)
      const previousOwner = id === undefined ? undefined : this.owners.get(id)
      const kind = parentId !== undefined && this.thinkingHeaders.has(parentId)
        ? 'reasoning' : previousOwner ?? 'text'
      if (id !== undefined) this.owners.set(id, kind)
      const content = block.content as { text_block?: { text?: unknown } } | null | undefined
      const text = content?.text_block?.text
      if (typeof text !== 'string') continue
      if (text.length === 0) {
        // A newly declared block can be empty before its first CHUNK_DELTA.
        // An empty status patch for a known block cannot retarget that delta.
        if (id !== undefined && previousOwner === undefined) this.current = { kind, id }
        continue
      }
      /**
       * ★★★ **匿名块（无 `block_id`）也必须去重**（issue #150 第 3 条）。
       *
       * ## 缺陷
       *
       * 旧写法对 `id === undefined` 的块**直接 `delta = text`**（全量追加）⇒
       * 重复快照会**正文翻倍**：实测 `你好` → `你好你好`。
       *
       * ## 为什么以前「保持旧语义」
       *
       * 注释写的是「匿名 legacy 块没有 replay 身份」。但**没有身份不等于一定是增量**：
       * `STREAM_MSG_NOTIFY` / `FULL_MSG_NOTIFY` 两个事件本来就是**快照**（
       * 调用处传 `snapshot === true`），而匿名块同样会在这两个事件里出现。
       *
       * ## 修法
       *
       * 用**`kind` 作稳定的合成 key**（匿名块在同一 kind 内是顺序累积的，语义等价）：
       * 快照若以上次全文为前缀 ⇒ 取真正的新增部分；否则若是快照或旧值是新值的前缀 ⇒ 跳过。
       * ⇒ 快照重复发不会翻倍，而真正的增量仍照常追加。
       */
      /**
       * ⚠️⚠️ **匿名块（无 `block_id`）刻意不做去重**（2026-11-23 三改）。
       *
       * 第一版我给它合成过 key（`anon:${kind}`）试图修「重复快照 ⇒ 正文翻倍」。
       * **正向审计实测：那引入了更严重的缺陷** ——
       * 合成 key 每个 kind 只有**一个槽**，于是同一次快照里出现**多个匿名块**时，
       * 第二个块起会把上一块的内容当成自己的「历史前缀」⇒ **整段丢弃**；
       * 最坏形态是匿名「思考 + 正文」同快照 ⇒ **只留思考、正文静默消失**。
       *
       * ⇔ 原缺陷（重复快照 ⇒ `你好` `你好你好`）是**可见且可恢复**的；
       *    我的修复是**静默丢内容**。⇒ 两害相权，**回退到 master 的旧语义**。
       *
       * 真正的修法需要给匿名块一个**跨快照稳定**的身份，而它**天生没有**
       * （区别「同一块的重发」与「另一个匿名块」需要上游给出 id，而它不给）。
       * ⇒ 该缺陷**登记为已知限制**，写进 issue #150，不在这一轮强行修。
       */
      let delta = text
      if (id !== undefined) {
        const previous = this.upstreamText.get(id) ?? ''
        if (text.startsWith(previous)) delta = text.slice(previous.length)
        else if (snapshot || previous.startsWith(text)) continue
      }
      if (delta.length === 0) continue // A replay is not a new declaration.
      this.current = { kind, ...(id === undefined ? {} : { id }) }
      this.append(kind, delta, id, out)
    }
  }

  private append(kind: DoubaoTextKind, text: string, id: string | undefined, out: StreamChunk[]): void {
    if (text.length === 0) return
    // ⚠️ **reasoning 也算「有内容」**（issue #150 第 4 条）：只返回思考的响应是**成功的**，
    //    判成 EMPTY_RESPONSE 会让 stream() 逐账号重发，白烧额度。
    if (kind === 'text') this.hasAnswerText = true
    else this.hasReasoningText = true
    // ⚠️ 只给**有真 id** 的块记账：匿名块刻意不去重（理由见 `pushBlocks` 那段长注释）。
    if (id !== undefined) this.upstreamText.set(id, (this.upstreamText.get(id) ?? '') + text)
    const normalizer = kind === 'text' ? this.dsmlFix : this.reasoningFix
    this.emit(kind, normalizer.push(text), out)
  }

  private emit(kind: DoubaoTextKind, text: string, out: StreamChunk[]): void {
    if (text.length === 0) return
    let block = this.blocks.get(kind)
    if (block === undefined) {
      block = { index: this.blocks.size, type: kind, text: '' }
      this.blocks.set(kind, block)
      out.push({ type: 'block-start', index: block.index, blockType: kind })
    }
    block.text += text
    out.push(kind === 'reasoning'
      ? { type: 'reasoning-delta', index: block.index, text }
      : { type: 'text-delta', index: block.index, text })
  }
}

export class DoubaoAdapter extends LlmAdapter {
  private readonly options: DoubaoAdapterOptions
  private readonly catalogGate: RemoteCatalogGate
  private readonly catalog: ModelCatalog
  private readonly sessionQueues = new Map<string, Promise<void>>()
  private readonly rateLimitCooldowns = new Map<string, number>()

  private nowMs(): number {
    return this.options.now?.() ?? Date.now()
  }

  private rateLimitCooldownMs(): number {
    const v = this.options.rateLimitCooldownMs
    return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : DOUBAO_RATE_LIMIT_COOLDOWN_MS
  }

  private rateLimitRetryDelayMs(): number {
    const v = this.options.rateLimitRetryDelayMs
    return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : DOUBAO_RATE_LIMIT_RETRY_DELAY_MS
  }

  private cooldownKey(accountId: string, modelKey: string): string {
    return `${accountId}\0${modelKey}`
  }

  private remainingCooldownMs(accountId: string, modelKey: string): number {
    const key = this.cooldownKey(accountId, modelKey)
    const until = this.rateLimitCooldowns.get(key)
    if (until === undefined) return 0
    const remain = until - this.nowMs()
    if (remain <= 0) {
      this.rateLimitCooldowns.delete(key)
      return 0
    }
    return remain
  }

  private markSlotRateLimited(accountId: string, modelKey: string): void {
    const cooldownMs = this.rateLimitCooldownMs()
    if (cooldownMs <= 0) return
    this.rateLimitCooldowns.set(this.cooldownKey(accountId, modelKey), this.nowMs() + cooldownMs)
  }

  private clearSlotRateLimit(accountId: string, modelKey: string): void {
    this.rateLimitCooldowns.delete(this.cooldownKey(accountId, modelKey))
  }
  private remoteModels: readonly DoubaoRemoteModel[] = DOUBAO_FALLBACK_MODELS
  private remoteModelsLoaded = false

  constructor(options: DoubaoAdapterOptions) {
    super()
    this.options = options
    this.catalogGate = new RemoteCatalogGate(
      options.onCatalogLoaded === undefined ? {} : { onLoaded: options.onCatalogLoaded },
    )
    this.catalog = createModelCatalog(
      options.accountPool === undefined ? {} : { accountPool: options.accountPool },
      {
        product: { id: DOUBAO_PROVIDER },
        // 磁盘的展示条目不含 modeId，不能用它声明随后无法路由的档位。
        diskCache: false,
        loadCatalog: () => this.loadCatalogEntries(),
        syncCatalog: () => this.syncCatalogEntries(),
        unknownModelInputModalities: () => ['text', 'image'] as const,
        refresh: () => this.refreshRemoteModels(true),
      },
    )
  }

  providerInfo(provider: string): LlmProviderInfo {
    const id = typeof provider === 'string' && provider.length > 0 ? provider : DOUBAO_PROVIDER
    return { id, name: DOUBAO_DISPLAY_NAME }
  }

  /** 远端目录读取（失败时回退到实测快照，不让冷启动目录为空）。 */
  private async refreshRemoteModels(force = false): Promise<void> {
    if (!force && this.remoteModelsLoaded) return
    if (force) this.catalogGate.reset()
    await this.catalogGate.run(async () => {
      const slots = await this.options.slots()
      const slot = slots.find((item) => typeof item.credential.cookie === 'string' && item.credential.cookie.length > 0)
      if (slot === undefined) return false
      const cookie = slot.credential.cookie
      if (typeof cookie !== 'string' || cookie.length === 0) return false
      const url = DOUBAO_WEB_BASE_URL + DOUBAO_BRIEF_LIST_PATH + '?' + doubaoQuery(slot.credential).toString()
      try {
        const response = await (this.options.fetchImpl ?? fetch)(url, {
          method: 'POST',
          headers: doubaoHeaders(cookie, { 'Content-Type': 'application/json' }),
          body: JSON.stringify({ bot_id: DOUBAO_BOT_ID, language_code: 'zh' }),
          signal: AbortSignal.timeout(DOUBAO_HTTP_TIMEOUT_MS),
        })
        if (!response.ok) return false
        const envelope = parseDoubaoEnvelope(await response.text())
        if (envelope === undefined || (typeof envelope.code === 'number' && envelope.code !== 0)) return false
        const models = doubaoRemoteModels(envelope.data)
        if (models.length === 0) return false
        this.remoteModels = models
        this.remoteModelsLoaded = true
        /**
         * ⚠️⚠️ **刻意不落盘**（2026-11-23 二改，PR #149 对抗审计 P1-1 打穿）。
         *
         * 第一版这里加过 `this.catalog.rememberForDisk?.(...)`，理由是
         * `catalog-disk-wiring.spec.ts` 的派生式普查要求「有 `remoteModels` 赋值就必须落盘」。
         * **但那是空操作，而且方向错了**：
         *
         * - 本适配器在构造函数里写死 `diskCache: false`，而 `rememberCatalogForDisk` 的写盘腿是
         *   `if (config.diskCache !== false) writeCatalogCache(...)` ⇒ **一次字节都不写**；
         * - 审计探针实测：远端目录**成功**回 1 条之后，`readCatalogCache('doubao')` 仍是
         *   `undefined` ⇒ **普查变绿、症状不变**（「重启后不走缓存」照旧）。
         *
         * ## 为什么 `diskCache` 本来就是 false（不是漏配）
         *
         * 磁盘里的展示条目**不含 `modeId`**，而豆包按 `modeId` 路由 ⇒ 拿缓存条目去声明
         * 档位会声明出**随后无法路由**的档位。⇒ 这家**有意**不读磁盘缓存。
         *
         * ## 所以正确的修法是「进豁免表」，不是「加一行调用」
         *
         * 普查本身给了这个出口（`EXEMPT` + 写明理由）。加一行**看起来接好了、实际什么都不做**
         * 的调用，比承认「这家有意不落盘」更糟 —— 后者会让普查从此对这家失效。
         */
        return true
      } catch {
        // 传输错误可能包含请求头或会话标识，不把异常原文写入日志。
        this.options.warn?.('[doubao] 模型目录读取失败，使用快照')
        return false
      }
    })
  }

  async refresh(): Promise<void> {
    await this.catalog.refresh?.()
  }

  listAllModels(): readonly { id: string; name: string }[] {
    return this.catalog.listAllModels()
  }

  async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return this.catalog.listModels(provider)
  }

  private async modelForCall(model: string, signal?: AbortSignal): Promise<DoubaoRemoteModel> {
    signal?.throwIfAborted()
    await this.refreshRemoteModels()
    signal?.throwIfAborted()
    return resolveRemoteModel(model, this.remoteModels)
  }

  /**
   * ★★ **必须返回 `context.contextWindow`**（2026-11-29，GitHub issue #200）。
   *
   * ## 报障
   *
   * 在 DSH 中切换到豆包渠道的模型时**直接失败**：
   *
   * ```
   * Cannot switch to doubao/<model>: context compaction failed:
   * compaction-basic: no context capacity for doubao/<model>;
   * configure contextWindow on that adapter model
   * ```
   *
   * 失败发生在**发送任何请求之前的压缩预检阶段** ⇒ 豆包渠道的模型
   * **完全无法通过模型切换选用**（不是偶发、不是某个模型）。
   *
   * ## 为什么这里必须给值、而不能像 2026-11-23 那样留 `undefined`
   *
   * 那次修的是「`contextWindow ?? 131_072` 把一个**没有依据的数字**当成实测值」——
   * 方向对（不许虚构）。但如果就此返回 `undefined`，DSH 压缩引擎在容量检查处
   * **直接抛错**，等于把「虚构」换成了「不可用」，**更糟**。
   *
   * ⇒ 正确形态是 issue 里说的：**远端真实值优先，缺失时走保守兜底**。
   *   兜底必须**明确命名 + 注明性质**（{@link DOUBAO_CONTEXT_WINDOW_FALLBACK}），
   *   让读者知道「这是保守假设，不是实测」，而不是又一次把假设伪装成事实。
   */
  private resolvedModel(provider: string, model: DoubaoRemoteModel): LlmResolvedModelInfo {
    const { reasoning } = this.toCatalogEntry(model)
    return { provider, id: model.key, name: model.name, inputModalities: doubaoInputModalities(model.key),
      /**
       * 远端 `model_extra_params.total_window_size` 优先；读不到才用兜底。
       * 两者都是**正整数**（DSH 硬要求），保证模型切换不被预检拦下。
       */
      /**
       * ⚠️⚠️ **兜底只给「目录里有、但远端没给窗口」的模型，绝不给「目录外」的 id**
       * （GitHub #206；master 上确定性红，bisect 定位到 87e2ea3e）。
       *
       * ## 为什么必须区分（这是本仓的对拍不变式，不是洁癖）
       *
       * `model-catalog-parity.spec.ts` 的判据：**除 codearts / magicrew / magicrewintl
       * 三家外，给未知 id 编窗口就是编造**。那三家的例外理由写在它第 7 节 ——
       * 它们的窗口**全部来自本地静态表**（上游端点实测不下发），且「缺窗口」在 DSH 侧
       * 的后果是 `ContextMeter` **整条不渲染** ⇒ 编造是为了不丢可见功能。
       *
       * **doubao 的前提不同**：远端 `model_extra_params.total_window_size` **是下发的**
       * ⇒ 目录内 id 拿的是**真实值**，兜底只是「读到了却没取到」的可能路径；
       * 而对**目录外 id** 我们**根本不知道** ⇒ 给 128000 是纯编造，
       * 会让占用条按**错的百分比**渲染（比不渲染更坏：用户以为还剩很多）。
       *
       * ⇒ 目录外 id 与其余 31 家一致：**不给窗口**（`context` 整块省略）。
       *
       * ## 代价（如实记录）
       *
       * 远端目录**拉取失败**时所有 id 都走合成分支 ⇒ 用户手填的 id 没有窗口 ⇒
       * 压缩预检可能再次失败（#200 那个症状）。但那是**目录不可用**的降级态；
       * 宁可在降级态显式失败，也不要在正常态一直用假数字。
       */
      ...(model.contextWindow !== undefined
        ? { context: { contextWindow: model.contextWindow } }
        : model.synthesized === true
          ? {}
          : { context: { contextWindow: DOUBAO_CONTEXT_WINDOW_FALLBACK } }),
      ...(reasoning === undefined ? {} : { reasoning }) }
  }

  async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    return this.resolvedModel(provider, await this.modelForCall(model, signal))
  }

  async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<{
    model: LlmResolvedModelInfo
    stream: (options: GenerateOptions) => AsyncIterable<StreamChunk>
  }> {
    const remote = await this.modelForCall(model, signal)
    return {
      model: this.resolvedModel(provider, remote),
      stream: (options) => this.streamWithModel(options, remote),
    }
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield* this.streamWithModel(options, await this.modelForCall(options.model, options.signal))
  }

  /** 读取本轮图片；任何缺失 / 超限都显式失败，绝不退化成纯文本。 */
  private async readImages(
    refs: ReadonlyMap<string, unknown>,
    signal?: AbortSignal,
  ): Promise<DoubaoImageSource[]> {
    if (refs.size === 0) return []
    if (refs.size > DOUBAO_IMAGE_MAX_PER_TURN) {
      throw new LlmError(
        `豆包：单轮最多上传 ${DOUBAO_IMAGE_MAX_PER_TURN} 张图片，本轮实际需要 ${refs.size} 张；请新建会话或重新附加当前需要的图片。`,
        'INVALID_REQUEST',
      )
    }
    const readImage = this.options.readImage
    if (readImage === undefined && this.options.readImageRequest === undefined) {
      throw new LlmError(
        '豆包：图片输入需要附件服务（readImage / readImageRequest 均未提供），不会静默丢图。',
        'UNSUPPORTED_CONTENT',
      )
    }
    const out: DoubaoImageSource[] = []
    for (const [sourceId, ref] of refs) {
      signal?.throwIfAborted()
      let inline: { data: Uint8Array; mediaType: string } | undefined
      try {
        inline = await projectRequestImage(ref, {
          readImageRequest: this.options.readImageRequest,
          pixelBudget: DOUBAO_IMAGE_PIXEL_BUDGET,
          maxBytes: DOUBAO_IMAGE_REQUEST_MAX_BYTES,
        })
        if (inline === undefined && readImage !== undefined) inline = await readImage(ref)
      } catch (error) {
        throw new LlmError(
          `豆包：读取图片附件失败（${sourceId}）：${error instanceof Error ? error.message : String(error)}`,
          'UNSUPPORTED_CONTENT',
          { cause: error as Error },
        )
      }
      signal?.throwIfAborted()
      if (inline === undefined || inline.data.byteLength === 0) {
        throw new LlmError(`豆包：图片附件读取不到内容（${sourceId}），不会静默丢图。`, 'UNSUPPORTED_CONTENT')
      }
      if (inline.data.byteLength > DOUBAO_IMAGE_MAX_BYTES) {
        throw new LlmError(
          `豆包：单张图片不能超过 ${Math.floor(DOUBAO_IMAGE_MAX_BYTES / 1024 / 1024)} MiB（${sourceId}）。`,
          'INVALID_REQUEST',
        )
      }
      const attachment = ref as { mediaType?: unknown; name?: unknown }
      const mediaType = inline.mediaType.length > 0
        ? inline.mediaType
        : typeof attachment.mediaType === 'string' ? attachment.mediaType : 'image/png'
      const format = doubaoImageFormat(mediaType)
      if (format === undefined) {
        throw new LlmError(`豆包：不支持上传 ${mediaType} 类型的图片（${sourceId}）。`, 'UNSUPPORTED_CONTENT')
      }
      out.push({
        sourceId,
        data: inline.data,
        mediaType,
        format,
        name: typeof attachment.name === 'string' && attachment.name.length > 0
          ? attachment.name
          : `image-${out.length + 1}.${format}`,
      })
    }
    return out
  }

  /**
   * 同一 DSH 会话串行：读缓存 → 上传 → chat → ACK 写缓存是一个原子轮次。
   * 否则两个并发请求会拿同一份 sentMessageCount，图片上传只是把既有竞态窗口拉得更长。
   */
  private async *streamWithModel(options: GenerateOptions, remote: DoubaoRemoteModel): AsyncIterable<StreamChunk> {
    const key = options.sessionId === undefined ? randomUUID() : String(options.sessionId)
    const previous = this.sessionQueues.get(key) ?? Promise.resolve()
    let release = (): void => {}
    const current = new Promise<void>((resolve) => { release = resolve })
    const queued = previous.then(() => current)
    this.sessionQueues.set(key, queued)
    try {
      await awaitDoubaoTurn(previous, options.signal)
      yield* this.streamWithModelUnlocked(options, remote)
    } finally {
      release()
      if (this.sessionQueues.get(key) === queued) this.sessionQueues.delete(key)
    }
  }

  private async *streamWithModelUnlocked(options: GenerateOptions, remote: DoubaoRemoteModel): AsyncIterable<StreamChunk> {
    options.signal?.throwIfAborted()
    /**
     * ★★ 2026-12-17：**不再对带工具的请求 fail-fast**。
     *
     * 旧实现（2026-11-29，IKYQ5C）在 `options.tools` 非空时直接抛 INVALID_REQUEST：
     * 它只看到了「适配器不消费 tools」，于是把「静默丢工具」改成了「永远不能带工具」。
     *
     * 豆包没有 function-calling 通道，故统一走**提示词模拟**（`src/doubao-tools.ts`）：
     * 把工具清单写进提示词，模型输出 `doubao-tool` 围栏，本适配器解析回标准
     * `tool-call` 块，任何模型（对话 / 工作任务目录项）都走这一条路。
     *
     * 本适配器不执行模型任意命令：最终由 DSH 宿主做 schema 校验、权限与执行。
     */
    const tools = Array.isArray(options.tools) ? options.tools : []
    const hasTools = tools.length > 0
    // 这一轮真正发给豆包的契约签名：随 SSE_ACK 写进会话缓存，供下一轮判断是否可省略。
    const toolContractSignature = doubaoDeclaredToolsSignature(tools)
    const allSlots = await this.options.slots()
    if (allSlots.length === 0) {
      throw new LlmError('豆包：还没有可用的账号。请在 Jet Hub 的豆包卡片上扫码登录。', 'MISSING_CREDENTIAL')
    }
    const validSlots = allSlots.filter(
      (slot) => typeof slot.credential.cookie === 'string' && slot.credential.cookie.length > 0,
    )
    const activeSlots: DoubaoSlot[] = []
    let minRemainMs = Number.POSITIVE_INFINITY
    for (const slot of validSlots) {
      const remain = this.remainingCooldownMs(slot.accountId, remote.key)
      if (remain > 0) {
        if (remain < minRemainMs) minRemainMs = remain
      } else {
        activeSlots.push(slot)
      }
    }
    if (validSlots.length > 0 && activeSlots.length === 0) {
      const waitMs = Number.isFinite(minRemainMs) ? Math.max(1_000, minRemainMs) : this.rateLimitCooldownMs()
      const waitSec = Math.max(1, Math.ceil(waitMs / 1000))
      throw new LlmError(
        `豆包：模型 ${remote.key} 全部账号正在限流冷却中（约 ${waitSec} 秒后自动恢复）`,
        'RATE_LIMIT',
        { status: 429, providerRetryAfterMs: waitMs },
      )
    }

    const attemptSlots = activeSlots.length > 0 ? activeSlots : allSlots
    const cooldownMs = this.rateLimitCooldownMs()
    const retryDelayMs = this.rateLimitRetryDelayMs()
    let lastError: LlmError | undefined
    const rateLimitedSlots: DoubaoSlot[] = []
    let retriedAfterBackoff = false

    for (let slotIndex = 0; ; slotIndex += 1) {
      let slot: DoubaoSlot
      if (slotIndex < attemptSlots.length) {
        slot = attemptSlots[slotIndex]!
      } else if (!retriedAfterBackoff && rateLimitedSlots.length > 0) {
        retriedAfterBackoff = true
        await sleepAbortable(retryDelayMs, options.signal)
        slot = rateLimitedSlots[0]!
      } else {
        break
      }
      options.signal?.throwIfAborted()
      if (typeof slot.credential.cookie !== 'string' || slot.credential.cookie.length === 0) continue
      reportLedgerAccount(DOUBAO_PROVIDER, slot.accountId)
      /**
       * ★★ **每个账号用自己的会话缓存**（2026-11-29，issue #194）。
       *
       * 键 = `accountId + sessionId`：同一账号的不同会话必须**分开**，
       * 否则两个对话会共用一个 `conversation_id` ⇒ 上下文互相污染（比每轮新建更糟）。
      */
      const conversationKey = doubaoConversationKeyOf(slot.accountId, options.sessionId)
      const cachedConversation = getDoubaoConversation(conversationKey)
      const cachedSession: DoubaoChatSession | undefined = cachedConversation?.modelKey !== remote.key
        ? undefined
        : {
            conversationId: cachedConversation.conversationId,
            sentMessageCount: cachedConversation.sentUserCount,
            ...(cachedConversation.toolContractSignature === undefined
              ? {}
              : { toolContractSignature: cachedConversation.toolContractSignature }),
          }
      const turn = doubaoTurnPlan(options, cachedSession)
      const nextSentMessageCount = turn.allMessages.length
      const imageRefs = doubaoTurnImageRefs(turn)
      /**
       * ⚠️ 客户端准入**只有模态声明这一层**（`doubaoInputModalities` 恒返
       * `['text','image']`，主理人 2026-12-18 定的全模型放开）。原先紧跟其后的
       * `if (… && !某恒真函数) throw` 是死代码，已删除 —— 它给了「图片被拦下」
       * 的错觉，实际永不触发。
       * 这里的补偿是**只告警不拦截**：未实测识图的模型照样发，但日志里能看见。
       */
      if (imageRefs.size > 0 && !DOUBAO_IMAGE_VERIFIED_MODELS.includes(remote.key)) {
        this.options.warn?.(
          `[doubao] 图片将发送给未验证识图的模型 ${remote.key}，上游可能忽略并产生影响回答`,
        )
      }
      const sourceImages = await this.readImages(imageRefs, options.signal)
      let uploadedImages: readonly DoubaoImageAttachment[] = []
      if (sourceImages.length > 0) {
        try {
          uploadedImages = await (this.options.uploadImages ?? uploadDoubaoImages)(
            slot.credential,
            sourceImages,
            {
              signal: options.signal,
              ...(this.options.fetchImpl === undefined ? {} : { fetchImpl: this.options.fetchImpl }),
            },
          )
          if (uploadedImages.length !== sourceImages.length
            || uploadedImages.some((image) => typeof image.uri !== 'string' || image.uri.length === 0)) {
            throw new Error('上传器返回的图片数量或资源 URI 不完整')
          }
          // URI 按账号绑定；即使测试 / 未来上传器不回填 sourceId，也按原顺序补回。
          uploadedImages = uploadedImages.map((image, index) => ({
            ...image,
            sourceId: image.sourceId ?? sourceImages[index]!.sourceId,
            name: image.name ?? sourceImages[index]!.name,
            format: image.format ?? sourceImages[index]!.format,
          }))
        } catch (error) {
          options.signal?.throwIfAborted()
          if (error instanceof Error && error.name === 'TimeoutError') {
            const reason = error.message.length > 0 ? error.message : '图片上传超时'
            throw new LlmError(`豆包：${reason}，请重试。`, 'TIMEOUT', { cause: error })
          }
          const reason = error instanceof Error ? error.message : String(error)
          throw new LlmError(`豆包：图片上传失败：${reason}`, 'SERVER', { cause: error as Error })
        }
      }
      const body = buildDoubaoChatBody(options, remote, cachedSession, uploadedImages)
      const url = DOUBAO_WEB_BASE_URL + DOUBAO_CHAT_PATH + '?' + doubaoQuery(slot.credential).toString()
      let raw: string
      try {
        /**
         * ★★★ **对话请求必须有超时**（issue #150 第 1 条，2026-11-23 实测）。
         *
         * 旧写法只在 `options.signal` 存在时才传 signal ⇒ **宿主不传时完全无超时**，
         * 唯一上界是 undici 默认的 **300 秒**（实测确认）。上游卡住时用户会干等 5 分钟。
         *
         * ⚠️ 两个 signal 用 `AbortSignal.any` 合并，而不是二选一：
         *    宿主的「停止」必须继续有效（`options.signal`），同时我们自己的超时也要在。
         * ⚠️ 超时值比目录的大：这里是**整段对话**（本家还是读完才吐 chunk），
         *    目录那 15 秒显然不够。
         */
        const chatSignal = options.signal === undefined
          ? AbortSignal.timeout(DOUBAO_CHAT_TIMEOUT_MS)
          : AbortSignal.any([options.signal, AbortSignal.timeout(DOUBAO_CHAT_TIMEOUT_MS)])
        const response = await (this.options.fetchImpl ?? fetch)(url, {
          method: 'POST',
          headers: doubaoHeaders(slot.credential.cookie, { 'Content-Type': 'application/json' }),
          body,
          signal: chatSignal,
        })
        if (!response.ok) {
          /**
           * ★★★ **非 2xx 也必须读 body**（issue #150 第 2 条）。
           *
           * 旧写法只看状态码、**上游 body 压根没读** ⇒ 用户和主理都拿不到上游原因。
           * 现在尽量把上游的 `msg` / `message` 取出来拼进 message（取不到就退回旧文案）。
           *
           * ⚠️ 错误码**沿用本仓多家一致的做法**（`accio-adapter.ts:626`、`agnescode`
           *    `astudio` 都是 401/403 ⇒ `AUTH`）：身体内容带上了，就不必为这一格
           *    另立新码 —— 而 `429` 单独判 `RATE_LIMIT`（本仓通用，`SERVER` 会白重试）。
           */
          const bodyText = await response.text().catch(() => '')
          const upstreamReason = doubaoUpstreamReasonOf(bodyText)
          const suffix = upstreamReason.length > 0 ? `：${upstreamReason}` : ''
          const code = response.status === 429
            ? 'RATE_LIMIT'
            : response.status === 401 || response.status === 403 ? 'AUTH' : 'SERVER'
          lastError = new LlmError(
            `豆包：上游返回 HTTP ${response.status}${suffix}`,
            code,
            {
              status: response.status,
              ...(response.status === 429 && cooldownMs > 0 ? { providerRetryAfterMs: cooldownMs } : {}),
            },
          )
          if (response.status === 429) {
            this.markSlotRateLimited(slot.accountId, remote.key)
            if (!retriedAfterBackoff) rateLimitedSlots.push(slot)
          }
          continue
        }
        raw = await response.text()
      } catch (error) {
        options.signal?.throwIfAborted()
        /**
         * ★★★ **超时必须立刻抛，不能 `continue` 换下一个账号**（2026-11-23，
         * PR #149 正向审计 P1）。
         *
         * ## 为什么
         *
         * 旧写法把超时也当成「这个账号不行」⇒ `continue` ⇒ 下一个账号**再等满一个超时**。
         * 实测（把常量临时改成 120ms）：2 个账号 ⇒ **各重发一次**、最后落
         * `SERVER`「读取上游对话响应失败」⇒ 而 `SERVER` 在宿主 `DEFAULT_RETRYABLE_CODES` 里
         * ⇒ **宿主再重试 5 次** ⇒ 一次卡住 ≈ **6 × N × 180s** 的等待。
         *
         * 超时反映的是**整条上游**的状况（不是某个账号的凭据问题），换号重发没有任何
         * 机会变好，只会把用户的时间乘上账号数。
         *
         * ## 码为什么用 `TIMEOUT`
         *
         * 语义精确（`SERVER` 会让人以为是 5xx）。⚠️ 但要说清：**`TIMEOUT` 同样在
         * 宿主可重试集合里** ⇒ 这不能免掉宿主那次重试，只能免掉**我们自己**的
         * 逐账号翻倍。真正把总时长压下来的关键是「不 `continue`」。
         *
         * ⚠️ 只在**我们自己的**超时（`AbortSignal.timeout` ⇒ `TimeoutError`）上这么判：
         *    用户点「停止」抛的是 `AbortError`，已被上面的 `throwIfAborted()` 放行。
         */
        if (error instanceof Error && error.name === 'TimeoutError') {
          throw new LlmError(
            `豆包：等待上游对话响应超时（${Math.round(DOUBAO_CHAT_TIMEOUT_MS / 1000)} 秒无完整响应）`,
            'TIMEOUT',
          )
        }
        // 不透出可能附带 Cookie / URL / 请求正文的底层异常。
        lastError = new LlmError('豆包：读取上游对话响应失败', 'SERVER')
        continue
      }
      const frames = parseDoubaoFrames(raw)
      const tracker = new DoubaoTextTracker()
      const chunks: StreamChunk[] = []
      let streamRateLimitedError: LlmError | undefined
      for (const frame of frames) {
        /**
         * ★★ **`SSE_ACK` 里回传的 `conversation_id` 必须存下来**（2026-11-29，issue #194）。
         *
         * 报障原文：本适配器「从不解析 `SSE_ACK` 里回传的 `conversation_id`」
         * ⇒ 下一轮只能再传空串 + `need_create_conversation: true` ⇒ **又新建一个会话**
         * ⇒ 上下文永远无法跨轮复用（每轮重塞全量、反复触发网页端压缩），
         * 且用户自己的会话列表被灌满孤立会话。
         *
         * 帧形状（报障者实测）：
         * ```
         * event: SSE_ACK
         * data: {"ack_client_meta":{"conversation_id":"38000000000000004","section_id":"…"}}
         * ```
         * ⚠️ 只需 `conversation_id`：实测 `section_id` / `last_message_index` /
         * `local_conversation_id` **都可以不传**。
         *
         * ⚠️ 存在这里（而不是等 `tracker.hasAnswer`）是**刻意的**：ACK 一到就说明
         * **会话已建、消息已收**——即便本轮应答后来失败，那条 user 消息上游也已经记着，
         * 下次该发增量。等「成功」再存会让失败那轮的消息下次被重发一遍。
         */
        if (frame.event === 'SSE_ACK') {
          const ackConversationId = doubaoAckConversationIdOf(frame.data)
          if (ackConversationId !== undefined) {
            setDoubaoConversation(conversationKey, {
              conversationId: ackConversationId,
              modelKey: remote.key,
              // 记「这一轮发出去时的消息条数」——下次从这里开始裁增量。
              sentUserCount: nextSentMessageCount,
              // 记下这轮实际生效的工具契约签名：下一轮一致就不再重发整段契约。
              toolContractSignature,
            })
          }
        }
        const streamError = doubaoStreamErrorOf(frame.data)
        if (streamError !== undefined) {
          /**
           * ★★★ **上游 msg 必须留着**（issue #150 第 2 条，2026-11-23 实测）。
           *
           * 旧写法只拼 `streamError.code` ⇒ 用户看到 `豆包：上游错误 710022004`，
           * 而取证那次上游 msg 是「当前对话人数过多，请稍后再试」——
           * **正是唯一能让用户行动的那句话**。数字码对用户毫无意义。
           */
          const detail = streamError.message.length > 0 ? `：${streamError.message}` : ''
          /**
           * ⚠️⚠️ **`718013001` = 会话失效/被删**（2026-11-29，issue #194）。
           *
           * 接入会话复用后这一格**必然发生**（会话过期、用户在网页端删掉它）。
           * 处置：**删缓存 + 抛 `INVALID_REQUEST`**（不在 `DEFAULT_RETRYABLE_CODES` 里）
           * ⇒ 下一轮自动新建会话，而不是把同一个失效 id 白重发 5 次。
           */
          if (streamError.code === DOUBAO_CONVERSATION_GONE_CODE) {
            deleteDoubaoConversation(conversationKey)
            throw new LlmError(
              `豆包：会话已失效（上游 ${streamError.code}${detail}），已自动新建会话，请重试一次`,
              'INVALID_REQUEST',
            )
          }
          if (isDoubaoStreamRateLimited(streamError)) {
            streamRateLimitedError = new LlmError(
              `豆包：上游限流（${streamError.code}${detail}）`,
              'RATE_LIMIT',
              {
                status: 429,
                ...(cooldownMs > 0 ? { providerRetryAfterMs: cooldownMs } : {}),
              },
            )
            break
          }
          if (streamError.code === DOUBAO_INPUT_TOO_LONG_CODE) {
            const estimatedTokens = estimateDoubaoBodyTokens(body)
            const modelWindow = remote.contextWindow ?? DOUBAO_CONTEXT_WINDOW_FALLBACK
            const threshold = Math.min(Math.floor(modelWindow * 0.75), DOUBAO_LIKELY_CONTEXT_LIMIT_TOKENS)
            if (estimatedTokens >= threshold) {
              deleteDoubaoConversation(conversationKey)
              throw new LlmError(
                `豆包：输入约 ${Math.round(estimatedTokens / 1000)}k token，超过模型上下文窗口限制（上游 ${streamError.code}${detail}）`,
                'CONTEXT_WINDOW_EXCEEDED',
                { status: 413 },
              )
            }
          }
          throw new LlmError(`豆包：上游错误 ${streamError.code}${detail}`, 'SERVER')
        }
        for (const chunk of tracker.push(frame)) chunks.push(chunk)
      }
      if (streamRateLimitedError !== undefined) {
        lastError = streamRateLimitedError
        this.markSlotRateLimited(slot.accountId, remote.key)
        if (!retriedAfterBackoff) rateLimitedSlots.push(slot)
        continue
      }
      if (retriedAfterBackoff) {
        this.clearSlotRateLimit(slot.accountId, remote.key)
      }
      if (remote.key.startsWith('person-') && tracker.modelChoice === 'default') {
        deleteDoubaoConversation(conversationKey)
        throw new LlmError(`豆包：指定的 ${remote.key} 未生效，上游回落到了默认模型`, 'INVALID_RESPONSE')
      }
      tracker.flush(chunks)
      let visibleText = tracker.answerText
      let toolCalls: DoubaoEmulatedToolCall[] = []
      let textWasRewritten = false
      if (hasTools) {
        const parsed = parseDoubaoToolReply(tracker.answerText, tools)
        visibleText = parsed.text
        toolCalls = parsed.calls
        textWasRewritten = parsed.calls.length > 0 || parsed.rejectedCalls || parsed.text !== tracker.answerText
        if (parsed.rejectedCalls) {
          visibleText = [visibleText, '工具调用未执行：调用未在本次 DSH 工具列表中，或参数格式无效。']
            .filter((part) => part.length > 0)
            .join('\n\n')
        }
        /**
         * ★★ P1-2-2（2026-12-18）：删掉 fail-fast 之后的**残余风险观测**。
         *
         * 本回合声明了工具、模型却零调用，正文里又出现「已完成 / 已改好」这类宣示
         * ⇒ 高度疑似「声称做完但没做」（正是 IKYQ5C 那次报障的形态，只是当时用
         * 抛错回避）。这里**只打一条 warn**：不改正文、不改 `finish`、不抛错 ——
         * 判不判得住要靠人，代码的职责是让它**在日志里可见**而不是静默。
         */
        if (toolCalls.length === 0 && DOUBAO_COMPLETION_CLAIM_RE.test(visibleText)) {
          this.options.warn?.(
            `[doubao] 本回合声明了 ${tools.length} 个工具但模型零调用，正文却含完成宣示；`
            + '提示词模拟是软约束，请核实工作是否真的执行过',
          )
        }
      }
      if (hasTools && (toolCalls.length > 0 || textWasRewritten)) {
        /**
         * 工具围栏必须从可见正文中剔除；已流出的 text-delta 不能收回，
         * 故带工具的回合改用**收尾后的权威文本**重发一个 text 块（推理块仍沿用原增量）。
         */
        const filtered: StreamChunk[] = chunks.filter((chunk) => {
          if (chunk.type === 'block-start') return chunk.blockType !== 'text'
          if (chunk.type === 'text-delta') return false
          if (chunk.type === 'block-end') return chunk.block.type !== 'text'
          return true
        })
        let originalTextIndex: number | undefined
        for (const chunk of chunks) {
          if (chunk.type === 'block-start' && chunk.blockType === 'text') {
            originalTextIndex = chunk.index
            break
          }
        }
        // tracker.finish() 的 block-end 是权威覆盖：推理块照常保留，text 块下面重建。
        for (const endChunk of tracker.finish()) {
          if (endChunk.type === 'block-end' && endChunk.block.type === 'text') continue
          filtered.push(endChunk)
        }
        let nextIndex = 0
        for (const chunk of filtered) {
          if ('index' in chunk && typeof chunk.index === 'number') nextIndex = Math.max(nextIndex, chunk.index + 1)
        }
        if (visibleText.length > 0) {
          const textIndex = originalTextIndex ?? nextIndex
          filtered.push({ type: 'block-start', index: textIndex, blockType: 'text' })
          filtered.push({ type: 'text-delta', index: textIndex, text: visibleText })
          filtered.push({ type: 'block-end', index: textIndex, block: { type: 'text', text: visibleText } })
          nextIndex = Math.max(nextIndex, textIndex + 1)
        }
        for (const call of toolCalls) {
          const id = ToolCallId(call.id)
          filtered.push({ type: 'block-start', index: nextIndex, blockType: 'tool-call' })
          filtered.push({
            type: 'tool-call-delta',
            index: nextIndex,
            id,
            name: call.name,
            argumentsDelta: call.arguments,
          })
          filtered.push({
            type: 'block-end',
            index: nextIndex,
            block: { type: 'tool-call', id, name: call.name, arguments: call.arguments },
          })
          nextIndex += 1
        }
        for (const chunk of filtered) yield chunk
        yield { type: 'finish', reason: { kind: toolCalls.length > 0 ? 'tool-calls' : 'stop' } }
        return
      }
      if (tracker.hasAnswer) {
        for (const chunk of chunks) yield chunk
        for (const chunk of tracker.finish()) yield chunk
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      /**
       * ★★★ **不抛 `EMPTY_RESPONSE`**（2026-11-23 四改）。
       *
       * `EMPTY_RESPONSE` 在宿主 `DEFAULT_RETRYABLE_CODES` 里，而且本循环会先 `continue`
       * 换下一个账号 ⇒ 一次 reasoning-only 响应能触发 **账号数 × 宿主 5 次** 的重发
       *（每次都带着满满的思考正文，白烧额度）。
       *
       * ⇒ 换 `INVALID_REQUEST`（**不在**可重试集合）。语义上用它是准的：**上游返回的
       * 形状不可交付**（只有思考、没有正文），重发同一份请求不会变好。
       *
       * ⚠️ 文案必须说清「收到了思考但没有正文」，否则用户会以为是账号问题。
       */
      lastError = tracker.hasReasoning
        ? new LlmError(
          '豆包：上游只返回了思考内容、没有正文，本条不可交付（重发不会变好，请换个问法或稍后再试）',
          'INVALID_REQUEST',
        )
        : new LlmError('豆包：上游未返回正文', 'EMPTY_RESPONSE')
    }
    throw lastError ?? new LlmError('豆包：所有账号均不可用', 'SERVER')
  }

  private toCatalogEntry(model: DoubaoRemoteModel): CatalogEntry {
    // 仓内聚合倍率口径为 ` · x{n}`（x 在数字前），上游标签为 `0.65x` / `限时优惠 0.01x`，
    // 目录层在保留协议原文的同时将倍率规整为 `x0.65` / `限时优惠 · x0.01` 以便 priceFactorFromName 解析。
    const normalizedTags = model.tags
      .map((tag) => {
        const trimmed = tag.trim()
        const m = /^(.*?)\s*(\d+(?:\.\d+)?)\s*[×x]$/i.exec(trimmed)
        if (m === null) return trimmed
        const prefix = m[1]!.trim()
        const rate = `x${m[2]!}`
        return prefix.length > 0 ? `${prefix} · ${rate}` : rate
      })
    const suffix = doubaoTagSuffix(normalizedTags)
    return {
      id: model.key,
      name: model.name + (suffix === undefined ? '' : ' · ' + suffix),
      bareName: model.name,
      inputModalities: doubaoInputModalities(model.key),
      ...model.reasoning === undefined ? {} : {
        reasoning: {
          efforts: model.reasoning.efforts.map((effort) => ({
            id: effort.id as NonNullable<CatalogEntry['reasoning']>['efforts'][number]['id'],
            name: effort.name,
          })),
        },
      },
    }
  }

  private async loadCatalogEntries(): Promise<readonly CatalogEntry[]> {
    await this.refreshRemoteModels()
    return this.remoteModels.map((m) => this.toCatalogEntry(m))
  }

  private syncCatalogEntries(): readonly CatalogEntry[] {
    return this.remoteModels.map((m) => this.toCatalogEntry(m))
  }
}

/** 注册适配器。 */
export function registerDoubaoLlm(ctx: Context, options: DoubaoAdapterOptions): DoubaoAdapter {
  const adapter = new DoubaoAdapter(options)
  registerAdapterIdempotent(ctx.llm, [DOUBAO_PROVIDER], adapter)
  return adapter
}
