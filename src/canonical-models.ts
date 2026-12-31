/**
 * 跨渠道模型**归一化**：把同一个真实模型在各 provider 下的不同 modelId / 不同
 * 展示名，收敛成一个「候选键」，供聚合 provider 归组。
 *
 * ## 为什么需要两张通道（id 与 name）
 *
 * 各 provider 的 modelId **不都是自描述的**：
 *
 * | provider | modelId | 展示名 | id 能认出模型吗 |
 * |---|---|---|---|
 * | buddy / codearts / lobsterai / opencode | `deepseek-v4.1-flash` | `Deepseek-V4.1-Flash` | ✅ |
 * | raccoon | `sn-glm-5-3` | `GLM-5-3 · x0.75` | ✅（剥 `sn-` 后） |
 * | **qoder / qodercn** | **`gfmodel`** | `GLM-5.3-Flash` | ❌ **内部代号** |
 * | trae | `DeepSeek-V4-Flash-Official` | 同左 | ✅ |
 *
 * qoder 那类必须靠**展示名**通道才能归组 —— 这是本设计要两张通道的原因。
 *
 * ## 仲裁规则：按 provider 声明**主通道**，不是两通道投票
 *
 * ⚠️ 实测（见本文件单测）：**展示名通道会错误合并 workbuddy 的
 * `deepseek-v4.1-flash` 与 `deepseek-v4.1-flash-sg`** —— 两者展示名逐字都是
 * `Deepseek-V4.1-Flash`，但 `-sg` 是新加坡区的**另一条通道**。若两通道投票或
 * 让 name 通道优先，这两个不同的东西会被并成一个虚拟模型，而请求只发往其中一个
 * ⇒ 用户以为在用新加坡区，实际打到了主区（静默错配）。
 *
 * ⇒ 规则：**按 provider 声明主通道**。只有 qoder / qodercn（id 是代号）声明为
 * `name`，其余全部 `id`。
 *
 * ⚠️ **「主通道算不出结果时才回落另一通道」的回落逻辑不在本模块**：本文件只提供
 * {@link channelOf} 这个「主通道是哪条」的判据，回落由 Task 2 的
 * `canonicalKeyFor` 负责（它才需要在归一化结果为空时改走另一条通道）。
 *
 * ## 保守方向：宁可漏合并，不可错合并
 *
 * - 日期快照（`-0731`）**不剥离** ⇒ 与无后缀版本分开；
 * - `-official` 后缀**不剥离** ⇒ 与无后缀版本分开；
 * - 归一化结果互不相同的候选**不合并**（各自成为一个虚拟模型，或都不归入）。
 *
 * 漏合并的代价是「同一个模型出现两条」，用户一眼能看出并手工关掉一条；
 * 错合并的代价是「请求打到了不是用户想要的那个模型」，且**没有任何提示**。
 *
 * @module src/canonical-models.ts
 */

/**
 * 抽象路由别名 —— **不是真实模型**，不参与归一化。
 *
 * 两个来源：
 * - workbuddy 的 `default-model` / `fast-model` / `balanced-model` /
 *   `primary-model` / `deep-model` 是**服务端抽象路由**（名字就叫 Auto / Fast /
 *   Balanced / Primary / Deep），由后端决定实际用哪个模型；
 * - qoder 系的 `auto` 是**客户端选模模式**，不是可指定调用的模型。
 *
 * ⚠️ 它们若参与归一化会变成若干「只有一个渠道」的虚拟模型，且语义上是空的
 * （用户选 `aggregate/default-model` 等于选了个我们无法保证语义的东西）。
 */
export const EXCLUDED_ALIASES: ReadonlySet<string> = new Set([
  'default-model',
  'fast-model',
  'balanced-model',
  'primary-model',
  'deep-model',
  'auto',
  // ⚠️⚠️ **不要**把 AutoClaw 的 `zai_auto` / `zai_auto-fast` 加进本集合
  //    （PR #89 初版这么做过，被审计打回）。
  //
  //    理由：本集合里的六条全是我们**自己造的聚合入口抽象名**（`auto` /
  //    `default-model` / `fast-model` …），它们不对应任何上游模型。而
  //    `zai_auto` / `zai_auto-fast` 是 autoclaw **上游真实存在、可直接调用**的
  //    两个模型：远端目录里有、且有独立的能力声明与实测依据
  //    （`contextWindow 1048576`、`maxOutputTokens 393216` / `131072`、
  //    `supportsImage: true`，见 `src/autoclaw-product.ts` 的
  //    `AUTOCLAW_FALLBACK_MODELS` 与 `src/autoclaw-adapter.ts`）。
  //
  //    加进本集合的实际后果**不是合并、而是消失**：`canonicalKeyFor` 返回
  //    `undefined` ⇒ `buildVirtualModels` 直接 `continue` ⇒ 该模型不进任何
  //    虚拟模型 ⇒ 用户在**聚合**选择器里再也选不到 autoclaw 的 Auto / Auto-Fast
  //    （`autoclaw` 直连不受影响，故症状静默）。实测：模拟 autoclaw 4 条 + buddy
  //    2 条走 `buildVirtualModels`，加进去之后虚拟模型从 6 条塌成 2 条。
  //
  //    PR 初版本想解决的是「聚合列表里出现 `zai_auto` 这种机器名」—— 那是个
  //    **显示名**问题，正解是在 `CANONICAL_NAMES` 里给它们登记人类可读名
  //    （见下方 `'zai_auto': 'Auto (AutoClaw)'`），不是删模型。
])

/**
 * provider → 归一化**主通道**。
 *
 * 未列出的 provider 一律 `id`。⚠️ 不要「为了省事」把 qoder 也改成 `id`：
 * 它的 modelId 是 `gfmodel` 这类内部代号，走 id 通道会让每个模型各自成一个
 * 虚拟模型（`gfmodel` / `gmodel` / `dfmodel` …），跨渠道聚合**完全不发生**。
 */
