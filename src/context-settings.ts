import type { Context } from '@deepseek-ai/cordis'
import { readdirSync, statSync, rmSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { setTimeout as wait } from 'node:timers/promises'
import { basename, dirname, join } from 'node:path'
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
type Pressure = (agent: unknown, header: Header, signal?: AbortSignal, ...args: unknown[]) => unknown
type ModelInfo = { context?: { contextWindow: number }, defaultMaxTokens?: number }
type Resolve = (provider: string, model: string, signal?: AbortSignal) => Promise<ModelInfo>
type Measurement = {totalTokens: number, nodes: readonly {seq: number, tokens: number}[]}
type Meter = {measure(session: unknown, header: Header): Measurement}
type Engine = {
  ctx: { llm: {resolveModelInfo: Resolve}, tokenMeter?: Meter }
  compactPressure?: Pressure
  config: Config
  compactIfNeeded: unknown
  _registerAutomaticCompaction: unknown
}

function replacePolicy(base: Config, row: Row): Config {
  return Object.freeze({ ...base, modelPolicies: Object.freeze([
    ...base.modelPolicies.filter(policy => !same(policy, row)), Object.freeze(row),
  ]) })
}

export function policyForRequest(base: Config, rule: Budget, window: number | undefined, output: number):
  { config: Config, usesRule: boolean } {
  if (window === undefined || !Number.isSafeInteger(window) || window <= 0 ||
      !Number.isSafeInteger(output) || output < 0 || window - output <= 1) {
    return {config: base, usesRule: false}
  }
  const thresholdRatio = rule.percent / 100
  const target = Math.floor(window * thresholdRatio)
  const headroomTokens = Math.max(0, window - target - rule.output)
  const threshold = Math.min(target, window - output - headroomTokens)
  const previous = base.modelPolicies.find(row => same(row, rule))
  if (threshold > rule.retain) {
    const row: Row = {...previous, provider: rule.provider, model: rule.model,
      thresholdRatio, headroomTokens,
      // 按整条消息切分。即使 retain 略低于阈值，也可能没有可用的消息边界。
      retainTokens: Math.min(rule.retain, Math.floor(threshold / 2))}
    delete row.retainRatio
    return {config: replacePolicy(base, row), usesRule: true}
  }

  // 宿主默认的 65,536 余量也可能放不进缩小后的窗口。仅当默认策略无法计算时，
  // 保留其阈值比例并缩小保留量和余量，给当前请求留下可用的压力区间。
  const defaults = base as Config & Record<string, unknown>
  const available = window - output
  const ratio = Number(previous?.thresholdRatio ?? defaults.thresholdRatio ?? .8)
  const headroom = Number(previous?.headroomTokens ?? defaults.headroomTokens ?? 65536)
  const explicitRetain = previous?.retainTokens ?? (previous?.retainRatio === undefined ? defaults.retainTokens : undefined)
  const retain = Number(explicitRetain ?? Math.floor(available * Number(previous?.retainRatio ?? defaults.retainRatio ?? .16)))
  const desiredThreshold = Math.floor(window * ratio)
  const baseThreshold = Math.min(desiredThreshold, available - headroom)
  if (baseThreshold >= 2 && retain <= Math.floor(baseThreshold / 2)) return {config: base, usesRule: false}
  if (desiredThreshold < 2) return {config: base, usesRule: false}
  // 对放不下的固定余量，按宿主触发比例分配剩余预算，不能只给保留量多留一个 token。
  const safeHeadroom = Math.min(headroom, available - Math.max(2, Math.floor(available * ratio)))
  const safeThreshold = Math.min(desiredThreshold, available - safeHeadroom)
  const retainRatio = Number(previous?.retainRatio ?? defaults.retainRatio ?? .16)
  const safeRetain = Math.min(retain, Math.floor(available * retainRatio), Math.floor(safeThreshold / 2))
  const row: Row = {...previous, provider: rule.provider, model: rule.model,
    headroomTokens: safeHeadroom, retainTokens: safeRetain}
  delete row.retainRatio
  return {config: replacePolicy(base, row), usesRule: false}
}

// 宿主从尾部累加整条消息直到达到保留目标。若最后一次累加挤掉了摘要空间，
// 将目标收至前一个完整后缀。工具调用配对、实际切分与摘要有效性仍由引擎检查。
function fitSuffix(config: Config, route: Route, window: number, output: number,
  measurement: Measurement, session: {eventAt?(seq: number): {type: string}}): Config {
  const row = config.modelPolicies.find(r => same(r,route))
  const defaults = config as Config & Record<string,unknown>
  const threshold = Math.floor(Math.min(window * Number(row?.thresholdRatio ?? defaults.thresholdRatio),
    window - output - Number(row?.headroomTokens ?? defaults.headroomTokens)))
  const {nodes,totalTokens} = measurement
  if (!Number.isSafeInteger(threshold) || threshold < 2 || totalTokens < threshold || !nodes?.length) return config
  const goal = Number(row?.retainTokens ?? (row?.retainRatio === undefined ? defaults.retainTokens : undefined)
    ?? Math.floor((window-output)*Number(row?.retainRatio ?? defaults.retainRatio)))
  if (!Number.isSafeInteger(goal) || goal < 1) return config
  const first = session.eventAt?.(nodes[0].seq)?.type === 'system/message' ? 1 : 0
  const fixed = Math.max(0,totalTokens - nodes.reduce((sum,n,i)=>i < first ? sum : sum+n.tokens,0))
  // 摘要长度事前未知。小窗口最多预留阈值的四分之一，不改写摘要模型的输出上限。
  const margin = Math.min(Number(row?.maxTokens ?? config.maxTokens), Math.max(1,Math.floor(threshold/4)))
  let tail = 0
  for (let i=nodes.length-1; i>=first && tail<goal; --i) {
    const next = tail + nodes[i].tokens
    if (fixed + next + margin >= threshold && tail > 0) {
      const adjusted: Row = {...row,provider:route.provider,model:route.model,retainTokens:tail}
      delete adjusted.retainRatio
      return replacePolicy(config,adjusted)
    }
    tail = next
  }
  return config
}

class BusyLock extends Error {}

// 只有 OS 明确报告 PID 不存在时才回收。并发清理者通过独立的排他文件串行复核，
// 防止误删另一进程刚取得的锁。无法确认所有者时保守等待。
function reclaim(lock: string) {
  const guard = lock + '.reap'
  try { writeFileSync(guard,String(process.pid),{flag:'wx',mode:0o600}) } catch { return false }
  try {
    const pid = Number(readFileSync(lock,'utf8'))
    if (!Number.isSafeInteger(pid) || pid <= 0) return false
    try { process.kill(pid,0) } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ESRCH') {
        rmSync(lock)
        return true
      }
    }
    return false
  } catch { return false }
  finally { rmSync(guard,{force:true}) }
}

