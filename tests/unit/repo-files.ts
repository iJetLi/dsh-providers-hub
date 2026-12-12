import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * **入库文件扫描面**的唯一实现（仓库卫生类守卫共用）。
 *
 * ## 为什么需要这个模块（2026-12-12）
 *
 * 两条守卫（`repo-pii-guard.spec.ts` / `plugin-meta-detail.spec.ts`）都以
 * `git ls-files` 为判据 —— 那**确实是**区分「仓库里真有」与「我这台机器上有」
 * 的唯一权威手段（`docs/implementation-notes.md` 这类未入库笔记在本机磁盘上
 * **存在**，`existsSync` 会放行，而用户克隆仓库后找不到）。
 *
 * ⚠️ 但它**没有降级路径**：`execFileSync('git', ...)` 在非 git 目录里直接抛
 * `fatal: not a git repository` ⇒ 整个 spec 收集阶段失败（6 条用例一起消失）。
 * 实测触发场景：**从 Gitee 下载的源码压缩包**（本会话就是这个形态，`Test-Path .git` = False）。
 * 那不是「判据错了」，是「判据没有备用通道」。
 *
 * ## 降级判据（`grade = 'filesystem'`）是什么、以及它**丢掉了什么**
 *
 * 无 git 时改用文件系统遍历 + `.gitignore` 规则近似。**它不等价于 `git ls-files`**：
 *
 * | 能力 | git 世代 | filesystem 世代 |
 * |---|---|---|
 * | 列出仓库内文件 | 精确（索引） | 近似（遍历 + 忽略规则） |
 * | 区分「入库」与「本机被忽略」 | 精确 | 仅对**已写进 .gitignore** 的形态有效 |
 * | 识别「本机私有但没写 ignore」 | 不会误判（索引里没有就是没有） | **会误判为入库**（看到就算） |
 *
 * ⇒ **降级世代必须在输出里说出来**（见 {@link scanGradeWarning}），不许静默当成
 *   等价判据 —— 本仓已记录过同型教训（审计 F6：整组静默 skip 而 `vitest` 仍 exit 0，
 *   等于把「绿」当成了「验过」）。
 */

const HERE = dirname(fileURLToPath(import.meta.url))
/** 仓库根（`tests/unit/` 上两级）。 */
export const REPO_ROOT = resolve(HERE, '../..')

/** 扫描世代：`git` = `git ls-files`；`filesystem` = 遍历 + .gitignore 近似。 */
export type ScanGrade = 'git' | 'filesystem'

/**
 * 世代判定结果的**进程内缓存**。
 *
 * ⚠️ 必须有：`gitTracks()` 按引用逐条调用（一份 DETAIL 里有十几条 `docs/` 引用），
 * 若每次重跑 `git rev-parse` + `git ls-files`，单条用例会超 5s 默认 timeout
 * （fork 首轮实测：`plugin-meta-detail` 两条用例 Test timed out in 5000ms）。
 * 世代的输入只有「cwd 是不是工作树」与一个环境变量，二者在单次进程内不会变。
 */
let CACHED_GRADE: ScanGrade | undefined

/** 已缓存的入库文件清单（`git` 世代一次性取出后复用）。 */
let CACHED_TRACKED: Set<string> | undefined

/**
 * 判定当前目录是不是 git 工作树。
 *
 * ⚠️ 不能用「`.git` 目录是否存在」：worktree / 子模块里 `.git` 是**文件**不是目录。
 * 故用 `git rev-parse --is-inside-work-tree`，它同时覆盖两种形态。
 * git 未安装（`ENOENT`）同样返回 false。
 */
export function scanGrade(): ScanGrade {
  if (process.env.DSH_FORCE_FILESYSTEM_SCAN === '1') return 'filesystem'
  if (CACHED_GRADE !== undefined) return CACHED_GRADE
  try {
    const out = execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    CACHED_GRADE = out.trim() === 'true' ? 'git' : 'filesystem'
  } catch {
    CACHED_GRADE = 'filesystem'
  }
  return CACHED_GRADE
}

/**
 * 降级时**必须打出去**的告警（由各 spec 在文件顶层打印一次）。
 *
 * @param subject - 调用方名字，便于在输出里定位是谁在降级。
 */
export function scanGradeWarning(subject: string): string {
  return `[${subject}] ⚠️ 本次不是 git 工作树（或 git 不可用）⇒ 扫描面降级为"文件系统 + .gitignore 近似"。`
    + '它**不能**区分「已写入 .gitignore 的私有文件」与「未入库文件」，'
    + '因此「未入库笔记被引用」这一类判据本次**没有真的验到**。'
    + '要恢复权威判据：在 git 工作树里跑，或设 DSH_FORCE_FILESYSTEM_SCAN=0。'
}

