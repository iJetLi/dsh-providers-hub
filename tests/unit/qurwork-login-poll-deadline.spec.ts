/**
 * P1-4 守卫：`startLoginPoll` 里 **deadline 判据必须先于单飞闸门**。
 *
 * ## 缺陷（2026-12-08 对抗审计 P1）
 *
 * 原顺序：
 *
 * ```js
 * if (pollInFlight) return              // ← 排在 deadline 检查之前
 * if (Date.now() > deadline) { … }
 * ```
 *
 * 只要某一拍 `login.poll` **永不 settle**（触发点：宿主 `chromium-session.ts` 的
 * `new WebSocket` open promise 无超时 ⇒ `login.poll` handler 永远挂着），
 * `pollInFlight` 就恒为 true ⇒ 之后每一拍都在第一行 return ⇒ **5 分钟超时表
 * 永远轮不到**，spinner 永续，用户连一句「超时」都看不到。
 *
 * ## 为什么用 AST 而不是源码文本
 *
 * 本文件的修复注释里同时写着 `pollInFlight` 与 `Date.now() > deadline` 两个词；
 * 用 `indexOf` 比较会命中注释、在「代码顺序其实没改」时仍然变绿。
 * AST 只认真正的 IfStatement。
 */

import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const HERE = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(resolve(HERE, '../../plugin-src/client/jet-hub.js'), 'utf8')
const sf = ts.createSourceFile('jet-hub.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)

function textOf(node: ts.Node): string {
  return source.slice(node.getStart(sf), node.getEnd())
}

/** 找 `const startLoginPoll = (…) => {…}` 的箭头函数。 */
function findStartLoginPoll(): ts.ArrowFunction | undefined {
  let found: ts.ArrowFunction | undefined
  const walk = (node: ts.Node): void => {
    if (found !== undefined) return
    if (
      ts.isVariableDeclaration(node)
      && ts.isIdentifier(node.name)
      && node.name.text === 'startLoginPoll'
      && node.initializer !== undefined
      && ts.isArrowFunction(node.initializer)
    ) {
      found = node.initializer
      return
    }
    ts.forEachChild(node, walk)
  }
  walk(sf)
  return found
}

/** 找该函数里 `setInterval(async () => {…}, 1000)` 的回调。 */
function findPollCallback(fn: ts.ArrowFunction): ts.ArrowFunction | undefined {
  let found: ts.ArrowFunction | undefined
  const walk = (node: ts.Node): void => {
    if (found !== undefined) return
    if (ts.isCallExpression(node)) {
      const callee = node.expression
      const isSetInterval = ts.isIdentifier(callee)
        ? callee.text === 'setInterval'
        : ts.isPropertyAccessExpression(callee) && callee.name.text === 'setInterval'
      if (isSetInterval) {
        const first = node.arguments[0]
        if (first !== undefined && ts.isArrowFunction(first)) {
          found = first
          return
        }
      }
    }
    ts.forEachChild(node, walk)
  }
  walk(fn)
  return found
}

describe('★ P1-4 客户端轮询：deadline 必须先于 pollInFlight', () => {
  it('★★ 5 分钟超时判据排在单飞闸门之前（poll 永不 settle 也能收口）', () => {
    const startLoginPoll = findStartLoginPoll()
    expect(startLoginPoll, '找不到 startLoginPoll').toBeDefined()
    const callback = findPollCallback(startLoginPoll!)
    expect(callback, '找不到 startLoginPoll 里的 setInterval 回调').toBeDefined()
    const body = callback!.body
    expect(ts.isBlock(body), 'setInterval 回调必须是块体').toBe(true)
    const statements = (body as ts.Block).statements

    const deadlineIndex = statements.findIndex(
      (statement) => ts.isIfStatement(statement) && textOf(statement.expression).includes('Date.now() > deadline'),
    )
    const gateIndex = statements.findIndex(
      (statement) => ts.isIfStatement(statement) && textOf(statement).includes('if (pollInFlight) return'),
    )

    expect(deadlineIndex, '找不到 `Date.now() > deadline` 的 IfStatement').toBeGreaterThanOrEqual(0)
    // ⚠️ 闸门必须仍在：只把 deadline 提前、却顺手删掉单飞闸门，会让连接池事故回归。
    expect(gateIndex, '找不到 `if (pollInFlight) return` 单飞闸门').toBeGreaterThanOrEqual(0)
    expect(
      deadlineIndex,
      `deadline 判据（第 ${deadlineIndex} 句）必须排在 pollInFlight 闸门（第 ${gateIndex} 句）之前`,
    ).toBeLessThan(gateIndex)
    // 超时分支必须真的收口（stopPoll + 用户文案），不是只 return。
    expect(textOf(statements[deadlineIndex]!)).toMatch(/stopPoll\(\)/)
    expect(textOf(statements[deadlineIndex]!)).toMatch(/setError\(/)
  })

  it('播放超时文案的出口仍在（「登录超时或未完成（已等待 5 分钟）」）', () => {
    expect(source).toContain('登录超时或未完成（已等待 5 分钟）')
  })
})