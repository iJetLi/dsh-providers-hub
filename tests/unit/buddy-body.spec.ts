import {createUserMessage} from '@deepseek-ai/dsh-llm'
import type { Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { describe, expect, it, vi } from 'vitest'
import { BuddyAdapter, serializeMessages, type BuddyAdapterOptions } from '../../src/buddy-adapter.js'
import { batchToolImages, BUDDY_BODY_LIMIT, fitBuddyBody, TOOL_IMAGE, OPTIONAL_UPLOAD, currentTurnIds, protectedUploads, inspectBuddy413, buddyResetKind } from '../../src/buddy-body.js'
import { makeReadImageRequest } from '../../src/index.js'
import { CODEBUDDY, WORKBUDDY } from '../../src/product.js'

const model = 'deepseek-v4.1-flash'
const image = (id: string) => ({type:'image',attachment:{attachmentId:id, mediaType:'image/png', width:800, height:600, bytes:800000}})
const user = {role:'user',content:[image('upload'),{type:'text',text:'看图'}]}
function shot(i: number) {
  return [
    {role:'assistant',content:[{type:'tool-call',id:'id'+i,name:'shot',arguments:'{}'}]},
    {role:'tool',toolCallId:'id'+i,content:[image('shot'+i),{type:'text',text:'截图 '+i}]},
  ]
}
const sizeError = () => new Response('<html>413 Request Entity Too Large</html>',{status:413})
const enhance = () => new TypeError('fetch failed: NGHTTP2_ENHANCE_YOUR_CALM')
const streamReset = () => new TypeError('fetch failed',{cause:Object.assign(Error('stream closed'),{code:'ERR_HTTP2_STREAM_ERROR'})})
const success = () => new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
  {headers:{'content-type':'text/event-stream'}})
function adapter(fetchImpl: typeof fetch, product = CODEBUDDY, resolveSession?: BuddyAdapterOptions['resolveSession'], resolveTurnStart?: BuddyAdapterOptions['resolveTurnStart']) {
  return new BuddyAdapter({
    credentialRef:credentialRef('TEST_BUDDY_IMAGE_BUDGET'),
    resolveCredential:async()=>({access_token:'fake',refresh_token:'fake',
      expires_at:String(Date.now()+7200000),token_type:'Bearer',scope:'',domain:'copilot.tencent.com'}),
    refresh:async()=>{},
    fetchRemoteModels:async()=>[{id:model,name:model,supportsImages:true}],
    readImage:async (ref)=>({
      data:Buffer.alloc(800000,(ref as {attachmentId:string}).attachmentId==='upload'?7:8),mediaType:'image/png',
    }),
    fetchImpl, product, resolveSession, resolveTurnStart,
  })
}
async function collect(a: BuddyAdapter, messages: object[], system = '', signal?: AbortSignal) {
  await a.resolveModel(a.providerInfo('buddy').id,model)
  const result = []
  for await (const item of a.stream({model, messages, system, signal, sessionId:"s"} as never)) result.push(item)
  return result
}