// ── filesystem 世代：.gitignore 近似 ──────────────────────────────────

/** `.gitignore` 的一行：模式 + 是否否定（`!` 开头）。 */
interface IgnoreRule {
  negated: boolean
  /** 已编译的正则（匹配**仓库相对 POSIX 路径**）。 */
  regex: RegExp
  /** 该规则是否只作用于目录（以 `/` 结尾的原始模式）。 */
  directoryOnly: boolean
}

/** 把一个 gitignore glob 转成对「仓库相对 POSIX 路径」的正则。 */
function compileIgnorePattern(pattern: string): RegExp | null {
  let body = pattern
  // 尾部 `/` = 只匹配目录。
  const directoryOnly = body.endsWith('/')
  if (directoryOnly) body = body.slice(0, -1)
  if (body === '') return null
  // 含 `/`（非末尾）的模式锚定到**仓库根**；否则可匹配任意层级的名字。
  const anchored = body.includes('/')
  if (body.startsWith('/')) body = body.slice(1)

  let out = ''
  for (let i = 0; i < body.length; i += 1) {
    const c = body[i]!
    if (c === '*' && body[i + 1] === '*') {
      // `**` ⇒ 跨目录任意段。
      i += 1
      if (body[i + 1] === '/') {
        i += 1
        out += '(?:[^/]+/)*'
      } else {
        out += '.*'
      }
      continue
    }
    if (c === '*') { out += '[^/]*'; continue }
    if (c === '?') { out += '[^/]'; continue }
    if ('\\^$.|+()[]{}'.includes(c)) { out += `\\${c}`; continue }
    out += c
  }
  // 未锚定的模式允许出现在任意层级；命中目录时其后代全部命中。
  const prefix = anchored ? '' : '(?:[^/]+/)*'
  return new RegExp(`^${prefix}${out}(?:/.*)?$`, 'u')
}

/** 读 `.gitignore`（缺文件 ⇒ 无规则）。 */
function ignoreRules(root: string): IgnoreRule[] {
  const path = join(root, '.gitignore')
  if (!existsSync(path)) return []
  const rules: IgnoreRule[] = []
  for (const raw of readFileSync(path, 'utf8').split(/\r?\n/u)) {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) continue
    const negated = line.startsWith('!')
    const pattern = negated ? line.slice(1) : line
    const directoryOnly = pattern.endsWith('/')
    const regex = compileIgnorePattern(pattern)
    if (regex !== null) rules.push({ negated, regex, directoryOnly })
  }
  return rules
}

/**
 * 该仓库相对 POSIX 路径是否被 `.gitignore` 忽略（近似）。
 *
 * ⚠️ 「同类文件排在后面就赢」这条 gitignore 语义**照实现了**（后出现的规则覆盖先出现的），
 * 否则 `scripts/*` + 一堆 `!scripts/...` 白名单会把整个 `scripts/` 判成忽略。
 *
 * @param relPath - 仓库相对 POSIX 路径（不要传绝对路径）。
 * @param rules - 已编译规则。
 * @returns 是否忽略。
 */
export function isIgnoredByGitignore(relPath: string, rules: readonly IgnoreRule[]): boolean {
  let ignored = false
  for (const rule of rules) {
    if (rule.directoryOnly && !relPath.includes('/')) continue
    if (!rule.regex.test(relPath)) continue
    ignored = !rule.negated
  }
  return ignored
}

/** 遍历时**永不进入**的目录（无论 .gitignore 怎么写，进去只是浪费）。 */
const ALWAYS_SKIP_DIRECTORIES = new Set(['.git', 'node_modules', 'lib', 'dist'])

/** 该扩展名是否算「文本」（二进制文件不参与扫描；误判只影响性能不影响判据）。 */
const TEXT_EXTENSIONS = new Set([
  '.md', '.txt', '.json', '.yml', '.yaml', '.mjs', '.cjs', '.js', '.ts', '.tsx', '.jsx',
  '.css', '.html', '.ps1', '.bat', '.sh', '.svg', '.toml', '.ini', '.csv', '.c', '.h',
])

function looksTextual(path: string): boolean {
  const dot = path.lastIndexOf('.')
  if (dot < 0) return false
  return TEXT_EXTENSIONS.has(path.slice(dot).toLowerCase())
}

