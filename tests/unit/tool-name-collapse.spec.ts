/**
 * ★★★ **病理工具名归一化**（GitHub #201，2026-11-30）。
 *
 * ## 真实报障（三张图，跨 3 家 provider/模型，同一个 bug）
 *
 * | provider / 模型 | 宿主报错 |
 * |---|---|
 * | codebuddy | `Tool "GrepGrepGrep" does not exist` |
 * | codearts / glm-5.3-flash | `Tool "GrepGrep…(15 次)" does not exist` |
 * | raccoon / sn-kimi-k3-1-pro | `Tool "SkillSkillSkillSkillSkill" does not exist` |
 *
 * ## 关键侦察结论
 *
 * 我核过三条 tool-call 组装路径（`openai-compat.ts` / `buddy-adapter.ts` /
 * `llm-adapter.ts`）：**全部是「只允许非空覆盖」`block.name = call.function.name`
 * （赋值，不是 `+=`）—— 没有一处拼接**。
 * ⇒ `"GrepGrepGrep"` 是**上游真的这么下发的**，我们只是**照单全收转给宿主**。
 *
 * ⇒ 修法是把明显畸形的重名**还原**成一次，**不猜、不模糊匹配**。
 */
import { describe, expect, it } from 'vitest'
import { collapseRepeatedToolName } from '../../src/sse.js'

describe('★★★ collapseRepeatedToolName（#201）', () => {
  it('★★★ 图 1/2 的 Grep 重复 ⇒ 归一成 Grep', () => {
    expect(collapseRepeatedToolName('GrepGrepGrep')).toBe('Grep')
    expect(collapseRepeatedToolName('Grep'.repeat(15))).toBe('Grep')
  })

  it('★★★ 图 3 的 Skill ×5 ⇒ 归一成 Skill', () => {
    expect(collapseRepeatedToolName('SkillSkillSkillSkillSkill')).toBe('Skill')
  })

  it('★★ 图 1（codebuddy）的 ReadRead…×12 ⇒ 归一成 Read', () => {
    expect(collapseRepeatedToolName('Read'.repeat(12))).toBe('Read')
  })

  it('★★★ 正常工具名**逐字节不变**（不得误伤）', () => {
    for (const n of ['Read', 'Grep', 'write', 'mcp__ida__decompile', 'Skill', 'pwsh', 'mcp__x64dbg__step']) {
      expect(collapseRepeatedToolName(n), `★ ${n} 不得被改动`).toBe(n)
    }
  })

  it('★★ 只认「整串 = 同一原子的整数次重复」；部分重复原样返回', () => {
    expect(collapseRepeatedToolName('ReadGrep')).toBe('ReadGrep')     // 不是重复
    expect(collapseRepeatedToolName('GrepGre')).toBe('GrepGre')       // 不整除
    expect(collapseRepeatedToolName('ababab')).toBe('ab')             // 最短原子优先
    expect(collapseRepeatedToolName('aaa')).toBe('a')
  })

  it('★★ 空白与空串：空串原样；前后空白先 trim 再判', () => {
    expect(collapseRepeatedToolName('')).toBe('')
    expect(collapseRepeatedToolName('  GrepGrep  ')).toBe('Grep')
  })

  it('★★ 大小写敏感（不把 Readread 当重复，避免误伤真实混合大小写名）', () => {
    expect(collapseRepeatedToolName('Readread')).toBe('Readread')
    expect(collapseRepeatedToolName('Grepgrep')).toBe('Grepgrep')
  })
})
