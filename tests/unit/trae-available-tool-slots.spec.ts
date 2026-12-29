/**
 * GitHub #329：`available_tool_list` 的**准入槽位**契约。
 *
 * ## 为什么这个字段必须有内容
 *
 * 报障者 `@li5387-lang` 用同一秒、同账号、同身份头、除该字段外逐字段相同的 A/B 证明：
 *
 * | `available_tool_list` | 结果 |
 * |---|---|
 * | `[]`（0~9 项，哪怕 prompt 只有 `'ping'`） | **403 `access_rejected [U002]`** |
 * | ≥10 项（补到 16） | **200 出字**（`thought` 正文 + `turn_completion`） |
 *
 * 独立实现互为交叉参考：`dingminhua/dsh-connect-trae` v4.20.2、`NextAgentX/qoder-trae-workbuddy-switch` #379。
 * 本仓此前把它写死成 `[]`，于是**所有**探针（0 工具、最小 body、换 agent_type）都在撞同一道门。
 *
 * ## 两条不变量
 *
 * 1. **永远不空**：真实 `client_<name>` 优先，个数不足补占位到 16；
 * 2. **占位不得变成工具调用**：解析侧必须丢弃 `__trae_client_tool_slot_*`。
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  TRAE_AVAILABLE_TOOL_SLOTS,
  TRAE_TOOL_SLOT_PREFIX,
  availableToolListForUpstream,
} from '../../src/trae-agent-task-wire.js'

describe('availableToolListForUpstream：准入槽位', () => {
  it('★ 无业务工具时补满 16 个占位（绝不能返回空数组）', () => {
    const list = availableToolListForUpstream([])
    expect(list.length).toBe(TRAE_AVAILABLE_TOOL_SLOTS)
    expect(list.length).toBeGreaterThanOrEqual(10)
    expect(new Set(list).size, '槽位名必须唯一').toBe(list.length)
    for (const name of list) expect(name.startsWith(TRAE_TOOL_SLOT_PREFIX)).toBe(true)
  })

  it('★ 真实工具优先用 client_<name>，不足补占位', () => {
    const list = availableToolListForUpstream(['bash', 'read', 'write'])
    expect(list.slice(0, 3)).toEqual(['client_bash', 'client_read', 'client_write'])
    expect(list.length).toBe(TRAE_AVAILABLE_TOOL_SLOTS)
    expect(list.slice(3).every((n) => n.startsWith(TRAE_TOOL_SLOT_PREFIX))).toBe(true)
  })

  it('★ 业务工具超过 16 个时不截断（真实工具全保留、无占位）', () => {
    const names = Array.from({ length: 20 }, (_, i) => 'tool' + i)
    const list = availableToolListForUpstream(names)
    expect(list.length).toBe(20)
    expect(list.every((n) => n.startsWith('client_'))).toBe(true)
  })

  it('★ 去重 + 忽略空名（脏输入不得放大或产生 `client_`）', () => {
    const list = availableToolListForUpstream(['bash', 'bash', '  ', '', 'bash '])
    expect(list[0]).toBe('client_bash')
    expect(list.filter((n) => n === 'client_bash')).toHaveLength(1)
    expect(list).not.toContain('client_')
    expect(list.length).toBe(TRAE_AVAILABLE_TOOL_SLOTS)
  })

  it('★ 非数组/null 入参也必须是满槽（不抛错）', () => {
    expect(availableToolListForUpstream(undefined).length).toBe(TRAE_AVAILABLE_TOOL_SLOTS)
    expect(availableToolListForUpstream(null as unknown as string[]).length).toBe(TRAE_AVAILABLE_TOOL_SLOTS)
  })
})

describe('回归闸门：v3Body 不得再写死空槽位', () => {
  const wire = readFileSync(new URL('../../src/trae-agent-task-wire.ts', import.meta.url), 'utf8')

  it('★★ v3Body 里不存在 `available_tool_list: []`（这正是 #329 的根因）', () => {
    expect(wire, '写死空槽位会让所有请求撞 403 [U002]').not.toMatch(/available_tool_list:\s*\[\]/)
  })

  it('★★ v3Body 的该字段由 availableToolListForUpstream 生成', () => {
    expect(wire).toMatch(/available_tool_list:\s*availableToolListForUpstream\(/)
  })

  it('★★ 解析侧丢弃占位槽位（防幽灵工具调用）', () => {
    expect(wire).toMatch(/name\.startsWith\(TRAE_TOOL_SLOT_PREFIX\)\)\s*continue/)
  })
})
