import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * **入库文件扫描面**的唯一实现（仓库卫生类守卫共用）。
 *
 * ## 为什么必须以 `git ls-files` 为唯一判据（2026-12-13 按评审 #194 重写）
 *
 * 原先本文件提供「非 git 树 ⇒ 文件系统遍历 + `.gitignore` 近似」的降级世代。
 * 那是一个 **fail-open** 判据：它在「不知道」的时候返回「通过」。实测取证
 * （评审注入 `docs/audit/zz-pos-probe-review.md`，内含伪造手机号）：
 *
 * | 世代 | 结果 |
 * |---|---|
 * | `git ls-files` | 2 failed / 10 passed —— 抓到 |
 * | 降级扫描 | **12 passed / 12 —— 漏了** |
 *
 * 三条独立根因（每一条都足以让判据失效）：
 *
 * 1. **目录剪枝误判**：`compileIgnorePattern` 把 `*` 译成 `[^/]*`（允许空匹配），
 *    于是 `scripts/*` 命中 `scripts/` 自身 ⇒ 整棵子树被剪掉，`!scripts/xxx`
 *    白名单再也救不回来。连本目录下新增的 `scripts/check-dsh-versions.mjs` 都漏扫。
 * 2. **force-add 入库后仍被 `.gitignore` 命中的文件必然漏**：本仓
 *    `docs/audit/*.md` × 11 正是这种形态（`.gitignore` 有 `docs/audit/`，
 *    而它们被 `git add -f` 显式入库）。
 * 3. **硬跳过 `lib/`、`dist/`**：里面 force-add 的入库文件同样漏。
 *
 * 实测当时漏扫 **24 个文件**（1361 → 1341，其中 `docs/audit/*` × 11、
 * `scripts/*` × 11）。另外嵌套 `sub/.gitignore` 与 `.git/info/exclude`
 * 完全不读取，本机私有文件反而被当成入库面。
 *
 * ## 现行纪律
 *
 * **判据不许在「不知道」的时候返回「通过」。**
 *
 * - 只保留 `git ls-files`（权威：索引就是「入库」的定义）。
 * - 不是 git 工作树 ⇒ 直接抛 {@link RepoScanUnavailableError}，让用例红，
 *   而不是降级成一份看起来更弱的「近似扫描」并继续绿。
 * - 不做扩展名白名单：`.gitignore` / `.gitattributes` / `LICENSE` 这类
 *   没有扩展名、或扩展名不在白名单里的文本恰恰最该被扫。判文本用 NUL 字节
 *   （见 {@link readRepoText}），不用扩展名猜。
 *
 * 代价：从 Gitee 下载源码压缩包（非 git 树）的开发者跑 `pnpm test` 时，
 * 依赖本模块的用例会红。这是**有意为之**：那种环境下 PII 闸门根本验不了，
 * 让它绿着等于谎报「已检查」。要跑测试请用 `git clone`。
 */

const HERE = dirname(fileURLToPath(import.meta.url))
/** 仓库根（`tests/unit/` 上两级）。 */
export const REPO_ROOT = resolve(HERE, '../..')

/**
 * 扫描面不可用（当前目录不是 git 工作树，或 git 不可用）。
 *
 * ⚠️ 刻意**不提供**「降级到文件系统」的分支：那会让判据 fail-open。
 */
export class RepoScanUnavailableError extends Error {
  constructor(detail: string) {
    super(
      `[repo-files] 入库文件判据不可用：${detail}。`
        + '本模块只接受 \`git ls-files\` 作为「入库」的定义 ——'
        + '非 git 工作树里无法区分「已入库」与「本机私有」，'
        + '降级扫描会漏掉 force-add 的文件并把私有文件当成入库面，故直接失败。'
        + '请用 \`git clone\` 取得工作树后重跑；'
        + '从源码压缩包解压的目录不属于可验证环境。',
    )
    this.name = 'RepoScanUnavailableError'
  }
}

/** 一次扫描的结果：入库文件清单。 */
export interface TrackedFiles {
  /** 仓库相对 POSIX 路径。 */
  files: string[]
}

/** `git ls-files -z` 的缓存（单进程内一次性取出后复用）。 */
let CACHED_TRACKED: string[] | undefined
/** 同上，Set 形态（`isTracked` 的 O(1) 查表用）。 */
let CACHED_SET: Set<string> | undefined

/**
 * 该目录是否为 git 工作树。
 *
 * ⚠️ 不能用「`.git` 目录是否存在」：worktree / 子模块里 `.git` 是**文件**不是目录。
 * 故用 `git rev-parse --is-inside-work-tree`，它同时覆盖两种形态。
 */
let CACHED_IS_WORK_TREE: boolean | undefined

