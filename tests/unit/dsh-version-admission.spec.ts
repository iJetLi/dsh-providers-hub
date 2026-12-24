/**
 * ★★★ **DSH 版本准入守卫**：判据是「**实际装着的** DSH」，不是硬编码的版本清单。
 *
 * ## 它守的是什么
 *
 * DSH 装插件时只认两条：插件自己的 `engines.dsh`，否则 `peerDependencies` 里每一个
 * `@deepseek-ai/dsh*` 区间。任一条不满足 ⇒ **整条 bundle 被静默跳过**
 * （stderr 一行 `skipping profile bundle`，界面表现为「插件整个消失」）。
 *
 * 真实事故：本包 `0.2.2-rc.5` 的三条区间只写到 `^0.2.2-rc.1`，DSH 升到
 * `0.3.0-alpha.1` 后插件被整体拒绝；而代码一行没改、接口一处没变。
 *
 * ## 为什么这条守卫**不是硬编码**
 *
 * 它**不含任何版本字面量**。判据是：
 * ① **运行时版本**取自 `@deepseek-ai/dsh-app-boot` 实际安装的那份 `package.json`
 *    （= DSH 自己的 `getDshRuntimeVersion()`，即准入时用的同一个数）；
 * ② **准入规则**直接调用宿主的 `evaluatePluginCompatibility()`，不在这里复刻一份
 *    （本仓红线：同一语义不得两套判据）；
 * ③ **待检区间**来自本仓 `package.json` 本身。
 *
 * ⇒ 结果：**只要 `pnpm add -D @deepseek-ai/dsh-app-boot@<新版本>` 升级开发基线，
 * 这条用例立刻变红**，逼你把区间一并放宽。不需要有人记得维护任何清单。
 *
 * ## 它**不能**做什么（如实标注）
 *
 * 它只回答「**当前开发基线**的 DSH 版本能不能装」。上游又发了 `0.4.0-alpha.7`
 * 而没人升级 devDependency 时，它**不会**自己知道 —— 那属于「发现新版本」，
 * 需要联网，放在 `scripts/check-dsh-versions.mjs`（`pnpm check:dsh-versions`），
 * **刻意不进 `pnpm test`**：单测禁网是本仓既定纪律（见 `vitest.config.ts`）。
 */
import { describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * ⚠️⚠️ **必须是惰性动态 import，不能静态 import**（2026-12-13 评审 #194）。
 *
 * `@deepseek-ai/dsh-app-boot` 是 devDependency：别人 `npm i --omit=dev` 装的
 * 生产副本、或刚 `git clone` 还没 `pnpm install` 的树里，它**不存在**。
 * 静态 import 会让**整个 spec 在收集阶段失败**（所有断言一起消失，而不是只跳过
 * 依赖它的那几条），这与本仓既有的两条教训同形：
 *
 * - `client-registration-id.spec.ts`：宿主真身读不到时整组 skip，并在控制台**显式告警**；
 * - `loop-recovery-reentry.spec.ts`：宿主包不在 devDependencies，故按先例惰性 import。
 *
 * ⇒ 下方 `describe` 用 `skipIf` 包住，缺失时**干净 skip 并告警**，
 *   不让「没装依赖」表现成「类型/断言错误」。
 */
interface HostCompat {
  evaluatePluginCompatibility: (
    manifest: object,
    exemptions?: Readonly<Record<string, readonly string[]>>,
    runtimeVersion?: string,
  ) => { name: string, version: string, runtimeVersion: string, requirements: Record<string, string>, exempted: boolean } | undefined
  getDshRuntimeVersion: () => string
  pluginCompatibilityWarning: (issue: unknown) => string
}

/**
 * ⚠️ `@deepseek-ai/dsh-app-boot` 的模块名必须放进**字符串变量**再 import
 * （2026-12-15 评审 #194 第四版补）。
 *
 * 原先写 `await import('@deepseek-ai/dsh-app-boot')`：运行时确实是惰性的
 * （包缺失不会让整个 spec 收集失败），但 **`tsc -p tsconfig.tests.json`
 * 仍会静态解析这个字面量** —— 缺 devDependency 时直接 `TS2307`，
 * `pretest`（= `typecheck:tests`）EXIT=2。把模块名放进变量后 `tsc` 不再
 * 静态解析，运行时仍由 Node/vitest 按变量值真实加载：
 * 装了 app-boot 时用例照常跑，没装时干净 skip。
 */
const APP_BOOT_MODULE = '@deepseek-ai/dsh-app-boot'
let host: HostCompat | undefined
try {
  host = await import(APP_BOOT_MODULE) as unknown as HostCompat
} catch {
  host = undefined
}
if (host === undefined) {
  console.warn(
    '[dsh-version-admission] ⚠️ 读不到 @deepseek-ai/dsh-app-boot ⇒ 本文件全部用例 skip。'
    + '该包是本仓 devDependency（pnpm install 后应存在）；'
    + '缺失说明这份检出没装开发依赖，**不是**「版本准入没问题」。',
  )
}

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '../..')
const require = createRequire(import.meta.url)

