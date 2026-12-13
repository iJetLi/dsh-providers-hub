/**
 * DevEco Code（华为 DevEco Studio 内置模型通道）**真实端到端**探针。
 *
 * 它证明的是「这套实现拿到真实账号后能不能跑通」，而不是「纯函数算得对不对」
 * （后者在 `tests/unit/deveco*.spec.ts` 里）。六条断言对应 PR 的六条人工验收：
 *
 * | 编号 | 断言 | 为什么必须真跑 |
 * |---|---|---|
 * | ① | 长期 JWT → 新 accessToken（走 `DevecoAuth.refreshAccountCredential`） | 续期链路的**唯一**存在理由；access 只有约 30 分钟，不续期就等于每半小时掉线 |
 * | ② | 远端模型目录形状 + 暴露列表 + 兜底表对账 | 目录**已经变过一次**（二手材料是 GLM-5.1，实测已是 DeepSeek-V4.1-Flash）；兜底表不跟着变就是「冷启动给用户一个上游不认的模型」 |
 * | ③ | 真实流式对话（文本 / usage / finish / 思考通道） | 协议是自研 SSE：`id:` 行、每帧都带 usage、`[DONE]` 收尾 —— 只有真报文能验 |
 * | ④ | 会话复用（同一 adapter 连发 3 次全 200，Session-Id/Chat-Id 稳定） | 「新建会话 ≈5 次/分钟」是硬闸门，DSH 一次交互会并发发多条请求；不复用 ⇒ **空回复** |
 * | ⑤ | 并发开场（3 条并发 → 只新建 1 个上游会话，且遵守 12 s 最小间隔） | DSH 的真实形态是「主回复 + 标题 + 压缩」**同时**发起；串行通过不等于并发也通过 |
 * | ⑥ | 错误归一（本地模态闸 + 真实上游「200 藏错误」两种报文） | 上游**几乎不用 HTTP 状态码**表达业务失败；`response.ok` 在这里没有任何判断力 |
 * | ⑦ | （可选）新会话限流的归一 | `UserSessionLimitExceeded` 的 `code` 是 `"403"`，按 code 映射会被当成鉴权失败 |
 *
 * ## 闸门与凭据来源
 *
 * 只有 `DSH_DEVECO_E2E=1` 时才跑；**未设置时整个文件 `describe.skip`**（CI 不会红）。
 *
 * ⚠️ 本渠道是**免费通道**（官方口径：50 请求/分钟/账号，无月总量），没有 credits /
 * 余额 / 签到端点（`docs/agent-notes/providers-deveco.md` §7）⇒ 不像 qoder/minimax 那样需要
 * `_CONFIRM=yes`。代价是它会真实消耗上游的**新建会话额度**（≈5 次/分钟），故本探针
 * 全程复用同一会话，整轮默认只新建 2 个上游会话。
 *
 * 凭据按优先级三选一（**任何令牌都不得写进仓库文件**，见各分支注释）：
 * 1. `DSH_DEVECO_CREDENTIAL_JSON`：直接给一段 JSON（其它 provider 的探针同款逃生口）；
 * 2. `DSH_DEVECO_CREDENTIAL_FILE`：指向**仓库外**的 JSON 文件，形状兼容
 *    「探针落盘的 `{accessToken,jwtToken,…}`」与「DSH 凭据的 `{access_token,jwt,…}`」；
 * 3. 否则读 DSH 自己的凭据库 `~/.dsh/.credentials.yaml` 里的 `DEVECO_ACCOUNT*`
 *    （与 `qoder-credential.ts` 等 10 份探针同一来源；需要先在 Jet Hub 面板登录过）。
 *
 * 跑法：
 * ```
 * # 上游约定（凭据已在 DSH 凭据库里）
 * pnpm test:e2e:deveco
 *
 * # 本机未在面板登录过、凭据在仓库外一个 JSON 里
 * npx cross-env DSH_DEVECO_E2E=1 DSH_DEVECO_CREDENTIAL_FILE=D:\path\to\deveco-auth.json \
 *   npx vitest run --config vitest.e2e.config.ts tests/e2e/deveco-chat-probe.e2e.spec.ts
 *
 * # 额外跑一次「新会话限流」探针（会故意烧掉本轮的新会话额度）
 * npx cross-env DSH_DEVECO_E2E=1 DSH_DEVECO_E2E_RATELIMIT=1 … 同上
 * ```
 *
 * ⚠️ **两轮连跑需间隔 ≥60 s**：带 `DSH_DEVECO_E2E_RATELIMIT=1` 的那一轮会把新建会话
 * 额度打满，残留窗口会让紧接着的下一轮在 ③ 被整组跳过（①② 仍照常断言）。
 * 跳过时日志会明确写出原因，那不是失败；等够间隔再跑即可得到完整结果。
 *
 * ## ⚠️ 三条会让本探针「假绿」或「假红」的坑
 *
 * 1. **200 藏错误**：限流 / 未知模型 / 多模态不匹配全是 `HTTP 200` + 流内 `error` 帧
 *    （`docs/agent-notes/providers-deveco.md` §3 与 §6）。所以下面**没有一处**用 `response.ok` 当判据。
 * 2. **每帧都带 usage**：上游每帧都回 `usage`（非标准）⇒ 适配器只取末帧；断言写的是
 *    「usage 只出现一次」（`chunkTypes.usage === 1`），不是「至少一次」。
 * 3. **思考吃预算**：`thinking:{type:'enabled'}` 时思考也计入 `completion_tokens`，
 *    预算太小时会出现 `finish=length` + 正文空 ⇒ 这里的 `maxTokens` 都远高于
 *    `DEVECO_MIN_THINKING_MAX_TOKENS`，避免把「预算不足」误报成协议错。
 *
 * ## 目录断言为什么写死模型 id
 *
 * 兜底表（`src/deveco-product.ts`）是**实测目录的逐字快照**，目录一变兜底表就该跟着变。
 * 本探针就是那个报警器：上游改了模型/窗口/模态时它会红，提示同步兜底表
 * （而不是让用户冷启动时看到一个上游已经不认的模型）。只想验证协议是否还活着时，
 * 改 `DSH_DEVECO_MODEL_DEEPSEEK` / `DSH_DEVECO_MODEL_TEXT_ONLY` 两个环境变量即可
 * 换被测模型，但 ② 里「兜底表逐条对账」那段仍然按 `DEVECO_FALLBACK_MODELS` 判 ——
 * 那是刻意的：兜底表本来就是给人看、给人改的。
 */
import { readFileSync } from 'node:fs'

import { Context } from '@deepseek-ai/cordis'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { DevecoAdapter, classifyDevecoFailureCode } from '../../src/deveco-adapter.js'
import { DevecoAuth } from '../../src/deveco-auth.js'
import { DEVECO, DEVECO_FALLBACK_MODELS } from '../../src/deveco-product.js'
import {
  buildDevecoCredential,
  credentialExpiresAtMs,
  devecoAuthHeaders,
  devecoChatUrl,
  devecoErrorStatus,
  devecoExposedModels,
  devecoHeaders,
  devecoJwtCheckHeaders,
  devecoJwtCheckUrl,
  devecoMessageId,
  devecoModelConfigUrl,
  devecoReasoningEffortsOf,
  isDevecoAuthError,
  isDevecoCredentialRefreshable,
  normalizeDevecoError,
  parseDevecoCatalog,
  parseDevecoCredential,
  type DevecoCredential,
} from '../../src/deveco.js'
import { CREDENTIALS_PATH, extractYamlScalar, readCredentialsFile } from './workbuddy-credential.js'

/** 闸门：真实调用上游，未设置时整个文件 skip。 */
const RUN = process.env.DSH_DEVECO_E2E === '1'
/** 可选：额外跑「新会话限流」探针（会故意烧掉本轮的新会话额度）。 */
const RATE_LIMIT_RUN = RUN && process.env.DSH_DEVECO_E2E_RATELIMIT === '1'
const suite = RUN ? describe : describe.skip

