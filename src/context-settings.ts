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
  compactRegion?(start:number, end:number, agent:unknown, signal?:AbortSignal): Promise<unknown>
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

type SurfaceEvent = {type:string, data?:{
  message?:{content?:readonly {type:string}[]}, source?:{kind?:string}, content?:unknown,
  compactionId?:string, error?:unknown
}}
type Surface = {
  eventAt(seq:number): SurfaceEvent
  seq?:number
  surface?: {nodes: readonly number[],replaceGeneration:number}
}
type Cut = {end:number, tail:number}
type Observed = Route & {threshold:number, goal:number, fixed:number, margin:number, tail:number|null, at:number}

// 与 DSH 0.3 的 toolPairingBalancedBefore 一致，按当前 surface 顺序计未闭合调用，
// 不把 step 边界当作配对边界。只在宿主已经验证过的最大范围内缩短压缩区间。
export function fitSuffix(measurement: Measurement, session: Surface, start:number, end:number,
  threshold:number, goal:number, summaryCap:number, retry?:{after:number,price:number}) {
  const {nodes,totalTokens}=measurement
  const first=nodes[0] && session.eventAt(nodes[0].seq).type==='system/message' ? 1 : 0
  const fixed=Math.max(0,totalTokens-nodes.reduce((sum,n,i)=>i<first ? sum : sum+n.tokens,0))
  // 重选时已知道上次摘要的实际计量（含包装），即使超过配置上限也不能截断。
  const margin=Math.max(retry?.price??0, Math.min(summaryCap,Math.max(1,Math.floor(threshold/4))))
  const budget={fixed,margin,goal,threshold}
  const last=nodes.findIndex(n=>n.seq===end)
  if (last<first || last>=nodes.length-1) throw Error('压缩期间会话终点发生变化')
  const after=retry ? nodes.findIndex(n=>n.seq===retry.after) : first-1
  if (retry && (after<first || after>=last)) return {...budget,cut:undefined}
  let pending=0, tail=totalTokens-fixed
  let cut: Cut | undefined
  if (nodes[first]?.seq!==start) throw Error('压缩期间会话起点发生变化')
  for (let i=first;i<=last;++i) {
    const {seq,tokens}=nodes[i]
    const event=session.eventAt(seq)
    if (event.type==='assistant/message') {
      for (const block of event.data?.message?.content ?? []) if (block.type==='tool-call') ++pending
    } else if (event.type==='tool/result') --pending
    if (pending<0) throw Error('工具结果缺少配对的调用')
    tail-=tokens
    // 按前缀递增枚举。优先选达到原保留目标的最短安全尾部，否则保留目标以下最长的安全尾部。
    // 上一次摘要是唯一可压内容时，不对它单独发起第二次摘要。
    const checkpointOnly=i===first && event.data?.source?.kind==='compact-checkpoint'
    if (i>after && !pending && !checkpointOnly && fixed+tail+margin<threshold) {
      // 已失败的切点只向后移动。第一个能容纳实测摘要的完整前缀保留原文最多。
      if (retry) return {...budget,cut:{end:seq,tail}}
      if (cut && tail<goal) break
      cut={end:seq,tail}
      if (tail<=goal) break
    }
  }
  return {...budget,cut}
}

// 0.3 的摘要收缩校验没有独立错误码。只接受宿主的完整诊断和未改写的原始范围。
function rejectedSummary(error:unknown, measurement:Measurement, session:Surface,
  generation:number|undefined, begin:number|undefined, shadowed:number) {
  if (!(error instanceof Error) || generation===undefined) return
  const match=/^summary is not smaller than the shadowed content \((\d+) estimated framed tokens >= (\d+)\)$/.exec(error.message)
  if (!match || begin===undefined || session.seq===undefined || session.seq<begin+2) return
  const opened=session.eventAt(begin)
  const closed=session.eventAt(session.seq-1)
  if (opened?.type!=='compaction/start' || closed?.type!=='compaction/end' || !closed.data?.error ||
      !opened.data?.compactionId || closed.data.compactionId!==opened.data.compactionId) return
  const price=Number(match[1])
  const current=session.surface
  if (!Number.isSafeInteger(price) || price<shadowed || Number(match[2])!==shadowed ||
      !current || current.replaceGeneration!==generation || current.nodes.length!==measurement.nodes.length ||
      current.nodes.some((seq,i)=>seq!==measurement.nodes[i].seq)) return
  return price
}

