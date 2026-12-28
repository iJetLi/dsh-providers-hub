/**
 * 豆包（Doubao，字节跳动）**网页端上游协议**。
 *
 * ## ⚠️ 这个模块解决的是什么问题
 *
 * 2026-11-03 接入豆包时，本仓只做了**每日签到**（`src/doubao-signin.ts`），
 * 结论写的是「豆包无积分余额概念」「没有模型调用协议」——
 * 那两条结论**只对签到口径成立**，对**账号面板与模型选择器**是错的：
 *
 * - **额度**（`/alice/commerce/sale/subscription/quota/summary/`）确实存在，
 *   2026-11-22 真机实测回 `活动赠送额度 total_amount:"1,600"`；
 * - **模型目录**（`/alice/slot/action_bar_v3/brief_list`）确实存在，
 *   同日实测回 14 个真实模型（豆包 2.1 Pro/Lite、DeepSeek V4.1 Flash、Kimi K3.1 Pro、
 *   GLM 5.3、Qwen 4 Max…）与各自的倍率标签；
 * - **对话**（`/chat/completion`）也通，回真实增量正文。
 *
 * ⇒ 本模块把这三条腿的**协议细节**集中到一处，适配器与额度查询共用。
 *
 * ## 鉴权与设备身份
 *
 * - **鉴权 = cookie**（`sessionid` / `sid_tt` / `ttwid`…），无 `Authorization`。
 * - **设备身份 = 确定性派生**（`doubaoDeviceIdentityOf`）：每账号一套 19 位数字
 *   `device_id` / `web_id` / `tea_uuid`，`fp` 恒为 `verify_<device_id>`。
 * - ⚠️ 这三条腿**不需要** `a_bogus` 签名（签到那条腿需要，在 `node:vm` 沙箱里
 *   跑内置 SDK 签，**不需要浏览器**）。
 *   实测依据：2026-11-22 用纯 cookie + 客户端请求头，三个端点均 200。
 *
 * ## 请求头是**客户端身份**，不是随便填的
 *
 * ⚠️ `Referer` 必须是 `chrome://doubao-chat/`（桌面端方案），
 * **不能**用 `https://www.doubao.com/chat/`；`User-Agent` 必须带
 * `SamanthaDoubao/<version>` 后缀。这两条来自豆包桌面端抓包，
 * 与本仓 TRAE 那条「UA 前缀决定 WAF 放行」是同型约束。
 *
 * @module src/doubao-upstream.ts
 */

import { randomUUID } from 'node:crypto'
import { doubaoDeviceIdentityOf, type DoubaoCredential } from './doubao.js'

/** 豆包网页端基址。 */
export const DOUBAO_WEB_BASE_URL = 'https://www.doubao.com'

/** 额度汇总端点（**只接受 POST**；GET 同路径是 404 空体）。 */
export const DOUBAO_QUOTA_PATH = '/alice/commerce/sale/subscription/quota/summary/'

/** 模型目录端点（**只接受 POST**；GET 同路径是 404）。 */
export const DOUBAO_BRIEF_LIST_PATH = '/alice/slot/action_bar_v3/brief_list'

/** 对话端点。 */
export const DOUBAO_CHAT_PATH = '/chat/completion'

/**
 * 豆包助手 bot id（对话与模型目录两处都要它）。
 *
 * ⚠️ 缺它 → 模型目录回 `code 710010202 / common invalid param`（2026-11-22 实测）。
 */
export const DOUBAO_BOT_ID = '7338286299411103781'

/** 客户端版本号（随豆包客户端发版变化，风控会看它）。 */
export const DOUBAO_CLIENT_VERSION = '2.31.4'

/** 运行时版本号（同上）。 */
export const DOUBAO_RUNTIME_VERSION = '3.39.0'

/** Chromium 版本（客户端自报）。 */
export const DOUBAO_CHROMIUM_VERSION = '147.0.7727.149'

/** 请求超时（毫秒）。 */
export const DOUBAO_HTTP_TIMEOUT_MS = 15_000

