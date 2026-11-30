/**
 * ★★★ **接线守卫**（GitHub #201）：三条 tool-call 组装路径都必须调用
 * `collapseRepeatedToolName`，否则畸形名照原样进宿主 ⇒ `Tool "GrepGrep" does not exist`。
 *
 * ⚠️ 为什么必须单独锁接线：`sse.ts` 的纯函数用例**全绿也可能完全没用** ——
 * 只要没人调用它，用户看到的报错一模一样。这是本仓记过的「零守卫」形态。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src')
const read = (f: string): string => readFileSync(join(SRC, f), 'utf8')

describe('★★★ collapseRepeatedToolName 接线（#201）', () => {
  it('★★★ openai-compat / buddy-adapter / llm-adapter 三处都必须真的调用它', () => {
    for (const file of ['openai-compat.ts', 'buddy-adapter.ts', 'llm-adapter.ts']) {
      const src = read(file)
      expect(src, `★ ${file} 必须 import collapseRepeatedToolName`).toMatch(/collapseRepeatedToolName/)
      // 必须出现在赋值右侧（真的包住了 name），而不只是 import
      const callSites = src.match(/collapseRepeatedToolName\(/g) ?? []
      expect(callSites.length, `★ ${file} 至少要有一处「调用」（不是只 import）`).toBeGreaterThanOrEqual(1)
      expect(src, `★ ${file} 必须用它包住工具名赋值`).toMatch(/block\.name\s*=\s*collapseRepeatedToolName\(/)
    }
  })

  it('★★ 三条路径都不得写成 `block.name += `（重复拼接是本 bug 的另一形态，别引入）', () => {
    for (const file of ['openai-compat.ts', 'buddy-adapter.ts', 'llm-adapter.ts']) {
      const src = read(file)
      expect(src, `★ ${file} 不得拼接工具名`).not.toMatch(/block\.name\s*\+=/)
    }
  })
})
