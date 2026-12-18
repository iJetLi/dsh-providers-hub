/**
 * 豆包（Doubao）工具调用：**提示词模拟**（纯函数，无网络）。
 *
 * ## 为什么需要这套东西
 *
 * 豆包 `/chat/completion` **没有 OpenAI 的 function-calling 通道**：把 `tools` 放进
 * 请求体上游会静默忽略（实测会转而用自带搜索）。而本仓接入豆包的定位是
 * **「豆包仅作大模型 API 提供方，DSH 做 agent 循环与工具执行」**（2026-12-17 定案），
 * 因此唯一不引入豆包托管运行时的工具调用方式就是提示词模拟：
 *
 * 把本次请求声明的工具写进提示词，让模型输出
 * ```` ```doubao-tool {"name":…,"arguments":{…}} ``` ```` 围栏，再解析回 DSH 的
 * `tool-call` 块。只接受**本次请求真正声明**的工具名。
 *
 * ⚠️ 曾经的「工作任务 · 本地电脑 / 云端沙箱」腿（`general_task_param` + `tool_local`
 * 应答器）已于同日移除：那条路的 agent 循环与工具执行都在**豆包的运行时**
 * （桌面客户端 CUA 或云端沙箱），与上述定位冲突；且桌面客户端不在线时请求会挂起
 * 直至超时（2026-12-17 真机实测）。协议发现存档见
 * `docs/agent-notes/providers-doubao.md`。
 *
 * ⚠️ 工具调用最终仍由 DSH 宿主做 schema 校验、权限与实际执行，本文件只负责
 * 「提示词契约 → 文本 → 工具调用块」的转换，不执行任何模型指令。
 *
 * ## 白名单的边界（**务必别当成安全边界**）
 *
 * `parseCallValue` 里的白名单**只校验「工具名在本次请求声明的清单内」**，它提供
 * **零来源保证 / 零授权保证**：模型回显的任何上游内容（网页摘要、工具结果里的
 * 文件正文、用户贴的文本）若含 `doubao-tool` 围栏，都会被当成**真调用**解析出来。
 * 本文件不做任何可信度判定，信任链完全落在下游 —— DSH 宿主的 schema 校验、
 * 权限门（`permission`）与审批弹窗。故：**不要**在这条路上加「自动放行」类捷径，
 * 也不要因为「名字在清单内」就跳过宿主审批。
 *
 * ## 残余风险：提示词模拟是**软约束**（2026-12-18 明确接受）
 *
 * 旧的 fail-fast（带工具直接抛 `INVALID_REQUEST`）已移除 —— 它把「静默丢工具」
 * 换成了「永远不能带工具」。现在的实现是提示词模拟，**结构上无法保证**模型一定
 * 输出围栏：它完全可能一个围栏都不写，却在正文里声称「已完成 / 已修改」。
 * 契约里那条硬规则（见 `buildDoubaoToolContract`）只是对模型的**请求**，不是门禁。
 * ⇒ 本模块**不做**文本改写、不改 `finish`，只把这种「声明了工具但零调用 + 正文
 * 有完成宣示」的形态交给适配器打一条 `warn` 观测（见 `doubao-adapter.ts`）。
 *
 * @module src/doubao-tools.ts
 */

import { createHash, randomUUID } from 'node:crypto'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { OFFLOADED_IMAGE_TEXT } from './openai-compat.js'

/** 本次 DSH 请求声明的一个工具（`GenerateOptions.tools` 的元素）。 */
export type DoubaoDeclaredTool = NonNullable<GenerateOptions['tools']>[number]

/** 模型发起、尚未执行的工具调用（无 id：交给调用方按请求分配唯一 id）。 */
export interface DoubaoPlannedToolCall {
  readonly name: string
  /** JSON 字符串，DSH wire 形状。 */
  readonly arguments: string
}

/** 可交给 DSH `StreamChunk` 的工具调用（带唯一 id）。 */
export interface DoubaoEmulatedToolCall extends DoubaoPlannedToolCall {
  readonly id: string
}