/**
 * ★★★ **对话请求的超时**（issue #150 第 1 条，2026-11-23）。
 *
 * ⚠️ 与 {@link DOUBAO_HTTP_TIMEOUT_MS}（**目录**请求，15s）刻意分开：
 * 这里等的是**一整段对话**（本家目前还是「读完才吐 chunk」），15 秒远远不够。
 *
 * ⚠️ 取值 180s：介于「目录的 15s」与「undici 默认 300s」之间 —— 旧行为是
 * **完全无超时**（`signal: null`），唯一上界就是 undici 那 300s，用户会干等 5 分钟。
 * 比它短一点既能让用户更早拿到「超时」这个明确结论，又不至于误杀正常的长回答。
 */
export const DOUBAO_CHAT_TIMEOUT_MS = 180_000

/**
 * 从上游错误 body 里取出人话原因（`msg` / `message`），取不到就返回空串。
 *
 * ⚠️ 这是 issue #150 第 2 条的配套：旧代码在非 2xx 时**压根不读 body**，
 * 于是用户只看到 `豆包：上游返回 HTTP 500`，而上游其实可能给了
 * 「当前对话人数过多，请稍后再试」这种人话。
 *
 * ⚠️ **只取这两个字段**，绝不把整段 body 拼进 message —— body 可能含
 * 请求回显（含 Cookie/URL），那就是把脱敏白做了。取不到就退回旧文案。
 */
export function doubaoUpstreamReasonOf(bodyText: string): string {
  if (bodyText.length === 0) return ''
  let parsed: unknown
  try { parsed = JSON.parse(bodyText) } catch { return '' }
  if (typeof parsed !== 'object' || parsed === null) return ''
  const record = parsed as { msg?: unknown, message?: unknown, error?: { msg?: unknown, message?: unknown } }
  const candidates = [record.msg, record.message, record.error?.msg, record.error?.message]
  for (const value of candidates) {
    if (typeof value === 'string' && value.trim().length > 0) {
      // 防御：上游 msg 也可能很长，截断避免把整个面板撑爆。
      return value.trim().slice(0, 200)
    }
  }
  return ''
}

/**
 * 构造豆包客户端形态的请求头。
 *
 * ⚠️ `Referer` 用 `chrome://doubao-chat/`（桌面端方案）——这是抓包实测值。
 * ⚠️ `sec-ch-ua` 是客户端自报的 brand 串，与 UA 里的 Chrome 版本一致。
 */
export function doubaoHeaders(cookie: string, extra?: Record<string, string>): Record<string, string> {
  return {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/'
      + DOUBAO_CHROMIUM_VERSION + ' Safari/537.36 SamanthaDoubao/' + DOUBAO_CLIENT_VERSION,
    Referer: 'chrome://doubao-chat/',
    accept: '*/*',
    'accept-language': 'zh-CN,zh;q=0.9',
    'sec-ch-ua': '"Chromium";v="147", "Not.A/Brand";v="8"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"',
    'sec-fetch-dest': 'empty',
    'sec-fetch-mode': 'cors',
    'sec-fetch-site': 'same-origin',
    'agw-js-conv': 'str',
    'x-flow-trace': randomUUID().replace(/-/g, '') + '-' + randomUUID().replace(/-/g, '') + '-01',
    'last-event-id': 'undefined',
    cookie,
    ...extra,
  }
}

/**
 * 构造公共 query。
 *
 * ⚠️ `aid` 聊天侧是 `582478`（签到侧是 `497858`，两者不同，别混）。
 * ⚠️ `fp` 恒为 `verify_<device_id>`——客户端就是这么发的，不是 `s_v_web_id`。
 */
export function doubaoQuery(credential: DoubaoCredential): URLSearchParams {
  const { deviceId, webId, teaUuid } = doubaoDeviceIdentityOf(credential)
  return new URLSearchParams({
    aid: '582478',
    real_aid: '582478',
    version_code: '20800',
    pc_version: DOUBAO_CLIENT_VERSION,
    device_id: deviceId,
    tea_uuid: teaUuid,
    web_id: webId,
    fp: 'verify_' + deviceId,
    chromium_version: DOUBAO_CHROMIUM_VERSION,
    runtime_version: DOUBAO_RUNTIME_VERSION,
    channel: 'win',
    language: 'zh',
    region: 'CN',
    sys_region: 'CN',
    tz_name: 'Asia/Shanghai',
    pkg_type: 'release_version',
    client_platform: 'pc_client',
    device_platform: 'web',
    doubao_device_platform: 'desktop',
    web_platform: 'desktop',
    samantha_web: '1',
    'use-olympus-account': '1',
    web_tab_id: randomUUID(),
  })
}

