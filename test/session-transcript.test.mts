import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import { fixture, last, type Result, type Snapshot } from './session-account-fixture.mts'
import { createTranscriptView } from '../server/session-transcript.mjs'
import { createSessionResidency } from '../server/session-residency.mjs'
import { createLiveSession } from '../server/live-session.mjs'
import type { SessionMessage } from '../server/session-storage.mjs'
import { transcriptVersion } from '../server/transcript-activity.mjs'
import { terminalBufferBytes } from '../shared/terminal-buffer.mjs'

test('overlapping requests protect their own histories without pinning unrelated sessions', async () => {
  const records = Array.from({length:6}, (_,index) => createLiveSession({id:String(index),engine:'fourth',cwd:'/',
    createdAt:1,updatedAt:2,messages:[{role:'user',text:'request'}]}))
  const sessions = new Map(records.map(s => [s.record.id,s]))
  const warm = new Set(sessions.keys())
  const cache = createSessionResidency(sessions,{
    load:() => undefined,residentIds:() => warm.keys(),release:row => warm.delete(row.id),committed:() => true,
  },createTranscriptView(), () => false,new AbortController().signal)
  const gate = Promise.withResolvers<void>()
  const slow = cache.reading(async load => {
    load(records[0].record)
    load(records[1].record)
    await gate.promise
  })
  await cache.reading(async load => { load(records[0].record) })
  assert.deepEqual([...warm],['0','1','4','5'])
  gate.resolve()
  await slow
  assert.deepEqual([...warm],['4','5'])
})

test('only idle histories are evicted; activity references survive reload but not a late tool change', async t => {
  const {store,dir,call,mount,engine} = await fixture(t,{fourth:{}})
  const ids = Array.from({length:4}, () => randomUUID())
  for (const id of ids) await writeFile(join(store,id+'.json'), JSON.stringify({id,remoteId:randomUUID(),engine:'fourth',cwd:dir,
    messages:[{role:'assistant',text:id,tools:[{toolCallId:'job',status:'completed',title:'first'}]}]}))
  await mount()
  await call('GET','/sessions')
  const reads = t.mock.method(DatabaseSync.prototype,'prepare')
  const loaded = () => reads.mock.calls.filter(call => String(call.arguments[0]).startsWith('SELECT pos,body FROM messages')).length
  const open = await call('GET',`/sessions/${ids[0]}/events?activity=deferred`)
  t.after(open.close)
  const path = `/sessions/${ids[1]}`
  const first = await call('GET',path+'?activity=deferred')
  const ref = first.data.messages[0].activityRef
  assert.ok(ref)
  const detail = () => call('GET',`${path}/activity?index=0&ref=${ref}`)
  for (const id of ids.slice(2)) await call('GET',`/sessions/${id}`)
  assert.equal(loaded(),4)
  await call('GET',`/sessions/${ids[0]}`)
  assert.equal(loaded(),4)
  assert.equal((await detail()).status,200)
  assert.equal(loaded(),5)
  assert.equal((await call('POST',`${path}/prompt`,{text:'continue'})).status,202)
  last(engine.emitters)('update',{update:{sessionUpdate:'tool_call_update',toolCallId:'job',status:'completed',title:'updated'}})
  assert.equal((await detail()).status,409)
  assert.ok(JSON.stringify((await call('GET',path)).data.messages[0]).includes('updated'))
  last(engine.turns).resolve({stopReason:'end_turn'})
  await setImmediate()
})

test('live steps, background work and artifact locations survive projection; superseded references fail closed', () => {
  const view = createTranscriptView()
  const command = { kind:'execute', toolCallId:'first', status:'completed', execution:{ output:'folded' } }
  const job = { ...command, toolCallId:'job', execution:{ stdout:'running as a background task' } }
  const pending = { ...command, toolCallId:'pending', status:'in_progress', execution:{output:'still running'} }
  const row: SessionMessage = { role:'assistant', text:'done', tools:[command,job,pending], steps:[
    {kind:'tool', tool:{ ...command, locations:[{ path:'plan.md' }] }},
  ] }
  const messages: SessionMessage[] = [row, {role:'user',text:'go'}, {role:'assistant',text:'live',tools:[command]}]
  const projected = view.messages(messages,true)
  assert.deepEqual(projected[2],messages[2])
  assert.equal(projected[0].tools?.length, 3)
  assert.deepEqual(projected[0].tools?.slice(1), [job,pending])
  assert.ok(JSON.stringify(projected[0]).includes('plan.md'))
  assert.ok(!JSON.stringify(projected[0]).includes('folded'))
  const first = projected[0]
  assert.ok('activityRef' in first)
  const query = new URLSearchParams({index:'0', ref:first.activityRef})
  assert.equal(view.detail(messages,query).tools, row.tools)
  row.tools = [job]
  assert.throws(() => view.detail(messages,query), {status:409})
  assert.notDeepEqual(view.messages(messages,false)[0], first)
})

test('deferred activity distinguishes a question or failed step from a silent reply', () => {
  const view = createTranscriptView()
  const row:SessionMessage = {role:'assistant', text:'', steps:[
    {kind:'question',question:{ id:'q', status:'answered', message:'deferred question' }},
    {kind:'tool',tool:{status:'failed',execution:{output:'deferred details'}}},
  ]}
  assert.deepEqual(view.messages([row],false)[0].steps, [
    {kind:'question',question:{ id:'q', status:'answered' }},
    {kind:'tool',tool:{status:'failed'}},
  ])
})