/** 模型应使用的围栏语言标记。 */
export const DOUBAO_TOOL_FENCE_LANGUAGE = 'doubao-tool'

/** 工具名白名单：只允许本次请求声明的工具。 */
function declaredToolNamed(
  tools: readonly DoubaoDeclaredTool[],
  name: string,
): DoubaoDeclaredTool | undefined {
  return tools.find((tool) => tool.name === name)
}

/**
 * 把本次请求的工具清单写成提示词契约。
 *
 * 注意：这**不是**可选的「能力声明」，而是模型唯一能看到的调用格式说明；
 * 文字太软会导致模型直接声称「已完成」而不输出调用（参考实现实测）。
 */
export function buildDoubaoToolContract(tools: readonly DoubaoDeclaredTool[]): string {
  const usable = tools.filter((tool) => typeof tool.name === 'string' && tool.name.length > 0)
  if (usable.length === 0) return ''
  const lines = usable.map((tool) => {
    const description = tool.description === undefined ? '' : ` — ${tool.description}`
    const schema = tool.parameters === undefined ? '' : ` — 参数: ${JSON.stringify(tool.parameters)}`
    return `- ${tool.name}${description}${schema}`
  })
  return [
    '',
    '',
    '你是执行型助手，只能通过本次 DSH 请求明确列出的工具操作当前工作区。可用工具：',
    ...lines,
    '',
    '需要调用工具时，先简短说明要做的步骤，然后输出一个代码围栏：第一行是 '
      + '```' + DOUBAO_TOOL_FENCE_LANGUAGE + '，围栏内放恰好一个 JSON 对象：'
      + '{"name":"<工具名>","arguments":{...}}。',
    '只调用上面列出的工具名，不要伪造工具或绕过 DSH 权限。执行结果会以 [tool result] 开头的消息回给你，然后你继续推进。',
    '向用户显示简短进度与操作结果，不输出隐藏的逐步思维链。',
    '',
    '硬性规则：',
    '- 需要文件操作时，先调用工具；不要贴代码让用户手工执行。',
    '- 严禁在回复里声称「已完成」「已修改」——除非真的执行了工具调用并收到 [tool result]。没有结果就等于没做。',
    '- 一次只调用一个工具；JSON 必须严格合法（双引号、无注释、无尾逗号）。',
    '- 不要重复刚刚已经做过的调用。',
    '- 每次修改文件之后，先重新读取该文件，再决定下一步。',
    '- 全部完成后，用中文说明改了哪个文件、具体改了什么、为什么这么改；没有工具结果支撑的内容不要编造。',
  ].join('\n')
}

/**
 * 工具契约的稳定签名（空契约 → 空串）。
 *
 * 会话缓存用它判断「这次的工具清单和上次发给豆包的契约是否一致」：一致就不再
 * 每轮重发整段契约（描述 / schema 动辄数万字符），不一致才补发新的。
 * 签名基于**最终文本**，所以顺序、描述、参数 schema 的任何变化都会命中。
 */
export function doubaoContractSignature(contract: string): string {
  return contract.length === 0 ? '' : createHash('sha256').update(contract).digest('hex')
}

/** 当前 `options.tools` 对应契约的签名。 */
export function doubaoDeclaredToolsSignature(tools: readonly DoubaoDeclaredTool[]): string {
  return doubaoContractSignature(buildDoubaoToolContract(tools))
}

