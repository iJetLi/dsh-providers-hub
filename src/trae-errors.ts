/**
 * TRAE 上游错误分类。
 *
 * 移植自 `trae2api/internal/upstream/client.go:19-92`（Go）的 `Classify()`
 * 与 `solosse.go:60-68` 的 `Kind()`。
 *
 * ## 与 Go 版的差异：只移植分类，不移植自动冷却状态机
 *
 * 与 `lobsterai-errors.ts` 的 D2 设计哲学一致：只把 HTTP 状态码 + 响应体
 * 判定为有限几类，供上层决定「该换号还是该报错」。不在这里引入自动冷却
 * 或账号禁用——那属于 `AccountPool` 的 `modelRateLimits` + Jet Hub UI 的
 * 「重测/重置」按钮的职责范围。
 *
 * ## 限流标记的落点
 *
 * 换号循环中，调用方本模块外处理，在发现 `hard-plan` / `soft-rate` 时
 * 调用 `accountPool.updateModelRateLimit(...)` 写入限流标记。
 *
 * ## 两个入口，别混用
 *
 * - {@link classifyTraeError}（HTTP 层）：输入是**响应体原文** ⇒ 只能做子串
 *   匹配 —— 正文里恰好出现 `1005` 不算证据，故 `hard-plan` 还要求 `plan` 关键词。
 * - {@link classifyTraeStreamCode}（流内 `event:error`）：输入是**结构化码**
 *   ⇒ 码本身就是证据，不要求 `plan`（`message` 可能为空）。
 */

/**
 * TRAE 上游错误类别。
 */
export type TraeErrorKind =
  /** 成功（HTTP < 400）。 */
  | 'none'
  /** Plan 权益不足（1005） → 长冷却（12h）。 */
  | 'hard-plan'
  /** 429 软限流或频率超限（4011） → 短冷却（60s）。 */
  | 'soft-rate'
  /** 会话终止：refresh_token / access_token 失效 → 需重新登录。 */
  | 'session-dead'
  /** 配额超限（4008：ide_credits 耗尽）→ 等每日重置或签到。 */
  | 'quota-exceeded'
  /** 404 → 短冷却且不累计 errCount。 */
  | 'not-found'
  /** 5xx 上游故障。 */
  | 'server'
  /** 其他 4xx / 业务错误。 */
  | 'client'
  /**
   * 上游端点级拒绝（HTTP 403 JSON `access_rejected`）—— 不是账号额度或凭证问题。
   *
   * 与 `soft-rate`（流内 4011 频率文案）严格区分：端点拒绝不换号、不刷新 token、
   * 不写限流标记，由适配器立即快速失败（issue #292）。
   */
  | 'access-rejected'

/**
 * 会话死亡标记。
 *
 * 对齐 Go 端 `sessionDeadMarkers`（`client.go:61`）。
 */
const SESSION_DEAD_MARKERS: readonly string[] = [
  'login', 'token 失效', 'token invalid', 'session', 'unauthorized', '401',
]

/**
 * Plan 权益不足标记。
 *
 * 对齐 Go 端 `Classify` 中 `"code":1005` + `plan` 关键词的判定。
 */
const PLAN_LIMIT_MARKERS: readonly string[] = ['"code":1005', '1005']

/**
 * 配额超限标记（ide_credits 耗尽）。
 */
const QUOTA_EXCEEDED_MARKERS: readonly string[] = ['4008', '"code":4008', 'quota', 'exceeded the quota']

/**
 * 判定上游是否返回了「端点级拒绝」：HTTP 403 + JSON 体 `message` 含 `access_rejected`。
 *
 * 真实报文（GitHub #292）：`{"code":4011,"message":"access_rejected [U002]"}`，
 * Content-Type 为 `application/json`，不是 SSE。
 *
 * ## 为什么判据同时要求「403」「JSON」「access_rejected」三个条件
 *
 * - 裸 `4011` 子串会误伤 `{"code":4011}` 或普通限流 JSON；上游的 4011 同时承担
 *   设备形态拒绝、短时突发节流与端点拒绝多种含义；
 * - 非 403（如 400/429）上的同名文案尚未取证，不擅自扩大；
 * - 流内 `event:error` 的 `exceeded the rate limit` 文案是另一种形态（#291），
 *   维持既有 `soft-rate` + 60s 短冷却不变（IL25VS 结论不适用于本形态）。
 */
