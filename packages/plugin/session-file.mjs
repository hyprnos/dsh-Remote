import { once } from 'node:events'
// DSH 的附件 id 恒带 sha256: 前缀（存储层按 /^sha256:[a-f0-9]{64}$/ 定位对象）；
// 旧客户端只发裸 hex，两种形态都归一化后再比对，避免「图片/文件不属于当前会话」。
const PREFIX='sha256:'
function normalizeId(value) {
  const text=String(value??'').trim()
  return /^(?:sha256:)?[a-f0-9]{64}$/.test(text) ? (text.startsWith(PREFIX)?text:PREFIX+text) : ''
}
export async function serveSessionFile(ctx, req, res, url) {
  const send = (status, code) => { res.writeHead(status, { 'content-type':'application/json', 'cache-control':'no-store' }); res.end(JSON.stringify({ok:false,code})) }
  if (!['GET','HEAD'].includes(req.method)) return send(405,'read-only')
  const sessionId=url.searchParams.get('sessionId'),id=normalizeId(url.searchParams.get('attachmentId'))
  if (!sessionId || sessionId.length>200 || !id || [...url.searchParams.keys()].some(k=>!['sessionId','attachmentId','token'].includes(k)) || url.searchParams.getAll('attachmentId').length!==1 || url.searchParams.getAll('sessionId').length!==1) return send(400,'invalid-reference')
  let controller,store
  try {controller=ctx.get?.('sessionController');store=ctx.get?.('attachments')}catch{return send(503,'files-unsupported')}
  const abort=new AbortController()
  if (!controller?.inspect || (!store?.readFileStream && !store?.readImage)) return send(503,'files-unsupported')
  const cancel=()=>abort.abort();res.once('close',cancel)
  try {
    const inspection=await controller.inspect(sessionId,abort.signal)
    let block
    for (const event of inspection?.events||[]) {
      if (!['user/message','assistant/message','tool/result'].includes(event.type)) continue
      const blocks=event.data?.message?.content||event.data?.content||[]
      if (!Array.isArray(blocks)) continue
      block=blocks.find(b=>(b?.type==='file'||b?.type==='image')&&normalizeId(b.attachment?.attachmentId)===id)
      if(block)break
    }
    const ref=block?.attachment
    if (!ref) return send(404,'file-not-in-session')
    if (!Number.isSafeInteger(ref.bytes)||ref.bytes<0) return send(502,'invalid-host-reference')
    // The store validates the canonical `sha256:<hex>` form, so a bare id from an
    // older client is rewritten before any read.
    const stored={...ref,attachmentId:id}
    // Inline images are attachment blocks without a name; derive a stable filename
    // from the media type so the system download keeps a usable extension.
    const ext={ 'image/png':'png','image/jpeg':'jpg','image/webp':'webp','image/gif':'gif' }[String(ref.mediaType||'').toLowerCase()]
    const fallbackName='image-'+id.slice(PREFIX.length, PREFIX.length+8)+(ext?'.'+ext:'')
    const rawName=typeof ref.name==='string'&&ref.name.trim()?ref.name:fallbackName
    const name=rawName.replace(/[\\/\r\n"\x00-\x1f]/g,'_').slice(0,200)||'download'
    const headers={'content-type':'application/octet-stream','content-length':String(ref.bytes),'content-disposition':"attachment; filename*=UTF-8''"+encodeURIComponent(name),'cache-control':'private, no-store','x-content-type-options':'nosniff'}
    if(req.method==='HEAD'){res.writeHead(200,headers);return res.end()}
    if (block.type==='image') {
      // 图片对象在 attachments/v1/objects/ 下，readFileStream 只服务 file 附件（需要合法 leaf 名），
      // 图片必须走 readImage：它按 sha256: 前缀校验摘要、媒体类型与尺寸后再返回字节。
      if (typeof store.readImage!=='function') return send(503,'files-unsupported')
      const read=await store.readImage(stored,abort.signal)
      const data=read?.data
      if (!(data instanceof Uint8Array)||data.byteLength!==ref.bytes) throw Error('size')
      res.writeHead(200,headers)
      res.end(Buffer.from(data.buffer,data.byteOffset,data.byteLength))
      return
    }
    const stream=store.readFileStream(stored,abort.signal)[Symbol.asyncIterator](),first=await stream.next()
    res.writeHead(200,headers)
    let bytes=0,next=first
    try { while(!next.done){abort.signal.throwIfAborted();const chunk=Buffer.from(next.value);bytes+=chunk.length;if(bytes>ref.bytes)throw Error('size');if(!res.write(chunk))await once(res,'drain',{signal:abort.signal});next=await stream.next()}if(bytes!==ref.bytes)throw Error('size');res.end() }
    finally{await stream.return?.()}
  } catch { if(res.headersSent)res.destroy();else if(!res.destroyed)send(502,'file-unavailable') }
  finally {res.off('close',cancel)}
}