interface Manifest {
  name: string
  version: string
  engines?: Record<string, unknown>
  peerDependencies?: Record<string, string>
  devDependencies?: Record<string, string>
}

const MANIFEST = JSON.parse(readFileSync(resolve(REPO_ROOT, 'package.json'), 'utf8')) as Manifest

/** 只认 DSH 家族的包 —— `@deepseek-ai/cordis` / `schemastery` 不随 DSH 版本走。 */
function isDshRequirement(name: string): boolean {
  return name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-')
}

/** `package.json` 里声明了 `@deepseek-ai/dsh*` 的每一处 (所在字段, 包名, 区间)。 */
function declaredDshRequirements(): Array<{ field: string; name: string; range: string }> {
  const out: Array<{ field: string; name: string; range: string }> = []
  for (const field of ['peerDependencies', 'devDependencies'] as const) {
    const table = MANIFEST[field]
    if (table === undefined) continue
    for (const [name, range] of Object.entries(table)) {
      if (isDshRequirement(name)) out.push({ field, name, range })
    }
  }
  return out
}

/** `peerDependencies` 里已声明的最高 DSH minor（只看 peer；devDependencies 是开发基线不是承诺）。 */
function highestDeclaredPeerMinor(): { major: number; minor: number } {
  let major = -1
  let minor = -1
  for (const { field, range } of declaredDshRequirements()) {
    if (field !== 'peerDependencies') continue
    for (const part of range.split('||')) {
      const m = part.trim().match(/^(?:\^|~|=)?(\d+)\.(\d+)\.\d+/)
      if (m === null) continue
      const maj = Number(m[1])
      const min = Number(m[2])
      if (maj > major || (maj === major && min > minor)) {
        major = maj
        minor = min
      }
    }
  }
  return { major, minor }
}

/** 某个包**实际安装**的版本（装不上就是 `undefined`，由用例如实报告）。 */
function installedVersion(name: string): string | undefined {
  try {
    const pkg = JSON.parse(readFileSync(require.resolve(`${name}/package.json`), 'utf8')) as { version?: unknown }
    return typeof pkg.version === 'string' ? pkg.version : undefined
  } catch {
    return undefined
  }
}

/** `src/` 里被 import 的 DSH 包（值导入与 `import type` 分开记）。 */
function importedDshPackages(): Array<{ name: string; typeOnly: boolean; file: string }> {
  const found: Array<{ name: string; typeOnly: boolean; file: string }> = []
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = resolve(dir, entry.name)
      if (entry.isDirectory()) { visit(path); continue }
      if (!entry.name.endsWith('.ts')) continue
      for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
        const match = line.match(/^import\s+(type\s+)?.*?from\s+['"](@deepseek-ai\/dsh[a-z0-9-]*)['"]/)
        if (match === null) continue
        found.push({ name: match[2]!, typeOnly: match[1] !== undefined, file: path.replace(REPO_ROOT, '.') })
      }
    }
  }
  visit(resolve(REPO_ROOT, 'src'))
  return found
}