for (const name of ['codex', 'claude', 'agy']) test(`${name}: saved web history paints before native I/O but sending waits for reconciliation`, async t => {
  const { call, dir, store, mount, engine } = await fixture(t, { [name]: {} })
  const id = randomUUID(), remoteId = randomUUID(), path = `/sessions/${id}`
  const messages = [{ role: 'user', text: 'saved' }, { role: 'assistant', text: 'reply' }]
  const native = [...messages, { role: 'user', text: 'terminal' }, { role: 'assistant', text: 'new reply' }]
  await writeFile(join(store, id + '.json'), JSON.stringify({ id, remoteId, engine: name, cwd: dir,
    hasWebTurns: true, messages, transcriptVersion: transcriptVersion(name) }))
  engine.imports.push({ remoteId, cwd: dir, messages: native, createdAt: 1, updatedAt: 2 })
  const reading = Promise.withResolvers<void>(), pending = Promise.withResolvers<object[]>()
  engine.engine.history.messages = () => { reading.resolve(); return pending.promise }
  await mount()
  const opening = call('GET', `${path}/events?activity=deferred`)
  await reading.promise
  const ready = await Promise.race([opening, setImmediate().then(() => undefined)])
  try {
    assert.ok(ready, 'the first snapshot cannot wait on a slow native history')
    assert.deepEqual(ready.snapshots[0].messages, messages)
    const sending = call('POST', path + '/prompt', { text: 'next' })
    await setImmediate()
    assert.equal(engine.prompts.length, 0)
    pending.resolve(native)
    assert.equal((await sending).status, 202)
    assert.ok(ready.snapshots.some(view => view.messages[2]?.text === 'terminal'))
    assert.deepEqual((await call('GET', path)).data.messages.filter(m => m.role === 'user').map(m => m.text), ['saved', 'terminal', 'next'])
    last(engine.turns).resolve({stopReason: 'end_turn'})
    await setImmediate()
  } finally {
    pending.resolve(native)
    const viewer = await opening
    viewer.close()
  }
})

test('an unrelated model catalog cannot block a CLI transcript; choices refresh after arrival', async t => {
  const pending = Promise.withResolvers<{id:string; name:string}[]>()
  const { call, dir, store, mount } = await fixture(t, { codex:{} }, {
    listProviders: () => [{id:'fixture',name:'Fixture'}], listModels: () => pending.promise,
  })
  const id = randomUUID()
  await writeFile(join(store, id + '.json'), JSON.stringify({ id, engine:'codex', cwd:dir,
    profileId:'default', messages:[{role:'user',text:'stored'}] }))
  await mount()
  const stream = await call('GET', `/sessions/${id}/events?activity=deferred`)
  try {
    assert.equal(stream.snapshots[0].messages[0].text, 'stored')
    pending.resolve([{id:'model',name:'Model'}])
    await setImmediate()
    assert.ok(last(stream.snapshots).account.choices.some(choice => choice.id === 'dsh:fixture'))
  } finally { stream.close() }
})

test('subsequent broadcasts and action responses distinguish compact and full subscribers', async t => {
  const { call, dir, engine } = await fixture(t, { fourth:{} })
  const { data } = await call('POST','/sessions',{engine:'fourth',cwd:dir})
  const path = `/sessions/${data.id}`
  const ui = await call('GET',`${path}/events?activity=deferred`)
  const full = await call('GET',`${path}/events`)
  try {
    await call('POST',`${path}/prompt`,{text:'first'})
    last(engine.emitters)('update',{update:{ sessionUpdate:'tool_call', toolCallId:'job', kind:'execute',
      status:'completed', execution:{ output:'fixture-details' } }})
    last(engine.turns).resolve({stopReason:'end_turn'})
    await setImmediate()
    const compact = last(ui.snapshots).messages
    const original = last(full.snapshots).messages
    assert.ok(last(compact).activityRef)
    assert.ok(JSON.stringify(original).includes('fixture-details'))
    assert.ok(!JSON.stringify(compact).includes('fixture-details'))
    assert.deepEqual((await call('POST',`${path}/clear-handoff?activity=deferred`,{})).data.messages,compact)
    assert.deepEqual((await call('POST',`${path}/clear-handoff`,{})).data.messages,original)
    const index = compact.length - 1
    const detail = () => call('GET',`${path}/activity?index=${index}&ref=${last(compact).activityRef}`)
    assert.equal((await call('POST',`${path}/prompt`,{text:'second'})).status,202)
    assert.equal((await detail()).status,200)
    last(engine.emitters)('update',{update:{sessionUpdate:'tool_call_update',toolCallId:'job',status:'failed',title:'late'}})
    assert.equal((await detail()).status,409)
    assert.ok(JSON.stringify((await call('GET',path)).data.messages[index]).includes('late'))
    last(engine.turns).resolve({stopReason:'end_turn'})
    await setImmediate()
  } finally { ui.close(); full.close() }
})

