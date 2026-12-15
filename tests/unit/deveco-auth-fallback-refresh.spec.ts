/**
 * DevEco Code「AUTH 兜底续期」回调的**行为级守卫**（2026-12-13 独立评审 R1）。
 *
 * ## 被测对象
 *
 * `src/index.ts` 里 `registerDevecoLlm(ctx, { … })` 的 `refresh` 回调 —— 适配器在
 * 收到 AUTH 类错误、且**还没发出任何 chunk** 时调它一次，然后重新取号重试。
 *
 * ## 缺陷（改前）
 *
 * 回调逐账号串行调用 `deveco.refreshAccountCredential(...)`，循环体没有逐条兜住。
 * 而 `refreshAccountCredential` 对**读不到凭据**的条目会直接 reject（见
 * `DevecoAuth.renewAccountInner` 开头）。于是：
 *
 * | 池内顺序 | 条目 | 凭据 |
 * |---|---|---|
 * | 1 | 浏览器登录进行中的占位条目（`enabled: true`） | 尚未写入 ⇒ `readCredential` 得 `undefined` |
 * | 2 | 真实账号，access 刚过期 | 长期 JWT 完好、可用 |
 *
 * ⇒ 第 1 条抛错、循环中断 ⇒ 第 2 条**永远续不到** ⇒ 适配器保留原始 AUTH 错误，
 * 用户看到「凭据失效」，而那张号的长期 JWT 明明可用。同一文件里的
 * `DevecoAuth.refreshAll` 对同一情形是「warn + 继续下一条」，两处口径不一致。
 *
 * ## 为什么用 TypeScript AST 把回调「取出来真跑」
 *
 * 本仓库对 `index.ts` 的既有守卫几乎都是源码文本断言（`indexOf` / 正则）。
 * 文本断言能证明「写了 `try`」，但证明不了「`try` 包住的是会抛的那一句」。
 * 这里要防的是一个**控制流**缺陷 ⇒ 从 AST 里定位
 * `registerDevecoLlm(ctx, { …, refresh: async () => { … } … })` 的那个箭头函数，
 * 把它的函数体源码取出来，用注入的假 `pool` / `deveco` / `ctx` / `DEVECO`
 * **真的执行一遍**，断言「排在坏条目后面的真实账号被续到了」。
 *
 * ⚠️ 回调体里只允许出现这几个自由变量。将来若有人往回调里加别的依赖，
 *    这里会以 `ReferenceError` 变红 —— 那是提示「本守卫的注入表要同步」，
 *    不是误报（回调的依赖面变宽本身就是需要重新评审的事）。
 *
 * ⚠️ 全程离线：`deveco` 是一个只带 `refreshAccountCredential` 计数器的假对象，
 *    绝不构造真实 `DevecoAuth`、绝不打上游。
 */

import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '../..')

/** 最小账号条目（`AccountPool.listAccountsByProvider` 的返回形状）。 */
interface PoolEntry {
  id: string
  credentialRef: string
}

/** 假 `deveco`：记录每一次续期调用；指定 ref 上的调用按脚本 reject。 */
interface FakeAuth {
  readonly calls: Array<{ refName: string, accountId: string | undefined }>
  refreshAccountCredential(refName: string, pool?: unknown, accountId?: string): Promise<void>
}

function fakeAuth(rejectRefs: ReadonlySet<string>): FakeAuth {
  const calls: Array<{ refName: string, accountId: string | undefined }> = []
  return {
    calls,
    async refreshAccountCredential(refName, _pool, accountId) {
      calls.push({ refName, accountId })
      // 读不到凭据的条目：真实实现正是在这里 reject（`renewAccountInner` 开头）。
      if (rejectRefs.has(refName)) throw new Error(`[deveco] 凭据 ${refName} 未配置或形状不对（无法解析出 access_token）。`)
    },
  }
}

/**
 * 从 `src/index.ts` 里取出 `registerDevecoLlm(ctx, { … })` 选项对象中的 `refresh` 箭头函数。
 *
 * 定位链：`registerDevecoLlm(` 调用 → 第 2 个实参（对象字面量）→ 名为 `refresh` 的
 * 属性 → 其初始化表达式（箭头函数）。任何一环缺失都抛错（守卫自己不许静默退化）。
 */
function extractRefreshArrow(): ts.ArrowFunction {
  const source = readFileSync(resolve(ROOT, 'src/index.ts'), 'utf8')
  const sf = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  let found: ts.ArrowFunction | undefined
  const walk = (node: ts.Node): void => {
    if (found !== undefined) return
    if (
      ts.isCallExpression(node)
      && ts.isIdentifier(node.expression)
      && node.expression.text === 'registerDevecoLlm'
    ) {
      const options = node.arguments[1]
      if (options !== undefined && ts.isObjectLiteralExpression(options)) {
        for (const property of options.properties) {
          if (!ts.isPropertyAssignment(property)) continue
          if (!(ts.isIdentifier(property.name) && property.name.text === 'refresh')) continue
          if (ts.isArrowFunction(property.initializer)) found = property.initializer
        }
      }
      return
    }
    ts.forEachChild(node, walk)
  }
  walk(sf)
  if (found === undefined) throw new Error('src/index.ts 里找不到 registerDevecoLlm 选项中的 refresh 箭头函数（接线方式变了？请同步本守卫）')
  return found
}

