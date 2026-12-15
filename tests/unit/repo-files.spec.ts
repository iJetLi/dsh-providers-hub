/**
 * `tests/unit/repo-files.ts`（入库扫描面）的边界守卫（评审 #194 第四版补齐）。
 *
 * 本文件守的是上一轮审计点名的「无守卫」缺口：
 *
 * - ① 非 git 工作树必须 **fail-closed**（抛 `RepoScanUnavailableError`），
 *   绝不能降级成「返回空数组」或近似扫描；
 * - ⑦ 嵌套在父 git 仓子目录里（无自己的 `.git`）也必须抛，
 *   `--is-inside-work-tree` 会给假阳性；
 * - ⑧ 带 BOM 的 UTF-16 文本按文本扫描（含手机号必须能被判据命中）；
 * - ⑩ 返回值是缓存数组的副本，且提供测试用 reset；
 * - ⑪ 读失败（非 ENOENT）计入并告警，不静默。
 *
 * ⚠️ ①/⑦ 必须**起子进程**：`REPO_ROOT` 是 `import.meta.url` 在模块加载时定死的，
 *    不能在当前进程内切换。做法是把 `repo-files.ts` 转成 ESM（esbuild 转译）
 *    放进临时目录，`node probe.mjs` 在目标目录里跑。
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { transformSync } from 'esbuild'
import {
  REPO_ROOT,
  readRepoText,
  repoReadFailures,
  resetRepoFilesCacheForTest,
  trackedFiles,
} from './repo-files.js'

interface ProbeResult {
  threw: boolean
  name?: string
  message?: string
  count?: number
}

/** 把 `repo-files.ts` 转成 ESM 放进 `dir/tests/unit/`（`REPO_ROOT` 因此等于 `dir`）。 */
function materializeRepoFiles(dir: string): void {
  const unitDir = join(dir, 'tests', 'unit')
  mkdirSync(unitDir, { recursive: true })
  const source = readFileSync(join(REPO_ROOT, 'tests', 'unit', 'repo-files.ts'), 'utf8')
  const { code } = transformSync(source, { loader: 'ts', format: 'esm', target: 'node20' })
  writeFileSync(join(unitDir, 'repo-files.mjs'), code)
}

/** 在 `cwd` 里起一个子进程调用 `trackedFiles({ includeTests: true })`，把结果 JSON 带回来。 */
function runProbe(cwd: string): ProbeResult {
  const probe = `import { trackedFiles } from './tests/unit/repo-files.mjs'
try {
  const result = trackedFiles({ includeTests: true })
  console.log(JSON.stringify({ threw: false, count: result.files.length }))
} catch (error) {
  console.log(JSON.stringify({
    threw: true,
    name: error && error.name,
    message: error && error.message,
  }))
}
`
  writeFileSync(join(cwd, 'probe.mjs'), probe)
  const out = execFileSync(process.execPath, ['probe.mjs'], {
    cwd,
    encoding: 'utf8',
    // 固定 C locale，保证 git 的 stderr 文案稳定（断言「stderr 已带进 message」用）。
    env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
  })
  const line = out.trim().split('\n').filter((l) => l.length > 0).pop() ?? ''
  return JSON.parse(line) as ProbeResult
}

/** `dir` 是否恰好被某个 git 仓包含（正常应为 false；CI 若把 TMPDIR 放进仓里则可能 true）。 */
function insideGitRepo(dir: string): boolean {
  try {
    execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] })
    return true
  } catch {
    return false
  }
}