for (const engine of ['claude', 'codex', 'agy', 'fourth']) {
  test(`${engine}: deferred snapshots preserve indices, full clients and session-bound detail`, async t => {
    const { store, dir, call, mount } = await fixture(t, { [engine]: {} })
    const output = 'fixture output '.repeat(900)
    const tool = { kind:'execute', toolCallId:'call', title:'test', status:'completed', execution:{output} }
    const messages = [
      { role:'user', text:'request' },
      { role:'assistant', text:'response', thought:'detail', tools:[tool], steps:[{kind:'tool',tool}] },
      { role:'user', text:'another' },
      { role:'assistant', text:'final', tools:[tool] },
    ]
    const id = randomUUID(), other = randomUUID()
    for (const key of [id, other]) await writeFile(join(store, key + '.json'), JSON.stringify({
      id:key, engine, cwd:dir, messages, resumable:false,
    }))
    await mount()
    const path = `/sessions/${id}`
    const full = await call('GET', `${path}/events`)
    t.after(full.close)
    const ui = await call('GET', `${path}/events?activity=deferred`)
    t.after(ui.close)
    const original = full.snapshots[0].messages
    const projected = ui.snapshots[0].messages
    assert.deepEqual(projected.map(m => m.text), messages.map(m => m.text))
    assert.ok(JSON.stringify(projected).length < JSON.stringify(original).length / 10)
    assert.ok(JSON.stringify(original).includes(output))
    assert.equal(original[1].activityRef, undefined)
    const ref = projected[1].activityRef
    assert.ok(ref)
    const detail = await call('GET', `${path}/activity?index=1&ref=${ref}`)
    assert.equal(detail.status, 200)
    assert.deepEqual(detail.data, { tools:[tool], steps:[{kind:'tool', tool}], thought:'detail' })
    for (const [session, index] of [[id, 3], [other, 1]] as const) {
      const stale: Result<unknown> = await call<unknown>('GET', `/sessions/${session}/activity?index=${index}&ref=${ref}`)
      assert.equal(stale.status, 409)
      assert.ok(!JSON.stringify(stale.data).includes(output))
    }
    assert.equal((await call('GET', `${path}/activity?index=-1&ref=${ref}`)).status, 400)
    assert.deepEqual((await call('GET', path)).data.messages, original)
  })
}