/** 被测模型（实测暴露列表；可用环境变量覆盖以便上游改名时快速重跑）。 */
const MODEL_DEEPSEEK = process.env.DSH_DEVECO_MODEL_DEEPSEEK ?? 'DeepSeek-V4.1-Flash-1017'
const MODEL_TEXT_ONLY = process.env.DSH_DEVECO_MODEL_TEXT_ONLY ?? 'GLM-5.3'

/**
 * DSH 会话 id（传进 `GenerateOptions.sessionId`）。
 *
 * ⚠️ 全文件**共用一个**：上游按「新建 Session-Id 的次数」限流（≈5 次/分钟），
 * 每换一个 id 就烧掉一次新会话额度。本探针默认只在两个地方新建会话：
 * 这个 DSH 会话（适配器侧，③④）与 ⑤ 的并发会话（另一个 DSH id）。
 * ⑥ 的原始协议探针**复用 ④ 录到的主会话**，不额外新建。
 *
 * 每轮收尾会打印本轮**实际**使用的上游会话数（`本轮共使用 N 个上游会话`）——
 * 以那个实测数为准，不要凭这里的描述下结论；数字变大说明有用例在多建会话。
 *
 * ⚠️⚠️ **两轮连跑需间隔 ≥60 s**（2026-12-13 两次真机实测后定为硬约束）。
 *
 * 闸门是**按账号、按时间窗**算的。上一轮（尤其是带 `DSH_DEVECO_E2E_RATELIMIT=1`
 * 的那一轮，⑦ 会故意把额度打满）在窗口内打满后，窗口还没翻页时再跑一轮，
 * **任何**新建上游会话的请求都会被限流报文顶替 —— 不限于某一条用例。实测过
 * 同一个原因的两种偶然形态：间隔 ≈7 s 时 ③④ 绿、只有 ⑥ 红；间隔 ≈20 s 时
 * ③④ 直接抛 `QUOTA_EXCEEDED`。前者曾让人误以为「串扰只影响 ⑥」。
 *
 * ⇒ 本文件的处理：由 **③**（本轮第一个新建上游会话的请求）统一识别残留窗口；
 * 命中则 ③④⑤⑥⑦ 整组跳过、原因只在本轮开头打印一次，①② 照常断言
 * （判据与口径见 ③ 内的说明）。**脚本里不写固定 `sleep`** —— 等待由运行者负责，
 * 这里只把约束写明。
 */
const SESSION = 'deveco-e2e-session'

/** HTTP 请求超时（毫秒）：单条推理最坏 60 s 首帧 + 思考时间，给足 3 分钟。 */
const LIVE_TIMEOUT_MS = 180_000

// ── 凭据来源 ────────────────────────────────────────────────────────────

/**
 * 把「探针落盘形状」或「DSH 凭据形状」的 JSON 归一成 `DevecoCredential`。
 *
 * ⚠️ **刻意丢弃 `expires_at`**：它是本地记账值（按 `now + 30 分钟` 写的），带上它会让
 * `DevecoAuth` 的「剩余寿命 > 10 分钟就不刷」短路命中 —— 那样 ① 就退化成「什么也没测」。
 * 本探针要的正是「强制走一次真实续期」。
 */
function credentialFromJson(raw: unknown, source: string): DevecoCredential {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(`${source} 应为 JSON 对象`)
  }
  const record = raw as Record<string, unknown>
  // 已经是 DSH 凭据形状（`access_token`）⇒ 直接按仓库的解析器校验。
  const direct = parseDevecoCredential(JSON.stringify(record))
  if (direct !== undefined) return direct
  const built = buildDevecoCredential({
    accessToken: record.accessToken ?? record.access_token,
    jwt: record.jwtToken ?? record.jwt,
    refreshToken: record.refreshToken,
    userId: record.userId ?? record.user_id,
    userName: record.name ?? record.user_name,
    realName: record.realName ?? record.real_name,
    siteId: record.siteId ?? record.site_id ?? '1',
  })
  if (built === undefined) {
    throw new Error(
      `${source} 缺少 accessToken（或 access_token）。请确认文件来自一次成功的登录/续期。`,
    )
  }
  return built
}

/**
 * 读种子凭据：环境变量 JSON → 环境变量文件 → DSH 凭据库 → `undefined`。
 *
 * ⚠️ 令牌**只从环境变量/仓库外文件/DSH 凭据库**读，绝不落进仓库内的任何文件；
 * 本文件里出现的只有字段名与错误提示，没有也不允许有任何真实令牌。
 */
function loadSeedCredential(): DevecoCredential | undefined {
  const inline = process.env.DSH_DEVECO_CREDENTIAL_JSON
  if (inline !== undefined && inline.trim().length > 0) {
    return credentialFromJson(JSON.parse(inline), 'DSH_DEVECO_CREDENTIAL_JSON')
  }
  const file = process.env.DSH_DEVECO_CREDENTIAL_FILE
  if (file !== undefined && file.trim().length > 0) {
    return credentialFromJson(JSON.parse(readFileSync(file, 'utf8')), `凭据文件 ${file}`)
  }
  try {
    const text = readCredentialsFile(CREDENTIALS_PATH)
    const ref = process.env.DSH_DEVECO_ACCOUNT_REF ?? DEVECO.defaultCredentialRef
    return parseDevecoCredential(extractYamlScalar(text, ref))
  } catch {
    // 凭据库不存在/解析失败 ⇒ 交给 ① 的断言给可操作提示（不在读盘处抛 ENOENT）。
    return undefined
  }
}

// ── 内存凭据库（`DevecoAuth` 的唯一外部依赖） ────────────────────────────

/**
 * `ctx.credentials` 的内存替身（与 `tests/unit/deveco-auth.spec.ts` 的替身同形）。
 *
 * 之所以不写真实凭据库：本探针的目的是**验证协议与代码路径**，不是验证 YAML
 * writer；真实落盘格式由 `tests/unit/deveco-auth.spec.ts` 与宿主自己的用例守护。
 */
class E2eCredentialStore {
  private readonly values = new Map<string, string>()

  async resolve(ref: string): Promise<{ value: string, source: string } | undefined> {
    const value = this.values.get(ref)
    return value === undefined ? undefined : { value, source: 'e2e' }
  }

  async describe(ref: string): Promise<{ configured: boolean, source?: string, writable: boolean }> {
    const configured = this.values.has(ref)
    return { configured, ...configured ? { source: 'e2e' } : {}, writable: true }
  }

  async set(ref: string, value: string): Promise<void> {
    this.values.set(ref, value)
  }

  async unset(ref: string): Promise<void> {
    this.values.delete(ref)
  }

  /** 读原始字符串（本文件专用：落盘后的凭据再解析一次）。 */
  raw(ref: string): string | undefined {
    return this.values.get(ref)
  }
}

// ── 真实适配器 ──────────────────────────────────────────────────────────

/** 单条流的结果（断言用；`*Count` 是**帧数**，不是字符数）。 */
interface StreamOutcome {
  text: string
  reasoning: string
  finish?: string
  usage?: { inputTokens?: number, outputTokens?: number, cacheReadTokens?: number }
  textDeltaCount: number
  reasoningDeltaCount: number
  /** `usage` / `finish` 帧各出现了几次（上游每帧带 usage ⇒ 必须只发一次）。 */
  usageCount: number
  finishCount: number
  /** `block-end` 里 text 块的权威文本（宿主以它覆盖增量）。 */
  blockText: string
}

function userMessage(text: string): { role: 'user', content: Array<{ type: 'text', text: string }> } {
  return { role: 'user', content: [{ type: 'text', text }] }
}

