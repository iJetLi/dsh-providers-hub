import type { Context } from '@deepseek-ai/cordis'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { resolveJetHubHome } from './jet-hub-store.js'

export type Route = { provider: string, model: string }
export type Budget = Route & { window: number, percent: number, output: number, retain: number }
const same = (a: Route, b: Route) => a.provider === b.provider && a.model === b.model
const validId = (id: unknown) => typeof id === 'string' && id.length > 0 && id.length <= 256 && !/[\x00-\x1f]/.test(id)
export function validateBudget(b: Budget): Budget {
  if (!validId(b?.provider) || !validId(b?.model)) throw Error('请选择供应商和模型')
  const { provider, model, window, percent, output, retain } = b
  if (![window, percent, output, retain].every(v => Number.isSafeInteger(v) && v > 0)
    || percent >= 100 || window > 100_000_000) throw Error('请输入正整数，阈值范围为 1–99%')
  const trigger = Math.floor(window * (percent / 100))
  if (window - trigger - output < 1) throw Error('窗口不足以容纳输出和安全余量')
  if (retain >= trigger) throw Error('保留量须低于触发值')
  return { provider, model, window, percent, output, retain }
}

type Row = Route & Record<string, unknown>
type Config = { auto: boolean, modelPolicies: readonly Row[], maxTokens: number }
type Header = { config: Route & {maxTokens?: number}, adapterDefaults?: {maxTokens?: boolean} }
type Pressure = (agent: unknown, header: Header, ...args: unknown[]) => unknown
type Engine = { compactPressure?: Pressure, config: Config, compactIfNeeded: unknown, _registerAutomaticCompaction: unknown }
export function mergePolicies(base: Config, rules: Budget[]): Config {
  const rows = base.modelPolicies.filter(row => !rules.some(r => same(row, r)))
  for (const rule of rules) {
    const old = base.modelPolicies.find(row => same(row, rule))
    const thresholdRatio = rule.percent / 100
    const row = { ...old, provider: rule.provider, model: rule.model, thresholdRatio,
      headroomTokens: rule.window - Math.floor(rule.window * thresholdRatio) - rule.output,
      retainTokens: rule.retain, maxTokens: Math.min(Number(old?.maxTokens ?? base.maxTokens), rule.output) } as Row
    delete row.retainRatio
    rows.push(Object.freeze(row))
  }
  return Object.freeze({ ...base, modelPolicies: Object.freeze(rows) })
}