/**
 * 豆包上游返回的**信封**。
 *
 * ⚠️ `code !== 0` 时 `data` 是 `null`，且 `message`/`msg` 都有内容
 * （实测 `code 710010202 / message "common invalid param" / msg "系统错误"`）。
 */
export interface DoubaoEnvelope {
  code?: number
  msg?: string
  message?: string
  data?: unknown
}

/** 解析信封；非 JSON 时回 `undefined`（不抛）。 */
export function parseDoubaoEnvelope(raw: string): DoubaoEnvelope | undefined {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return undefined
    return parsed as DoubaoEnvelope
  } catch {
    return undefined
  }
}

/** 从信封里取可读错误文案（没有就回空串）。 */
export function doubaoErrorText(envelope: DoubaoEnvelope | undefined): string {
  if (envelope === undefined) return ''
  const message = typeof envelope.message === 'string' ? envelope.message : ''
  const msg = typeof envelope.msg === 'string' ? envelope.msg : ''
  const text = message.length > 0 ? message : msg
  return text.length > 0 ? text : 'code ' + (envelope.code ?? -1)
}

/**
 * 额度窗口（上游 `window_limits[]` 的一条）。
 *
 * ⚠️ `total_amount` / `used_amount` 是**千分位字符串**（实测 `"1,600"`），
 * 而 `used_amount` 还可能是 `"<1"`（不足 1 的占比）——两者都要能解析。
 */
export interface DoubaoQuotaWindow {
  readonly featureGroup: string
  readonly featureGroupName: string
  readonly total: number
  readonly used: number
  readonly endTime?: number
  readonly usedPercent?: number
}

/**
 * 解析额度响应里的窗口列表。
 *
 * ⚠️ 上游把它放在 `incentive_quota_section` 与 `window_limit_section` 两处，
 * 形状相同 ⇒ 两处都走（未来出现第三处只需再加一个）。
 */
export function doubaoQuotaWindows(payload: unknown): readonly DoubaoQuotaWindow[] {
  const data = (payload as { data?: unknown } | undefined)?.data
  if (typeof data !== 'object' || data === null) return []
  const out: DoubaoQuotaWindow[] = []
  const quotaData = data as {
    incentive_quota_section?: unknown
    window_limit_section?: unknown
  }
  for (const section of [quotaData.incentive_quota_section, quotaData.window_limit_section]) {
    const groups = (section as { window_limit_groups?: unknown } | undefined)?.window_limit_groups
    if (!Array.isArray(groups)) continue
    for (const group of groups) {
      if (typeof group !== 'object' || group === null) continue
      const limits = (group as { window_limits?: unknown }).window_limits
      if (!Array.isArray(limits)) continue
      for (const limit of limits) {
        if (typeof limit !== 'object' || limit === null) continue
        const row = limit as {
          total_amount?: unknown
          used_amount?: unknown
          end_time?: unknown
          used_percent?: unknown
        }
        const total = doubaoAmount(row.total_amount)
        const used = doubaoAmount(row.used_amount)
        if (total === undefined && used === undefined) continue
        out.push({
          featureGroup: String((group as { feature_group?: unknown }).feature_group ?? ''),
          featureGroupName: String((group as { feature_group_name?: unknown }).feature_group_name ?? ''),
          total: total ?? 0,
          used: used ?? 0,
          endTime: typeof row.end_time === 'number' ? row.end_time : undefined,
          usedPercent: typeof row.used_percent === 'number' ? row.used_percent : undefined,
        });
      }
    }
  }
  return out
}

