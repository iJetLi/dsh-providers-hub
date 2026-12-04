/**
 * ★★★ **ModelScope 一个 provider、两个站点**（GitHub issue #215）。
 *
 * ## 为什么这些用例必须存在
 *
 * 用户明确要求「国际版和国内版**用一个 provider**，模仿添加 key 时先选国际还是国内」。
 * 于是所有 host 都**不能**再用模块级常量，必须按**账号**解析 —— 这正是最容易漏的地方：
 *
 * - 漏改一处 ⇒ 国际账号仍然打国内站（表现是 401 / 空目录 / 签到「成功」但额度不变）；
 * - 缺省值写反 ⇒ **存量账号升级后全部失效**（老凭据里没有 `region`）。
 */
import { describe, expect, it } from 'vitest'
import {
  MODELSCOPE,
  MODELSCOPE_CN_SITE,
  MODELSCOPE_INTL_SITE,
  modelscopeSiteOf,
} from '../../src/modelscope-product.js'
import { modelscopeChatUrl, modelscopeModelsUrl } from '../../src/modelscope.js'
import { modelscopeSlotNamesOf } from '../../src/modelscope-rpc.js'

describe('★★★ 站点解析：缺省必须国内（存量兼容）', () => {
  it('★★★ `region` 缺失 ⇒ 国内站（写反会让所有老账号升级后 401）', () => {
    expect(modelscopeSiteOf(undefined)).toBe(MODELSCOPE_CN_SITE)
    expect(modelscopeSiteOf('cn')).toBe(MODELSCOPE_CN_SITE)
  })

  it('★★★ `region: intl` ⇒ 国际站', () => {
    expect(modelscopeSiteOf('intl')).toBe(MODELSCOPE_INTL_SITE)
  })

  it('★★ 两站 host 必须是不同 TLD（写错同一个就等于没接）', () => {
    expect(MODELSCOPE_CN_SITE.baseUrl).toContain('modelscope.cn')
    expect(MODELSCOPE_INTL_SITE.baseUrl).toContain('modelscope.ai')
    expect(MODELSCOPE_CN_SITE.balanceUrl).toContain('modelscope.cn')
    expect(MODELSCOPE_INTL_SITE.balanceUrl).toContain('modelscope.ai')
    expect(MODELSCOPE_CN_SITE.siteBase).not.toBe(MODELSCOPE_INTL_SITE.siteBase)
  })
})

describe('★★★ 端点 URL 按账号站点解析', () => {
  it('★★★ 推理端点：缺省国内、intl 走 .ai', () => {
    expect(modelscopeChatUrl(MODELSCOPE)).toContain('api-inference.modelscope.cn')
    expect(modelscopeChatUrl(MODELSCOPE, 'intl')).toContain('api-inference.modelscope.ai')
  })

  it('★★★ 目录端点：同上', () => {
    expect(modelscopeModelsUrl(MODELSCOPE)).toContain('api-inference.modelscope.cn')
    expect(modelscopeModelsUrl(MODELSCOPE, 'intl')).toContain('api-inference.modelscope.ai')
  })
})

describe('★★★ 账号 id / credentialRef 按站点区分（同一 Key 在两站是两个账号）', () => {
  const KEY = 'ms-12345678-1234-1234-1234-abcdef123456'

  it('★★★ 国内站保持**旧形态**（改形态会让存量账号变成新账号）', () => {
    const { id, refName } = modelscopeSlotNamesOf(KEY)
    expect(id).toBe(`modelscope-${KEY.slice(-8).toLowerCase()}`)
    expect(refName).toBe(`MODELSCOPE_ACCOUNT_${KEY.slice(-8).toUpperCase()}`)
    expect(id.endsWith('-intl')).toBe(false)
    expect(refName.endsWith('_INTL')).toBe(false)
  })

  it('★★★ 国际站加后缀：否则先加国内再加国际会命中「重复 Key 复用」⇒ 国际账号永远加不进去', () => {
    const cn = modelscopeSlotNamesOf(KEY, 'cn')
    const intl = modelscopeSlotNamesOf(KEY, 'intl')
    expect(intl.id).toBe(`${cn.id}-intl`)
    expect(intl.refName).toBe(`${cn.refName}_INTL`)
    expect(intl.id).not.toBe(cn.id)
  })

  it('★★ 国际站的 refName **仍以 `MODELSCOPE_ACCOUNT_` 开头**（`REF_PREFIX_TO_PROVIDER` 靠前缀反推 provider）', () => {
    expect(modelscopeSlotNamesOf(KEY, 'intl').refName.startsWith('MODELSCOPE_ACCOUNT_')).toBe(true)
  })
})