const owners = new WeakMap<object, ContextSettings>()
type Service = { ctx?: object }
export class ContextSettings {
  rules: Budget[] = []
  status = '等待会话启动后检测压缩后端'
  private engines = new Map<Engine, { original: Config, applied: Config }>()
  private restores = new Map<Engine, () => void>()
  constructor(readonly file: string) {
    try {
      this.rules = JSON.parse(readFileSync(file, 'utf8')).map(validateBudget)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
  }
  save(rule: Budget, remove: boolean) {
    if (!validId(rule?.provider) || !validId(rule?.model)) throw Error('缺少模型标识')
    const next = this.rules.filter(r => !same(r, rule))
    if (!remove) next.push(validateBudget(rule))
    mkdirSync(dirname(this.file), { recursive: true })
    const temp = this.file + '.' + randomUUID() + '.tmp'
    writeFileSync(temp, JSON.stringify(next, null, 2), { mode: 0o600, flag: 'wx' })
    renameSync(temp, this.file)
    this.rules = next
    for (const engine of this.engines.keys()) this.attach(engine)
  }
  // 不修改宿主冻结对象。只对已识别的基础压缩后端替换策略快照，卸载时还原。
  attach(engine: Engine | undefined) {
    if (!engine || typeof engine._registerAutomaticCompaction !== 'function' ||
        typeof engine.compactIfNeeded !== 'function' || !Array.isArray(engine.config?.modelPolicies) || !engine.config.auto) {
      this.status = '当前预设未检测到自动压缩，比例暂不生效'
      return
    }
    const prev = this.engines.get(engine)
    const original = prev && prev.applied === engine.config ? prev.original : engine.config
    const applied = this.rules.length ? mergePolicies(original, this.rules) : original
    if (engine.config !== applied) engine.config = applied
    this.engines.set(engine, { original, applied })
    // 重新打开旧会话时，宿主先按上次请求头检查压力，再生成本次请求。
    // 只对适配器提供的旧默认值重新求值，用户显式指定的上限保持原样。
    const pressure = engine.compactPressure
    if (!this.rules.length) this.restores.get(engine)?.()
    else if (typeof pressure === 'function' && !this.restores.has(engine)) {
      const settings = this
      const inherited = !Object.hasOwn(engine, 'compactPressure')
      const adjusted: Pressure = function(this: Engine, agent, header, ...args) {
        if (header?.adapterDefaults?.maxTokens && settings.rules.some(r => same(r, header.config))) {
          const config = {...header.config}
          delete config.maxTokens
          header = {...header, config}
        }
        return pressure.call(this, agent, header, ...args)
      }
      engine.compactPressure = adjusted
      this.restores.set(engine, () => {
        if (engine.compactPressure === adjusted) {
          if (inherited) delete engine.compactPressure
          else engine.compactPressure = pressure
        }
        this.restores.delete(engine)
      })
    }
    this.status = '当前预设已接入基础压缩'
  }
  dispose() {
    for (const [engine, pair] of this.engines) if (engine.config === pair.applied) engine.config = pair.original
    for (const restore of this.restores.values()) restore()
    this.engines.clear()
  }
}

export function installContextSettings(ctx: Context) {
  const home = resolveJetHubHome(ctx)
  if (!home) return
  const settings = new ContextSettings(join(home, 'jet-hub', 'model-context.json'))
  owners.set(ctx, settings)
  ctx.effect(() => () => {
    settings.dispose()
    if (owners.get(ctx) === settings) owners.delete(ctx)
  })
  ctx.on('agent/status', ({ agent, status }) => {
    if (status !== 'running') return
    try {
      const registry = ctx.get('agentPresets' as never) as { serviceFor?: (agent: unknown, name: string) => Engine } | undefined
      settings.attach(registry?.serviceFor?.(agent, 'compaction') ?? agent.ctx.get('compaction' as never) as unknown as Engine)
    } catch {
      settings.status = '当前预设不支持覆盖压缩策略'
      ctx.logger.warn('[jet-hub] 未能应用上下文压缩策略')
    }
  })
}

export function shareContextSettings(parent: Context, child: Context) {
  const store = owners.get(parent)
  if (store) owners.set(child, store)
}

export function settingsFor(ctx: Context) { return owners.get(ctx) }

// 与思考档位包装一致，覆盖宿主的元数据读取和实际调用两条路径。
export function withContextSettings<T extends object>(llm: object, adapter: T): T {
  // Cordis 跟踪服务的 ctx 指向使用它的插件作用域。无法取得时只跳过预算包装。
  let owner: object | undefined
  try { owner = (llm as Service).ctx } catch { return adapter }
  const store = owner && owners.get(owner)
  if (!store) return adapter
  const methods = new Map<PropertyKey, unknown>()
  return new Proxy(adapter, {
    get(obj, key) {
      const fn = Reflect.get(obj, key, obj)
      if (typeof fn !== 'function') return fn
      if (methods.has(key)) return methods.get(key)
      const bound = fn.bind(obj)
      const wrapped = key !== 'resolveModel' && key !== 'prepareCall' ? bound :
        async (provider: string, model: string, ...args: unknown[]) => {
          const result = await bound(provider, model, ...args)
          const rule = store.rules.find(r => same(r, { provider, model }))
          const info = key === 'prepareCall' ? result?.model : result
          if (!rule || !info || !info.context?.contextWindow || info.context.contextWindow < rule.window) return result
          const adjusted = { ...info, context: { ...info.context, contextWindow: rule.window },
            defaultMaxTokens: Math.min(info.defaultMaxTokens ?? rule.output, rule.output) }
          return key === 'prepareCall' ? { ...result, model: adjusted } : adjusted
        }
      methods.set(key, wrapped)
      return wrapped
    },
  })
}