describe('CodeBuddy 图片请求保护', () => {
  it('以实际 UTF-8 字节数执行硬上限，超限的纯文本不发送', async () => {
    const empty = {messages:[{role:'user',content:''}]}
    const overhead = Buffer.byteLength(JSON.stringify(empty))
    empty.messages[0].content = '汉'.repeat(Math.floor((8388608-overhead)/3))
      + 'a'.repeat((8388608-overhead)%3)
    expect(Buffer.byteLength(fitBuddyBody(empty,empty.messages,BUDDY_BODY_LIMIT))).toBe(8388608)
    empty.messages[0].content += 'a'
    expect(()=>fitBuddyBody(empty,empty.messages,BUDDY_BODY_LIMIT)).toThrow(/8 MiB/)
    const send = vi.fn<typeof fetch>(async()=>success())
    await expect(collect(adapter(send),[], '🙂'.repeat(2100000))).rejects.toThrow(/8 MiB/)
    expect(send).not.toHaveBeenCalled()
    await collect(adapter(send,WORKBUDDY),[], '🙂'.repeat(2100000))
    expect(send).toHaveBeenCalledOnce()
  })

  it('按六组移动边界，上传图片、工具结果和调用配对保持完整', () => {
    const history = [user,...Array.from({length:13},(_,i)=>shot(i)).flat()]
    const copy = JSON.stringify(history)
    const urls = new Map([['upload','data:image/png;base64,upload'], ...Array.from({length:13},(_,i)=>['shot'+i,'data:image/png;base64,shot'+i] as const)])
    const project = (limit:number) => {
      const messages = serializeMessages(batchToolImages(history.slice(0,limit)),urls,'buddy')
      return JSON.parse(fitBuddyBody({messages},messages,BUDDY_BODY_LIMIT)).messages
    }
    const prev = project(25)
    const next = project(27)
    expect(next.slice(0,prev.length)).toEqual(prev)
    expect(JSON.stringify(next)).toContain('base64,upload')
    expect(JSON.stringify(next)).not.toContain('base64,shot0')
    expect(JSON.stringify(next)).toContain('base64,shot12')
    expect(next.filter((m:{role:string})=>m.role==='tool')).toHaveLength(13)
    expect(next.flatMap((m:{tool_calls?:unknown[]})=>m.tool_calls??[])).toHaveLength(13)
    expect(JSON.stringify(history)).toBe(copy)
  })

  it('字节裁剪优先保留用户图和最新截图', async () => {
    const send = vi.fn<typeof fetch>(async()=>success())
    await collect(adapter(send),[user,...shot(0),...shot(1),...shot(2)],'汉'.repeat(1650000))
    const body=String(send.mock.calls[0][1]?.body)
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(8388608)
    expect(body).toContain('data:image/png;base64,'+Buffer.alloc(12,7).toString('base64'))
    expect(body.match(/data:image\/png/g)).toHaveLength(3)
    expect(JSON.parse(body).messages.filter((m:{role:string})=>m.role==='tool')).toHaveLength(3)
  })

  it.each(['两张等大图','大文本外壳'])('体积 413 能缩小到可发送的最小范围，%s', async name=>{
    const send=vi.fn<typeof fetch>().mockResolvedValueOnce(sizeError()).mockResolvedValueOnce(success())
    await collect(adapter(send),[...shot(0),...shot(1)], name==='大文本外壳'?'x'.repeat(5000000):'')
    expect(send).toHaveBeenCalledTimes(2)
    const [before,after]=send.mock.calls.map(([,init])=>String(init?.body))
    expect(Buffer.byteLength(after)).toBeLessThan(Buffer.byteLength(before))
    expect(after.match(/data:image\/png/g)).toHaveLength(1)
  })

  it.each(['一直超限','Retry-After','额度不足'])('只有已识别的体积拒绝才重试一次，%s',async kind=>{
    const send=vi.fn<typeof fetch>(async()=>kind==='一直超限'?sizeError():kind==='Retry-After'
      ?new Response('Payload Too Large',{status:413,headers:{'Retry-After':'60'}})
      :new Response('{"code":40001,"message":"quota exceeded"}',{status:413}))
    await expect(collect(adapter(send),[...shot(0),...shot(1),...shot(2),...shot(3),...shot(4)])).rejects.toMatchObject({failure:{status:413}})
    expect(send).toHaveBeenCalledTimes(kind==='一直超限'?2:1)
  })

  it('沿 cause 链识别 HTTP/2 reset 并退避后发送更小请求', async () => {
    const send=vi.fn<typeof fetch>().mockRejectedValueOnce(streamReset()).mockResolvedValueOnce(success())
    await collect(adapter(send),[...shot(0),...shot(1)])
    expect(send).toHaveBeenCalledTimes(2)
    expect(String(send.mock.calls[1][1]?.body).length).toBeLessThan(String(send.mock.calls[0][1]?.body).length)
  },8000)

  it('退避时取消会阻止第二次发送', async () => {
    const controller=new AbortController()
    const send=vi.fn<typeof fetch>(async()=>{
      setTimeout(()=>controller.abort(),30)
      throw streamReset()
    })
    await expect(collect(adapter(send),[...shot(0),...shot(1)],'',controller.signal)).rejects.toMatchObject({name:'AbortError'})
    expect(send).toHaveBeenCalledOnce()
  })

  it('共享图片桥接传递当前宿主所需字段，同时保留旧字段',async()=>{
    const read=vi.fn(async()=>({data:new Uint8Array([1]),mediaType:'image/jpeg'}))
    const ctx={get:()=>({readImageRequest:read})} as unknown as Context
    const ref=image('upload').attachment
    const result=await makeReadImageRequest(ctx)(ref,{width:800,height:600,maxBytes:2097152})
    expect(result?.mediaType).toBe('image/jpeg')
    expect(read).toHaveBeenCalledWith(ref,{width:800,height:600,maxBytes:2097152,maxImageBytes:2097152,imageTargetBytes:1782579})
  })
})


