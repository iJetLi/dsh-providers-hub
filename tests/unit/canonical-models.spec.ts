import { describe, expect, it } from 'vitest'
import { buildVirtualModels } from '../../src/aggregate-catalog.js'
import { TELEAGENT_MODELS } from '../../src/teleagent-product.js'
import { TeleagentAdapter } from '../../src/teleagent-adapter.js'
import {
  EXCLUDED_ALIASES,
  canonicalDisplayName,
  canonicalKeyFor,
  channelOf,
  normalizeModelKey,
  normalizeNameKey,
} from '../../src/canonical-models.js'

describe('normalizeModelKey：命名空间与前缀', () => {
  // ⚠️ 2026-12-24 用户定案推翻旧行为：免费与付费**必须分池**（互不顶替），
  //    因此 `cline-free/x` 与 `x:free` 不再剥成付费键，而是保留/归一到 `-free` 独立键。
  it('免费命名空间与 `:free` 归一到 `-free` 独立键，不混入付费键', () => {
    expect(normalizeModelKey('cline-free/deepseek-v4.1-flash')).toBe('deepseek-v4-1-flash-free')
    expect(normalizeModelKey('deepseek/deepseek-v4.1-flash')).toBe('deepseek-v4-1-flash')
    expect(normalizeModelKey('cline-pass/deepseek-v4.1-flash')).toBe('deepseek-v4-1-flash')
    expect(normalizeModelKey('kimi-k2.6:free')).toBe('kimi-k2-6-free')
  })

  it('剥 raccoon 的 `sn-` 前缀', () => {
    expect(normalizeModelKey('sn-glm-5-3')).toBe('glm-5-3')
    expect(normalizeModelKey('sn-deepseek-v4-1-flash')).toBe('deepseek-v4-1-flash')
  })

  it('全小写', () => {
    expect(normalizeModelKey('MiniMax-M3')).toBe('minimax-m3')
    expect(normalizeModelKey('GLM-5.3')).toBe('glm-5-3')
  })
})

describe('normalizeModelKey：版本结构必须保留（T1 / T2 / T3）', () => {
  it('点号转连字符，但 `v4.1` 与 `v4` 不相等', () => {
    expect(normalizeModelKey('deepseek-v4.1-flash')).toBe('deepseek-v4-1-flash')
    expect(normalizeModelKey('deepseek-v4-flash')).toBe('deepseek-v4-flash')
    expect(normalizeModelKey('deepseek-v4.1-flash'))
      .not.toBe(normalizeModelKey('deepseek-v4-flash'))
  })

  it('日期快照不并入无后缀版本（loomy 的 0731 是冻结快照）', () => {
    expect(normalizeModelKey('deepseek-v4-flash-0731')).toBe('deepseek-v4-flash-0731')
    expect(normalizeModelKey('deepseek-v4-flash-0731'))
      .not.toBe(normalizeModelKey('deepseek-v4-flash'))
  })

  it('workbuddy 的 `-sg` 与普通版不合并（展示名逐字相同也不行）', () => {
    expect(normalizeModelKey('deepseek-v4.1-flash')).toBe('deepseek-v4-1-flash')
    expect(normalizeModelKey('deepseek-v4.1-flash-sg')).toBe('deepseek-v4-1-flash-sg')
    expect(normalizeModelKey('deepseek-v4.1-flash'))
      .not.toBe(normalizeModelKey('deepseek-v4.1-flash-sg'))
    // ⚠️ 上面三条都只走 id 通道，**证明不了 workbuddy 声明的是哪条通道**
    // （若被误声明为 name，它们照样全绿）。必须直接断言通道本身。
    expect(channelOf('workbuddy')).toBe('id')
    // 对照断言：这两个 id 对应的模型**共享同一个展示名**（逐字都是
    // `Deepseek-V4.1-Flash`，`-sg` 区分不出来），故 name 通道无法区分二者 ——
    // 这正是 workbuddy 必须走 id 的原因。下面的 keyVia 是 Task 2 `canonicalKeyFor`
    // 的通道分派在本用例内的最小替身，只为把「走哪条通道」变成可执行事实：
    // 正确实现（id 通道）⇒ 两键不同；误写成 name 通道 ⇒ 两键相同而**变红**。
    const keyVia = (provider: string, id: string, displayName: string): string =>
      channelOf(provider) === 'id' ? normalizeModelKey(id) : normalizeNameKey(displayName)
    const SHARED_DISPLAY_NAME = 'Deepseek-V4.1-Flash'
    expect(keyVia('workbuddy', 'deepseek-v4.1-flash', SHARED_DISPLAY_NAME))
      .not.toBe(keyVia('workbuddy', 'deepseek-v4.1-flash-sg', SHARED_DISPLAY_NAME))
  })

  it('`-official` 后缀保守保留（不并入无后缀版本）', () => {
    expect(normalizeModelKey('DeepSeek-V4-Flash-Official')).toBe('deepseek-v4-flash-official')
    expect(normalizeModelKey('DeepSeek-V4-Flash-Official'))
      .not.toBe(normalizeModelKey('DeepSeek-V4-Flash'))
  })
})

describe('normalizeNameKey：先剥倍率后缀再归一（T9 / raccoon / loomy）', () => {
  it('剥 ` · x{n}` 倍率', () => {
    expect(normalizeNameKey('GLM-5-3 · x0.75')).toBe('glm-5-3')
    expect(normalizeNameKey('DeepSeek V4 Flash 0731 · x3.0')).toBe('deepseek-v4-flash-0731')
  })

  it('剥促销箭头形态，取整个后缀', () => {
    expect(normalizeNameKey('GLM-5-3-Flash · x0.2→x0.1')).toBe('glm-5-3-flash')
  })

  it('剥「免费」标注', () => {
    expect(normalizeNameKey('SenseNova-6.8-Flash · 免费')).toBe('sensenova-6-8-flash')
  })

  it('剥不带 `·` 的裸「免费」（独立于倍率剥离的那道闸门）', () => {
    // ⚠️ 上面那条走的是 `/\s*·.*$/`，`免费` 是被连在 ` · ` 里一起剥掉的，
    // `replace(/免费/g, '')` 根本没参与 —— 删掉它也照样绿。这条输入没有 `·`，
    // 专门锁住那条独立闸门：删掉它，本断言必红。
    expect(normalizeNameKey('SenseNova-6.8-Flash 免费')).toBe('sensenova-6-8-flash')
  })

  it('空格转连字符（buddy 系的 PascalCase 展示名）', () => {
    expect(normalizeNameKey('Deepseek-V4.1-Flash')).toBe('deepseek-v4-1-flash')
  })

  it('裸 id 形态的展示名与 id 通道结果一致', () => {
    expect(normalizeNameKey('deepseek-v4-flash')).toBe('deepseek-v4-flash')
  })
})

