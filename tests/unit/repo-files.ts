import { execFileSync } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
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
 * - **`REPO_ROOT` 必须是 `git rev-parse --show-toplevel` 本身**（2026-12-15 评审
 *   #194）：只问 `--is-inside-work-tree` 会让「嵌套在某个父 git 仓里的源码包」
 *   假阳性 —— 它返回 true，而 `git ls-files` 在该子目录下是空的 ⇒ 静默扫空。
 *   `--show-toplevel` 规范化后与 `REPO_ROOT` 比较，不相等即抛。
 * - git 的 stderr 必须带进错误文案（2026-12-15 评审 #194）：`detected dubious
 *   ownership`（CI / 容器常见）原先被吞掉，只报成「不是 git 工作树」，排障方向
 *   完全错。现在 `stdio: ['ignore', 'pipe', 'pipe']` 并把 stderr 拼进 message。
 * - 不做扩展名白名单：`.gitignore` / `.gitattributes` / `LICENSE` 这类
 *   没有扩展名、或扩展名不在白名单里的文本恰恰最该被扫。判文本用 NUL 字节
 *   （见 {@link readRepoText}），不用扩展名猜；带 BOM 的 UTF-16 文本先按 BOM
 *   解码（否则 UTF-16 的 0x00 字节会让它被误判成二进制而漏扫）。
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
        + '本模块只接受 `git ls-files` 作为「入库」的定义 ——'
        + '非 git 工作树里无法区分「已入库」与「本机私有」，'
        + '降级扫描会漏掉 force-add 的文件并把私有文件当成入库面，故直接失败。'
        + '请用 `git clone` 取得工作树后重跑；'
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
 * 「当前目录是否就是 git 仓库根」的缓存结果。
 *
 * `REPO_ROOT` 在模块加载时定死，单进程内不会变 ⇒ 初始检查可以缓存。
 * 失败时也缓存 detail：再次调用直接抛出同一份可行动文案，不必再起一次 git 子进程。
 */
let CACHED_WORKTREE: { ok: true } | { ok: false, detail: string } | undefined

/** 规范化目录比较（Windows 大小写 / 短路径 / 符号链接都归一）。 */
function normalizeDir(path: string): string {
  const abs = resolve(path)
  let real = abs
  try {
    real = realpathSync.native(abs)
  } catch {
    // 路径不存在时退回 resolve 结果（比较仍会得出不相等，或由 git 的错误兜底）。
  }
  return process.platform === 'win32' ? real.toLowerCase() : real
}

/** 把 git 子进程失败的原因（优先 stderr）转成一行可读 detail。 */
function gitFailureDetail(error: unknown): string {
  const failure = error as { stderr?: unknown, message?: unknown }
  const stderr = typeof failure.stderr === 'string' ? failure.stderr.trim() : ''
  if (stderr.length > 0) return `git stderr：${stderr}`
  const message = typeof failure.message === 'string' ? failure.message.trim() : ''
  return message.length > 0 ? message : String(error)
}

/**
 * 确认 `REPO_ROOT` 就是当前 git 仓库的**根**。
 *
 * ⚠️ 不能用「`.git` 目录是否存在」：worktree / 子模块里 `.git` 是**文件**不是目录。
 * ⚠️ 也不能只用 `--is-inside-work-tree`：嵌套在父 git 仓里的源码包也返回 true，
 *    而 `git ls-files` 在那个子目录下是空的 ⇒ 静默扫空。
 * 故用 `--show-toplevel` 并与 `REPO_ROOT` 规范化比较，不等即抛。
 */
function verifyWorkTree(): void {
  if (CACHED_WORKTREE !== undefined) {
    if (!CACHED_WORKTREE.ok) throw new RepoScanUnavailableError(CACHED_WORKTREE.detail)
    return
  }
  try {
    const out = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      // ⚠️ stderr 必须留下（评审 #194）：`detected dubious ownership` 这类
      //    真实原因原先被 'ignore' 吞掉，只剩「不是 git 工作树」的错误归因。
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const top = out.trim()
    if (normalizeDir(top) !== normalizeDir(REPO_ROOT)) {
      const detail = `${REPO_ROOT} 不是这个 git 仓库的根目录（git toplevel = ${top || '<unknown>'}）`
      CACHED_WORKTREE = { ok: false, detail }
      throw new RepoScanUnavailableError(detail)
    }
    CACHED_WORKTREE = { ok: true }
  } catch (error) {
    if (error instanceof RepoScanUnavailableError) throw error
    const detail = `${REPO_ROOT} 不是 git 工作树（或 git 不可用）；${gitFailureDetail(error)}`
    CACHED_WORKTREE = { ok: false, detail }
    throw new RepoScanUnavailableError(detail)
  }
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
  // ⚠️ 返回**副本**（2026-12-15 评审 #194）：`includeTests: true` 原先直接交出
  //    缓存数组的引用 ⇒ 调用方 push / sort 会污染所有后续用例的扫描面。
  const files = includeTests ? [...all] : all.filter((p) => !p.startsWith('tests/'))
  return { files }
}

/**
 * 判定一段字节是不是文本，并返回文本内容。
 *
 * - 带 UTF-16 BOM（`FF FE` / `FE FF`）⇒ 按对应字节序解码后再交给调用方的判据；
 * - 否则含 NUL 字节即视为二进制（返回 null）；
 * - 其余按 UTF-8 解码。
 *
 * ⚠️ **判文本用 NUL 字节，不用扩展名**：白名单会把没有扩展名的
 * `.gitignore` / `.gitattributes` / `LICENSE` 排除掉 —— 而它们恰恰最该被扫。
 * ⚠️ 无 BOM 的 UTF-16 仍无法可靠判定（ASCII 字符的 `00` 字节与二进制无法区分），
 *    保持返回 null 的现状 —— 这是如实标注的边界，不去猜。
 */
export function decodeRepoText(buf: Buffer): string | null {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString('utf16le')
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const body = Buffer.from(buf.subarray(2))
    for (let i = 0; i + 1 < body.length; i += 2) {
      const first = body[i] ?? 0
      body[i] = body[i + 1] ?? 0
      body[i + 1] = first
    }
    return body.toString('utf16le')
  }
  if (buf.includes(0)) return null
  return buf.toString('utf8')
}

/** 读失败的记录（非 ENOENT；文件不存在不算失败）。 */
const READ_FAILURES: string[] = []

/**
 * 读一个仓库相对路径的文本。
 *
 * ⚠️ **判文本用 NUL 字节，不用扩展名**（理由见 {@link decodeRepoText}）。
 * 真实二进制（图片、wasm、压缩包）含 NUL ⇒ 返回 null。
 *
 * ⚠️ 三种「返回 null」在语义上**不同**，读失败（非 ENOENT，如 EACCES / EISDIR）
 * 绝不静默：
 * - **文件不存在**（ENOENT）⇒ null，合法（入库但已在工作树被删很常见）；
 * - **读失败**（非 ENOENT）⇒ 计入 {@link repoReadFailures} 并 `console.warn`，返回 null；
 * - **二进制**（含 NUL 且无 UTF-16 BOM）⇒ null。
 *
 * @param relPath - 仓库相对 POSIX 路径。
 * @param root - 仓库根；缺省 {@link REPO_ROOT}（测试可指向临时目录）。
 * @returns 文本；不存在、读失败、或二进制时返回 null。
 */
export function readRepoText(relPath: string, root: string = REPO_ROOT): string | null {
  let buf: Buffer
  try {
    buf = readFileSync(join(root, relPath))
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return null
    const failure = `${relPath}: ${error instanceof Error ? error.message : String(error)}`
    READ_FAILURES.push(failure)
    console.warn(`[repo-files] 读取入库文件失败（非 ENOENT，已计入失败计数）：${failure}`)
    return null
  }
  return decodeRepoText(buf)
}

/** 已发生的非 ENOENT 读取失败（副本；测试用于断言「不静默」）。 */
export function repoReadFailures(): readonly string[] {
  return [...READ_FAILURES]
}

/**
 * 清空模块级缓存（**仅供测试**）。
 *
 * `trackedFiles()` / `isTracked()` 的缓存跨用例复用；若某用例需要验证
 * 「首次调用会重新扫描」或想隔离失败计数，先调本函数。
 */
export function resetRepoFilesCacheForTest(): void {
  CACHED_TRACKED = undefined
  CACHED_SET = undefined
  CACHED_WORKTREE = undefined
  READ_FAILURES.length = 0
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
  verifyWorkTree()
  if (CACHED_TRACKED !== undefined) return
  let list: string
  try {
    list = execFileSync('git', ['ls-files', '-z'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (error) {
    throw new RepoScanUnavailableError(`${REPO_ROOT} 的 git ls-files 失败；${gitFailureDetail(error)}`)
  }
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
