/**
 * ★★★ **国际版接线的「最后一米」守卫**（GitHub issue #215，正向审计 P0-1/P0-2/P1-1/P2 的产物）。
 *
 * ## 为什么必须有这个文件（而不是继续加在 `modelscope-region.spec.ts` 里）
 *
 * `modelscope-region.spec.ts` 的 8 条全在**纯函数叶子**上（`modelscopeSiteOf` /
 * `modelscopeChatUrl` / `modelscopeSlotNamesOf`）。正向审计用变异实测证明了它的盲区：
 *
 * | 变异 | 结果 |
 * |---|---|
 * | `index.ts` 的推理槽**不返回** `region` | **79 passed 全绿**（抓不住）|
 * | adapter 的 `loadModelscopeCatalog` **不传** `slot.region` | **79 passed 全绿**（抓不住）|
 *
 * ⇒ 叶子全绿、**接线断了**。本文件专抓接线，判据分两类：
 *
 * - **行为级**（优先）：真造 adapter / 真调 RPC，断言 region **确实到达**下游；
 * - **文本级**（兜底）：读源码文本断言某处**必须出现** `region` —— 用于那些
 *   「一构造就要拖 20 个依赖」的接线点（`index.ts` 的 slots 回调、RPC 的凭据写入）。
 *   文本级断言确实脆，但它挡的是**类别**（漏传字段），不是具体实现。
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { AggregateAdapter as _UnusedGuard } from '../../src/aggregate-adapter.js'

const read = (rel: string): string => readFileSync(new URL(`../../src/${rel}`, import.meta.url), 'utf8')

describe('★★★ 接线：推理槽必须把 region 带到 adapter（P0-1）', () => {
  it('★★★ `index.ts` 的 modelscope slots 回调 return 里必须有 region（漏了 = 面板重测绿、发消息 401）', () => {
    const src = read('index.ts')
    // 取「modelscope 的 slots」那一段：从 `as ModelscopeCredential` 往前到下一个 `}))`
    // 锚点用「modelscope 槽里那句 apiKey 取值」——比 `as ModelscopeCredential` 唯一
    const at = src.indexOf('apiKey: parsed.access_token')
    expect(at, '找不到 modelscope slots 接线点：结构已变，请同步本守卫').toBeGreaterThan(0)
    const window = src.slice(Math.max(0, at - 300), at + 900)
    // 判据是「这段 return 里出现了 region 的**取值**」，不追究写法
    const returnsRegion = /region:\s*'intl'/.test(window) && /return/.test(window)
    expect(
      returnsRegion,
      '模型槽没带 region ⇒ 国际账号的**推理请求**仍打国内站（probe 绿、发消息 401）',
    ).toBe(true)
  })
})

describe('★★★ 接线：目录链路必须把 region 传到 fetchRemoteCatalog（P0-2）', () => {
  it('★★★ adapter 调 `loadModelscopeCatalog` 时必须传 `slot.region`（漏传 = 目录恒国内、缓存键恒 cn）', () => {
    const src = read('modelscope-adapter.ts')
    const at = src.indexOf('await loadModelscopeCatalog(')
    expect(at, '找不到目录调用点：结构已变，请同步本守卫').toBeGreaterThan(0)
    const window = src.slice(at, at + 500)
    expect(
      /slot\.region/.test(window),
      '目录链路没传 region ⇒ 国际账号的模型目录仍来自国内站，且缓存键恒 cn（切站串目录）',
    ).toBe(true)
  })
})

describe('★★★ 接线：编辑 Key 必须保住 region（P1-1）', () => {
  it('★★★ `setApiKey` 的**两处** credentials.set 都必须写 region（set 是整值替换，漏了就把国际账号退回国内）', () => {
    const src = read('modelscope-rpc.ts')
    // 只取 setApiKey 分支（到下一个 case 为止）
    const start = src.indexOf("case 'modelscope.setApiKey'")
    expect(start, '找不到 setApiKey 分支').toBeGreaterThan(0)
    const end = src.indexOf("case '", start + 10)
    const block = src.slice(start, end === -1 ? undefined : end)
    const sets = block.split('credentials.set(').slice(1)
    expect(sets.length, 'setApiKey 分支里的 credentials.set 数量变了，请同步本守卫').toBeGreaterThanOrEqual(2)
    for (const seg of sets) {
      expect(
        // ⚠️ 判据必须是**取值** `region: 'intl'`，不能用字样 `region` ——
        //    周围注释里本来就有 region 字样，那样删掉实现仍然全绿（变异 M3 实测踩过）
        /region:\s*'intl'/.test(seg.slice(0, 500)),
        '有一处 credentials.set 没写 region ⇒ 改 Key 后国际账号静默退回国内站',
      ).toBe(true)
    }
  })
})

describe('★★★ 接线：凭据 ref 恢复时必须还原 canonical id（P2）', () => {
  it('★★★ `_INTL` 后缀要还原成 `-intl`（否则恢复出的 id 与 canonical 不一致 ⇒ 旧账号变孤儿）', () => {
    const src = read('jet-hub-store.ts')
    expect(
      /_intl\$\//.test(src) && /-intl/.test(src),
      '恢复路径没把 `_INTL` 转成 `-intl` ⇒ 恢复出的账号 id 与 `modelscopeSlotNamesOf` 不一致',
    ).toBe(true)
  })
})

/**
 * ⚠️ 本文件的文本级断言**不是**在测「有没有写字符串」——
 * 每条都指向一个**已被实测证明会静默失效**的接线点（见文件头表格）。
 * 若将来结构变化导致锚点失效，断言会**失败并提示同步**，而不是静默跳过。
 */