describe('主通道声明（T4：qoder 的 id 是内部代号）', () => {
  it('qoder / qodercn 走 name 通道，其余走 id 通道', () => {
    expect(channelOf('qoder')).toBe('name')
    expect(channelOf('qodercn')).toBe('name')
    expect(channelOf('buddy')).toBe('id')
    expect(channelOf('raccoon')).toBe('id')
    expect(channelOf('minimax')).toBe('id')
    expect(channelOf('lobsterai')).toBe('id')
    expect(channelOf('trae')).toBe('id')
    expect(channelOf('unknown-provider')).toBe('id')
  })

  it('说明性回归：qoder 的 id 通道确实无信息，name 通道才有', () => {
    // ⚠️ 这里原先有三条 `not.toBe` 不等式（`gfmodel` vs `gmodel` vs `dfmodel`）——
    // 它们是**近同义反复**（全分支终审 M1）：`normalizeModelKey` 只做小写 / 剥前缀 /
    // 点号转连字符，三个本就不同的 token 在**任何**合理实现下都不相等 ⇒ 断言恒真，
    // 证伪不了「qoder 走 id 也可行」。
    //
    // 改成**能区分两条通道**的对照：id 通道对这三个内部代号给出**三个互不相同的键**
    //（⇒ 跨渠道聚合完全不发生），而 name 通道能把它们**接到同一个真实模型键**上。
    // 判据是「两条通道的**结论不同**」，而不是「三个字符串不相等」。
    const idKeys = ['gfmodel', 'gmodel'].map((id) => normalizeModelKey(id))
    const nameKeys = ['GLM-5.3-Flash', 'GLM-5.3'].map((name) => normalizeNameKey(name))
    // id 通道：不同代号 ⇒ 不同键（这就是「走 id 通道则无法聚合」的证据）
    expect(new Set(idKeys).size).toBe(idKeys.length)
    // name 通道：真实展示名能归一（且与 id 通道的结论不同）
    expect(nameKeys[0]).toBe('glm-5-3-flash')
    expect(nameKeys[1]).toBe('glm-5-3')
    expect(nameKeys[0]).not.toBe(idKeys[0])
    // ⇒ 故 qoder 必须声明 name 通道（这一条才是判据本身）。
    expect(channelOf('qoder')).toBe('name')
    // 而 name 通道能把内部代号接回真实模型键（id 通道做不到这件事）。
    expect(normalizeNameKey('GLM-5.3-Flash')).toBe('glm-5-3-flash')
  })

  /**
   * ⚠️⚠️ **accio 与 qoder 同因，必须走 `name` 通道**（用户要求，2026-10-13）。
   *
   * 用户的诉求原文：「accio 的 qwen3.8-flash，聚合当中的 qwen3.8-flash 轮换列表里要有」。
   *
   * accio 的 `modelCode` 是 `1Drift-F8hS3mK7pL2n` 这种**内部代号**（逐字实测，
   * 见 `docs/agent-notes/providers-accio.md` §7）—— 与 qoder 的 `gfmodel`
   * **完全同型**。走 id 通道的后果实测：
   *
   * | 通道 | accio 的 Qwen 3.8 Flash 归到 | 与 loomy/qoder/trae 同键？ |
   * |---|---|---|
   * | `id`（默认） | `1drift-f8hs3mk7pl2n` | ❌ 各成一个孤立虚拟模型 |
   * | `name` | `qwen-3-8-flash` | ✅ 与三家同一个 |
   *
   * ⚠️ **这不是「省事」的开关**：`PRIMARY_CHANNEL` 的注释已写明「不要为了省事把
   * qoder 改成 id」—— 本条是同一判据在 accio 上的**再应用**，判据是
   * 「**该渠道的 id 对人类与其它渠道都无信息**」，而不是「哪个方便」。
   */
  it('★ accio 走 name 通道（它的 modelCode 是内部代号，与 qoder 同因）', () => {
    expect(channelOf('accio')).toBe('name')
  })

  /**
   * ⚠️ 腾讯 Marvis（2026-11-09）：`deepseek-v4-pro-external` 是**服务端自动路由槽位** ——
   * id 本身**不携带模型身份**，且会随上游路由策略变化。2026-12-23 起展示名 = 槽位 id。
   * 二轮审查指出：按 2026-11-14 旧探针把 `deepseek-v4-pro-external` / `main-auto`
   * 显式映射到 `deepseek-v4-1-flash` 与 magpie 新目录命名相悖 ⇒ 已撤回显式映射，
   * 11 个槽位各自独立（后续要归并必须先逐槽实测 `response.model`）。
   */
  it('★ marvis 走 name 通道（deepseek-v4-pro-external 是自动路由槽位，id 不携带模型身份）', () => {
    expect(channelOf('marvis')).toBe('name')
  })

  it('★ marvis 不登记显式映射：11 个槽位各自独立（二轮审查撤回了旧 pro/main-auto → flash 映射）', () => {
    const codeartsKey = canonicalKeyFor('codearts', 'deepseek-v4.1-flash', 'DeepSeek V4.1 Flash')?.key
    const pro = canonicalKeyFor('marvis', 'deepseek-v4-pro-external', 'deepseek-v4-pro-external')
    expect(pro?.key).toBe('deepseek-v4-pro-external')
    expect(pro?.key).not.toBe(codeartsKey)
    expect(pro?.via).toBe('id')
    expect(canonicalKeyFor('marvis', 'main-auto', 'main-auto')?.key).toBe('main-auto')
    expect(
      canonicalKeyFor('marvis', 'deepseek-v4.1-flash-external', 'deepseek-v4.1-flash-external')?.key,
    ).toBe('deepseek-v4-1-flash-external')
    expect(
      canonicalKeyFor('marvis', 'deepseek-v4.1-flash-official', 'deepseek-v4.1-flash-official')?.key,
    ).toBe('deepseek-v4-1-flash-official')
    expect(
      canonicalKeyFor('marvis', 'hunyuan-turbos-vision', 'hunyuan-turbos-vision')?.key,
    ).toBe('hunyuan-turbos-vision')
  })

  it('★ 回归：accio 的 Qwen 3.8 Flash 必须与 loomy / qoder / trae 归到同一个键', () => {
    // ⚠️ 判据是「**跨渠道同键**」，不是「字符串相等」—— 后者是近同义反复
    //    （见上面那条用例的注释：全分支终审 M1 已删过一组这种断言）。
    //
    // ⚠️⚠️ **键名是 `qwen3-8-flash`（无连字符），不是 `qwen-3-8-flash`** ——
    //    这是实测的既有事实，不是笔误：loomy / trae / qoder 三家**都**走 **id 通道**
    //    且 id 形如 `qwen3.8-flash` ⇒ `normalizeModelKey` 只转点号、**不插连字符**
    //    ⇒ 得 `qwen3-8-flash`。而 accio 走 name 通道得 `qwen-3-8-flash`（**多一个
    //    连字符**，因为展示名里 `Qwen 3.8` 的空格被转成了连字符）。
    //    ⇒ 两者**看起来像同一个模型但键不同** ⇒ 会被拆成两个虚拟模型
    //    ⇒ accio 必须在 `CANONICAL_OVERRIDES` 里显式指到既有键上。
    //
    // ⚠️⚠️ **`realId` 必须传 accio 的「对外 id」（slug），不是上游 `modelCode`**：
    //    聚合读的是 `ctx.llm.listModels(provider)` 返回的 **`id`**，而 accio 的对外
    //    id 自 2026-10-13 起就是 slug（见 `accio-adapter.ts` 的 `accioModelIdOf`）。
    //    ⇒ 这条用例原先传 `'1Drift-F8hS3mK7pL2n'` 是**旧形态**，测的是一个聚合
    //    实际收不到的场景；补丁的索引键也因此必须跟着改成 slug（否则静默失配）。
    const KEY = 'qwen3-8-flash'
    // ① accio：走 name 通道，但经**显式补丁**归到与三家相同的键。
    expect(canonicalKeyFor('accio', 'qwen-3-8-flash', 'Qwen 3.8 Flash · x0.03')?.key).toBe(KEY)
    // ② loomy / trae / qoder：既有行为，**逐字不变**（本补丁不得动它们）。
    expect(canonicalKeyFor('loomy', 'qwen3.8-flash', 'qwen 3.8 flash · x0.8')?.key).toBe(KEY)
    expect(canonicalKeyFor('trae', 'qwen3.8-flash', 'Qwen3.8-Flash · x0.08')?.key).toBe(KEY)
    expect(canonicalKeyFor('qoder', 'qfmodel', 'Qwen3.8-Flash')?.key).toBe(KEY)
    // ⇒ 四家同一个键 ⇒ 聚合里这一个虚拟模型的候选表会**同时含 accio**。
    //    这就是用户要的「轮换列表里要有 accio」。
  })

  it('★ accio 的 Qwen 3.8 Max 与 loomy 同键（连字符形态本来就一致，无需补丁）', () => {
    // ⚠️ 与 Flash **不同**：这一条的连字符形态恰好一致（loomy 的 id 是
    //    `qwen-3.8-max`，本来就带连字符）⇒ 不需补丁也能归并。
    //    把它单独锁住，是为了说明「补丁只加在**确实对不上**的那些上」，
    //    而不是把 accio 整表无差别映射（那会遮住将来真实的对不上）。
    // ⚠️ realId 传**对外 id（slug）** —— 聚合实际收到的就是这个（见上一条用例的说明）。
    expect(canonicalKeyFor('accio', 'qwen-3-8-max', 'Qwen 3.8 Max · x0.44')?.key)
      .toBe(canonicalKeyFor('loomy', 'qwen-3.8-max', 'qwen 3.8 max · x12.0')?.key)
  })

  it('★ accio 独有的模型（Qwen 3.8 27B / 3.5 A3B / Standard …）自成键，不得被强行并入别家', () => {
    // ⚠️ 方向是**宁可拆开也不误并**：这些在上游是**独立的模型**（27B 与 A3B 是不同
    //    规格）。把它们猜着并进 `qwen-3-8-flash` 会让请求打到**错的模型**且无提示
    //    —— 与 `CANONICAL_OVERRIDES` 的「每条都必须有实测依据」同一条铁律。
    // ⚠️ 第一列是**对外 id（slug）**，即 `accioModelIdOf` 的产物 / 聚合收到的 realId。
    for (const [slug, name, key] of [
      ['qwen-3-8-27b', 'Qwen 3.8 27B · x0.013', 'qwen-3-8-27b'],
      ['qwen-3-5-a3b', 'Qwen 3.5 A3B · x0.13', 'qwen-3-5-a3b'],
      ['standard', 'Standard · x0.13', 'standard'],
      ['professional', 'Professional · x1', 'professional'],
      ['ultimate', 'Ultimate · x2.8', 'ultimate'],
    ] as const) {
      expect(canonicalKeyFor('accio', slug, name)?.key, name).toBe(key)
    }
  })

  it('★ 反向对照：若 accio 误走 id 通道，它会自成一个孤立键（故 name 是必需的）', () => {
    const idKey = normalizeModelKey('1Drift-F8hS3mK7pL2n')
    const nameKey = normalizeNameKey('Qwen 3.8 Flash')
    // 两个结论**不同** ⇒ 走错了就无法聚合（这条才是「为什么必须 name」的判据）。
    expect(idKey).not.toBe(nameKey)
    // 且 id 通道那个键**不是**任何已登记的真实模型（它是上游代号）。
    expect(canonicalDisplayName(idKey)).toBe(idKey)
    // 而 name 通道能把 accio 接回真实模型键。
    expect(nameKey).toBe('qwen-3-8-flash')
  })
})

