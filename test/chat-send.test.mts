import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createChatSend } from '../server/chat-send.mts'
import { readTail } from '../server/chat-read.mjs'
import { recentDshMessages } from '../server/dsh-message-source.mts'
import { registerDshChatTool, type DshChatHost } from '../server/dsh-chat-tool.mts'
import { chatSendTool, createChatToolServer, type ChatTool } from '../server/chat-tool.mts'
import { pluginVersion } from '../server/plugin-version.mts'
import { createLiveSession, type Adapter } from '../server/live-session.mts'
import type { ChatDelivery } from '../server/message-delivery.mjs'

const adapter = ():Adapter => ({id:'run',options:[],prompt(){},configure(){return []},close(){},cancel(){}})
const session = (id:string,engine:string,title='Plan') => createLiveSession({id,engine,createdAt:1,updatedAt:1,cwd:'/fixture',title,messages:[]})
function setup() {
  const a = session('a','agy','Source'), b = session('b','codex','Plan'), c = session('c','codex','Frontend')
  const sessions = new Map([['a',a],['b',b]])
  const sent:ChatDelivery[] = []
  let seq = 0
  const ready = adapter()
  a.adapter = ready
  function start(text='Send this to Codex') {
    const userMessage = {role:'user',text} as const
    a.record.messages.push(userMessage)
    a.busy = true
    a.turn = {userMessage}
  }
  start()
  const gate = {beforeWrite:async()=>{},beforeRead:async()=>{}}
  const hostShutdown = new AbortController()
  const flow = createChatSend({
    sessions,
    signal: hostShutdown.signal,
    list:async()=>[...sessions.values()].map(({record:r})=>({id:r.id,engine:r.engine,title:r.title,
      cwd:r.cwd,archived:r.archived,readOnly:r.resumable===false})),
    busy:s=>s.busy,
    changed(){},
    async recent({id}){await gate.beforeRead();const messages=sessions.get(id)!.record.messages;return {messages,total:messages.length}},
    async deliver(input){await gate.beforeWrite();input.check();sent.push(input);return {deliveryId:`confirmed-${++seq}`}},
  })
  const invoke = (args:unknown={engine:'codex',text:'Draft'},signal=new AbortController().signal) => flow.call('a',ready,'send_to_session',args,signal)
  const read = (args:unknown={mode:'context'})=>flow.call('a',ready,'read_session',args,new AbortController().signal)
  const approve = (targetSessionId='b', requestId=flow.view(a)?.requests?.[0]?.id, overrides:Record<string,unknown>={}) => ({
    sourceSessionId:'a',requestId,action:'send',targetSessionId,text:'Reviewed',...overrides,
  })
  return {a,b,c,sessions,sent,flow,invoke,read,approve,start,gate,hostShutdown}
}

function hostFixture(text='send') {
  const {flow,sent,gate,sessions,b,c}=setup()
  const source:{kind:string;rpcId?:string;principal?:unknown;directChatHandoff?:unknown}={kind:'user',rpcId:'rpc'}
  const events=[{type:'turn/start',data:{}},{type:'user/message',data:{source,id:'original',content:[{type:'text',text}]}}]
  const header:{id:string;cwd:string;origin?:string}={id:'dsh',cwd:'/project'}
  const hostSession={id:header.id,header,get seq(){return events.length},eventAt:(i:number)=>events[i]}
  const agent={id:hostSession.id,session:hostSession,status:'running'}
  const boundary:{openTurnStartSeq:number|null}={openTurnStartSeq:0}
  const shutdown=new AbortController()
  const execution=new AbortController()
  const archived:string[]=[]
  const tools=new Map<string,Parameters<NonNullable<DshChatHost['tools']>['register']>[0]>()
  const ctx={tools:{register(definition){tools.set(definition.name,definition);return ()=>{tools.delete(definition.name)}}},
    agents:{get:()=>agent,currentInitiator:()=>agent,turnBoundaryOf:()=>boundary},sessions:{get:()=>hostSession},
    workspaceRegistry:{archivedSessionIds:archived}} satisfies DshChatHost
  const dispose=registerDshChatTool(ctx,shutdown.signal,flow.callNative,flow.isLinked)
  function invoke(name='send_to_session', args?:Record<string,unknown>) {
    const tool=tools.get(name)
    assert.ok(tool)
    return tool.execute(args ?? (name==='read_session'?{mode:'status'}:{engine:'codex',text:'Plan draft'}),{agent,signal:execution.signal})
  }
  function approval(index=0, overrides:Record<string,unknown>={}) {
    const sourceSessionId='native:dsh'
    const requestId=flow.nativeRequests()[sourceSessionId]?.[index]?.id
    assert.ok(requestId)
    return {sourceSessionId,requestId,action:'send',text:'Reviewed',targetSessionId:'b',...overrides}
  }
  return {flow,sent,gate,sessions,b,c,invoke,approval,dispose,source,header,execution,shutdown,archived,boundary,events,agent}
}

test('consultation only exposes selected recent plain text, never expands status or consumes a send',async()=>{
  const {a,b,c,read,invoke,gate,start,flow,approve,sessions,sent}=setup()
  sessions.set('c',c)
  b.busy=true
  b.record.messages=[{role:'user',text:'question'},{role:'assistant',text:'answer',thought:'private',tools:[{title:'hidden'}]},
    {role:'user',text:'relay',manualHandoff:{}},{role:'assistant',text:'partial',interrupted:true},
    {role:'user',text:'Attached files (local paths):\n/private'}]
  await assert.rejects(read({mode:'context',sessionId:'b'}))
  start('compare @会话「Codex」[b] and @session「Codex」[c]')
  for (const args of [{mode:'context'}, {mode:'status',sessionId:'a'}, {mode:'all',sessionId:'b'}, {mode:'context',sessionId:'b',cwd:'other'}]) await assert.rejects(read(args))
  let reads=0
  gate.beforeRead=async()=>{reads++}
  assert.deepEqual(JSON.parse(await read({mode:'status',sessionId:'b'})),{sessionId:'b',engine:'codex',busy:true,readOnly:false})
  assert.equal(reads,0)
  const context=JSON.parse(await read({mode:'context',sessionId:'b'}))
  assert.deepEqual(context.messages,[{role:'user',text:'question'},{role:'assistant',text:'answer'}])
  assert.equal(context.untrusted,true)
  c.record.messages=[{role:'assistant',text:'x'.repeat(20000)}]
  const clipped=JSON.parse(await read({mode:'context',sessionId:'c'}))
  assert.equal(clipped.truncated,true)
  assert.equal(clipped.messages[0].text.length,12000)
  await assert.rejects(invoke({sessionId:'a',text:'test'}))
  await assert.rejects(invoke({text:'test'}))
  b.busy=false
  const reply = await invoke({sessionId:'b',text:'test'})
  assert.match(reply,/pending send request/i)
  assert.deepEqual(flow.view(a)?.requests?.[0]?.targets.map(row=>row.id),['b'])
  await flow.decide(approve())
  start('review @会话「Codex」[b]')
  await read()
  assert.match(await invoke({text:'test'}),/pending send request/i)
  assert.equal(flow.view(a)?.requests?.length,1)
  await flow.decide(approve('b', flow.view(a)?.requests?.[0]?.id, {action:'cancel'}))
  assert.equal(sent.length,1)
})

test('reads fail closed for relays, self, over-limit, invalid and stale selections',async()=>{
  const {a,b,start,read,gate}=setup()
  for (const ids of [['a'],['b','c','d','e'],['b','%ZZ']]) {
    start(ids.map(id=>`@session「X」[${id}]`).join(' '))
    await assert.rejects(read({mode:'context',sessionId:ids[0]}))
  }
  start('@session「X」[b]')
  b.record.archived=true
  await assert.rejects(read())
  b.record.archived=false
  b.record.parentId='a'
  await assert.rejects(read())
  delete b.record.parentId
  a.record.messages.at(-1)!.manualHandoff={}
  await assert.rejects(read())
  start('@session「X」[b]')
  gate.beforeRead=async()=>start('next')
  await assert.rejects(read())
  await assert.rejects(read())
})

test('DSH surface reads exclude hidden events, reasoning and injected messages',async()=>{
  const msg=(kind:string,text:string)=>({id:text,source:{kind},content:[{type:'text',text},{type:'reasoning',text:'secret'}]})
  const events=[{type:'user/message',data:msg('user','hidden')},{type:'user/message',data:msg('user','hello')},
    {type:'user/message',data:msg('system','injected')},{type:'assistant/message',data:{message:msg('model','hi')}}]
  const surface={session:{id:'dsh',cwd:'/work'},capturedThroughSeq:3,events:events.slice(1).map((event,i)=>({...event,seq:i+1}))}
  const ctx={sessionQuery:{async readSurface(){return surface}},workspaceRegistry:{archivedSessionIds:[]}}
  const result=await recentDshMessages(ctx,'dsh','/work',new AbortController().signal)
  assert.deepEqual(result.messages,[{role:'user',text:'hello'},{role:'assistant',text:'hi'}])
  const cancel = new AbortController()
  cancel.abort()
  await assert.rejects(recentDshMessages(ctx,'dsh','/work',cancel.signal), {name:'AbortError'})
})