/**
 * 解析一个额度数字。
 *
 * ⚠️ 上游给的是**千分位字符串**（`"1,600"`）；带 `<` 的阈值字符串当前按阈值
 * 数字保守取整（例如 `"<1"` → `1`），宁可少算剩余额度，也不虚报可用数。
 */
export function doubaoAmount(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed.startsWith('<')) {
    const inner = Number(trimmed.slice(1).replace(/[,\s_]/g, ''))
    return Number.isFinite(inner) ? inner : undefined
  }
  const digits = trimmed.replace(/[,\s_]/g, '')
  if (!/^-?\d+(?:\.\d+)?$/.test(digits)) return undefined
  const parsed = Number(digits)
  return Number.isFinite(parsed) ? parsed : undefined
}

/**
 * 订阅展示名（实测 `display.short_name` = 「免费体验」，
 * `display.product_name` = 「个人订阅」）。
 */
export function doubaoSubscriptionName(payload: unknown): string | undefined {
  const data = (payload as { data?: unknown } | undefined)?.data
  if (typeof data !== 'object' || data === null) return undefined
  const display = (data as { current_subscription?: { display?: { short_name?: unknown } } })
    .current_subscription?.display
  const short = typeof display?.short_name === 'string' ? display.short_name.trim() : ''
  return short.length > 0 ? short : undefined
}

/**
 * 目录里的一条模型（来自 `brief_list` 的 `entry_list` 树）。
 *
 * ⚠️ `default_mode` 是**豆包的模式号**：`1` = 对话、`3` = 工作任务。
 * 历史：它曾决定请求体的 `mode_id` / `agent_mode` / `conversation_mode`；
 * 自 2026-12-27（GitHub #331）起**请求体恒发工作模式**（见 `src/doubao-adapter.ts`），
 * `modeId` 仅作为目录元数据保留（`doubaoRemoteModels()` 恒产出 `'3'`）。
 */
export interface DoubaoRemoteModel {
  /** 上游的 `model_item_key`（请求里用它路由，**不是**显示名）。 */
  readonly key: string
  /** 显示名（实测「豆包 2.1 Pro」「DeepSeek V4.1 Flash」…）。 */
  readonly name: string
  /**
   * 模式号：历史上 `1` = 对话、`3` = 工作任务。
   *
   * ⚠️ 口径（2026-12-28 用户拍板）：**有工作菜单行 ⇒ `'3'`；只有对话菜单行 ⇒ `'1'`**。
   * 该字段**参与请求路由**（`buildDoubaoChatBody()` 按它选 `mode_id` / `agent_mode` /
   * `conversation_mode`）—— 不要在别处把它当纯元数据。
   */
  readonly modeId: string
  readonly itemId?: number
  /** 倍率 / 活动标签（实测「0.65x」「限时优惠 0.01x」「小额免费」）。 */
  readonly tags: readonly string[]
  /**
   * ⚠️ `true` = 这是**合成**条目（`resolveRemoteModel` 为「目录外 id」造的那一条），
   * 而不是上游真下发的模型。**由 `resolvedModel` 用来决定要不要给窗口兜底**
   * （GitHub #206）。上游解析器**永不**设置它。
   */
  readonly synthesized?: boolean
  /** 只在模型菜单明确公开档位时存在；不声明默认值，避免隐式开启推理。 */
  readonly reasoning?: { readonly efforts: readonly { readonly id: string; readonly name: string }[] }
  /**
   * ★★ **上游下发的上下文窗口总量**（`model_extra_params.total_window_size`）。
   *
   * ⚠️⚠️ **这个字段曾经被整个丢弃**（GitHub issue #200）：`brief_list` 响应里
   * `model_extra_params.total_window_size` 是豆包网页端**实际使用的窗口量**，
   * 而解析时从未读取 ⇒ 适配器即使想用远端真实值也**没有数据来源**。
   *
   * 后果不只是「少一个数字」：DSH 的模型切换 / 自动压缩**要求 `context.contextWindow`
   * 是正整数**，缺失时压缩引擎在容量检查处直接抛
   * `no context capacity for doubao/<model>`，**请求根本没机会发出**
   * ⇒ 豆包渠道的所有模型**完全无法通过模型切换选用**。
   *
   * ⇒ 保留它，让 {@link DoubaoAdapter.resolvedModel} 优先用**远端真实值**，
   *   缺失时才走保守兜底。
   */
  readonly contextWindow?: number
}

