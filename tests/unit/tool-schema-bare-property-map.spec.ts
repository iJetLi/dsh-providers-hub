/**
 * ★★★ **DSH authoring 裸属性表不得被补成空 `properties`**（GitHub #221）。
 *
 * ## 缺陷（我从 #218 引入的回归）
 *
 * DSH 有两条注册入口，对 `parameters` 的期望**不同**：
 *
 * | 入口 | `parameters` 期望 | 宿主行为 |
 * |---|---|---|
 * | `defineTool()` | authoring **裸属性表** `{url:{type:'string'}}` | 编译成 `{type:'object',properties,…}` |
 * | `ctx.tools.register()` | **已编译的** JSON Schema | 原样投影，**完全不碰** `parameters` |
 *
 * 按 `defineTool()` 习惯写、却走 `ctx.tools.register()` 的插件，发上线的就是裸表。
 * 而 `sanitizeToolSchema` 的判据是「根部没有任何约束关键字 ⇒ 补 `type:'object', properties:{}`」
 * ⇒ 原参数留在**根部成为未知关键字** ⇒ 模型看到「这个工具不收参数」，
 * 调用必然缺参，**而且没有任何报错**（故障从「响的」变成「哑的」）。
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { sanitizeToolSchema } from '../../src/buddy-adapter.js'

const propsOf = (schema: unknown) => (sanitizeToolSchema(schema) as Record<string, unknown>).properties as Record<string, unknown>

describe('★★★ 裸属性表 ⇒ 搬进 properties（不是补空）', () => {
  it('★★★ 三个参数的裸表：参数必须**出现在 properties 里**，不能掉在根部', () => {
    const bare = { url: { type: 'string' }, page: { type: 'integer' }, include_ocr: { type: 'boolean' } }
    const out = sanitizeToolSchema(bare) as Record<string, unknown>
    expect(out.type).toBe('object')
    expect(Object.keys(out.properties as Record<string, unknown>).sort()).toEqual(['include_ocr', 'page', 'url'])
    // 反例：根部不许再留 `url` / `page` / `include_ocr`
    expect('url' in out).toBe(false)
    expect('page' in out).toBe(false)
  })

  it('★★★ 单参数裸表也要搬运（url 单参数曾被变成 0 参数）', () => {
    expect(Object.keys(propsOf({ url: { type: 'string' } }))).toEqual(['url'])
  })

  it('★★★ authoring 的 `required: true` 必须**提升到根部 required 数组**，且子节点里删掉（子 schema 里那个键非法）', () => {
    const out = sanitizeToolSchema({ url: { type: 'string', required: true }, page: { type: 'integer' } }) as Record<string, unknown>
    expect(out.required).toEqual(['url'])
    expect((propsOf(out) as Record<string, Record<string, unknown>>).url!.required).toBeUndefined()
  })

  it('★★★ **真·空对象 `{}` 仍按空 schema 处理**（不能把「不收参数」误判成属性表）', () => {
    const out = sanitizeToolSchema({}) as Record<string, unknown>
    expect(out.type).toBe('object')
    expect(out.properties).toEqual({})
  })

  it('★★ 合法 schema 原样返回（`===`，结构共享不被破坏）', () => {
    const ok = { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] }
    expect(sanitizeToolSchema(ok)).toBe(ok)
  })

  it('★★ 标量值不误判为属性表（如 {foo:str}）', () => {
    const odd = { foo: 'bar' }
    const out = sanitizeToolSchema(odd) as Record<string, unknown>
    expect(out.properties).toEqual({})
  })
})

describe('★★★ trae 的 `forceObjectSchema` 与 sanitize 组合后不得丢参（#218 护栏 + #221 修正）', () => {
  it('★★★ 组合产物必须让模型看到全部参数', () => {
    const bare = { url: { type: 'string' }, page: { type: 'integer' } }
    const out = sanitizeToolSchema(bare) as Record<string, unknown>
    // trae 的 forceObjectSchema 只在 type !== object 时才介入；搬运后已是 object
    expect(out.type).toBe('object')
    expect(Object.keys(out.properties as Record<string, unknown>).length).toBe(2)
  })
})

describe('★★★ 4027 必须归「确定性失败」而不是 SERVER（否则被重试放大成封号）', () => {
  it('★★★ `streamErrorCode` 里 4027 → INVALID_REQUEST', () => {
    const src = readFileSync(new URL('../../src/trae-adapter.ts', import.meta.url), 'utf8')
    const at = src.indexOf('function streamErrorCode')
    expect(at, '找不到 streamErrorCode').toBeGreaterThan(0)
    const window = src.slice(at, at + 900)
    expect(/code === 4027\)\s*return 'INVALID_REQUEST'/.test(window), '4027 没被挑出来 ⇒ 会落进 SERVER 被 peak-gate 重试').toBe(true)
  })
})
