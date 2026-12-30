import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createRequire} from 'node:module'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {installContextSettings, settingsFor, withContextSettings} from '../lib/context-settings.js'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'

// npm run build && node --test tests/context-engine.test.mjs
// DSH_ENGINE_ROOT 指向安装了 @deepseek-ai/dsh-compaction-basic@0.3.0-rc.4 的独立项目。
const host = createRequire(resolve(process.env.DSH_ENGINE_ROOT ?? '.', 'package.json'))
const load = name => import(pathToFileURL(host.resolve('@deepseek-ai/' + name)))
const {BasicCompactionEngine} = await load('dsh-compaction-basic')
const {Context} = await load('cordis')
const route = {provider:'test',model:'flash'}
const rule = {...route,window:512000,percent:95,output:16384,retain:65536}

for (const [window,rawDefault,settings,count] of [
  [64000,128000,rule,40],
  [200000,undefined,{...rule,percent:10,output:200000,retain:16384},30],
  [512000,128000,rule,490],
]) test('真实压力压缩和检查点替换 ' + window, async t => {
  const home = mkdtempSync(resolve(tmpdir(),'pressure-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  const ctx = new Context()
  ctx.provide('profileContext',{home})
  const old = process.env.DSH_JET_HUB_STATE_DIR
  try {
    process.env.DSH_JET_HUB_STATE_DIR = home
    installContextSettings(ctx)
  } finally {
    if (old === undefined) delete process.env.DSH_JET_HUB_STATE_DIR
    else process.env.DSH_JET_HUB_STATE_DIR = old
  }
  const store = settingsFor(ctx)
  store.save(settings,false)
  const adapter = withContextSettings({ctx},{
    async resolveModel(){return {context:{contextWindow:window},defaultMaxTokens:rawDefault}},
  })
  ctx.provide('llm',{resolveModelInfo:()=>adapter.resolveModel(route.provider,route.model)})
  ctx.provide('sessionProjections',{register(){}})
  const events = []
  const surface = {nodes:[],replaceGeneration:0}
  const header = {config:route}
  const session = {
    surface, get seq(){return events.length},eventAt:i=>events[i],
    requestHeader:()=>header,deriveEventMessage:e=>e.data,
    append(type,data,{surfaceOp:op}={}) {
      const event = {seq:events.length,type,data}
      events.push(event)
      if (op) {
        assert.equal(op.op,'replace')
        const start = surface.nodes.indexOf(op.startSeq)
        surface.nodes.splice(start,surface.nodes.indexOf(op.endSeq)-start+1,event.seq)
        surface.replaceGeneration++
      } else if (type==='user/message') surface.nodes.push(event.seq)
      return event
    },
  }
  const meter = {
    estimateMessage:()=>100,
    measure(){
      const nodes = surface.nodes.map(seq=>{
        const tokens = events[seq].data.source ? 100 : 1000
        return {seq,tokens,heuristicTokens:tokens}
      })
      return {nodes,totalTokens:nodes.reduce((n,node)=>n+node.tokens,0)}
    },
  }
  ctx.provide('tokenMeter',meter)
  const engine = new BasicCompactionEngine(ctx,{auto:true})
  engine.summarize = async input=>{
    assert.ok(input.messages.length>1)
    return {...route,summary:'short summary'}
  }
  store.attach(engine)
  session.append('turn/start',{turn:1})
  const add = ()=>session.append('user/message',{role:'user',content:'sample'})
  for(let i=0;i<8;i++) add()
  const check = ()=>engine.compactPressure({session},header,undefined,true)
  assert.equal(await check(),null)
  for(let i=8;i<count;i++) add()
  const result = await check()
  assert.ok(result.shadowedSeqs.length>1)
  assert.deepEqual(events.slice(-4).map(e=>e.type),['compaction/start','compaction/summary','user/message','compaction/end'])
  assert.equal(surface.replaceGeneration,1)
  assert.equal(surface.nodes.at(-1),count)
  assert.ok(meter.measure().totalTokens < count*1000)
  assert.equal(await check(),null)
  t.diagnostic(count*1000+' -> '+meter.measure().totalTokens)
  store.dispose()
  assert.equal(Object.hasOwn(engine,'compactPressure'),false)
})
