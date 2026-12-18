import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { EXCLUDED_ALIASES } from './canonical-models.js'
import type { VirtualModel } from './aggregate-catalog.js'

/** 只保存用户明确选择的覆盖项，原始 id 保留大小写和斜杠。 */
export interface ModelAlias {
  provider: string
  realId: string
  target: string
}

export function sourceKey({ provider, realId }: Pick<ModelAlias, 'provider' | 'realId'>): string {
  return provider + '\u0000' + realId
}

type AliasInput = Pick<ModelAlias, 'provider' | 'realId'> & { target?: unknown; expected?: unknown }

function validSource(value: unknown): value is AliasInput {
  if (typeof value !== 'object' || value === null) return false
  const row = value as Partial<ModelAlias>
  return typeof row.provider === 'string' && /^[a-zA-Z0-9_-]+$/.test(row.provider)
    && typeof row.realId === 'string' && row.realId.trim().length > 0 && !/[\x00-\x1f]/.test(row.realId)
}

function validTarget(key: unknown): key is string {
  return typeof key === 'string' && /^[a-z0-9][a-z0-9._-]{0,127}$/.test(key)
    && !EXCLUDED_ALIASES.has(key) && !Object.hasOwn(Object.prototype, key)
}

/** 启动时读取小型配置。坏行不影响其他候选，也不允许面板静默覆盖坏文件。 */
export class AggregateAliases {
  private readonly path: string
  private raw: string | undefined
  private rules = new Map<string, ModelAlias>()
  readonly warning?: string

  constructor(home: string, warn: (message: string) => void) {
    this.path = join(home, 'jet-hub', 'model-aliases.json')
    try {
      this.raw = this.read()
      if (this.raw === undefined) return
      const rows: unknown = JSON.parse(this.raw.replace(/^\uFEFF/, ''))
      if (!Array.isArray(rows)) throw new Error()
      const invalid: number[] = []
      rows.forEach((row: unknown, i) => {
        if (!validSource(row) || !validTarget(row.target) || this.rules.has(sourceKey(row))) {
          invalid.push(i + 1)
          return
        }
        const { provider, realId, target } = row
        this.rules.set(sourceKey(row), { provider, realId, target })
      })
      if (invalid.length) this.warning = '已跳过无效或重复的映射项（序号 ' + invalid.join('、') + '）'
    } catch (error) {
      // ⚠️ 读取失败与「内容不是 JSON 数组」是**两件事**，必须分开报（正向审计建议 3）：
      //    早年一律报「文件应为 JSON 数组」，于是 `EISDIR`（路径被一个目录占了）与
      //    `EACCES` / `EPERM`（权限不足）会被误导成「你手写的 JSON 格式不对」——
      //    用户于是反复去改一个**根本没被读到的**文件，直到怀疑插件坏了。
      //    判据用 Node 的 errno `code`：JSON 解析/形状错误**没有** `code`。
      const code = (error as NodeJS.ErrnoException)?.code
      this.warning = typeof code === 'string'
        ? '无法读取映射：' + code + '（请检查该路径是可读的普通文件，没有被目录占用或权限限制）'
        : '无法读取映射，文件应为 JSON 数组'
    }
    if (this.warning) {
      this.warning += '。请修复 model-aliases.json 并重启后再编辑。'
      warn('[aggregate] ' + this.warning)
    }
  }

  private read(): string | undefined {
    try {
      return readFileSync(this.path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }

  get entries(): ReadonlyMap<string, ModelAlias> {
    return this.rules
  }

  /** 单条修改，expected 为面板最后看到的目标。允许清理已下架模型的规则。 */
  update(payload: unknown, catalog: VirtualModel[]): void {
    if (this.warning) throw new Error(this.warning)
    if (!validSource(payload)) throw new Error('请选择渠道和原始模型')
    const { provider, realId, target, expected } = payload
    const key = sourceKey(payload)
    if ((this.rules.get(key)?.target ?? null) !== expected) throw new Error('该映射已变更，请刷新后重试')
    const next = new Map(this.rules)
    if (target === null) {
      if (!next.delete(key)) throw new Error('该映射不存在')
    } else {
      if (!validTarget(target)) throw new Error('目标须为非保留模型 ID，以小写字母或数字开头，仅允许小写字母、数字及 . _ -，最多 128 个字符')
      const group = catalog.find(m => m.candidates.some(c => sourceKey(c) === key))
      if (!group) throw new Error('原始模型已不在聚合目录，请刷新后重试')
      if (group.key === target) throw new Error('目标与默认分组相同，请直接恢复默认')
      next.set(key, { provider, realId, target })
    }
    if (this.read() !== this.raw) throw new Error('model-aliases.json 已在外部修改，请重启后再编辑')
    const raw = JSON.stringify([...next.values()], null, 2) + '\n'
    mkdirSync(dirname(this.path), { recursive: true })
    const tmp = this.path + '.' + randomUUID() + '.tmp'
    try {
      writeFileSync(tmp, raw, { flag: 'wx', mode: 0o600 })
      renameSync(tmp, this.path)
    } catch (error) {
      try { unlinkSync(tmp) } catch { /* 保留原始写入错误 */ }
      throw error
    }
    this.raw = raw
    this.rules = next
  }
}
