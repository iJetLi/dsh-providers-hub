/**
 * `package.json` 的**入口路径必须真实存在**（守卫 TypeScript 消费者拿不到类型，2026-12-12）。
 *
 * ## 被修的缺陷（历史遗留，`v0.2.2-rc.5` 的 tag 里同样如此）
 *
 * 发布包的入口声明是：
 *
 * ```json
 * "main":  "lib/index.js",              // ✅ 存在
 * "types": "lib/types/index.d.ts",      // ❌ 这个文件从来没有过
 * "exports": { ".": { "types": "./lib/types/index.d.ts", "default": "./lib/index.js" } }
 * ```
 *
 * 而 `tsconfig.json` 是 `rootDir: "src"` + `outDir: "lib"` + `declaration: true`
 * 且**没有** `declarationDir` ⇒ 声明文件落在**与 `.js` 同级**的位置，
 * 实际产物是 **`lib/index.d.ts`**（实测 `npx tsc -p tsconfig.json` 后
 * `ls lib/*.d.ts`：343 个 `.d.ts` 全在 `lib/` 顶层，`lib/types/` 根本不存在）。
 *
 * ⇒ 后果：**TypeScript 消费者引用本包时拿不到任何类型**，`import … from
 * 'dsh-providers-hub'` 报 `Could not find a declaration file for module …` /
 * 在 `node16` 解析下直接 `TS7016`。运行时（`main`）不受影响 —— 这正是它
 * 能潜伏一年多的原因：**只影响宿主侧以外的 TS 消费者和 IDE 跳转**，
 * 而本插件的主消费者（DSH）自己不做类型检查。
 *
 * ## 本文件的四条守卫（为什么这么写）
 *
 * 1. **存在性**：`main` / `types` / `exports` 里**每一个**指向 `lib/` 的路径
 *    都必须在磁盘上存在。这直接锁死本缺陷 —— 指错一次就红。
 * 2. **可 skip**：`lib/` 已 gitignore，**干净检出（未构建）时整组跳过**，
 *    绝不能因为「没构建」而红（CI 不一定跑构建）。判据是 `lib/` 目录是否存在，
 *    与 `lib/client/jet-hub.js` 是否存在**无关**（后者只由 esbuild 产出）。
 * 3. **结构**：`types` 必须以 `.d.ts` 结尾，且**由 `tsconfig` 派生**出它的
 *    唯一正确取值 —— 不只验「存在」，还验「就是 tsc 会把 `main` 的声明写到哪」。
 *    这条**不需要 `lib/`** 就能判（纯配置推导），故在干净检出里也生效。
 * 4. **可发布**：若 `package.json` 有 `files` 字段，`lib` 必须在其中（否则
 *    即使路径写对，`npm pack` 也不会把 `lib/` 打进 tarball）。
 *
 * ⚠️ 本文件是**源码级**守卫：读 `package.json` 的 **JSON**（不是文本 grep），
 * 注释/格式都不会造成假绿。
 *
 * ⚠️ **刻意不覆盖的一类**：`exports["./client"]` 指向 `lib/client/jet-hub.js`
 * —— 那是 esbuild 的浏览器 bundle，**从来就没有 `.d.ts`**（也没有 `types`
 * 条件）。它不是「类型路径写错」，本文件只保证它指向的文件存在。
 */
import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, posix, resolve } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '../..')

/** 剥掉 JSONC 的注释与尾逗号（`tsconfig.json` 是带注释的 JSON）。 */
function parseJsonc(text: string): unknown {
  let out = ''
  let inString = false
  let inLineComment = false
  let inBlockComment = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    const next = text[i + 1]
    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false
        out += ch
      }
      continue
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false
        i += 1
      }
      continue
    }
    if (inString) {
      out += ch
      if (ch === '\\') {
        out += text[i + 1] ?? ''
        i += 1
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      continue
    }
    if (ch === '/' && next === '/') {
      inLineComment = true
      i += 1
      continue
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true
      i += 1
      continue
    }
    out += ch
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'))
}

interface TsConfig {
  compilerOptions?: {
    outDir?: string
    rootDir?: string
    declaration?: boolean
    declarationDir?: string
  }
}

interface Pkg {
  main?: string
  types?: string
  typings?: string
  exports?: unknown
  files?: string[]
}

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf-8')) as Pkg
const tsconfig = parseJsonc(readFileSync(join(root, 'tsconfig.json'), 'utf-8')) as TsConfig

/** `./lib/index.js` / `lib/index.js` 统一成 `lib/index.js`。 */
function normalize(entryPath: string): string {
  return posix.normalize(entryPath.replace(/^\.\//, ''))
}

/** 递归收集 `exports` 里**所有**字符串值（含条件对象、数组回退、通配子路径）。 */
function collectExportPaths(exportsField: unknown): string[] {
  const found: string[] = []
  const walk = (node: unknown): void => {
    if (typeof node === 'string') {
      found.push(node)
      return
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item)
      return
    }
    if (node !== null && typeof node === 'object') {
      for (const value of Object.values(node as Record<string, unknown>)) walk(value)
    }
  }
  walk(exportsField)
  return found
}

/** `exports` 里**条件名恰好是 `types`** 的那些值（子路径的 `types` 也要逐条核对）。 */
function collectExportTypeConditions(exportsField: unknown): Array<{ key: string, value: string }> {
  const found: Array<{ key: string, value: string }> = []
  const walk = (node: unknown, trail: string): void => {
    if (node === null || typeof node !== 'object' || Array.isArray(node)) return
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      const path = `${trail}${trail ? '.' : ''}${key}`
      if (key === 'types' && typeof value === 'string') {
        found.push({ key: path, value })
        continue
      }
      walk(value, path)
    }
  }
  walk(exportsField, '')
  return found
}

