/**
 * ★★★ **模型目录的版本门控**（Gitee issue IL0M2O：「zcode 里面没有 GLM-5.4」）。
 *
 * ## 缺陷
 *
 * 模型清单来自 `GET /api/v1/client/configs` 的 `data.builtinModels` —— 它是
 * **客户端配置**，服务端按 `app_version` 下发。而凭据里的 `app_version` 是
 * **登录那一刻**的版本（本机实测 `4.0.0`），IDE 后来升到 `4.1.2` 不会回头改凭据
 * ⇒ 目录永远停在“旧版本客户端看得见的那些模型”，`glm-5.4`（2026-11-23 上线）
 * 在报障者的 ZCode 4.1.2 里**有**、在插件里**没有**。
 *
 * 报障者实测：`api.z.ai/api/anthropic/v1/models` 返回 13 条，含 `glm-5.4`。
 */
import { describe, expect, it, vi } from 'vitest'
import {
  ZCODE_MODEL_CATALOG_MIN_APP_VERSION,
  fetchZcodeModels,
  zcodeModelCatalogAppVersion,
} from '../../src/zcode-upstream.js'

const cred = (appVersion?: string) => ({
  zcode_jwt: 'jwt-abc',
  device_mid: 'mid',
  user_id: 'u1',
  ...appVersion === undefined ? {} : { app_version: appVersion },
}) as never

describe('★★★ 目录版本：取 max(凭据版本, 最低版本)', () => {
  it('★★★ 凭据是 4.0.0（落后于已升级的 IDE）⇒ 目录用 4.1.2', () => {
    expect(zcodeModelCatalogAppVersion(cred('4.0.0'))).toBe('4.1.2')
    expect(ZCODE_MODEL_CATALOG_MIN_APP_VERSION).toBe('4.1.2')
  })

  it('★★ 凭据版本更新（4.2.0）⇒ **用它自己的**，不被常量降级', () => {
    expect(zcodeModelCatalogAppVersion(cred('4.2.0'))).toBe('4.2.0')
  })

  it('★★ 凭据没有 app_version ⇒ 用最低版本（而不是空串）', () => {
    expect(zcodeModelCatalogAppVersion(cred())).toBe('4.1.2')
  })
})

describe('★★★ 行为级：目录请求真的带了抬升后的版本，且能解析出新模型', () => {
  it('★★★ URL 的 app_version 是 4.1.2，且 `builtinModels` 里的 `glm-5.4` 能被取到', async () => {
    const seen: string[] = []
    const fakeFetch = vi.fn(async (input: unknown) => {
      seen.push(String(input))
      return new Response(JSON.stringify({
        data: {
          // 上游形状是**对象**（键为序号），不是数组
          builtinModels: {
            0: { modelId: 'glm-5.3', displayName: 'GLM-5.3' },
            1: { modelId: 'glm-5.4', displayName: 'GLM-5.4' },
          },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    })
    const models = await fetchZcodeModels(cred('4.0.0'), fakeFetch as never)
    expect(seen[0]).toContain('app_version=4.1.2')
    const ids = (models ?? []).map((m) => m.id)
    expect(ids).toContain('glm-5.4')
    expect(ids).toContain('glm-5.3')
  })
})
