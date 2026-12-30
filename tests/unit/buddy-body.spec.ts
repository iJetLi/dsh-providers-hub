import type { Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { describe, expect, it, vi } from 'vitest'
import { BuddyAdapter, serializeMessages } from '../../src/buddy-adapter.js'
import { batchToolImages, BUDDY_BODY_LIMIT, fitBuddyBody } from '../../src/buddy-body.js'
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
    await expect(collect(adapter(send),[...shot(0),...shot(1)])).rejects.toMatchObject({failure:{status:413}})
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
