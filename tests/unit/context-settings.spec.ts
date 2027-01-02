import { JET_HUB_API_PATH, registerJetHubRpc } from '../../src/jet-hub-rpc.js'
import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, readdirSync, readFileSync, statSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import * as fs from 'node:fs'
import { fitSuffix, ContextSettings, installContextSettings, shareContextSettings, settingsFor, policyForRequest, validateBudget, withContextSettings } from '../../src/context-settings.js'

vi.mock('node:fs',async importOriginal=>{
  const actual=await importOriginal<typeof import('node:fs')>()
  return {...actual,writeFileSync:vi.fn(actual.writeFileSync),renameSync:vi.fn(actual.renameSync)}
})

const b = { provider:'test', model:'flash', window:512000, percent:95, output:16384, retain:65536 }
describe('按路由设置上下文预算', () => {
  it('插件作用域无需 root，连接子作用域共享设置，服务不可读时保留适配器', async () => {
    const host = new Context()
    class Runtime extends Service {
      constructor() { super(host, 'llm' as never) }
    }
    new Runtime()
    host.provide('connection' as never, {} as never)
    const original = {}
    let registered = false
    let shared = false
    const dir = mkdtempSync(join(tmpdir(),'scope-test-'))
    const prev = process.env.DSH_JET_HUB_STATE_DIR
    try {
      process.env.DSH_JET_HUB_STATE_DIR = dir
      await host.plugin({ inject:['llm'], apply(ctx: Context) {
        installContextSettings(ctx)
        registered = !!settingsFor(ctx) && withContextSettings(ctx.llm, original) !== original
        ctx.inject(['connection'] as never, (child: Context) => {
          shareContextSettings(ctx,child)
          shared = settingsFor(child) === settingsFor(ctx)
        })
      }})
      expect(registered).toBe(true)
      expect(shared).toBe(true)
      expect(withContextSettings({get ctx(){throw Error('denied')}},original)).toBe(original)
    } finally {
      if(prev===undefined)delete process.env.DSH_JET_HUB_STATE_DIR
      else process.env.DSH_JET_HUB_STATE_DIR=prev
      rmSync(dir,{recursive:true,force:true})
    }
  })
  it('拒绝错误阈值、无余量、过量保留和非整数', () => {
    for (const p of [{percent:100},{percent:-1},{output:25600},{retain:486400},{window:0.1}]) {
      expect(() => validateBudget({...b,...p})).toThrow()
    }
  })
  it('按每次实际容量和输出计算策略，共享引擎的并发请求互不覆盖', async () => {
    const dir = mkdtempSync(join(tmpdir(),'ctx-test-'))
    try {
      const file = join(dir,'rules.json')
      const warnings: string[] = []
      const s = new ContextSettings(file, message => warnings.push(message))
      const base = {auto:true,maxTokens:65536,modelPolicies:[{provider:'test',model:'other',thresholdRatio:.75}]}
      let window = 512000
      let lookups = 0
      type Header = {config: {provider:string, model:string, maxTokens?:number}, adapterDefaults?:{maxTokens?:boolean}}
      const llm = {async resolveModelInfo(_p: string, _m: string) {
        lookups++
        return {context:{contextWindow:window},defaultMaxTokens:16384}
      }}
      const engine = {config:base,ctx:{llm},compactIfNeeded(){},_registerAutomaticCompaction(){},
        async compactPressure(_agent: unknown, header: Header) {
          const {provider,model,maxTokens} = header.config
          const {context,defaultMaxTokens} = await this.ctx.llm.resolveModelInfo(provider,model)
          const row = this.config.modelPolicies.find(r=>r.provider===provider&&r.model===model) as
            {thresholdRatio:number,headroomTokens?:number,retainTokens?:number,maxTokens?:number} | undefined
          const output = maxTokens ?? defaultMaxTokens
          const threshold = Math.floor(Math.min(context.contextWindow * (row?.thresholdRatio ?? .8),
            context.contextWindow - output - (row?.headroomTokens ?? 65536)))
          const retain = row?.retainTokens ?? Math.floor((context.contextWindow - output) * .16)
          if (threshold <= retain) throw Error('invalid pressure budget')
          return {window:context.contextWindow,output,threshold,retain,summaryCap:row?.maxTokens ?? this.config.maxTokens}
        },
      }
      const original = engine.compactPressure
      s.attach(engine)
      const rule = {...b,retain:300000}
      s.save(rule,false)
      expect(new ContextSettings(file).rules).toEqual([rule])
      const headers = [
        {config:{provider:b.provider,model:b.model,maxTokens:128000},adapterDefaults:{maxTokens:true}},
        {config:{provider:b.provider,model:b.model,maxTokens:210000}},
      ]
      const [normal, explicit] = await Promise.all(headers.map(h=>engine.compactPressure(null,h)))
      expect(normal).toEqual({window:512000,output:16384,threshold:486400,retain:243200,summaryCap:65536})
      expect(explicit).toMatchObject({output:210000,threshold:236464})
      expect(lookups).toBe(2)
      expect(headers[0].config.maxTokens).toBe(128000)
      expect(engine.config).toBe(base)
      expect(await engine.compactPressure(null,{config:{provider:'test',model:'other',maxTokens:128000},adapterDefaults:{maxTokens:true}}))
        .toMatchObject({output:128000})
      window = 200000
      s.save({...b,retain:180000},false)
      expect(await engine.compactPressure(null,headers[0])).toMatchObject({window:200000,output:16384,retain:91808})
      expect(await engine.compactPressure(null,{config:{provider:b.provider,model:b.model,maxTokens:20000}}))
        .toMatchObject({window:200000,output:20000,retain:28800})
      expect(warnings).toHaveLength(2)
      s.save({...b,retain:20000},false)
      expect(await engine.compactPressure(null,headers[0])).toMatchObject({window:200000,retain:20000})
      window = 64000
      s.save({...b,retain:180000},false)
      expect(await engine.compactPressure(null,headers[0])).toMatchObject({window:64000,output:16384,threshold:38092,retain:7618})
      s.save(b,true)
      expect(new ContextSettings(file).rules).toEqual([])
      s.dispose()
      expect(engine.compactPressure).toBe(original)
      expect(engine.config).toBe(base)
    } finally { rmSync(dir,{recursive:true,force:true}) }
  })
  it('目录解析和请求路径一致，不放大模型容量，不串路由', async () => {
    const ctx = new Context()
    const dir = mkdtempSync(join(tmpdir(),'ctx-test-'))
    const prev = process.env.DSH_JET_HUB_STATE_DIR
    try {
      process.env.DSH_JET_HUB_STATE_DIR=dir
      installContextSettings(ctx)
      const store = settingsFor(ctx)!
      store.save(b,false)
      const original = {context:{contextWindow:1000000},defaultMaxTokens:128000}
      const stream = () => {}
      const wrapped = withContextSettings({ctx},{
        async resolveModel(_p:string,_m:string){return original},
        async prepareCall(_p:string,_m:string){return {model:original,stream}},
      })
      const result = await wrapped.resolveModel('test','flash')
      expect(result).toEqual({context:{contextWindow:512000},defaultMaxTokens:16384})
      expect(await wrapped.prepareCall('test','flash')).toEqual({model:result,stream})
      expect(await wrapped.resolveModel('other','flash')).toBe(original)
      store.save({...b,percent:10,output:200000,retain:16384},false)
      original.context.contextWindow=200000
      Reflect.deleteProperty(original,'defaultMaxTokens')
      const reduced = {context:{contextWindow:200000},defaultMaxTokens:100000}
      expect(await wrapped.resolveModel('test','flash')).toEqual(reduced)
      expect(await wrapped.prepareCall('test','flash')).toEqual({model:reduced,stream})
      store.save(b,false)
      original.context.contextWindow=128000
      expect(await wrapped.resolveModel('test','flash')).toEqual({context:{contextWindow:128000},defaultMaxTokens:16384})
    } finally {
      if(prev===undefined)delete process.env.DSH_JET_HUB_STATE_DIR
      else process.env.DSH_JET_HUB_STATE_DIR=prev
      rmSync(dir,{recursive:true,force:true})
    }
  })
})

