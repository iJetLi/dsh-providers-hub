#!/usr/bin/env node
/**
 * 询问 npm 注册表：**上游有没有发布比开发基线更新的 DSH**。
 *
 * ## 为什么它不在 `pnpm test` 里
 *
 * 单测**禁网**（`vitest.config.ts` 的既定纪律：`DSH_UNIT_TEST_NO_WREQ=1` 等）。
 * 「上游发新版了」是个**会随时间变化的外部事实**，把它做成断言 = 制造随时间
 * 自行变红的测试，那是 flaky 的另一种写法。
 *
 * ⇒ 拆成两步：
 * - `tests/unit/dsh-version-admission.spec.ts`：**离线**，守「当前开发基线能不能装」。
 *   升级 `@deepseek-ai/dsh-app-boot` 的那一刻它就变红。
 * - 本脚本：**联网**，答「要不要升级开发基线」。人工或 CI 定时跑，不阻塞提交。
 *
 * ## 输出什么
 *
 * 逐个包对比 `dist-tags` 与已安装版本，给出**可执行**的建议：
 * 哪些包有更新、更新到什么、以及更新后需要同步放宽哪一处区间。
 *
 * 退出码：0 = 全部已是最新；1 = 有更新（便于 CI 里当闸门）；2 = 查询失败。
 *
 * 用法：`pnpm check:dsh-versions`（可加 `--json`）。
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..')
const require = createRequire(import.meta.url)

/** 与本插件运行期强相关的 DSH 包（`src/` 里真的 import 的那些 + 准入规则来源）。 */
const WATCHED = [
  '@deepseek-ai/dsh-app-boot',
  '@deepseek-ai/dsh-llm',
  '@deepseek-ai/dsh-credentials',
  '@deepseek-ai/dsh-commands',
  '@deepseek-ai/dsh-agent',
]

const JSON_OUT = process.argv.includes('--json')

function installed(name) {
  try {
    return JSON.parse(readFileSync(require.resolve(`${name}/package.json`), 'utf8')).version
  } catch {
    return undefined
  }
}

/** 问注册表要 `dist-tags`（`latest` / `next` / `alpha` …）。失败返回 `undefined`。 */
async function distTags(name) {
  const url = `https://registry.npmjs.org/${name.replace('/', '%2F')}`
  const response = await fetch(url, { headers: { accept: 'application/vnd.npm.install-v1+json' } })
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${name}`)
  const body = await response.json()
  return body['dist-tags'] ?? {}
}

/**
 * 比较两个 semver（含预发布），返回 <0 / 0 / >0；无法比较返回 null。
 *
 * ⚠️⚠️ **不依赖 semver 包**（2026-12-13 评审 #194）：本仓 devDependencies 里没有
 * semver，它只存在于 pnpm 内部；原实现 `require('semver')` 恒抛，于是每次调用都
 * 落进 catch 并退化成 `candidate !== baseline` —— 那不是「比较」而是「不等」，
 * 任何与当前不同的 dist-tag（包括**更旧的**）都会被报成「有新版本」，且不报错。
 *
 * ⇒ 本函数自己实现 SemVer 2.0.0 的比较（足够本脚本用）：
 * `major.minor.patch[-prerelease][+build]`；预发布按规范的标识符逐段比较
 * （数字段按数值、字母段按字典序、数字段 < 字母段、段多者胜）。
 * 解析不了的串返回 null，**调用方必须显式处理**（不得当成「不同即更新」）。
 *
 * @param {string} a
 * @param {string} b
 * @returns {number | null}
 */
function compareVersions(a, b) {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (pa === null || pb === null) return null
  for (const key of ['major', 'minor', 'patch']) {
    if (pa[key] !== pb[key]) return pa[key] - pb[key]
  }
  // 无预发布 > 有预发布
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0
  if (pa.pre.length === 0) return 1
  if (pb.pre.length === 0) return -1
  for (let i = 0; i < Math.max(pa.pre.length, pb.pre.length); i += 1) {
    const x = pa.pre[i]
    const y = pb.pre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const xn = /^\d+$/.test(x)
    const yn = /^\d+$/.test(y)
    if (xn && yn) {
      const d = Number(x) - Number(y)
      if (d !== 0) return d
      continue
    }
    // 数字标识符优先级低于字母标识符
    if (xn !== yn) return xn ? -1 : 1
    if (x !== y) return x < y ? -1 : 1
  }
  return 0
}

/** 解析 semver；不合法返回 null。 */
function parseSemver(version) {
  if (typeof version !== 'string') return null
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(version.trim())
  if (m === null) return null
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] === undefined ? [] : m[4].split('.'),
  }
}

/** `a` 是否严格新于 `b`；无法比较时返回 false（调用方另行标注「无法判定」）。 */
function isNewer(a, b) {
  const cmp = compareVersions(a, b)
  return cmp !== null && cmp > 0
}

/** 该版本是否可被解析（用于标记「无法判定」）。 */
function isComparable(v) {
  return parseSemver(v) !== null
}

async function main() {
  const rows = await Promise.all(WATCHED.map(async (name) => {
    const current = installed(name)
    try {
      const tags = await distTags(name)
      const newest = Object.values(tags)
        .filter((version) => typeof version === 'string')
        .sort((a, b) => (isNewer(a, b) ? 1 : -1))
        .at(-1)
      return { name, current, tags, newest, newer: isNewer(newest, current) }
    } catch (error) {
      return { name, current, error: error instanceof Error ? error.message : String(error) }
    }
  }))

  const failed = rows.filter((row) => row.error !== undefined)
  const outdated = rows.filter((row) => row.newer === true)

  if (JSON_OUT) {
    process.stdout.write(`${JSON.stringify({ rows, failed: failed.length, outdated: outdated.length }, null, 2)}\n`)
  } else {
    for (const row of rows) {
      if (row.error !== undefined) { process.stdout.write(`${row.name.padEnd(32)} 查询失败：${row.error}\n`); continue }
      const flag = row.newer === true ? '← 有新版本' : ''
      process.stdout.write(`${row.name.padEnd(32)} 基线 ${String(row.current ?? '(未安装)').padEnd(16)} 上游 ${String(row.newest).padEnd(16)} ${flag}\n`)
    }
    if (outdated.length > 0) {
      process.stdout.write(
        '\n上游有更新的 DSH。升级开发基线的步骤：\n'
        + `  pnpm add -D ${outdated.map((row) => `${row.name}@${row.newest}`).join(' ')}\n`
        + '  pnpm typecheck && pnpm typecheck:tests && pnpm test\n'
        + '  再把 package.json 的 peerDependencies 区间放宽到覆盖新版本（漏一处就会被\n'
        + '  tests/unit/dsh-version-admission.spec.ts 当场点名）。\n',
      )
    }
  }

  if (failed.length > 0) process.exitCode = 2
  else if (outdated.length > 0) process.exitCode = 1
}

await main()