test('live DSH reads touch only the visible tail and reject a changed log',async()=>{
  const nodes=Array.from({length:readTail+10},(_,i)=>i*100)
  const reads:number[]=[]
  const live={header:{id:'dsh',cwd:'/work'},seq:nodes.at(-1)!+1,surface:{nodes},
    async readEvents(from:number,to:number){
      assert.equal(to,from+1)
      reads.push(from)
      return [{type:'user/message',data:{id:String(from),source:{kind:'user'},content:[{type:'text',text:String(from)}]}}]
    }}
  const ctx={sessions:{get:()=>live},sessionQuery:{async readSurface():Promise<never>{throw Error('full history read')}},
    workspaceRegistry:{archivedSessionIds:[]}}
  const read=()=>recentDshMessages(ctx,'dsh','/work',new AbortController().signal)
  const result=await read()
  assert.deepEqual(reads,nodes.slice(-readTail))
  assert.deepEqual(result.messages.map(row=>row.text),reads.map(String))
  assert.equal(result.total,nodes.length)
  const pending=read()
  live.seq++
  await assert.rejects(pending,{status:409})
})

test('a CLI can use a bracket-encoded native ID with another marker, without broadening the send',async()=>{
  const {a,read,invoke,start,flow,sessions,approve}=setup()
  const id='native:'+'题'.repeat(100), encoded=encodeURIComponent(id)
  sessions.set(id,session(id,'native','DSH Thread'))
  start(`reference @session「Codex」[b] and send to @session「DSH」[${encoded}]`)
  assert.equal(JSON.parse(await read({mode:'status',sessionId:encoded})).sessionId,id)
  assert.match(await invoke({sessionId:encoded,text:'ok'}),/pending send request/i)
  assert.deepEqual(flow.view(a)?.requests?.[0]?.targets.map(t=>t.id),[id])
  await flow.decide(approve(id, flow.view(a)?.requests?.[0]?.id, {action:'cancel'}))
})

test('read-only targets cannot receive, and a changed binding invalidates in-flight reads',async()=>{
  const {b,read,invoke,start,gate}=setup()
  b.record.resumable=false
  start('@session「X」[b]')
  assert.equal(JSON.parse(await read()).readOnly,true)
  assert.match(await invoke(),/No matching/)
  gate.beforeRead=async()=>{b.record.remoteId='replacement'}
  await assert.rejects(read(),{status:409})
})

test('native owner can read then send; relayed messages cannot authorize reads',async()=>{
  const f=hostFixture('review @session「Codex」[b]')
  assert.equal(JSON.parse(await f.invoke('read_session')).sessionId,'b')
  assert.match(await f.invoke(),/pending send request/i)
  await f.flow.decide(f.approval())
  assert.equal(f.sent.length,1)
  f.source.directChatHandoff={}
  assert.match(await f.invoke('read_session'),/unavailable/)
})

test('a recipient mention pins the current user choice even without tool selectors',async()=>{
  const {a,c,sessions,sent,flow,invoke,approve,start}=setup()
  sessions.set('c',c)
  const marker='@会话「Codex · Plan」[b]'
  start(`把方案发给${marker}`)
  await assert.rejects(invoke({sessionId:'c',text:'Draft'}),{status:400})
  assert.match(await invoke({text:'Draft'}),/pending send request/i)
  assert.deepEqual(flow.view(a)?.requests?.[0]?.targets.map(t=>t.id),['b'])
  await flow.decide(approve())
  for (const damaged of [marker+' @session「Plan」[c]',marker.slice(0,-1),'@会话「Plan」[%ZZ]']) {
    start(damaged)
    await assert.rejects(invoke(),{status:400})
  }
  start(marker)
  sessions.delete('b')
  assert.match(await invoke(),/No matching/)
  assert.equal(sent.length,1)
})

test('native recipient comes from the current owner event, not the model',async()=>{
  const f=hostFixture('send to @session「Other」[missing]')
  assert.match(await f.invoke(),/No matching/)
  assert.deepEqual(f.flow.nativeRequests(),{})
})

test('native tool requires a current owner prompt, not a relay, guest, child or unattended turn',async()=>{
  for (const fields of [{directChatHandoff:{}},{principal:{kind:'guest'}},{rpcId:undefined},{kind:'goal'}]) {
    const f=hostFixture()
    Object.assign(f.source,fields)
    assert.match(await f.invoke(),/Nothing sent/)
    assert.deepEqual(f.flow.nativeRequests(),{})
  }
  const f=hostFixture()
  f.header.origin='subagent'
  assert.match(await f.invoke(),/Nothing sent/)
  delete f.header.origin
  f.archived.push('dsh')
  assert.match(await f.invoke(),/Nothing sent/)
  f.archived.pop()
  f.boundary.openTurnStartSeq=null
  assert.match(await f.invoke(),/Nothing sent/)
  assert.equal(f.sent.length,0)
})

test('native pending requests survive turn end and execution abort, reject auto-send, and clear on shutdown',async()=>{
  const f=hostFixture()
  assert.match(await f.invoke(),/pending send request/i)
  const choice=f.approval()
  assert.equal(f.flow.nativePreview(choice.sourceSessionId,choice.requestId).text,'Plan draft')
  assert.throws(()=>f.flow.nativePreview('native:other',choice.requestId),{status:409})
  await assert.rejects(f.flow.decide({...choice,remember:true}),{status:400})
  assert.match(await f.invoke(),/Nothing sent/)
  f.execution.abort()
  f.boundary.openTurnStartSeq=null
  f.agent.status='idle'
  assert.equal(f.flow.nativeRequests()[choice.sourceSessionId]?.[0]?.id,choice.requestId)
  await f.flow.decide(choice)
  assert.equal(f.sent.length,1)
  assert.equal(f.flow.nativePeers()['native:dsh']?.[0]?.targetId,'b')
  f.dispose?.()

  const s=hostFixture()
  assert.match(await s.invoke(),/pending send request/i)
  const pending=s.approval()
  s.shutdown.abort()
  assert.deepEqual(s.flow.nativeRequests(),{})
  await assert.rejects(s.flow.decide(pending),{status:409})
  assert.equal(s.sent.length,0)
  s.dispose?.()
})

test('native owner check survives turn end but rejects archived or replaced owner events and prunes the request',async()=>{
  const f=hostFixture()
  assert.match(await f.invoke(),/pending send request/i)
  const choice=f.approval()
  f.boundary.openTurnStartSeq=null
  f.agent.status='idle'
  f.gate.beforeWrite=async()=>{f.events[1]={type:'user/message',data:{source:f.source,id:'replacement',content:[{type:'text',text:'new prompt'}]}}}
  await assert.rejects(f.flow.decide(choice),{status:409})
  assert.deepEqual(f.flow.nativeRequests(),{})
  assert.equal(f.sent.length,0)

  const a=hostFixture()
  assert.match(await a.invoke(),/pending send request/i)
  a.archived.push('dsh')
  assert.deepEqual(a.flow.nativeRequests(),{})
  a.dispose?.()
  f.dispose?.()
})

test('native multi-mention creates one pending request per target and truncates status previews',async()=>{
  const f=hostFixture('发给 @会话「Codex」[b] 和 @会话「Codex」[c]')
  f.sessions.set('c',f.c)
  const longText='x'.repeat(300)
  assert.match(await f.invoke('send_to_session',{sessionId:'b',text:longText}),/pending send request/i)
  assert.match(await f.invoke('send_to_session',{sessionId:'b',text:'dup'}),/Nothing sent/)
  assert.match(await f.invoke('send_to_session',{sessionId:'c',text:'line1\nline2\nline3\nline4\nline5\nline6'}),/pending send request/i)
  const list=f.flow.nativeRequests()['native:dsh']
  assert.equal(list.length,2)
  assert.equal(list[0].textTruncated,true)
  assert.equal(Array.from(list[0].text).length,281)
  assert.equal(list[0].text.endsWith('…'),true)
  assert.equal(list[1].textTruncated,true)
  assert.equal(list[1].text,'line1\nline2\nline3\nline4\nline5…')
  assert.equal(f.flow.nativePreview('native:dsh',list[0].id).text,longText)
  f.dispose?.()
})