/**
 * 把回调的函数体源码拼回一个可执行函数并调用。
 *
 * ⚠️ 自由变量通过 `new Function` 的**形参**注入（不是改写源码）：
 *    回调体原样执行，守卫不替它补任何逻辑。
 */
async function runRefreshCallback(script: {
  entries: readonly PoolEntry[]
  defaultCredentialRef: string
  rejectRefs: ReadonlySet<string>
}): Promise<{ auth: FakeAuth, warnings: string[] }> {
  const arrow = extractRefreshArrow()
  if (!ts.isBlock(arrow.body)) throw new Error('refresh 回调不是块体箭头函数（本守卫的取源方式需同步）')
  const bodyText = arrow.body.getText(sfOf(arrow))
  const listCalls: string[][] = []
  const pool = {
    listAccountsByProvider: (provider: string): PoolEntry[] => {
      listCalls.push([provider])
      return [...script.entries]
    },
  }
  const auth = fakeAuth(script.rejectRefs)
  const warnings: string[] = []
  const ctx = { logger: { warn: (message: string) => { warnings.push(String(message)) } } }
  const DEVECO = { id: 'deveco', defaultCredentialRef: script.defaultCredentialRef }
  // 形参名与回调体里的自由变量**同名**；多出未声明的依赖时这里会抛 ReferenceError（见文件头）。
  const run = new Function(
    'pool', 'deveco', 'ctx', 'DEVECO',
    `"use strict";\nreturn (async () => ${bodyText})();`,
  ) as (pool: unknown, deveco: unknown, ctx: unknown, product: unknown) => Promise<void>
  await run(pool, auth, ctx, DEVECO)
  expect(listCalls, 'refresh 回调必须按 deveco 这一家的池条目续期').toEqual([['deveco']])
  return { auth, warnings }
}

/** 取 AST 节点所属的 `SourceFile`（`node.getSourceFile()` 在 tsc 的类型上是 internal）。 */
function sfOf(node: ts.Node): ts.SourceFile {
  return node.getSourceFile()
}

describe('DevEco Code 的 AUTH 兜底续期回调（src/index.ts）', () => {
  it('★★★ 池里只有占位条目在前、真实过期账号在后 ⇒ 真实账号仍被续期到（坏条目不得截断循环）', async () => {
    const { auth, warnings } = await runRefreshCallback({
      entries: [
        // 第 1 条：浏览器登录进行中的占位条目 —— 还没有凭据，`refreshAccountCredential` 会 reject。
        { id: 'deveco-pending', credentialRef: 'DEVECO_ACCOUNT_PENDING' },
        // 第 2 条：真实账号，access 刚过期（正是本次 AUTH 错误要救的那张）。
        { id: 'deveco-real', credentialRef: 'DEVECO_ACCOUNT_REAL' },
      ],
      defaultCredentialRef: 'DEVECO_ACCOUNT',
      rejectRefs: new Set(['DEVECO_ACCOUNT_PENDING']),
    })
    expect(
      auth.calls.map((call) => call.accountId),
      '排在前面的坏条目截断了循环 ⇒ 后面的真实账号永远续不到（用户看到「凭据失效」）',
    ).toEqual(['deveco-pending', 'deveco-real'])
    // 坏条目不得静默：必须留一条可诊断的日志，点名是哪个账号。
    expect(warnings.some((line) => line.includes('deveco-pending'))).toBe(true)
  })

  it('★★ 三条以上：中间一条坏，其后的账号照常续期（不是只兜住第一条）', async () => {
    const { auth } = await runRefreshCallback({
      entries: [
        { id: 'deveco-a', credentialRef: 'DEVECO_ACCOUNT_A' },
        { id: 'deveco-b', credentialRef: 'DEVECO_ACCOUNT_B' },
        { id: 'deveco-c', credentialRef: 'DEVECO_ACCOUNT_C' },
      ],
      defaultCredentialRef: 'DEVECO_ACCOUNT',
      rejectRefs: new Set(['DEVECO_ACCOUNT_B']),
    })
    expect(auth.calls.map((call) => call.accountId)).toEqual(['deveco-a', 'deveco-b', 'deveco-c'])
  })

  it('★ 池内没有条目 ⇒ 只续默认凭据 ref（与改前行为一致）', async () => {
    const { auth } = await runRefreshCallback({
      entries: [],
      defaultCredentialRef: 'DEVECO_ACCOUNT',
      rejectRefs: new Set(),
    })
    expect(auth.calls).toEqual([{ refName: 'DEVECO_ACCOUNT', accountId: undefined }])
  })

  it('★ 每一条都带自己的 accountId（三参数齐全，续期后才能把有效期回写到池里）', async () => {
    const { auth } = await runRefreshCallback({
      entries: [
        { id: 'deveco-a', credentialRef: 'DEVECO_ACCOUNT_A' },
        { id: 'deveco-b', credentialRef: 'DEVECO_ACCOUNT_B' },
      ],
      defaultCredentialRef: 'DEVECO_ACCOUNT',
      rejectRefs: new Set(),
    })
    expect(auth.calls).toEqual([
      { refName: 'DEVECO_ACCOUNT_A', accountId: 'deveco-a' },
      { refName: 'DEVECO_ACCOUNT_B', accountId: 'deveco-b' },
    ])
  })
})
