/**
 * 「类名必须真的被样式化」与「语义色必须走主题变量」两条**结构守卫**（PR #307 对抗审计）。
 *
 * ## 为什么需要（实测缺口）
 *
 * 对抗审计在 PR #307 上做了三刀，**全仓 790 个 spec 全绿**：
 * 1. 把网关弹窗的容器类从 `'dim-jh-modal dim-jh-gatewayModal'` 退回 `'dim-jh-modal'`
 *    ⇒ 弹窗丢掉全部新增外壳样式（边框/阴影/头部/滚动体），页面依旧能用；
 * 2. 把滚动容器拆成各自一套（`dim-jh-gatewayScroll` / `dim-jh-ledgerScroll`）
 *    ⇒ 长列表**静默失去滚动**；
 * 3. 把 markup 侧 3 处 `dim-jh-*` 改成根本不存在的名字
 *    ⇒ 该区域完全无样式，同时留下死样式。
 *
 * 另一个方向：把分区标题的 `color`、行卡片的 `background`/`border` 里的
 * `var(--dsw-alias-*)` **整个换成裸字面量**，连专门的主题守卫都全绿 ——
 * 因为那道门只查「6 个语义裸色」与「var() 回退值写错」，**不查「var 被换成裸值」**。
 *
 * 本文件就是补这两个缺口：
 * - ① markup 里出现的每个 `dim-jh-*` 类，必须在样式表里有定义（或命中显式白名单）；
 * - ② 颜色类声明的值必须是 `var(...)` / `color-mix(...)` / `transparent`，
 *    `rgba(0, 0, 0, 0.38)` 这种与既有弹窗逐字相同的投影按白名单放行。
 */
import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLIENT_DIR = resolve(HERE, '../../plugin-src/client')
const hub = readFileSync(resolve(CLIENT_DIR, 'jet-hub.js'), 'utf8')

/**
 * 递归列出客户端源码文件。
 *
 * ⚠️ 2026-12-27 对抗审计 P0：这条守卫原来**只读 `jet-hub.js`**，而 `plugin-src/client/`
 * 下有 57 个文件 —— 等于替另外 56 个发「假的安全感」。实测：把 `dim-jh-zzzDeadClass`
 * 塞进 `qiniu-key-modal.js` 全绿，塞进 `jet-hub.js` 才红。商户弹窗/代理弹窗这些
 * **恰好都是本 PR 改过的文件**，所以必须扫全目录。
 */
function clientSources(dir: string = CLIENT_DIR): Array<{ name: string, src: string }> {
  const out: Array<{ name: string, src: string }> = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...clientSources(full))
      continue
    }
    if (!/\.(?:js|jsx|ts|mjs)$/.test(entry.name)) continue
    // 样式表本身不是 markup，跳过
    if (entry.name === 'jet-hub-styles.js') continue
    out.push({ name: entry.name, src: readFileSync(full, 'utf8') })
  }
  return out
}