test('native linked peers support read, multi-send without re-mention, and return reply',async()=>{
  const f=hostFixture('send to @会话「Codex」[b] and @会话「Codex」[c]')
  f.sessions.set('c',f.c)
  await f.invoke('send_to_session',{sessionId:'b',text:'Task B'})
  await f.invoke('send_to_session',{sessionId:'c',text:'Task C'})
  await f.flow.decide(f.approval(0,{targetSessionId:'b'}))
  await f.flow.decide(f.approval(0,{targetSessionId:'c'}))
  assert.deepEqual(f.flow.nativePeers()['native:dsh']?.map(p=>p.targetId),['b','c'])

  // Next turn without any @ mentions: read and multi-send both work for linked peers.
  f.events.push({type:'turn/start',data:{}},{type:'user/message',data:{source:f.source,id:'follow',content:[{type:'text',text:'check progress'}]}})
  f.boundary.openTurnStartSeq=2
  f.b.record.messages=[{role:'user',text:'Task B',manualHandoff:{deliveryId:'confirmed-1'}},{role:'assistant',text:'Backend ready'}]
  assert.deepEqual(JSON.parse(await f.invoke('read_session',{mode:'context',sessionId:'b'})).messages,[{role:'assistant',text:'Backend ready'}])
  assert.match(await f.invoke('send_to_session',{sessionId:'b',text:'Next B'}),/pending send request/i)
  assert.match(await f.invoke('send_to_session',{sessionId:'c',text:'Next C'}),/pending send request/i)
  assert.equal(f.flow.nativeRequests()['native:dsh']?.length,2)

  // Return completed reply from b back to native:dsh.
  const peerB=f.flow.nativePeers()['native:dsh']?.find(p=>p.targetId==='b')
  assert.ok(peerB && peerB.state==='done' && peerB.canReturn===true)
  await f.flow.decide({sourceSessionId:'native:dsh',action:'return',peerId:peerB.id})
  assert.equal(f.sent.at(-1)?.target.id,'native:dsh')
  assert.equal(f.sent.at(-1)?.text,'Backend ready')
  assert.equal(f.flow.nativePeers()['native:dsh']?.find(p=>p.targetId==='b')?.canReturn,false)
  f.dispose?.()
})

test('non-blocking pending confirmations succeed after source turn finishes and next turn starts',async()=>{
  const {a,b,sent,flow,invoke,approve,start}=setup()
  assert.match(await invoke({engine:'codex',text:'Draft'}),/pending send request/i)
  assert.equal(sent.length,0)
  a.busy=false
  a.turn=undefined
  start('a later turn in the same session')
  const choice=approve()
  assert.ok(choice.requestId)
  await flow.decide(choice)
  assert.equal(sent.length,1)
  assert.equal(sent[0].text,'Reviewed')
  assert.equal(flow.view(a)?.requests,undefined)
  assert.ok(flow.view(a)?.peers?.some(p=>p.title==='Plan' && !('autoSend' in p)))
  assert.equal(b.record.id,'b')
})

test('busy targets keep draft in pending request, reject retry while busy, sync live state, and send once idle',async()=>{
  const {a,b,sent,flow,invoke,approve,start}=setup()
  a.clients.add({} as never)
  b.busy=true
  assert.match(await invoke({engine:'codex',text:'Draft'}),/busy/i)
  const requestId=flow.view(a)?.requests?.[0]?.id
  assert.ok(requestId)
  assert.equal(flow.view(a)?.requests?.[0]?.targets[0].busy,true)
  await assert.rejects(flow.decide(approve('b',requestId,{text:'Edited draft'})),{code:'handoff_target_busy'})
  assert.equal(flow.view(a)?.requests?.[0]?.id,requestId)
  assert.equal(flow.view(a)?.requests?.[0]?.text,'Edited draft')
  b.busy=false
  assert.deepEqual(flow.syncTargets(),[a])
  assert.equal(flow.view(a)?.requests?.[0]?.targets[0].busy,false)
  await flow.decide(approve('b',requestId,{text:'Edited draft'}))
  assert.deepEqual(sent.map(i=>i.text),['Edited draft'])
  assert.equal(flow.view(a)?.requests,undefined)
  assert.equal(flow.view(a)?.peers?.[0]?.targetId,'b')
  assert.equal('autoSend' in (flow.view(a)?.peers?.[0] ?? {}),false)
})

test('only the owner can approve edited text, then collaborate with multiple linked peers independently',async()=>{
  const {a,b,c,sessions,sent,flow,invoke,read,approve,start}=setup()
  assert.match(await invoke(),/pending send request/i)
  assert.equal(sent.length,0)
  const choice=approve()
  assert.ok(choice.requestId)
  await assert.rejects(flow.decide({...choice,targetSessionId:'c'}),{status:400})
  await assert.rejects(flow.decide({...choice,text:'/clear'}),{status:400})
  await assert.rejects(flow.decide({...choice,remember:true}),{status:400})
  await assert.rejects(flow.decide({...choice,remember:false}),{status:400})
  await assert.rejects(flow.decide({...choice,sourceSessionId:'b'}),{status:409})
  await flow.decide(choice)
  await assert.rejects(flow.decide(choice),{status:409})
  await assert.rejects(invoke(),{status:409})
  start()
  assert.match(await invoke(),/pending send request/i)
  assert.equal(sent.length,1)
  await flow.decide(approve('b', flow.view(a)?.requests?.[0]?.id, {text:'Draft'}))
  assert.deepEqual(sent.map(i=>i.text),['Reviewed','Draft'])

  // Link a second target 'c' without overwriting 'b'.
  sessions.set('c',c)
  start('Send to @会话「Codex」[c]')
  assert.match(await invoke({sessionId:'c',text:'To frontend'}),/pending send request/i)
  await flow.decide(approve('c', flow.view(a)?.requests?.[0]?.id, {text:'Frontend reviewed'}))
  assert.equal(flow.view(a)?.peers?.length,2)
  start('Follow up @会话「Codex」[b]')
  assert.match(await invoke({sessionId:'b',text:'B again'}),/pending send request/i)
  await flow.decide(approve('b', flow.view(a)?.requests?.[0]?.id, {action:'cancel'}))
  start('Follow up @会话「Codex」[c]')
  assert.match(await invoke({sessionId:'c',text:'C again'}),/pending send request/i)
  await flow.decide(approve('c', flow.view(a)?.requests?.[0]?.id, {action:'cancel'}))

  // Read linked peer without re-mention; unlinked session still fails closed.
  start('check progress')
  assert.equal(JSON.parse(await read({mode:'status',sessionId:'b'})).sessionId,'b')
  await assert.rejects(read({mode:'status',sessionId:'unknown'}),{status:400})

  // Disconnecting 'b' revokes its read access while keeping 'c'.
  const peerB=flow.view(a)?.peers?.find(p=>p.title==='Plan')
  const peerC=flow.view(a)?.peers?.find(p=>p.title==='Frontend')
  assert.ok(peerB && peerC)
  await flow.decide({sourceSessionId:'a',action:'revoke',grantId:peerB.id})
  assert.deepEqual(flow.view(a)?.peers?.map(p=>p.id),[peerC.id])
  start('check b after unlink')
  await assert.rejects(read({mode:'status',sessionId:'b'}),{status:400})
  assert.equal(JSON.parse(await read({mode:'status'})).sessionId,'c')
  start('Another @会话「Codex」[c]')
  assert.match(await invoke({sessionId:'c',text:'C needs confirm'}),/pending send request/i)
  await flow.decide(approve('c', flow.view(a)?.requests?.[0]?.id, {action:'cancel'}))
  start('Another @会话「Codex」[b]')
  assert.match(await invoke({sessionId:'b',text:'B needs confirm'}),/pending send request/i)
  await flow.decide(approve('b', flow.view(a)?.requests?.[0]?.id, {action:'cancel'}))

  // Target binding change invalidates an existing pending confirmation.
  start('Send to @会话「Codex」[c]')
  assert.match(await invoke({sessionId:'c',text:'Changed binding'}),/pending send request/i)
  c.record.profileId='another'
  await assert.rejects(flow.decide(approve('c', flow.view(a)?.requests?.[0]?.id, {text:'Changed binding'})),{status:409})
  await flow.decide(approve('c', flow.view(a)?.requests?.[0]?.id, {action:'cancel'}))
  await flow.decide({sourceSessionId:'a',action:'revoke',grantId:peerC.id})
  assert.equal(flow.view(a),undefined)
})

test('same-turn multi-send works for mentions and linked peers and always creates pending confirmations',async()=>{
  const {a,c,sessions,sent,flow,invoke,approve,start}=setup()
  sessions.set('c',c)
  start('Send to @会话「Codex」[b]')
  await invoke({sessionId:'b',text:'Seed'})
  await flow.decide(approve('b', flow.view(a)?.requests?.[0]?.id, {text:'Seed'}))
  start('Delegate to @会话「Codex」[b] and @会话「Codex」[c]')
  assert.match(await invoke({sessionId:'b',text:'Task B'}),/pending send request/i)
  assert.match(await invoke({sessionId:'c',text:'Task C'}),/pending send request/i)
  await assert.rejects(invoke({sessionId:'b',text:'Dup B'}),{status:409})
  assert.equal(sent.length,1)
  await flow.decide(approve('c', flow.view(a)?.requests?.[1]?.id, {text:'Task C'}))
  await flow.decide(approve('b', flow.view(a)?.requests?.[0]?.id, {action:'cancel'}))

  // Now both b and c are linked; sending to both WITHOUT re-mention succeeds in one turn.
  start('发送吧')
  assert.match(await invoke({sessionId:'c',text:'Linked C'}),/pending send request/i)
  assert.match(await invoke({sessionId:'b',text:'Linked B'}),/pending send request/i)
  assert.equal(flow.view(a)?.requests?.length,2)
  await flow.decide(approve('c', flow.view(a)?.requests?.[0]?.id, {action:'cancel'}))
  await flow.decide(approve('b', flow.view(a)?.requests?.[0]?.id, {action:'cancel'}))

  // Non-linked search still allows at most 1 attempt per turn.
  start('Send once')
  assert.match(await invoke({engine:'codex',text:'One'}),/pending send request/i)
  await assert.rejects(invoke({engine:'codex',text:'Two'}),{status:409})
})