it('上下文 RPC 在连接子作用域校验当前窗口并保存、读取、清除单个模型', async () => {
  const dir=mkdtempSync(join(tmpdir(),'context-rpc-'))
  const old=process.env.DSH_JET_HUB_STATE_DIR
  try {
    process.env.DSH_JET_HUB_STATE_DIR=dir
    let handler: ((request:Request)=>Promise<Response>) | undefined
    const connection={fetch:{register(entry:{path:string,fetch:(request:Request)=>Promise<Response>}) {
      if(entry.path===JET_HUB_API_PATH) handler=entry.fetch
    }}}
    const parent={
      get:(key:string)=>key==='connection'?connection:undefined,
      effect:()=>{}, on:()=>{}, logger:{warn:()=>{},info:()=>{}},
      inject:(_deps:string[],fn:(ctx:unknown)=>void)=>fn({...parent}),
    }
    installContextSettings(parent as never)
    const adapter={listAllModels:()=>[{id:'flash',name:'Flash'}],resolveModel:async()=>({context:{contextWindow:600000}})}
    registerJetHubRpc(parent as never, {listAccounts:async()=>[]} as never, {} as never, {buddy:adapter})
    async function rpc(method:string,payload:unknown) {
      const response = await handler!(new Request('http://localhost/api/jet-hub',{
        method:'POST',headers:{'content-type':'application/json'},
        body:JSON.stringify({type:'client-request',rpcId:'context',method:'jet-hub',payload:{method,payload}}),
      }))
      return (await response.json() as {result:unknown}).result
    }
    const rule={provider:'buddy',model:'flash',window:512000,percent:95,output:16384,retain:65536}
    expect(await rpc('context.save',{...rule,window:700000})).toMatchObject({ok:false,error:{message:'超出模型窗口 600000'}})
    expect(await rpc('context.save',rule)).toMatchObject({ok:true,value:{rules:[rule]}})
    expect(await rpc('context.list',{})).toMatchObject({ok:true,value:{rules:[rule]}})
    expect(await rpc('context.reset',{provider:'buddy',model:'flash'})).toMatchObject({ok:true,value:{rules:[]}})
  } finally {
    if(old===undefined)delete process.env.DSH_JET_HUB_STATE_DIR
    else process.env.DSH_JET_HUB_STATE_DIR=old
    rmSync(dir,{recursive:true,force:true})
  }
})