function doubaoReasoningEfforts(value: unknown): DoubaoRemoteModel['reasoning'] | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const options = (value as { option_list?: unknown }).option_list
  if (!Array.isArray(options)) return undefined
  const efforts: { id: string; name: string }[] = []
  const seen = new Set<string>()
  for (const option of options) {
    if (typeof option !== 'object' || option === null) continue
    const item = option as { level?: unknown; name?: unknown }
    if ((typeof item.level !== 'number' && typeof item.level !== 'string') || typeof item.name !== 'string') continue
    const id = String(item.level)
    const name = item.name.trim()
    if (!/^\d+$/.test(id) || name.length === 0 || seen.has(id)) continue
    seen.add(id)
    efforts.push({ id, name })
  }
  return efforts.length === 0 ? undefined : { efforts }
}

/** A menu appearance describes one route; its efforts must not be used in another route. */
type DoubaoModeId = '1' | '3'

function doubaoModeId(value: unknown): DoubaoModeId | undefined {
  return value === 1 || value === '1' ? '1' : value === 3 || value === '3' ? '3' : undefined
}

/**
 * 菜单节点的模式号（GitHub #331，2026-12-27）。
 *
 * 上游**不只用 `mode_id` 标识菜单**：`menu_conf_v2` 里还有两种等价写法 ——
 * `agent_mode === 1` 与 `default_conversation_mode === 'office'` 都表示**工作模式**。
 * 旧实现只认 `mode_id` ⇒ 这类菜单下的模型拿不到 `menuMode`，于是退化成
 * 「按 `default_mode` 猜」，在 chat/task 双入口时偏向对话模式（`'1'`）。
 *
 * ⚠️ `agent_mode` 这条**必须加形状守卫**：模型行本身也可能带 `agent_mode`，
 * 把模型行误判成菜单节点会改变档位一致性比较的口径（引用项判定会连带受影响）。
 * 菜单节点不含 `model_item_key`、也不含 `item_list`（那是 `model_list` 的字段）。
 */
function doubaoMenuModeOf(record: Record<string, unknown>): DoubaoModeId | undefined {
  const direct = doubaoModeId(record.mode_id)
  if (direct !== undefined) return direct
  /**
   * ⚠️ 判据只用「**不是模型行**」，**不要**再加 `item_list === undefined`
   * （PR #332 的实测写法，2026-12-27）：工作菜单节点自身也可能带 `item_list`，
   * 多加一条会让这类菜单认不出来、退回对话模式。
   * 模型行一定带非空 `model_item_key`，这一条已足够把模型行排除在外。
   *
   * ⚠️⚠️ 这个守卫对**下面两条推断都要加**（双审 F4，2026-12-28）：
   * `default_conversation_mode === 'office'` 原先直接 `return '3'`，没有形状守卫 ——
   * 实测「模型行带 `default_conversation_mode:'office'`」会被误标成任务菜单行，
   * 连带把 `itemId` 从工作菜单的 10002 变成 `undefined`（同 key 双菜单时丢信息）。
   */
  const hasModelKey = (typeof record.model_item_key === 'string' || typeof record.model_item_key === 'number')
    && record.model_item_key !== ''
  if (hasModelKey) return undefined
  if (record.default_conversation_mode === 'office') return '3'
  const agentMode = record.agent_mode
  if (agentMode === 1 || agentMode === '1') return '3'
  return undefined
}