test('stalled /events viewer is evicted on backpressure while healthy viewer keeps receiving events', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'direct-chat-sse-bp-'))
  const oldHome = process.env.HOME, oldProfile = process.env.USERPROFILE, oldDsh = process.env.DSH_HOME
  process.env.HOME = join(dir, 'native-home')
  if (process.platform === 'win32') process.env.USERPROFILE = process.env.HOME
  process.env.DSH_HOME = dir
  let dispose: (() => void | Promise<void>) | undefined
  t.after(async () => {
    await dispose?.()
    if (oldProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = oldProfile
    if (oldHome === undefined) delete process.env.HOME
    else process.env.HOME = oldHome
    if (oldDsh === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldDsh
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const store = join(dir, 'direct-chat')
  await mkdir(store)
  await writeFile(join(store, 'profiles.json'), JSON.stringify({ fourth: {} }))
  const moduleUrl = new URL('./session-account-engine.mts', import.meta.url)
  moduleUrl.searchParams.set('engine', 'fourth')
  moduleUrl.searchParams.set('instance', randomUUID())
  const { apply } = await import(`../index.mjs?bp=${dir}`)
  let handler!: (req: unknown, res: unknown) => Promise<void>
  apply({
    effect(fn: () => () => void | Promise<void>) { dispose = fn() },
    connection: { admit() { return { peer: { principal: { kind: 'owner' } } } } },
    webServer: { register(route: { handler: typeof handler }) { handler = route.handler; return () => {} } },
  }, { engines: [], engineModules: [moduleUrl.href], sessionConfigs: [] })

  const createReq = Object.assign(Readable.from([Buffer.from(JSON.stringify({ engine: 'fourth', cwd: dir }))]), {
    method: 'POST', url: '/api/direct-chat/sessions', headers: { 'content-type': 'application/json' },
  })
  let created: Snapshot | undefined
  const createRes = {
    headersSent: false,
    writeHead() { createRes.headersSent = true },
    end(value: string) { created = JSON.parse(value) },
    once() {}, off() {},
  }
  await handler(createReq, createRes)
  assert.ok(created)
  const path = `/sessions/${created.id}`

  function makeStream() {
    const events = new EventEmitter()
    const chunks: string[] = []
    const res = Object.assign(events, {
      headersSent: false,
      destroyed: false,
      writableEnded: false,
      writableLength: 0,
      writeHead() { this.headersSent = true },
      write(chunk: string) { chunks.push(chunk); return true },
      end() { this.writableEnded = true; events.emit('close') },
      destroy() { this.destroyed = true; events.emit('close') },
    })
    return { res, chunks }
  }

  const stalled = makeStream()
  const healthy = makeStream()
  await handler(Object.assign(Readable.from([]), { method: 'GET', url: `/api/direct-chat${path}/events`, headers: {} }), stalled.res)
  await handler(Object.assign(Readable.from([]), { method: 'GET', url: `/api/direct-chat${path}/events`, headers: {} }), healthy.res)
  stalled.res.writableLength = terminalBufferBytes + 1

  const renameReq = Object.assign(Readable.from([Buffer.from(JSON.stringify({ title: 'Updated title' }))]), {
    method: 'POST', url: `/api/direct-chat${path}/rename`, headers: { 'content-type': 'application/json' },
  })
  let renameStatus = 0
  const renameRes = {
    headersSent: false,
    writeHead(code: number) { renameStatus = code; renameRes.headersSent = true },
    end() {},
    once() {}, off() {},
  }
  await handler(renameReq, renameRes)
  assert.equal(renameStatus, 200)
  assert.equal(stalled.res.destroyed, true)
  assert.equal(healthy.res.destroyed, false)
  assert.ok(healthy.chunks.some(c => c.includes('Updated title')))
  assert.ok(!stalled.chunks.some(c => c.includes('Updated title')))
  healthy.res.end()
})

test('dsh-profile /events?activity=deferred paints immediately while listModels is pending and updates on arrival', async t => {
  const pending = Promise.withResolvers<{ id: string; name: string }[]>()
  const { call, dir, store, mount } = await fixture(t, { claude: {} }, {
    listProviders: () => [{ id: 'fixture', name: 'Fixture' }],
    listModels: () => pending.promise,
  })
  const id = randomUUID()
  await writeFile(join(store, id + '.json'), JSON.stringify({
    id, engine: 'claude', cwd: dir, profileId: 'dsh:fixture', dshModel: 'm1',
    options: [{ id: 'model', category: 'model', currentValue: 'm1', options: [{ value: 'm1', name: 'M1' }] }],
    messages: [{ role: 'user', text: 'stored-dsh' }],
  }))
  await mount()
  const opening = call('GET', `/sessions/${id}/events?activity=deferred`)
  const ready = await Promise.race([opening, setImmediate().then(() => undefined)])
  try {
    assert.ok(ready, 'DSH-profile SSE must not block waiting for listModels')
    assert.equal(ready.snapshots[0].messages[0].text, 'stored-dsh')
    pending.resolve([{ id: 'm1', name: 'Model One' }, { id: 'm2', name: 'Model Two' }])
    await setImmediate()
    await setImmediate()
    assert.ok(last(ready.snapshots).account.choices.some(choice => choice.id === 'dsh:fixture'))
    assert.ok(last(ready.snapshots).options.find(opt => opt.id === 'model')?.options.some(choice => choice.value === 'm2'))
  } finally {
    pending.resolve([{ id: 'm1', name: 'Model One' }])
    const stream = await opening
    stream.close()
  }
})

test('savedView paints cached session with older transcriptVersion before native I/O and broadcasts after upgrade', async t => {
  const { call, dir, store, mount, engine } = await fixture(t, { claude: {} })
  const id = randomUUID(), remoteId = randomUUID(), path = `/sessions/${id}`
  const messages = [{ role: 'user', text: 'cached' }, { role: 'assistant', text: 'old-reply' }]
  await writeFile(join(store, id + '.json'), JSON.stringify({
    id, remoteId, engine: 'claude', cwd: dir,
    hasWebTurns: true, messages, transcriptVersion: transcriptVersion('claude') - 1,
  }))
  engine.imports.push({ remoteId, cwd: dir, messages, createdAt: 1, updatedAt: 2 })
  const reading = Promise.withResolvers<void>(), pending = Promise.withResolvers<object[]>()
  engine.engine.history.messages = () => { reading.resolve(); return pending.promise }
  await mount()
  const opening = call('GET', `${path}/events?activity=deferred`)
  await reading.promise
  const ready = await Promise.race([opening, setImmediate().then(() => undefined)])
  try {
    assert.ok(ready, 'older transcriptVersion must still paint cached snapshot before native I/O')
    assert.deepEqual(ready.snapshots[0].messages, messages)
    pending.resolve(messages)
    await setImmediate()
    await setImmediate()
    assert.ok(ready.snapshots.length >= 2, 'background transcriptVersion upgrade should broadcast a refreshed snapshot')
  } finally {
    pending.resolve(messages)
    const viewer = await opening
    viewer.close()
  }
})

test('chat-send cold peer does not break /events snapshot and hydrates on one-click return', async t => {
  const { call, dir, store, mount, engine } = await fixture(t, { fourth: {} })
  const bId = randomUUID(), dId = randomUUID(), eId = randomUUID()
  for (const id of [bId, dId, eId]) {
    await writeFile(join(store, id + '.json'), JSON.stringify({
      id, remoteId: randomUUID(), engine: 'fourth', cwd: dir,
      messages: [{ role: 'user', text: 'idle-' + id }],
    }))
  }
  const chatTools: { url: string; token: string }[] = []
  const origStart = engine.engine.start
  Object.assign(engine.engine, {
    chatTool: true,
    start(options: Parameters<typeof origStart>[0] & { chatTool?: { url: string; token: string } }) {
      if (options.chatTool) chatTools.push(options.chatTool)
      return origStart(options)
    },
  })
  await mount()

  const a = (await call('POST', '/sessions', { engine: 'fourth', cwd: dir })).data
  assert.equal((await call('POST', `/sessions/${a.id}/prompt`, { text: 'delegate' })).status, 202)
  assert.ok(chatTools[0])
  const rpc = await fetch(chatTools[0].url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${chatTools[0].token}` },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'send_to_session', arguments: { sessionId: bId, text: 'Task for B' } },
    }),
  })
  assert.equal(rpc.status, 200)
  assert.match(await rpc.text(), /pending send request/i)
  last(engine.turns).resolve({ stopReason: 'end_turn' })
  await setImmediate()
  await setImmediate()

  type ChatSendView = { requests?: { id: string }[]; peers?: { id: string; targetId: string; state: string; canReturn: boolean }[] }
  const aAfter = (await call<Snapshot & { chatSend?: ChatSendView }>('GET', `/sessions/${a.id}`)).data
  const requestId = aAfter.chatSend?.requests?.[0]?.id
  assert.ok(requestId)
  const confirm = await call('POST', '/handoff/chat-send', {
    sourceSessionId: a.id, requestId, action: 'send', targetSessionId: bId, text: 'Task for B',
  })
  assert.equal(confirm.status, 200)
  for (let i = 0; i < 20 && engine.turns.length < 2; i++) await setImmediate()
  assert.equal(engine.turns.length, 2)
  last(engine.turns).resolve({ stopReason: 'end_turn' })
  for (let i = 0; i < 20; i++) {
    await setImmediate()
    const bState = (await call('GET', `/sessions/${bId}`)).data
    if (!bState.busy) break
  }

  for (const disconnect of engine.disconnects) disconnect.resolve()
  for (let i = 0; i < 20; i++) await setImmediate()

  // Evict both A and B past idleLimit (2) using real residency.trim().
  assert.equal((await call('GET', `/sessions/${dId}`)).status, 200)
  assert.equal((await call('GET', `/sessions/${eId}`)).status, 200)

  const reads = t.mock.method(DatabaseSync.prototype, 'prepare')
  const loaded = () => reads.mock.calls.filter(c =>
    String(c.arguments[0]).startsWith('SELECT pos,body FROM messages')).length
  const beforeOpen = loaded()
  const stream = await call('GET', `/sessions/${a.id}/events?activity=deferred`)
  try {
    assert.ok(stream.snapshots.length >= 1, 'SSE must emit initial snapshot even when peer B is cold')
    const afterOpen = loaded()
    assert.equal(afterOpen, beforeOpen + 1, 'opening A must load only A while peer B stays cold')
    const initial = stream.snapshots[0] as Snapshot & { chatSend?: ChatSendView }
    assert.ok(initial.messages.length >= 1)
    const peer = initial.chatSend?.peers?.find(item => item.targetId === bId)
    assert.ok(peer, 'peer entry must be present')
    assert.equal(peer.state, 'done')
    assert.equal(peer.canReturn, true)
    stream.close()

    const ret = await call('POST', '/handoff/chat-send', {
      sourceSessionId: a.id, action: 'return', peerId: peer.id,
    })
    assert.equal(ret.status, 200)
    assert.equal(loaded(), afterOpen + 1, 'one-click return must hydrate cold peer B')
    for (let i = 0; i < 20 && engine.turns.length < 3; i++) await setImmediate()
    assert.equal(engine.turns.length, 3)
    const aReturned = (await call('GET', `/sessions/${a.id}`)).data
    assert.ok(aReturned.messages.some(m => m.manualHandoff && m.text.includes('Task for B')))
    last(engine.turns).resolve({ stopReason: 'end_turn' })
    await setImmediate()
  } finally {
    stream.close()
  }
})

test('initial SSE snapshot > 2 MiB is not self-evicted after synchronous : connected write', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'direct-chat-initial-sse-'))
  const oldHome = process.env.HOME, oldProfile = process.env.USERPROFILE, oldDsh = process.env.DSH_HOME
  process.env.HOME = join(dir, 'native-home')
  if (process.platform === 'win32') process.env.USERPROFILE = process.env.HOME
  process.env.DSH_HOME = dir
  let dispose: (() => void | Promise<void>) | undefined
  t.after(async () => {
    await dispose?.()
    if (oldProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = oldProfile
    if (oldHome === undefined) delete process.env.HOME
    else process.env.HOME = oldHome
    if (oldDsh === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldDsh
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const store = join(dir, 'direct-chat')
  await mkdir(store)
  await writeFile(join(store, 'profiles.json'), JSON.stringify({ fourth: {} }))
  const id = randomUUID()
  const bigText = 'x'.repeat(terminalBufferBytes + 256 * 1024)
  await writeFile(join(store, `${id}.json`), JSON.stringify({
    id, remoteId: randomUUID(), engine: 'fourth', cwd: dir, messages: [{ role: 'user', text: bigText }],
  }))
  const moduleUrl = new URL('./session-account-engine.mts', import.meta.url)
  moduleUrl.searchParams.set('engine', 'fourth')
  moduleUrl.searchParams.set('instance', randomUUID())
  const { apply } = await import(`../index.mjs?init-sse=${dir}`)
  let handler!: (req: unknown, res: unknown) => Promise<void>
  apply({
    effect(fn: () => () => void | Promise<void>) { dispose = fn() },
    connection: { admit() { return { peer: { principal: { kind: 'owner' } } } } },
    webServer: { register(route: { handler: typeof handler }) { handler = route.handler; return () => {} } },
  }, { engines: [], engineModules: [moduleUrl.href], sessionConfigs: [] })

  const events = new EventEmitter()
  const chunks: string[] = []
  const res = Object.assign(events, {
    headersSent: false,
    destroyed: false,
    writableEnded: false,
    writableLength: 0,
    writeHead() { this.headersSent = true },
    write(chunk: string) {
      chunks.push(chunk)
      if (chunk === ': connected\n\n') this.writableLength = 207
      return true
    },
    end() { this.writableEnded = true; events.emit('close') },
    destroy() { this.destroyed = true; events.emit('close') },
  })
  await handler(Object.assign(Readable.from([]), {
    method: 'GET', url: `/api/direct-chat/sessions/${id}/events?activity=deferred`, headers: {},
  }), res)
  assert.equal(res.destroyed, false, 'initial snapshot must not self-evict on buffered : connected frame')
  assert.ok(chunks.some(chunk => chunk.includes('"type":"snapshot"') && chunk.length > terminalBufferBytes))

  // Subsequent broadcasts must still evict a backpressured slow client.
  res.writableLength = terminalBufferBytes + 1
  const renameReq = Object.assign(Readable.from([Buffer.from(JSON.stringify({ title: 'After backpressure' }))]), {
    method: 'POST', url: `/api/direct-chat/sessions/${id}/rename`, headers: { 'content-type': 'application/json' },
  })
  let renameStatus = 0
  const renameRes = {
    headersSent: false,
    writeHead(code: number) { renameStatus = code; renameRes.headersSent = true },
    end() {},
    once() {}, off() {},
  }
  await handler(renameReq, renameRes)
  assert.equal(renameStatus, 200)
  assert.equal(res.destroyed, true)
})

test('SSE allows a draining multi-snapshot burst above 2 MiB while evicting true backlogs', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'direct-chat-sse-burst-'))
  const oldHome = process.env.HOME, oldProfile = process.env.USERPROFILE, oldDsh = process.env.DSH_HOME
  process.env.HOME = join(dir, 'native-home')
  if (process.platform === 'win32') process.env.USERPROFILE = process.env.HOME
  process.env.DSH_HOME = dir
  let dispose: (() => void | Promise<void>) | undefined
  t.after(async () => {
    await dispose?.()
    if (oldProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = oldProfile
    if (oldHome === undefined) delete process.env.HOME
    else process.env.HOME = oldHome
    if (oldDsh === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldDsh
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const store = join(dir, 'direct-chat')
  await mkdir(store)
  await writeFile(join(store, 'profiles.json'), JSON.stringify({ fourth: {} }))
  const id = randomUUID()
  const payloadText = 'b'.repeat(Math.floor(terminalBufferBytes * 0.55))
  await writeFile(join(store, `${id}.json`), JSON.stringify({
    id, remoteId: randomUUID(), engine: 'fourth', cwd: dir, messages: [{ role: 'user', text: payloadText }],
  }))
  const moduleUrl = new URL('./session-account-engine.mts', import.meta.url)
  moduleUrl.searchParams.set('engine', 'fourth')
  moduleUrl.searchParams.set('instance', randomUUID())
  const { apply } = await import(`../index.mjs?burst-sse=${dir}`)
  let handler!: (req: unknown, res: unknown) => Promise<void>
  apply({
    effect(fn: () => () => void | Promise<void>) { dispose = fn() },
    connection: { admit() { return { peer: { principal: { kind: 'owner' } } } } },
    webServer: { register(route: { handler: typeof handler }) { handler = route.handler; return () => {} } },
  }, { engines: [], engineModules: [moduleUrl.href], sessionConfigs: [] })

  const events = new EventEmitter()
  const chunks: string[] = []
  const res = Object.assign(events, {
    headersSent: false,
    destroyed: false,
    writableEnded: false,
    writableLength: 0,
    writeHead() { this.headersSent = true },
    write(chunk: string) { chunks.push(chunk); return true },
    end() { this.writableEnded = true; events.emit('close') },
    destroy() { this.destroyed = true; events.emit('close') },
  })
  await handler(Object.assign(Readable.from([]), {
    method: 'GET', url: `/api/direct-chat/sessions/${id}/events?activity=deferred`, headers: {},
  }), res)

  const sendRename = async (title: string) => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ title }))]), {
      method: 'POST', url: `/api/direct-chat/sessions/${id}/rename`, headers: { 'content-type': 'application/json' },
    })
    let status = 0
    const reply = {
      headersSent: false,
      writeHead(code: number) { status = code; reply.headersSent = true },
      end() {},
      once() {}, off() {},
    }
    await handler(req, reply)
    return status
  }

  // Healthy draining client (1.2 MiB queued <= 2 MiB) receiving a ~1.1 MiB snapshot (~2.3 MiB total <= 8 MiB).
  res.writableLength = Math.floor(terminalBufferBytes * 0.6)
  assert.equal(await sendRename('Burst allowed'), 200)
  assert.equal(res.destroyed, false)
  assert.ok(chunks.some(chunk => chunk.includes('Burst allowed')))

  // Stalled client whose existing backlog already exceeds 2 MiB must still be evicted.
  res.writableLength = terminalBufferBytes + 1
  assert.equal(await sendRename('Backlog evicted'), 200)
  assert.equal(res.destroyed, true)
  assert.ok(!chunks.some(chunk => chunk.includes('Backlog evicted')))
})

test('reconnect validates force flag, keeps busy 409 default, and force-reconnects a stalled turn safely', async t => {
  const { call, dir, mount, engine } = await fixture(t, { fourth: {} })
  const origStart = engine.engine.start
  let closeCalls = 0
  Object.assign(engine.engine, {
    async start(options: Parameters<typeof origStart>[0]) {
      const adapter = await origStart(options)
      const origClose = adapter.close.bind(adapter)
      let activeTurn: PromiseWithResolvers<{ stopReason: string }> | undefined
      const origPrompt = adapter.prompt.bind(adapter)
      adapter.prompt = (text: string, attachments: unknown[]) => {
        const promise = origPrompt(text, attachments)
        activeTurn = last(engine.turns)
        return promise
      }
      adapter.close = async () => {
        closeCalls++
        activeTurn?.reject(new Error('closed for reconnect'))
        activeTurn = undefined
        return origClose()
      }
      return adapter
    },
  })
  await mount()

  const created = (await call('POST', '/sessions', { engine: 'fourth', cwd: dir })).data
  const path = `/sessions/${created.id}`
  assert.equal((await call('POST', `${path}/reconnect`, { extra: true })).status, 400)
  assert.equal((await call('POST', `${path}/reconnect`, { force: 'yes' })).status, 400)

  assert.equal((await call('POST', `${path}/prompt`, { text: 'hang here' })).status, 202)
  assert.equal((await call('POST', `${path}/prompt`, { text: 'queued follow-up', delivery: 'queue' })).status, 202)

  assert.equal((await call('POST', `${path}/reconnect`, {})).status, 409)
  assert.equal((await call('POST', `${path}/reconnect`, { force: false })).status, 409)
  assert.equal(engine.starts.length, 1)

  const stream = await call('GET', `${path}/events?activity=deferred`)
  try {
    const forced = await call('POST', `${path}/reconnect`, { force: true })
    assert.equal(forced.status, 200)
    assert.equal(forced.data.busy, false)
    assert.equal(forced.data.queuePaused, true)
    assert.equal(forced.data.queue.length, 1)
    assert.equal(forced.data.error, undefined)
    assert.equal(closeCalls, 1)
    assert.equal(engine.starts.length, 2, 'force reconnect must reopen a fresh adapter after closing the old one')
    assert.ok(stream.snapshots.some(s => s.busy === false && s.queuePaused === true))
  } finally {
    stream.close()
  }
})

test('renaming a collaborated target session immediately pushes the new peer title to the source SSE stream', async t => {
  const { call, dir, store, mount, engine } = await fixture(t, { fourth: {} })
  const bId = randomUUID()
  await writeFile(join(store, bId + '.json'), JSON.stringify({
    id: bId, remoteId: randomUUID(), engine: 'fourth', cwd: dir, title: 'Original B',
    messages: [{ role: 'user', text: 'initial-b' }],
  }))
  const chatTools: { url: string; token: string }[] = []
  const origStart = engine.engine.start
  Object.assign(engine.engine, {
    chatTool: true,
    start(options: Parameters<typeof origStart>[0] & { chatTool?: { url: string; token: string } }) {
      if (options.chatTool) chatTools.push(options.chatTool)
      return origStart(options)
    },
  })
  await mount()

  const a = (await call('POST', '/sessions', { engine: 'fourth', cwd: dir })).data
  assert.equal((await call('POST', `/sessions/${a.id}/prompt`, { text: 'delegate' })).status, 202)
  assert.ok(chatTools[0])
  const rpc = await fetch(chatTools[0].url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${chatTools[0].token}` },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'send_to_session', arguments: { sessionId: bId, text: 'Task for B' } },
    }),
  })
  assert.equal(rpc.status, 200)
  last(engine.turns).resolve({ stopReason: 'end_turn' })
  await setImmediate()
  await setImmediate()

  type ChatSendView = { requests?: { id: string }[]; peers?: { targetId: string; title: string }[] }
  const aAfter = (await call<Snapshot & { chatSend?: ChatSendView }>('GET', `/sessions/${a.id}`)).data
  const requestId = aAfter.chatSend?.requests?.[0]?.id
  assert.ok(requestId)
  const confirm = await call('POST', '/handoff/chat-send', {
    sourceSessionId: a.id, requestId, action: 'send', targetSessionId: bId, text: 'Task for B',
  })
  assert.equal(confirm.status, 200)
  for (let i = 0; i < 20 && engine.turns.length < 2; i++) await setImmediate()
  last(engine.turns).resolve({ stopReason: 'end_turn' })
  await setImmediate()

  const stream = await call('GET', `/sessions/${a.id}/events?activity=deferred`)
  try {
    const initial = stream.snapshots[0] as Snapshot & { chatSend?: ChatSendView }
    assert.equal(initial.chatSend?.peers?.find(p => p.targetId === bId)?.title, 'Original B')

    const renamed = await call('POST', `/sessions/${bId}/rename`, { title: 'Renamed B' })
    assert.equal(renamed.status, 200)

    assert.ok(
      stream.snapshots.some(s => (s as Snapshot & { chatSend?: ChatSendView }).chatSend?.peers?.some(p => p.targetId === bId && p.title === 'Renamed B')),
      'source SSE stream must receive updated peer title immediately after renaming target',
    )
  } finally {
    stream.close()
  }
})