/** 从围栏文本里抽出一组候选工具调用并校验白名单。 */
function parseCallValue(
  value: unknown,
  declared: readonly DoubaoDeclaredTool[],
  strictKeys: boolean,
): { calls: DoubaoPlannedToolCall[]; rejected: boolean } {
  if (value === null || typeof value !== 'object') return { calls: [], rejected: true }
  const items = Array.isArray(value) ? value : [value]
  const calls: DoubaoPlannedToolCall[] = []
  let rejected = false
  for (const item of items) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      rejected = true
      continue
    }
    const outer = item as Record<string, unknown>
    const nested = outer.function
    const record = nested !== null && typeof nested === 'object' && !Array.isArray(nested)
      ? nested as Record<string, unknown>
      : outer
    if (strictKeys && !('name' in record && ('arguments' in record || 'params' in record || 'input' in record))) {
      // 普通 JSON 代码块（不是工具调用）—— 不算 rejected，保持原文。
      continue
    }
    const rawName = record.name ?? record.tool ?? (typeof record.function === 'string' ? record.function : undefined)
    if (typeof rawName !== 'string' || rawName.length === 0) {
      rejected = true
      continue
    }
    if (declaredToolNamed(declared, rawName) === undefined) {
      rejected = true
      continue
    }
    const rawArguments = record.arguments ?? record.params ?? record.input ?? {}
    let args: unknown = rawArguments
    if (typeof rawArguments === 'string') {
      try {
        args = JSON.parse(rawArguments)
      } catch {
        rejected = true
        continue
      }
    }
    if (args === null || typeof args !== 'object' || Array.isArray(args)) {
      rejected = true
      continue
    }
    calls.push({ name: rawName, arguments: JSON.stringify(args) })
  }
  return { calls, rejected }
}

/** 去掉同一次回复内重复的调用（模型偶尔会连着输出两遍同一个）。 */
export function dedupeDoubaoPlannedCalls(
  calls: readonly DoubaoPlannedToolCall[],
): DoubaoPlannedToolCall[] {
  const seen = new Set<string>()
  const out: DoubaoPlannedToolCall[] = []
  for (const call of calls) {
    const key = `${call.name}\0${call.arguments}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(call)
  }
  return out
}

/** 去掉同一次回复里重复的带 id 调用。 */
export function dedupeDoubaoEmulatedCalls(
  calls: readonly DoubaoEmulatedToolCall[],
): DoubaoEmulatedToolCall[] {
  const seen = new Set<string>()
  const out: DoubaoEmulatedToolCall[] = []
  for (const call of calls) {
    const key = `${call.name}\0${call.arguments}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(call)
  }
  return out
}

/**
 * 解析模型的最终文本：剥离 `doubao-tool` 围栏 → 可见正文 + 标准工具调用。
 *
 * 围栏必须从正文里移除（工具调用不是给用户看的散文）。格式错误 / 未声明的调用
 * 不抛错：保留可见正文并返回 `rejectedCalls=true`，调用方会补一条明确的未执行提示。
 */