describe('排除集（T11：抽象别名不是真实模型）', () => {
  it('workbuddy 的抽象路由别名在排除集里', () => {
    for (const id of ['default-model', 'fast-model', 'balanced-model', 'primary-model', 'deep-model']) {
      expect(EXCLUDED_ALIASES.has(id), `${id} 应在排除集`).toBe(true)
    }
  })

  it('qoder 的 auto 在排除集里（它是抽象模式，不是模型）', () => {
    expect(EXCLUDED_ALIASES.has('auto')).toBe(true)
  })

  it('真实模型不在排除集里', () => {
    expect(EXCLUDED_ALIASES.has('deepseek-v4.1-flash')).toBe(false)
    expect(EXCLUDED_ALIASES.has('glm-5.3')).toBe(false)
  })
})

describe('canonicalKeyFor：主通道 + 补丁', () => {
  it('id 通道（buddy）：直接用 id', () => {
    expect(canonicalKeyFor('buddy', 'deepseek-v4.1-flash', 'Deepseek-V4.1-Flash'))
      .toEqual({ key: 'deepseek-v4-1-flash', via: 'id' })
  })

  it('name 通道（qoder）：id 是代号时用展示名', () => {
    expect(canonicalKeyFor('qoder', 'gfmodel', 'GLM-5.3-Flash'))
      .toEqual({ key: 'glm-5-3-flash', via: 'name' })
    expect(canonicalKeyFor('qodercn', 'dfmodel', 'DeepSeek-Flash'))
      .toEqual({ key: 'deepseek-flash', via: 'name' })
  })

  it('raccoon：id 剥 `sn-` 后与展示名一致', () => {
    expect(canonicalKeyFor('raccoon', 'sn-glm-5-3', 'GLM-5-3 · x0.75'))
      .toEqual({ key: 'glm-5-3', via: 'id' })
  })

  it('补丁优先于两个通道（lobsterai 的远端专有 id）', () => {
    // lobsterai 的 deepseek-flash 是远端专有 id，展示名叫 DeepSeek-V4.1-Flash。
    // id 通道会给出 `deepseek-flash`（与 V4.1 Flash 无字面关系），故必须靠补丁。
    expect(canonicalKeyFor('lobsterai', 'deepseek-flash', 'DeepSeek-V4.1-Flash'))
      .toEqual({ key: 'deepseek-v4-1-flash', via: 'patch' })
  })

  it('补丁不覆盖未登记的 id（lobsterai 的旧模型仍走各自通道）', () => {
    const got = canonicalKeyFor('lobsterai', 'deepseek-v4-flash', 'deepseek-v4-flash')
    expect(got?.key).toBe('deepseek-v4-flash')
    expect(got?.via).toBe('id')
  })

  it('抽象别名返回 undefined（不归入任何虚拟模型）', () => {
    expect(canonicalKeyFor('workbuddy', 'default-model', 'Auto')).toBeUndefined()
    expect(canonicalKeyFor('qoder', 'auto', 'Auto')).toBeUndefined()
  })

  it('name 通道算出的键落在排除集里时也必须拒绝（防与 auto 撞名）', () => {
    // ⚠️ 真实风险：qoder 走 name 通道。若某条目的**展示名**归一成 `auto`
    // 而它的 id 不是 `auto`，只查 id 的实现会放行它 ⇒ 产出一个 key === 'auto'
    // 的虚拟模型 ⇒ 与 AGGREGATE_AUTO_MODEL 撞名 ⇒ DSH 的 listModels 因 id 重复
    // 抛 INVALID_CATALOG，**整个聚合目录不可用**。
    // 这条用「id 不是 auto、展示名是 Auto」构造，正好绕开 id 检查。
    expect(canonicalKeyFor('qoder', 'some-internal-key', 'Auto')).toBeUndefined()
    expect(canonicalKeyFor('qodercn', 'some-internal-key', 'Auto')).toBeUndefined()
    // 对照：同样的 id 配一个正常展示名 → 正常归入（证明拒绝的原因是展示名，不是 id）
    expect(canonicalKeyFor('qoder', 'some-internal-key', 'GLM-5.3')?.key).toBe('glm-5-3')
  })
})