const CLIENT_SOURCES = clientSources()
const styleFile = readFileSync(resolve(HERE, '../../plugin-src/client/jet-hub-styles.js'), 'utf8')
/** 剥掉注释：注释里会**特意**写出历史类名（防 grep 误伤，本仓踩过多次）。 */
const css = styleFile.replace(/\/\*[\s\S]*?\*\//g, '')

/**
 * markup 里**故意**没有对应样式的类（全部是本次守卫上线前就存在的）。
 *
 * ⚠️ 只许**减少**，不许因为「新加了一个没样式的类」而往这里加 —— 那样这条守卫就退化成
 * 「把缺口登记成白名单」。真要加，请在 PR 里说明为什么它不需要样式。
 */
/**
 * ⚠️ `dim-jh-global-*` 这一族是 **DOM id**（`id: 'dim-jh-global-proxy'` + 测试里
 * `getElementById`），不是 class —— 裸字符串启发式会把它们一并扫进来。
 * 单列一张表，避免每次都被当成「死类」误报。
 */
const DOM_ID_STRINGS = new Set([
  'dim-jh-global-impact-title',
  'dim-jh-global-noproxy',
  'dim-jh-global-noproxy-hint',
  'dim-jh-global-proxy',
  'dim-jh-global-proxy-hint',
])

const STYLELESS_BY_DESIGN = new Set([
  'dim-jh-aggTitleRow',
  'dim-jh-checkinJitter',
  'dim-jh-creditPools',
  'dim-jh-error',
  'dim-jh-hint',
  'dim-jh-import-mode',
  'dim-jh-network-settings',
  'dim-jh-quotaLoadCol',
  'dim-jh-quotaTokensCol',
  'dim-jh-railAction',
  /**
   * ⚠️ 以下 3 条是**把扫描面从 `jet-hub.js` 扩到整个 `plugin-src/client/` 之后才显影**的
   * 既存缺口（2026-12-27 对抗审计发现，均非本 PR 引入）。**登记而不是修**：
   * 它们目前靠父级布局/相邻元素样式工作，补样式属视觉变更，应另开 PR 并在真机确认。
   */
  'dim-jh-fieldRow',
  'dim-jh-modalFoot',
  'dim-jh-radio',
])

function classesUsedInMarkup(): Map<string, string[]> {
  /** 类名 → 使用它的文件名列表（报错时能直接指到文件，不必再 grep）。 */
  const used = new Map<string, string[]>()
  const note = (token: string, file: string): void => {
    const files = used.get(token) ?? []
    if (!files.includes(file)) files.push(file)
    used.set(token, files)
  }
  for (const { name, src } of CLIENT_SOURCES) {
    for (const m of src.matchAll(/className:\s*'([^']+)'/g)) {
      for (const token of m[1].split(/\s+/)) if (token.startsWith('dim-jh-')) note(token, name)
    }
    // 也覆盖数组拼接 / 模板里的裸字符串（`'dim-jh-a dim-jh-b'`）
    for (const m of src.matchAll(/'((?:dim-jh-[\w-]+\s*)+)'/g)) {
      for (const token of m[1].split(/\s+/)) if (token.startsWith('dim-jh-')) note(token, name)
    }
  }
  for (const id of DOM_ID_STRINGS) used.delete(id)
  return used
}

const definedInStyles = (className: string): boolean =>
  new RegExp(`\\.${className.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`).test(css)

describe('markup ↔ 样式表：每个 dim-jh-* 类都必须真的被样式化', () => {
  it('★★ 没有「用了但没定义」的类（新增类漏样式 / 改名漏改 / 容器类退回旧类 一网打尽）', () => {
    const missing = [...classesUsedInMarkup().entries()]
      .filter(([className]) => !definedInStyles(className))
      .filter(([className]) => !STYLELESS_BY_DESIGN.has(className))
      .map(([className, files]) => `${className}  (${files.join(', ')})`)
      .sort()
    expect(missing, `以下类在 markup 里被使用但样式表里没有定义：\n${missing.join('\n')}`).toEqual([])
  })

  it('★ 白名单里每一条都**仍然**没有样式（否则该从白名单删掉，别让它腐烂）', () => {
    const stale = [...STYLELESS_BY_DESIGN].filter(definedInStyles).sort()
    expect(stale, `以下类已经有样式了，请从 STYLELESS_BY_DESIGN 删掉：\n${stale.join('\n')}`).toEqual([])
  })

  it('★★ 客户端源码（`plugin-src/client/` 顶层 `*.js`）不得再使用无定义的 dim-jh-btnPrimary', () => {
    // ⚠️ 扫描边界如实写明：**只扫顶层 `*.js`**（该目录目前没有子目录、也没有 `.mjs`）。
    //    写成「全仓」会让后人以为覆盖了 `src/` 与子目录 —— 那是另一种静默失效。
    const clientDir = resolve(HERE, '../../plugin-src/client')
    const offenders = readdirSync(clientDir)
      .filter((name) => name.endsWith('.js'))
      .filter((name) => readFileSync(resolve(clientDir, name), 'utf8').includes('dim-jh-btnPrimary'))
      .sort()
    expect(offenders).toEqual([])
  })
})

