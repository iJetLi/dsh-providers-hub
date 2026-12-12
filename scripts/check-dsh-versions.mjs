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

/** 只比大小，不做 semver 全序 —— 这里的用途仅是「有没有更新的」。 */
function isNewer(candidate, baseline) {
  if (typeof candidate !== 'string' || typeof baseline !== 'string') return false
  try {
    // 用 pnpm 自带的 semver（宿主链里必有），避免再加一个依赖
    const semver = require('semver')
    return semver.gt(candidate, baseline)
  } catch {
    // 没有 semver 时退化成字符串不等判断（只影响「是否提示」，不影响正确性）
    return candidate !== baseline
  }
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