/** 宿主运行时版本；`host` 缺失时为 `undefined`（整个 describe 会 skip）。 */
const RUNTIME = host?.getDshRuntimeVersion()

/** 宿主函数（`host` 已保证非空时才被调用；见 `describe.skipIf`）。 */
const evaluate = (manifest: object, exemptions: Readonly<Record<string, readonly string[]>>, runtime: string) =>
host!.evaluatePluginCompatibility(manifest, exemptions, runtime)
const warning = (issue: unknown): string => host!.pluginCompatibilityWarning(issue)

describe.skipIf(host === undefined)(
  '★★★ DSH 版本准入守卫（判据 = 实际安装的宿主，不含版本字面量）',
  () => {
  /**
   * 收窄 `RUNTIME` 的类型。
   *
   * `describe.skipIf` 只保证**运行时**会跳过，TS 层看不到这层保证 —— 故在函数体
   * 内显式断言一次（顺带成为「读不到宿主就红」的第一条守卫）。
   */
  const runtime = RUNTIME as string

  it('前提：能读到宿主运行时版本（读不到就别假装验过）', () => {
    expect(runtime, '读不到 @deepseek-ai/dsh-app-boot 的版本 ⇒ 本文件全部断言失去意义')
      .toMatch(/^\d+\.\d+\.\d+/)
  })

  /**
   * 核心用例：把**真实 manifest** 交给**宿主自己的准入函数**，运行时版本取**实际安装的那份**。
   *
   * 这是本文件唯一能「随升级自动变红」的判据 —— 它模拟的正是 DSH 启动时
   * `loadProfileDirectory` 对 bundle 做的那一次检查。
   */
  it(`★ 真实 manifest 必须被主机 ${runtime} 接受（拒绝 ⇒ 插件在 profile 里整个消失）`, () => {
    const issue = evaluate(MANIFEST as unknown as object, {}, runtime)
    expect(
      issue,
      issue === undefined ? '' : `${warning(issue)}\n`
        + '⇒ 修法：把 peerDependencies 里对应区间加上覆盖该运行时的那一段（不要用 allow-version 当解）。',
    ).toBeUndefined()
  })

  /**
   * 每一条区间**单独**接受当前运行时。
   *
   * 上一条是「合起来过不过」，这条是「**是哪一条**没过」—— 漏改一处时定位到具体包名，
   * 而不是只看到一句整体拒绝。
   */
  it('★ 每一条 @deepseek-ai/dsh* 区间都单独覆盖当前运行时（漏改一处即点名）', () => {
    const offenders = declaredDshRequirements()
      .map(({ field, name, range }) => {
        const issue = evaluate(
          { name: MANIFEST.name, version: MANIFEST.version, peerDependencies: { [name]: range } },
          {},
          runtime,
        )
        return issue === undefined ? undefined : `${field}.${name}: ${range}`
      })
      .filter((value): value is string => value !== undefined)
    expect(offenders, `下列区间不覆盖运行时 ${runtime}`).toEqual([])
  })

  /**
   * **同类字段内**的区间必须逐字相同。
   *
   * 两个字段语义不同，**不能**混为一谈：
   * - `peerDependencies` = 「本插件支持哪些 DSH 版本」⇒ 同一条区间要给全部 DSH 包；
   * - `devDependencies` = 「开发基线固定在哪一版」⇒ 固定版本（`0.3.0-alpha.1`）是正常写法，
   *   具体值由上面两条用例保证「覆盖运行时、且与运行时同源」。
   *
   * 判据**从 manifest 自己派生**（按字段分组，组内去重），不写死任何版本号。
   * 真实事故里 peer 的 3 条要一起改、dev 的 4 条要一起改 —— 这条守的正是「只改了其中几条」。
   */
  it('★ 同类字段内的 @deepseek-ai/dsh* 区间必须逐字一致（防止只改其中几条）', () => {
    const groups = new Map<string, Set<string>>()
    for (const { field, range } of declaredDshRequirements()) {
      const bucket = groups.get(field) ?? new Set<string>()
      bucket.add(range)
      groups.set(field, bucket)
    }
    expect(groups.get('peerDependencies')?.size, 'peerDependencies 里必须有 DSH 区间').toBeGreaterThan(0)
    const split = [...groups].filter(([, ranges]) => ranges.size !== 1)
    expect(
      split,
      `下列字段内出现多种区间写法，必须收敛成一种：\n`
        + split.map(([field, ranges]) => `${field}: ${JSON.stringify([...ranges], null, 2)}`).join('\n'),
    ).toEqual([])
  })

  /**
   * 区间**不能宽到没有上界**。
   *
   * 「把区间改成 `>=` 或 `*` 让它永不报错」是一种看起来有效的假修复：
   * 下一个大版本（0.5 / 1.0）的破坏性变更照样会被放进来。
   *
   * 判据取 **已安装运行时** 与 **peerDependencies 已声明支持的最高 minor** 二者较高者，
   * 再往上数两个 minor 必须被拒：
   * - 为什么取两者较大值而不是只看已安装运行时：适配刚发布的 alpha 宿主时，
   *   peer 声明会先于开发基线（devDependencies / lockfile 仍锁旧版）声明支持新版。
   *   例：开发基线 `0.2.2-rc.5`、peer 已声明 `^0.4.0-alpha.1` 时，若只按运行时算 `minor + 2`
   *   会把合法声明的 `0.4.0` 本身误判成「无上界」。
   * - 例：peer 最高声明 `^0.3.0-rc.1` ⇒ `0.5.0` 被拒；声明 `^0.4.0-alpha.1` ⇒ `0.6.0` 被拒。
   * 判据由 manifest 与运行时共同派生，不硬编码版本字面量。
   */
  it('★ 区间必须有上界（由运行时与声明区间派生，不写死）：最高已声明 minor + 2 必须被拒', () => {
    const [, runtimeMajor, runtimeMinor] = runtime.match(/^(\d+)\.(\d+)\./)!
    const declared = highestDeclaredPeerMinor()
    const declaredIsHigher = declared.major > Number(runtimeMajor)
      || (declared.major === Number(runtimeMajor) && declared.minor > Number(runtimeMinor))
    const maxMajor = declaredIsHigher ? declared.major : Number(runtimeMajor)
    const maxMinor = declaredIsHigher ? declared.minor : Number(runtimeMinor)
    const tooFar = `${maxMajor}.${maxMinor + 2}.0`
    const issue = evaluate(MANIFEST as unknown as object, {}, tooFar)
    expect(
      issue,
      `区间连 ${tooFar} 都接受 ⇒ 上界形同虚设，下一个未适配的大版本会被无条件放进来。`,
    ).toBeDefined()
  })

  /**
   * ★ over-claim 闸门：上界锚点不能由声明自己抬。
   *
   * 上一条的 `tooFar = max(运行时, 声明最高 minor) + 2` 是**自指**的：往 peer 里追加
   * `|| ^0.5.0` 会让 `tooFar` 从 0.6.0 一起抬到 0.7.0，其余断言全绿 —— 但 0.5.0
   * 从未适配（M5a 实测）。声明的上界必须有**不由声明派生**的锚点：
   * `peerDependencies` 已声明的最高 minor ≤ **实际安装运行时**的 minor + 2。
   * 当前声明到 0.4（minor 4）≤ 运行时 0.2.2 的 minor 2 + 2 ⇒ 通过；
   * 追加 `|| ^0.5.0` ⇒ 5 > 4 红；追加 0.5/0.6/0.7 ⇒ 7 > 4 红（M14）。
   * 要适配更高的 minor，先升开发基线（devDependencies 的 dsh-app-boot）让运行时锚点先动，
   * 不许只改声明。
   */
  it('★ peer 声明的最高 minor 不得超过实际安装运行时 +2（防声明自抬上界）', () => {
    const [, rtMajor, rtMinor] = runtime.match(/^(\d+)\.(\d+)\./)!
    const declared = highestDeclaredPeerMinor()
    const ceilingMajor = Number(rtMajor)
    const ceilingMinor = Number(rtMinor) + 2
    const over = declared.major > ceilingMajor
      || (declared.major === ceilingMajor && declared.minor > ceilingMinor)
    expect(
      over,
      `peerDependencies 最高声明到 ${declared.major}.${declared.minor}，超出运行时 ${runtime} 的 +2 锚点 ${ceilingMajor}.${ceilingMinor}（over-claim）`,
    ).toBe(false)
  })

  /**
   * ★ 显式钉住「下一个未适配 minor」：运行时 minor +3 的 x.0.0 与其 alpha 预发布必被拒。
   * 与上一条互补：上一条管声明别越界；这条直接验证宿主 gate 对越界版本真的返回 unmet。
   * 版本由运行时派生（当前 0.2.2 ⇒ 0.5.0 / 0.5.0-alpha.1），不写死字面量。
   */
  it('★ 运行时 minor +3 的下一档必须被拒（0.5.0 与 0.5.0-alpha.1 均 unmet）', () => {
    const [, rtMajor, rtMinor] = runtime.match(/^(\d+)\.(\d+)\./)!
    const next = `${rtMajor}.${Number(rtMinor) + 3}`
    for (const version of [`${next}.0`, `${next}.0-alpha.1`]) {
      const issue = evaluate(MANIFEST as unknown as object, {}, version)
      expect(issue, `区间接受了未适配的 ${version} ⇒ over-claim`).toBeDefined()
    }
  })

  it('★ 区间禁止写成通配或裸 `>=`（防止绕过并集枚举把未适配版本放进来）', () => {
    const bad = declaredDshRequirements()
      .filter(({ range }) => range.includes('*') || />=/.test(range))
      .map(({ field, name, range }) => `${field}.${name}: ${range}`)
    expect(bad, 'dsh 区间必须枚举 minor tuple 并集（如 ^0.x.y-rc.z），不能用 * 或 >=').toEqual([])
  })

  /**
   * 每个被 import 的 DSH 包都要在 manifest 里声明。
   *
   * 值导入 ⇒ 必须在 `peerDependencies`（运行期由宿主提供）；
   * `import type` ⇒ 在 `devDependencies` 即可（只为类型检查）。
   */
  it('★ 每个 src 里 import 的 DSH 包都已声明（值导入必须在 peerDependencies）', () => {
    const peer = new Set(Object.keys(MANIFEST.peerDependencies ?? {}))
    const dev = new Set(Object.keys(MANIFEST.devDependencies ?? {}))
    const problems: string[] = []
    for (const { name, typeOnly, file } of importedDshPackages()) {
      if (typeOnly) { if (!peer.has(name) && !dev.has(name)) problems.push(`${file}: ${name}（类型导入，两处都没声明）`) }
      else if (!peer.has(name)) problems.push(`${file}: ${name}（值导入，必须在 peerDependencies）`)
    }
    expect(problems, `下列包未按约定声明：\n${problems.join('\n')}`).toEqual([])
  })

  /**
   * 开发基线装着的每个 DSH 包，版本必须与运行时同源。
   *
   * 若 `dsh-llm` 装成 0.2.x 而 `dsh-app-boot` 是 0.3.x，就会出现
   * 「拿 0.3 的准入规则检查，却编译在 0.2 的声明上」—— 本仓 tsconfig 的
   * `noEmitOnError` 注释里那起「新旧混装」事故正是这个形状。
   */
  it('★ 开发基线的 DSH 包版本必须与运行时一致（防新旧混装）', () => {
    const mismatched: string[] = []
    for (const name of ['dsh-agent', 'dsh-commands', 'dsh-credentials', 'dsh-llm']) {
      const version = installedVersion(`@deepseek-ai/${name}`)
      if (version === undefined) { mismatched.push(`@deepseek-ai/${name}: 未安装`); continue }
      if (version !== runtime) mismatched.push(`@deepseek-ai/${name}: ${version} ≠ 运行时 ${runtime}`)
    }
    expect(mismatched, `开发基线与运行时不同源：\n${mismatched.join('\n')}`).toEqual([])
  })
})