it('交错保存不丢其他模型，写锁冲突不覆盖文件',()=>{
  const dir=mkdtempSync(join(tmpdir(),'ctx-writers-'))
  try {
    const file=join(dir,'rules.json')
    const a=new ContextSettings(file), other=new ContextSettings(file)
    const read=vi.spyOn(a as unknown as {readRules():unknown},'readRules')
    read.mockImplementationOnce(()=>{
      expect(readFileSync(file+'.lock','utf8')).toBe(String(process.pid))
      return {rules:[],damaged:false}
    })
    a.save(b,false)
    read.mockRestore()
    other.save({...b,model:'second'},false)
    expect(a.rules.map(r=>r.model)).toEqual(['flash','second'])
    expect(other.rules.map(r=>r.model)).toEqual(['flash','second'])
    a.save(b,true)
    expect(new ContextSettings(file).rules.map(r=>r.model)).toEqual(['second'])
    if(process.platform!=='win32') expect(statSync(file).mode & 0o077).toBe(0)
    writeFileSync(file+'.lock','another')
    expect(()=>a.save(b,false)).toThrow(/正在写入/)
    expect(readFileSync(file+'.lock','utf8')).toBe('another')
  } finally { rmSync(dir,{recursive:true,force:true}) }
})

it.each(['{broken',JSON.stringify([b,null])])('损坏的配置可以恢复且写前备份 %#',raw=>{
  const dir=mkdtempSync(join(tmpdir(),'ctx-repair-'))
  try {
    const file=join(dir,'rules.json')
    writeFileSync(file,raw)
    const store=new ContextSettings(file)
    expect(store.recovery).toContain('备份')
    expect(store.rules).toEqual(raw.startsWith('[')?[b]:[])
    store.save(b,true)
    const backup=readdirSync(dir).find(f=>f.endsWith('.bak'))!
    expect(readFileSync(join(dir,backup),'utf8')).toBe(raw)
    expect(store.backup).toBe(join(dir,backup))
    expect(new ContextSettings(file).backup).toBe(store.backup)
    store.save(b,false)
    expect(store.backup).toBe(join(dir,backup))
    store.save(b,true)
    if(process.platform!=='win32') expect(statSync(store.backup).mode & 0o077).toBe(0)
    expect(new ContextSettings(file).rules).toEqual([])
    expect(store.recovery).toBe('')
  } finally { rmSync(dir,{recursive:true,force:true}) }
})

it('回退时宿主保留比例超过一半也要给压缩留空间',()=>{
  const base={auto:true,modelPolicies:[],maxTokens:65536,retainRatio:.9,thresholdRatio:.8,headroomTokens:65536}
  const result=policyForRequest(base,{...b,retain:180000},64000,16384)
  expect(result.usesRule).toBe(false)
  expect(result.config.modelPolicies[0].retainTokens).toBe(19046)
})

it('面板等待活锁释放，回收已退出进程的锁，仅清理旧临时文件',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'ctx-lock-'))
  try {
    const file=join(dir,'rules.json')
    const store=new ContextSettings(file)
    const old=file+'.'+'a'.repeat(36)+'.tmp'
    writeFileSync(old,'')
    utimesSync(old,0,0)
    writeFileSync(file+'.lock','999999')
    writeFileSync(file+'.lock.reap','999999')
    store.save(b,false)
    expect(readdirSync(dir)).toEqual(['rules.json'])
    writeFileSync(file+'.lock',String(process.pid))
    const saved=store.saveWithRetry({...b,model:'second'},false)
    expect(store.rules).toEqual([b])
    rmSync(file+'.lock')
    await saved
    expect(store.rules).toHaveLength(2)
  } finally { rmSync(dir,{recursive:true,force:true}) }
})