export function doubaoRemoteModels(payload: unknown): readonly DoubaoRemoteModel[] {
  type Appearance = {
    readonly referenceOnly: boolean
    readonly itemId: number | undefined
    readonly name: string
    readonly tags: readonly string[]
    readonly menuMode: DoubaoModeId | undefined
    readonly defaultMode: DoubaoModeId | undefined
    readonly reasoning: DoubaoRemoteModel['reasoning']
    /** 上游窗口总量（`model_extra_params.total_window_size`，issue #200）。 */
    readonly contextWindow: number | undefined
  }
  const found = new Map<string, Appearance[]>()
  const visit = (node: unknown, menuMode?: DoubaoModeId, reasoningEnabled = false): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item, menuMode, reasoningEnabled)
      return
    }
    if (typeof node !== 'object' || node === null) return
    const record = node as Record<string, unknown>
    const mode = doubaoMenuModeOf(record) ?? menuMode
    const enabled = typeof record.show_reasoning_effort === 'boolean' ? record.show_reasoning_effort : reasoningEnabled
    const key = record.model_item_key
    if ((typeof key === 'string' || typeof key === 'number') && key !== '') {
      const id = String(key)
      const rows = found.get(id) ?? []
      const itemId = typeof record.item_id === 'number' || typeof record.item_id === 'string'
        ? String(record.item_id) : ''
      rows.push({
        // ⚠️ 白名单：上游给引用项加任何新字段（name/sort/tag_list…）会退回档位抑制（fail-closed）。
        //    own keys 必须全部落在 { model_item_key, item_id } 内才算引用；多一个字段就被当作
        //    完整声明、因无档位而参与一致性比较 ⇒ 整组档位被隐藏。方向安全（不会误报能力），
        //    但上游一旦扩充引用项元数据，旧病（引用项无档位覆盖完整项）会复发，需同步改这里。
        referenceOnly: Object.keys(record).every((field) => field === 'model_item_key' || field === 'item_id'),
        itemId: /^\d+$/.test(itemId) && Number.isSafeInteger(Number(itemId)) ? Number(itemId) : undefined,
        name: typeof record.name === 'string' ? record.name.trim() : '',
        tags: doubaoTagList(record.tag_list),
        menuMode: mode,
        defaultMode: doubaoModeId(record.default_mode),
        reasoning: enabled ? doubaoReasoningEfforts(record.reasoning_effort_config) : undefined,
        // ★★ 上游的窗口总量（issue #200）：此前整个字段被丢弃。
        contextWindow: doubaoTotalWindowSize(record.model_extra_params),
      })
      found.set(id, rows)
    }
    for (const value of Object.values(record)) visit(value, mode, enabled)
  }
  visit(payload)
  return [...found].map(([key, rows]) => {
    /**
     * 多个候选取**首个有值的**（同一 key 的候选通常是同一模型的不同入口，
     * 窗口量一致；真不一致时取首个而不是最小值 —— 取最小会把可用容量压到最保守，
     * 反而让本可以用的长上下文模型被拒绝）。 */
    const menu = rows.filter((row) => row.menuMode !== undefined)
    const candidates = menu.length > 0 ? menu : rows
    const modeOf = (row: Appearance): DoubaoModeId => row.menuMode ?? row.defaultMode ?? '1'
    /**
     * ⚠️⚠️ **统一产出工作模式 `'3'`**（GitHub #331，2026-12-27）。
     *
     * 旧实现按「有唯一 `default_mode` 就用它，否则 chat 优先」推导 ——
     * 于是同一个模型既在对话菜单又在工作菜单、而 `default_mode` 不唯一时，
     * **一律落到对话模式 `'1'`**。这正是报障者说的「部分路径仍落到对话模式」。
     * 请求路由（`mode_id` / `agent_mode` / `conversation_mode`）现在统一由
     * `doubao-adapter.ts` 的 `buildDoubaoChatBody()` 发工作模式，这里必须同源，
     * 否则目录展示的模式与实际请求不符。
     *
     * 档位与 `item_id` 仍**优先取工作模式行**（同一 key 在不同菜单下 item_id 不同）；
     * 只有整个 key 完全没有工作模式行时才回落到对话行 —— 那是「只在对话菜单里存在」
     * 的模型（如 `0` / `3`），保留它们真实的基础信息，而不是丢掉。
     */
    const modeId: DoubaoModeId = '3'
    const taskRows = candidates.filter((row) => modeOf(row) === '3')
    const chosen = taskRows.length > 0
      ? taskRows
      : candidates.filter((row) => modeOf(row) === '1').length > 0
        ? candidates.filter((row) => modeOf(row) === '1')
        : candidates
    /**
     * ⚠️ 窗口量**先看选中的行**（采纳 PR #332 的修正）：同一 key 在对话菜单与工作菜单下的
     * `total_window_size` 可能不同，先取 `rows` 会让「没被选中的那套菜单」的窗口压过真实路由的窗口。
     *
     * ⚠️⚠️ **兜底也不能跨菜单**（双审 A，2026-12-28）：原写法 `chosen.find(...) ?? rows.find(...)`
     * 在「选中的工作行没有 `total_window_size`、而对话行有」时仍会拿到对话行的窗口 ——
     * 实测 `itemId:10002`（工作行）配 `contextWindow:131072`（对话行），正是 #332 想消灭的形态。
     * ⇒ 兜底只允许「**不属于任何菜单**的行」（`menuMode === undefined`）：那不是另一套路由，
     * 而是同一模型的普通声明。
     */
    const contextWindow = chosen.find((row) => row.contextWindow !== undefined)?.contextWindow
      ?? rows.find((row) => row.contextWindow !== undefined && row.menuMode === undefined)?.contextWindow
    const ids = new Set(chosen.flatMap(row => row.itemId === undefined ? [] : [row.itemId]))
    const itemId = ids.size === 1 ? [...ids][0] : undefined
    const declarations = chosen.filter((row) => !row.referenceOnly)
    const reasoning = declarations[0]?.reasoning
    // Conflicting descriptions of the same route are not a reliable capability declaration.
    // ⚠️ JSON.stringify 比较对 key 顺序敏感：同一份内容 key 顺序不同也会按「冲突」处理
    //    ⇒ 隐藏整组档位。这是保守方向（宁可少公开，不误报能力），保持现状，不要改成引用比较或排序归一化。
    const sameEfforts = reasoning !== undefined && declarations.every((row) => JSON.stringify(row.reasoning) === JSON.stringify(reasoning))
    const display = [...chosen, ...rows]
    return {
      key,
      name: display.find((row) => row.name.length > 0)?.name ?? key,
      modeId,
      ...(itemId === undefined ? {} : { itemId }),
      tags: display.find((row) => row.tags.length > 0)?.tags ?? [],
      ...(sameEfforts ? { reasoning } : {}),
      ...(contextWindow === undefined ? {} : { contextWindow }),
    }
  })
}