test('fork writes forkTitle to native rename immediately when supported', async t => {
  const { call, dir, store, mount, engine } = await fixture(t, { agy: {} })
  await mount()
  const created = (await call('POST', '/sessions', { engine: 'agy', cwd: dir })).data
  assert.equal((await call('POST', `/sessions/${created.id}/prompt`, { text: 'hello' })).status, 202)
  last(engine.turns).resolve({ stopReason: 'end_turn' })
  await setImmediate()
  await setImmediate()
  assert.equal((await call('POST', `/sessions/${created.id}/rename`, { title: 'Origin' })).status, 200)
  const originSnap = (await call('GET', `/sessions/${created.id}`)).data
  const tailIndex = originSnap.forkTailIndex ?? originSnap.messages.length - 1
  const tailText = originSnap.messages[tailIndex]?.text ?? ''

  const forked = await call('POST', `/sessions/${created.id}/fork`, { tail: { index: tailIndex, text: tailText } })
  assert.equal(forked.status, 201)
  const forkRemoteId = last(engine.starts).id
  assert.ok(
    engine.metadata.some(m => m.action === 'rename' && m.remoteId === forkRemoteId && m.title === 'Origin (1)'),
    'fork must immediately persist generated fork title to native engine',
  )
  const db = new DatabaseSync(join(store, 'sessions.sqlite'), { readOnly: true })
  try {
    const row = db.prepare('SELECT metadata FROM sessions WHERE id=?').get(forked.data.id) as { metadata: string }
    const saved = JSON.parse(row.metadata) as { nativeTitle?: string; nativeRenamed?: boolean; pendingNativeTitle?: string }
    assert.equal(saved.nativeTitle, 'Origin (1)')
    assert.equal(saved.nativeRenamed, true)
    assert.equal(saved.pendingNativeTitle, undefined)
  } finally {
    db.close()
  }
})

