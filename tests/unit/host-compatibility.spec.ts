import { readFileSync } from 'node:fs'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * ★★★ **宿主兼容性判据回归**（DSH 0.3.0-rc.1 迁移，2026-12-12）。
 *
 * ## 为什么必须有这份用例
 *
 * 「这个插件与当前 DSH 版本不兼容」**不是**由本仓任何代码决定的，而是宿主
 * `@deepseek-ai/dsh-app-boot` 的 `plugin-compatibility.ts` 判的。它的判据（0.3.0-rc.1 源码）：
 *
 * 1. 插件 `package.json` 有**自己的** `engines.dsh` ⇒ 只比它（`peerDependencies` 全部忽略）；
 * 2. 否则遍历 `peerDependencies` 里所有 `@deepseek-ai/dsh` / `@deepseek-ai/dsh-*`，
 *    逐个用 `semver.satisfies(runtimeVersion, range, { includePrerelease: true })` 比；
 * 3. 任一不满足 ⇒ 记下 `requirements`，运行时拒绝**装载**该 bundle（UI 显示「未运行」）。
 *
 * 本仓走的是第 2 条（**没有** `engines.dsh`），而 0.3.0-rc.1 落在 `^0.2.2-rc.1` 之外
 * （caret 对 0.x 等价 `>=0.2.2-rc.1 <0.3.0`）⇒ 三个 peer 全部 unmet ⇒ 正是用户看到的那条提示。
 *
 * 教训：**改 `peerDependencies` 的版本范围 = 改插件能否被装载**，而 `tsc` 对它零感知
 * （`package.json` 不在任何 tsconfig 的 include 里）。没有这份用例时，把 `^0.3.0-rc.1`
 * 从 union 里删掉不会有任何东西变红，直到用户升级宿主。
 *
 * ## 判据来源与「不是复刻」
 *
 * 这里**直接 import 宿主自己的实现**（不抄逻辑）：优先 `$DSH_HOST_NODE_MODULES`，
 * 其次 `~/.dsh/profiles/node_modules`（宿主包装在共享的 profiles 层，本机实测），
 * 最后跳过。`runtimeVersion` 显式传入，故无论本机装的是 0.2.x 还是 0.3.x 的
 * app-boot，都能分别断言「声称支持的那几个宿主版本」。
 *
 * ⚠️ 反向验证已做：把 `package.json` 的三个 peer 改回只到 `^0.2.2-rc.1`，
 * 「0.3.0-rc.1 必须兼容」那条立刻变红（见 commit 说明）；把 union 里的
 * `^0.2.2-rc.1` 删掉则「0.2.2-rc.5 必须兼容」变红。两条各自独立。
 */

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const manifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')) as {
  name: string
  version: string
}

/**
 * 本插件**声称支持**的宿主版本（= peer union 必须让每一个都 `satisfies`）。
 *
 * ⚠️ 这不是「历史上跑过」的清单，而是**持续承诺**：`0.2.2-rc.5` / `0.3.0-rc.1` 是既有
 * 用户 profile 正在跑的宿主，`0.3.0-rc.4` 是当前 npm `latest` 正式版，`0.4.0-alpha.1`
 * 是新增支持的首个 `0.4.0` alpha 开发版。它们**共用同一个产物**（宿主 README：
 * linked packages use that checkout's dependencies and peers）
 * ⇒ 同一个产物必须同时满足以上全部版本，删任一条都是把另一类 profile 判死。
 */
const SUPPORTED_RUNTIMES = ['0.2.2-rc.5', '0.3.0-rc.1', '0.3.0-rc.4', '0.4.0-alpha.1'] as const

/** 宿主判据的最小接口（只声明本用例用到的两个成员）。 */
interface HostCompatibilityCriterion {
  evaluatePluginCompatibility: (
    manifest: object,
    exemptions?: Readonly<Record<string, readonly string[]>>,
    runtimeVersion?: string,
  ) => { name: string; version: string; runtimeVersion: string; requirements: Record<string, string> } | undefined
  pluginCompatibilityWarning: (issue: {
    name: string
    version: string
    runtimeVersion: string
    requirements: Record<string, string>
    exempted: boolean
  }) => string
}

function hostNodeModulesCandidates(): string[] {
  const candidates: string[] = []
  const override = process.env.DSH_HOST_NODE_MODULES
  if (typeof override === 'string' && override.length > 0) candidates.push(override)
  candidates.push(join(homedir(), '.dsh', 'profiles', 'node_modules'))
  candidates.push(join(packageRoot, 'node_modules'))
  return candidates
}

function hostNodeModules(): string | null {
  for (const candidate of hostNodeModulesCandidates()) {
    if (existsSync(join(candidate, '@deepseek-ai', 'dsh-app-boot', 'package.json'))) return candidate
  }
  return null
}

const hostModules = hostNodeModules()

/**
 * 用宿主**自己的**判据函数判定；宿主包缺失时整份套件干净 skip
 * （沿用 `jet-hub-styles-ownership.spec.ts` / `loop-recovery-reentry.spec.ts` 的先例：
 * 宿主包只随 DSH 安装，不在 devDependencies 里）。
 */