describe('规范展示名', () => {
  it('已登记的键给出官方写法', () => {
    expect(canonicalDisplayName('deepseek-v4-1-flash')).toBe('DeepSeek V4.1 Flash')
    expect(canonicalDisplayName('glm-5-3-flash')).toBe('GLM-5.3-Flash')
    expect(canonicalDisplayName('kimi-k3')).toBe('Kimi-K3')
  })

  it('未登记的键回退为键本身（不编造展示名）', () => {
    expect(canonicalDisplayName('some-unknown-model')).toBe('some-unknown-model')
  })

  it('从 TeleAgent 真实九档展示名与免费标志派生规范键和展示名', () => {
    const expected: Record<string, { key: string; display: string }> = {
      'chat-pro': { key: 'chat-pro', display: '智能 (TeleAgent)' },
      'chat-flagship': { key: 'chat-flagship', display: '旗舰 (TeleAgent)' },
      'chat-flash': { key: 'chat-flash', display: '极速 (TeleAgent)' },
      'xing4.1-preview': { key: 'xing4-1-preview-free', display: 'Xing4.1-Preview (免费)' },
      'qwen4-max': { key: 'qwen4-max', display: 'Qwen4-Max' },
      'kimi-k3.1-pro-a': { key: 'kimi-k3-1-pro-a', display: 'Kimi K3.1 Pro (TeleAgent)' },
      'deepseek-v4.1-flash-1214-53zmyk': {
        key: 'deepseek-v4-1-flash-1214-53zmyk', display: 'DeepSeek V4.1 Flash 1214 (TeleAgent)',
      },
      'chat-lite': { key: 'chat-lite', display: '经典轻量 (Lite · TeleAgent)' },
      'chat-nano': { key: 'chat-nano', display: '经典极简 (Nano · TeleAgent)' },
    }
    expect(TELEAGENT_MODELS).toHaveLength(9)
    const items = new TeleagentAdapter({ slots: async () => [] }).listAllModels()
    expect(items).toHaveLength(9)
    expect(items.map((item) => item.id)).toEqual(TELEAGENT_MODELS.map((model) => model.id))
    for (const item of items) {
      const result = canonicalKeyFor('teleagent', item.id, item.name, item.isFree ? { isFree: true } : undefined)
      expect(result, item.id).toBeDefined()
      const key = result!.key
      const display = canonicalDisplayName(key)
      expect({ key, display }, item.id).toEqual(expected[item.id])
      expect(display).not.toBe(key)
    }
  })

  it('★★ TeleAgent 九档的规范键都有可读展示名（且均不等于裸键）', () => {
    const expected: ReadonlyArray<readonly [key: string, display: string]> = [
      ['chat-pro', '智能 (TeleAgent)'],
      ['chat-flagship', '旗舰 (TeleAgent)'],
      ['chat-flash', '极速 (TeleAgent)'],
      ['xing4-1-preview', 'Xing4.1-Preview'],
      ['xing4-1-preview-free', 'Xing4.1-Preview (免费)'],
      ['kimi-k3-1-pro-a', 'Kimi K3.1 Pro (TeleAgent)'],
      ['deepseek-v4-1-flash-1214-53zmyk', 'DeepSeek V4.1 Flash 1214 (TeleAgent)'],
      ['chat-lite', '经典轻量 (Lite · TeleAgent)'],
      ['chat-nano', '经典极简 (Nano · TeleAgent)'],
    ]
    expect(expected).toHaveLength(9)
    for (const [key, display] of expected) {
      expect(canonicalDisplayName(key), key).toBe(display)
      expect(canonicalDisplayName(key), key).not.toBe(key)
    }
    expect(canonicalDisplayName('qwen4-max')).toBe('Qwen4-Max')
  })
})

describe('★ M9：原型链键不得被当成登记项（全分支终审）', () => {
  // ⚠️ `CANONICAL_NAMES` / `CANONICAL_OVERRIDES` 都是**普通对象字面量** ⇒ 沿原型链
  // 可命中 `constructor` / `toString` / `valueOf` / `hasOwnProperty` / `__proto__`。
  // 修前实测 `typeof canonicalDisplayName('constructor') === 'function'`
  // （返回的是 **`Object` 构造函数**，不是字符串）⇒ DSH 的 `listModels` 校验要求
  // `name` 是非空字符串 ⇒ 抛 `INVALID_CATALOG` ⇒ **整个聚合目录不可用**。
  // 可达性：模型 id 来自各渠道 listModels()，其中 cline 会透传远端 id，是唯一注入面。
  const PROTO_KEYS = ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__', 'isPrototypeOf']

  it('canonicalDisplayName 对原型链键回退为键本身（返回字符串，不是函数）', () => {
    for (const key of PROTO_KEYS) {
      const name = canonicalDisplayName(key)
      expect(typeof name).toBe('string')
      expect(name).toBe(key)
    }
  })

  it('canonicalKeyFor 不会把原型链 provider 当成有补丁（**可达路径**）', () => {
    // ⚠️⚠️ 本条最初写成 `provider='buddy'`，实测是**同义反复**（任何实现都过）：
    //    补丁表里根本没有 `buddy` 这个键 ⇒ `CANONICAL_OVERRIDES['buddy']` 是
    //    `undefined` ⇒ `?.[realId]` 直接短路，原型链根本没被走到。
    //    反向验证（把 `Object.hasOwn` 去掉）时它**没变红**，才发现这一点。
    //
    // 真正可达的形态（实测）：`provider = 'constructor'` ⇒
    // `CANONICAL_OVERRIDES['constructor']` 沿原型链返回 **`Object` 构造函数**，
    // 而它**有自有属性** `name`（字符串 `'Object'`）与 `length`（数字 `1`）⇒
    // **修前**的代码会把 `'Object'` 当成补丁结果返回（`via: 'patch'`）——
    // 一个凭空出现的规范键，且它**不在任何渠道目录里**。
    const viaName = canonicalKeyFor('constructor', 'name', 'name')
    expect(viaName?.via).not.toBe('patch')

    // `length` 更极端：修前会把**数字 1** 当成 key（`typeof !== 'string'`）⇒
    // DSH 的 listModels 校验会抛 INVALID_CATALOG ⇒ 整个聚合目录不可用。
    const viaLength = canonicalKeyFor('constructor', 'length', 'length')
    if (viaLength !== undefined) {
      expect(typeof viaLength.key).toBe('string')
      expect(viaLength.via).not.toBe('patch')
    }
  })
})

describe('magicrew（超级麦吉国内站，2026-10-29）：qwen 归一化补丁', () => {
  /**
   * ⚠️⚠️ 与 accio 那条**逐格同形**，但成因相反：accio 是「id 是代号、展示名有空格」，
   * magicrew 是「**id 本身就带连字符**」。
   *
   * | 渠道 | 上游 id | 归一化后 | 与既有键同键？ |
   * |---|---|---|---|
   * | loomy / trae / qoder | `qwen3.8-flash` | `qwen3-8-flash` | —（既有键） |
   * | magicrew（不加补丁） | `qwen-3.8-flash` | `qwen-3-8-flash` | ❌ **多一个连字符** |
   *
   * ⇒ 同一模型两个键 ⇒ 聚合的「Qwen3.8-Flash 轮换列表」里看不到 magicrew
   *（症状**静默**：它只是不在候选表里）。故必须在 `CANONICAL_OVERRIDES` 里
   * 显式指到既有键。
   */
  it('★ magicrew 的 qwen-3.8-flash 被并到既有键 qwen3-8-flash（否则聚合里看不到它）', () => {
    // 上游 id 带连字符 ⇒ 归一化成 qwen-3-8-flash（多一个连字符）⇒ 与其它渠道分裂
    expect(canonicalKeyFor('magicrew', 'qwen-3.8-flash', 'Qwen3.8 Flash')?.key)
      .toBe('qwen3-8-flash')
    // 判据是**跨渠道同键**（不是字符串相等）：与 loomy 的既有键逐字相同。
    expect(canonicalKeyFor('magicrew', 'qwen-3.8-flash', 'Qwen3.8 Flash')?.key)
      .toBe(canonicalKeyFor('loomy', 'qwen3.8-flash', 'qwen 3.8 flash · x0.8')?.key)
    // 归属来源必须是 patch（人工实测结论），不是靠 id 通道撞出来的
    expect(canonicalKeyFor('magicrew', 'qwen-3.8-flash', 'Qwen3.8 Flash')?.via).toBe('patch')
    // 反面：其余 26 个不需要补丁，归一化结果本来就一致
    expect(canonicalKeyFor('magicrew', 'deepseek-v4.1-flash', 'DeepSeek V4.1 Flash')?.via)
      .toBe('id')
    // 且它的键与既有渠道逐字一致（否则「不登记」这句话就是空话）
    expect(canonicalKeyFor('magicrew', 'deepseek-v4.1-flash', 'DeepSeek V4.1 Flash')?.key)
      .toBe(canonicalKeyFor('buddy', 'deepseek-v4.1-flash', 'Deepseek-V4.1-Flash')?.key)
  })
})

