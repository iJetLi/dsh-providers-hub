import * as React from 'react'

const h = React.createElement
const control = { width: '100%', minWidth: 0, boxSizing: 'border-box', padding: '7px 9px', borderRadius: 6,
  font: 'inherit', border: '1px solid color-mix(in srgb,currentColor 22%, transparent)', background: 'transparent', color: 'inherit' }
const grid = {display:'grid',gridTemplateColumns:'repeat(auto-fit,minmax(min(100%, 168px),1fr))',gap:10}
const fmt = n => Number.isFinite(n) ? n.toLocaleString('en-US') : '—'
const initial = {window:512000,percent:95,output:16384,retain:65536}
const field = (name,node) => h('label',{style:{display:'grid',gap:5,minWidth:0}},name,node)

export function ContextSection({providers,rpcCall}) {
  const [open, toggle] = React.useState(false)
  const [state,setState] = React.useState({rules:[],status:''})
  const [provider,setProvider] = React.useState('')
  const [model,setModel] = React.useState('')
  const [models,setModels] = React.useState([])
  const [draft,setDraft] = React.useState(initial)
  const [notice,setNotice] = React.useState('')
  const [busy,setBusy] = React.useState(false)
  const [error,setError] = React.useState('')
  const [loading,setLoading] = React.useState(false)
  const observed = state.observations?.find(r=>r.provider===provider && r.model===model)
  async function refreshStats(){
    setBusy(true)
    try {
      const data=await rpcCall('context.list',{})
      setState(data)
      setError('')
    }catch(e){setError(e.message)}finally{setBusy(false)}
  }
  const saved = state.rules.find(r=>r.provider===provider && r.model===model)
  React.useEffect(()=>{
    let active=true
    rpcCall('context.list',{}).then(data=>{
      if (!active) return
      setState(data)
      const first=data.rules[0]
      if(first){setProvider(first.provider);setModel(first.model);setDraft(first)}
    }).catch(e=>{if(active)setError(e.message)})
    return ()=>{active=false}
  },[rpcCall])
  React.useEffect(()=>{
    if(!open || !provider)return
    let active=true
    setLoading(true)
    rpcCall('model.list',{provider}).then(data=>{
      if(active)setModels(data.models||[])
    }).catch(e=>{if(active)setError(e.message)}).finally(()=>{if(active)setLoading(false)})
    return ()=>{active=false}
  },[provider,open,rpcCall])
  function select(p,m){
    setNotice('');setError('')
    if(p!==provider)setModels([])
    setProvider(p);setModel(m)
    setDraft(state.rules.find(r=>r.provider===p&&r.model===m)||initial)
  }
  const trigger=Math.floor(draft.window*(draft.percent/100))
  const margin=draft.window-trigger-draft.output
  const invalid=margin<1||draft.retain>=trigger||draft.percent>=100||
    ['window','percent','output','retain'].some(k=>!(Number.isSafeInteger(draft[k])&&draft[k]>0))
  async function update(reset){
    setBusy(true);setError('');setNotice('')
    try{
      const data=await rpcCall(reset?'context.reset':'context.save',{...draft,provider,model})
      setState(data)
      if(reset)setDraft(initial)
      setNotice(reset?'已恢复渠道默认值':'已保存，后续请求使用新设置')
    }catch(e){setError(e.message)}finally{setBusy(false)}
  }
  const options = new Map(models.map(m=>[m.id,m.name&&m.name!==m.id?m.name+' · '+m.id:m.id]))
  for(const r of state.rules)if(r.provider===provider&&!options.has(r.model))options.set(r.model,r.model)
  const number=(k,label)=>field(label,h('input',{type:'number',min:1,step:1,max:k==='percent'?99:undefined,style:control,
    value:draft[k]||'',onChange:e=>{setDraft({...draft,[k]:Number(e.target.value)});setNotice('');setError('')}}))
  return h('section',{className:'dim-jh-settingsSection'},
    h('div',{style:{display:'flex',alignItems:'center',justifyContent:'space-between',gap:10}},
      h('div',{className:'dim-jh-settingsSectionTitle'},'上下文与压缩'),
      h('button',{type:'button',className:'dim-jh-btn','aria-expanded':open,onClick:()=>toggle(!open)},open?'收起':'管理模型')),
    h('p',{className:'dim-jh-modalHint'},state.rules.length?'已设置 '+state.rules.length+' 个模型':'按渠道和模型单独设置。未设置的模型沿用默认值。'),
    state.rules.map(r=>h('button',{key:JSON.stringify([r.provider,r.model]),type:'button',className:'dim-jh-btn',disabled:busy,
      style:{maxWidth:'100%',overflowWrap:'anywhere',whiteSpace:'normal',margin:'0 6px 6px 0'},onClick:()=>{toggle(true);select(r.provider,r.model)}},
      r.provider+' / '+r.model+' · '+fmt(r.window)+' · '+r.percent+'%')),
    open&&h('fieldset',{disabled:busy,style:{display:'grid',gap:12,padding:0,border:0,minWidth:0,margin:'8px 0'}},
      h('div',{style:grid},
        field('渠道',h('select',{style:control,value:provider,onChange:e=>select(e.target.value,'')},
          h('option',{value:''},'选择渠道'),providers.map(p=>h('option',{key:p.id,value:p.id},p.label)))),
        field('模型',h('select',{style:control,value:model,disabled:!provider,onChange:e=>select(provider,e.target.value)},
          h('option',{value:''},loading?'正在读取…':'选择模型'),Array.from(options,([id,label])=>h('option',{key:id,value:id},label))))),
      h('div',{style:grid},number('window','上下文窗口（tokens）'),number('percent','自动压缩阈值（%）'),
        number('output','默认输出上限（不提高渠道默认值）'),number('retain','近期原文保留目标（tokens）')),
      h('div',{style:{padding:12,background:'color-mix(in srgb,currentColor 5%, transparent)',borderRadius:8}},
        h('strong',null,invalid?'请检查预算，输出和保留量不能超限':'预计在 '+fmt(trigger)+' tokens 时压缩'),
        h('div',{style:{display:'flex',height:6,borderRadius:4,overflow:'hidden',margin:'10px 0'}},
          ...[[trigger,'#398baf'],[draft.output,'#d9a044'],[margin,'#8999aa']].map(([n,color])=>h('span',{key:color,style:{flex:Math.max(0,n),background:color}}))),
        h('div',null,'默认输出 '+fmt(draft.output)+' · 安全余量 '+fmt(margin))),
      !invalid&&h('small',null,'按当前预算，近期原文保留目标为 '+fmt(Math.min(draft.retain,Math.floor(trigger/2)))+' tokens。实际切分会考虑整条消息和摘要空间。'),
      model&&h('div',{style:{display:'grid',gap:6,justifyItems:'start'}},
        h('small',null,observed
          ? '最近一次切分（'+new Date(observed.at).toLocaleString()+'） · 触发值 '+fmt(observed.threshold)+' · 保留目标 '+fmt(observed.goal)+
            (observed.tail===null?' · 没有满足预算的切分点':' · 配对后保留 '+fmt(observed.tail))+
            ' · 固定开销 '+fmt(observed.fixed)+' · 摘要预留 '+fmt(observed.margin)
          : '当前进程尚无该模型的切分记录。'),
        h('button',{type:'button',className:'dim-jh-btn',onClick:refreshStats},'刷新运行数据')),
      state.backup&&h('p',{role:'status',style:{overflowWrap:'anywhere'}},'已备份原文件至 '+state.backup+'。恢复前请关闭 DSH，核对并修正备份内容，再替换同目录的 model-context.json。'),
      state.recovery&&h('p',{role:'alert'},state.recovery),
      h('small',null,state.status+'。按 1K = 1,000 计算。实际保留目标最多为当次触发值的一半。窗口缩小或输出增大时，若原保留量放不下，会按宿主策略重新分配。缩小窗口可能在下次请求时生成摘要。'),
      h('div',{className:'dim-jh-settingsSectionActions'},
        h('button',{type:'button',className:'dim-jh-btn',disabled:!model||invalid||busy,onClick:()=>update(false)},busy?'保存中…':'保存设置'),
        h('button',{type:'button',className:'dim-jh-btn',disabled:!model||(!saved&&!state.recovery)||busy,onClick:()=>update(true)},'恢复默认'))),
    error&&h('p',{role:'alert',style:{color:'#db775a'}},error),
    notice&&h('p',{role:'status'},notice))
}