const PRIMARY_CHANNEL: Readonly<Record<string, 'id' | 'name'>> = Object.freeze({
  qoder: 'name',
  qodercn: 'name',
  // ⚠️ accio（阿里 Accio Work，2026-10-13，用户要求）：与 qoder **完全同因** ——
  //    它的 `modelCode` 是 `1Drift-F8hS3mK7pL2n` 这种**内部代号**（上游刻意不给
  //    可读 id，真名只在 `modelDisplayName` 里，详见
  //    `docs/agent-notes/providers-accio.md` §7）。走 id 通道的实测后果：
  //    accio 的每个模型各自成一个**孤立虚拟模型**（键形如 `1drift-…`），
  //    跨渠道聚合**完全不发生** ⇒ 用户在聚合的「Qwen3.8-Flash 轮换列表」里
  //    **永远看不到 accio**（症状是静默的：它只是不在候选表里）。
  //    ⚠️ 判据同 qoder：**该渠道的 id 对人类与其它渠道都无信息**，不是「哪个方便」。
  accio: 'name',
  // ⚠️ 腾讯 Marvis（2026-11-09）：与 qoder / accio **同因** —— 它的 id 是
  //    **槽位名**（服务端路由名，不是真实模型 id），本身不携带模型身份，且会随
  //    上游路由策略变化。2026-12-23 目录对齐 magpie 插件后 11 个槽位的展示名
  //    等于槽位 id（不再有 `DeepSeek V4.1 Flash` 这个人类展示名），name 通道与
  //    id 通道结果相同。
  //    ⚠️ **不登记 `CANONICAL_OVERRIDES`**：曾按 2026-11-14 旧探针把
  //    `deepseek-v4-pro-external` / `main-auto` 映射到 `deepseek-v4-1-flash`，
  //    二轮审查指出旧探针不足以证明对齐 magpie 新目录后的等价（且把 pro-external
  //    并进 flash 与命名相悖）⇒ 已撤回。当前 11 个槽位各自成独立虚拟模型；
  //    将来若要归并，必须逐槽实测 `response.model` 后再逐条登记。
  marvis: 'name',
})

/** 该 provider 的归一化主通道；未声明者默认 `id`。 */
export function channelOf(provider: string): 'id' | 'name' {
  return PRIMARY_CHANNEL[provider] ?? 'id'
}

/**
 * 把一个模型 id 归一成候选键。
 *
 * 步骤（顺序有意为之）：
 * 1. **剥命名空间前缀**（取最后一个 `/` 之后）：`cline-free/x` → `x`；
 * 2. 去 `:free` 后缀；
 * 3. 剥 `sn-` 前缀（raccoon）；
 * 4. **所有点号转连字符**；
 * 5. 空格转连字符（展示名通道会用到）；
 * 6. 全小写。
 *
 * ⚠️ **第 4 步是「所有点号」而不是「版本号里的点号」**（初版写成
 * `/v(\d+)\.(\d+)/` 只匹配 `v4.1` 这种形态，**漏掉了 `6.8` / `k2.8` / `m2.7`
 * 等不带 `v` 的写法** ⇒ `sensenova-6.8-flash`、`kimi-k2.8-preview` 会带着点号
 * 留在键里，与 `CANONICAL_NAMES` 的键对不上）。全部转掉即可 —— 见下方「为什么
 * 全部转掉仍然安全」。
 *
 * ⚠️ **不剥** 4 位数字日期后缀（`-0731`）与 `-official`：见模块头「保守方向」。
 * ⚠️ 第 1 步用 `lastIndexOf`：`cline-free/x` 这类取最后一段即可。
 *
 * ## 为什么「所有点号转连字符」仍然安全
 *
 * 关键风险是「点号一转就把 `v4.1` 与 `v4` 混为一谈」。转连字符**不会**——
 * `deepseek-v4.1-flash` → `deepseek-v4-1-flash`，而 `deepseek-v4-flash` 里
 * 没有点号，保持 `deepseek-v4-flash`，两者**仍然不同**。真正会混淆的是
 * 「删掉点号」（`v41` vs `v4`），本函数不做那件事。
 */
export function normalizeModelKey(raw: string, keepFreeSuffix = true): string {
  const original = raw.trim().toLowerCase()
  let s = original
  const slash = s.lastIndexOf('/')
  if (slash >= 0) s = s.slice(slash + 1)
  // 免费标识先剥下做归一，最后统一以 `-free` 挂回，保证免费与付费分池。
  const wasColonFree = s.endsWith(':free')
  if (wasColonFree) s = s.slice(0, -':free'.length)
  s = s.replace(/^sn-/, '')
  s = s.replace(/\./g, '-')
  s = s.replace(/\s+/g, '-')
  if (keepFreeSuffix
    && (wasColonFree || original.startsWith('cline-free/'))
    && !s.endsWith('-free')) {
    s = `${s}-free`
  }
  return s
}

/**
 * 识别「显式免费模型」的命名形态（`:free` 后缀、`cline-free/` 命名空间、`-free` 后缀）。
 *
 * ⚠️ 只按**模型 id 的字面免费标识**判定（不靠展示名里的「免费」字样——raccoon 的
 * 「限免中」与「免费」文案可能随活动变化）。调用方若有 `isFree === true` 也可显式传。
 */
export function isExplicitFreeModelId(realId: string): boolean {
  const s = realId.trim().toLowerCase()
  if (s.includes('cline-free/')) return true
  if (s.endsWith(':free')) return true
  const slash = s.lastIndexOf('/')
  const tail = slash >= 0 ? s.slice(slash + 1) : s
  return tail.endsWith('-free')
}

/** 把基础键包装成免费变体键（已带 `-free` 则幂等）。 */
function asFreeKey(baseKey: string): string {
  return baseKey.endsWith('-free') ? baseKey : `${baseKey}-free`
}

/**
 * 把一条**展示名**归一成候选键：先剥掉非模型信息，再走 {@link normalizeModelKey}。
 *
 * 要剥掉的东西（各家的展示名里都混着它们）：
 * - 倍率后缀 ` · x0.75` / ` · x0.2→x0.1`（raccoon / loomy 直接写在表里）；
 * - 「免费」标注（raccoon 的 `· 免费`、cline 的 ` · 免费`）。
 *
 * ⚠️ 只剥**第一个 `·` 之后**的全部内容：`·` 是倍率分隔符（U+00B7），在本仓库
 * 所有 provider 的展示名里都不作为模型名的一部分出现。
 *
 * ⚠️ 下面那条 `/免费/g` 是**独立于 `·` 规则**的一道闸门：它只对**不带 `·` 的裸
 * 「免费」**生效（`SenseNova-6.8-Flash 免费`）。带 `·` 的形态（`… · 免费`）其实
 * 已被上一行连同 ` · ` 一并剥掉，走不到这里 —— 两种输入在单测里各有一条断言守着。
 */
export function normalizeNameKey(name: string): string {
  const stripped = name
    .replace(/\s*·.*$/, '')
    .replace(/免费/g, '')
    .trim()
  return normalizeModelKey(stripped)
}