/** filesystem 世代：递归列出仓库相对 POSIX 路径（已排除 .gitignore 命中的）。 */
function filesystemFiles(): string[] {
  const rules = ignoreRules(REPO_ROOT)
  const out: string[] = []
  const walk = (absDir: string): void => {
    let entries
    try {
      entries = readdirSync(absDir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const abs = join(absDir, entry.name)
      if (entry.isDirectory()) {
        if (ALWAYS_SKIP_DIRECTORIES.has(entry.name)) continue
        const rel = relative(REPO_ROOT, abs).split(sep).join('/')
        // 目录整体被忽略 ⇒ 整棵子树跳过（与 git 行为一致）。
        if (isIgnoredByGitignore(`${rel}/`, rules) || isIgnoredByGitignore(rel, rules)) continue
        walk(abs)
        continue
      }
      if (!entry.isFile()) continue
      const rel = relative(REPO_ROOT, abs).split(sep).join('/')
      if (isIgnoredByGitignore(rel, rules)) continue
      out.push(rel)
    }
  }
  walk(REPO_ROOT)
  return out.sort()
}

// ── 对外：入库文件清单 ────────────────────────────────────────────────

/** 一次扫描的结果：文件清单 + 世代（供调用方决定是否降级告警）。 */
export interface TrackedFiles {
  grade: ScanGrade
  /** 仓库相对 POSIX 路径。 */
  files: string[]
}

/**
 * 列出**入库**文件（仓库相对 POSIX 路径）。
 *
 * - `grade: 'git'` ⇒ `git ls-files`，权威。
 * - `grade: 'filesystem'` ⇒ 遍历 + `.gitignore` 近似（见模块头的能力表）。
 *
 * @param options.includeTests - 是否包含 `tests/`（凭据类判据要含；手机号/邮箱类不含）。
 * @param options.textOnly - 是否只保留文本扩展名。
 * @returns 文件清单与扫描世代。
 */
export function trackedFiles(options: { includeTests?: boolean; textOnly?: boolean } = {}): TrackedFiles {
  const { includeTests = true, textOnly = true } = options
  const grade = scanGrade()
  let files: string[]
  if (grade === 'git') {
    const list = execFileSync('git', ['ls-files'], { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    files = list.split(/\r?\n/u).filter((p) => p.length > 0).map((p) => p.split(sep).join('/'))
  } else {
    files = filesystemFiles()
  }
  if (!includeTests) files = files.filter((p) => !p.startsWith('tests/'))
  if (textOnly) files = files.filter(looksTextual)
  return { grade, files }
}

/** 读一个仓库相对路径的文本；读不到（二进制 / 已删除）返回 null。 */
export function readRepoText(relPath: string): string | null {
  try {
    return readFileSync(join(REPO_ROOT, relPath), 'utf8')
  } catch {
    return null
  }
}

/**
 * 该仓库相对路径是否**被 git 跟踪**。
 *
 * @returns `true`/`false`（git 世代，权威）；`null` = **无法判定**（filesystem 世代）。
 *   调用方必须显式处理 `null`（降级并告警），**不得**把它当 `true` 放行。
 */
export function isTracked(relPath: string): boolean | null {
  if (scanGrade() !== 'git') return null
  if (CACHED_TRACKED === undefined) {
    try {
      const list = execFileSync('git', ['ls-files', '-z'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
      })
      CACHED_TRACKED = new Set(
        list.split('\0').filter((p) => p.length > 0).map((p) => p.split(sep).join('/')),
      )
    } catch {
      return null
    }
  }
  const posix = relPath.split(sep).join('/').replace(/\/+$/u, '')
  if (CACHED_TRACKED.has(posix)) return true
  // ⚠️ **目录引用**（DETAIL 里会写 `docs/agent-notes/`）：`git ls-files` 只列文件，
  //    精确集合里永远没有目录本身。原实现用 `git ls-files -- <path>` 天然支持目录，
  //    换成集合查表时若不做这层前缀回退，目录引用会被误判成「未入库」
  //    （fork 首轮实测：`docs/agent-notes/` 被列进 untracked 而红）。
  const prefix = posix + '/'
  for (const tracked of CACHED_TRACKED) {
    if (tracked.startsWith(prefix)) return true
  }
  return false
}

/** 该路径在磁盘上存在（降级世代的替代判据，**语义更弱**，见模块头）。 */
export function existsOnDisk(relPath: string): boolean {
  return existsSync(resolve(REPO_ROOT, relPath))
}

/** 该路径是不是文件（用于区分目录引用）。 */
export function isFileOnDisk(relPath: string): boolean {
  try {
    return statSync(resolve(REPO_ROOT, relPath)).isFile()
  } catch {
    return false
  }
}