/** 指向 `lib/` 的所有声明路径（`main` / `types` / `exports` 三处，去重）。 */
const declaredLibPaths = [...new Set(
  [pkg.main, pkg.types, pkg.typings, ...collectExportPaths(pkg.exports)]
    .filter((value): value is string => typeof value === 'string' && value.length > 0)
    .map(normalize)
    .filter((value) => value === 'lib' || value.startsWith('lib/')),
)].sort()

const libDir = join(root, 'lib')
const libBuilt = existsSync(libDir) && statSync(libDir).isDirectory()

describe('package.json 入口声明：结构性（不依赖 lib/ 是否构建）', () => {
  it('主入口与类型入口都存在且形态正确', () => {
    expect(typeof pkg.main, 'package.json 必须有 main').toBe('string')
    expect(pkg.main, 'main 必须指向 .js 产物').toMatch(/\.(js|mjs|cjs)$/)
    expect(typeof pkg.types, 'package.json 必须有 types（TS 消费者全靠它）').toBe('string')
    expect(
      pkg.types,
      '★★ types 必须以 .d.ts 结尾 —— 指向 .js / .ts 源文件都是错的（后者消费者解析不到）',
    ).toMatch(/\.d\.ts$/)
  })

  it('★★ types 必须是 tsconfig 会把 main 的声明写到的那一个文件（不是「某个能存在的地方」）', () => {
    // 判据从 tsconfig **推导**，而不是把 `lib/index.d.ts` 写死在测试里 ——
    // 将来若真的改成 `declarationDir`，只要配置与 package.json 同步改就仍然绿。
    const options = tsconfig.compilerOptions ?? {}
    expect(options.declaration, 'tsconfig 必须开 declaration，否则根本没有 .d.ts 可指').toBe(true)
    const outDir = options.outDir ?? '.'
    const rootDir = options.rootDir ?? '.'
    const declarationDir = options.declarationDir ?? outDir

    const main = normalize(pkg.main as string)
    // main 相对 outDir 的路径 → 换成 declarationDir 下的同名 .d.ts
    const relative = posix.relative(posix.normalize(outDir), main).replace(/\.(js|mjs|cjs)$/, '.d.ts')
    const expectedTypes = normalize(posix.join(posix.normalize(declarationDir), relative))

    expect(
      normalize(pkg.types as string),
      `★★ types 与 tsc 的实际产物不一致：tsconfig（outDir=${outDir}, rootDir=${rootDir}, `
      + `declarationDir=${options.declarationDir ?? '(未设)'}）会把 main 的声明写到 `
      + `「${expectedTypes}」，而 package.json 写的是「${normalize(pkg.types as string)}」`,
    ).toBe(expectedTypes)
  })

  it('★ exports 里每一处 types 条件也都是 .d.ts（含子路径）', () => {
    const typeConditions = collectExportTypeConditions(pkg.exports)
    expect(typeConditions.length, 'exports 的 "." 至少应有一个 types 条件').toBeGreaterThan(0)
    for (const { key, value } of typeConditions) {
      expect(value, `★★ exports 条件「${key}」必须指向 .d.ts：${value}`).toMatch(/\.d\.ts$/)
    }
  })

  it('★ types 必须落在 files 的覆盖范围内（否则 npm pack 不带它）', () => {
    const files = pkg.files
    expect(Array.isArray(files), 'package.json 必须有 files（否则会把仓库里的杂项一起发布）').toBe(true)
    const included = files as string[]
    expect(included.some((entry) => entry === 'lib' || entry === 'lib/' || entry.startsWith('lib/')), '★ files 必须包含 lib —— 类型与运行时代码都在这里').toBe(true)
    // 更细的一条：types 与 main 的首段目录都必须被 files 的某个条目覆盖
    for (const entryPath of [normalize(pkg.types as string), normalize(pkg.main as string)]) {
      const top = entryPath.split('/')[0]
      expect(
        included.some((entry) => entry === top || entry.startsWith(`${top}/`)),
        `★ files 未覆盖入口「${entryPath}」所在的「${top}」`,
      ).toBe(true)
    }
  })
})

describe.skipIf(!libBuilt)('package.json 入口声明：指向 lib/ 的路径都必须真实存在', () => {
  it('至少收集到 main + types（防「过滤器写错导致 0 条断言」的假绿）', () => {
    expect(declaredLibPaths, '★ 收集到的 lib/ 路径为空 ⇒ 本组断言是空转').toContain('lib/index.js')
    expect(declaredLibPaths).toContain('lib/index.d.ts')
  })

  it('★ main / types / exports 里每一个指向 lib/ 的路径都在磁盘上存在', () => {
    const missing = declaredLibPaths
      .filter((entryPath) => !entryPath.includes('*')) // 通配子路径（如 ./locale/*.json）不在此处判
      .filter((entryPath) => !existsSync(join(root, entryPath)))
    expect(
      missing,
      `★★ 这些入口路径在磁盘上不存在：${missing.join('、')} —— `
      + `（types 指错会让 TS 消费者拿不到类型；运行时入口指错会启动失败）`,
    ).toEqual([])
  })

  it('★ types 指向的文件确实存在（本缺陷的原样复现点）', () => {
    expect(existsSync(join(root, normalize(pkg.types as string)))).toBe(true)
    expect(existsSync(join(root, normalize((pkg.main as string).replace(/\.(js|mjs|cjs)$/, '.d.ts'))))).toBe(true)
  })
})