describe('按钮主样式必须在样式表里真的存在（不只是取符合法）', () => {
  /**
   * 对抗审计 S2：把 `.dim-jh-btn[data-kind="primary"]` 的**主声明整条删掉**，
   * 5 个相关 spec + 全量 793 项**全绿** —— 也就是说「主按钮会变蓝」这件事**零守卫**。
   * 上面那条只校验「取值有对应的选择器出现」，这条要求它**带真实声明且走主题变量**。
   */
  it('★★ `.dim-jh-btn[data-kind="primary"]` 必须存在，且背景/前景都走主题变量', () => {
    const rule = /\.dim-jh-btn\[data-kind="primary"\]\s*\{([^}]*)\}/.exec(css)
    expect(rule, '缺少主按钮样式规则').not.toBeNull()
    const body = rule![1]!
    expect(body, '主按钮背景必须走主题变量（深色主题可跟随）').toMatch(/background:\s*var\(/)
    expect(body, '主按钮前景必须走主题变量').toMatch(/color:\s*var\(/)
  })
})

describe('`data-kind` 的取值必须在样式表里有定义', () => {
  /**
   * ## 为什么需要（PR #327 正向审计 S3）
   *
   * 本 PR 修的是「用了 `dim-jh-btnPrimary` 这个**没有定义**的类」。同一条缺陷的另一半是
   * 「用了 `data-kind` 一个**没有定义**的取值」—— 例如把 `'primary'` 写成 `'primry'`，
   * 编译器不管、样式不命中、按钮静默失去主按钮外观，而**没有任何用例会红**。
   *
   * 判据：客户端源码里所有**字面量**取值（`'data-kind': 'x'` / `data-kind="x"`）都必须在
   * 样式表里存在 `[data-kind="x"]` 规则。三元表达式产出的值（`x ? 'primary' : undefined`）
   * 里的字面量同样会被这条正则抓到 —— 那正是我们要的覆盖。
   */
  it('★★ 每个 `data-kind` 字面量取值都必须有对应样式规则', () => {
    const clientDir = resolve(HERE, '../../plugin-src/client')
    const files = readdirSync(clientDir).filter((name) => name.endsWith('.js'))
    const used = new Set<string>()
    for (const name of files) {
      const src = readFileSync(resolve(clientDir, name), 'utf8')
      for (const m of src.matchAll(/['"]data-kind['"]\s*:\s*'([\w-]+)'/g)) used.add(m[1]!)
      for (const m of src.matchAll(/data-kind\s*=\s*"([\w-]+)"/g)) used.add(m[1]!)
    }
    expect(used.size, '扫描器应至少解析出 primary').toBeGreaterThan(0)
    const undefinedKinds = [...used]
      .filter((kind) => !new RegExp(`\\[data-kind=["']${kind}["']\\]`).test(css))
      .sort()
    expect(undefinedKinds, `以下 data-kind 取值没有对应样式（会静默失去外观）：\n${undefinedKinds.join('\n')}`)
      .toEqual([])
  })
})

describe('结构契约：两个弹窗必须挂上各自的外壳修饰符', () => {
  /**
   * 上面那条守卫是「用了 → 必须有定义」，它**抓不到「容器类被退回旧类」**
   * （实测：把 `'dim-jh-modal dim-jh-gatewayModal'` 退回 `'dim-jh-modal'`，
   * 反向检查仍全绿 —— 因为 `gatewayModal` 在别处还有别的用法）。
   * 而后果是弹窗丢掉全部新增外壳样式（边框/阴影/头部/滚动体），页面依旧能用 ⇒ 静默。
   *
   * 故这里补一条**正向**结构契约：这两个面板的容器必须**同时**带基础类与修饰符。
   * 判据用「基础类 + 修饰符在同一 className 字面量里」，而不是分别出现 —— 后者会被
   * 别处的同名用法蒙混过关。
   */
  it('★★ 网关弹窗容器 = dim-jh-modal + dim-jh-gatewayModal；用量弹窗容器 = dim-jh-modal + dim-jh-modal--ledger', () => {
    expect(hub).toContain("'dim-jh-modal dim-jh-gatewayModal'")
    expect(hub).toContain("'dim-jh-modal dim-jh-modal--ledger'")
  })
})

describe('语义色：颜色类声明不得写裸字面量（深色主题会自动坏）', () => {
  /**
   * 与既有 `.dim-jh-settingsModal` **逐字节相同**的外投影 —— 基准口径，不是本 PR 新引入。
   * 只放行这一个值；新增任何裸色都必须先想清楚深色主题。
   */
  const ALLOWED_LITERAL = 'rgba(0, 0, 0, 0.38)'

  /** 颜色类属性（前缀族：color、background、border、box-shadow、fill、stroke、outline）。 */
  const COLOR_PROP = /^(color|background[\w-]*|border[\w-]*|box-shadow|fill|stroke|outline[\w-]*)$/

  function declarations(): Array<{ selector: string, prop: string, value: string }> {
    const out: Array<{ selector: string, prop: string, value: string }> = []
    for (const m of css.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
      const selector = m[1].trim()
      for (const decl of m[2].split(';')) {
        const idx = decl.indexOf(':')
        if (idx < 0) continue
        const prop = decl.slice(0, idx).trim().toLowerCase()
        const value = decl.slice(idx + 1).trim()
        if (prop.length > 0 && COLOR_PROP.test(prop)) out.push({ selector, prop, value })
      }
    }
    return out
  }

  /**
   * ⚠️ **只查「视觉统一」这一族选择器**（`.dim-jh-gatewayModal` / `.dim-jh-gatewaySection`
   * / `.dim-jh-modal--ledger` / `.dim-jh-settingsModal` 及其后代）。
   *
   * 为什么不查全文件：本文件里另有大量**上线前就存在**的裸色（`rgb(31 35 41 / 3%)`
   * 之类的投影与徽标色），一次全查会得到几十条历史债 ⇒ 这条守卫会被当成噪声删掉。
   * 新写的规则必须干净；历史债要清理时另开 PR（届时把 SCOPE 放宽即可）。
   */
  const SCOPE = /dim-jh-(gatewayModal|gatewaySection|settingsModal|settingsSection|today[A-Z]\w*)|dim-jh-modal--ledger/

  it('★★ 「视觉统一」这族选择器的颜色值只允许 var() / color-mix() / transparent / 白名单投影', () => {
    const offenders = declarations()
      .filter(({ selector }) => SCOPE.test(selector))
      // 只查语义色：跳过 `border: 0` / `border-width: 1px` 这类无色的
      .filter(({ value }) => /#|rgb|hsl/i.test(value))
      .filter(({ value }) => !/var\(|color-mix\(/i.test(value))
      .filter(({ value }) => !value.includes(ALLOWED_LITERAL))
      .map(({ selector, prop, value }) => `${selector} { ${prop}: ${value} }`)
    expect(offenders, `以下颜色写成了裸字面量（深色主题会坏）：\n${offenders.join('\n')}`).toEqual([])
  })

  it('★ 反向自检：扫描器在本族选择器里真的能解析出颜色声明（否则上面那条是空断言）', () => {
    const scoped = declarations().filter(({ selector }) => SCOPE.test(selector))
    expect(scoped.length, '本族至少要能解析出若干条声明').toBeGreaterThan(20)
    expect(scoped.some(d => d.prop === 'color' && /var\(/.test(d.value))).toBe(true)
    expect(scoped.some(d => d.prop === 'background' && /var\(/.test(d.value))).toBe(true)
    expect(scoped.some(d => d.prop === 'border' && /var\(/.test(d.value))).toBe(true)
  })
})
