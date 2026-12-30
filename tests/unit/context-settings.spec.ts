import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { ContextSettings, installContextSettings, shareContextSettings, settingsFor, validateBudget, withContextSettings } from '../../src/context-settings.js'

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
      expect(normal).toEqual({window:512000,output:16384,threshold:486400,retain:300000,summaryCap:65536})
      expect(explicit).toMatchObject({output:210000,threshold:236464})
      expect(lookups).toBe(2)
      expect(headers[0].config.maxTokens).toBe(128000)
      expect(engine.config).toBe(base)
      expect(await engine.compactPressure(null,{config:{provider:'test',model:'other',maxTokens:128000},adapterDefaults:{maxTokens:true}}))
        .toMatchObject({output:128000})
      window = 200000
      s.save({...b,retain:180000},false)
      expect(await engine.compactPressure(null,headers[0])).toMatchObject({window:200000,output:16384,retain:180000})
      expect(await engine.compactPressure(null,{config:{provider:b.provider,model:b.model,maxTokens:20000}}))
        .toMatchObject({window:200000,output:20000,retain:28800})
      expect(warnings).toHaveLength(2)
      s.save({...b,retain:20000},false)
      expect(await engine.compactPressure(null,headers[0])).toMatchObject({window:200000,retain:20000})
      window = 64000
      s.save({...b,retain:180000},false)
      expect(await engine.compactPressure(null,headers[0])).toMatchObject({window:64000,output:16384})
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
      original.context.contextWindow=128000
      expect(await wrapped.resolveModel('test','flash')).toEqual({context:{contextWindow:128000},defaultMaxTokens:16384})
    } finally {
      if(prev===undefined)delete process.env.DSH_JET_HUB_STATE_DIR
      else process.env.DSH_JET_HUB_STATE_DIR=prev
      rmSync(dir,{recursive:true,force:true})
    }
  })
})