describe('真实引擎未安装时也校验压缩切点',()=>{
  function plan(roles:string,prices:number[],goal:number,cap=65536,extra=0,threshold=1000,retry?:{after:number,price:number}) {
    // 模拟摘要替换后的非单调 surface 序号。
    const nodes=prices.map((tokens,i)=>({seq:i===0?90:i,tokens}))
    const session={eventAt(seq:number) {
      const role=roles[seq===90?0:seq]
      if(role==='c'||role==='d')return {type:'assistant/message',data:{message:{content:Array(role==='d'?2:1).fill({type:'tool-call'})}}}
      if(role==='r')return {type:'tool/result'}
      if(role==='s')return {type:'system/message'}
      return {type:'user/message',data:{source:{kind:role==='k'?'compact-checkpoint':'user'}}}
    }}
    return fitSuffix({nodes,totalTokens:extra+prices.reduce((a,b)=>a+b,0)},session,
      nodes[roles.startsWith('s')?1:0].seq,nodes[nodes.length-2].seq,threshold,goal,cap,retry)
  }
  it('只能整体压缩工具调用和结果，含一次发起多个调用的情况',()=>{
    expect(plan('ucru',[110,600,300,120],400).cut).toEqual({end:2,tail:120})
    expect(plan('cru',[400,400,200],500).cut).toEqual({end:1,tail:200})
    expect(plan('drru',[350,250,200,200],400).cut).toEqual({end:2,tail:200})
    expect(plan('uucru',[300,300,200,100,100],300).cut).toEqual({end:1,tail:400})
  })
  it('保留系统头、工具开销和严格小于阈值所需的空间',()=>{
    expect(plan('suuu',[5000,15000,20000,12000],20000,65536,3000,50000))
      .toMatchObject({fixed:8000,margin:12500,cut:{end:2,tail:12000}})
    expect(plan('uuu',[400,500,250],500).cut?.tail).toBe(250)
    expect(plan('uuu',[450,450,450],500).cut?.tail).toBe(450)
    expect(plan('uuu',[24999,24999,24999],25000,65536,0,50000).cut?.tail).toBe(24999)
  })
  it('摘要上限小于阈值四分之一时避免多压一条',()=>{
    expect(plan('uuuu',[150,150,550,230],400,120)).toMatchObject({margin:120,cut:{end:1,tail:780}})
    expect(plan('uuuu',[150,150,550,230],400).cut?.tail).toBe(230)
  })
  it('重选按 surface 顺序扩大前缀并计入实测摘要，不拆工具对',()=>{
    const prices=[535,347,311,7]
    const retry={after:90,price:542}
    expect(plan('uuuu',prices,380,100,0,1000,retry)).toMatchObject({margin:542,cut:{end:1,tail:318}})
    expect(plan('ucru',prices,380,100,0,1000,retry).cut).toEqual({end:2,tail:7})
    expect(plan('uuuu',prices,380,100,0,1000,{...retry,price:993}).cut).toBeUndefined()
    expect(plan('uuuu',prices,380,100,0,1000,{...retry,after:2}).cut).toBeUndefined()
    expect(plan('uuuu',prices,380,100,0,1000,{...retry,after:77}).cut).toBeUndefined()
  })
  it('孤立工具结果必须终止，不能抵消后续调用',()=>{
    expect(()=>plan('rcu',[500,500,1],300)).toThrow(/缺少配对/)
  })
  it.each([2,3])('极小阈值 %i 仍预留至少一个 token',threshold=>{
    expect(plan('uu',[5,1],1,100,0,threshold).margin).toBe(1)
  })
  it('不重复压单条摘要，不压进不可行预算',()=>{
    expect(plan('ku',[550,450],500).cut).toBeUndefined()
    expect(plan('suu',[500,300,450],400).cut).toBeUndefined()
    expect(plan('uu',[10,990],400).cut).toBeUndefined()
  })
})

it.each(['EPERM','EBUSY'])('写锁与原子替换的 %s 冲突均可恢复',async code=>{
  const dir=mkdtempSync(join(tmpdir(),'ctx-conflict-'))
  try {
    const file=join(dir,'rules.json')
    const store=new ContextSettings(file)
    const fail=()=>{throw Object.assign(Error('locked'),{code})}
    vi.mocked(fs.writeFileSync).mockImplementationOnce(fail)
    expect(()=>store.save(b,false)).toThrow(/锁文件位于/)
    vi.mocked(fs.writeFileSync).mockImplementationOnce(fail)
    vi.mocked(fs.renameSync).mockImplementationOnce(fail)
    await store.saveWithRetry(b,false)
    expect(new ContextSettings(file).rules).toEqual([b])
    expect(readdirSync(dir)).toEqual(['rules.json'])
  } finally { rmSync(dir,{recursive:true,force:true}) }
})
