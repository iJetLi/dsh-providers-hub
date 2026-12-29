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
  it('保存、重载、按模型覆盖、卸载还原', () => {
    const dir = mkdtempSync(join(tmpdir(),'ctx-test-'))
    try {
      const file = join(dir,'rules.json')
      const s = new ContextSettings(file)
      const base = {auto:true,maxTokens:65536,modelPolicies:[{provider:'test',model:'other',thresholdRatio:.75}]}
      const pressure = (_agent: unknown, header: {config: {provider:string,model:string,maxTokens?:number},adapterDefaults?:{maxTokens?:boolean}}) => header.config.maxTokens
      const engine = {config:base,compactIfNeeded(){},_registerAutomaticCompaction(){},compactPressure:pressure}
      s.attach(engine)
      s.save(b,false)
      const old = {config:{provider:b.provider,model:b.model,maxTokens:128000},adapterDefaults:{maxTokens:true}}
      expect(engine.compactPressure(null,old)).toBeUndefined()
      expect(old.config.maxTokens).toBe(128000)
      expect(engine.compactPressure(null,{config:old.config})).toBe(128000)
      expect(new ContextSettings(file).rules).toEqual([b])
      expect(engine.config.modelPolicies[0]).toEqual(base.modelPolicies[0])
      expect(engine.config.modelPolicies[1]).toMatchObject({thresholdRatio:.95,headroomTokens:9216,retainTokens:65536})
      s.save(b,true)
      expect(engine.compactPressure).toBe(pressure)
      expect(engine.config).toBe(base)
      s.save(b,false)
      s.dispose()
      expect(engine.compactPressure).toBe(pressure)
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
      expect(await wrapped.resolveModel('test','flash')).toBe(original)
    } finally {
      if(prev===undefined)delete process.env.DSH_JET_HUB_STATE_DIR
      else process.env.DSH_JET_HUB_STATE_DIR=prev
      rmSync(dir,{recursive:true,force:true})
    }
  })
})