/**
 * `access_rejected` 是否**可能**由「输入规模」引起（用于决定要不要报 `CONTEXT_WINDOW_EXCEEDED`）。
 *
 * ⚠️⚠️ 判据被两次实测推翻过，现在是**不做 U 码区分**：
 *
 * 1. 2026-12-28（本仓双审 a1029adv）：`[U002]` 曾被认为「纯粹是账号×端点准入、与规模无关」，
 *    于是把 `[U002]` 一律排除在超窗之外 —— 结果**长中文会话**再撞 `[U002]` 时不再触发宿主压缩。
 * 2. 2026-12-29（GitHub #329，报障者 `@li5387-lang` 二分实测）：`[U002]` **自带一道规模闸门** ——
 *    `available_tool_list` 已补到 16 项时，prompt 文本 **515,473 字节 → 200**、
 *    **515,481 字节 → 403 `[U002]`**（≈128k token；与我们 `estimateTraeMessageTokens`
 *    上方记的 480KB→200 / 512KB→403 完全吻合）。同一形态在别的模型上回 `[U001]`。
 *
 * ⇒ 结论：**U001 / U002 / 无 U 码 都可能是规模问题**，U 码不能用来区分「准入」与「超窗」。
 * 因此这里只认「是不是 `access_rejected`」，由**调用点**再用 `estimateTraeMessageTokens()`
 * 是否达阈值来决定要不要升级成 `CONTEXT_WINDOW_EXCEEDED`（小 prompt 的准入拒绝仍归
 * `INVALID_REQUEST`，不会被误报成超窗）。
 */
export function isTraeContextSizeRejection(body: string): boolean {
  return body.toLowerCase().includes('access_rejected')
}

export function isTraeEndpointRejection(status: number, body: string): boolean {
  if (status !== 403) return false
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return false
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return false
  const record = parsed as Record<string, unknown>
  const nested = record.error !== null && typeof record.error === 'object' && !Array.isArray(record.error)
    ? (record.error as Record<string, unknown>).message
    : undefined
  // 逐字段检查而非「取第一个字符串」：上游有的回 `message: ""` 同时把原因放在
  // `msg` / `error.message` 里，空串不能把后面两条腿挡掉。
  return [record.message, record.msg, nested].some(
    value => typeof value === 'string' && value.toLowerCase().includes('access_rejected'),
  )
}

/**
 * 按 HTTP 状态码 + 响应体判定错误类别。
 *
 * 判定顺序（对齐 Go 端 `Classify` + `SOLOStreamError.Kind`）：
 *
 * 1. HTTP 403 JSON `access_rejected` → access-rejected（端点级拒绝，快速失败）
 * 2. body 含 1005 + plan → hard-plan
 * 2. body 含 4008 → quota-exceeded（**先于 4011**，见实现处说明）
 * 3. body 含 4011 → soft-rate（频率超限）
 * 4. HTTP 401 + body 含 session-dead 标记 → session-dead（或直接 401）
 * 5. HTTP 429 → soft-rate
 * 6. HTTP 404 → not-found
 * 7. >= 500 → server
 * 8. >= 400 → client
 * 9. 否则 none
 *
 * @param status HTTP 状态码
 * @param body 响应体原文（JSON 或纯文本均可，只做子串匹配）
 */
export function classifyTraeError(status: number, body: string): TraeErrorKind {
  // 0. 端点级拒绝优先于一切关键词：报文里同时含 4011（偶见附带额度/套餐字样）
  //    也不能落入会写长冷却、刷新 token 或换号的分类。
  if (isTraeEndpointRejection(status, body)) return 'access-rejected'

  const lower = body.toLowerCase()

  // 1. Plan 权益不足
  for (const marker of PLAN_LIMIT_MARKERS) {
    if (body.includes(marker) && (body.includes('plan') || lower.includes('plan'))) {
      return 'hard-plan'
    }
  }

  // 2. 配额超限（4008，ide_credits 耗尽）
  //
  // ⚠️ **必须排在 4011 之前**：两者可能同时出现在一个响应体里（网关把多个
  // 错误码拼在 msg 中）。`quota-exceeded` 需长冷却，`soft-rate` 只需短冷却 ——
  // 让较轻的类别抢先命中，会让一个已耗尽额度的账号在 60 秒后被反复重试，
  // 用户看到的却是「稍后再试」。更严重的分类必须优先。
  for (const marker of QUOTA_EXCEEDED_MARKERS) {
    if (body.includes(marker)) return 'quota-exceeded'
  }

  // 3. 频率超限（4011）
  //
  // ⚠️ 4011 实测是**设备号形态拒绝**（文案却在说 rate limit）—— 归 `soft-rate`
  // 是刻意保留的取舍（三条改法都更差），完整论据见
  // {@link TRAE_STREAM_ERROR_KINDS} 的 4011 条目，别只改这里一处。
  if (body.includes('4011') || body.includes('"code":4011')) {
    return 'soft-rate'
  }

  // 4. Session 失效
  if (status === 401) {
    for (const marker of SESSION_DEAD_MARKERS) {
      if (lower.includes(marker.toLowerCase())) return 'session-dead'
    }
    return 'session-dead'
  }

  // 5. 429 软限流
  if (status === 429) return 'soft-rate'

  // 6. 404
  if (status === 404) return 'not-found'

  // 7. 5xx 上游故障
  if (status >= 500) return 'server'

  // 8. 其他 4xx
  if (status >= 400) return 'client'

  return 'none'
}