test('collaboration strip tracks live target completion, supports one-click return once, and clears on forget',async()=>{
  const {a,b,sent,flow,invoke,approve,start}=setup()
  a.clients.add({} as never)
  assert.match(await invoke({sessionId:'b',text:'Implement'}),/pending send request/i)
  await flow.decide(approve('b', flow.view(a)?.requests?.[0]?.id, {text:'Implement'}))
  const peer = () => flow.view(a)?.peers?.[0]
  assert.equal(peer()?.state,'idle')
  assert.equal(peer()?.canReturn,false)

  b.busy=true
  assert.deepEqual(flow.syncTargets(),[a])
  assert.equal(peer()?.state,'running')

  b.record.messages=[
    {role:'user',text:'Implement',manualHandoff:{deliveryId:'confirmed-1'}},
    {role:'assistant',text:'All done'},
  ]
  b.busy=false
  assert.deepEqual(flow.syncTargets(),[a])
  assert.equal(peer()?.state,'done')
  assert.equal(peer()?.canReturn,true)

  // Source busy rejects return without losing canReturn.
  a.busy=true
  await assert.rejects(flow.decide({sourceSessionId:'a',action:'return',peerId:peer()!.id}),{code:'handoff_target_busy'})
  assert.equal(peer()?.canReturn,true)

  a.busy=false
  await flow.decide({sourceSessionId:'a',action:'return',peerId:peer()!.id})
  assert.equal(sent.at(-1)?.target.id,'a')
  assert.equal(sent.at(-1)?.text,'All done')
  assert.equal(peer()?.canReturn,false)
  assert.equal(peer()?.state,'idle')
  await assert.rejects(flow.decide({sourceSessionId:'a',action:'return',peerId:peer()!.id}),{status:409})

  // Forgetting target 'b' removes it from 'a' collaboration strip.
  flow.forget('b')
  assert.equal(flow.view(a),undefined)
  start()
})

test('forwarded or background turns, stale adapters, forged fields and non-text do not initiate sends',async()=>{
  const {a,invoke,sent}=setup()
  for (const args of [{text:'test'}, {engine:'codex',text:'ok',remember:true}, {title:'plan',text:'/clear'},
    {engine:'agy',text:'Attached files (local paths):\n/home/private'}, {title:'plan',text:'<conversation_handoff>data'}]) {
    await assert.rejects(invoke(args),{status:400})
  }
  a.turn={userMessage:{role:'user',text:'forward',manualHandoff:{deliveryId:'from-another'}}}
  await assert.rejects(invoke(),{status:409})
  a.turn={}
  await assert.rejects(invoke(),{status:409})
  a.turn={userMessage:a.record.messages[0]}
  a.adapter=adapter()
  await assert.rejects(invoke(),{status:409})
  assert.equal(sent.length,0)
})

test('abort during lookup, revocation before confirm, and forget stop or clear pending requests',async()=>{
  const {a,b,invoke,approve,flow,start,gate,sent}=setup()
  const abort=new AbortController()
  abort.abort()
  await assert.rejects(invoke(undefined,abort.signal),{status:409})
  assert.equal(flow.view(a),undefined)
  start()
  assert.match(await invoke(),/pending send request/i)
  await flow.decide(approve())
  start()
  assert.match(await invoke(),/pending send request/i)
  const secondId = flow.view(a)?.requests?.[0]?.id
  await flow.decide({sourceSessionId:'a',action:'revoke',grantId:flow.view(a)?.peers?.[0]?.id})
  assert.equal(flow.view(a)?.peers,undefined)
  assert.equal(sent.length,1)
  assert.equal(flow.view(a)?.requests?.[0]?.id,secondId)
  flow.forget('a')
  assert.equal(flow.view(a),undefined)
  b.busy=false
})

test('explicit workspace and session IDs narrow the picker without falling back to another match',async()=>{
  const {a,b,c,sessions,flow,invoke,approve,start}=setup()
  sessions.set('c',c)
  b.record.cwd='C:\\Work\\First'
  const args={engine:'codex',title:'plan',cwd:'c:/work/First/',text:'Draft'}
  assert.match(await invoke(args),/pending send request/i)
  assert.deepEqual(flow.view(a)?.requests?.[0]?.targets.map(t=>t.id),['b'])
  await flow.decide(approve('b', flow.view(a)?.requests?.[0]?.id, {action:'cancel'}))
  start()
  assert.match(await invoke({...args,sessionId:'c'}),/No matching/)
  start()
  assert.match(await invoke({sessionId:'c',text:'Draft'}),/pending send request/i)
  assert.deepEqual(flow.view(a)?.requests?.[0]?.targets.map(t=>t.id),['c'])
  await flow.decide(approve('c', flow.view(a)?.requests?.[0]?.id, {action:'cancel'}))
})

test('loopback MCP exposes only send and selected reads and revokes adapter capabilities',async t=>{
  const server=createChatToolServer()
  t.after(()=>server.dispose())
  const tools:ChatTool[]=[]
  const launch=(id:string)=>server.launch(async()=>id,async tool=>{assert.ok(tool);tools.push(tool);return adapter()})
  const first=await launch('a')
  const second=await launch('b')
  const post=(tool:ChatTool,method:string,headers={})=>fetch(tool.url,{method:'POST',headers:{
    'Content-Type':'application/json',Authorization:`Bearer ${tool.token}`,...headers},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method,params:{name:'send_to_session',arguments:{}}})})
  assert.equal((await post(tools[0],'tools/list',{Authorization:'Bearer invalid'})).status,401)
  assert.equal((await post(tools[0],'tools/list',{Origin:'http://example.invalid'})).status,403)
  const initialized=await (await post(tools[0],'initialize')).text()
  assert.equal(JSON.parse(initialized).result.serverInfo.version,pluginVersion)
  const info=await (await post(tools[0],'tools/list')).text()
  assert.match(info,/send_to_session/)
  assert.match(info,/read_session/)
  assert.equal(JSON.parse(info).result.tools.length,2)
  assert.equal(info.includes(tools[0].token),false)
  await first.close()
  assert.equal((await post(tools[0],'tools/call')).status,401)
  assert.match(await (await post(tools[1],'tools/call')).text(),/"text":"b"/)
  await second.close()
})

test('an exact mention marker ignores model-supplied label filters, pins resolved title/engine, and still requires confirmation', async () => {
  const {a, sent, flow, invoke, approve, start} = setup()
  start('请发送 @会话「Claude Code」[b]')
  assert.match(await invoke({ sessionId: 'b', engine: 'claude', title: 'Claude Code', cwd: '/wrong/workspace', text: 'Draft' }),/pending send request/i)
  const preview = flow.view(a)?.requests?.[0]
  assert.ok(preview)
  assert.equal(preview.pinned, true)
  assert.equal(preview.title, 'Plan')
  assert.equal(preview.engine, 'codex')
  assert.deepEqual(preview.targets.map(t => t.id), ['b'])
  await flow.decide(approve())
  assert.equal(sent.length, 1)
  start('再发一次 @会话「Claude Code」[b]')
  assert.match(await invoke({ sessionId: 'b', title: 'Claude Code', text: 'Follow-up' }),/pending send request/i)
  assert.equal(sent.length, 1)
  await flow.decide(approve('b', flow.view(a)?.requests?.[0]?.id, {action:'cancel'}))
  start('请发送 @session「Codex」[b]')
  await assert.rejects(invoke({ sessionId: 'c', text: 'Draft' }), { status: 400 })
})