describe('CodeBuddy 二次裁剪与重试边界',()=>{
  const pic=(id:string,tool=false)=>({type:'image_url',image_url:{url:id+'x'.repeat(1066667)},[TOOL_IMAGE]:tool})
  const msg=(...content:unknown[])=>({role:'user',content})
  const fit=(messages:object[],padding:number)=>{
    const body=fitBuddyBody({messages,padding:'x'.repeat(padding)},messages as Record<string,unknown>[],BUDDY_BODY_LIMIT)
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(BUDDY_BODY_LIMIT)
    return body
  }
  it('先裁旧工具图、再裁最旧上传，合成 user 截图不改变本轮归属',()=>{
    const body=fit([msg({...pic('oldest'),[OPTIONAL_UPLOAD]:true}),msg({...pic('recent'),[OPTIONAL_UPLOAD]:true}),msg(pic('current1'),pic('current2')),
      msg(pic('firstShot',true),pic('lastShot',true))],4000000)
    for(const id of ['recent','current1','current2','lastShot']) expect(body).toContain(id)
    for(const id of ['oldest','firstShot']) expect(body).not.toContain(id)
    expect(()=>fit([msg(pic('current1'),pic('current2')),msg(pic('shot',true))],6500000)).toThrow(/8 MiB/)
  })
  it('已经生成的历史占位符不能在重试时把本轮上传误判成历史图',()=>{
    const messages=[msg(pic('current')),msg(...Array.from({length:8},(_,i)=>pic('shot'+i,true)))]
    const obj={messages}
    const before=fitBuddyBody(obj,messages,BUDDY_BODY_LIMIT)
    const after=fitBuddyBody(obj,messages,1000000,Buffer.byteLength(before))
    expect(after).toContain('current')
    expect(after).toContain('shot7')
    expect(after).not.toContain('shot6')
  })
  it('仅本轮上传能容纳时，最后截图让位给用户上传',()=>{
    const body=fit([msg(pic('current')),msg(pic('lastShot',true))],7000000)
    expect(body).toContain('current')
    expect(body).not.toContain('lastShot')
  })
  it('触及硬上限后，预留追加文本空间，保留最新截图',()=>{
    const project=(size:number)=>JSON.parse(fit([msg(...Array.from({length:7},(_,i)=>pic('shot'+i,true)))],size)).messages
    const before=project(2900000)
    expect(project(3100000)).toEqual(before)
    expect(JSON.stringify(before)).toContain('shot6')
    expect(JSON.stringify(before)).not.toContain('shot2')
  })
  it.each([null,'','{"error":"Request too large"}','Request exceeds maximum allowed size',
    '请求内容超长','请求大小超过限制','图片大小超出限制','上传文件过大','body too large','请求过大','请求实体过大','图片过大','内容过长','请求内容过大','上传大小超限','request size exceeds limit','请求参数过大','larger than the maximum allowed size'])('413 体积拒绝 %s',async body=>{
    const send=vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(body,{status:413})).mockResolvedValueOnce(success())
    await collect(adapter(send),[...shot(0),...shot(1)])
    expect(send).toHaveBeenCalledTimes(2)
    expect(String(send.mock.calls[1][1]?.body).length).toBeLessThan(String(send.mock.calls[0][1]?.body).length)
  })
  it('空 413 无法缩小时不原样发送',async()=>{
    const send=vi.fn<typeof fetch>(async()=>new Response(null,{status:413}))
    await expect(collect(adapter(send),shot(0))).rejects.toThrow()
    expect(send).toHaveBeenCalledOnce()
  })
  it.each(['纯文本','单张截图'])('流重置时 %s 只原样退避一次',async kind=>{
    const send=vi.fn<typeof fetch>().mockRejectedValueOnce(enhance()).mockRejectedValueOnce(enhance()).mockResolvedValueOnce(success())
    await expect(collect(adapter(send),kind==='纯文本'?[]:shot(0),kind==='纯文本'?'x'.repeat(5000000):'')).rejects.toThrow(/流被重置/)
    expect(send).toHaveBeenCalledTimes(2)
    expect(send.mock.calls[1][1]?.body).toBe(send.mock.calls[0][1]?.body)
  },10000)
})