/**
 * 流内结构化码 → 类别（**全仓唯一一份**）。
 *
 * ⚠️ 这张表**同时**是「哪些流内错误值得换号」的唯一依据
 * （见 {@link isRotatableTraeStreamCode}）：两处各写一份必然漂移，本仓库已因
 * 「同一张判据表的两个实现」复发多次（PR !62 / IKJW33 / IKLBSH A1）。
 */
const TRAE_STREAM_ERROR_KINDS: Readonly<Record<number, TraeErrorKind>> = {
  /** 套餐权益不足 ⇒ 长冷却 12h（与 `trae-credits.ts` 的 `PlanLimit` 同值）。 */
  1005: 'hard-plan',
  /** `ide_credits` 日配额耗尽 ⇒ 24h。 */
  4008: 'quota-exceeded',
  /**
   * 频率超限 ⇒ 60s。**实测其实是「设备号形态拒绝」，但刻意仍归此类**。
   *
   * ## 为什么（Gitee IL25VS 建议 3 的评估结论：不改，2026-12-13）
   *
   * 4011 的文案是 `exceeded the rate limit`，而 GitHub #239 的真机 ABAB 证明
   * 它是**按设备号形态拒绝**（同账号、同一秒、只换设备头：hex32 → 4011 8/8，
   * 15 位数字 → 200 SSE 8/8）—— 形态拒绝确实**等多久都不自愈**，报障者据此
   * 认为「换号循环在 4011 下是空转」。三条候选改法都更差：
   *
   * 1. **不写冷却（换号一次即止）**：冷却的真实作用不是「等自愈」，而是
   *    「60 秒内**别再为已知坏的账号花上游请求**」—— `AccountPool` 的
   *    `candidateAccounts` 会把冷却中的账号排除，全池冷却时 `getAvailableAccount`
   *    返回 `null`（**0 次上游请求**）。去掉标记后每次调用都会实打实打满
   *    `TRAE_MAX_ROTATE`（3 个）账号 ⇒ **请求量放大 3 倍**，可用性一点没变；
   *    只有个别账号坏时更糟：它在手动顺序里靠前，于是**每一次**调用都先撞它一次。
   * 2. **长冷却（12h/24h）**：这正是 `AGENTS.md` §5.1 明令禁止的形态
   *    （把一次上游形态变更放大成「全池一天不可用」）。认证/身份类失败
   *    **不许**写长状态标记。
   * 3. **改分类名**（另立 `identity-rejected`）：纯改名，行为不变，只会让
   *    「可换号集合」与冷却表多一处漂移风险。
   *
   * ⇒ 真因已在**出站**修掉（`src/trae.ts` 的 `resolveSoloDeviceId`：对话头改为
   * `uid` 派生的 15 位数字）。本格保持「换号 + 60s 短冷却」，它同时是
   * 「真·突发节流」的合法兜底（形态探针里 16 位纯数字曾 4 发 1 次瞬时失败）。
   * 详见 `docs/agent-notes/providers-trae.md` 的「设备号只接受『纯数字、≤ 16 位』」
   * 一节（本仓库有一条源码级守卫：**请求头名的字面量只许出现在 `src/trae.ts`**，
   * 故这里只描述语义，不写那个头名）。
   */
  4011: 'soft-rate',
}

