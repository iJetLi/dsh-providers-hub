/**
 * Qiniu 请求体构造的守卫 —— 工具必须被 type:'function' 包装。
 *
 * ## 真实事故（2026-10-07）
 *
 * 旧反代把 DSH 的扁平工具 schema 原样透传，上游回：
 *
 *     status: 400
 *     {"error":{"code":"invalid_parameter_error","message":"'type' is a required property - 'tools.0'"}}
 *
 * 而 DSH 每一次真实对话都带工具 ⇒ 症状是「七牛云的额度一次都没消耗」，
 * 请求根本没被受理。故这里逐字节锁死包装形状。
 */

import { describe, expect, it } from 'vitest'
import { buildQiniuPayload, buildQiniuTools } from '../../src/qiniu-messages.js'

describe('buildQiniuTools：包装形状', () => {
  it('每个工具都必须包成 type:function + function 包装', () => {
    const tools = buildQiniuTools([{ name: 'read_file', description: '读文件' }])
    expect(tools).toHaveLength(1)
    expect(tools[0]!.type).toBe('function')
    expect(tools[0]!.function.name).toBe('read_file')
    expect(tools[0]!.function.description).toBe('读文件')
  })

  it('空描述整个省略（不是发空串）+ parameters 有才带', () => {
    const [tool] = buildQiniuTools([{ name: 't', description: '' }])
    expect('description' in tool!.function, '发空串 description 会被部分上游判为非法').toBe(false)
    expect('parameters' in tool!.function).toBe(false)
    const [withParams] = buildQiniuTools([{
      name: 't2',
      description: 'd',
      parameters: { type: 'object', properties: { a: { type: 'string' } } },
    }])
    expect(withParams!.function.parameters).toEqual({ type: 'object', properties: { a: { type: 'string' } } })
  })

  it('undefined / 空数组 ⇒ 空数组（不抛）', () => {
    expect(buildQiniuTools(undefined)).toEqual([])
    expect(buildQiniuTools([])).toEqual([])
  })
})

describe('buildQiniuPayload：字段门禁', () => {
  const base = { model: 'deepseek-v3', messages: [{ role: 'user', content: 'hi' }] }

  it('stream 恒 true、tools 恒带（哪怕空数组）', () => {
    const payload = buildQiniuPayload(base)
    expect(payload.stream).toBe(true)
    expect(payload.tools, '缺 tools 字段是 invalid_parameter_error 事故的另一半').toEqual([])
  })

  it('★ system 折进 messages[]（不放顶层，GitHub #97）；reasoning_effort 只在非空时下发', () => {
    // 顶层 `system` 被上游静默忽略 ⇒ 必须作为第一条 `messages[]` 成员下发。
    // ⚠️ 下面**空串那条单独是恒真的**（修前 `input.system.length > 0` 同样不带顶层键），
    //    所以必须再钉「`messages` 原样」—— 那才是「空串不折」的判据。
    expect('system' in buildQiniuPayload({ ...base, system: '' })).toBe(false)
    expect(buildQiniuPayload({ ...base, system: '' }).messages).toEqual(base.messages)
    const folded = buildQiniuPayload({ ...base, system: '你是助手' })
    expect('system' in folded, '顶层不许再有 system').toBe(false)
    expect(folded.messages).toEqual([{ role: 'system', content: '你是助手' }, ...base.messages])
    expect('reasoning_effort' in buildQiniuPayload({ ...base, reasoningEffort: '' })).toBe(false)
    // 声明了档位就必须真的发出去，否则选择器只是 UI 装饰。
    expect(buildQiniuPayload({ ...base, reasoningEffort: 'high' }).reasoning_effort).toBe('high')
  })

  it('max_tokens 只放行安全正整数（0/负数/NaN 会让整轮对话崩）', () => {
    for (const bad of [0, -1, Number.NaN, 1.5, Number.POSITIVE_INFINITY]) {
      expect('max_tokens' in buildQiniuPayload({ ...base, maxTokens: bad }),
        String(bad) + ' 不该下发（INVALID_MODEL_MAX_TOKENS 会把整轮对话搞崩）').toBe(false)
    }
    expect(buildQiniuPayload({ ...base, maxTokens: 4096 }).max_tokens).toBe(4096)
  })

  it('temperature 只在有限数时下发', () => {
    expect('temperature' in buildQiniuPayload({ ...base, temperature: Number.NaN })).toBe(false)
    expect(buildQiniuPayload({ ...base, temperature: 0 }).temperature).toBe(0)
  })
})

/**
 * ★★★ **`parameters` 必须做 schema 规范化**（GitHub issue #217）。
 *
 * ## 缺陷
 *
 * 原实现把 `tool.parameters` **原样透传**，而 qiniu 走 OpenAI 兼容网关，
 * 校验器要求 `parameters` 是合法 JSON Schema。报障者用真实 lib 产物实测：
 * 五类形态（`{}` / 裸 schema / `object` 缺 `properties` / `array` 缺 `items` /
 * 根级 `$schema`|`$id`）**全部被上游 400**：`tools is invalid: function name or
 * schema definition is malformed`。用户侧表现是「选 qiniu 模型发消息必失败」。
 *
 * ## 为什么这些用例必须打在**这里**（而不是只测 `sanitizeToolSchema`）
 *
 * 那个函数本身早已有测试；漏的是**接线** —— qiniu 这份没接它。
 * 只测叶子函数的话，把 `buildQiniuTools` 改回原样透传，叶子用例**照样全绿**。
 */
describe('★★★ buildQiniuTools：parameters 的 schema 规范化（issue #217）', () => {
  const wire = (parameters: unknown) => buildQiniuTools([{ name: 'f', parameters } as never])[0]!.function as unknown as Record<string, unknown>
  const params = (parameters: unknown) => wire(parameters).parameters as Record<string, unknown>

  it('★★★ 空对象 `{}` ⇒ 补成合法 object schema（原样发 `{}` 必 400）', () => {
    const p = params({})
    expect(p.type).toBe('object')
    expect(p.properties).toEqual({})
  })

  it('★★★ 裸 schema（只有描述性字段、无约束关键字）⇒ 补 `type:object` + `properties:{}`', () => {
    const p = params({ description: '一个对象' })
    expect(p.type).toBe('object')
    expect(p.properties).toEqual({})
  })

  it('★★★ **带约束关键字但无 type 的 schema 不得被强加 `type:object`**（会按 object 校验而误拒合法输入）', () => {
    const p = params({ minimum: 0 })
    expect(p.type).toBeUndefined()
    expect(p.minimum).toBe(0)
  })

  it('★★★ `type:object` 缺 `properties` ⇒ 补 `{}`', () => {
    expect(params({ type: 'object' }).properties).toEqual({})
  })

  it('★★★ `type:array` 缺 `items` ⇒ 补 `items`', () => {
    expect(params({ type: 'array' }).items).toBeDefined()
  })

  it('★★★ 根级 `$schema` / `$id` 必须剥掉（原样发必 400）', () => {
    const p = params({ $schema: 'http://json-schema.org/draft-07/schema#', $id: 'x', type: 'object', properties: {} })
    expect(p.$schema).toBeUndefined()
    expect(p.$id).toBeUndefined()
    expect(p.type).toBe('object')
  })

  it('★★ **无 `parameters` ⇒ 仍然整个省略该字段**（既有契约，本次不改）', () => {
    const fn = wire(undefined)
    expect('parameters' in fn).toBe(false)
  })
})