test('pending native rename queues on native_session_missing, syncs after turn completion, clears local override, and updates peers', async t => {
  const { call, dir, store, mount, engine } = await fixture(t, { agy: {} })
  const chatTools: { url: string; token: string }[] = []
  let missingNative = true
  const nativeRenames: { remoteId: string; title: string }[] = []
  const origStart = engine.engine.start
  Object.assign(engine.engine, {
    chatTool: true,
    start(options: Parameters<typeof origStart>[0] & { chatTool?: { url: string; token: string } }) {
      if (options.chatTool) chatTools.push(options.chatTool)
      return origStart(options)
    },
    rename({ remoteId, title }: { remoteId: string; title: string }) {
      if (missingNative) {
        throw Object.assign(new Error('Missing native transcript'), { code: 'native_session_missing', status: 409 })
      }
      nativeRenames.push({ remoteId, title })
    },
  })
  await mount()

  const origin = (await call('POST', '/sessions', { engine: 'agy', cwd: dir })).data
  assert.equal((await call('POST', `/sessions/${origin.id}/prompt`, { text: 'init' })).status, 202)
  last(engine.turns).resolve({ stopReason: 'end_turn' })
  await setImmediate()
  await setImmediate()
  const originSnap = (await call('GET', `/sessions/${origin.id}`)).data
  const tailIndex = originSnap.forkTailIndex ?? originSnap.messages.length - 1
  const tailText = originSnap.messages[tailIndex]?.text ?? ''

  // Fork while native rename throws native_session_missing -> pendingNativeTitle queued.
  const forked = await call('POST', `/sessions/${origin.id}/fork`, { tail: { index: tailIndex, text: tailText } })
  assert.equal(forked.status, 201)
  const forkId = forked.data.id
  const forkRemoteId = last(engine.starts).id
  const readMeta = () => {
    const db = new DatabaseSync(join(store, 'sessions.sqlite'), { readOnly: true })
    try {
      const row = db.prepare('SELECT metadata FROM sessions WHERE id=?').get(forkId) as { metadata: string }
      return JSON.parse(row.metadata) as { title?: string; nativeTitle?: string; nativeRenamed?: boolean; pendingNativeTitle?: string }
    } finally {
      db.close()
    }
  }
  assert.equal(readMeta().pendingNativeTitle, 'init (1)')
  assert.equal((await call('GET', `/sessions/${forkId}`)).data.title, 'init (1)')

  // Manual rename while still missing -> localFallback stores preferences.title AND updates pendingNativeTitle.
  assert.equal((await call('POST', `/sessions/${forkId}/rename`, { title: 'Queued Title' })).status, 200)
  assert.equal(readMeta().pendingNativeTitle, 'Queued Title')
  assert.equal((await call('GET', `/sessions/${forkId}`)).data.title, 'Queued Title')

  // Link origin as a collaborating peer to forkId and watch SSE.
  assert.equal((await call('POST', `/sessions/${origin.id}/prompt`, { text: 'delegate' })).status, 202)
  const originTool = chatTools[0]
  assert.ok(originTool)
  const rpc = await fetch(originTool.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${originTool.token}` },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'send_to_session', arguments: { sessionId: forkId, text: 'Task for fork' } },
    }),
  })
  assert.equal(rpc.status, 200)
  last(engine.turns).resolve({ stopReason: 'end_turn' })
  await setImmediate()
  await setImmediate()
  type ChatSendView = { requests?: { id: string }[]; peers?: { targetId: string; title: string }[] }
  const originAfter = (await call<Snapshot & { chatSend?: ChatSendView }>('GET', `/sessions/${origin.id}`)).data
  const requestId = originAfter.chatSend?.requests?.[0]?.id
  assert.ok(requestId)
  assert.equal((await call('POST', '/handoff/chat-send', {
    sourceSessionId: origin.id, requestId, action: 'send', targetSessionId: forkId, text: 'Task for fork',
  })).status, 200)
  for (let i = 0; i < 20 && engine.turns.length < 3; i++) await setImmediate()

  // Native transcript becomes available and turn completes -> syncNativeTitle commits title and clears overrides.
  missingNative = false
  const stream = await call('GET', `/sessions/${origin.id}/events?activity=deferred`)
  try {
    last(engine.turns).resolve({ stopReason: 'end_turn' })
    for (let i = 0; i < 20 && !readMeta().nativeRenamed; i++) await setImmediate()
    const afterSync = readMeta()
    assert.deepEqual(nativeRenames, [{ remoteId: forkRemoteId, title: 'Queued Title' }])
    assert.equal(afterSync.nativeTitle, 'Queued Title')
    assert.equal(afterSync.nativeRenamed, true)
    assert.equal(afterSync.pendingNativeTitle, undefined)
    assert.equal((await call('GET', `/sessions/${forkId}`)).data.title, 'Queued Title')

    // Local title override in preferences.json must be cleared so subsequent CLI-side title changes show through.
    const { readFile } = await import('node:fs/promises')
    const prefs = JSON.parse(await readFile(join(store, 'workspace-state', 'preferences.json'), 'utf8')) as [string, { title?: string }][]
    assert.ok(!prefs.some(([id, val]) => id === forkId && val?.title !== undefined), 'preferences.title must be cleared after native sync')

    // Peer title remains synced with the committed title.
    assert.ok(
      stream.snapshots.some(s => (s as Snapshot & { chatSend?: ChatSendView }).chatSend?.peers?.some(p => p.targetId === forkId && p.title === 'Queued Title')),
      'peer stream must retain synced title',
    )
  } finally {
    stream.close()
  }
})
