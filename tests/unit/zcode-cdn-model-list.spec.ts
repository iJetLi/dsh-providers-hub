/**
 * ★★★ **并读 `builtin_provider_config_json` 的 CDN 清单**（GitHub #222）。
 *
 * ## 为什么只读 `builtinModels` 不够
 *
 * 报障者实测（ZCode 4.1.2，四档 `app_version` 全试过）：`data.builtinModels`
 * **恒为 `GLM-5.3` / `GLM-5.3-Flash` 两条**，抬版本不改变它 ——
 * 即 #220 那条「目录版本门控」修的是**另一个**缺陷，对 `GLM-5.4` 无效。
 *
 * `GLM-5.4` 在同一次响应指出的**另一份清单**里：
 * `data.configs.builtin_provider_config_json` → CDN JSON（**无需 token 即 200**），
 * `config.providerConfigRules.providerRules[*].config.builtinModelIds` 各套餐首位都是它。
 *
 * ## 两个必须钉住的边界
 *
 * 1. **安全**：这是唯一「服务端给 URL、我们去 GET」的地方 ⇒ 只允许 https + `*.z.ai`，
 *    否则一份被篡改的响应就能让插件去打任意地址（SSRF）。
 * 2. **能力参数仍以 `builtinModels` 为准**：CDN 那些 rule 只有 `enabled`，
 *    没有 contextWindow/上下文档位 ⇒ 并入的条目只能用保守默认值。
 */
import { describe, expect, it, vi } from 'vitest'
import { fetchZcodeCdnModelIds, fetchZcodeModels } from '../../src/zcode-upstream.js'

const cred = () => ({ zcode_jwt: 'jwt', device_mid: 'mid', user_id: 'u1', app_version: '3.14.3' }) as never
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })

describe('★★★ CDN 清单：安全边界（SSRF 面）', () => {
  it('★★★ 非 z.ai 域名 ⇒ **一个请求都不发**', async () => {
    const fetchImpl = vi.fn()
    const ids = await fetchZcodeCdnModelIds('https://evil.example.com/list.json', fetchImpl as never)
    expect(ids).toBeUndefined()
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('★★★ `http:` 即使域名对也拒绝', async () => {
    const fetchImpl = vi.fn()
    expect(await fetchZcodeCdnModelIds('http://cdn-zcode.z.ai/x.json', fetchImpl as never)).toBeUndefined()
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('★★ 空 / 非字符串 ⇒ undefined', async () => {
    expect(await fetchZcodeCdnModelIds(undefined)).toBeUndefined()
    expect(await fetchZcodeCdnModelIds(42)).toBeUndefined()
    expect(await fetchZcodeCdnModelIds('not a url')).toBeUndefined()
  })
})

describe('★★★ CDN 清单：解析 providerRules / builtinProviderModelRules 的 builtinModelIds', () => {
  it('★★★ 两类 rule 容器里的 id 都要取到', async () => {
    const fetchImpl = vi.fn(async () => json({
      config: {
        providerConfigRules: {
          providerRules: [
            { config: { builtinModelIds: ['GLM-5.4', 'GLM-5.3'] } },
            { config: { builtinModelIds: ['GLM-5.3-Flash'] } },
            { config: { enabled: true } },
          ],
        },
        modelConfigRules: { builtinProviderModelRules: [{ config: { builtinModelIds: ['GLM-5.2'] } }] },
      },
    }))
    const ids = await fetchZcodeCdnModelIds('https://cdn-zcode.z.ai/x.json', fetchImpl as never)
    expect([...(ids ?? [])].sort()).toEqual(['GLM-5.2', 'GLM-5.3', 'GLM-5.4', 'GLM-5.3-Flash'].sort())
  })
})

describe('★★★ 端到端：GLM-5.4 必须进目录，且原有条目不被破坏', () => {
  const configsBody = {
    data: {
      // ⚠️ builtinModels 是**对象**（键为序号）
      builtinModels: { 0: { modelId: 'glm-5.3', name: 'GLM-5.3' }, 1: { modelId: 'glm-5.3-flash', name: 'GLM-5.3-Flash' } },
      configs: { builtin_provider_config_json: 'https://cdn-zcode.z.ai/list.json' },
    },
  }
  const cdnBody = {
    config: { providerConfigRules: { providerRules: [{ config: { builtinModelIds: ['GLM-5.4', 'GLM-5.3'] } }] } },
  }
  const routed = () => vi.fn(async (input: unknown) => (
    String(input).includes('cdn-zcode.z.ai') ? json(cdnBody) : json(configsBody)
  ))

  it('★★★ `GLM-5.4` 出现在结果里，且 `glm-5.3` 只有一条（大小写不敏感去重）', async () => {
    const models = await fetchZcodeModels(cred(), routed() as never)
    const ids = (models ?? []).map((m) => m.id)
    expect(ids).toContain('GLM-5.4')
    expect(ids.filter((id) => id.toLowerCase() === 'glm-5.3')).toHaveLength(1)
    expect(ids).toHaveLength(3)
  })

  it('★★★ CDN 拉取失败 ⇒ **静默降级**，主目录照常返回（不得因副源拖垮主源）', async () => {
    const fetchImpl = vi.fn(async (input: unknown) => (
      String(input).includes('cdn-zcode.z.ai') ? new Response('boom', { status: 500 }) : json(configsBody)
    ))
    const models = await fetchZcodeModels(cred(), fetchImpl as never)
    expect((models ?? []).map((m) => m.id)).toEqual(['glm-5.3', 'glm-5.3-flash'])
  })

  it('★★ 未提供 CDN 地址（旧版服务端）⇒ 行为与之前完全一致', async () => {
    const body = { data: { builtinModels: { 0: { modelId: 'glm-5.3' } } } }
    const models = await fetchZcodeModels(cred(), vi.fn(async () => json(body)) as never)
    expect((models ?? []).map((m) => m.id)).toEqual(['glm-5.3'])
  })
})