/**
 * 真实 `DevecoAdapter`（**网络是真的**）。
 *
 * ⚠️ 三个注入点缺一不可：
 * - `resolveCredential`：返回续期后的凭据（适配器不直接读 ctx.credentials）；
 * - `fetchRemoteCatalog`：目录请求必须带超时，桌面版到外部域名的 fetch 可能永不 settle；
 * - `readImage`：带图用例需要它，否则适配器会以 `UNSUPPORTED_CONTENT` 报「缺附件服务」。
 */
function liveAdapter(credential: DevecoCredential): DevecoAdapter {
  return new DevecoAdapter({
    resolveCredential: async () => credential,
    fetchRemoteCatalog: (accessToken: string, signal?: AbortSignal) =>
      fetch(devecoModelConfigUrl(DEVECO), {
        headers: devecoAuthHeaders({ access_token: accessToken }),
        signal: signal ?? AbortSignal.timeout(10_000),
      }),
    readImage: async () => ({
      // 1×1 透明 PNG（只为触发「多模态闸」，内容不影响断言语义）。
      data: Uint8Array.from(Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
        'base64',
      )),
      mediaType: 'image/png',
    }),
    product: DEVECO,
  })
}

/**
 * `runStream` 的进度探针：调用方据此判断「抛错之前流有没有真的产出过内容」。
 *
 * 只在 ③ 的「残留限流窗口」判定里用到 —— 流抛错时 `runStream` 不返回任何结果，
 * 「是否出过正文」这个事实只能由循环里的探针带出来。
 */
interface StreamProgress {
  /** 是否收到过正文增量、思考增量或收尾帧（任一即算「已产出」）。 */
  produced: boolean
}

/**
 * 抽干一条流并归类各 chunk（任何 `LlmError` 原样抛给用例断言）。
 *
 * @param progress 可选的进度探针；流在抛错前是否产出过内容会写进它的 `produced`。
 */
async function runStream(
  adapter: DevecoAdapter,
  options: Record<string, unknown>,
  progress?: StreamProgress,
): Promise<StreamOutcome> {
  let text = ''
  let reasoning = ''
  let finish: string | undefined
  let usage: StreamOutcome['usage']
  let blockText = ''
  let textDeltaCount = 0
  let reasoningDeltaCount = 0
  let usageCount = 0
  let finishCount = 0
  for await (const chunk of adapter.stream(options as never)) {
    switch (chunk.type) {
      case 'text-delta':
        textDeltaCount += 1
        text += chunk.text
        break
      case 'reasoning-delta':
        reasoningDeltaCount += 1
        reasoning += chunk.text
        break
      case 'usage':
        usageCount += 1
        usage = chunk.usage as StreamOutcome['usage']
        break
      case 'finish':
        finishCount += 1
        finish = chunk.reason.kind
        break
      case 'block-end':
        if (chunk.block.type === 'text') blockText = chunk.block.text
        break
      default:
        break
    }
    // ⚠️ 只认「模型真的说了话」或「正常收尾」这两类帧作为「已产出」：`usage` 帧
    //    上游每帧都带（含错误帧之后），拿它当判据会把限流失败误判成「出过内容」。
    if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta' || chunk.type === 'finish') {
      if (progress !== undefined) progress.produced = true
    }
  }
  return {
    text,
    reasoning,
    ...finish === undefined ? {} : { finish },
    ...usage === undefined ? {} : { usage },
    textDeltaCount,
    reasoningDeltaCount,
    usageCount,
    finishCount,
    blockText,
  }
}

/** 抽干一条流并取出抛出的错误（异常用例：断言 `code` / `message`）。 */
async function failureOf(stream: AsyncIterable<unknown>): Promise<{ code?: string, message: string }> {
  try {
    for await (const _chunk of stream) {
      // 故意抽干：要的是它抛错，不是第一个 chunk。
    }
  } catch (error) {
    const shaped = error as { code?: string, failure?: { code?: string }, message?: string }
    return { code: shaped.code ?? shaped.failure?.code, message: shaped.message ?? String(error) }
  }
  throw new Error('期望流以错误结束，但它正常收尾了（这类「静默成功」正是本用例要防的）')
}

/** 一条 chat 请求的非敏感录制（**绝不录 Authorization**）。 */
interface ChatWire {
  status: number
  sessionId?: string
  chatId?: string
  requestId?: string
}

/**
 * 临时包一层 `globalThis.fetch`，录下 chat 请求的**状态码与三个 ID 头**。
 *
 * 适配器内部用的是全局 `fetch`（不是注入的 fetcher），所以这里只能包全局；
 * `finally` 里必须还原，否则会污染后续用例与其它 spec。
 */
function captureChatWires(): { wires: ChatWire[], restore: () => void } {
  const wires: ChatWire[] = []
  const original = globalThis.fetch
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const response = await original(input as never, init)
    if (String(input).includes('/chat/completions')) {
      const headers = (init?.headers ?? {}) as Record<string, string>
      wires.push({
        status: response.status,
        ...headers['Session-Id'] === undefined ? {} : { sessionId: headers['Session-Id'] },
        ...headers['Chat-Id'] === undefined ? {} : { chatId: headers['Chat-Id'] },
        ...headers['x-deveco-request'] === undefined ? {} : { requestId: headers['x-deveco-request'] },
      })
    }
    return response
  }) as typeof fetch
  return { wires, restore: () => { globalThis.fetch = original } }
}

// ── 整轮「新建了几个上游会话」的记账（只统计，不参与任何断言） ──────────────

/**
 * 本轮所有 chat 请求用过的 `Session-Id`（去重后即「新建的上游会话数」）。
 *
 * ## 为什么要数它
 *
 * 「新建会话 ≈5 次/分钟」是本渠道最紧的闸门，而探针之间共享同一个额度窗口。
 * 这个数字是「本探针一轮烧多少额度」的唯一客观依据 —— 它变大就说明有用例在
 * 多建会话，应当被看见。只记会话 id（不是凭据），且只在收尾打印一次。
 *
 * ⚠️ 这里**不做**上限断言：⑦ 会故意打满，数量随它变化；把上限写死会让「加一条
 * 合理用例」变成假红。它的角色是**如实报告**，由人对照文件头的说明来判断。
 */
const sessionIdsSeen = new Set<string>()

/**
 * 贯穿整轮地记下 chat 请求的 `Session-Id`。
 *
 * 与上面 `captureChatWires` 的区别：那个是**用例内临时**包裹（要还原）；这个在
 * `beforeAll` 包一次、`afterAll` 还原。两者叠加不冲突（临时的包在它上面）。
 */
function trackSessionIds(): () => void {
  const original = globalThis.fetch
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    if (String(input).includes('/chat/completions')) {
      const headers = (init?.headers ?? {}) as Record<string, string>
      if (typeof headers['Session-Id'] === 'string') sessionIdsSeen.add(headers['Session-Id'])
    }
    return await original(input as never, init)
  }) as typeof fetch
  return () => { globalThis.fetch = original }
}

// ── 原始协议探针（绕过适配器，专门用来打上游错误帧） ────────────────────

/** 一次原始 chat 请求的观测结果。 */
interface RawChatOutcome {
  http: number
  contentType: string | null
  frames: string[]
  /** 第一个「看起来是错误」的帧（解析后的 JSON；没有则 `undefined`）。 */
  errorPayload?: unknown
}

/**
 * 直接按协议打一次 chat（**不经过适配器的前置校验**）。
 *
 * 为什么需要绕过适配器：适配器会**提前**挡掉两类请求（未知模型、非多模态模型带图），
 * 而这恰恰意味着「上游真实错误报文」永远不会到达归一化函数 —— 而 PR 验收要的正是
 * 「真实报文被归一成什么」。这里用**同一个** raw 会话（只新建 1 个上游会话）打两次，
 * 拿到的 error 帧再交给 `normalizeDevecoError` / `devecoErrorStatus` /
 * `classifyDevecoFailureCode` 这三个**生产函数**判定。
 */