export function parseDoubaoToolReply(
  rawText: string,
  tools: readonly DoubaoDeclaredTool[],
  makeId: (index: number) => string = () => 'call_' + randomUUID().replace(/-/g, ''),
): { calls: DoubaoEmulatedToolCall[]; text: string; rejectedCalls: boolean } {
  const calls: DoubaoPlannedToolCall[] = []
  let rejected = false
  const remainderParts: string[] = []
  const fence = /```[ \t]*doubao-tool[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```[ \t]*(?:\r?\n){0,2}/g
  let lastIndex = 0
  for (let match = fence.exec(rawText); match !== null; match = fence.exec(rawText)) {
    remainderParts.push(rawText.slice(lastIndex, match.index))
    lastIndex = fence.lastIndex
    let parsed: unknown
    try {
      parsed = JSON.parse((match[1] ?? '').trim())
    } catch {
      rejected = true
      continue
    }
    const outcome = parseCallValue(parsed, tools, false)
    calls.push(...outcome.calls)
    rejected ||= outcome.rejected
  }
  remainderParts.push(rawText.slice(lastIndex))
  let text = remainderParts.join('').trim()

  /**
   * ★★ P1-3（2026-12-18）：**未闭合围栏**是真缺陷，不是「格式不合法」。
   *
   * 上面的 `fence` 正则要求「开标记 + 正文 + 收尾围栏」三段齐全，故模型流被截断
   * （`max-tokens` / 连接中断）或少写收尾围栏时，**整段残留物留在可见正文里** ——
   * 用户会在正文里看到裸 JSON（`{"name":"write","arguments":{…}}`），既像乱码，
   * 又可能被误读成「已经写好了」。
   *
   * ⇒ 判废（`rejected = true`，调用方补「未执行」提示）**并把那段从可见正文剥掉**：
   * 从开标记起截断到文末（未闭合意味着后面没有可信的闭合结构）。
   * ⚠️ 顺序必须在下面的 ```json 兜底**之前**：否则兜底正则会换个壳再解析这段裸 JSON。
   */
  const unclosedAt = text.search(/```[ \t]*doubao-tool\b/)
  if (unclosedAt >= 0) {
    rejected = true
    text = text.slice(0, unclosedAt).trim()
  }

  // 兜底：模型有时会把调用包成 ```json。仅当内容**明确**看起来像工具调用时才接受。
  if (calls.length === 0 && text.includes('```')) {
    const jsonFence = /```[ \t]*json[ \t]*\r?\n([\s\S]*?)\r?\n?[ \t]*```[ \t]*(?:\r?\n){0,2}/g
    text = text.replace(jsonFence, (whole: string, body: string) => {
      let parsed: unknown
      try {
        parsed = JSON.parse((body ?? '').trim())
      } catch {
        return whole
      }
      const outcome = parseCallValue(parsed, tools, true)
      if (outcome.calls.length === 0 && !outcome.rejected) return whole
      calls.push(...outcome.calls)
      rejected ||= outcome.rejected
      return ''
    }).trim()
  }

  let idCounter = 0
  const withIds = dedupeDoubaoPlannedCalls(calls).map((call) => ({ id: makeId(idCounter++), ...call }))
  return { calls: withIds, text, rejectedCalls: rejected }
}

/**
 * 把 DSH 消息内容展平成豆包可读的文本块。
 *
 * ⚠️ `contentToText` 只认 `type:'text'`，会把 `tool-call` / `tool-result` **整个丢掉**：
 * 工具调用之后的下一轮只有这两种块 ⇒ 豆包会看不到自己刚调用过什么、更看不到结果。
 * 这里必须显式序列化它们，并按 `toolCallId` 回填工具名。
 */
export function doubaoFlattenContent(
  content: unknown,
  callNames: Map<string, string> = new Map(),
  depth = 0,
  attachedImageIds: ReadonlySet<string> = new Set(),
): string {
  if (depth > 24) return ''
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const raw of content) {
    if (typeof raw !== 'object' || raw === null) continue
    const block = raw as Record<string, unknown>
    const type = block.type
    if (type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
      continue
    }
    if (type === 'tool-call') {
      const id = typeof block.id === 'string' ? block.id : ''
      const name = typeof block.name === 'string' ? block.name : ''
      if (id.length > 0 && name.length > 0) callNames.set(id, name)
      const args = typeof block.arguments === 'string'
        ? block.arguments
        : JSON.stringify(block.arguments ?? {})
      parts.push(`[tool call] ${name || '(unknown tool)'} ${args}`)
      continue
    }
    if (type === 'tool-result') {
      const id = typeof block.toolCallId === 'string' ? block.toolCallId : ''
      const name = callNames.get(id) ?? ''
      const body = doubaoFlattenContent(block.content, callNames, depth + 1, attachedImageIds)
      const error = block.isError === true ? ' [error]' : ''
      parts.push(`[tool result] ${name.length > 0 ? `${name}: ` : ''}${body}${error}`)
      continue
    }
    if (type === 'image') {
      // 本轮已实际上传的图不能再写成 omitted；折叠图则保留共享的显式占位。
      if (block.offloaded === true) parts.push(OFFLOADED_IMAGE_TEXT)
      else {
        const attachmentId = (block.attachment as { attachmentId?: unknown } | undefined)?.attachmentId
        if (typeof attachmentId !== 'string' || !attachedImageIds.has(attachmentId)) {
          parts.push('[image omitted]')
        }
      }
    }
  }
  return parts.join('\n')
}