/**
 * ★★ 从 `model_extra_params` 里取**上游真实窗口总量**（GitHub issue #200）。
 *
 * 上游形态（`brief_list` 的 `entry_list` 里）：
 * ```
 * model_extra_params: { total_window_size: 262144, ... }
 * ```
 *
 * ⚠️ 三种「读不到」都要返 `undefined`，**绝不造数**：
 * 非对象 / 字段缺席 / 值不是正数。调用方据此决定是否走保守兜底 ——
 * 这个函数**不负责兜底**，只负责如实转述上游。
 */
export function doubaoTotalWindowSize(value: unknown): number | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const raw = (value as { total_window_size?: unknown }).total_window_size
  const parsed = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : Number.NaN
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined
  return Math.floor(parsed)
}
/**
 * 解析标签列表。
 *
 * ⚠️ 上游的元素要么是**字符串**，要么是 `{ text }` 形态（实测两种都有）。
 */
export function doubaoTagList(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = [];
  for (const item of value) {
    const text = typeof item === 'string'
      ? item
      : typeof (item as { text?: unknown } | undefined)?.text === 'string'
        ? String((item as { text: string }).text)
        : ''
    const trimmed = text.trim()
    if (trimmed.length > 0) out.push(trimmed)
  }
  return out
}

/**
 * 把倍率/活动标签整理成展示后缀（上游客户端的原始拼法）。
 *
 * ⚠️ 「限时优惠 0.01x」按上游原样展示（**不**改写成 `x0.01 限时优惠`）——
 * 展示层读的是上游给的文本，改写就是二次加工。
 */
export function doubaoTagSuffix(tags: readonly string[]): string | undefined {
  const parts = tags.map((tag) => tag.trim()).filter((tag) => tag.length > 0)
  return parts.length > 0 ? parts.join(' · ') : undefined
}