async function rawChat(
  credential: DevecoCredential,
  ids: { sessionId: string, chatId: string },
  body: Record<string, unknown>,
): Promise<RawChatOutcome> {
  const response = await fetch(devecoChatUrl(DEVECO), {
    method: 'POST',
    headers: devecoHeaders(credential, {
      sessionId: ids.sessionId,
      chatId: ids.chatId,
      messageId: devecoMessageId(),
    }, DEVECO),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(LIVE_TIMEOUT_MS),
  })
  const text = await response.text()
  const frames = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice('data:'.length).trim())
    .filter((frame) => frame.length > 0)
  let errorPayload: unknown
  for (const frame of frames) {
    if (frame === '[DONE]') continue
    let data: unknown
    try {
      data = JSON.parse(frame) as unknown
    } catch {
      continue
    }
    if (typeof data !== 'object' || data === null) continue
    const record = data as Record<string, unknown>
    // 两种壳都认（见 `devecoFrameError` 的注释）：`{error:{…}}` 与裸错误对象。
    if (record.error !== undefined || record.type !== undefined || record.code !== undefined) {
      errorPayload = data
      break
    }
  }
  return {
    http: response.status,
    contentType: response.headers.get('content-type'),
    frames,
    ...errorPayload === undefined ? {} : { errorPayload },
  }
}

// ── 用例 ────────────────────────────────────────────────────────────────

