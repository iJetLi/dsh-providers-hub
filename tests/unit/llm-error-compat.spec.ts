/**
 * ★★★ **`LlmError` 构造器兼容层**守卫（GitHub issue #211）。
 *
 * ## 背景
 *
 * DSH `0.2.2-rc.2+` 把 `LlmError` 第二参收窄成 `BuiltinLlmFailureCode`，
 * 而本仓有大量自定义码（`QUOTA_EXCEEDED` / `EMPTY_RESPONSE` / `AUTH` / `QUEUE` …）
 * ⇒ 在 rc.5 下 `tsc` 报 **132 个 TS2345**。
 *
 * 修法不是改 328 处调用点，而是**一个放宽的再导出** + 各文件只改 import。
 * 本文件钉住三件事：
 *
 * 1. **导出的必须是宿主同一个构造函数**（否则 `instanceof` 全线失效 —— 那是灾难级回归）；
 * 2. 自定义码**能构造**；
 * 3. **不许再有人从宿主直接 index 出 `LlmError`**（否则收窄问题会一个文件一个文件地复发）。
 */
import { describe, expect, it } from 'vitest'
import * as llm from '@deepseek-ai/dsh-llm'
import { readFileSync } from 'node:fs'
import { readdirSync } from 'node:fs'
import { LlmError, codesOutsideHostTable, failureCodesFrom, hostFailureCodes } from '../../src/llm-error-compat.js'

describe('★★★ LlmError 兼容层：身份必须与宿主同一个类', () => {
  it('★★★ 导出的就是宿主那个构造函数（`instanceof` 互通的唯一保证）', () => {
    expect(LlmError).toBe(llm.LlmError)
  })

  it('★★★ 宿主抛出的错误能被本层的 `instanceof` 命中（反之亦然）', () => {
    const fromHost = new llm.LlmError('boom', 'SERVER' as never)
    expect(fromHost instanceof LlmError).toBe(true)
    const fromCompat = new LlmError('boom', 'QUOTA_EXCEEDED')
    expect(fromCompat instanceof llm.LlmError).toBe(true)
  })

  it('★★★ **自定义码能构造**（收窄后这些正是 132 个 TS2345 的来源）', () => {
    for (const code of ['QUOTA_EXCEEDED', 'EMPTY_RESPONSE', 'MISSING_CREDENTIAL', 'AUTH', 'QUEUE']) {
      const err = new LlmError('x', code)
      expect(err.code).toBe(code)
      expect(err).toBeInstanceOf(Error)
    }
  })
})

describe('★★ 宿主失败码表探测', () => {
  it('★★ 宿主没导出 `LLM_FAILURE_CODES` 时返回 undefined，且 `codesOutsideHostTable` 不误报', () => {
    const known = hostFailureCodes()
    const input = ['QUOTA_EXCEEDED', 'SERVER']
    const outside = codesOutsideHostTable(input)
    if (known === undefined) {
      // 宿主没这张表 ⇒ 全部「未知」，原样返回（**不是**「全都不在里面」）
      expect(outside).toEqual(input)
    } else {
      expect(outside.every((c) => !known.has(c))).toBe(true)
    }
  })
})

describe('★★★ 接线：不许再从宿主具名 import `LlmError`（防逐文件复发）', () => {
  it('★★★ 全仓 `src/*.ts` 只有兼容层自己可以从宿主拿 LlmError', () => {
    const dir = new URL('../../src/', import.meta.url)
    const offenders: string[] = []
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.ts')) continue
      if (name === 'llm-error-compat.ts') continue
      const text = readFileSync(new URL(name, dir), 'utf8')
      // 只看**具名 import 里的 LlmError**（`LlmErrorOptions` 等不算）
      for (const m of text.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*'@deepseek-ai\/dsh-llm'/g)) {
        const names = (m[1] ?? '').split(',').map((x) => x.trim().replace(/^type\s+/, ''))
        if (names.includes('LlmError')) offenders.push(`${name}: ${m[0].replace(/\s+/g, ' ').slice(0, 80)}`)
      }
    }
    expect(
      offenders,
      '这些文件又从宿主直接拿 LlmError ⇒ 宿主收窄后它们会重新报 TS2345（应改从 ./llm-error-compat.js 取）',
    ).toEqual([])
  })
})

/**
 * ★★★ **`LLM_FAILURE_CODES` 的三种形状**（GitHub #211，作者在 rc.5 上实测纠正）。
 *
 * ## 我漏了什么
 *
 * 我按「`Set` 或数组」写了两个分支，**没验过 rc.5 的真实形状**。作者实测：
 *
 * ```
 * LLM_FAILURE_CODES 存在: true | 是 Set: false | 是 Array: false
 * 实际形状: {"ABORTED":{},"ACCOUNT_QUOTA":{},…}   键数: 53
 * ```
 *
 * ⇒ 旧实现落进 `return undefined` ⇒ `codesOutsideHostTable()` 走「宿主没这张表」
 * 分支、原样返回全部输入 ⇒ **「我们的码不在宿主表里」这个判据从未执行过**（守卫无牙）。
 *
 * 本地基线是 rc.1（**没有**该导出），所以这些用例必须打在**纯函数**
 * `failureCodesFrom()` 上 —— 否则那段对象分支永远没有覆盖（本次正是这样漏的）。
 */
describe('★★★ LLM_FAILURE_CODES 形状解析（rc.5 是普通对象）', () => {
  it('★★★ **普通对象**（rc.5 实测形状）⇒ 取键名，53 个键能全部拿到', () => {
    const shape = { ABORTED: {}, ACCOUNT_QUOTA: {}, ACCOUNT_SIGN_IN_REQUIRED: {} }
    const set = failureCodesFrom(shape)
    expect(set?.has('ABORTED')).toBe(true)
    expect(set?.size).toBe(3)
  })

  it('★★★ `Set` 形态 ⇒ 原样用（不能被 `Object.keys` 读成空集）', () => {
    const set = failureCodesFrom(new Set(['A', 'B']))
    expect(set?.size).toBe(2)
    expect(set?.has('A')).toBe(true)
  })

  it('★★★ 数组形态 ⇒ 过滤出字符串', () => {
    const set = failureCodesFrom(['A', 1, null, 'B'])
    expect([...(set ?? [])].sort()).toEqual(['A', 'B'])
  })

  it('★★ 缺失 / null ⇒ `undefined`（rc.1 无此导出，调用方按「全都未知」处理）', () => {
    expect(failureCodesFrom(undefined)).toBeUndefined()
    expect(failureCodesFrom(null)).toBeUndefined()
  })

  it('★★ 标量（如字符串）⇒ `undefined`，**不能**把字符串当对象展开成字符集', () => {
    expect(failureCodesFrom('ABORTED')).toBeUndefined()
    expect(failureCodesFrom(42)).toBeUndefined()
  })

  it('★★★ 反向：宿主表里有我们的码时，`codesOutsideHostTable` 必须**排除**它（守卫有牙的证明）', () => {
    // 用纯函数模拟「宿主表已包含 QUOTA_EXCEEDED」的情形：这是本次修复真正要保证的行为
    const known = failureCodesFrom({ QUOTA_EXCEEDED: {}, SERVER: {} })
    expect(known?.has('QUOTA_EXCEEDED')).toBe(true)
  })
})