describe('repo-files 扫描面边界（评审 #194 第四版）', () => {
  it('★★ 非 git 工作树：trackedFiles() 抛 RepoScanUnavailableError，不返回空数组', () => {
    const dir = mkdtempSync(join(tmpdir(), 'repo-files-nogit-'))
    try {
      materializeRepoFiles(dir)
      const probe = runProbe(dir)
      expect(probe.threw, '必须抛错，绝不能返回空数组或降级扫描结果').toBe(true)
      expect(probe.name).toBe('RepoScanUnavailableError')
      // 错误文案必须可行动（明确指引 git clone）。
      expect(probe.message).toContain('git clone')
      expect(probe.count, '抛错路径不应交出文件清单').toBeUndefined()
      if (!insideGitRepo(dir)) {
        // ⑨：git 的 stderr 必须带进 message，不能只剩「不是 git 工作树」。
        expect(probe.message).toContain('git stderr')
        expect(probe.message).toMatch(/not a git repository|dubious ownership/)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('★★ 父 git 仓的子目录（无自己的 .git）也必须抛（--show-toplevel ≠ REPO_ROOT）', () => {
    const parent = mkdtempSync(join(tmpdir(), 'repo-files-parent-'))
    const nested = join(parent, 'nested')
    try {
      mkdirSync(nested, { recursive: true })
      execFileSync('git', ['init', '-q'], { cwd: parent, encoding: 'utf8' })
      materializeRepoFiles(nested)
      const probe = runProbe(nested)
      expect(probe.threw, '嵌套在父 git 仓里不能当成「本仓扫描面」').toBe(true)
      expect(probe.name).toBe('RepoScanUnavailableError')
      expect(probe.message).toContain('git clone')
      expect(probe.count).toBeUndefined()
    } finally {
      rmSync(parent, { recursive: true, force: true })
    }
  })

  it('★★ UTF-16LE（带 BOM）文本按文本解码：含手机号能被判据检出', () => {
    const dir = mkdtempSync(join(tmpdir(), 'repo-files-bom-'))
    try {
      const text = '联系电话 13800000000\n'
      // UTF-16LE + BOM（FF FE）：若不做 BOM 嗅探，NUL 字节会让它被当成二进制漏扫。
      const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')])
      writeFileSync(join(dir, 'le.txt'), le)
      const decodedLe = readRepoText('le.txt', dir)
      expect(decodedLe).toBe(text)
      expect(decodedLe?.match(/(?<!\d)1[3-9]\d{9}(?!\d)/)?.[0]).toBe('13800000000')

      // UTF-16BE + BOM（FE FF）同样解码。
      const leBody = Buffer.from(text, 'utf16le')
      const beBody = Buffer.alloc(leBody.length)
      for (let i = 0; i + 1 < leBody.length; i += 2) {
        beBody[i] = leBody[i + 1] ?? 0
        beBody[i + 1] = leBody[i] ?? 0
      }
      writeFileSync(join(dir, 'be.txt'), Buffer.concat([Buffer.from([0xfe, 0xff]), beBody]))
      expect(readRepoText('be.txt', dir)).toBe(text)

      // 无 BOM 的 UTF-16 仍无法可靠判定 ⇒ 维持返回 null（如实标注的边界）。
      writeFileSync(join(dir, 'nobom.txt'), Buffer.from(text, 'utf16le'))
      expect(readRepoText('nobom.txt', dir)).toBeNull()

      // 真正的二进制（含 NUL、无 UTF-16 BOM）仍是 null。
      writeFileSync(join(dir, 'bin.dat'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]))
      expect(readRepoText('bin.dat', dir)).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('返回值是缓存数组的副本；resetRepoFilesCacheForTest() 可清空缓存', () => {
    const first = trackedFiles({ includeTests: true }).files
    const count = first.length
    first.push('__mutated_by_caller__')
    const second = trackedFiles({ includeTests: true }).files
    expect(second).not.toContain('__mutated_by_caller__')
    expect(second).toHaveLength(count)

    resetRepoFilesCacheForTest()
    const third = trackedFiles({ includeTests: true }).files
    expect(third).toHaveLength(count)
    expect(third).toContain('.gitignore')
  })

  it('读失败（非 ENOENT）计入并告警；文件不存在不算失败', () => {
    const dir = mkdtempSync(join(tmpdir(), 'repo-files-read-'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      resetRepoFilesCacheForTest()
      expect(readRepoText('missing.txt', dir)).toBeNull()
      expect(repoReadFailures(), 'ENOENT 不是读失败').toHaveLength(0)

      writeFileSync(join(dir, 'ok.txt'), 'hello')
      expect(readRepoText('ok.txt', dir)).toBe('hello')
      expect(repoReadFailures()).toHaveLength(0)

      mkdirSync(join(dir, 'a-directory'))
      expect(readRepoText('a-directory', dir)).toBeNull()
      expect(repoReadFailures(), 'EISDIR 属于读失败，必须计入').toHaveLength(1)
      expect(repoReadFailures()[0]).toContain('a-directory')
      expect(warn).toHaveBeenCalled()
    } finally {
      warn.mockRestore()
      resetRepoFilesCacheForTest()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