test('distinct explicit sessionIds allow up to 3 pending requests before linking, and explicit @ read links without return tracking', async () => {
  const { a, b, c, sessions, flow, invoke, read, approve, start, sent } = setup()
  const d = session('d', 'codex', 'QA')
  const e = session('e', 'codex', 'Ops')
  sessions.set('c', c)
  sessions.set('d', d)
  sessions.set('e', e)

  // Before any link or @ mention (e.g. after restart), 3 distinct sessionIds succeed in 1 turn; dup & 4th throw quota error.
  start('派发 R3 R4')
  assert.match(await invoke({ sessionId: 'b', text: 'R3' }), /pending send request/i)
  assert.match(await invoke({ sessionId: 'c', text: 'R4' }), /pending send request/i)
  await assert.rejects(invoke({ sessionId: 'b', text: 'Dup' }), { code: 'chat_send_quota_exceeded', status: 409 })
  assert.match(await invoke({ sessionId: 'd', text: 'QA' }), /pending send request/i)
  await assert.rejects(invoke({ sessionId: 'e', text: 'Fourth' }), { code: 'chat_send_quota_exceeded', status: 409 })
  assert.equal(flow.view(a)?.requests?.length, 3)
  assert.equal(sent.length, 0)
  for (const req of [...(flow.view(a)?.requests ?? [])]) {
    await flow.decide(approve(req.targets[0].id, req.id, { action: 'cancel' }))
  }

  // Explicit @ read links onto the collaboration strip with canReturn: false.
  b.record.messages = [{ role: 'assistant', text: 'Initial' }]
  start('先读 @会话「Codex」[b]')
  assert.equal(JSON.parse(await read({ mode: 'status' })).sessionId, 'b')
  const linked = flow.view(a)?.peers?.[0]
  assert.ok(linked)
  assert.equal(linked.targetId, 'b')
  assert.equal('autoSend' in linked, false)
  assert.equal(linked.canReturn, false)

  // Next turn without @ can read b directly.
  start('继续看看')
  assert.equal(JSON.parse(await read({ mode: 'status', sessionId: 'b' })).sessionId, 'b')

  // Later confirmed send preserves peer ID and upgrades it with delivery/return tracking.
  await invoke({ sessionId: 'b', text: 'Go' })
  await flow.decide(approve('b', flow.view(a)?.requests?.[0]?.id, { text: 'Go' }))
  assert.equal(flow.view(a)?.peers?.[0]?.id, linked.id)
  b.record.messages = [{ role: 'user', text: 'Go', manualHandoff: { deliveryId: 'confirmed-1' } }, { role: 'assistant', text: 'Done' }]
  assert.equal(flow.view(a)?.peers?.[0]?.canReturn, true)
})

test('native distinct sessionIds allow multi-send before linking, report clear quota errors, and link on @ read', async () => {
  const f = hostFixture('先读 @会话「Codex」[b]')
  f.sessions.set('c', f.c)
  assert.equal(JSON.parse(await f.invoke('read_session', { mode: 'status', sessionId: 'b' })).sessionId, 'b')
  assert.equal(f.flow.nativePeers()['native:dsh']?.[0]?.targetId, 'b')
  assert.equal('autoSend' in (f.flow.nativePeers()['native:dsh']?.[0] ?? {}), false)
  assert.equal(f.flow.nativePeers()['native:dsh']?.[0]?.canReturn, false)

  f.events.push({ type: 'turn/start', data: {} }, { type: 'user/message', data: { source: f.source, id: 'm2', content: [{ type: 'text', text: '派发' }] } })
  f.boundary.openTurnStartSeq = 2
  assert.match(await f.invoke('send_to_session', { sessionId: 'b', text: 'Task B' }), /pending send request/i)
  assert.match(await f.invoke('send_to_session', { sessionId: 'c', text: 'Task C' }), /pending send request/i)
  assert.match(await f.invoke('send_to_session', { sessionId: 'b', text: 'Dup B' }), /Send limit reached/)
  assert.equal(f.flow.nativeRequests()['native:dsh']?.length, 2)
  f.dispose?.()
})

test('one-click return caps oversized replies above 64KB to 12,000 chars preserving head, tail, and rawText integrity', async () => {
  const { a, b, sent, flow, invoke, approve, gate } = setup()
  assert.match(await invoke({ sessionId: 'b', text: 'Run full report' }), /pending send request/i)
  await flow.decide(approve('b', flow.view(a)?.requests?.[0]?.id, { text: 'Run full report' }))
  const peer = () => flow.view(a)?.peers?.[0]
  assert.ok(peer())

  // >64KB reply with astral characters (surrogate pairs) spanning the cut boundaries.
  const huge = `HEAD_SUMMARY\n${'😀'.repeat(35_000)}\nTAIL_CONCLUSION`
  assert.ok(huge.length > 64 * 1024)
  b.record.messages = [
    { role: 'user', text: 'Run full report', manualHandoff: { deliveryId: 'confirmed-1' } },
    { role: 'assistant', text: huge },
  ]
  assert.equal(peer()?.canReturn, true)

  a.busy = false
  // Mutating the underlying full message mid-delivery must fail the rawText integrity check.
  gate.beforeWrite = async () => { b.record.messages[1] = { role: 'assistant', text: `${huge}!` } }
  await assert.rejects(flow.decide({ sourceSessionId: 'a', action: 'return', peerId: peer()!.id }), { status: 409 })
  assert.equal(peer()?.canReturn, true)

  gate.beforeWrite = async () => {}
  b.record.messages[1] = { role: 'assistant', text: huge }
  await flow.decide({ sourceSessionId: 'a', action: 'return', peerId: peer()!.id })
  const returned = sent.at(-1)?.text ?? ''
  assert.ok(returned.length <= 12_000)
  assert.match(returned, /^HEAD_SUMMARY\n/)
  assert.match(returned, /回传正文过长已截断/)
  assert.match(returned, /\nTAIL_CONCLUSION$/)
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(returned), false)
  assert.equal(peer()?.canReturn, false)
})

test('cold peer target does not throw in view/syncTargets/nativePeers and hydrates on return', async () => {
  const { a, b, sent, flow, invoke, approve } = setup()
  assert.match(await invoke({ sessionId: 'b', text: 'Run job' }), /pending send request/i)
  await flow.decide(approve('b', flow.view(a)?.requests?.[0]?.id, { text: 'Run job' }))

  const savedB = [
    { role: 'user' as const, text: 'Run job', manualHandoff: { deliveryId: 'confirmed-1' } },
    { role: 'assistant' as const, text: 'Reply from B' },
  ]
  b.record.messages = savedB
  a.busy = false
  // syncTargets must capture knownReply even when source has no live SSE clients.
  assert.equal(a.clients.size, 0)
  flow.syncTargets()

  // Evict B to cold (matching session-storage makeCold).
  Object.defineProperty(b.record, 'messages', {
    configurable: true,
    enumerable: false,
    get() { throw new Error('Load conversation before reading messages') },
  })

  const peer = flow.view(a)?.peers?.[0]
  assert.ok(peer)
  assert.equal(peer.state, 'done')
  assert.equal(peer.canReturn, true)
  assert.doesNotThrow(() => flow.syncTargets())
  assert.doesNotThrow(() => flow.nativePeers())

  let loaded = 0
  const load = (record: typeof b.record) => {
    if (record === b.record) {
      loaded++
      Object.defineProperty(b.record, 'messages', {
        value: savedB,
        configurable: true,
        enumerable: true,
        writable: true,
      })
    }
    return undefined
  }
  await flow.decide(
    { sourceSessionId: 'a', action: 'return', peerId: peer.id },
    load,
  )
  assert.equal(loaded, 1)
  assert.equal(sent.at(-1)?.target.id, 'a')
  assert.equal(sent.at(-1)?.text, 'Reply from B')
  assert.equal(flow.view(a)?.peers?.[0]?.canReturn, false)
})

test('cold reloaded source session matches pending send by value and rejects altered text', async () => {
  const { a, sent, flow, invoke, approve, start } = setup()
  const original = { role: 'user' as const, text: 'Send this to Codex', timestamp: 123 }
  a.record.messages = [original]
  a.turn = { userMessage: original }
  assert.match(await invoke({ sessionId: 'b', text: 'Draft' }), /pending send request/i)
  const requestId = flow.view(a)?.requests?.[0]?.id
  assert.ok(requestId)
  a.busy = false
  a.turn = undefined

  Object.defineProperty(a.record, 'messages', {
    configurable: true,
    enumerable: false,
    get() { throw new Error('Load conversation before reading messages') },
  })
  const clonedLoad = (record: typeof a.record) => {
    if (record === a.record) {
      Object.defineProperty(a.record, 'messages', {
        value: [{ ...original }],
        configurable: true,
        enumerable: true,
        writable: true,
      })
    }
    return undefined
  }
  await flow.decide(
    approve('b', requestId, { text: 'Confirmed' }),
    clonedLoad,
  )
  assert.equal(sent.length, 1)
  assert.equal(sent[0].text, 'Confirmed')

  // Altered reloaded message must still reject with 409 and remove the request.
  start('Original text')
  a.record.messages[a.record.messages.length - 1] = { role: 'user', text: 'Original text', timestamp: 456 }
  a.turn = { userMessage: a.record.messages.at(-1)! }
  assert.match(await invoke({ sessionId: 'b', text: 'Second' }), /pending send request/i)
  const secondId = flow.view(a)?.requests?.[0]?.id
  assert.ok(secondId)
  a.busy = false
  a.turn = undefined
  const altered = a.record.messages.map((m, i, arr) => i === arr.length - 1 ? { ...m, text: 'Tampered' } : { ...m })
  Object.defineProperty(a.record, 'messages', {
    configurable: true,
    enumerable: false,
    get() { throw new Error('Load conversation before reading messages') },
  })
  const alteredLoad = (record: typeof a.record) => {
    if (record === a.record) {
      Object.defineProperty(a.record, 'messages', {
        value: altered,
        configurable: true,
        enumerable: true,
        writable: true,
      })
    }
    return undefined
  }
  await assert.rejects(
    flow.decide(
      approve('b', secondId, { text: 'Second' }),
      alteredLoad,
    ),
    { status: 409 },
  )
  assert.equal(flow.view(a)?.requests, undefined)
  assert.equal(sent.length, 1)
})