function takeLock(lock: string) {
  for (let attempt=0; attempt<2; ++attempt) {
    try { writeFileSync(lock,String(process.pid),{mode:0o600,flag:'wx'}); return }
    catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'EEXIST' && code !== 'EPERM' && code !== 'EBUSY') throw err
      if (attempt===0 && code==='EEXIST' && reclaim(lock)) continue
      throw new BusyLock('上下文设置正在写入或无写入权限，请稍后重试。锁文件位于 '+lock)
    }
  }
}

function withValue<T extends object>(original: T, key: PropertyKey, value: unknown): T {
  return new Proxy(Object.create(null) as T, {
    get(_target, prop) {
      if (prop === key) return value
      const current = Reflect.get(original, prop, original)
      return typeof current === 'function' ? current.bind(original) : current
    },
  })
}

const owners = new WeakMap<object, ContextSettings>()
type Service = { ctx?: object }
export class ContextSettings {
  rules: Budget[] = []
  status = '等待会话启动后检测压缩后端'
  private restores = new Map<Engine, () => void>()
  recovery = ''
  constructor(readonly file: string, private readonly warn = (_message: string) => {}) {
    const loaded = this.readRules()
    this.rules = loaded.rules
    if (loaded.damaged) {
      this.recovery = '部分配置损坏，已载入有效规则。下次保存或恢复默认时将备份原文件。'
      warn(this.recovery)
    }
  }