/**
 * 按流内 `event:error` 的**结构化码**判定类别（**只查表，不猜文案**）。
 *
 * ## 为什么必须单独开一个入口，不能直接把它喂给 `classifyTraeError`
 *
 * 上面的 `classifyTraeError` 是**文案（子串）匹配**表：它的 `hard-plan` 判定
 * 要求 body 里**同时**出现 `1005` 与 `plan` 关键词（对齐 Go 端 `Classify`，
 * 且 `tests/unit/trae-errors.spec.ts` 显式锁死「仅 `{"code":1005}` 不判
 * hard-plan」）。那条限制是有理由的 —— 正文里**恰好出现**的数字 `1005` 不该
 * 被当成权益不足（同仓 `zcode-adapter.ts` 的裸子串判据就因此把两个可用账号
 * 换掉过，见其注释）。**故本函数不动那张文案表。**
 *
 * 但流内 `event:error` 给的是**上游明确下发的枚举码**（`code` 字段），不是
 * 正文里偶然出现的数字；而同一个事件里的 `message` **可能是空字符串**
 * —— 此时文案腿永远不满足，于是：
 *
 * - 判成 `'none'` ⇒ `traeCooldownFor` 取 **0ms** ⇒ 限流标记写在失败那一瞬间
 *   ⇒ 下次选号**立刻又选回同一个号**（换号形同虚设）；
 * - 池里所有账号都被该模型拒时（2026-10-24 真实报障：两个账号同被
 *   `kimi-k3.1-pro` 拒），外层如实抛 `trae:  (code=1005)`
 *   （`message` 为空 ⇒ 冒号后**两个空格**）并带 `'QUOTA_EXCEEDED'`，
 *   用户只看到「本轮运行失败」，而插件侧**一点退避都没有**。
 *
 * 故这里**只认这张表**：{@link TRAE_STREAM_ERROR_KINDS} 登记过的码直接给出
 * 类别（不要求 `plan` 关键词，也不看 `message`）。与本仓 `trae-credits.ts` 的
 * `200 + code === 1005` ⇒ `PlanLimit(12h)` 逐格一致 —— 那里同样**不要求**
 * `plan` 关键词。
 *
 * ## ⚠️ 表外码为什么返回 `undefined` 而不是回落文案表（2026-10-25 审计 F-02）
 *
 * 旧实现有「表外码 ⇒ `classifyTraeError(0, JSON.stringify({code,message}))`」
 * 的回落腿，它有两个问题：
 *
 * 1. **在生成路径上不可达** —— 唯一的调用点（`trae-adapter.ts` 的换号循环）
 *    前面已经用 {@link isRotatableTraeStreamCode}（**同一张表**）过滤过，
 *    能走到分类的码必然在表内；
 * 2. **它复活的正是本次要消灭的形态** —— 把 `{code,message}` 序列化成 JSON
 *    再喂**文案表**，那个「JSON 里没有 `plan` 字样 ⇒ 判 `none` ⇒ 冷却 0ms」
 *    的缺陷就是它造成的。
 *
 * ⇒ 死代码 + 复活旧缺陷形态，删掉。表外码由调用方决定兜底冷却
 * （`trae-adapter.ts` 用 `TRAE_RATE_LIMIT_FALLBACK_MS`）。本函数也因此
 * **不再需要 `message` 参数** —— 留着它只会让人以为文案仍参与判据。
 *
 * @param code 流内事件的 `code` 字段（结构化数值，**不做子串匹配**）
 * @returns 表内码的类别；**表外码返回 `undefined`**
 */
export function classifyTraeStreamCode(code: number): TraeErrorKind | undefined {
  return TRAE_STREAM_ERROR_KINDS[code]
}

/**
 * 该流内错误码是否**值得换号**。
 *
 * 表内三个码（1005 / 4008 / 4011）都换号。`4001`（模型不可调用）**刻意不在
 * 表内** ⇒ 不换号：换账号也是同一个模型被拒，直接如实报错更省事。
 * `4006`（体积超限）同理不换号 —— 它另有专用出口
 * （`streamErrorCode` 归 `CONTEXT_WINDOW_EXCEEDED` 以触发溢出压缩）。
 */
export function isRotatableTraeStreamCode(code: number): boolean {
  return TRAE_STREAM_ERROR_KINDS[code] !== undefined
}

/**
 * 该类别是否应当触发「换下一个账号」。
 *
 * 除 `none` 与 `access-rejected` 外的每一类都换号。
 *
 * `access-rejected` 是端点级拒绝而非账号级限流：#292 真机 3 个账号 × 3 个模型
 * 9/9 同时被拒。换号只会把请求放大到全池，还让最终错误变成误导性的
 * 「所有账号均不可用」，故必须快速失败。
 */
export function shouldRotateTraeAccount(kind: TraeErrorKind): boolean {
  return kind !== 'none' && kind !== 'access-rejected'
}

/**
 * 该类别的失败是否应记为该模型的限流标记。
 *
 * 只包含真正需要冷却的类别：
 * - `hard-plan`：权益不足（可视为限流）
 * - `soft-rate`：短冷却
 * - `not-found`：短冷却
 * - `quota-exceeded`：配额超限（长冷却）
 *
 * `session-dead`、`access-rejected` 与 `server` / `client` 不记限流标记——它们不是限流。
 */
export function recordsTraeRateLimit(kind: TraeErrorKind): boolean {
  return kind === 'hard-plan' || kind === 'soft-rate' || kind === 'not-found' || kind === 'quota-exceeded'
}

/**
 * 该类别是否属于终态（重试无意义，只能重新登录）。
 */
export function isTraeTerminalError(kind: TraeErrorKind): boolean {
  return kind === 'session-dead'
}