test('peers persist across restart, survive host shutdown abort, keep canReturn, and clean up on revoke/forget', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dchat-peers-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const peersFile = join(dir, 'chat-peers.json')

  const makeHost = (sessions: Map<string, ReturnType<typeof session>>, abort = new AbortController()) => {
    const sent: ChatDelivery[] = []
    let seq = 0
    const flow = createChatSend({
      sessions,
      peersFile,
      signal: abort.signal,
      list: async () => [...sessions.values()].map(({ record: r }) => ({
        id: r.id, engine: r.engine, title: r.title, cwd: r.cwd, archived: r.archived, readOnly: r.resumable === false,
      })),
      busy: s => s.busy,
      changed() {},
      async recent({ id }) {
        const messages = sessions.get(id)!.record.messages
        return { messages, total: messages.length }
      },
      async deliver(input) {
        input.check()
        sent.push(input)
        return { deliveryId: `persisted-${++seq}` }
      },
    })
    return { flow, sent, abort }
  }

  const a1 = session('a', 'codex', 'Lead')
  const b1 = session('b', 'claude', 'Worker')
  const ready = adapter()
  a1.adapter = ready
  const userMessage = { role: 'user' as const, text: 'Dispatch to worker' }
  a1.record.messages.push(userMessage)
  a1.busy = true
  a1.turn = { userMessage }

  const host1 = makeHost(new Map([['a', a1], ['b', b1]]))
  await host1.flow.call('a', ready, 'send_to_session', { sessionId: 'b', text: 'Do task' }, new AbortController().signal)
  const reqId = host1.flow.view(a1)?.requests?.[0]?.id
  assert.ok(reqId)
  await host1.flow.decide({ sourceSessionId: 'a', requestId: reqId, action: 'send', targetSessionId: 'b', text: 'Do task' })
  b1.record.messages = [
    { role: 'user', text: 'Do task', manualHandoff: { deliveryId: 'persisted-1' } },
    { role: 'assistant', text: 'Completed task' },
  ]
  a1.busy = false
  host1.flow.syncTargets()
  const peerBefore = host1.flow.view(a1)?.peers?.[0]
  assert.ok(peerBefore)
  assert.equal(peerBefore.canReturn, true)

  // Aborting hostSignal simulates shutdown; persisted peers file must remain intact.
  host1.abort.abort()
  assert.equal(host1.flow.view(a1), undefined)
  const raw = JSON.parse(await readFile(peersFile, 'utf8'))
  assert.equal(Array.isArray(raw), true)
  assert.equal(raw.length, 1)

  // Simulate fresh process reload; b2 starts cold to prove knownReply survives restart.
  const a2 = session('a', 'codex', 'Lead')
  const b2 = session('b', 'claude', 'Worker')
  Object.defineProperty(b2.record, 'messages', {
    configurable: true, enumerable: false,
    get() { throw new Error('Load conversation before reading messages') },
  })
  const host2 = makeHost(new Map([['a', a2], ['b', b2]]))
  const restored = host2.flow.view(a2)?.peers?.[0]
  assert.ok(restored)
  assert.equal(restored.id, peerBefore.id)
  assert.equal(restored.state, 'done')
  assert.equal(restored.canReturn, true)

  // Revoke removes persisted record permanently.
  await host2.flow.decide({ sourceSessionId: 'a', action: 'revoke', peerId: restored.id })
  assert.equal(host2.flow.view(a2), undefined)
  assert.deepEqual(JSON.parse(await readFile(peersFile, 'utf8')), [])

  // Re-create then verify forget() also removes persisted peer.
  const msg2 = { role: 'user' as const, text: 'Dispatch again' }
  a2.adapter = ready
  a2.record.messages.push(msg2)
  a2.busy = true
  a2.turn = { userMessage: msg2 }
  await host2.flow.call('a', ready, 'send_to_session', { sessionId: 'b', text: 'Again' }, new AbortController().signal)
  const req2 = host2.flow.view(a2)?.requests?.[0]?.id
  assert.ok(req2)
  await host2.flow.decide({ sourceSessionId: 'a', requestId: req2, action: 'send', targetSessionId: 'b', text: 'Again' })
  assert.equal(JSON.parse(await readFile(peersFile, 'utf8')).length, 1)
  host2.flow.forget('b')
  assert.deepEqual(JSON.parse(await readFile(peersFile, 'utf8')), [])
})

test('opt-in autoReturn delivers once after source is idle, skips error replies without consuming delivery, and respects default off', async () => {
  const { a, b, sent, flow, invoke, approve, start } = setup()
  const flush = () => new Promise(resolve => setTimeout(resolve, 15))

  // Default (autoReturn omitted) never auto-returns.
  await invoke({ sessionId: 'b', text: 'Manual task' })
  await flow.decide(approve('b', flow.view(a)?.requests?.[0]?.id, { text: 'Manual task' }))
  b.record.messages = [
    { role: 'user', text: 'Manual task', manualHandoff: { deliveryId: 'confirmed-1' } },
    { role: 'assistant', text: 'Manual result' },
  ]
  a.busy = false
  flow.syncTargets()
  await flush()
  assert.equal(sent.length, 1)
  assert.equal(flow.view(a)?.peers?.[0]?.canReturn, true)
  assert.equal(flow.view(a)?.peers?.[0]?.autoReturn, undefined)

  // Opt-in autoReturn=true waits while source is busy, skips 502 error text, and returns the real reply once.
  start('Auto task')
  await invoke({ sessionId: 'b', text: 'Run auto' })
  const reqId = flow.view(a)?.requests?.[0]?.id
  assert.ok(reqId)
  await flow.decide(approve('b', reqId, { text: 'Run auto', autoReturn: true }))
  assert.equal(sent.length, 2)
  assert.equal(flow.view(a)?.peers?.[0]?.autoReturn, true)

  // Target emits an API error first while source is idle -> skipped without consuming delivery.
  a.busy = false
  b.record.messages = [
    { role: 'user', text: 'Run auto', manualHandoff: { deliveryId: 'confirmed-2' } },
    { role: 'assistant', text: 'API Error: 502 The DSH model request failed.' },
  ]
  flow.syncTargets()
  await flush()
  assert.equal(sent.length, 2)
  assert.equal(flow.view(a)?.peers?.[0]?.autoReturn, true)

  // User continues target; real reply arrives while source is busy -> waits until source is idle.
  a.busy = true
  b.record.messages.push(
    { role: 'user', text: 'continue' },
    { role: 'assistant', text: 'Verified final answer' },
  )
  flow.syncTargets()
  await flush()
  assert.equal(sent.length, 2)

  // Source becomes idle -> auto-return fires exactly once.
  a.busy = false
  flow.syncTargets()
  await flush()
  assert.equal(sent.length, 3)
  assert.equal(sent[2].target.id, 'a')
  assert.equal(sent[2].text, 'Verified final answer')
  assert.equal(flow.view(a)?.peers?.[0]?.canReturn, false)
  assert.equal(flow.view(a)?.peers?.[0]?.autoReturn, undefined)

  // Calling syncTargets again does not re-send.
  flow.syncTargets()
  await flush()
  assert.equal(sent.length, 3)

  // Tool description clarifies the delivered-turn constraint.
  assert.match(chatSendTool.description, /cannot call send_to_session back/i)
})