describe('autoclaw（智谱 AutoClaw，2026-11-16）：带渠道前缀的 id 必须指回既有键', () => {
  /**
   * 实测来源：用户实例 `/v1/models` 全量目录（337 条）里 autoclaw 只有 4 条，
   * 其中 2 条是**带 `zai_` / `zaicoding_` 前缀的 GLM**，展示名分别是
   * `GLM-5.3 Flash (AutoClaw)` 与 `GLM-5.3 (AutoClaw)`；而 buddy / codearts /
   * opencode / trae / workbuddy / zcode 六家的同模型键是 `glm-5-3-flash` /
   * `glm-5-3` ⇒ 不登记补丁就会在聚合里各成一条（同模型两条），且 autoclaw
   * 不在那六家的轮换候选里（静默：只是看不到）。
   */
  it('★ `zai_glm-5.3-flash` 归到既有键 `glm-5-3-flash`', () => {
    const got = canonicalKeyFor('autoclaw', 'zai_glm-5.3-flash', 'GLM-5.3 Flash (AutoClaw)')
    expect(got?.key).toBe('glm-5-3-flash')
    // 归属必须来自 patch（实测结论），不是 id 通道撞出来的
    expect(got?.via).toBe('patch')
    // 判据是「跨渠道同键」：与 buddy 的同模型逐字相同
    expect(got?.key).toBe(canonicalKeyFor('buddy', 'glm-5.3-flash', 'GLM-5.3-Flash')?.key)
  })

  it('★ `zaicoding_glm-5.3` 归到既有键 `glm-5-3`', () => {
    const got = canonicalKeyFor('autoclaw', 'zaicoding_glm-5.3', 'GLM-5.3 (AutoClaw)')
    expect(got?.key).toBe('glm-5-3')
    expect(got?.via).toBe('patch')
    expect(got?.key).toBe(canonicalKeyFor('buddy', 'glm-5.3', 'GLM-5.3')?.key)
  })

  it('★★★ 两个 Auto 不许被排除：聚合里必须各自成一条，且显示名是人类可读的', () => {
    // ⚠️ PR #89 初版把 `zai_auto` / `zai_auto-fast` 加进了 EXCLUDED_ALIASES，
    //    理由是「服务端抽象路由、语义为空」。三条实测证据推翻了它：
    //    ① 它们在远端目录里**真实存在**（`src/autoclaw-product.ts` 的对照表：
    //       远端 ✅ / 本表 ✅ / 数值逐格一致；反倒是 `zai_glm-5.3-flash` 才是
    //       「远端目录里没有」的那条）；
    //    ② 它们有**独立的能力声明 + 实测依据**：`zai_auto` 是
    //       `contextWindow 1048576 / maxOutputTokens 393216 / supportsImage true`，
    //       `zai_auto-fast` 是 `… / 131072 / true`（且是远端唯一明确声明
    //       `input: ["text","image"]` 的模型）；
    //    ③ 适配器把它们当**真实可调用模型**（`src/autoclaw-adapter.ts` 的
    //       `supportsImage` 实测、`maxTokens` 夹取）。
    //    而 `auto`（`AGGREGATE_AUTO_MODEL`）是**我们自己造**的聚合入口 id，
    //    显示名由 `autoModelInfo()` 单独给 ⇒ 两者不是同类。
    //
    //    排除的实际后果**不是合并、而是消失**：`canonicalKeyFor` 返回 undefined
    //    ⇒ `buildVirtualModels` 直接 `continue` ⇒ 该模型不进任何虚拟模型 ⇒
    //    用户在聚合选择器里再也选不到 autoclaw 的 Auto / Auto-Fast
    //    （直连不受影响，故症状静默）。端到端见下方 PR #89 的第二组用例。
    expect(canonicalKeyFor('autoclaw', 'zai_auto', 'Auto (AutoClaw)')?.key).toBe('zai_auto')
    expect(canonicalKeyFor('autoclaw', 'zai_auto-fast', 'Auto-Fast (AutoClaw)')?.key)
      .toBe('zai_auto-fast')
    // 直接钉死「不许进排除集」—— 上面两条断言在「恰好被别的通道救回来」时也会绿，
    // 这条不会。
    expect(EXCLUDED_ALIASES.has('zai_auto')).toBe(false)
    expect(EXCLUDED_ALIASES.has('zai_auto-fast')).toBe(false)
  })

  it('★★ `zai_auto` / `zai_auto-fast` 的聚合显示名必须人类可读（这才是真正要修的那个现象）', () => {
    // PR 初版真正想解决的是「聚合列表里出现 `zai_auto` 这种机器名」——
    // 那是**显示名**问题，正解在 CANONICAL_NAMES，不是删模型。
    // 名字取自 autoclaw 自己的 `name`（`AUTOCLAW_FALLBACK_MODELS`），如实转写。
    expect(canonicalDisplayName('zai_auto')).toBe('Auto (AutoClaw)')
    expect(canonicalDisplayName('zai_auto-fast')).toBe('Auto-Fast (AutoClaw)')
    // 反例守卫：不登记的话会退回 key 本身（即机器名），那正是被投诉的现象
    expect(canonicalDisplayName('zai_some_future_model')).toBe('zai_some_future_model')
  })

  it('⚠️ 不做「通用剥前缀」：带下划线的真实模型名不受影响', () => {
    // modelscope 的 `OpenGVLab/InternVL3_5-241B-A28B` 里下划线是**模型名的一部分**。
    // 若哪天有人把 autoclaw 这条补丁改写成「剥掉第一个下划线之前」的通用规则，
    // 这条会立刻变红。
    expect(canonicalKeyFor('modelscope', 'OpenGVLab/InternVL3_5-241B-A28B', 'InternVL3.5-241B-A28B (魔搭)')?.key)
      .toBe('internvl3_5-241b-a28b')
  })
})