/**
 * Magicrew **两站共用**的规范键补丁（国内 `magicrew` / 国际 `magicrewintl`）。
 *
 * ⚠️ 抽成常量的理由：两站共用同一份 `MAGICREW_FALLBACK_MODELS`（`magicrew-product.ts`
 * 里 `qwen-3.8-flash` 那条 id **带连字符**）⇒ 补丁必须**逐个相同**。
 * 复制两份会让「加一条补丁只改了一边」变成静默缺陷（国际站自成一个孤立虚拟模型，
 * 聚合轮换列表里永远看不到它，零报错零日志 —— 与 `accio` 那次完全同型）。
 *
 * ⚠️ 放在 `CANONICAL_OVERRIDES` **之前**且各自带自己的 JSDoc —— 否则会把
 * 上面那一整块「## 什么时候需要它 / 每条都必须有实测依据」的文档顶掉，
 * 变成孤儿注释（2026-11-01 二审查出的形态：声明插在两个注释块之间）。
 */
const MAGICREW_CANONICAL_OVERRIDES: Readonly<Record<string, string>> = Object.freeze({
  'qwen-3.8-flash': 'qwen3-8-flash',
})

/**
 * AutoClaw **两站共用**的规范键补丁（国内 `autoclaw` / 国际 `autoclawintl`）。
 *
 * ⚠️ 抽成常量的理由与 `MAGICREW_CANONICAL_OVERRIDES` **同因同形**：
 * `src/autoclaw-product.ts:399` 与 `:430` 两个产品定义的 `fallbackModels` 都是
 * 同一个 `AUTOCLAW_FALLBACK_MODELS`（`:404-406` 的注释逐字写「模型表与国内
 * **逐字节相同**」）⇒ 两站的 id 都是 `zai_glm-5.3-flash` / `zaicoding_glm-5.3`
 * 这一批，补丁必须**逐个相同**。
 *
 * ⚠️⚠️ **漏登记国际站的症状是静默的，而且它会让本 PR 自己制造出「同模型两条」**：
 * 只登记 `autoclaw` 的话 ——
 *
 * | 树 | 虚拟模型 | 候选 |
 * | --- | --- | --- |
 * | 修前 | `zai_glm-5-3-flash` | `autoclaw/…` + `autoclawintl/…`（**2 候选，合并**） |
 * | 只登记国内 | `glm-5-3-flash` | `autoclaw/…` + `buddy/…`（**intl 不在轮换里**） |
 * | 只登记国内 | `zai_glm-5-3-flash` | `autoclawintl/…`（**孤儿，1 候选，展示名就是键本身**） |
 *
 * ⇒ 同一模型仍是两条，只是「合并的那条」从「两站」变成了「国内 + buddy」。
 * 本 PR 的标题是「同一模型被拆成两条虚拟模型」，**只修一半等于把症状挪了个位置**。
 *
 * ⚠️ 两站都在聚合渠道里：`src/aggregate-adapter.ts:1410` 与 `:1418` 的
 * `AGGREGATE_CHANNELS` 同时含 `'autoclaw'` 与 `'autoclawintl'`。
 */
const AUTOCLAW_CANONICAL_OVERRIDES: Readonly<Record<string, string>> = Object.freeze({
  'zai_glm-5.3-flash': 'glm-5-3-flash',
  'zaicoding_glm-5.3': 'glm-5-3',
})

/** Today 两站共用的规范键补丁（将 `minimax-m31-flash` 归并到 `minimax-m3-1-flash`）。 */
const TODAY_CANONICAL_OVERRIDES: Readonly<Record<string, string>> = Object.freeze({
  'minimax-m31-flash': 'minimax-m3-1-flash',
})

/**
 * 豆包（`doubao`）的规范键补丁。
 * 豆包远端 / 兜底目录使用的是数字代号与 `person-*-YYYYMMDD` 前后缀 id，
 * 这里显式归入跨渠道既有的规范键，避免拆成孤立虚拟模型。
 */
const DOUBAO_CANONICAL_OVERRIDES: Readonly<Record<string, string>> = Object.freeze({
  '0': 'doubao-fast',
  '3': 'doubao-expert',
  '9': 'doubao-auto',
  'seed-lite-7b': 'doubao-2-1-lite',
  '5': 'doubao-2-1-pro',
  'person-deepseek-v4-1-flash-261017': 'deepseek-v4-1-flash',
  'person-deepseek-v4-pro-ga-260813': 'deepseek-v4-pro',
  'person-glm-5-3-261111': 'glm-5-3',
  'person-glm-5-3-flash-261111': 'glm-5-3-flash',
  'person-glm-5-4': 'glm-5-4',
  'person-qwen3-8-max': 'qwen3-8-max',
  'person-qwen3-8-flash': 'qwen3-8-flash',
  'person-qwen4-max': 'qwen4-max',
  'person-kimi-k3-261111': 'kimi-k3',
  'person-kimi-k3-1-pro-261111': 'kimi-k3-1-pro',
  'person-kimi-k3-1-pro-highspeed-261111': 'kimi-k3-1-pro-highspeed',
  'person-mimo-v2-6-pro': 'mimo-v2-6-pro',
  'person-mimo-v2-6-flash': 'mimo-v2-6-flash',
})

/**
 * 显式映射补丁：`provider → realId → 规范键`。
 *
 * ## 什么时候需要它
 *
 * 两个通道**都**给不出正确归属时才用。已知两类：
 *
 * 1. **id 是内部代号、展示名又不带版本号**（qoder 系的 `dfmodel` 展示名叫
 *    `DeepSeek-Flash`，同表的 `dmodel` 却叫 `DeepSeek-V4-Pro` —— 前者无法从
 *    展示名判断是 V4 还是 V4.1）；
 * 2. **id 与模型名完全无字面关系**（lobsterai 的远端专有 `deepseek-flash`
 *    实际是 `DeepSeek-V4.1-Flash`，而它兜底表里的 `deepseek-v4-flash` 是
 *    **另一代更旧的模型**）。
 *
 * ## ⚠️ 每条都必须有实测依据
 *
 * 本表**不得**凭名字相似猜测 —— 猜错会让请求打到错的模型，且无任何提示。
 * 未实测确认的条目**不要**加进来（宁可让它各自成一个单渠道虚拟模型）。
 * 实施时用 e2e 探针逐条核对（见设计文档 §11 的 O1/O2）。
 */