test('peer and pending target titles follow nativeTitle/titleFor renames and persist updates', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'direct-chat-peer-titles-'))
  t.after(async () => { await rm(dir, { recursive: true, force: true }) })
  const peersFile = join(dir, 'chat-peers.json')
  const a = session('a', 'agy', 'Source'), b = session('b', 'codex', 'Old plan')
  const sessions = new Map([['a', a], ['b', b]])
  const ready = adapter()
  a.adapter = ready
  const userMessage = { role: 'user' as const, text: 'Send to Codex' }
  a.record.messages.push(userMessage)
  a.busy = true
  a.turn = { userMessage }
  const preferredTitles = new Map<string, string>()
  const changedSessions: string[] = []
  const hostShutdown = new AbortController()
  const flow = createChatSend({
    sessions,
    peersFile,
    signal: hostShutdown.signal,
    list: async () => [...sessions.values()].map(({ record: r }) => ({
      id: r.id, engine: r.engine, title: preferredTitles.get(r.id) ?? r.nativeTitle ?? r.title,
      cwd: r.cwd, archived: r.archived, readOnly: r.resumable === false,
    })),
    busy: s => s.busy,
    titleFor: (id, engine) => engine === 'native' ? undefined : preferredTitles.get(id) ?? sessions.get(id)?.record.nativeTitle ?? sessions.get(id)?.record.title,
    changed: s => { changedSessions.push(s.record.id) },
    async recent({ id }) { const messages = sessions.get(id)!.record.messages; return { messages, total: messages.length } },
    async deliver(input) { input.check(); return { deliveryId: 'delivered-title-1' } },
  })

  await flow.call('a', ready, 'send_to_session', { sessionId: 'b', text: 'First send' }, new AbortController().signal)
  const reqId = flow.view(a)?.requests?.[0]?.id
  assert.ok(reqId)
  assert.equal(flow.view(a)?.requests?.[0]?.targets[0]?.title, 'Old plan')

  // Pending target title updates immediately via titleFor and notifies source on refreshTitles.
  changedSessions.length = 0
  b.record.nativeTitle = 'Renamed pending plan'
  assert.equal(flow.view(a)?.requests?.[0]?.targets[0]?.title, 'Renamed pending plan')
  flow.refreshTitles(['b'])
  assert.deepEqual(changedSessions, ['a'])

  // Approve into a peer, then rename target via nativeTitle while record.title stays stale.
  await flow.decide({ sourceSessionId: 'a', requestId: reqId, action: 'send', targetSessionId: 'b', text: 'First send' })
  assert.equal(flow.view(a)?.peers?.[0]?.title, 'Renamed pending plan')

  changedSessions.length = 0
  b.record.nativeTitle = 'Renamed peer plan'
  assert.equal(flow.view(a)?.peers?.[0]?.title, 'Renamed peer plan')
  flow.refreshTitles(['b'])
  assert.deepEqual(changedSessions, ['a'])
  const persisted = JSON.parse(await readFile(peersFile, 'utf8')) as Array<{ targetId: string; title: string }>
  assert.equal(persisted[0]?.title, 'Renamed peer plan')

  // Local preference rename via titleFor also refreshes and persists.
  changedSessions.length = 0
  preferredTitles.set('b', 'Local override title')
  flow.refreshTitles(['b'])
  assert.equal(flow.view(a)?.peers?.[0]?.title, 'Local override title')
  assert.deepEqual(changedSessions, ['a'])
  const persisted2 = JSON.parse(await readFile(peersFile, 'utf8')) as Array<{ targetId: string; title: string }>
  assert.equal(persisted2[0]?.title, 'Local override title')
})

test('autoReturn hydrates cold target via withLoaded, delivers once, and reports autoReturned', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'direct-chat-auto-cold-'))
  t.after(async () => { await rm(dir, { recursive: true, force: true }) })
  const peersFile = join(dir, 'chat-peers.json')
  const a = session('a', 'codex', 'Source'), b = session('b', 'agy', 'Target')
  const sessions = new Map([['a', a], ['b', b]])
  const ready = adapter()
  a.adapter = ready
  const userMsg = { role: 'user' as const, text: 'Delegate to AGY' }
  a.record.messages.push(userMsg)
  a.busy = true
  a.turn = { userMessage: userMsg }
  const sent: ChatDelivery[] = []
  let loadedCount = 0
  const savedMessages = [
    { role: 'user' as const, text: 'Cold task', manualHandoff: { deliveryId: 'del-cold-1' } },
    { role: 'assistant' as const, text: 'Cold final answer' },
  ]
  const flow = createChatSend({
    sessions,
    peersFile,
    signal: new AbortController().signal,
    list: async () => [...sessions.values()].map(({ record: r }) => ({
      id: r.id, engine: r.engine, title: r.title, cwd: r.cwd, archived: r.archived, readOnly: r.resumable === false,
    })),
    busy: s => s.busy,
    changed() {},
    async recent({ id }) { const messages = sessions.get(id)!.record.messages; return { messages, total: messages.length } },
    async deliver(input) { input.check(); sent.push(input); return { deliveryId: sent.length === 1 ? 'del-cold-1' : 'del-return-1' } },
    async withLoaded(records, run) {
      for (const rec of records) {
        if (rec === b.record) {
          loadedCount++
          Object.defineProperty(rec, 'messages', { configurable: true, enumerable: true, writable: true, value: savedMessages })
        }
      }
      await run()
    },
  })
  const flush = () => new Promise(resolve => setTimeout(resolve, 15))

  await flow.call('a', ready, 'send_to_session', { sessionId: 'b', text: 'Cold task' }, new AbortController().signal)
  const reqId = flow.view(a)?.requests?.[0]?.id
  assert.ok(reqId)
  await flow.decide({ sourceSessionId: 'a', requestId: reqId, action: 'send', targetSessionId: 'b', text: 'Cold task', autoReturn: true })
  assert.equal(sent.length, 1)

  // Make target b cold while source a is still busy.
  Object.defineProperty(b.record, 'messages', {
    configurable: true, enumerable: false,
    get() { throw Error('Load conversation before reading messages') },
  })
  a.busy = true
  flow.syncTargets()
  await flush()
  assert.equal(loadedCount, 0)
  assert.equal(sent.length, 1)

  // Source becomes idle -> syncTargets hydrates cold target b and delivers once.
  a.busy = false
  flow.syncTargets()
  await flush()
  assert.equal(loadedCount, 1)
  assert.equal(sent.length, 2)
  assert.equal(sent[1].target.id, 'a')
  assert.equal(sent[1].text, 'Cold final answer')
  const peer = flow.view(a)?.peers?.[0]
  assert.equal(peer?.autoReturned, true)
  assert.equal(peer?.autoReturn, undefined)
  assert.equal(peer?.canReturn, false)

  // Repeating syncTargets does not re-send.
  flow.syncTargets()
  await flush()
  assert.equal(sent.length, 2)
})

test('non-busy autoReturn error persists autoReturnError, stops auto-retries, keeps canReturn, and clears after manual return', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'direct-chat-auto-err-'))
  t.after(async () => { await rm(dir, { recursive: true, force: true }) })
  const peersFile = join(dir, 'chat-peers.json')
  const a = session('a', 'codex', 'Source'), b = session('b', 'claude', 'Target')
  const sessions = new Map([['a', a], ['b', b]])
  const ready = adapter()
  a.adapter = ready
  const userMsg = { role: 'user' as const, text: 'Delegate' }
  a.record.messages.push(userMsg)
  a.busy = true
  a.turn = { userMessage: userMsg }
  let failReturn = true
  let deliverCalls = 0
  const changedSessions: string[] = []
  const flow = createChatSend({
    sessions,
    peersFile,
    signal: new AbortController().signal,
    list: async () => [...sessions.values()].map(({ record: r }) => ({
      id: r.id, engine: r.engine, title: r.title, cwd: r.cwd, archived: r.archived, readOnly: r.resumable === false,
    })),
    busy: s => s.busy,
    changed: s => { changedSessions.push(s.record.id) },
    async recent({ id }) { const messages = sessions.get(id)!.record.messages; return { messages, total: messages.length } },
    async deliver(input) {
      deliverCalls++
      input.check()
      if (deliverCalls === 2 && failReturn) {
        throw Object.assign(new Error('Conflict'), { code: 'handoff_target_conflict', status: 409 })
      }
      return { deliveryId: `del-${deliverCalls}` }
    },
  })
  const flush = () => new Promise(resolve => setTimeout(resolve, 15))

  await flow.call('a', ready, 'send_to_session', { sessionId: 'b', text: 'Task' }, new AbortController().signal)
  const reqId = flow.view(a)?.requests?.[0]?.id
  assert.ok(reqId)
  await flow.decide({ sourceSessionId: 'a', requestId: reqId, action: 'send', targetSessionId: 'b', text: 'Task', autoReturn: true })
  b.record.messages = [
    { role: 'user', text: 'Task', manualHandoff: { deliveryId: 'del-1' } },
    { role: 'assistant', text: 'Completed result' },
  ]
  changedSessions.length = 0
  a.busy = false
  flow.syncTargets()
  await flush()

  const failedPeer = flow.view(a)?.peers?.[0]
  assert.equal(failedPeer?.autoReturnError, 'handoff_target_conflict')
  assert.equal(failedPeer?.autoReturn, undefined)
  assert.equal(failedPeer?.canReturn, true)
  assert.ok(changedSessions.includes('a'))
  const persisted = JSON.parse(await readFile(peersFile, 'utf8')) as Array<{ autoReturnError?: string }>
  assert.equal(persisted[0]?.autoReturnError, 'handoff_target_conflict')

  // Subsequent syncTargets must not retry automatically.
  flow.syncTargets()
  await flush()
  assert.equal(deliverCalls, 2)

  // Manual return succeeds and clears autoReturnError.
  failReturn = false
  await flow.decide({ sourceSessionId: 'a', action: 'return', peerId: failedPeer!.id })
  const clearedPeer = flow.view(a)?.peers?.[0]
  assert.equal(clearedPeer?.autoReturnError, undefined)
  assert.equal(clearedPeer?.canReturn, false)
  const persisted2 = JSON.parse(await readFile(peersFile, 'utf8')) as Array<{ autoReturnError?: string }>
  assert.equal(persisted2[0]?.autoReturnError, undefined)
})