describe('PR #89 端到端：autoclaw + autoclawintl 两站进聚合后，同模型必须合并、一条都不能丢', () => {
  /**
   * 这条用例是 PR #89 初版**完全没有的层次** —— 它 4 条用例全在 `canonicalKeyFor`
   * 层面，「改动能一直穿透到 `listModels` 而无人守」。而那次改动恰恰在
   * `buildVirtualModels` 的 `if (mapped === undefined) continue` 上把人删掉了。
   *
   * ⚠️ **必须两站一起测**：`AUTOCLAW` 与 `AUTOCLAW_INTL` 的 `fallbackModels` 是
   * 同一个 `AUTOCLAW_FALLBACK_MODELS`（`src/autoclaw-product.ts:399` / `:430`），
   * 两站都在 `AGGREGATE_CHANNELS` 里（`src/aggregate-adapter.ts:1410` / `:1418`）。
   * 只登记国内站的补丁会让国际站每条模型都退化成「带 `zai_` 前缀的孤儿虚拟模型」
   * —— 那正是本 PR 标题说要消除的症状，只是换了个位置。
   * 正向审计 P1-1 用同一份探针实测过：只登记国内 ⇒ 6 条里 2 条是孤儿。
   */
  const CAT = [
    { id: 'zai_glm-5.3-flash', name: 'GLM-5.3 Flash (AutoClaw)' },
    { id: 'zaicoding_glm-5.3', name: 'GLM-5.3 (AutoClaw)' },
    { id: 'zai_auto', name: 'Auto (AutoClaw)' },
    { id: 'zai_auto-fast', name: 'Auto-Fast (AutoClaw)' },
  ] as const
  const catalogs = {
    autoclaw: CAT,
    autoclawintl: CAT,
    buddy: [
      { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash' },
      { id: 'glm-5.3', name: 'GLM-5.3' },
    ],
  } as const

  it('★★★ 两个 GLM 三渠道合并、两个 Auto 两站合并，总 4 条且没有孤儿', () => {
    const models = buildVirtualModels(catalogs)
    const byKey = new Map(models.map((m) => [m.key, m]))

    // ① 两个 GLM：autoclaw + autoclawintl + buddy 三渠道
    expect(byKey.get('glm-5-3-flash')?.candidates.map((c) => c.provider))
      .toEqual(['autoclaw', 'autoclawintl', 'buddy'])
    expect(byKey.get('glm-5-3')?.candidates.map((c) => c.provider))
      .toEqual(['autoclaw', 'autoclawintl', 'buddy'])

    // ② 两个 Auto：两站合并（**不是**消失、也**不是**两条）
    expect(byKey.get('zai_auto')?.candidates.map((c) => `${c.provider}/${c.realId}`))
      .toEqual(['autoclaw/zai_auto', 'autoclawintl/zai_auto'])
    expect(byKey.get('zai_auto-fast')?.candidates.map((c) => `${c.provider}/${c.realId}`))
      .toEqual(['autoclaw/zai_auto-fast', 'autoclawintl/zai_auto-fast'])

    // ③ 总数 4：初版塌成 2（两个 Auto 消失）；只登记国内站是 6（两个孤儿）
    expect(models.map((m) => m.key).sort())
      .toEqual(['glm-5-3', 'glm-5-3-flash', 'zai_auto', 'zai_auto-fast'])

    // ④ 没有孤儿（唯一入口 `src/aggregate-catalog.ts:72` 的 `continue` 不会咬到谁）
    expect(models.filter((m) => m.candidates.length === 1)).toEqual([])

    // ⑤ 显示名人类可读（伪机器名不许出现在聚合列表里）
    expect(byKey.get('zai_auto')?.name).toBe('Auto (AutoClaw)')
    expect(byKey.get('zai_auto-fast')?.name).toBe('Auto-Fast (AutoClaw)')
  })

  it('★★★ 国际站的 GLM 也必须归到既有键（正向审计 P1-1：漏登记会制造新的「同模型两条」）', () => {
    // 只登记 `autoclaw` 时，`autoclawintl` 走 `via: id` 得到带前缀的键 ⇒
    // 自成一个单候选孤立虚拟模型，且 `glm-5-3-flash` 轮换列表里永远没有国际站。
    const intlFlash = canonicalKeyFor('autoclawintl', 'zai_glm-5.3-flash', 'GLM-5.3 Flash (AutoClaw)')
    const intlPro = canonicalKeyFor('autoclawintl', 'zaicoding_glm-5.3', 'GLM-5.3 (AutoClaw)')
    expect(intlFlash?.key).toBe('glm-5-3-flash')
    expect(intlFlash?.via).toBe('patch')
    expect(intlPro?.key).toBe('glm-5-3')
    expect(intlPro?.via).toBe('patch')
    // 反向腿：两站必须**逐字同键**（复制两份必然漂移，与 magicrewintl 那条同因）
    expect(intlFlash?.key).toBe(canonicalKeyFor('autoclaw', 'zai_glm-5.3-flash', 'GLM-5.3 Flash (AutoClaw)')?.key)
    expect(intlPro?.key).toBe(canonicalKeyFor('autoclaw', 'zaicoding_glm-5.3', 'GLM-5.3 (AutoClaw)')?.key)
  })

  it('★★ 「不做通用剥前缀」必须同时挡住「按渠道局部剥」（正向审计 P3-2 实测的无牙面）', () => {
    // 原第 4 条用例只钉住「改 `normalizeModelKey`」这条路线（M7 红）；
    // 如果有人在 `canonicalKeyFor` 里**按 provider** 剥首个 `_`，
    // 原用例全绿（M8 实测 42 passed）。这里把局部路线也钉死：
    // `normalizeModelKey` 把 `.` 转 `-`、但**下划线原样保留** ⇒ 未登记的带下划线 id
    // 得到的是「保留下划线」的键。若有人按 provider 剥掉首个 `_` 之前，这两条都会红。
    expect(canonicalKeyFor('autoclaw', 'foo_bar', 'Foo Bar')?.key).toBe('foo_bar')
    expect(canonicalKeyFor('autoclaw', 'zai_unknown_future', 'X')?.key).toBe('zai_unknown_future')
    // 真·带下划线的模型名不许被削（modelscope 的 `InternVL3_5-…` 就是这种）
    expect(canonicalKeyFor('modelscope', 'OpenGVLab/InternVL3_5-241B-A28B', 'InternVL3.5-241B-A28B (魔搭)')?.key)
      .toBe('internvl3_5-241b-a28b')
  })
})

describe('PR #89 对抗审计 D 域：补丁查找必须与排除集同口径（漏并 5 格 + 绕过 3 格）', () => {
  /**
   * 对抗审计实测的「同一函数两套口径」：排除集查 `realId` **和** `idKey`
   * （归一化后），而补丁查找原先**只查 raw `realId`**。上游只要换个书写形态，
   * 补丁就静默不命中 ⇒ 退回带 `zai_` 前缀的孤立键。
   *
   * ⚠️ 症状与「漏登记国际站」完全同型且静默：自成一个只有一个候选的虚拟模型，
   * 聚合轮换列表里永远看不到它。升级前后都零报错零日志。
   */
  it.each([
    ['ZAI_GLM-5.3-FLASH', 'glm-5-3-flash', '全大写'],
    ['zai_glm-5.3-flash:free', 'glm-5-3-flash-free', '带 :free 后缀'],
    ['zai_glm-5.3-flash ', 'glm-5-3-flash', '尾随空格'],
    ['ZAICODING_GLM-5.3', 'glm-5-3', '全大写'],
    ['zaicoding_glm-5.3:free', 'glm-5-3-free', '带 :free 后缀'],
    ['zaicoding_glm-5.3 ', 'glm-5-3', '尾随空格'],
  ])('★★★ 书写形态变体 %s 必须照样归到 %s（%s）', (realId, want) => {
    expect(canonicalKeyFor('autoclaw', realId, 'whatever')?.key).toBe(want)
    expect(canonicalKeyFor('autoclaw', realId, 'whatever')?.via).toBe('patch')
    // 国际站同形（两站共用同一个常量，漏一边就是静默缺陷）
    expect(canonicalKeyFor('autoclawintl', realId, 'whatever')?.key).toBe(want)
  })

  it('★★ 排除集必须是**精确匹配**，不许退化成前缀或子串（对抗审计 M24/M25 实测 42 全绿）', () => {
    // 若有人把 `EXCLUDED_ALIASES.has(x)` 改成 `[...EXCLUDED_ALIASES].some(e => x.startsWith(e))`
    // 或 `.includes(e)`，下面这几条会立刻红。
    const mustSurvive = ['zai_autox', 'zis_auto', 'zai_autofast', 'zai_auto_x', 'xauto', 'autox']
    for (const id of mustSurvive) {
      expect(canonicalKeyFor('autoclaw', id, id)?.key, `「${id}」被误排除了`).toBe(id)
    }
    // 对照：真别名仍然被排除（否则上面那组是恒真的）
    expect(canonicalKeyFor('workbuddy', 'auto', 'Auto')).toBeUndefined()
    expect(canonicalKeyFor('workbuddy', 'default-model', 'Auto')).toBeUndefined()
  })

  it('★★ 大小写不敏感是**排除集**的能力，不是补丁的（`:free` / 大写不得漏并）', () => {
    // 这条把「归一化腿」与「raw 腿」分开锁：上游给 `ZAI_AUTO`（大写）时，
    // 排除集靠 `idKey` 命中 ⇒ 必须仍被排除（不能因为大小写就放行成孤立模型）。
    expect(canonicalKeyFor('autoclaw', 'ZAI_AUTO', 'Auto (AutoClaw)')?.key).toBe('zai_auto')
    expect(canonicalKeyFor('workbuddy', 'AUTO', 'Auto')).toBeUndefined()
    expect(canonicalKeyFor('workbuddy', 'auto:free', 'Auto')).toBeUndefined()
  })

  it('★★ 不传 isFree 时，仅凭 id 字面免费标识（cline-free/ 命名空间）也必须分到 -free 池', () => {
    // ⚠️ 下游（部分调用方 / 旧数据）不会带 isFree；分池不能只靠选项那一路。
    expect(canonicalKeyFor('cline', 'cline-free/deepseek-v4.1-flash', 'DeepSeek V4.1 Flash')?.key)
      .toBe('deepseek-v4-1-flash-free')
    // 对照：付费命名空间 + 不传 isFree ⇒ 送进付费池（不能把整家 cline 都当免费）。
    expect(canonicalKeyFor('cline', 'cline-pass/deepseek-v4.1-flash', 'DeepSeek V4.1 Flash')?.key)
      .toBe('deepseek-v4-1-flash')
    expect(canonicalKeyFor('opencode', 'deepseek-v4.1-flash-free', 'DeepSeek V4.1 Flash Free')?.key)
      .toBe('deepseek-v4-1-flash-free')
    expect(canonicalKeyFor('buddy', 'deepseek-v4.1-flash', 'DeepSeek V4.1 Flash')?.key)
      .toBe('deepseek-v4-1-flash')
  })

  it('★★★ 免费与付费分池：免费池只收免费候选、付费池只收付费候选（2026-12-24 用户定案）', () => {
    const virtuals = buildVirtualModels({
      cline: [
        { id: 'cline-free/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash · 免费', isFree: true },
        { id: 'cline-pass/deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', isFree: false },
      ],
      opencode: [
        { id: 'deepseek-v4.1-flash-free', name: 'DeepSeek V4.1 Flash Free', isFree: true },
      ],
      buddy: [
        { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash' },
      ],
    })
    const paid = virtuals.find((v) => v.key === 'deepseek-v4-1-flash')
    const free = virtuals.find((v) => v.key === 'deepseek-v4-1-flash-free')
    expect(paid?.candidates.map((c) => `${c.provider}/${c.realId}`).sort()).toEqual([
      'buddy/deepseek-v4.1-flash',
      'cline/cline-pass/deepseek-v4.1-flash',
    ])
    expect(free?.candidates.map((c) => `${c.provider}/${c.realId}`).sort()).toEqual([
      'cline/cline-free/deepseek-v4.1-flash',
      'opencode/deepseek-v4.1-flash-free',
    ])
  })
})

describe('deepseek 的日期快照后缀（-1017 / -0813）：归到对应无后缀键', () => {
  /**
   * 实测来源（2026-11-16，**真发请求**，不是看名字推的）：
   *
   * | id | 结果 |
   * | --- | --- |
   * | `modelscope/…/DeepSeek-V4.1-Flash` | ❌ 502 ← 上游 400 `has no provider supported`（已下线） |
   * | `modelscope/…/DeepSeek-V4.1-Flash-1017` | ✅ 200 |
   * | `modelscope/…/DeepSeek-V4-Pro` | ❌ 502 ← 同上（已下线） |
   * | `modelscope/…/DeepSeek-V4-Pro-0813` | ✅ 200 |
   * | `codearts/deepseek-v4.1-flash` / `…-1017` | ✅ 两个都 200（两个独立条目，倍率不同） |
   *
   * ⚠️ 由此**不能**推出「无后缀 == 后缀」：modelscope 上无后缀已下线、后缀在服务；
   *    codearts 上两者并存（旧版/新版），且 `-0813` 属 benefit 组
   *    （`llm-adapter.ts` 实测「不能互相替代」）。
   *    结论只是：**后缀那条是该渠道当前在服务的同一个模型** ⇒ 归到同一虚拟模型。
   *
   * 另一条独立依据（用户实例 `/v1/models` 全量目录，337 条）：
   * - modelscope 同时给了 `…/DeepSeek-V4.1-Flash` 与 `…/DeepSeek-V4.1-Flash-1017`，
   *   两者展示名**逐字相同**（`DeepSeek-V4.1-Flash (魔搭)`）；
   * - opencode 的**无后缀** id 展示名就是 `DeepSeek V4.1 Flash 1017`；
   * - 只有 codearts 把 `-1017` 当独立模型（x0.12 vs x0.09）。
   *
   * ⇒ `-1017` 是 V4.1-Flash 的**当前版本号**，不是另一个模型。
   */
  it('★ codearts 的 `…-1017` 归到 `deepseek-v4-1-flash`', () => {
    const got = canonicalKeyFor('codearts', 'deepseek-v4.1-flash-1017', 'DeepSeek-V4.1-Flash-1017 · x0.12')
    expect(got?.key).toBe('deepseek-v4-1-flash')
    // 归属必须来自补丁（人工实测结论），不是 id 通道撞出来的
    expect(got?.via).toBe('patch')
    // 判据是「与同渠道无后缀版本同键」
    expect(got?.key).toBe(canonicalKeyFor('codearts', 'deepseek-v4.1-flash', 'DeepSeek-V4.1-Flash · x0.09')?.key)
  })

  it('★ modelscope 的带命名空间 id 也归到 `deepseek-v4-1-flash`', () => {
    // ⚠️ 补丁表按 realId **原文**精确匹配 —— 这条用例就是钉住「别名必须写全命名空间」，
    //    若有人把键简化成 `DeepSeek-V4.1-Flash-1017`，这里会变红。
    const got = canonicalKeyFor('modelscope', 'deepseek-ai/DeepSeek-V4.1-Flash-1017', 'DeepSeek-V4.1-Flash (魔搭)')
    expect(got?.key).toBe('deepseek-v4-1-flash')
    expect(got?.via).toBe('patch')
    expect(got?.key).toBe(canonicalKeyFor('modelscope', 'deepseek-ai/DeepSeek-V4.1-Flash', 'DeepSeek-V4.1-Flash (魔搭)')?.key)
  })

  it('★ modelscope 的 `…/DeepSeek-V4-Pro-0813` 归到 `deepseek-v4-pro`', () => {
    // 同型：modelscope 的 V4-Pro 只有 `-0813` 这条能调（无后缀那条实测 502/400 已下线），
    // 不并的话主行里挂着一个必然失败的候选，而能用的那条单独成一列。
    const got = canonicalKeyFor('modelscope', 'deepseek-ai/DeepSeek-V4-Pro-0813', 'DeepSeek-V4-Pro-0813 (魔搭)')
    expect(got?.key).toBe('deepseek-v4-pro')
    expect(got?.via).toBe('patch')
    expect(got?.key).toBe(canonicalKeyFor('modelscope', 'deepseek-ai/DeepSeek-V4-Pro', 'DeepSeek-V4-Pro (魔搭)')?.key)
  })

  it('⚠️ 只合并**已登记**的后缀：未登记的（0731 / -official）仍是独立键', () => {
    // 这条守卫钉的是「不许把补丁改写成通用剥 `-NNNN`」——
    // `deepseek-v4-flash-0731` 目前**没有**登记（V4-Flash 的另一个 build，
    // 是否并入等用户确认），一旦有人加通用剥离规则，这里会立刻变红。
    expect(canonicalKeyFor('modelscope', 'deepseek-ai/DeepSeek-V4-Flash-0731', 'DeepSeek-V4-Flash-0731 (魔搭)')?.key)
      .toBe('deepseek-v4-flash-0731')
    // 反过来：V4-Flash 无后缀那条仍然是它自己的键，没被 0731 拖走
    expect(canonicalKeyFor('buddy', 'deepseek-v4-flash', 'Deepseek-V4-Flash · x0.17')?.key)
      .toBe('deepseek-v4-flash')
    // badge 型后缀同理（trae 的官方通道，倍率不同）
    expect(canonicalKeyFor('trae', 'DeepSeek-V4-Pro-Official', 'DeepSeek-V4-Pro · x0.72→x0.36')?.key)
      .toBe('deepseek-v4-pro-official')
  })

  it('⚠️ 新加坡区 `-sg` 仍是独立键（不许因为「都是 V4.1 Flash」而合并）', () => {
    // workbuddy 的 `-sg` 展示名逐字也是 `Deepseek-V4.1-Flash`（只多了 ` · x0.11 SG`），
    // 但它是**另一条区域通道** —— 模块头的反例就是它。
    expect(canonicalKeyFor('workbuddy', 'deepseek-v4.1-flash-sg', 'Deepseek-V4.1-Flash · x0.11 SG')?.key)
      .toBe('deepseek-v4-1-flash-sg')
    expect(canonicalKeyFor('workbuddy', 'deepseek-v4.1-flash', 'Deepseek-V4.1-Flash')?.key)
      .toBe('deepseek-v4-1-flash')
  })

  it('补齐的 3 个 DeepSeek 规范键拥有可读展示名且不改变归组', () => {
    expect(canonicalDisplayName('deepseek-v4-pro-official')).toBe('DeepSeek V4 Pro Official')
    expect(canonicalDisplayName('deepseek-v4-1-flash-1214')).toBe('DeepSeek V4.1 Flash 1214')
    expect(canonicalDisplayName('deepseek-v4-1-flash-sg')).toBe('DeepSeek V4.1 Flash SG')

    const traeProOfficial = canonicalKeyFor('trae', 'DeepSeek-V4-Pro-Official', 'DeepSeek-V4-Pro')
    expect(traeProOfficial?.key).toBe('deepseek-v4-pro-official')
    expect(canonicalDisplayName(traeProOfficial!.key)).toBe('DeepSeek V4 Pro Official')
    expect(traeProOfficial?.key).not.toBe('deepseek-v4-pro')

    const trae1214 = canonicalKeyFor('trae', 'deepseek-v4.1-flash-1214', 'DeepSeek-V4.1-Flash-1214')
    expect(trae1214?.key).toBe('deepseek-v4-1-flash-1214')
    expect(canonicalDisplayName(trae1214!.key)).toBe('DeepSeek V4.1 Flash 1214')
    expect(trae1214?.key).not.toBe('deepseek-v4-1-flash')

    const modelscope1214 = canonicalKeyFor('modelscope', 'deepseek-ai/DeepSeek-V4.1-Flash-1214', 'DeepSeek-V4.1-Flash-1214')
    expect(modelscope1214?.key).toBe('deepseek-v4-1-flash-1214')
    expect(canonicalDisplayName(modelscope1214!.key)).toBe('DeepSeek V4.1 Flash 1214')

    const workbuddySg = canonicalKeyFor('workbuddy', 'deepseek-v4.1-flash-sg', 'Deepseek-V4.1-Flash')
    expect(workbuddySg?.key).toBe('deepseek-v4-1-flash-sg')
    expect(canonicalDisplayName(workbuddySg!.key)).toBe('DeepSeek V4.1 Flash SG')
    expect(workbuddySg?.key).not.toBe('deepseek-v4-1-flash')
  })

  // 已登记的 9 个 DeepSeek 规范键的展示名**精确值**回归锁（PR #281 双审补齐）。
  // ⚠️ 这不是「全部可产出键」的枚举守卫：PR #281 文档实测的 28 个真实 id 里，
  //    另有 5 个规范键尚未登记展示名（display === key，见下一条用例）。是否命名
  //    需要产品决策，别顺手往 CANONICAL_NAMES 加条目；全量枚举守卫见 follow-up。
  it('已登记的 9 个 DeepSeek 规范键展示名精确（非裸键）', () => {
    const expected: ReadonlyArray<readonly [key: string, display: string]> = [
      ['deepseek-v4-1-flash', 'DeepSeek V4.1 Flash'],
      ['deepseek-v4-1-flash-1214', 'DeepSeek V4.1 Flash 1214'],
      ['deepseek-v4-1-flash-sg', 'DeepSeek V4.1 Flash SG'],
      ['deepseek-v4-flash', 'DeepSeek V4 Flash'],
      ['deepseek-v4-flash-0731', 'DeepSeek V4 Flash 0731'],
      ['deepseek-v4-flash-official', 'DeepSeek V4 Flash Official'],
      ['deepseek-v4-pro', 'DeepSeek V4 Pro'],
      ['deepseek-v4-pro-official', 'DeepSeek V4 Pro Official'],
      ['deepseek-flash', 'DeepSeek Flash'],
    ]
    expect(expected).toHaveLength(9)
    for (const [key, display] of expected) {
      // 逐字相等（不是 startsWith / not.toBe key）：展示名漂移一个字即红。
      expect(canonicalDisplayName(key), key).toBe(display)
      // 自检：回归表里不允许出现「期望值就是裸键」的恒真行。
      expect(display).not.toBe(key)
    }
  })

  // 已知裸键集合的回归锁（PR #281 双审补齐，对应上一条的「不是全量」）。
  // 数据源：docs/agent-notes/deepseek-model-fingerprints.md 实测的 28 个非聚合
  // DeepSeek 真实 id（22 在库已采样〔含 2 个部分样本〕+ 3 库外排除 + 3 账号受限
  // 未完成）。这 28 个 id 经
  // canonicalKeyFor 收敛为 11 个规范键：6 个已登记展示名、5 个未命名（display === key）。
  // ⚠️ 这是**文档快照**枚举：各渠道远端目录以后新增的模型不在这 28 条里，全量
  //    枚举守卫见 follow-up。5 个裸键是否命名需要产品决策 —— 本用例只把「当前已知
  //    的裸键恰是这 5 个」钉死：任一个裸键被命名（或已登记键丢了名字），
  //    以及让这 11 个键集合发生变化的归组漂移，都会红。
  it('PR #281 文档实测的 28 个 DeepSeek 真实 id：未登记裸键恰为已知 5 个', () => {
    const ids: ReadonlyArray<readonly [provider: string, realId: string]> = [
      // 一、在样本库内、已采样（22）
      ['buddy', 'deepseek-v3-2-volc'],
      ['buddy', 'deepseek-v4-flash'],
      ['buddy', 'deepseek-v4-pro'],
      ['buddy', 'deepseek-v4.1-flash'],
      ['codearts', 'deepseek-v4.1-flash-1017'],
      ['doubao', 'person-deepseek-v4-1-flash-261017'],
      ['doubao', 'person-deepseek-v4-pro-ga-260813'],
      ['lobsterai', 'deepseek-flash'],
      ['lobsterai', 'deepseek-v4-flash'],
      ['lobsterai', 'deepseek-v4-pro'],
      ['modelscope', 'deepseek-ai/DeepSeek-V4-Pro-0813'],
      ['modelscope', 'deepseek-ai/DeepSeek-V4.1-Flash-1017'],
      ['modelscope', 'deepseek-ai/DeepSeek-V4.1-Flash-1214'],
      ['today', 'deepseek-v4.1-flash'],
      ['todayintl', 'deepseek-v4.1-flash'],
      ['trae', 'DeepSeek-V4-Flash'],
      ['trae', 'DeepSeek-V4-Pro'],
      ['trae', 'DeepSeek-V4-Pro-Official'],
      ['trae', 'deepseek-v4.1-flash'],
      ['trae', 'deepseek-v4.1-flash-1214'],
      ['workbuddy', 'deepseek-v4.1-flash'],
      ['workbuddy', 'deepseek-v4.1-flash-sg'],
      // 二、不在参考库内（3）
      ['trae', 'deepseek-V3'],
      ['trae', 'deepseek-V3.1'],
      ['lobsterai', 'deepseek-v4-flash-vision-exp'],
      // 三、未完成采样（3，账号受限）
      ['opencode', 'deepseek-v4.1-flash-free'],
      ['opencode', 'deepseek-v4.1-flash'],
      ['opencode', 'deepseek-v4-pro'],
    ]
    expect(ids).toHaveLength(28)
    const keys = new Set<string>()
    for (const [provider, realId] of ids) {
      const got = canonicalKeyFor(provider, realId, realId)
      expect(got, `${provider}/${realId} 应产出规范键`).toBeDefined()
      keys.add(got!.key)
    }
    expect(keys.size).toBe(11)
    const unnamed = [...keys].filter((key) => canonicalDisplayName(key) === key).sort()
    expect(unnamed).toEqual([
      'deepseek-v3',
      'deepseek-v3-1',
      'deepseek-v3-2-volc',
      'deepseek-v4-1-flash-free',
      'deepseek-v4-flash-vision-exp',
    ])
    // 其余 6 个键在上一条用例里已有精确值；这里锁住的是「这 28 个 id 落到的
    // 已登记键集合恰好是这 6 个」（只钉集合，不钉逐 id 归组 —— 例如仅把 trae 的
    // 1214 并进父键不会改变集合，那条由 PR 自带的 `补齐的 3 个…` 用例锁住）。
    const named = [...keys].filter((key) => !unnamed.includes(key)).sort()
    expect(named).toEqual([
      'deepseek-v4-1-flash',
      'deepseek-v4-1-flash-1214',
      'deepseek-v4-1-flash-sg',
      'deepseek-v4-flash',
      'deepseek-v4-pro',
      'deepseek-v4-pro-official',
    ])
  })
})
