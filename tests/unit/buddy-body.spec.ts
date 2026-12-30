import type { Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { describe, expect, it, vi } from 'vitest'
import { BuddyAdapter, serializeMessages } from '../../src/buddy-adapter.js'
import { batchToolImages, BUDDY_BODY_LIMIT, fitBuddyBody, TOOL_IMAGE, OPTIONAL_UPLOAD, inspectBuddy413, buddyResetKind } from '../../src/buddy-body.js'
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
function adapter(fetchImpl: typeof fetch, product = CODEBUDDY) {
  return new BuddyAdapter({
    credentialRef:credentialRef('TEST_BUDDY_IMAGE_BUDGET'),
    resolveCredential:async()=>({access_token:'fake',refresh_token:'fake',
      expires_at:String(Date.now()+7200000),token_type:'Bearer',scope:'',domain:'copilot.tencent.com'}),
    refresh:async()=>{},
    fetchRemoteModels:async()=>[{id:model,name:model,supportsImages:true}],
    readImage:async (ref)=>({
      data:Buffer.alloc(800000,(ref as {attachmentId:string}).attachmentId==='upload'?7:8),mediaType:'image/png',
    }),
    fetchImpl, product,
  })
}
async function collect(a: BuddyAdapter, messages: object[], system = '', signal?: AbortSignal) {
  await a.resolveModel(a.providerInfo('buddy').id,model)
  const result = []
  for await (const item of a.stream({model, messages, system, signal} as never)) result.push(item)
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
    '请求内容过大','上传大小超限','request size exceeds limit','请求参数过大','larger than the maximum allowed size'])('413 体积拒绝 %s',async body=>{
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
  it('已完成的回复划分历史，当前轮多条上传均受保护',async()=>{
    const send=vi.fn<typeof fetch>(async()=>success())
    const messages=[{role:'user',content:[image('old')]},{role:'assistant',content:'已完成'},upload,notice('runtime-context'),user]
    await collect(adapter(send),messages,'x'.repeat(6100000))
    const body=String(send.mock.calls[0][1]?.body)
    expect(body.split(url).length-1).toBe(2)
    expect(body.match(/data:image\/png/g)).toHaveLength(2)
    await expect(collect(adapter(send),messages,'x'.repeat(7000000))).rejects.toThrow(/8 MiB/)
    expect(send).toHaveBeenCalledOnce()
  })
  it('完整回答后相同的文本只有人类来源才开启新一轮',async()=>{
    const send=vi.fn<typeof fetch>(async()=>success())
    const history=[upload,{role:'assistant',content:[{type:'text',text:'完成'}]}]
    const padding='x'.repeat(7500000)
    await expect(collect(adapter(send),[...history,notice('runtime-context')],padding)).rejects.toThrow(/8 MiB/)
    expect(send).not.toHaveBeenCalled()
    await collect(adapter(send),[...history,notice('user')],padding)
    expect(send).toHaveBeenCalledOnce()
    expect(String(send.mock.calls[0][1]?.body).includes(url)).toBe(false)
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
    const over=await inspect('Request too large'+'x'.repeat(66000))
    expect(over.retry).toBe(false)
    expect((await over.response.text()).length).toBe(65536)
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
  it('尚未超过硬上限时也为后续文本预留空间，按整张截图让位',()=>{
    const project=(padding:number)=>{
      const messages=[{role:'user',content:Array.from({length:7},(_,i)=>({
        type:'image_url',image_url:{url:i+'x'.repeat(762199)},[TOOL_IMAGE]:true,
      }))}]
      const obj={messages,text:'x'.repeat(padding)}
      if (padding===2900000) expect(Buffer.byteLength(JSON.stringify(obj))).toBeLessThan(BUDDY_BODY_LIMIT)
      return JSON.parse(fitBuddyBody(obj,messages,BUDDY_BODY_LIMIT)).messages
    }
    const before=project(2900000)
    expect(project(3100000)).toEqual(before)
    expect(JSON.stringify(before).match(/image_url":/g)).toHaveLength(6)
  })
})