describe('CodeBuddy 人类上传与 DSH 注入',()=>{
  const upload={...user,source:{kind:'user'}}
  const notice=(kind:string)=>({role:'user',source:{kind},content:[{type:'text',text:'<system-reminder>notice</system-reminder>'}]})
  const url='data:image/png;base64,'+Buffer.alloc(12,7).toString('base64')
  it.each(['runtime-context','repeat-tool-reminder','tool-goal','agent-message','subagent-settled'])('尾随 %s 不得裁掉本轮上传',async kind=>{
    const send=vi.fn<typeof fetch>(async()=>success())
    const messages=[upload,...shot(0),notice(kind)]
    const original=JSON.stringify(messages)
    await collect(adapter(send),messages,'x'.repeat(6300000))
    const body=String(send.mock.calls[0][1]?.body)
    expect(body.includes(url)).toBe(true)
    expect(body.match(/data:image\/png/g)).toHaveLength(1)
    expect(JSON.stringify(messages)).toBe(original)
  })
  it('旧宿主连续人类输入和尾随注入不解除保护，超限不发送',async()=>{
    const send=vi.fn<typeof fetch>(async()=>success())
    await expect(collect(adapter(send),[user,{role:'user',content:'补充'},notice('runtime-context')],'x'.repeat(7500000))).rejects.toThrow(/8 MiB/)
    expect(send).not.toHaveBeenCalled()
  })
  const first={...upload,id:'first',content:[image('old')]}
  const latest={...upload,id:'latest'}
  const steer={...notice('user'),id:'steer'}
  const answer={role:'assistant',content:[{type:'text',text:'看完了'}]}
  const start={type:'turn/start'}
  const event=(data:object)=>({type:'user/message',data})
  function session(events:object[],id='s'){
    return {id,seq:events.length,readEvents:vi.fn(async(from:number,to:number)=>events.slice(from,to))}
  }
  it.each([answer,{role:'assistant',content:'完成'},
    {role:'assistant',content:[...answer.content,...shot(0)[0].content]},
  ])('同轮文本回复后 steer 不解除上传保护 %#',async reply=>{
    const send=vi.fn<typeof fetch>(async()=>success())
    const live=session([start,event(latest),{type:'assistant/message'},event(steer)])
    const a=adapter(send,CODEBUDDY,()=>live)
    await expect(collect(a,[latest,reply,steer],'x'.repeat(7400000))).rejects.toThrow(/8 MiB/)
    expect(send).not.toHaveBeenCalled()
    expect(live.readEvents).toHaveBeenCalledWith(0,4)
  })
  it.each(['aborted','error','tool-only'])('上一轮 %s 无完整回复，仍可裁旧图',async reason=>{
    const send=vi.fn<typeof fetch>(async()=>success())
    const live=session([start,event(first),{type:'turn/end',data:{reason}},start,event(latest)])
    const a=adapter(send,CODEBUDDY,id=>id==='s'?live:undefined)
    await collect(a,[first,...(reason==='tool-only'?shot(0):[]),latest],'x'.repeat(6500000))
    const body=String(send.mock.calls[0][1]?.body)
    expect(body.includes(url)).toBe(true)
    expect(body.match(/data:image\/png/g)).toHaveLength(1)
  })
  it('真实轮次保护所有同轮上传，跨事件分页也不丢图',async()=>{
    const send=vi.fn<typeof fetch>(async()=>success())
    const live=session([start,event(first),...Array(300).fill({type:'step/end'}),event(latest)])
    await expect(collect(adapter(send,CODEBUDDY,()=>live),[first,answer,latest],'x'.repeat(6500000))).rejects.toThrow(/8 MiB/)
    expect(send).not.toHaveBeenCalled()
    expect(live.readEvents.mock.calls.length).toBeGreaterThan(1)
  })
  it('新一轮纯文本有真实边界时可裁旧图',async()=>{
    const send=vi.fn<typeof fetch>(async()=>success())
    const live=session([start,event(first),{type:'turn/end'},start,event(steer)])
    await collect(adapter(send,CODEBUDDY,()=>live),[first,answer,steer],'x'.repeat(7400000))
    expect(send).toHaveBeenCalledOnce()
  })
  it.each(['runtime-context','repeat-tool-reminder','tool-goal','agent-message','subagent-settled'])('带图的 %s 也不能顶替最新人类上传',async kind=>{
    const send=vi.fn<typeof fetch>(async()=>success())
    const injected={...notice(kind),content:[image('auto')]}
    await collect(adapter(send),[first,answer,latest,answer,injected,steer],'x'.repeat(6500000))
    expect(String(send.mock.calls[0][1]?.body).includes(url)).toBe(true)
  })
  it('无宿主时保留最近一次上传的整组图片，允许舍弃上一组',async()=>{
    const send=vi.fn<typeof fetch>(async()=>success())
    const group={...latest,content:[image('upload'),image('second')]}
    await collect(adapter(send),[first,answer,group,answer,steer],'x'.repeat(6100000))
    expect(String(send.mock.calls[0][1]?.body).includes(url)).toBe(true)
    await expect(collect(adapter(send),[first,answer,group,answer,steer],'x'.repeat(6500000))).rejects.toThrow(/8 MiB/)
    expect(send).toHaveBeenCalledOnce()
  })
  it('宿主不可读、会话不匹配、轮次已结束或消息错位时回退',async()=>{
    const send=vi.fn<typeof fetch>(async()=>success())
    for(const resolve of [()=>{throw Error('missing')},()=>session([start,event(steer)],'other'),
      ()=>session([start,event(steer),{type:'turn/end'}]),()=>session([start,event(first)])]){
      await expect(collect(adapter(send,CODEBUDDY,resolve),[latest,answer,steer],'x'.repeat(7400000))).rejects.toThrow(/8 MiB/)
    }
    expect(send).not.toHaveBeenCalled()
  })
  it('直接使用开发依赖 DSH 0.2 Session 区分中断前后的输入',async()=>{
    const {Session,SessionId}=await import('@deepseek-ai/dsh-session')
    const live=Session.create(SessionId('s'))
    live.append('turn/start',{turn:1})
    live.append('user/message',createUserMessage({source:{kind:'user'},content:[image('upload')]} as never),{surfaceOp:'append'})
    live.append('turn/end',{turn:1,reason:{kind:'aborted',reason:{kind:'legacy'}}})
    live.append('turn/start',{turn:2})
    live.append('user/message',createUserMessage({source:{kind:'user'},content:[{type:'text',text:'下一轮'}]}),{surfaceOp:'append'})
    const send=vi.fn<typeof fetch>(async()=>success())
    await collect(adapter(send,CODEBUDDY,()=>live),live.deriveMessages(),'x'.repeat(7400000))
    expect(send).toHaveBeenCalledOnce()
    expect(String(send.mock.calls[0][1]?.body).includes(url)).toBe(false)
  })
  it('0.2 snapshotEvents 分页识别新一轮纯文本，旧图可裁',async()=>{
    const events=[start,event(first),{type:'turn/end'},start,event(steer),...Array(130).fill({type:'step/end'})]
    const snapshotEvents=vi.fn((from:number,to:number)=>events.slice(from,to))
    const send=vi.fn<typeof fetch>(async()=>success())
    await collect(adapter(send,CODEBUDDY,()=>({id:'s',seq:events.length,snapshotEvents})),[first,answer,steer],'x'.repeat(7400000))
    expect(send).toHaveBeenCalledOnce()
    expect(snapshotEvents.mock.calls).toEqual([[7,135],[0,7]])
  })
  it('优先使用 readEvents，当前轮也不保护自动注入图',async()=>{
    const injected={...notice('runtime-context'),id:'auto',content:[image('auto')]}
    const snapshotEvents=vi.fn()
    const live={...session([start,event(latest),event(injected)]),snapshotEvents}
    const messages=[latest,injected]
    const ids=await currentTurnIds(messages,'s',()=>live)
    expect(ids?.has('auto')).toBe(true)
    expect(messages.map(protectedUploads(messages,ids))).toEqual([true,false])
    expect(snapshotEvents).not.toHaveBeenCalled()
  })
  it.each(['missing','limit','slow'])('轮次不可用时不跨工具调用保护旧上传 %s',async mode=>{
    const send=vi.fn<typeof fetch>(async()=>success())
    const live=session([start,event(latest),...Array(9000).fill({type:'other'})])
    if(mode==='slow') live.readEvents.mockImplementation(()=>new Promise(()=>{}))
    const log=vi.spyOn(console,'warn').mockImplementation(()=>{})
    try {
      await collect(adapter(send,CODEBUDDY,mode==='missing'?undefined:()=>live),[first,...shot(0),latest],'x'.repeat(6300000))
      expect(send).toHaveBeenCalledOnce()
      const body=String(send.mock.calls[0][1]?.body)
      expect(body).toContain(url)
      expect(body.match(/data:image/g)).toHaveLength(1)
      if(mode!=='missing') expect(log.mock.calls.flat().join(' ')).toContain(mode==='slow'?'250 ms':'8192')
    } finally { log.mockRestore() }
  })
  it('真实同轮跨工具调用时仍保护全部上传',async()=>{
    const send=vi.fn<typeof fetch>(async()=>success())
    const live=session([start,event(first),{type:'assistant/message'},event(latest)])
    await expect(collect(adapter(send,CODEBUDDY,()=>live),[first,...shot(0),latest],'x'.repeat(6300000)))
      .rejects.toMatchObject({code:'INVALID_REQUEST'})
    expect(send).not.toHaveBeenCalled()
  })
  it('消息投影丢失来源时，以会话原始事件确认注入图',async()=>{
    const projected={...user,id:'auto',content:[image('auto')]}
    const injected={...projected,source:{kind:'runtime-context'}}
    const live=session([start,event(latest),event(injected)])
    const send=vi.fn<typeof fetch>(async()=>success())
    await collect(adapter(send,CODEBUDDY,()=>live),[latest,projected],'x'.repeat(6500000))
    expect(send).toHaveBeenCalledOnce()
    expect(String(send.mock.calls[0][1]?.body)).toContain(url)
    const real=session([start,event(latest),event({...projected,source:{kind:'user'}})])
    await expect(collect(adapter(send,CODEBUDDY,()=>real),[latest,projected],'x'.repeat(6500000)))
      .rejects.toMatchObject({code:'INVALID_REQUEST'})
    expect(send).toHaveBeenCalledOnce()
  })
  it('缺来源的旧版图片不能被无依据地识别为自动注入',()=>{
    const unknown={...user,id:'unknown'}
    const protect=protectedUploads([first,unknown])
    expect([first,unknown].map(protect)).toEqual([true,true])
    const injected={...unknown,source:{kind:'runtime-context'}}
    expect(protectedUploads([first,injected])(injected)).toBe(false)
  })
  it.each(['long','slow','throw','short','snapshot'])('上一轮中断无回复，按真实起点恢复上传边界 %s',async mode=>{
    const events=[start,event(first),{type:'turn/end',data:{reason:'aborted'}},start,event(latest),...Array(9000).fill({type:'step/end'})]
    const live=session(events)
    const snapshotEvents=vi.fn((from:number,to:number)=>events.slice(from,to))
    const projection={...live,surface:{nodes:[1,4]},snapshotEvents}
    if(mode==='slow') live.readEvents.mockImplementation(()=>new Promise(()=>{}))
    if(mode==='throw') live.readEvents.mockRejectedValue(Error('private'))
    if(mode==='short') live.readEvents.mockResolvedValue([])
    if(mode==='snapshot') Reflect.deleteProperty(projection,'readEvents')
    const send=vi.fn<typeof fetch>(async()=>success())
    await collect(adapter(send,CODEBUDDY,()=>projection,()=>3),[first,latest],'x'.repeat(6300000))
    expect(send).toHaveBeenCalledOnce()
    const body=String(send.mock.calls[0][1]?.body)
    expect(body).toContain(url)
    expect(body.match(/data:image/g)).toHaveLength(1)
    if(mode==='long')expect(snapshotEvents).not.toHaveBeenCalled()
    else expect(snapshotEvents).toHaveBeenCalled()
  })
  it('稀疏轮次内两次上传均保护，不把消息序号间距当边界',async()=>{
    const live=session([start,event(first),...Array(9000).fill({type:'step/end'}),event(latest)])
    const current=()=>({...live,surface:{nodes:[1,9002]}})
    const ids=await currentTurnIds([first,latest],'s',current,undefined,()=>0)
    expect(ids).toEqual(new Set(['first','latest']))
    expect(live.readEvents.mock.calls.length).toBeLessThan(5)
  })
  it('轮次投影不可用时仍可通过短日志恢复真实边界',async()=>{
    const live={...session([start,event(first),{type:'turn/end'},start,event(latest)]),surface:{nodes:[1,4]}}
    const ids=await currentTurnIds([first,latest],'s',()=>live,undefined,()=>{throw Error('unavailable')})
    expect(ids).toEqual(new Set(['latest']))
    expect(live.readEvents).toHaveBeenCalledWith(0,5)
  })
  it.each(['start','anchor','short'])('投影与日志不一致时不使用部分轮次 %s',async mode=>{
    const live={...session([start,event(first),{type:'turn/end'},start,event(latest)]),
      surface:{nodes:mode==='anchor'?[1]:[1,4]},snapshotEvents:()=>[]}
    if(mode==='short') live.readEvents.mockResolvedValue([])
    const ids=await currentTurnIds([first,latest],'s',()=>live,undefined,()=>mode==='start'?0:3)
    expect(ids).toBeUndefined()
    const keep=protectedUploads([first,latest],ids)
    expect([first,latest].filter(keep)).toHaveLength(2)
  })
  it.each(['none','slow','limit'])('中断后无可核实的边界，不猜测分轮 %s',async mode=>{
    const live=session([start,event(first),{type:'turn/end'},start,event(latest),...Array(9000).fill({type:'step/end'})])
    if(mode==='slow') live.readEvents.mockImplementation(()=>new Promise(()=>{}))
    const send=vi.fn<typeof fetch>(async()=>success())
    await expect(collect(adapter(send,CODEBUDDY,mode==='none'?undefined:()=>live),[first,latest],'x'.repeat(6300000)))
      .rejects.toMatchObject({code:'INVALID_REQUEST',message:expect.stringMatching(/轮次/)})
    expect(send).not.toHaveBeenCalled()
  })
  it('优先核对同 ID 原始来源，显式 user 也可能是被改写的注入',async()=>{
    const projected={...latest,id:'projected',content:[image('auto')]}
    const original={...projected,source:{kind:'runtime-context'}}
    const live=session([start,event(latest),event(original)])
    const send=vi.fn<typeof fetch>(async()=>success())
    await collect(adapter(send,CODEBUDDY,()=>live),[latest,projected],'x'.repeat(6500000))
    expect(send).toHaveBeenCalledOnce()
    expect(String(send.mock.calls[0][1]?.body)).toContain(url)
  })
  it('来源不明的尾图不会挤掉上一组明确的真人上传',async()=>{
    const unknown={...user,id:'auto',content:[image('auto')]}
    const send=vi.fn<typeof fetch>(async()=>success())
    await expect(collect(adapter(send),[latest,answer,unknown],'x'.repeat(6500000)))
      .rejects.toMatchObject({code:'INVALID_REQUEST'})
    expect(send).not.toHaveBeenCalled()
  })
  it.each(['resolve','read','short','seq','snapshot'])('降级诊断包含原因和耗时，隐藏会话和异常原文 %s',async mode=>{
    const log=vi.spyOn(console,'warn').mockImplementation(()=>{})
    const id='private-session'
    const fail=()=>{throw Error('private-message')}
    const readEvents=mode==='snapshot'?undefined:mode==='read'?fail:async()=>[]
    try {
      const resolve=mode==='resolve'?fail:()=>({id,seq:mode==='seq'?NaN:2,readEvents,snapshotEvents:mode==='snapshot'?fail:undefined})
      expect(await currentTurnIds([latest],id,resolve)).toBeUndefined()
      const text=log.mock.calls.flat().join(' ')
      expect(text).toContain(mode)
      expect(text).toMatch(/耗时.*ms/)
      expect(text).not.toContain('private')
    } finally {log.mockRestore()}
  })
  it('无会话时连续两次上传均不可丢失',async()=>{
    const send=vi.fn<typeof fetch>(async()=>success())
    await expect(collect(adapter(send),[first,latest],'x'.repeat(6500000))).rejects.toMatchObject({code:'INVALID_REQUEST',message:expect.stringMatching(/8 MiB/)})
    expect(send).not.toHaveBeenCalled()
  })
  it('消息无 id、快照截断或读取期间会话变化时不信任轮次',async()=>{
    const messages=[first,answer,steer]
    const live=session([start,event(steer)])
    expect(await currentTurnIds([user,steer],'s',()=>live)).toBeUndefined()
    expect(live.readEvents).not.toHaveBeenCalled()
    expect(await currentTurnIds(messages,'s',()=>({...live,seq:3}))).toBeUndefined()
    const grown=[start,event(steer),{type:'title'}]
    const once={...live,readEvents:async(from:number,to:number)=>{once.seq=3;return grown.slice(from,to)}}
    expect(await currentTurnIds(messages,'s',()=>once)).toEqual(new Set(['steer']))
    const racing={...live,readEvents:async(from:number,to:number)=>{racing.seq++;return grown.slice(from,to)}}
    expect(await currentTurnIds(messages,'s',()=>racing)).toBeUndefined()
  })
  it('会话扫描总等待和页数有界，主动取消无需等待读取完成',async()=>{
    const stuck=()=>({id:'s',seq:1,readEvents:()=>new Promise(()=>{})})
    const controller=new AbortController()
    const pending=currentTurnIds([latest],'s',stuck,controller.signal)
    controller.abort()
    await expect(pending).rejects.toMatchObject({name:'AbortError'})
    expect(await currentTurnIds([latest],'s',stuck)).toBeUndefined()
    const live=session(Array(9000).fill({type:'step/end'}))
    expect(await currentTurnIds([latest],'s',()=>live)).toBeUndefined()
    expect(live.readEvents).toHaveBeenCalledTimes(64)
  },2000)
  it('纯文本、纯工具图和 WorkBuddy 均不查会话日志',async()=>{
    const resolve=vi.fn()
    const send=vi.fn<typeof fetch>(async()=>success())
    await collect(adapter(send,CODEBUDDY,resolve),[steer])
    await collect(adapter(send,CODEBUDDY,resolve),[steer,...shot(0)])
    await collect(adapter(send,WORKBUDDY,resolve),[latest])
    expect(resolve).not.toHaveBeenCalled()
  })
  it('413 重试仍保护尾随通知前的上传',async()=>{
    const send=vi.fn<typeof fetch>().mockResolvedValueOnce(sizeError()).mockResolvedValueOnce(success())
    await collect(adapter(send),[upload,...shot(0),...shot(1),notice('runtime-context')])
    expect(send).toHaveBeenCalledTimes(2)
    expect(String(send.mock.calls[1][1]?.body).includes(url)).toBe(true)
  })
})