export const CANONICAL_OVERRIDES: Readonly<Record<string, Readonly<Record<string, string>>>> =
  Object.freeze({
    lobsterai: Object.freeze({
      // 远端专有 id；其兜底表里没有它。实测展示名为 DeepSeek-V4.1-Flash
      // （tests/unit/lobsterai-adapter.spec.ts 的远端桩即此形态）。
      'deepseek-flash': 'deepseek-v4-1-flash',
    }),
    // ⚠️ qoder / qodercn 的 dfmodel 是否属于 V4.1 **尚未实测确认**
    //（其展示名不带版本号）。在确认前**故意不登记** —— 它会经 name 通道归成
    // `deepseek-flash`，单独成一个虚拟模型。登记它请先跑实发验证。
    /**
     * ⚠️⚠️ **accio**（用户要求它进聚合的轮换候选表，2026-10-13）。
     *
     * ## 为什么需要（实测的键形态差异）
     *
     * `accio` 走 `name` 通道（见 `PRIMARY_CHANNEL`），而它的展示名 `Qwen 3.8 Flash`
     * 里**有空格** ⇒ `normalizeNameKey` 把空格转成连字符 ⇒ 得 `qwen-3-8-flash`。
     * 而 loomy / trae / qoder 走 **id 通道**，id 形如 `qwen3.8-flash`（**无空格**）
     * ⇒ `normalizeModelKey` 只转点号 ⇒ 得 `qwen3-8-flash`（**无连字符**）。
     *
     * ⇒ 两者是**同一个模型但键不同** ⇒ 被拆成两个虚拟模型
     * ⇒ 用户在聚合的「Qwen3.8-Flash 轮换列表」里**看不到 accio**（症状静默：
     * 它只是不在候选表里）。实测逐个跑 `canonicalKeyFor`：
     *
     * ```
     * loomy / trae / qoder → qwen3-8-flash   ← 三家在用的既有键
     * accio（不加补丁）    → qwen-3-8-flash  ← 多一个连字符，成了孤例
     * ```
     *
     * ## ⚠️ 只登记**确知是同一模型**的那些
     *
     * 方向是**宁可拆开也不误并**（本文件铁律：猜错会让请求打到错的模型且无提示）。
     * 逐条实测后的结论：
     * - `Qwen 3.8 Flash`（`1Drift-F8hS3mK7pL2n`）→ `qwen3-8-flash` ✅ **登记**
     *   —— 四家展示名逐字一致，确知同模型；
     * - `Qwen 3.8 Max` → **不登记**：它经 name 通道得 `qwen-3-8-max`，而 loomy 的
     *   id `qwen-3.8-max` 也得 `qwen-3-8-max`，**本来就一致**，加补丁是多此一举
     *   （且有守卫锁着「连字符形态本来就一致」这件事）；
     * - `Qwen 3.8 27B` / `Qwen 3.5 A3B` / `Standard` / `Professional` / `Ultimate`
     *   → **不登记**：它们是 accio（或其上游）**独有的规格**，猜着并进别家 =
     *   打错模型。⚠️ 27B 与 A3B 是**两个不同的模型**，绝不能并进 `qwen3-8-flash`。
     *
     * ## ⚠️⚠️ 索引键是 **accio 的对外 id（slug）**，不是上游 `modelCode`
     *
     * 补丁按 `realId` 查，而 `realId` 来自 `ctx.llm.listModels(provider)` 返回的
     * **`id`**。自 2026-10-13 起 accio 的对外 id 改成了 slug
     * （`accio-adapter.ts` 的 `accioModelIdOf`，为的是让模型能自报人话）⇒
     * **本表必须跟着改用 slug 索引**。
     *
     * ⚠️ 这是一条**静默的连带失效**：若仍按 `1Drift-F8hS3mK7pL2n` 索引，
     * 查表恒不命中 ⇒ accio 掉回 `qwen-3-8-flash` 孤例键 ⇒
     * **聚合的轮换列表里又看不到它了**（正是加这条补丁要解决的症状），
     * 且不会有任何报错。
     */
    accio: Object.freeze({
      // 对外 id（`normalizeNameKey('Qwen 3.8 Flash')`）→ 三家在用的既有规范键。
      'qwen-3-8-flash': 'qwen3-8-flash',
    }),
    /**
     * Magicrew（超级麦吉国内站，2026-10-29，参与聚合）。
     *
     * ⚠️ **只有一条**，成因与 accio **相反**（那边是「展示名有空格」，这边是
     * 「**上游 id 自带连字符**」）：magicrew 走默认的 `id` 通道，而它的 id 是
     * `qwen-3.8-flash`（**带**连字符）⇒ `normalizeModelKey` 只转点号 ⇒
     * 得 `qwen-3-8-flash`；而 loomy / trae / qoder 的 id 是 `qwen3.8-flash`
     *（**不带**）⇒ 得 `qwen3-8-flash`。
     *
     * ⇒ **同一模型两个键** ⇒ 被拆成两个虚拟模型 ⇒ 用户在聚合的
     * 「Qwen3.8-Flash 轮换列表」里**看不到 magicrew**（症状**静默**：它只是
     * 不在候选表里）。与 accio 那条同因同形，只是成因反过来。
     *
     * ⚠️ 其余 26 个**不登记**：它们的键本来就与既有渠道一致（已逐个跑过
     * `normalizeModelKey` / `canonicalKeyFor`，`via` 全是 `id` 且键与 buddy 等家
     * 逐字相同），加补丁是多此一举，且会遮住将来真实的对不上。
     */
    magicrew: MAGICREW_CANONICAL_OVERRIDES,
    /**
     * **MagiCrew 国际站**（`magicrewintl`，2026-11-01）。
     *
     * ⚠️⚠️ 必须**与国内站逐个相同**，且必须**单独登记**（不能指望某种继承）：
     * 两个 provider 共用同一份 `MAGICREW_FALLBACK_MODELS`（`magicrew-product.ts`
     * 里 `qwen-3.8-flash` 那条 id **带连字符**），漏登记的症状与 `accio` 那次
     * 完全同型且**静默**：`canonicalKeyFor('magicrewintl','qwen-3.8-flash',…)`
     * 走 `via: 'id'` 得到 `qwen3-8-flash` 之外的另一个键 ⇒ 国际站自成一个孤立的
     * 虚拟模型 ⇒ 聚合的「Qwen3.8-Flash 轮换列表」里**永远没有国际站**，
     * 且模型选择器里 qwen3.8-flash 相关会出现两条。零报错、零日志。
     *
     * ⇒ 两站共用同一个常量对象（上面那个 `MAGICREW_CANONICAL_OVERRIDES`），
     *   这样「加一条补丁只改一处」—— 复制两份必然漂移。
     */
    magicrewintl: MAGICREW_CANONICAL_OVERRIDES,
    /**
     * **AutoClaw（智谱）** —— 它的模型 id **带渠道前缀**，于是同一模型被拆成两条。
     *
     * ## 实测（2026-11-16，用户实例的 `/v1/models` 全量目录）
     *
     * | autoclaw 的 id | 展示名 | 其他渠道的键 |
     * | --- | --- | --- |
     * | `zai_glm-5.3-flash` | `GLM-5.3 Flash (AutoClaw)` | `glm-5-3-flash`（buddy / codearts / workbuddy / zcode **4 家静态可证**） |
     * | `zaicoding_glm-5.3` | `GLM-5.3 (AutoClaw)` | `glm-5-3`（同上 4 家） |
     *
     * ⚠️ 别写「6 家」：`opencode` 的**静态** id 是 `glm-5.3-flash-free`
     * （`src/opencode-product.ts:156`），`normalizeModelKey` 只剥 `/:free$/`、
     * `-free` 后缀**不剥** ⇒ 它的键是 `glm-5-3-flash-free`（**不同键**）；
     * `trae` 的静态兜底表只有 `glm-5.2` / `glm-5-turbo` / `glm-5`
     * （`src/trae-product.ts:235-237`），`glm-5.3` 只能来自远端目录。
     * ⇒ 「4 家静态可证 + trae / opencode 依赖远端目录」才是可复核的表述
     * （2026-11-16 正向审计 P3-1 实测）。
     *
     * `normalizeModelKey` 只剥命名空间前缀（最后一个 `/` 之前）与 `sn-`，
     * **不剥 `zai_` / `zaicoding_`** ⇒ 键里留着前缀 ⇒ 聚合里出现
     * `aggregate/zai_glm-5-3-flash` 与 `aggregate/glm-5-3-flash` 两条**同模型**
     * 虚拟模型，autoclaw 也不在那 6 家的轮换候选里（症状静默：只是不在列表里）。
     *
     * ⚠️ **不做「通用剥前缀」**：`zai_` 只是这一家的写法，把它写成通用规则
     * （例如「剥掉第一个 `_` 之前」）会误伤真实带下划线的 id —— 实测目录里就有
     * `modelscope:OpenGVLab/InternVL3_5-241B-A28B`（下划线是模型名的一部分）。
     * 与 qoder / accio / magicrew 同一条规矩：**逐条登记、每条有实测依据**。
     */
    autoclaw: AUTOCLAW_CANONICAL_OVERRIDES,
    /**
     * **AutoClaw 国际站**（`autoclawintl`）。
     *
     * ⚠️⚠️ 必须**与国内站逐个相同**，且必须**单独登记**（不能指望某种继承）：
     * 两站的 `fallbackModels` 是同一个 `AUTOCLAW_FALLBACK_MODELS`
     * （`src/autoclaw-product.ts:399` / `:430`，`:404-406` 注释明写「逐字节相同」），
     * 漏登记的症状 = 国际站每条模型都退化成 `via: 'id'` 的带前缀键 ⇒ 自成一个
     * **只有一个候选**的孤立虚拟模型 ⇒ 聚合的「GLM-5.3-Flash 轮换列表」里
     * **永远没有国际站**，同时候选表里同一模型出现两条。零报错、零日志。
     * 与 `magicrewintl` 那次（`MAGICREW_CANONICAL_OVERRIDES`）同因同形。
     *
     * ⇒ 两站共用同一个常量对象，这样「加一条补丁只改一处」—— 复制两份必然漂移。
     */
    autoclawintl: AUTOCLAW_CANONICAL_OVERRIDES,
    /**
     * **DeepSeek 的日期快照后缀**（`-1017` / `-0813`）—— 归到对应的无后缀键。
     *
     * ## 实测（2026-11-16，直接打真实上游，不是看名字猜的）
     *
     * | id | 结果 |
     * | --- | --- |
     * | `modelscope/deepseek-ai/DeepSeek-V4.1-Flash` | ❌ 502 ← 上游 400 `Model id : …, has no provider supported`（**已下线**，两次复测一致） |
     * | `modelscope/deepseek-ai/DeepSeek-V4.1-Flash-1017` | ✅ 200 |
     * | `modelscope/deepseek-ai/DeepSeek-V4-Pro` | ❌ 502 ← 同上（**已下线**） |
     * | `modelscope/deepseek-ai/DeepSeek-V4-Pro-0813` | ✅ 200 |
     * | `codearts/deepseek-v4.1-flash` / `…-1017` | ✅ 两个都 200（是两个独立条目，倍率 x0.09 / x0.12） |
     *
     * ⇒ 两件不同的事，别混：
     *
     * 1. **「无后缀 vs 后缀」不是等价关系** —— modelscope 上无后缀已下线、后缀在服务；
     *    codearts 上两者并存（`models.ts` 记的是「上游并存的旧版与新版」，曾因去重把
     *    `-1017` 静默吞掉）；`llm-adapter.ts` 另有实测：codearts 的 `-0731` / `-0813`
     *    属 **benefit 组**（需 `maas_type: benefit`），与无后缀「不能互相替代」。
     *    ⚠️ 所以**不要**在注释/PR 里写「两者是同一个 id」—— 它们是两个 id、两段生命周期。
     * 2. **后缀那条才是该渠道当前在服务的那个模型** —— modelscope 上根本没有可用的
     *    无后缀 V4-Pro / V4.1-Flash。不并的后果很具体：主行
     *    `aggregate/deepseek-v4-pro` 里挂着一个**必然 400** 的 modelscope 无后缀 id，
     *    而真正能用的 `-0813` 孤零零单独成列（只有 1 个候选）⇒ 用户选「DeepSeek V4 Pro」
     *    时反而轮换不到魔搭。这正是用户报障「同一个模型被拆成不同模型」的成因。
     *
     * ## ⚠️ 合并的代价（写在这里，别以后再当 bug 查一遍）
     *
     * - 轮换可能选中**旧 build**（codearts 上 `-1017` 与无后缀并存）；
     * - codearts 的 `-0813` 走 benefit 计费桶。**不会发错 header** —— `benefitIds` 按
     *   原始 realId 记账（`models.ts` 的 `benefitIds` 收集处），合并只改虚拟模型归组；
     * - 上游若把无后缀 id 重新上线并换成更新的 build，这条补丁要重看。
     *
     * ⚠️ 也**不要**推广成「剥 `-NNNN`」的通用规则：同目录里
     * `trae:Doubao-Seed-2.1-Pro`（展示名 `Seed-2.1-Pro-0915`）、
     * `mistral-large-instruct-2407`、`xiyansql-qwencoder-32b-2412/2504` 的数字都是
     * **模型名本体或独立型号**，剥了就错并。逐条登记是刻意的。
     */
    codearts: Object.freeze({
      'deepseek-v4.1-flash-1017': 'deepseek-v4-1-flash',
    }),
    /**
     * **loomy**（issue #180，主理人定方向 A：登记规范键，让**跨渠道回落**成立）。
     *
     * ## 为什么这一条可以合并（实测依据，不是看名字猜的）
     *
     * | 渠道 | realId | 展示名 |
     * | --- | --- | --- |
     * | loomy | `deepseek-v4.1-flash-1017` | `DeepSeek V4.1 Flash 1017` |
     * | codearts | `deepseek-v4.1-flash-1017`（与无后缀那条并存） | `Deepseek-V4.1-Flash` |
     * | modelscope | `deepseek-ai/DeepSeek-V4.1-Flash-1017` | 同左 |
     *
     * loomy 的 realId 与 codearts 的 `-1017` 条目**逐字相同**，展示名也带同一个
     * 日期；modelscope 上在服务的同样只有 `-1017` 那一条（见上方实测表）。
     * ⇒ 三个渠道承载的是**同一个模型的同一个 build**，差别只在渠道。
     * （loomy 目录实测：`~/.dsh/jet-hub/cache/model-catalog/loomy.json` 里
     * `id: deepseek-v4.1-flash-1017`、`name: DeepSeek V4.1 Flash 1017`、
     * `contextWindow 1048576`、`inputModalities ["text","image"]`。）
     *
     * ## 不登记的后果（#180 的现象）
     *
     * loomy 不在 `PRIMARY_CHANNEL` 里 ⇒ 走 `id` 通道 ⇒ `-1017` 后缀**不剥**
     *（本文件铁律：日期快照不剥离）⇒ loomy 自成一个**孤立虚拟模型**、候选只有它
     * 自己。于是 `DeepSeek V4.1 Flash` 只剩 buddy + workbuddy 两家候选：
     * loomy 那条限流时**没有任何跨渠道回落**，请求直接失败（用户报障「卡 24 分钟」）。
     *
     * ## ⚠️ 风险：必须让人知道，别当成纯收益
     *
     * 合并之后，用户选「DeepSeek V4.1 Flash」时请求可能在
     * **buddy / workbuddy / loomy** 之间切换，而三家的**上游倍率与生命周期不同**
     *（codearts 上 `-1017` 与无后缀就是两个 id、两段生命周期，倍率 x0.09 / x0.12）。
     * 同一句话的计费与可用时间窗都可能变 ⇒ 面板上的候选子列表与 `⚠️补丁` 标记
     * 就是留给用户逐条核对并关掉的（正是本文件模块头「保守方向」登记的代价项）。
     *
     * ⚠️ 与上方 codearts / modelscope 同一条规矩：**不要**推广成「剥 `-NNNN`」的
     * 通用规则 —— 同目录里 `trae:Doubao-Seed-2.1-Pro`（展示名 `Seed-2.1-Pro-0915`）、
     * `mistral-large-instruct-2407`、`xiyansql-qwencoder-32b-2412/2504` 的数字都是
     * **模型名本体或独立型号**，剥了就错并。逐条实测登记是刻意的。
     *
     * ⚠️ loomy 目录里其它 id 都**没有**登记，逐条实测后的理由：
     * - `GLM-5.3-Flash` → `glm-5-3-flash`、`qwen3.8-flash` → `qwen3-8-flash`：
     *   走 id 通道算出的键与 buddy / codearts **逐字相同**，加补丁是多此一举
     *   （且会遮住将来真实的对不上）；
     * - `Hy4-Flash` → `hy4-flash`：buddy 那边是 `hy4flash-free` / `hy4-preview` /
     *   `hy4-preview-f` / `hy4-preview-x`（`-free` 后缀**不剥**）⇒ **字面不同、
     *   是否同源未实测** ⇒ 不登记（猜着并 = 打错模型）；
     * - `Seedance-2.0*` / `Spark X2.6`：别家没有同源条目。
     */
    loomy: Object.freeze({
      // 与上方 codearts 那条**同一个规范键**（= `normalizeModelKey('deepseek-v4.1-flash')`）。
      'deepseek-v4.1-flash-1017': 'deepseek-v4-1-flash',
    }),
    // ⚠️ modelscope 的 id **带命名空间**（`deepseek-ai/…`）。补丁查找**先**按 `realId`
    //    原文精确匹配（`Object.hasOwn(providerPatch, realId)`），**再**按归一化后的
    //    `idKey` 兜底（PR #89 D 域：两条口径同源，否则上游换个书写形态就静默退回孤立键）
    //    ⇒ 写全命名空间是**正确做法**（原文即命中），但不再是唯一能命中的写法。
    modelscope: Object.freeze({
      'deepseek-ai/DeepSeek-V4.1-Flash-1017': 'deepseek-v4-1-flash',
      'deepseek-ai/DeepSeek-V4-Pro-0813': 'deepseek-v4-pro',
    }),
    today: TODAY_CANONICAL_OVERRIDES,
    todayintl: TODAY_CANONICAL_OVERRIDES,
    doubao: DOUBAO_CANONICAL_OVERRIDES,
  })