  private readRules() {
    let raw: string
    try {
      raw = readFileSync(this.file, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {rules:[], damaged:false}
      throw err
    }
    const rules: Budget[] = []
    let damaged = false
    try {
      const rows: unknown = JSON.parse(raw)
      if (!Array.isArray(rows)) return {rules, damaged:true}
      for (const row of rows) {
        try { rules.push(validateBudget(row)) } catch { damaged = true }
      }
    } catch { damaged = true }
    return {rules, damaged}
  }

  backup = ''
  async saveWithRetry(rule: Budget, remove: boolean) {
    for (let attempt=0; ; ++attempt) {
      try { return this.save(rule,remove) }
      catch (error) {
        if (!(error instanceof BusyLock) || attempt>=24) throw error
        await wait(10+Math.floor(Math.random()*40))
      }
    }
  }

  save(rule: Budget, remove: boolean) {
    if (!validId(rule?.provider) || !validId(rule?.model)) throw Error('缺少模型标识')
    const value = remove ? undefined : validateBudget(rule)
    mkdirSync(dirname(this.file), { recursive: true })
    const lock = this.file + '.lock'
    const temp = this.file + '.' + randomUUID() + '.tmp'
    takeLock(lock)
    try {
      // 跨进程保存必须在锁内重新读取，避免旧面板覆盖其他模型的新设置。
      const {rules,damaged} = this.readRules()
      const next = rules.filter(r => !same(r, rule))
      if (value) next.push(value)
      const backup = damaged ? this.file + '.' + randomUUID() + '.bak' : ''
      if (backup) writeFileSync(backup,readFileSync(this.file),{mode:0o600,flag:'wx'})
      // 只清理本设置文件留下的过期临时文件，保留用户可能需要恢复的所有备份。
      try {
        for (const name of readdirSync(dirname(this.file))) {
          const prefix = basename(this.file)+'.'
          if (!name.startsWith(prefix) || !/^[a-f0-9-]{36}\.tmp$/.test(name.slice(prefix.length))) continue
          const path = join(dirname(this.file),name)
          if (Date.now()-statSync(path).mtimeMs>86400000) rmSync(path,{force:true})
        }
      } catch { /* 清理失败不阻止正常保存 */ }
      writeFileSync(temp, JSON.stringify(next, null, 2), { mode: 0o600, flag: 'wx' })
      renameSync(temp, this.file)
      this.backup = backup
      this.rules = next
      this.recovery = ''
    } finally {
      try { rmSync(temp,{force:true}) } finally { rmSync(lock,{force:true}) }
    }
  }
  attach(engine: Engine | undefined) {
    if (!engine || typeof engine._registerAutomaticCompaction !== 'function' ||
        typeof engine.compactIfNeeded !== 'function' || typeof engine.compactPressure !== 'function' ||
        !Array.isArray(engine.config?.modelPolicies) || !engine.config.auto) {
      this.status = '当前预设未检测到自动压缩，比例暂不生效'
      return
    }
    this.status = '当前预设已接入基础压缩'
    if (this.restores.has(engine)) return

    const settings = this
    const pressure = engine.compactPressure
    const inherited = !Object.hasOwn(engine, 'compactPressure')
    const warnings = new Map<string, string>()
    const adjusted: Pressure = async function(this: Engine, agent, header, signal, ...args) {
      const route = header.config
      const rule = settings.rules.find(row => same(row, route))
      if (!rule) return pressure.call(this, agent, header, signal, ...args)
      const ctx = this.ctx
      const llm = ctx.llm
      const info = await llm.resolveModelInfo(route.provider, route.model, signal)
      const config = {...route}
      // 已持久化的适配器默认值可能来自调整窗口之前。显式输出保持原值。
      if (header.adapterDefaults?.maxTokens === true) delete config.maxTokens
      const output = config.maxTokens ?? info.defaultMaxTokens ?? 0
      const base = this.config
      const policy = policyForRequest(base, rule, info.context?.contextWindow, output)
      const key = JSON.stringify([route.provider, route.model])
      const condition = JSON.stringify([info.context?.contextWindow, output, rule])
      if (!policy.usesRule && warnings.get(key) !== condition) {
        warnings.set(key, condition)
        settings.warn('上下文设置的保留量无法容纳在当前窗口和输出预算中，本次回退到可用的宿主压缩预算')
      } else if (policy.usesRule) {
        warnings.delete(key)
      }
      // 宿主先选策略，再异步读取容量。同一次调用共享这份容量快照，
      // 并通过独立 receiver 传递策略，避免等待期间串改其他会话的引擎。
      const scopedLlm = withValue(llm, 'resolveModelInfo', (provider: string, model: string, signal?: AbortSignal) =>
        provider === route.provider && model === route.model ? Promise.resolve(info) : llm.resolveModelInfo(provider, model, signal))
      let scopedCtx = withValue(ctx, 'llm', scopedLlm)
      const request = {...header,config}
      const session = (agent as {session?: {eventAt?(seq:number): {type:string}}} | undefined)?.session
      const meter = ctx.tokenMeter
      const window = info.context?.contextWindow
      let effective = policy.config
      if (session && meter && window && output < window) {
        const initial = meter.measure(session,request)
        effective = fitSuffix(effective,route,window,output,initial,session)
        // 只复用本次同步进入压力检查的首份计量，剪枝或摘要之后必须重新计量。
        let unused = true
        const measured = withValue(meter,'measure',(...params: Parameters<Meter['measure']>)=>{
          if (unused && params[0] === session && params[1] === request) {
            unused = false
            return initial
          }
          return meter.measure(...params)
        })
        scopedCtx = withValue(scopedCtx,'tokenMeter',measured)
      }
      const scopedEngine = withValue(withValue(this, 'config', effective), 'ctx', scopedCtx)
      return pressure.call(scopedEngine, agent, request, signal, ...args)
    }
    engine.compactPressure = adjusted
    this.restores.set(engine, () => {
      if (engine.compactPressure === adjusted) {
        if (inherited) delete engine.compactPressure
        else engine.compactPressure = pressure
      }
    })
  }

  dispose() {
    for (const restore of this.restores.values()) restore()
    this.restores.clear()
  }
}

export function installContextSettings(ctx: Context) {
  const home = resolveJetHubHome(ctx)
  if (!home) return
  const settings = new ContextSettings(join(home, 'jet-hub', 'model-context.json'), message => ctx.logger.warn('[jet-hub] ' + message))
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
          if (!rule || !info || !info.context?.contextWindow) return result
          const contextWindow = Math.min(info.context.contextWindow, rule.window)
          // 容量缩水时，默认输出最多占一半，给历史和压缩余量留空间。显式请求上限另行处理。
          const cap = contextWindow < rule.window ? Math.max(1, Math.floor(contextWindow / 2)) : rule.output
          const adjusted = { ...info, context: { ...info.context, contextWindow },
            defaultMaxTokens: Math.min(info.defaultMaxTokens ?? rule.output, rule.output, cap) }
          return key === 'prepareCall' ? { ...result, model: adjusted } : adjusted
        }
      methods.set(key, wrapped)
      return wrapped
    },
  })
}