describe('CodeBuddy 网络故障分类与有界读取',()=>{
  it.each([
    ['小请求',enhance(),0],
    ['普通传输故障',new TypeError('fetch failed',{cause:Error('ECONNREFUSED')}),1500000],
    ['无明确原因且不可缩小',streamReset(),1500000],
    ['明确的其他重置',new TypeError('fetch failed',{cause:Object.assign(Error('NGHTTP2_CANCEL'),{code:'ERR_HTTP2_STREAM_ERROR'})}),1500000],
  ] as const)('%s 交回宿主 TRANSPORT，不额外重发',async(_name,error,size)=>{
    const send=vi.fn<typeof fetch>().mockRejectedValueOnce(error).mockResolvedValueOnce(success())
    await expect(collect(adapter(send),[],'x'.repeat(size))).rejects.toMatchObject({code:'TRANSPORT'})
    expect(send).toHaveBeenCalledOnce()
  },8000)
  it('识别纯文案和嵌套错误码，主动取消优先',()=>{
    expect(buddyResetKind(enhance())).toBe('enhance')
    expect(buddyResetKind({cause:{cause:{code:'NGHTTP2_ENHANCE_YOUR_CALM'}}})).toBe('enhance')
    expect(buddyResetKind({name:'AbortError',cause:enhance()})).toBeUndefined()
    expect(buddyResetKind({code:'ERR_HTTP2_STREAM_ERROR',cause:{code:'NGHTTP2_REFUSED_STREAM'}})).toBeUndefined()
  })
  it('413 后流重置不得再获得一次重试',async()=>{
    const send=vi.fn<typeof fetch>().mockResolvedValueOnce(sizeError()).mockRejectedValueOnce(enhance()).mockResolvedValueOnce(success())
    await expect(collect(adapter(send),[...shot(0),...shot(1)])).rejects.toMatchObject({code:'UPSTREAM'})
    expect(send).toHaveBeenCalledTimes(2)
  })
  it('超过 4 KiB 后仍检查体积文案和额度，超出读取上限不盲目重发',async()=>{
    const inspect=(text:string)=>inspectBuddy413(new Response(text,{status:413}))
    expect((await inspect('x'.repeat(5000)+' Request too large')).retry).toBe(true)
    expect((await inspect('Request too large'+'x'.repeat(5000)+' quota exceeded')).retry).toBe(false)
    expect((await inspect('请求内容过大，积分不足')).retry).toBe(false)
    expect((await inspect('请求内容过大，配额不足')).retry).toBe(false)
    const over=await inspect('Request too large'+'x'.repeat(66000))
    expect(over.retry).toBe(false)
    expect((await over.response.text()).length).toBe(65536)
  })
  it.each([true,false])('已重试或 Retry-After 不等待 413 错误流，retried=%s',async retried=>{
    const cancel=vi.fn()
    const body=new ReadableStream({start(c){c.enqueue(new TextEncoder().encode('diagnostic detail'))},cancel})
    const response=new Response(body,{status:413,headers:retried?undefined:{'Retry-After':'30'}})
    const before=performance.now()
    const result=await inspectBuddy413(response,undefined,retried)
    expect(performance.now()-before).toBeLessThan(750)
    expect(result.retry).toBe(false)
    expect(result.response.status).toBe(413)
    expect(result.response.headers.get('Retry-After')).toBe(retried?null:'30')
    expect(await result.response.text()).toBe('diagnostic detail')
    expect(cancel).toHaveBeenCalledOnce()
  })
  it.each([true,false])('413 诊断读取恰好 4096 字节并取消剩余流 %s',async retried=>{
    const cancel=vi.fn()
    const body=new ReadableStream({start(c){c.enqueue(new Uint8Array(10000).fill(65))},cancel})
    const result=await inspectBuddy413(new Response(body,{status:413,headers:retried?undefined:{'Retry-After':'1'}}),undefined,retried)
    expect(await result.response.text()).toBe('A'.repeat(4096))
    expect(cancel).toHaveBeenCalledOnce()
  })
  it('诊断不在 UTF-8 截断处补替换符',async()=>{
    const result=await inspectBuddy413(new Response('图'.repeat(2000),{status:413}),undefined,true)
    expect(await result.response.text()).toBe('图'.repeat(1365))
  })
  it('413 未结束的响应不会卡住后续错误处理',async()=>{
    const cancel=vi.fn()
    const send=vi.fn<typeof fetch>(async()=>new Response(new ReadableStream({
      start(c){c.enqueue(new TextEncoder().encode('Request too large'))},cancel,
    }),{status:413}))
    await expect(collect(adapter(send),[...shot(0),...shot(1)])).rejects.toMatchObject({failure:{status:413}})
    expect(send).toHaveBeenCalledOnce()
    expect(cancel).toHaveBeenCalledOnce()
  },6000)
  it('等待 413 内容时主动取消',async()=>{
    const controller=new AbortController()
    const check=inspectBuddy413(new Response(new ReadableStream(),{status:413}),controller.signal)
    controller.abort()
    await expect(check).rejects.toMatchObject({name:'AbortError'})
  })
  it('整包刚好 8 MiB 时保留最后一张可选截图',()=>{
    const messages=[{role:'user',content:[0,1].map(i=>({type:'image_url',image_url:{url:i+'x'.repeat(250000)},[TOOL_IMAGE]:true}))}]
    const obj={messages,padding:''}
    obj.padding='x'.repeat(BUDDY_BODY_LIMIT-Buffer.byteLength(JSON.stringify(obj)))
    expect(Buffer.byteLength(fitBuddyBody(obj,messages,BUDDY_BODY_LIMIT))).toBe(BUDDY_BODY_LIMIT)
  })
  it('落在 200 KiB 余量内但未超硬上限时不提前丢整图',()=>{
    const project=(padding:number)=>{
      const messages=[{role:'user',content:Array.from({length:7},(_,i)=>({
        type:'image_url',image_url:{url:i+'x'.repeat(762199)},[TOOL_IMAGE]:true,
      }))}]
      const obj={messages,text:'x'.repeat(padding)}
      if (padding===2900000) expect(Buffer.byteLength(JSON.stringify(obj))).toBeLessThan(BUDDY_BODY_LIMIT)
      return JSON.parse(fitBuddyBody(obj,messages,BUDDY_BODY_LIMIT)).messages
    }
    const before=project(2900000)
    expect(JSON.stringify(before).match(/image_url":/g)).toHaveLength(7)
    expect(JSON.stringify(project(3100000)).match(/image_url":/g)).toHaveLength(6)
  })
})
