/**
 * 输入 token 的**保守估算**（全仓一份实现）。
 *
 * ## 为什么单独成模块
 *
 * 本仓原本有三处各自为战的估算：`trae-adapter` 的 `estimateTraeInputTokens`、
 * `aggregate-adapter` 的 `estimateAggregateInputTokens`、`doubao-adapter` 的
 * `estimateDoubaoBodyTokens` —— 同一段中文在三处能差 2 倍以上（2026-12-27 审计）。
 * 三处的**取向本来就不同**（选候选要少误杀 ⇒ 偏低；判「该认输」要少漏判 ⇒ 偏高），
 * 所以这里不强制同一个系数，但把「怎么数」收成一处，避免连口径都各写一遍。
 *
 * ## 口径
 *
 * - **CJK 字符按 1 token/字**，其余按 **4 字符/token**。
 *   DeepSeek 官方口径约 0.6 token/中文字，这里**故意取高**：本模块的调用方都是
 *   「已经收到上游拒绝、要判断是不是超窗」的场景，漏判的代价（报成 `SERVER`、
 *   宿主白重试 5 轮、不触发压缩）远大于误判的代价（多压一次）。
 * - 每条消息 +2 token 的角色/分隔开销。
 * - `tool_calls` 的 `arguments`、工具结果的文本、`tools` 声明**都要算** ——
 *   实测工具表本身就占十几 k。
 * - **跳过 base64**：`type: 'image'` 的 `data` / `dataUrl` / `base64` 不计（视觉
 *   token 走另一套预算，见 `image-budget.ts`）。
 */

const CJK = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/

/** 把一段文本按 CJK 加权折成 token 数。 */
export function tokensOfText(text: string): number {
  if (text.length === 0) return 0
  let cjk = 0
  for (const ch of text) if (CJK.test(ch)) cjk += 1
  return Math.ceil(cjk + (text.length - cjk) / 4)
}

const SKIP_KEYS = new Set(['data', 'dataUrl', 'base64', 'image_url', 'attachmentId'])

function walk(value: unknown, acc: { tokens: number }, depth = 0): void {
  if (depth > 8 || value === null || value === undefined) return
  if (typeof value === 'string') {
    acc.tokens += tokensOfText(value)
    return
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    acc.tokens += 1
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) walk(item, acc, depth + 1)
    return
  }
  if (typeof value !== 'object') return
  const record = value as Record<string, unknown>
  // ⚠️ 图片块的 base64 不算文本 token（视觉预算另算）
  if (record.type === 'image' || record.type === 'image-url') return
  for (const [key, item] of Object.entries(record)) {
    if (SKIP_KEYS.has(key)) continue
    walk(item, acc, depth + 1)
  }
}

export interface EstimateInputTokensOptions {
  readonly messages: readonly unknown[]
  /** 工具声明（`tools[]`）；不传按无工具。 */
  readonly tools?: readonly unknown[]
}

/**
 * 估一次请求的输入 token。
 *
 * ⚠️ 这不是 tokenizer：误差 ±20% 属正常。用途是**分档判断**（例如「是否已越过
 * 1M 窗口」），不要拿它做精确计费或与上游数字逐位对账。
 */
export function estimateInputTokens(options: EstimateInputTokensOptions): number {
  const acc = { tokens: 0 }
  for (const message of options.messages) {
    acc.tokens += 2
    walk(message, acc)
  }
  if (options.tools !== undefined) walk(options.tools, acc)
  return acc.tokens
}