/**
 * 一个候选条目归入哪个规范键。
 *
 * 顺序（**不可调换**）：
 * 1. **排除集**（查 `realId`、`idKey`、**以及 `nameKey`**，见下）→ `undefined`；
 * 2. **显式补丁** → 补丁值（最高优先：它是人工实测结论，胜过任何推导）；
 * 3. **主通道**（`channelOf`）→ 归一化结果；
 * 4. 主通道算出的键与 realId 完全一致**且** provider 声明的是 `name` 通道时，
 *    说明 name 通道没提供信息 → 回落 id 通道。
 *
 * ## ⚠️ 排除集必须查**三条**候选键，不能只查 id
 *
 * 初版只查 `realId` / `idKey`。但 `name` 通道的 provider 可以用**展示名**算出键
 * —— 若某条目的展示名归一后落在排除集里（如展示名就叫 `Auto`）而它的 id 不是
 * `auto`，初版会**放行**它，于是产出一个 `key === 'auto'` 的虚拟模型，与
 * `AGGREGATE_AUTO_MODEL` **撞名**：用户会在模型选择器里看到两个 `auto`，
 * 且 DSH 的 `listModels` 会因 **id 重复**抛 `INVALID_CATALOG`（整个聚合 provider
 * 的目录直接不可用）。
 *
 * ⇒ 排除判定必须在**算出键之后**再做一次，而不是只看 id。
 * ⚠️ qoder 的 `auto` 恰好 `realId === 'auto'`，所以初版能挡住它 —— **这不代表
 * 初版是对的**：挡住它靠的是巧合（id 与展示名同形），换个 id 就漏。
 *
 * @returns `via` 标明归属来源，供面板标注 `⚠️补丁`（人工核查用）。
 */