async function loadCriterion(nodeModules: string): Promise<HostCompatibilityCriterion> {
  const entry = join(nodeModules, '@deepseek-ai', 'dsh-app-boot', 'lib', 'index.js')
  // 动态定位的宿主模块没有本地类型声明 —— 只在**这一处**用接口收口，不向调用点扩散 any。
  const loaded: unknown = await import(pathToFileURL(entry).href)
  const criterion = loaded as Partial<HostCompatibilityCriterion>
  if (typeof criterion.evaluatePluginCompatibility !== 'function'
    || typeof criterion.pluginCompatibilityWarning !== 'function') {
    throw new Error(`${entry} 缺少 evaluatePluginCompatibility / pluginCompatibilityWarning（宿主判据 API 变了）`)
  }
  return criterion as HostCompatibilityCriterion
}

describe.skipIf(hostModules === null)('宿主兼容性判据（读宿主自己的 plugin-compatibility）', () => {
  /** 每个运行时版本一条：断言「不被判不兼容」。 */
  it.each(SUPPORTED_RUNTIMES)('声称支持的宿主 %s 不得判定为不兼容', async (runtimeVersion) => {
    const criterion = await loadCriterion(hostModules as string)
    const issue = criterion.evaluatePluginCompatibility(manifest, {}, runtimeVersion)
    // 失败时把宿主原文打出来：它会指名是哪几个 peer、各自的要求范围。
    expect(issue && criterion.pluginCompatibilityWarning({ ...issue, exempted: false })).toBeUndefined()
  })

  /**
   * 反向闸门：判据必须有牙。
   *
   * 若哪天宿主的 `evaluatePluginCompatibility` 变成恒返回 `undefined`（签名变了、
   * 改成只读 `engines.dsh` 等），上面那几条会**全部恒真**地通过 —— 这条用例用一份
   * 「只到 0.2.2」的旧声明去撞 0.3.0，要求它**必须**被判不兼容。
   */
  /**
   * 控负（0.4.0-alpha.1）：只声明到 0.3.0 的旧 peer 必须被 0.4.0-alpha.1 判为不兼容。
   * 本条直接锁死「本次修复前」的状态：基线 `814f27dd` 的 peer 并集正是只到 `^0.3.0-rc.1`，
   * 拿它撞 0.4.0-alpha.1 必须返回 unmet requirements。
   */
  it('控负：只声明到 0.3.0 的旧 peer 必须被 0.4.0-alpha.1 判为不兼容', async () => {
    const criterion = await loadCriterion(hostModules as string)
    const legacy = {
      ...manifest,
      peerDependencies: {
        ...(manifest as { peerDependencies?: Record<string, string> }).peerDependencies,
        '@deepseek-ai/dsh-llm': '^0.1.2-rc.1 || ^0.1.7-rc.2 || ^0.2.0-rc.1 || ^0.2.1-rc.2 || ^0.2.2-rc.1 || ^0.3.0-rc.1',
      },
    }
    const issue = criterion.evaluatePluginCompatibility(legacy, {}, '0.4.0-alpha.1')
    expect(issue, '判据对未追加 0.4.0 的旧范围必须报不兼容').toBeDefined()
    expect(issue?.requirements, '必须点名 dsh-llm 这一个 peer').toHaveProperty('@deepseek-ai/dsh-llm')
  })

  it('控负：只声明到 0.2.2 的旧 peer 必须被 0.3.0-rc.1 判为不兼容（判据不是恒真）', async () => {
    const criterion = await loadCriterion(hostModules as string)
    const legacy = {
      ...manifest,
      peerDependencies: {
        ...(manifest as { peerDependencies?: Record<string, string> }).peerDependencies,
        '@deepseek-ai/dsh-llm': '^0.1.2-rc.1 || ^0.1.7-rc.2 || ^0.2.0-rc.1 || ^0.2.1-rc.2 || ^0.2.2-rc.1',
      },
    }
    const issue = criterion.evaluatePluginCompatibility(legacy, {}, '0.3.0-rc.1')
    expect(issue, '判据对旧范围必须报不兼容').toBeDefined()
    expect(issue?.requirements, '必须点名 dsh-llm 这一个 peer').toHaveProperty('@deepseek-ai/dsh-llm')
  })

  /**
   * 本仓**刻意没有** `engines.dsh`：一旦有它，宿主只比它、**完全忽略** peerDependencies
   * （见判据第 1 条）。那时本用例上面对 peer union 的断言就全是空转 —— 把这条钉住，
   * 免得将来有人「顺手补个 engines.dsh」而以为 peer 还在生效。
   */
  it('本仓走 peerDependencies 判据（没有 engines.dsh，否则 peer 断言全部空转）', () => {
    const engines = (manifest as { engines?: Record<string, unknown> }).engines
    expect(engines?.dsh, '若确实要改成 engines.dsh，请把本套件改成直接断言该字段').toBeUndefined()
  })
})