// 旧会话把工具结果嵌在用户消息中。宿主只接受顶层 tool/result，不自行伪造配对。
function hasEmbeddedResult(session:Surface, measurement:Measurement) {
  return measurement.nodes.some(({seq})=>{
    const event=session.eventAt(seq)
    if (event.type!=='user/message') return false
    const data=event.data
    return Array.isArray(data?.content) && data.content.some(block=>block?.type==='tool-result')
  })
}

function pressureBudget(config:Config,route:Route,window:number,output:number) {
  const row=config.modelPolicies.find(r=>same(r,route))
  const defaults=config as Config & Record<string,unknown>
  const threshold=Math.floor(Math.min(window*Number(row?.thresholdRatio ?? defaults.thresholdRatio),
    window-output-Number(row?.headroomTokens ?? defaults.headroomTokens)))
  const goal=Number(row?.retainTokens ?? (row?.retainRatio===undefined ? defaults.retainTokens : undefined)
    ?? Math.floor((window-output)*Number(row?.retainRatio ?? defaults.retainRatio)))
  const summaryCap=Number(row?.maxTokens ?? config.maxTokens)
  if (![threshold,goal,summaryCap].every(Number.isSafeInteger) || threshold<2 || goal<0 || summaryCap<1) return
  // 先让宿主找出保留最后一个完整组时允许压缩的最大范围。这里只修改单次压力检查的副本。
  const maximum:Row={...row,provider:route.provider,model:route.model,retainTokens:1}
  delete maximum.retainRatio
  return {threshold,goal,summaryCap,config:replacePolicy(config,maximum)}
}

class BusyLock extends Error {}

function transient(error: unknown) {
  const code=(error as NodeJS.ErrnoException)?.code
  return code==='EPERM' || code==='EBUSY' || code==='EACCES'
}

function abandoned(lock:string) {
  try {
    const pid=Number(readFileSync(lock,'utf8'))
    if (!Number.isSafeInteger(pid) || pid<=0) return false
    try { process.kill(pid,0) }
    catch (error) { return (error as NodeJS.ErrnoException).code==='ESRCH' }
  } catch { /* 所有者未知，保留锁 */ }
  return false
}

// 对回收锁也执行同一套 PID 检查。取得下一层独占权后先复核，避免并发删除新锁。
// 限制层数防止损坏目录引起无限递归。
function takeLock(lock:string,depth=0):void {
  try { writeFileSync(lock,String(process.pid),{mode:0o600,flag:'wx'}); return }
  catch (error) {
    const exists=(error as NodeJS.ErrnoException).code==='EEXIST'
    if (!exists && !transient(error)) throw error
    if (exists && depth<4 && abandoned(lock)) {
      const guard=lock+'.reap'
      takeLock(guard,depth+1)
      try {
        if (abandoned(lock)) {
          rmSync(lock)
          try { writeFileSync(lock,String(process.pid),{mode:0o600,flag:'wx'}); return }
          catch (retry) { if ((retry as NodeJS.ErrnoException).code!=='EEXIST') throw retry }
        }
      } finally { rmSync(guard,{force:true}) }
    }
    throw new BusyLock('上下文设置正在写入或无写入权限，请稍后重试。锁文件位于 '+lock)
  }
}

