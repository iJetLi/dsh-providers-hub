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
  if (process.env.DSH_REQUIRE_ENGINE==='1') throw Error('缺少真实 DSH 压缩引擎，请设置 DSH_ENGINE_ROOT')
  console.warn('未运行真实压缩验证：请设置 DSH_ENGINE_ROOT 后执行 npm run test:context-engine')
  available = false
}
const route = {provider:'test',model:'flash'}
const rule = {...route,window:512000,percent:95,output:16384,retain:65536}

const small={...rule,window:100000,percent:1,output:250,retain:400}
const retryRule={...small,output:100,retain:380}
const retryInput=[535,347,311,7]
for (const [window,rawDefault,settings,count,price,expected,options={}] of [
  ...[534,535,542,600,681,682,992].map(summary=>[
    100000,1000,retryRule,4,retryInput,summary+(summary<682?318:7),
    {roles:'uuuu',summary,calls:2,replacements:summary===534?2:1,
      ...(summary===534?{}:{cut:summary<682?[1,2]:[1,2,3]})}]),
  [100000,1000,{...small,retain:500},4,[100,400,400,200],700,
    {roles:'uuuu',summary:500,calls:2,cut:[1,2,3]}],
  [100000,1000,retryRule,4,retryInput,549,{roles:'ucru',summary:542,calls:2,cut:[1,2,3]}],
  [100000,1000,retryRule,4,retryInput,null,{roles:'uuuu',summary:993,fail:'no-space'}],
  [100000,1000,retryRule,4,retryInput,null,{roles:'uuuu',summary:542,fail:'larger'}],
  ...['changed','moved','unclosed','mismatch'].map(fail=>[
    100000,1000,retryRule,4,retryInput,null,{roles:'uuuu',summary:542,fail}]),
  [100000,1000,retryRule,4,retryInput,null,{roles:'uuuu',summary:542,fail:'cancel'}],
  [100000,1000,retryRule,4,retryInput,null,{roles:'uuuu',summary:542,fail:'network'}],
  [100000,1000,small,4,[500,200,200,200],null,{roles:'clcu',legacy:true}],
  [100000,1000,small,4,[110,600,300,120],220,{roles:'ucru',cut:[1,2,3]}],
  [100000,1000,{...small,output:100,retain:500},3,[400,400,200],300,{roles:'cru',cut:[1,2]}],
  [100000,1000,small,4,[350,250,200,200],300,{roles:'drru',cut:[1,2,3]}],
  [100000,1000,small,4,[110,600,300,120],null,{roles:'ucru',prune:100}],
  [100000,1000,{...small,percent:50,retain:20000},4,[5000,15000,20000,12000],20100,{roles:'suuu',extra:3000,cut:[2,3]}],
  [100000,1000,small,4,[150,150,550,230],880,{summaryCap:120,cut:[1,2]}],
  [100000,1000,small,3,[500,300,450],null,{roles:'suu',blocked:true}],
  [100000,1000,small,2,[10,990],null,{blocked:true}],
  [100000,1000,{...small,retain:500},3,450,null,{oversize:true}],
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
  '真实压力压缩 '+window+' / '+count+'×'+price+' / strict='+strict+' / '+(options.roles??'')+' / '+(options.fail??options.summary??''),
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
  const warnings=[]
  if(options.legacy)store.warn=message=>warnings.push(message)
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
    requestHeader:()=>header,deriveEventMessage:e=>e.data.message??e.data,
    append(type,data,{surfaceOp:op}={}) {
      if(type==='compaction/end' && options.fail==='unclosed')data={...data,compactionId:'wrong-id'}
      const event = {seq:events.length,type,data}
      events.push(event)
      if (op) {
        assert.equal(op.op,'replace')
        const start = surface.nodes.indexOf(op.startSeq)
        surface.nodes.splice(start,surface.nodes.indexOf(op.endSeq)-start+1,event.seq)
        surface.replaceGeneration++
      } else if (['user/message','system/message','assistant/message','tool/result'].includes(type)) surface.nodes.push(event.seq)
      return event
    },
  }
  const controller=new AbortController()
  const summaryPrice=options.summary??(options.oversize?550:100)
  let pressureReads=0
  let pruned=false
  if(options.prune) ctx.provide('toolResultPruner',{pruneSession(){pruned=true}})
  const meter = {
    estimateMessage:()=>options.fail==='larger'&&calls>1?1000:summaryPrice,
    measure(_session,request){
      if(request)++pressureReads
      const nodes = surface.nodes.map(seq=>{
        const tokens = events[seq].data.source ? summaryPrice
          : pruned && events[seq].type==='tool/result' ? options.prune
          : Array.isArray(price) ? price[seq-1] : price
        return {seq,tokens,heuristicTokens:tokens}
      })
      return {nodes,totalTokens:nodes.reduce((n,node)=>n+node.tokens,options.extra??0)}
    },
  }
  ctx.provide('tokenMeter',meter)
  const engine = new BasicCompactionEngine(ctx,{auto:true,...options.summaryCap?{maxTokens:options.summaryCap}:{}})
  let calls = 0
  engine.summarize = async input=>{
    ++calls
    if(options.fail==='network')throw Error('network unavailable')
    if(options.fail==='cancel')controller.abort()
    if(options.fail==='changed')++surface.replaceGeneration
    if(options.fail==='moved')surface.nodes.reverse()
    if(options.fail==='mismatch')throw Error('summary is not smaller than the shadowed content (542 estimated framed tokens >= 534)')
    assert.ok(input.messages.length>=1)
    return {...route,summary:'short summary'}
  }
  store.attach(engine)
  session.append('turn/start',{turn:1})
  let tool=0
  const add = ()=>{
    const role=options.roles?.[surface.nodes.length]
    if(role==='s')return session.append('system/message',{role:'system',content:'system'})
    if(role==='c'||role==='d')return session.append('assistant/message',{message:{role:'assistant',
      content:Array.from({length:role==='d'?2:1},(_,i)=>({type:'tool-call',id:'t'+i,name:'read',arguments:'{}'}))}})
    if(role==='l')return session.append('user/message',{role:'user',content:[{type:'tool-result',toolCallId:'t0',content:'old'}]})
    if(role==='r')return session.append('tool/result',{role:'tool',toolCallId:'t'+tool++,content:'result'})
    return session.append('user/message',{role:'user',content:'sample'})
  }
  const initial = options.roles ? 1 : Math.min(8,count-1)
  for(let i=0;i<initial;i++) add()
  const check = ()=>engine.compactPressure({session},header,controller.signal,strict)
  assert.equal(await check(),null)
  for(let i=initial;i<count;i++) add()
  const before = meter.measure().totalTokens
  pressureReads=0
  if(options.fail || options.legacy) {
    if(options.legacy) {
      if(strict)await assert.rejects(check(),/no safe compaction range/)
      else assert.equal(await check(),null)
      assert.equal(calls,0)
      assert.match(warnings.join(' '),/旧版内嵌工具结果/)
    } else {
      const pattern=options.fail==='network'?/network unavailable/:options.fail==='cancel'?/abort/i:/summary is not smaller/
      await assert.rejects(check(),pattern)
      assert.equal(calls,options.fail==='larger'?2:1)
    }
    assert.equal(surface.replaceGeneration,options.fail==='changed'?1:0)
    assert.equal(events.filter(e=>e.type==='compaction/start').length,calls)
    assert.equal(events.filter(e=>e.type==='compaction/end' && e.data.error).length,calls)
    assert.equal(meter.measure().totalTokens,before)
    store.dispose()
    return
  }
  if(options.blocked || options.oversize || options.prune) {
    if(options.oversize || (strict && options.blocked)) await assert.rejects(check(),/摘要空间|安全切分/)
    else assert.equal(await check(),null)
    assert.equal(calls,options.oversize?1:0)
    assert.equal(surface.replaceGeneration,calls)
    if(options.prune)assert.ok(pruned)
    store.dispose()
    return
  }
  const result = await check()
  if(options.cut){
    assert.deepEqual(result?.shadowedSeqs,options.cut)
    const [stats]=store.observations
    assert.equal(stats.tail,expected-summaryPrice-stats.fixed)
    if(options.calls===2) assert.equal(stats.margin,options.summary)
    if(options.extra) assert.equal(stats.fixed,8000)
    if(options.summaryCap) assert.equal(stats.margin,options.summaryCap)
  }
  assert.ok(result?.shadowedSeqs.length>1)
  assert.deepEqual(events.slice(-4).map(e=>e.type),['compaction/start','compaction/summary','user/message','compaction/end'])
  assert.equal(calls,options.calls??1)
  assert.equal(surface.replaceGeneration,options.replacements??1)
  // 只有压力检查的初始计量和每次提交后的复查带 header，不为选切点重复计量。
  assert.equal(pressureReads,1+surface.replaceGeneration)
  assert.equal(events.filter(e=>e.type==='compaction/end' && e.data.error).length,calls-surface.replaceGeneration)
  assert.equal(surface.nodes.at(-1),count)
  assert.equal(meter.measure().totalTokens,expected)
  assert.equal(await check(),null)
  t.diagnostic(before+' -> '+meter.measure().totalTokens)
  store.dispose()
  assert.equal(Object.hasOwn(engine,'compactPressure'),false)
})
test('1,500 组确定性混合序列与真实宿主配对边界一致',
  {skip:available ? false : '未安装 DSH 压缩引擎'},async t=>{
    const {fitSuffix}=await import('../lib/context-settings.js')
    const engine=createRequire(host.resolve('@deepseek-ai/dsh-compaction-basic'))
    const {toolPairingBalancedAfter}=await import(pathToFileURL(engine.resolve('@deepseek-ai/dsh-compaction')))
    let seed=353, feasible=0, deeper=0
    const random=max=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return Math.floor(seed/4294967296*max)}
    for(let run=0;run<1500;run++){
      const events=[], nodes=[]
      function add(type,calls=0){
        const seq=events.length
        events.push({type,seq,data:{message:{content:Array(calls).fill({type:'tool-call'})}}})
        nodes.push({seq,tokens:1+random(600)})
      }
      const first=random(2)
      if(first)add('system/message')
      const groups=2+random(8)
      for(let i=0;i<groups;i++){
        const calls=random(4)
        if(!calls)add('user/message')
        else {
          add('assistant/message',calls)
          for(let j=0;j<calls;j++)add('tool/result')
        }
      }
      const session={surface:{nodes:nodes.map(n=>n.seq),replaceGeneration:0},eventAt:i=>events[i]}
      const extra=random(200), fixed=extra+(first?nodes[0].tokens:0)
      const totalTokens=nodes.reduce((n,v)=>n+v.tokens,extra)
      const threshold=Math.min(totalTokens,1000+random(2000)), goal=1+random(Math.floor(threshold/2))
      const cap=100+random(600), margin=Math.min(cap,Math.floor(threshold/4))
      const cuts=nodes.slice(first,-1).filter(n=>toolPairingBalancedAfter(session,n.seq))
      const candidates=cuts.map(n=>({end:n.seq,tail:nodes.slice(n.seq+1).reduce((sum,m)=>sum+m.tokens,0)}))
        .filter(c=>fixed+c.tail+margin<threshold)
      const expected=candidates.findLast(c=>c.tail>=goal)??candidates[0]
      if(expected)feasible++
      assert.deepEqual(fitSuffix({nodes,totalTokens},session,nodes[first].seq,cuts.at(-1).seq,
        threshold,goal,cap).cut,expected,'样本 '+run)
      if(expected){
        const price=totalTokens-fixed-expected.tail+run%23
        const next=candidates.find(c=>c.end>expected.end && fixed+c.tail+price<threshold)
        if(next)++deeper
        assert.deepEqual(fitSuffix({nodes,totalTokens},session,nodes[first].seq,cuts.at(-1).seq,
          threshold,goal,cap,{after:expected.end,price}).cut,next,'重选样本 '+run)
      }
    }
    t.diagnostic('满足预算的切点样本 '+feasible+' / 1500')
    t.diagnostic('实测摘要可扩大范围的样本 '+deeper+' / '+feasible)
    assert.ok(deeper>0 && deeper<feasible && feasible<1500)
  })
