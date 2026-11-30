/**
 * ★★ **`zhipu/*` 必须从可见模型里剔除**（2026-11-30，GitHub #190）。
 *
 * ## 报障者实测（同一 `modelBearerToken`，只改请求头）
 *
 * | 请求头 | 目录条数 |
 * |---|---|
 * | 无 `clientType`/`studioVersion` | 6 条（**无 zhipu**）|
 * | `clientType:21` + `studioVersion:3.6.4` | 9 条 ⚠ 多出 `zhipu/glm-5.3`、`zhipu/glm-5.3-flash` |
 * | `clientType:21` + `studioVersion:3.7.1` | 9 条 ⚠ 同样多出 |
 *
 * ⇒ 而推理网关**不接受它们**：`modelBearerToken + zhipu/glm-5.3` → 连接被切断。
 *
 * ⇒ 这就是账本里「`zhipu/glm-5.3` 大量失败」的成因：本插件带着那两个头拉目录，
 *   把网关不支持的模型放进了候选。
 *
 * ⚠️ 那两个头**不能去掉**（目录与控制面都靠它们，且 3.6.4/3.7.1 都会触发），
 * 所以修在「模型可见性」这一处。
 */
import { describe, expect, it } from 'vitest'
import { astudioVisibleModels, isAstudioUnsupportedModelId } from '../../src/astudio.js'

const model = (id: string, visibility = 'show') => ({ id, visibility } as never)

describe('★★ zhipu/* 剔除（issue #190）', () => {
  it('★★★ zhipu/glm-5.3 与 zhipu/glm-5.3-flash 必须被剔除', () => {
    const visible = astudioVisibleModels([
      model('glm-5.3'),
      model('zhipu/glm-5.3'),
      model('zhipu/glm-5.3-flash'),
      model('deepseek-v4'),
    ])
    const ids = visible.map((m) => (m as { id: string }).id)
    expect(ids).not.toContain('zhipu/glm-5.3')
    expect(ids).not.toContain('zhipu/glm-5.3-flash')
    // 正常的模型不受影响
    expect(ids).toContain('glm-5.3')
    expect(ids).toContain('deepseek-v4')
  })

  it('★★ 按**前缀**剔除：上游以后多下发的 zhipu/其他 也一并剔', () => {
    const ids = astudioVisibleModels([model('zhipu/glm-6'), model('glm-6')])
      .map((m) => (m as { id: string }).id)
    expect(ids).not.toContain('zhipu/glm-6')
    expect(ids).toContain('glm-6')
  })

  it('★★ 大小写不敏感（上游若回 ZHIPU/ 也要剔）', () => {
    expect(isAstudioUnsupportedModelId('ZHIPU/glm-5.3')).toBe(true)
    expect(isAstudioUnsupportedModelId('zhipu/glm-5.3')).toBe(true)
    expect(isAstudioUnsupportedModelId('glm-5.3')).toBe(false)
    // ⚠️ 不能误伤「含 zhipu 但不同前缀」的 id
    expect(isAstudioUnsupportedModelId('my-zhipu/glm')).toBe(false)
  })

  it('★★ 既有可见性规则不受影响（visibility:hide / 空 id 仍被剔）', () => {
    const ids = astudioVisibleModels([
      model('a'),
      model('hidden', 'hide'),
      model(''),
    ]).map((m) => (m as { id: string }).id)
    expect(ids).toEqual(['a'])
  })
})
