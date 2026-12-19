import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { canonicalDisplayName, EXCLUDED_ALIASES } from './canonical-models.js'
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

export type GroupAction = 'createGroup' | 'renameGroup' | 'deleteGroup' | 'moveCandidates' | 'mergeGroup' | 'clearName'

function validName(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 128 && !/[\x00-\x1f]/.test(value)
}

function setName(names: Map<string, string>, id: string, input: unknown): void {
  if (input == null || (typeof input === 'string' && !input.trim() && !/[\x00-\x1f]/.test(input))) {
    names.delete(id)
    return
  }
  if (!validName(input)) throw new Error('展示名最多 128 个字符，不能包含控制字符')
  if (input.trim() === canonicalDisplayName(id)) names.delete(id)
  else names.set(id, input.trim())
}

/** 启动时读取小型配置。坏行不影响其他候选，也不允许面板静默覆盖坏文件。 */
export class AggregateAliases {
  private readonly path: string
  private raw: string | undefined
  private rules = new Map<string, ModelAlias>()
  private groupIds = new Set<string>()
  private displayNames = new Map<string, string>()
  get groups(): ReadonlySet<string> { return this.groupIds }
  get names(): ReadonlyMap<string, string> { return this.displayNames }
  readonly warning?: string

  constructor(home: string, warn: (message: string) => void) {
    this.path = join(home, 'jet-hub', 'model-aliases.json')
    try {
      this.raw = this.read()
      if (this.raw === undefined) return
      const data = JSON.parse(this.raw.replace(/^\uFEFF/, ''))
      const doc = Array.isArray(data) ? { aliases: data } : data
      if (!doc || typeof doc !== 'object' || !['aliases', 'groups', 'names'].some(k => Object.hasOwn(doc, k))) {
        throw new Error()
      }
      const invalid: string[] = []
      const rows = doc.aliases === undefined ? [] : doc.aliases
      if (!Array.isArray(rows)) invalid.push('aliases')
      else rows.forEach((row: unknown, i: number) => {
        if (!validSource(row) || !validTarget(row.target) || this.rules.has(sourceKey(row))) {
          invalid.push('映射序号 ' + (i + 1))
          return
        }
        const { provider, realId, target } = row
        this.rules.set(sourceKey(row), { provider, realId, target })
      })
      const groups = doc.groups === undefined ? [] : doc.groups
      if (!Array.isArray(groups)) invalid.push('groups')
      else groups.forEach((id: unknown, i: number) => {
        if (!validTarget(id) || this.groupIds.has(id)) invalid.push('分组序号 ' + (i + 1))
        else this.groupIds.add(id)
      })
      const names = doc.names === undefined ? {} : doc.names
      if (!names || typeof names !== 'object' || Array.isArray(names)) invalid.push('names')
      else for (const id in names) {
        if (!Object.hasOwn(names, id)) continue
        if (!validTarget(id) || !validName(names[id])) invalid.push('展示名')
        else setName(this.displayNames, id, names[id])
      }
      if (invalid.length) this.warning = '已跳过无效或重复的配置项（' + invalid.join('、') + '）'
    } catch (error) {
      // ⚠️ 读取失败与「内容不是 JSON 数组」是**两件事**，必须分开报（正向审计建议 3）：
      //    早年一律报「文件应为 JSON 数组」，于是 `EISDIR`（路径被一个目录占了）与
      //    `EACCES` / `EPERM`（权限不足）会被误导成「你手写的 JSON 格式不对」——
      //    用户于是反复去改一个**根本没被读到的**文件，直到怀疑插件坏了。
      //    判据用 Node 的 errno `code`：JSON 解析/形状错误**没有** `code`。
      const code = (error as NodeJS.ErrnoException)?.code
      this.warning = typeof code === 'string'
        ? '无法读取映射：' + code + '（请检查该路径是可读的普通文件，没有被目录占用或权限限制）'
        : '无法读取映射，文件应为 JSON 数组或映射配置对象'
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
    this.commit(next, this.groupIds, this.displayNames)
  }

  private checkFile(): void {
    if (this.read() !== this.raw) throw new Error('model-aliases.json 已在外部修改，请重启后再编辑')
  }

  /** 所有检查、迁移都在副本上完成。重命名时由账号池在手工顺序保存后调用 commit。 */
  planGroup(action: GroupAction, payload: unknown, base: VirtualModel[], catalog: VirtualModel[]) {
    if (this.warning) throw new Error(this.warning)
    if (!payload || typeof payload !== 'object') throw new Error('缺少分组参数')
    const { from, to, target, name, candidates, dissolve } = payload as Record<string, unknown>
    const rules = new Map(this.rules)
    const groups = new Set(this.groupIds)
    const names = new Map(this.displayNames)
    const models = new Map(catalog.map(m => [m.key, m]))
    /**
     * 该 ID 是否**已经有东西**占用它。
     *
     * ⚠️⚠️ **「有规则指向它」也算已存在**（真实缺陷，2026-12-19 双审 B1 对抗探针①）：
     * 判据原先只有 `groups.has(id) || models.has(id)`，而**离线规则**（来源渠道当前不可见）
     * 可以指向一个既不是自定义组、也不在当前目录里的 ID。于是：
     *
     * - 改名到那个 ID ⇒ `applyModelAliases` 会立刻把那些历史规则挂上去
     *   （**静默激活一批用户早已忘掉的离线映射**），用户看到的是「新 ID 里莫名多了候选」；
     * - 新建同名组同理。
     *
     * ⇒ 判据扩到「有规则指向它」，且报错**要说清条数与出路**（去「模型映射」清理，或
     * 明确改用「整组合并」—— 后者是**允许**的：那正是「我确实想并到那个 ID」的显式意图）。
     */
    const ruleCountOf = (id: string): number => {
      let count = 0
      for (const rule of rules.values()) if (rule.target === id) count += 1
      return count
    }
    /** 「该 ID 不是活着的组」——`groups` / 运行目录都没有它（可能只有离线规则）。 */
    const live = (id: string) => groups.has(id) || models.has(id)
    const exists = (id: string) => live(id) || ruleCountOf(id) > 0
    /** 目标 ID 不能被当成「新组」时的报错：离线规则占用要说清条数，否则用调用方的通用文案。 */
    const occupied = (id: string, fallback: string): Error => {
      const count = ruleCountOf(id)
      if (count > 0 && !live(id)) {
        return new Error('该 ID 已有 ' + count + ' 条离线映射，请先在「模型映射」里清理或改用整组合并')
      }
      return new Error(fallback)
    }
    const defaults = new Map<string, string>()
    for (const group of base) for (const c of group.candidates) defaults.set(sourceKey(c), group.key)
    const move = (rows: unknown, id: string) => {
      if (!Array.isArray(rows)) throw new Error('候选必须为数组')
      const seen = new Set<string>()
      for (const row of rows) {
        if (!validSource(row)) throw new Error('候选来源无效')
        const key = sourceKey(row)
        const original = defaults.get(key)
        if (!original || seen.has(key)) throw new Error('候选重复或已下架，请刷新后重试')
        seen.add(key)
        if (row.expected !== undefined && row.expected !== (this.rules.get(key)?.target ?? null)) {
          throw new Error('该映射已变更，请刷新后重试')
        }
        if (original === id) rules.delete(key)
        else rules.set(key, { provider: row.provider, realId: row.realId, target: id })
      }
    }
    let order: { from: string; to: string } | undefined
    if (action === 'createGroup' || action === 'moveCandidates') {
      if (!validTarget(target)) throw new Error('聚合模型 ID 无效或已保留')
      if (action === 'createGroup') {
        if (exists(target)) throw occupied(target, '该聚合模型 ID 已存在')
        groups.add(target)
        setName(names, target, name)
      } else if (!exists(target) || !Array.isArray(candidates) || !candidates.length) {
        throw new Error('请选择目标组和候选')
      } else if (!live(target)) {
        // 目标只被离线规则占用：加进候选会**当场激活**那批历史映射（与 createGroup 同因）。
        throw occupied(target, '请选择目标组和候选')
      }
      move(candidates === undefined ? [] : candidates, target)
    } else if (action === 'clearName') {
      if (!validTarget(from) || !names.delete(from)) throw new Error('未设置自定义展示名')
    } else {
      if (!validTarget(from) || !live(from)) throw new Error('找不到原聚合模型')
      const members = models.get(from)?.candidates ?? []
      if (action === 'deleteGroup') {
        if (!groups.has(from)) throw new Error('仅可删除自定义分组')
        const related = [...rules].filter(([, rule]) => rule.target === from)
        if ((members.length || related.length) && dissolve !== true) throw new Error('分组仍有候选或离线映射，请先确认解散')
        for (const [key] of related) rules.delete(key)
        groups.delete(from)
        names.delete(from)
      } else {
        if (!validTarget(to)) throw new Error('目标聚合 ID 无效或已保留')
        if (action === 'mergeGroup') {
          if (from === to || !exists(to)) throw new Error('请选择其他已有分组')
        } else if (action !== 'renameGroup') throw new Error('不支持的分组操作')
        else if (from !== to && exists(to)) throw occupied(to, '目标 ID 已存在，如需并入请使用整组合并')
        if (from !== to) {
          // 同时迁移离线规则。默认来源当前不可见时，保留精确覆盖直到渠道恢复。
          for (const [key, row] of rules) if (row.target === from) rules.set(key, { ...row, target: to })
          move(members, to)
          if (action === 'renameGroup') {
            if (groups.delete(from)) groups.add(to)
            names.delete(from)
            order = { from, to }
          }
        }
        if (action === 'renameGroup') setName(names, to, name)
      }
    }
    this.checkFile()
    return { order, commit: () => this.commit(rules, groups, names) }
  }

  private commit(next: Map<string, ModelAlias>, groups: Set<string>, names: Map<string, string>): void {
    this.checkFile()
    const aliases = [...next.values()]
    const doc = groups.size || names.size ? { aliases, groups: [...groups], names: Object.fromEntries(names) } : aliases
    const raw = JSON.stringify(doc, null, 2) + '\n'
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
    this.groupIds = groups
    this.displayNames = names
  }
}