function isGitWorkTree(): boolean {
  // ⚠️⚠️ **必须缓存**（2026-12-13 实测）：每次调用是一次 `git` 子进程，
  //    本机 **~660ms**。而 `isTracked()` 会被逐条引用调用（一份 DETAIL 十几条），
  //    于是单条用例 992ms → **4412ms**；连 `trackedFiles()` 的第二次调用
  //    也照样 659ms（缓存只免掉了 split/map，免不掉这个子进程）。
  //    工作树形态在单进程内不会变，缓存不会引入陈旧性。
  if (CACHED_IS_WORK_TREE !== undefined) return CACHED_IS_WORK_TREE
  try {
    const out = execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    CACHED_IS_WORK_TREE = out.trim() === 'true'
  } catch {
    CACHED_IS_WORK_TREE = false
  }
  return CACHED_IS_WORK_TREE
}

/**
 * 列出**入库**文件（仓库相对 POSIX 路径）。
 *
 * @param options.includeTests - 是否包含 `tests/`（凭据类判据要含；手机号/邮箱类不含）。
 * @throws {RepoScanUnavailableError} 当前目录不是 git 工作树 —— **不降级**。
 */
export function trackedFiles(options: { includeTests?: boolean } = {}): TrackedFiles {
  const { includeTests = true } = options
  ensureTracked()
  const all = CACHED_TRACKED ?? []
  const files = includeTests ? all : all.filter((p) => !p.startsWith('tests/'))
  return { files }
}

/**
 * 读一个仓库相对路径的文本。
 *
 * ⚠️ **判文本用 NUL 字节，不用扩展名**：白名单会把没有扩展名的
 * `.gitignore` / `.gitattributes` / `LICENSE` 排除掉 —— 而它们恰恰最该被扫。
 * 真实二进制（图片、wasm、压缩包）含 NUL ⇒ 返回 null。
 *
 * @param relPath - 仓库相对 POSIX 路径。
 * @returns 文本；读不到、或含 NUL（二进制）时返回 null。
 */
export function readRepoText(relPath: string): string | null {
  let buf: Buffer
  try {
    buf = readFileSync(join(REPO_ROOT, relPath))
  } catch {
    return null
  }
  if (buf.includes(0)) return null
  return buf.toString('utf8')
}

/**
 * 该仓库相对路径是否**被 git 跟踪**。
 *
 * @param relPath - 仓库相对 POSIX 路径（目录引用如 `docs/agent-notes/` 也接受，
 *   只要有任意入库文件落在其下即返回 true）。
 * @returns 是否入库。
 * @throws {RepoScanUnavailableError} 当前目录不是 git 工作树。
 */
export function isTracked(relPath: string): boolean {
  const posix = relPath.split(sep).join('/').replace(/\/+$/u, '')
  // ⚠️⚠️ 走 `CACHED_TRACKED` 的 Set，**不要**调 `trackedFiles()`（2026-12-13 修）：
  //    `trackedFiles()` 每次都会重新 `git ls-files -z`（它自己的缓存只免掉后续的
  //    split/map，免不掉子进程）。本函数被逐条引用调用（一份 DETAIL 有十几条
  //    `docs/` 引用），实测单条用例从 992ms 退化到 **4412ms** —— 就是这处。
  const tracked = trackedSet()
  if (tracked.has(posix)) return true
  // ⚠️ 目录引用（DETAIL 里会写 `docs/agent-notes/`）：`git ls-files` 只列文件，
  //    精确集合里永远没有目录本身 ⇒ 前缀回退。
  const prefix = posix + '/'
  for (const entry of tracked) {
    if (entry.startsWith(prefix)) return true
  }
  return false
}

/** 入库文件集合（与 `CACHED_TRACKED` 同源，避免 `trackedFiles()` 重复起子进程）。 */
function trackedSet(): Set<string> {
  ensureTracked()
  return CACHED_SET ?? new Set()
}

/** 一次性取回入库文件清单（`trackedFiles()` 与 `isTracked()` 共用）。 */
function ensureTracked(): void {
  if (!isGitWorkTree()) {
    throw new RepoScanUnavailableError(`${REPO_ROOT} 不是 git 工作树（或 git 不可用）`)
  }
  if (CACHED_TRACKED !== undefined) return
  const list = execFileSync('git', ['ls-files', '-z'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  CACHED_TRACKED = list.split('\0').filter((p) => p.length > 0).map((p) => p.split(sep).join('/'))
  CACHED_SET = new Set(CACHED_TRACKED)
}

/** 该路径在磁盘上存在（**不作为入库判据**，仅用于诊断信息）。 */
export function existsOnDisk(relPath: string): boolean {
  try {
    readFileSync(resolve(REPO_ROOT, relPath))
    return true
  } catch {
    return false
  }
}