function revision(file:string) {
  const stat=statSync(file,{bigint:true,throwIfNoEntry:false})
  return stat ? [stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join('/') : 'missing'
}

function latestBackup(file:string) {
  const dir=dirname(file), prefix=basename(file)+'.'
  let latest='', time=-1
  try {
    for (const name of readdirSync(dir,{withFileTypes:true})) {
      if (!name.isFile() || !name.name.startsWith(prefix) || !/^[a-f0-9-]{36}\.bak$/.test(name.name.slice(prefix.length))) continue
      const path=join(dir,name.name)
      const mtime=statSync(path,{throwIfNoEntry:false})?.mtimeMs ?? -1
      if (mtime>time) {latest=path; time=mtime}
    }
  } catch { /* 备份列表不可读不影响正常配置 */ }
  return latest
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
  private cached: Budget[] = []
  private version = ''
  get rules() {
    // 跨进程原子替换后按文件身份刷新。短暂的共享冲突不应中止模型调用。
    try {
      const version=revision(this.file)
      if (version!==this.version) this.reload(version)
    } catch { /* 沿用上一次可读的快照，下次访问再试 */ }
    return this.cached
  }
  status = '等待会话启动后检测压缩后端'
  private readonly latest = new Map<string,Observed>()
  get observations() { return [...this.latest.values()] }
  private restores = new Map<Engine, () => void>()
  recovery = ''
  constructor(readonly file: string, private readonly warn = (_message: string) => {}) {
    this.reload(revision(file))
  }
  private reload(version:string) {
    const loaded=this.readRules()
    this.cached=loaded.rules
    this.version=version
    this.backup=latestBackup(this.file)
    this.latest.clear()
    this.recovery=loaded.damaged?'部分配置损坏，已载入有效规则。下次保存或恢复默认时将备份原文件。':''
    if(this.recovery) this.warn(this.recovery)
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
        if (!(error instanceof BusyLock) && !transient(error)) throw error
        if (attempt>=24) {
          if (error instanceof BusyLock) throw error
          throw Error('无法写入上下文设置，文件被占用或权限不足，请检查 '+this.file)
        }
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
      this.backup = backup || latestBackup(this.file)
      this.cached = next
      this.version = revision(this.file)
      this.latest.clear()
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
      const session = (agent as {session?: Surface} | undefined)?.session
      const meter = ctx.tokenMeter
      const window = info.context?.contextWindow
      const region = this.compactRegion
      const budget = window && output<window && pressureBudget(policy.config,route,window,output)
      if (!session?.eventAt || !meter || !region || !budget) {
        const scoped = withValue(withValue(this,'config',policy.config),'ctx',scopedCtx)
        return pressure.call(scoped,agent,request,signal,...args)
      }
      // 取宿主本次压力检查使用的计量。工具剪枝、摘要替换后都会重新计量，禁止沿用旧切点。
      let latest: Measurement | undefined
      const measured = withValue(meter,'measure',(...params: Parameters<Meter['measure']>)=>{
        const value=meter.measure(...params)
        if (params[0]===session && params[1]===request) latest=value
        return value
      })
      scopedCtx=withValue(scopedCtx,'tokenMeter',measured)
      const scoped=withValue(withValue(this,'config',budget.config),'ctx',scopedCtx)
      const blocked=Error('压缩没有可用的安全切分点或摘要空间，请提高阈值、缩小工具结果或手动整理会话')
      let committed=false
      let retried=false
      const compact = async (start:number,end:number,owner:unknown,cancel?:AbortSignal) => {
        if (!latest || owner!==agent) throw Error('未取得当前会话的压缩计量')
        const measurement=latest
        const {cut,...stats}=fitSuffix(measurement,session,start,end,budget.threshold,budget.goal,budget.summaryCap)
        settings.latest.set(key,{...stats,provider:route.provider,model:route.model,tail:cut?.tail??null,at:Date.now()})
        if (!cut) {
          settings.warn(blocked.message)
          throw blocked
        }
        const generation=session.surface?.replaceGeneration
        const begin=session.seq
        let result: unknown
        try {
          result=await region.call(this,start,cut.end,owner,cancel)
        } catch (error) {
          cancel?.throwIfAborted()
          signal?.throwIfAborted()
          if (retried || committed || latest!==measurement) throw error
          const shadowed=measurement.totalTokens-stats.fixed-cut.tail
          const price=rejectedSummary(error,measurement,session,generation,begin,shadowed)
          if (price===undefined) throw error
          const {cut:next,...retryStats}=fitSuffix(measurement,session,start,end,budget.threshold,
            budget.goal,budget.summaryCap,{after:cut.end,price})
          if (!next) throw error
          // 只重选一次，仍由原生 compactRegion 校验、重新生成摘要并提交。
          retried=true
          settings.latest.set(key,{...retryStats,provider:route.provider,model:route.model,tail:next.tail,at:Date.now()})
          result=await region.call(this,start,next.end,owner,cancel)
        }
        committed=true
        return result
      }
      const warnLegacy=()=>{
        if (latest && latest.totalTokens>=budget.threshold && hasEmbeddedResult(session,latest)) {
          settings.warn('未找到安全压缩范围。会话含旧版内嵌工具结果，宿主仅支持顶层工具结果配对，请整理历史或新建会话')
        }
      }
      try {
        const result=await pressure.call(withValue(scoped,'compactRegion',compact),agent,request,signal,...args)
        if (result===null) warnLegacy()
        return result
      } catch (error) {
        if (error instanceof Error && error.message.startsWith('no safe compaction range ')) warnLegacy()
        // 与宿主无可用范围时一致。严格切换或已提交摘要后仍超限，必须向调用方报告失败。
        if (error===blocked && !committed && args[0]===false) return null
        throw error
      }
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
