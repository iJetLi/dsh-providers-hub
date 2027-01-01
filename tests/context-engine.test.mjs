import assert from 'node:assert/strict'
import {test} from 'node:test'
import {createRequire} from 'node:module'
import {resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'

// DSH_ENGINE_ROOT 指向安装了 @deepseek-ai/dsh-compaction-basic@0.3.0-rc.4 的独立项目。
const host = createRequire(resolve(process.env.DSH_ENGINE_ROOT ?? '.', 'package.json'))
const load = name => import(pathToFileURL(host.resolve('@deepseek-ai/' + name)))
let available = true
try {
  host.resolve('@deepseek-ai/dsh-compaction-basic')
} catch (error) {
  if (error.code !== 'MODULE_NOT_FOUND' || process.env.DSH_ENGINE_ROOT) throw error
  available = false
}
const route = {provider:'test',model:'flash'}
const rule = {...route,window:512000,percent:95,output:16384,retain:65536}

for (const [window,rawDefault,settings,count,price,expected] of [
  [100000,1000,{...rule,window:100000,percent:50,output:1000,retain:25000},3,24999,25099],
  [100000,1000,{...rule,window:100000,percent:1,output:1000,retain:600},3,450,550],
  // 非等长后缀恰好剩 1 token，固定比例再调低也不能覆盖所有消息粒度。
  [100000,1000,{...rule,window:100000,percent:50,output:1000,retain:25000},3,[1000,40999,9000],9100],
  [64000,128000,rule,40,1000,8100],
  [200000,undefined,{...rule,percent:10,output:200000,retain:16384},30,1000,10100],
  [512000,128000,rule,490,1000,66100],
  [64000,128000,{...rule,window:1000000,percent:50,retain:30000},8,4000,16100],
  [200000,16384,{...rule,window:200000,percent:80,retain:159999},200,800,80100],
  [200000,16384,{...rule,retain:180000},20,9181,91910],
]) for (const strict of [false,true]) test(
  '真实压力压缩 '+window+' / '+count+'×'+price+' / strict='+strict,
  {skip:available ? false : '未安装 DSH 压缩引擎，请设置 DSH_ENGINE_ROOT'}, async t => {
  const {BasicCompactionEngine} = await load('dsh-compaction-basic')
  const {Context} = await load('cordis')
  const {installContextSettings, settingsFor, withContextSettings} = await import('../lib/context-settings.js')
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
        const tokens = events[seq].data.source ? 100 : Array.isArray(price) ? price[seq-1] : price
        return {seq,tokens,heuristicTokens:tokens}
      })
      return {nodes,totalTokens:nodes.reduce((n,node)=>n+node.tokens,0)}
    },
  }
  ctx.provide('tokenMeter',meter)
  const engine = new BasicCompactionEngine(ctx,{auto:true})
  let calls = 0
  engine.summarize = async input=>{
    ++calls
    assert.ok(input.messages.length>1)
    return {...route,summary:'short summary'}
  }
  store.attach(engine)
  session.append('turn/start',{turn:1})
  const add = ()=>session.append('user/message',{role:'user',content:'sample'})
  const initial = Math.min(8,count-1)
  for(let i=0;i<initial;i++) add()
  const check = ()=>engine.compactPressure({session},header,undefined,strict)
  assert.equal(await check(),null)
  for(let i=initial;i<count;i++) add()
  const before = meter.measure().totalTokens
  const result = await check()
  assert.ok(result?.shadowedSeqs.length>1)
  assert.deepEqual(events.slice(-4).map(e=>e.type),['compaction/start','compaction/summary','user/message','compaction/end'])
  assert.equal(calls,1)
  assert.equal(surface.replaceGeneration,1)
  assert.equal(surface.nodes.at(-1),count)
  assert.equal(meter.measure().totalTokens,expected)
  assert.equal(await check(),null)
  t.diagnostic(before+' -> '+meter.measure().totalTokens)
  store.dispose()
  assert.equal(Object.hasOwn(engine,'compactPressure'),false)
})