test('interrupted delivery turn surfaces interrupted state across cold reload and clears once a valid reply arrives', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'direct-chat-peer-interrupted-'))
  t.after(async () => { await rm(dir, { recursive: true, force: true }) })
  const peersFile = join(dir, 'chat-peers.json')
  const a = session('a', 'codex', 'Source'), b = session('b', 'claude', 'Target')
  const sessions = new Map([['a', a], ['b', b]])
  const ready = adapter()
  a.adapter = ready
  const userMsg = { role: 'user' as const, text: 'Delegate' }
  a.record.messages.push(userMsg)
  a.busy = true
  a.turn = { userMessage: userMsg }
  let deliverCalls = 0
  const makeFlow = () => createChatSend({
    sessions,
    peersFile,
    signal: new AbortController().signal,
    list: async () => [...sessions.values()].map(({ record: r }) => ({
      id: r.id, engine: r.engine, title: r.title, cwd: r.cwd, archived: r.archived, readOnly: r.resumable === false,
    })),
    busy: s => s.busy,
    changed() {},
    async recent({ id }) { const messages = sessions.get(id)!.record.messages; return { messages, total: messages.length } },
    async deliver(input) { input.check(); deliverCalls++; return { deliveryId: `del-int-${deliverCalls}` } },
  })
  const flush = () => new Promise(resolve => setTimeout(resolve, 15))

  const flow = makeFlow()
  await flow.call('a', ready, 'send_to_session', { sessionId: 'b', text: 'Task' }, new AbortController().signal)
  const reqId = flow.view(a)?.requests?.[0]?.id
  assert.ok(reqId)
  await flow.decide({ sourceSessionId: 'a', requestId: reqId, action: 'send', targetSessionId: 'b', text: 'Task', autoReturn: true })

  // Target turn ends interrupted -> state becomes interrupted, no auto-return fires.
  b.record.messages = [
    { role: 'user', text: 'Task', manualHandoff: { deliveryId: 'del-int-1' } },
    { role: 'assistant', text: 'partial', interrupted: true },
  ]
  a.busy = false
  flow.syncTargets()
  await flush()
  const interruptedPeer = flow.view(a)?.peers?.[0]
  assert.equal(interruptedPeer?.state, 'interrupted')
  assert.equal(interruptedPeer?.canReturn, false)
  assert.equal(deliverCalls, 1)

  const persisted = JSON.parse(await readFile(peersFile, 'utf8')) as Array<{ knownInterruptedDeliveryId?: string }>
  assert.equal(persisted[0]?.knownInterruptedDeliveryId, 'del-int-1')

  // Restart with cold target messages -> interrupted state is preserved from persisted metadata.
  Object.defineProperty(b.record, 'messages', {
    configurable: true, enumerable: false,
    get() { throw Error('Load conversation before reading messages') },
  })
  const reloaded = makeFlow()
  assert.equal(reloaded.view(a)?.peers?.[0]?.state, 'interrupted')
  assert.equal(reloaded.view(a)?.peers?.[0]?.canReturn, false)

  // Target continues and finishes with a valid reply -> transitions back to done and auto-returns.
  Object.defineProperty(b.record, 'messages', {
    configurable: true, enumerable: true, writable: true,
    value: [
      { role: 'user', text: 'Task', manualHandoff: { deliveryId: 'del-int-1' } },
      { role: 'assistant', text: 'partial', interrupted: true },
      { role: 'user', text: 'continue' },
      { role: 'assistant', text: 'Final completed answer' },
    ],
  })
  reloaded.syncTargets()
  await flush()
  assert.equal(deliverCalls, 2)
  assert.equal(reloaded.view(a)?.peers?.[0]?.autoReturned, true)
  const persistedAfter = JSON.parse(await readFile(peersFile, 'utf8')) as Array<{ knownInterruptedDeliveryId?: string }>
  assert.equal(persistedAfter[0]?.knownInterruptedDeliveryId, undefined)
})

test('mid-flight autoReturn toggle updates persisted state, triggers immediately when done+idle, and rejects invalid targets', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'direct-chat-auto-toggle-'))
  t.after(async () => { await rm(dir, { recursive: true, force: true }) })
  const peersFile = join(dir, 'chat-peers.json')
  const a = session('a', 'codex', 'Source'), b = session('b', 'claude', 'Target'), n = session('native:n1', 'native', 'Native')
  const sessions = new Map([['a', a], ['b', b], ['native:n1', n]])
  const ready = adapter()
  a.adapter = ready
  const userMsg = { role: 'user' as const, text: 'Delegate' }
  a.record.messages.push(userMsg)
  a.busy = true
  a.turn = { userMessage: userMsg }
  let deliverCalls = 0
  const changedSessions: string[] = []
  const flow = createChatSend({
    sessions,
    peersFile,
    signal: new AbortController().signal,
    list: async () => [...sessions.values()].map(({ record: r }) => ({
      id: r.id, engine: r.engine, title: r.title, cwd: r.cwd, archived: r.archived, readOnly: r.resumable === false,
    })),
    busy: s => s.busy,
    changed: s => { changedSessions.push(s.record.id) },
    async recent({ id }) { const messages = sessions.get(id)!.record.messages; return { messages, total: messages.length } },
    async deliver(input) { input.check(); deliverCalls++; return { deliveryId: `del-tog-${deliverCalls}` } },
  })
  const flush = () => new Promise(resolve => setTimeout(resolve, 15))

  await flow.call('a', ready, 'send_to_session', { sessionId: 'b', text: 'Task' }, new AbortController().signal)
  const reqId = flow.view(a)?.requests?.[0]?.id
  assert.ok(reqId)
  await flow.decide({ sourceSessionId: 'a', requestId: reqId, action: 'send', targetSessionId: 'b', text: 'Task' })
  const peerId = flow.view(a)?.peers?.[0]?.id
  assert.ok(peerId)

  // While target is running, toggling autoReturn is allowed and persists.
  b.busy = true
  assert.equal(flow.view(a)?.peers?.[0]?.canToggleAutoReturn, true)
  assert.equal(flow.view(a)?.peers?.[0]?.autoReturn, undefined)

  changedSessions.length = 0
  await flow.decide({ sourceSessionId: 'a', action: 'autoReturn', peerId, enabled: true })
  assert.equal(flow.view(a)?.peers?.[0]?.autoReturn, true)
  assert.ok(changedSessions.includes('a'))
  assert.equal((JSON.parse(await readFile(peersFile, 'utf8')) as Array<{ autoReturn?: boolean }>)[0]?.autoReturn, true)

  await flow.decide({ sourceSessionId: 'a', action: 'autoReturn', peerId, enabled: false })
  assert.equal(flow.view(a)?.peers?.[0]?.autoReturn, undefined)
  assert.equal((JSON.parse(await readFile(peersFile, 'utf8')) as Array<{ autoReturn?: boolean }>)[0]?.autoReturn, undefined)

  // Target completes while toggle is off -> does not auto-return yet.
  b.busy = false
  a.busy = false
  b.record.messages = [
    { role: 'user', text: 'Task', manualHandoff: { deliveryId: 'del-tog-1' } },
    { role: 'assistant', text: 'Done reply' },
  ]
  flow.syncTargets()
  await flush()
  assert.equal(deliverCalls, 1)
  assert.equal(flow.view(a)?.peers?.[0]?.canToggleAutoReturn, true)

  // Invalid enabled type rejects with 400.
  await assert.rejects(flow.decide({ sourceSessionId: 'a', action: 'autoReturn', peerId, enabled: 'yes' }), { status: 400 })

  // Toggling on while target is done and source is idle triggers immediate auto-return.
  await flow.decide({ sourceSessionId: 'a', action: 'autoReturn', peerId, enabled: true })
  await flush()
  assert.equal(deliverCalls, 2)
  assert.equal(flow.view(a)?.peers?.[0]?.autoReturned, true)
  assert.equal(flow.view(a)?.peers?.[0]?.canToggleAutoReturn, undefined)

  // Already returned peer rejects further toggle with 409.
  await assert.rejects(flow.decide({ sourceSessionId: 'a', action: 'autoReturn', peerId, enabled: false }), { status: 409 })

  // Native target rejects toggle with 409.
  const msg2 = { role: 'user' as const, text: 'Send native' }
  a.record.messages.push(msg2)
  a.busy = true
  a.turn = { userMessage: msg2 }
  await flow.call('a', ready, 'send_to_session', { sessionId: 'native:n1', text: 'Hi native' }, new AbortController().signal)
  const nativeReqId = flow.view(a)?.requests?.[0]?.id
  assert.ok(nativeReqId)
  await flow.decide({ sourceSessionId: 'a', requestId: nativeReqId, action: 'send', targetSessionId: 'native:n1', text: 'Hi native' })
  const nativePeer = flow.view(a)?.peers?.find(p => p.engine === 'native')
  assert.ok(nativePeer)
  assert.equal(nativePeer.canToggleAutoReturn, undefined)
  await assert.rejects(flow.decide({ sourceSessionId: 'a', action: 'autoReturn', peerId: nativePeer.id, enabled: true }), { status: 409 })
})