void _UnusedGuard

/**
 * ★★★ 对抗审计（2026-12-04）用 9 组变异实测出的**假绿缺口**：
 * 「余额+签到 region 强制国内」「addAccount 不写 region」「checkin 强制国内」
 * 三组改坏实现后**全部 79 passed**。下面三条专补这些接线点。
 */
describe('★★★ 对抗审计补漏：三条「改坏仍全绿」的接线点', () => {
  it('★★★ `addAccount` 必须把 region 写进凭据（不写 ⇒ 加的是国际站、跑的是国内站）', () => {
    const src = read('modelscope-rpc.ts')
    const at = src.indexOf("case 'modelscope.addAccount'")
    expect(at, '找不到 addAccount 分支').toBeGreaterThan(0)
    const end = src.indexOf("case '", at + 10)
    const block = src.slice(at, end === -1 ? undefined : end)
    expect(
      /region:\s*'intl'|\.\.\.region\s*===\s*'intl'/.test(block),
      'addAccount 没把 region 写进凭据 ⇒ 该账号后续所有请求都按国内站发（面板上看不出来）',
    ).toBe(true)
  })

  it('★★★ 余额链路必须按 `modelscopeSiteOf(...)` 取 host 与 referer（硬编码 .cn ⇒ 国际账号积分永远失败）', () => {
    const src = read('modelscope-credits.ts')
    expect(/modelscopeSiteOf\(credential\?\.region\)\.balanceUrl/.test(src), '余额 URL 没按站点').toBe(true)
    expect(/modelscopeSiteOf\(credential\?\.region\)\.siteBase/.test(src), 'Referer / 文案没按站点').toBe(true)
    // 反例：出现硬编码的 .cn 站点根就说明又写死了
    expect(/referer:\s*'https:\/\/www\.modelscope\.cn/.test(src), 'Referer 又硬编码回 .cn').toBe(false)
  })

  it('★★★ 签到链路必须把 region 透传给 web 读取（否则国际账号签到打到国内站）', () => {
    const src = read('modelscope-checkin.ts')
    expect(/modelscopeSiteOf\(region\)\.siteBase/.test(src), '签到 URL 没按站点').toBe(true)
    // 硬编码站点常量必须已经不存在
    expect(/MODELSCOPE_SITE\s*=/.test(src), '又出现了硬编码的站点常量').toBe(false)
    // 调用方必须把 region 透下去
    expect(/readModelscopeWeb\([^)]*region\s*\)/.test(src), '签到内部没透传 region').toBe(true)
  })
})