export function canonicalKeyFor(
  provider: string,
  realId: string,
  realName: string,
  options?: { isFree?: boolean },
): { key: string; via: 'id' | 'name' | 'patch' } | undefined {
  // 免费模型与付费模型**分池**（2026-12-24 用户定案：「使用免费模型的时候不会使用
  // 同供应商的付费模型，反之亦然」）。免费形态统一映射到 `<基础键>-free` 虚拟模型，
  // 既与付费虚拟模型彻底隔离，又允许不同渠道的免费模型在同一免费池内轮换。
  const explicitFree = options?.isFree === true || isExplicitFreeModelId(realId)
  // 补丁与排除集都按「基础键」（去掉 `:free` / `cline-free/` 修饰）匹配，匹配后
  // 若 `explicitFree` 再把结果包成 `-free`，避免 `zai_...:free` 与 `zai_...` 撞成两条。
  const baseForMatch = normalizeModelKey(
    explicitFree ? realId.replace(/cline-free\//i, '').replace(/:free$/i, '') : realId,
  ).replace(/-free$/, '') || normalizeModelKey(realId)
  const idKey = baseForMatch
  if (EXCLUDED_ALIASES.has(realId) || EXCLUDED_ALIASES.has(idKey) || EXCLUDED_ALIASES.has(normalizeModelKey(realId))) {
    return undefined
  }

  // ⚠️ **必须用 `Object.hasOwn` 收窄**（真实缺陷，全分支终审 M9）：这两张表都是
  // 普通对象字面量 ⇒ 原型链上可命中 `constructor` / `toString` / `valueOf` /
  // `hasOwnProperty` / `__proto__` 等键。实测 `CANONICAL_NAMES['constructor']` 返回
  // **`Object` 构造函数**（不是字符串、也不是 `undefined`）⇒ `canonicalDisplayName`
  // 会把它当展示名返回 ⇒ DSH 的 `listModels` 校验要求 `name` 是**非空字符串**
  //（`dsh-llm/lib/index.js`：`typeof model.name !== 'string'` ⇒ 抛
  // `INVALID_CATALOG`）⇒ **整个聚合目录不可用**。
  //
  // 可达性说明（为什么仍要修）：`provider` 来自 `ctx.llm.listProviders()` 且我们已
  // 用白名单收窄（全是本插件内部常量），模型 id 则来自各渠道 `listModels()` ——
  // 其中 `cline` 会透传远端 id，是唯一的注入面。远端给出 `constructor` 这种 id 的
  // 概率极低，但**后果是全局的、修法是一行**，故按「宁可多一道闸」处理。
  const providerPatch = Object.hasOwn(CANONICAL_OVERRIDES, provider)
    ? CANONICAL_OVERRIDES[provider]
    : undefined
  // ⚠️⚠️ 补丁查找必须**两条口径都查**（2026-11-16 对抗审计 D 域实测的「漏并 5 格」）：
  // 排除集查的是 `realId` **和** `idKey`（归一化后），而这里原先**只查 raw `realId`**
  // ⇒ 同一函数两套口径。上游只要换个书写形态就静默退回带前缀的孤立键：
  //
  // | 上游给的 realId | 只查 raw `realId` | 期望 |
  // | --- | --- | --- |
  // | `ZAI_GLM-5.3-FLASH`（全大写） | 查不到 ⇒ 孤立键 | `glm-5-3-flash` |
  // | `zai_glm-5.3-flash:free`（带 `:free`） | 查不到 ⇒ 孤立键 | `glm-5-3-flash` |
  // | `zai_glm-5.3-flash `（尾空格） | 查不到 ⇒ 孤立键 | `glm-5-3-flash` |
  // | `ZAICODING_GLM-5.3` | 查不到 ⇒ 孤立键 | `glm-5-3` |
  //
  // 症状与「漏登记国际站」**完全同型且静默**（自成一个只有一个候选的虚拟模型、
  // 轮换列表里永远看不到它）。`normalizeModelKey` 已经处理了大写/空格/`:free`，
  // 所以只要把两侧都归一化再比一次即可 —— 补丁表很短（个位数），线性扫描无成本。
  const patched = providerPatch === undefined
    ? undefined
    : Object.hasOwn(providerPatch, realId)
      ? providerPatch[realId]
      : Object.entries(providerPatch).find(([patchId]) => normalizeModelKey(patchId) === idKey)?.[1]
  if (patched !== undefined) {
    const key = explicitFree ? asFreeKey(patched) : patched
    return EXCLUDED_ALIASES.has(key) ? undefined : { key, via: 'patch' }
  }

  const nameKey = normalizeNameKey(realName)
  // ⚠️ name 通道算出的键也要过排除集（理由见上方长注释）。
  const chosen = channelOf(provider) === 'name' && nameKey.length > 0 && nameKey !== idKey
    ? { key: explicitFree ? asFreeKey(nameKey) : nameKey, via: 'name' as const }
    : { key: explicitFree ? asFreeKey(idKey) : idKey, via: 'id' as const }
  // 兜底：任何候选键落在排除集里（含 `auto`）一律不归入任何虚拟模型。
  if (EXCLUDED_ALIASES.has(chosen.key)) return undefined
  return chosen
}

/**
 * 规范键 → **官方展示名**（用户在模型选择器里看到的名字）。
 *
 * ⚠️ 只登记我们**确定**的模型。未登记的回退为键本身（不编造）—— 编造一个
 * 「看起来像官方」的名字比显示裸键更糟：用户无从判断它是不是自己想的那个模型。
 * ⚠️ 展示名**不含倍率**：倍率是**按渠道**不同的运行时信息，写进规范名会让同一
 * 虚拟模型在不同渠道下显示不同名字（与「归一」的目的相反）。
 */
const CANONICAL_NAMES: Readonly<Record<string, string>> = Object.freeze({
  'deepseek-v4-1-flash': 'DeepSeek V4.1 Flash',
  'deepseek-v4-1-flash-1214': 'DeepSeek V4.1 Flash 1214',
  'deepseek-v4-1-flash-sg': 'DeepSeek V4.1 Flash SG',
  'deepseek-v4-flash': 'DeepSeek V4 Flash',
  'deepseek-v4-flash-0731': 'DeepSeek V4 Flash 0731',
  'deepseek-v4-pro': 'DeepSeek V4 Pro',
  'deepseek-v4-pro-official': 'DeepSeek V4 Pro Official',
  'deepseek-flash': 'DeepSeek Flash',
  'glm-5-3': 'GLM-5.3',
  'glm-5-3-flash': 'GLM-5.3-Flash',
  // ⚠️ AutoClaw 的 `zai_auto` / `zai_auto-fast` 走 **id 通道**（`autoclaw` 不在
  //    `PRIMARY_CHANNEL` 里），它们的 id 带 `zai_` 渠道前缀 ⇒ 不加本条目的话，
  //    聚合列表里显示的就是 `zai_auto` 这种机器名（与 `GLM-5.3` 并排很突兀，
  //    那正是 PR #89 初版想解决的现象）。
  //    这两个名字**取自 autoclaw 自己的 `name`**（`src/autoclaw-product.ts` 的
  //    `AUTOCLAW_FALLBACK_MODELS`：`Auto (AutoClaw)` / `Auto-Fast (AutoClaw)`），
  //    是如实转写，不是我们编的；括号后缀是为跨渠道区分（与 qoder / accio 同一惯例）。
  //    ⚠️ 与聚合自己的 `aggregate/auto` 不会混淆：后者的 key 是 `auto`，显示名由
  //    `autoModelInfo()` 单独给（`Auto（聚合 · 跨渠道）`），不走本表。
  'zai_auto': 'Auto (AutoClaw)',
  'zai_auto-fast': 'Auto-Fast (AutoClaw)',
  'glm-5-2': 'GLM-5.2',
  'glm-5-1': 'GLM-5.1',
  'glm-5': 'GLM-5',
  'glm-5v-turbo': 'GLM-5V-Turbo',
  'kimi-k3': 'Kimi-K3',
  'kimi-k3-1': 'Kimi-K3-1',
  'kimi-k2-8-preview': 'Kimi-K2.8-Preview',
  'kimi-k2-7': 'Kimi-K2.7',
  'kimi-k2-7-code': 'Kimi-K2.7-Code',
  'kimi-k2-7-code-highspeed': 'Kimi-K2.7-Code-Highspeed',
  'kimi-k2-6': 'Kimi-K2.6',
  'kimi-k2-5': 'Kimi-K2.5',
  'minimax-m3': 'MiniMax-M3',
  'minimax-m2-7': 'MiniMax-M2.7',
  'minimax-m2-7-highspeed': 'MiniMax-M2.7-highspeed',
  'minimax-m3-1-flash': 'MiniMax-M3.1-Flash',
  'minimax-m3-1-flash-preview': 'MiniMax-M3.1-Flash-Preview',
  'qwen3-8-max': 'Qwen3.8-Max',
  'qwen3-8-flash': 'Qwen3.8-Flash',
  'qwen3-7-max': 'Qwen3.7-Max',
  'qwen3-7-plus': 'Qwen3.7-Plus',
  'qwen3-7-flash': 'Qwen3.7-Flash',
  'qwen3-6-plus': 'Qwen3.6-Plus',
  'qwen-3-8-max': 'Qwen 3.8 Max',
  'qwen-3-7-plus': 'Qwen 3.7 Plus',
  'qwen3-5-plus-2026-04-20': 'Qwen3.5-Plus-2026-04-20',
  'gemini-3-8-flash': 'Gemini 3.8 Flash',
  'gemini-3-5-flash': 'Gemini 3.5 Flash',
  'hy4-preview': 'Hy4 Preview',
  'hy3': 'Hy3',
  'hy3-x': 'Hy3 X',
  'sensenova-6-8-flash': 'SenseNova-6.8-Flash',
  'sensenova-6-8-flash-lite': 'SenseNova-6.8-Flash-Lite',
  'doubao-seed-2-1-pro-260628': 'Doubao Seed 2.1 Pro',
  'doubao-seed-2-1-turbo-260628': 'Doubao Seed 2.1 Turbo',
  'doubao-seed-2-0-code-preview-260215': 'Doubao Seed 2.0 Code Preview',
  'deepseek-v4-flash-official': 'DeepSeek V4 Flash Official',
  'doubao-fast': '豆包 快速',
  'doubao-expert': '豆包 专家',
  'doubao-auto': '豆包 2.1 Auto',
  'doubao-2-1-lite': '豆包 2.1 Lite',
  'doubao-2-1-pro': '豆包 2.1 Pro',
  'glm-5-4': 'GLM-5.4',
  'qwen4-max': 'Qwen4-Max',
  'kimi-k3-1-pro': 'Kimi-K3.1-Pro',
  'kimi-k3-1-pro-highspeed': 'Kimi-K3.1-Pro-Highspeed',
  'mimo-v2-6-pro': 'MiMo-V2.6-Pro',
  'mimo-v2-6-flash': 'MiMo-V2.6-Flash',
  'chat-pro': '智能 (TeleAgent)',
  'chat-flagship': '旗舰 (TeleAgent)',
  'chat-flash': '极速 (TeleAgent)',
  'xing4-1-preview': 'Xing4.1-Preview',
  'xing4-1-preview-free': 'Xing4.1-Preview (免费)',
  'kimi-k3-1-pro-a': 'Kimi K3.1 Pro (TeleAgent)',
  'deepseek-v4-1-flash-1214-53zmyk': 'DeepSeek V4.1 Flash 1214 (TeleAgent)',
  'chat-lite': '经典轻量 (Lite · TeleAgent)',
  'chat-nano': '经典极简 (Nano · TeleAgent)',
})

/** 规范键 → 展示名；未登记的回退为键本身（不编造）。 */
export function canonicalDisplayName(key: string): string {
  // ⚠️ **必须用 `Object.hasOwn`**（真实缺陷，全分支终审 M9）：`CANONICAL_NAMES` 是
  // 普通对象字面量 ⇒ `CANONICAL_NAMES['constructor']` 会沿原型链返回 **`Object`
  // 构造函数**（不是 `undefined`）⇒ 本函数返回一个**函数对象**而非字符串 ⇒
  // DSH 的 `listModels` 校验（要求 `name` 是非空字符串）抛 `INVALID_CATALOG`
  // ⇒ **整个聚合目录不可用**。实测 `typeof canonicalDisplayName('constructor')
  // === 'function'`。
  return Object.hasOwn(CANONICAL_NAMES, key) ? CANONICAL_NAMES[key]! : key
}