suite('DevEco Code 真实端到端探针（华为内置模型通道，会消耗上游配额）', () => {
  let stopTrackingSessionIds: () => void = () => {}
  let ratelimitProbeRan = false
  beforeAll(() => { stopTrackingSessionIds = trackSessionIds() })
  afterAll(() => {
    stopTrackingSessionIds()
    /**
     * ⚠️ 括号里写的是 ⑦ **是否真的跑了**，不是「开关有没有开」。
     * 残留窗口下 ⑦ 会被统一跳过、根本没打满；此时若按开关打印「含 ⑦ 故意打满」，
     * 就是一句与事实相反的陈述（2026-12-13 连跑实测时发现并改正）。
     */
    const scope = !RATE_LIMIT_RUN ? '不含 ⑦'
      : ratelimitProbeRan ? '含 ⑦ 故意打满' : '⑦ 已开启但因残留限流窗口被跳过'
    // eslint-disable-next-line no-console
    console.log(
      `[deveco] 本轮共使用 ${sessionIdsSeen.size} 个上游会话（${scope}）。`
      + '新建会话闸门 ≈5 次/分钟，两轮连跑请间隔 ≥60 s。',
    )
  })

  /** ① 的产物：续期后的凭据（②~⑦ 全部依赖它）。 */
  let refreshed: DevecoCredential | undefined
  /** 单实例复用：让 ③④ 落在**同一个**上游会话里（撞限流闸门的主因就是每请求新会话）。 */
  let adapter: DevecoAdapter | undefined
  /** ④ 观察到的主会话 id（⑤ 用它证明「换了 DSH 会话 ⇒ 才换上游会话」）。 */
  let mainSessionId: string | undefined
  /**
   * ④ 那次调用的**完整**上游会话（`Session-Id` + `Chat-Id`）。
   *
   * ⚠️ ⑥ 的原始协议探针**复用它**，而不是自己 `devecoSessionId()` 新建一个。
   * 起因是一次真机实测（2026-12-12 20:31）：把本文件连跑第二遍时，⑥ 拿到的是
   * `UserSessionLimitExceeded` 而不是预期的多模态错误 —— 因为本轮「新建会话」额度
   * 已被前几轮烧光，而 ⑥ 自己又要新建一个会话。**新建会话是稀缺资源**，
   * 一个只读探针不该为它多烧一次；复用主会话既省额度，也让 ⑥ 与 ③④ 走同一条真实路径。
   */
  let mainIds: { sessionId: string, chatId: string } | undefined
  /**
   * 「本轮一开始就处于上一轮残留的新建会话限流窗口」的统一原因（`undefined` = 未命中）。
   *
   * ## 为什么需要它（2026-12-12 两次真机实测）
   *
   * 上游的「新建会话 ≈5 次/分钟」闸门是**按账号、按时间窗**算的。上一轮（尤其是
   * 带 `DSH_DEVECO_E2E_RATELIMIT=1` 的那一轮，⑦ 会故意把额度打满）在窗口内打满后，
   * 窗口还没翻页时再跑一轮，**任何**新建上游会话的请求都会被限流报文顶替 ——
   * 不限于某一条用例。实测过两种表现，是同一个原因的两种偶然形态：
   *
   * | 两轮间隔 | 表现 |
   * |---|---|
   * | ≈7 s（额度恰好还够 ③④ 建会话） | ③④ 绿、只有 ⑥ 红 |
   * | ≈20 s | ③④ 直接抛 `QUOTA_EXCEEDED`，⑥ 因 ④ 没录到会话而跳过 |
   *
   * ⚠️ 第一种形态曾让人误以为「串扰只影响 ⑥」—— 那是额度刚好差一点的偶然，
   * 不是 ⑥ 有什么特殊性。
   *
   * ## 口径：与「缺凭据 ⇒ skip」完全一致
   *
   * 命中后 ③④⑤⑥⑦ 逐条 `ctx.skip()`，**原因只在本轮开头打印一次**（由第一个
   * 命中者写入本变量并打印，其余用例读到后静默跳过）。①② 不新建上游会话
   * （续期 / 目录），**照常断言**，不受影响。
   *
   * ⚠️ 判据刻意收得很窄（见 ③ 里的判定）：只有「本轮第一个新建上游会话的请求、
   * 在产出任何正文之前」被限流才算。其它任何错误（鉴权 / 400 / 网络 / 超时 /
   * 空回复）一律照常失败 —— 限流窗口不该成为真回归的挡箭牌。
   */
  let residualLimitNotice: string | undefined

  /** 判定「残留限流窗口」时用的统一原因（每轮只打印一次）。 */
  const RESIDUAL_LIMIT_REASON
    = '上一轮残留的新建会话限流窗口未恢复，请间隔 ≥60 s 后重跑。'

  /**
   * 若本轮已判定处于残留限流窗口 ⇒ 跳过当前用例。
   *
   * @returns `true` 表示已调用 `ctx.skip()`，调用方必须**立即 `return`**。
   */
  function skipIfResidualLimit(ctx: { skip(): void }, label: string): boolean {
    if (residualLimitNotice === undefined) return false
    // 原因已在第一个命中处打印过一次，这里不再重复（逐条重复会把日志刷满）。
    // eslint-disable-next-line no-console
    console.log(`[deveco] ${label} 处于残留限流窗口，跳过（原因见本轮开头）`)
    ctx.skip()
    return true
  }

  it('① 凭据续期：长期 JWT → 新 accessToken（仓库真实代码路径）并自检', async () => {
    const seed = loadSeedCredential()
    expect(
      seed,
      '未找到 DevEco 凭据。请设置 DSH_DEVECO_CREDENTIAL_FILE（指向仓库外的登录/续期 JSON）、'
      + 'DSH_DEVECO_CREDENTIAL_JSON，或先在 Jet Hub 的 DevEco Code 面板登录一次。',
    ).toBeDefined()
    expect(
      isDevecoCredentialRefreshable(seed),
      '凭据里没有长期 jwtToken ⇒ 无法续期（本家 refreshToken 实测恒为空串，续期只靠 JWT）。'
      + '请在面板重新登录。',
    ).toBe(true)

    // 走**生产代码路径**：内存凭据库 → DevecoAuth（单飞闸门 → renewAccountInner →
    // jwToken/check refresh:true → 落盘）。
    const store = new E2eCredentialStore()
    const cordisCtx = new Context()
    cordisCtx.provide('credentials', store as never)
    const auth = new DevecoAuth(cordisCtx)
    const ref = DEVECO.defaultCredentialRef
    await store.set(ref, JSON.stringify(seed))
    const startedAt = Date.now()
    await auth.refreshAccountCredential(ref)
    const renewed = parseDevecoCredential(store.raw(ref))
    auth.stop()

    expect(renewed, '续期没有落盘（凭据仍是旧的或已损坏）').toBeDefined()
    expect(renewed!.access_token.length).toBeGreaterThan(0)
    // 实测：同一 JWT 连刷两次会得到两个不同的 access（旧 access 不会被撤销）。
    expect(renewed!.access_token, 'accessToken 没变 ⇒ 续期请求没真正发生').not.toBe(seed!.access_token)
    expect(renewed!.jwt, '续期不得丢掉长期 JWT').toBe(seed!.jwt)
    expect(credentialExpiresAtMs(renewed), '过期的 access 等于没续').toBeGreaterThan(Date.now())

    // 自检 A：`jwToken/check` + `refresh:false`（同一个 JWT 仍然有效，且能换出 access）。
    const selfCheck = await fetch(devecoJwtCheckUrl(DEVECO), {
      method: 'GET',
      headers: devecoJwtCheckHeaders(renewed!.jwt!, { refresh: false, product: DEVECO }),
      signal: AbortSignal.timeout(20_000),
    })
    expect(selfCheck.status).toBe(200)
    const selfCheckJson = await selfCheck.json() as {
      status?: unknown,
      userInfo?: { accessToken?: unknown },
    }
    expect(selfCheckJson.status, 'jwToken/check 的 status 不为 true ⇒ JWT 不被接受').toBe(true)
    expect(
      typeof selfCheckJson.userInfo?.accessToken === 'string'
      && selfCheckJson.userInfo.accessToken.length > 0,
      'jwToken/check 没有回 accessToken',
    ).toBe(true)

    // 自检 B：新 accessToken **真的**能打鉴权端点（目录 200）。只验 JWT 不够：
    // 上游对「access 是空壳」的响应形态很含糊，只有带 Bearer 打一次才算数。
    const catalogResponse = await fetch(devecoModelConfigUrl(DEVECO), {
      headers: devecoAuthHeaders(renewed!),
      signal: AbortSignal.timeout(20_000),
    })
    expect(catalogResponse.status, '新 accessToken 打目录不是 200 ⇒ 这个 access 不可用').toBe(200)
    const parsed = parseDevecoCatalog(await catalogResponse.json())
    expect(parsed, '目录响应形状不对（续期成功但鉴权没生效？）').toBeDefined()
    expect(parsed!.models.length).toBeGreaterThan(0)

    refreshed = renewed
    // eslint-disable-next-line no-console
    console.log(
      `[deveco] ① 续期：${Date.now() - startedAt} ms，access 换新=${renewed!.access_token !== seed!.access_token}，`
      + `目录 version=${parsed!.version ?? '未知'}，模型数=${parsed!.models.length}`,
    )
  }, LIVE_TIMEOUT_MS)

  it('② 模型目录：远端形状 / 暴露列表 / 与兜底表逐条对账', async (ctx) => {
    if (refreshed === undefined) {
      // eslint-disable-next-line no-console
      console.log('[deveco] ① 未成功，跳过 ②')
      ctx.skip()
      return
    }
    // 仓库代码路径之一：`DevecoAuth.fetchModels()`（内部做了 blacklist 过滤，
    // 且任何失败都返回 []）。它必须与下面手工解析出的暴露列表**同源同结果**。
    const store = new E2eCredentialStore()
    const cordisCtx = new Context()
    cordisCtx.provide('credentials', store as never)
    const auth = new DevecoAuth(cordisCtx)
    await store.set(DEVECO.defaultCredentialRef, JSON.stringify(refreshed))
    const remote = await auth.fetchModels()
    auth.stop()

    const response = await fetch(devecoModelConfigUrl(DEVECO), {
      headers: devecoAuthHeaders(refreshed),
      signal: AbortSignal.timeout(20_000),
    })
    expect(response.status).toBe(200)
    const catalog = parseDevecoCatalog(await response.json())
    expect(catalog, '目录解析失败（`body.inner_models[].model_configs[]` 形状变了？）').toBeDefined()
    const exposed = devecoExposedModels(catalog!)
    const exposedIds = exposed.map((model) => model.id)

    expect(typeof catalog!.version, '目录 version 不是数字').toBe('number')
    expect(exposedIds.length, '暴露列表为空 ⇒ 冷启动只能靠兜底表，而兜底表也会被判定为空').toBeGreaterThan(0)

    // 兜底表 = 实测目录的**逐字快照**。目录变 ⇒ 兜底表必须跟着变（见模块头注释）。
    for (const fallback of DEVECO_FALLBACK_MODELS) {
      const model = exposed.find((candidate) => candidate.id === fallback.id)
      expect(
        model,
        `目录里没有兜底表声明的模型 ${fallback.id} —— 上游目录变了，`
        + '请同步更新 src/deveco-product.ts 的 DEVECO_FALLBACK_MODELS（本探针就是这个报警器）',
      ).toBeDefined()
      expect(model!.contextWindow, `${fallback.id} 的 context_window 与兜底表不一致`)
        .toBe(fallback.contextWindow)
      expect(model!.maxOutputTokens, `${fallback.id} 的 output 与兜底表不一致`)
        .toBe(fallback.maxTokens)
      expect(model!.thinking, `${fallback.id} 的 thinking_mode 与兜底表不一致`)
        .toBe(fallback.thinking)
    }

    // 暴露列表 = 目录全部 − blacklist：两条路径必须给出**同一份**列表。
    expect([...remote.map((model) => model.id)].sort(), 'fetchModels() 与 devecoExposedModels() 结果不一致')
      .toEqual([...exposedIds].sort())
    for (const blocked of catalog!.blacklist) {
      expect(exposedIds, `blacklist 里的 ${blocked} 不应该出现在暴露列表`).not.toContain(blocked)
    }

    // 模态必须来自目录（多模态闸与「图发不发得出去」都以它为准）：
    // 【实测】DeepSeek 声明 text,image,video（data URL 图片能收），GLM-5.3 只有 text
    //（带图会被上游整条请求拒掉 ⇒ 适配器必须前置拦）。
    const multimodal = exposed.find((model) => model.id === MODEL_DEEPSEEK)
    expect(multimodal?.inputModalities, `${MODEL_DEEPSEEK} 的目录声明里没有 image ⇒ 多模态分支失去依据`)
      .toContain('image')
    const textOnly = exposed.find((model) => model.id === MODEL_TEXT_ONLY)
    expect(textOnly?.inputModalities, `${MODEL_TEXT_ONLY} 应当是纯文本模型`).toEqual(['text'])
    // 思考档位 = 目录声明 ∩ 合法枚举（`off` 不在其中）。
    expect(devecoReasoningEffortsOf(textOnly), '思考档位与实测（low/high/max）不一致')
      .toEqual(['low', 'high', 'max'])

    // eslint-disable-next-line no-console
    console.log(
      `[deveco] ② 目录 version=${catalog!.version}，全部=[${catalog!.models.map((m) => m.id).join(', ')}]，`
      + `blacklist=[${catalog!.blacklist.join(', ')}]，暴露=[${exposedIds.join(', ')}]`,
    )
  }, LIVE_TIMEOUT_MS)

  it('③ 真实流式对话：非空增量 + 正文 + usage + finish，思考走独立通道', async (ctx) => {
    if (refreshed === undefined) {
      // eslint-disable-next-line no-console
      console.log('[deveco] ① 未成功，跳过 ③')
      ctx.skip()
      return
    }
    if (skipIfResidualLimit(ctx, '③')) return
    adapter = liveAdapter(refreshed)
    const startedAt = Date.now()
    /**
     * ⚠️ 本用例同时是「残留限流窗口」的**前置探测点**，因为它是本轮**第一个新建
     * 上游会话**的请求（①② 只做续期与目录，不建会话）。
     *
     * 判据必须同时满足三条，缺一不判（宁可让它照常失败，也不把真回归跳掉）：
     * 1. 抛出的错误码是 `QUOTA_EXCEEDED`。在适配器路径上它**只可能**来自
     *    `type === 'UserSessionLimitExceeded'` —— `classifyDevecoFailureCode` 里
     *    返回 `QUOTA_EXCEEDED` 的分支只有这一条（`LlmError` 本身不带归一化后的
     *    `type`，所以这里用错误码，等价性由那份唯一的映射表保证）；
     * 2. **在产出任何正文之前**就失败。已经出过正文再报错，说明会话其实建成功过，
     *    那是中途故障或别的问题，与「窗口残留」无关；
     * 3. 本轮此前没有判定过（原因只打印一次）。
     *
     * ⚠️ 探测若**成功**建了会话，那个会话由适配器缓存在 `SESSION` 这个键下，
     * ④ 会直接复用它 —— 不额外占一个新会话额度。
     */
    let out: StreamOutcome
    /** 进度探针：流在抛错前有没有真的产出过内容（见 `StreamProgress`）。 */
    const progress: StreamProgress = { produced: false }
    try {
      out = await runStream(adapter, {
        provider: DEVECO.id,
        model: MODEL_DEEPSEEK,
        messages: [userMessage('只回复两个字：你好')],
        // ⚠️ 远高于 DEVECO_MIN_THINKING_MAX_TOKENS（512）：思考计入 completion_tokens，
        // 预算太小会复现「finish=length + 正文空」，那是预算问题不是协议问题。
        maxTokens: 2_048,
        sessionId: SESSION,
      }, progress)
    } catch (error) {
      const shaped = error as { code?: unknown, message?: string }
      if (!progress.produced && shaped.code === 'QUOTA_EXCEEDED' && residualLimitNotice === undefined) {
        residualLimitNotice = RESIDUAL_LIMIT_REASON
        // eslint-disable-next-line no-console
        console.log(
          `[deveco] 本轮处于残留限流窗口：${RESIDUAL_LIMIT_REASON}`
          + `（上游原文：${shaped.message ?? String(error)}；③④⑤⑥⑦ 将跳过，①② 照常断言）`,
        )
        ctx.skip()
        return
      }
      // 其它任何错误（鉴权 / 400 / 网络 / 超时 …）原样抛出：它们不是窗口残留，
      // 静默跳过会让真回归在限流期间假装一切正常。
      throw error
    }
    // eslint-disable-next-line no-console
    console.log(
      `[deveco] ③ ${MODEL_DEEPSEEK} ${Date.now() - startedAt} ms：text=${JSON.stringify(out.text)}`
      + ` 思考=${out.reasoning.length} 字符 finish=${out.finish} usage=${JSON.stringify(out.usage)}`,
    )

    // 正文侧：必须有真实增量、最终文本非空、正常收尾。
    expect(out.textDeltaCount, '没有任何 text-delta 帧').toBeGreaterThan(0)
    expect(out.text.trim().length, '正文为空（上游 200 + 空正文是限流/参数的典型假象）').toBeGreaterThan(0)
    expect(out.finish, 'finish 原因不是 stop').toBe('stop')
    expect(out.finishCount, 'finish 帧应当只出现一次（宿主契约）').toBe(1)
    // 宿主以 `block-end` 的块文本为权威 ⇒ 它必须与增量拼接结果一致。
    expect(out.blockText).toBe(out.text)

    // usage：上游**每帧**都带 usage（非标准）⇒ 适配器只发一次、只取末帧。
    expect(out.usageCount, 'usage 帧应当只出现一次（每帧累加会把 token 记账翻倍）').toBe(1)
    expect(out.usage, '没有 usage 帧').toBeDefined()
    expect(out.usage!.outputTokens, 'completion_tokens 为 0').toBeGreaterThan(0)
    expect(
      (out.usage!.inputTokens ?? 0) + (out.usage!.cacheReadTokens ?? 0),
      'prompt 侧 token 为 0（上游每帧都带 usage；0 说明解析口径错了）',
    ).toBeGreaterThan(0)

    // 结构化思考：`thinking:{type:'enabled'}` 时推理在 `reasoning_content`，
    // 正文里**不该**出现 `</think>` 标签（不传 thinking 时才会泄漏进正文）。
    expect(out.reasoningDeltaCount, '没有 reasoning-delta ⇒ 结构化思考没有生效（正文里可能混进内心推理）')
      .toBeGreaterThan(0)
    expect(out.text, '正文里出现 </think> ⇒ 推理泄漏进了正文').not.toContain('</think>')
    expect(out.reasoning.trim().length).toBeGreaterThan(0)
  }, LIVE_TIMEOUT_MS)

  it('④ 会话复用：同一 adapter 连发 3 个不同 prompt 全部 200，Session-Id/Chat-Id 稳定', async (ctx) => {
    // ⚠️ 残留限流窗口的跳过必须排在下面那个「③ 未成功」守卫**之前**：③ 被跳过时
    //    `adapter` 已经被赋值（它在发请求前就建好了），下面那个条件拦不住这种情形。
    if (skipIfResidualLimit(ctx, '④')) return
    if (refreshed === undefined || adapter === undefined) {
      // eslint-disable-next-line no-console
      console.log('[deveco] ③ 未成功，跳过 ④')
      ctx.skip()
      return
    }
    // ⚠️ 这里只录 chat 请求：目录已被 ③ 读过并缓存（TTL 5 分钟），不会再打上游。
    const capture = captureChatWires()
    const prompts = ['回复两个字：收到', '回复两个字：明白', '回复两个字：好的']
    const outputs: StreamOutcome[] = []
    try {
      for (const prompt of prompts) {
        outputs.push(await runStream(adapter, {
          provider: DEVECO.id,
          model: MODEL_TEXT_ONLY,
          messages: [userMessage(prompt)],
          maxTokens: 1_024,
          // 同一个 DSH 会话 id ⇒ 同一上游 Session-Id（限流按「新建会话数」算）。
          sessionId: SESSION,
        }))
      }
    } finally {
      capture.restore()
    }

    // eslint-disable-next-line no-console
    console.log(
      `[deveco] ④ 3 连发：${outputs.map((out) => JSON.stringify(out.text.slice(0, 20))).join(' / ')}`
      + `；Session-Id=${capture.wires[0]?.sessionId} Chat-Id=${capture.wires[0]?.chatId}`,
    )

    expect(capture.wires.length, '3 次调用应当恰好发 3 条 chat 请求').toBe(3)
    expect(capture.wires.map((wire) => wire.status), '有一次请求不是 200 ⇒ 会话复用没生效/被限流')
      .toEqual([200, 200, 200])
    for (const out of outputs) {
      expect(out.finish).toBe('stop')
      expect(out.text.trim().length).toBeGreaterThan(0)
    }

    // 1 Session-Id : 1 Chat-Id : N x-deveco-request（见 `devecoHeaders` 的注释）。
    expect(new Set(capture.wires.map((wire) => wire.sessionId)).size, 'Session-Id 变了 ⇒ 每次都在新建会话')
      .toBe(1)
    expect(new Set(capture.wires.map((wire) => wire.chatId)).size, 'Chat-Id 没有与 Session-Id 稳定绑定')
      .toBe(1)
    expect(new Set(capture.wires.map((wire) => wire.requestId)).size, 'x-deveco-request 必须每请求新生成')
      .toBe(3)
    // 上游 ID 形状：`ses_` + 12 位 hex + 14 位 base62 / 32 位小写 hex。
    expect(capture.wires[0]?.sessionId).toMatch(/^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/u)
    expect(capture.wires[0]?.chatId).toMatch(/^[0-9a-f]{32}$/u)
    mainSessionId = capture.wires[0]?.sessionId
    const firstSessionId = capture.wires[0]?.sessionId
    const firstChatId = capture.wires[0]?.chatId
    if (firstSessionId !== undefined && firstChatId !== undefined) {
      mainIds = { sessionId: firstSessionId, chatId: firstChatId }
    }
  }, LIVE_TIMEOUT_MS)

  it('⑤ 并发开场：3 条并发请求塌缩成 1 个上游会话（并遵守最小间隔）', async (ctx) => {
    if (skipIfResidualLimit(ctx, '⑤')) return
    if (refreshed === undefined || adapter === undefined) {
      // eslint-disable-next-line no-console
      console.log('[deveco] ③ 未成功，跳过 ⑤')
      ctx.skip()
      return
    }
    // DSH 的真实形态：一次交互**并发**发起「主回复 + 标题 + 压缩」三条请求。
    // 若三条各自新建会话，就是三次新会话额度一起烧掉，随后整轮空回复。
    // 这里用一个**新的 DSH 会话 id** 让三条请求同时冷启动，验证适配器的
    // 「串行化 + 双检（排队期间别人建好了就复用）」确实把它们塌缩成一次新建。
    const capture = captureChatWires()
    const prompts = ['只回复两个字：你好', '只回复两个字：收到', '只回复两个字：明白']
    const startedAt = Date.now()
    let outputs: StreamOutcome[]
    try {
      outputs = await Promise.all(prompts.map((prompt) => runStream(adapter!, {
        provider: DEVECO.id,
        model: MODEL_DEEPSEEK,
        messages: [userMessage(prompt)],
        maxTokens: 1_024,
        sessionId: 'deveco-e2e-concurrent',
      })))
    } finally {
      capture.restore()
    }
    const elapsed = Date.now() - startedAt
    // eslint-disable-next-line no-console
    console.log(
      `[deveco] ⑤ 3 并发 ${elapsed} ms：status=[${capture.wires.map((wire) => wire.status).join(', ')}]`
      + ` Session-Id=${capture.wires[0]?.sessionId}`,
    )

    expect(capture.wires.length, '3 条并发请求应当恰好发 3 条 chat 请求').toBe(3)
    expect(capture.wires.map((wire) => wire.status), '并发里有一条不是 200').toEqual([200, 200, 200])
    expect(outputs.every((out) => out.text.trim().length > 0), '并发请求里有空正文').toBe(true)
    // 三条并发必须落在**同一个**上游会话（否则就是 3 次新会话额度）。
    expect(new Set(capture.wires.map((wire) => wire.sessionId)).size, '并发开场各开了新会话')
      .toBe(1)
    // 与 ④ 的 DSH 会话不同 ⇒ 上游会话也确实换了（不是「同一个会话蒙对了」）。
    expect(capture.wires[0]?.sessionId).not.toBe(mainSessionId)
    // ⚠️ 这里**不**断言「等满 12 s 最小间隔」：`DEVECO.newSessionMinGapMs` 是
    // 「距上次新建不足 12 s 才等」的差额判据，而 ④ 已经跑了 20 s 以上 ⇒ 本轮新建
    // 本来就不需要等待。隔间等待本身由 `tests/unit/deveco-adapter.spec.ts` 的
    // 「第二个会话正好等一个闸门间隔」锁定（那里注入假 sleep，零网络开销地验证）。
    // 想在真机上观测它，就得额外烧掉 1 个上游会话额度 —— 不划算。
  }, LIVE_TIMEOUT_MS)

  it('⑥ 错误归一：本地多模态闸 + 真实上游「200 藏错误」两种报文', async (ctx) => {
    if (skipIfResidualLimit(ctx, '⑥')) return
    if (refreshed === undefined || adapter === undefined) {
      // eslint-disable-next-line no-console
      console.log('[deveco] ③ 未成功，跳过 ⑥')
      ctx.skip()
      return
    }

    // ── (a) 适配器层：纯文本模型 + 图片 ⇒ 本地就拦，**一个请求都不发** ──────
    // 【实测】GLM-5.3 带图会被上游回 `200 + BadRequest`（"… is not a multimodal model"），
    // 那是**整条请求**被拒 ⇒ 用户看到「整轮失败」。所以必须在本地变成可读的
    // UNSUPPORTED_CONTENT，并且不能偷偷发出去。
    const captureLocal = captureChatWires()
    let localError: { code?: string, message: string }
    try {
      localError = await failureOf(adapter.stream({
        provider: DEVECO.id,
        model: MODEL_TEXT_ONLY,
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: '这是什么颜色？' },
            { type: 'image', attachment: { attachmentId: 'e2e-att-1' } },
          ],
        }],
        maxTokens: 512,
        sessionId: SESSION,
      } as never))
    } finally {
      captureLocal.restore()
    }
    expect(localError.code, '非多模态模型带图应当是 UNSUPPORTED_CONTENT').toBe('UNSUPPORTED_CONTENT')
    expect(localError.message).toContain('不支持图片输入')
    expect(captureLocal.wires.length, '被本地拦下的请求不得发到上游').toBe(0)

    // ── (b)/(c) 真实上游错误报文（绕过适配器前置校验，复用主会话） ──────────
    // ⚠️ 复用 ④ 抓到的 `Session-Id` / `Chat-Id`，**不新建会话**：新建会话是稀缺资源
    // （≈5 次/分钟），一个只读探针不该为它多烧一次；而且本文件被连跑两遍时，
    // 额度往往已经被前一轮用掉 ⇒ 新建会话会得到 `UserSessionLimitExceeded`，
    // 把「多模态错误报文」整条断言变成一场假红（2026-12-12 20:31 真机踩到）。
    const rawIds = mainIds
    if (rawIds === undefined) {
      // ⚠️ 严格复用 ④ 的主会话，**不再回退到「自己新建一个」**（2026-12-12 收紧）：
      //    原先的回退分支 `mainIds ?? { sessionId: devecoSessionId(), … }` 正是最容易
      //    撞限流的路径 —— 它只在 ④ 没录到会话 id 时才走，而那种情况本身就说明
      //    适配器侧出了问题，再烧一个新会话额度只会把窗口打得更满、让报文更乱。
      // eslint-disable-next-line no-console
      console.log('[deveco] ④ 未录到主会话 id，跳过 ⑥ 的上游报文部分')
      ctx.skip()
      return
    }
    const pngDataUrl = `data:image/png;base64,${Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
      'base64',
    ).toString('base64')}`

    // (b) 多模态不匹配：整条请求被拒（真实报文见 `rawImage.errorPayload`）。
    const rawImage = await rawChat(refreshed, rawIds, {
      model: MODEL_TEXT_ONLY,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: '这是什么颜色？' },
          { type: 'image_url', image_url: { url: pngDataUrl } },
        ],
      }],
      max_tokens: 64,
      stream: true,
      stream_options: { include_usage: true },
    })
    // (c) 非法思考档位：`off` 不在 7 个合法枚举里（实测 200 + BadRequest literal_error）。
    const rawEffort = await rawChat(refreshed, rawIds, {
      model: MODEL_TEXT_ONLY,
      messages: [{ role: 'user', content: '只回复两个字：收到' }],
      max_tokens: 64,
      stream: true,
      stream_options: { include_usage: true },
      reasoning_effort: 'off',
    })

    // eslint-disable-next-line no-console
    console.log(
      `[deveco] ⑥ 本地闸=${localError.code}；上游多模态错误 HTTP=${rawImage.http}`
      + ` 帧=${rawImage.frames.length}；非法 effort HTTP=${rawEffort.http} 帧=${rawEffort.frames.length}`,
    )

    for (const [label, outcome, expectedFragment] of [
      ['多模态不匹配', rawImage, 'not a multimodal model'],
      ['非法 reasoning_effort', rawEffort, "Input should be 'none'"],
    ] as const) {
      // ⚠️ 关键事实：HTTP 是 **200**，错误只在流里 ⇒ `response.ok` 在这里没有判断力。
      expect(outcome.http, `${label}：上游居然没回 200（协议可能变了，先看 frames）`).toBe(200)
      expect(outcome.contentType, `${label}：不是 SSE`).toContain('text/event-stream')
      expect(outcome.errorPayload, `${label}：流里没有 error 帧（解析或协议变了）`).toBeDefined()
      /**
       * ⚠️⚠️ **这里不再对限流报文做跳过**（2026-12-13 按「判据必须窄」的口径收紧）。
       *
       * 「上一轮残留的新建会话限流窗口」已由 ③ 统一识别：命中时 ③④⑤⑥⑦ 整组跳过、
       * 原因只在本轮开头打印一次。所以能走到这里，说明 ③ 已经确认本轮**可以**新建会话。
       *
       * 此时若仍拿到限流报文，含义就完全不同了 —— 是「本轮自己的额度被本轮用光」
       * 或「上游阈值变了」，属于需要人看的异常。在这里 `ctx.skip()` 会让它在限流的
       * 幌子下静默溜走，所以改为**照常失败**，只把诊断写得可操作：
       * `rawIds` 复用 ④ 的主会话、并不新建，正常情况下不该撞到新会话闸。
       *
       * ⚠️ 判据用 `normalizeDevecoError` 归一后的 `type`（与 `classifyDevecoFailureCode`
       * 用的是同一字段、同一份解析）：上游错误帧有 `{error:{…}}` 与裸对象两种壳，
       * 只读 `.error.type` 会在裸对象形态下漏判。**不按文案匹配**。
       */
      const upstreamType = normalizeDevecoError(outcome.errorPayload, outcome.http)?.type
      expect(
        upstreamType,
        `${label}：拿到的是新会话限流（UserSessionLimitExceeded），不是本节要测的错误。`
        + '本轮开头并未判定处于残留窗口，说明额度是被本轮自己用光的 —— '
        + '请检查是否有用例在多建会话（见文件头「一次干净的全量运行新建几个上游会话」），'
        + '或间隔 ≥60 s 后重跑。',
      ).not.toBe('UserSessionLimitExceeded')
      const normalized = normalizeDevecoError(outcome.errorPayload, outcome.http)
      expect(normalized, `${label}：归一化返回 undefined`).toBeDefined()
      // 上游通用话术 + `param.originalMessage` 必须被拼成一句可读文案（否则用户只看到
      // 一句毫无信息量的「Please switch models and retry」）。
      expect(normalized!.message, `${label}：可读文案没有带上 param.originalMessage`)
        .toContain(expectedFragment)
      expect(normalized!.type).toBe('BadRequest')
      // code="400" 是**报文自带**的，不是 HTTP 状态兜底出来的。
      expect(normalized!.code).toBe('400')
      expect(devecoErrorStatus(normalized), `${label}：应当映射成 400（请求侧错误）`).toBe(400)
      expect(classifyDevecoFailureCode(normalized), `${label}：宿主失败码应当是 INVALID_REQUEST`).toBe('INVALID_REQUEST')
      // ⚠️ 403 在本上游承载限流与未知模型，**绝不能**当鉴权失败（会触发换号/重登）。
      expect(isDevecoAuthError(normalized), `${label}：被误判成认证失败`).toBe(false)
    }
  }, LIVE_TIMEOUT_MS)

  // ── ⑦ 可选：新会话限流（默认不跑，`DSH_DEVECO_E2E_RATELIMIT=1` 才跑） ────
  /**
   * ⚠️⚠️ **⑦ 必须是本文件的最后一条用例、且独占执行**（2026-12-13 明确为约束）。
   *
   * 它会**故意把新建会话额度打满**。放在任何功能性用例之前，都会让后面的用例全部
   * 撞上限流报文。目前它已在文件末尾，位置**不要**前移。
   *
   * ⚠️ 打满的额度会**残留到下一轮**：紧接着再跑一轮（哪怕不带 RATELIMIT）时，
   * ③ 会识别出残留窗口并整组跳过。所以**两轮连跑需间隔 ≥60 s**，详见文件头注释
   * 与 `tests/e2e/README.md` 的 DevEco 一节。
   */
  it.runIf(RATE_LIMIT_RUN)(
    '⑦ 新会话限流：UserSessionLimitExceeded 归一成 QUOTA_EXCEEDED + 60 s 退避（不是 AUTH）',
    async (ctx) => {
      // 上一轮残留的限流窗口未恢复时，本用例的「打满」无从观察（一上来就是限流），
      // 与功能性用例同组跳过；原因已在 ③ 打印过一次。
      if (skipIfResidualLimit(ctx, '⑦')) return
      if (refreshed === undefined) {
        // eslint-disable-next-line no-console
        console.log('[deveco] ① 未成功，跳过 ⑦')
        ctx.skip()
        return
      }
      // 只有真的开始打满额度，收尾日志才能说「含 ⑦ 故意打满」。
      ratelimitProbeRan = true
      // 【实测】同一分钟连续新建 Session-Id，约第 5 个起回 `200 + UserSessionLimitExceeded`
      //（`code:"403"`）。这条用例**每次都用新的 DSH 会话 id**，故意把闸门打出来。
      //
      // ⚠️ 为什么每轮都 `liveAdapter()` 新建一个适配器实例：新建会话的**最小间隔**
      //（`DEVECO.newSessionMinGapMs` = 12 s）是**实例级**状态，复用同一实例光等间隔
      // 就要 5×12 s；换实例则不触发间隔等待。这不是漏洞 —— 真实 DSH 只有一个适配器
      // 实例，那 12 s 等待正是「一个进程内连续开场」的防撞闸（⑤ 已就地验证过）。
      //
      // ⚠️ 这是 opt-in 的**观测**用例，不是回归守卫：上游阈值可能变化，打不到限流时
      // 只打日志、不判红（否则 PR 的 e2e 会周期性假红）。
      let hit: {
        message: string
        failure?: { status?: number, providerRetryAfterMs?: number }
      } | undefined
      let attempted = 0
      for (let index = 0; index < 8; index += 1) {
        const instance = liveAdapter(refreshed!)
        attempted += 1
        try {
          await runStream(instance, {
            provider: DEVECO.id,
            model: MODEL_DEEPSEEK,
            messages: [userMessage('只回复两个字：收到')],
            // 小预算：这条用例只关心「闸门怎么回」，不关心回答质量。
            maxTokens: 256,
            sessionId: `deveco-e2e-ratelimit-${index}`,
          })
        } catch (error) {
          const shaped = error as {
            code?: string
            message?: string
            failure?: { code?: string, status?: number, providerRetryAfterMs?: number }
          }
          const code = shaped.failure?.code ?? shaped.code
          // 不是限流的错误一律抛出（那说明协议/鉴权出问题了，不能当成「没打到闸」）。
          if (code !== 'QUOTA_EXCEEDED') throw error
          hit = {
            message: shaped.message ?? String(error),
            ...shaped.failure === undefined ? {} : { failure: shaped.failure },
          }
          break
        }
      }
      // eslint-disable-next-line no-console
      console.log(`[deveco] ⑦ 新建会话 ${attempted} 次；命中限流=${hit !== undefined}`)
      if (hit === undefined) {
        // eslint-disable-next-line no-console
        console.log('[deveco] ⑦ 本轮窗口内没有触发限流（上游阈值可能变了）；opt-in 观测用例，不判红。')
        return
      }
      // 面向用户的文案里必须保留上游的限流说明（而不是一句泛泛的「请求失败」）。
      expect(hit.message, '限流文案里没有可读的限流说明').toMatch(/rate exceeded|session/iu)
      // ⚠️ 上游回的是 HTTP 200（错误藏在流里）⇒ 不得伪造成 403：`status` 只该来自真实
      // 的 HTTP 4xx/5xx。
      expect(hit.failure?.status, '上游回的是 200，status 不该被伪造成 403').toBeUndefined()
      // 限流必须给宿主一个明确的退避时长（60 s），否则宿主 15 s 内重试 5 次全部撞外。
      expect(hit.failure?.providerRetryAfterMs, '限流没有带 60 s 退避')
        .toBe(60_000)
    },
    LIVE_TIMEOUT_MS,
  )
})
