import assert from 'node:assert/strict'
import { test } from 'node:test'
import { recentDshMessages, resolveDshMessage } from '../server/dsh-message-source.mts'
import { draftContext } from '../server/message-draft.mts'

type Context = Parameters<typeof resolveDshMessage>[0]
type Live = NonNullable<ReturnType<NonNullable<Context['sessions']>['get']>>
type Event = Awaited<ReturnType<Live['readEvents']>>[number]
type Surface = Awaited<ReturnType<NonNullable<Context['sessionQuery']>['readSurface']>>
const id = 'synthetic-dsh'
const text = 'Selected answer'
const locator = {seq: 10_000, messageId: 'selected'}
const conflict = {status: 409}
const event = (type: string, data: Event['data'] = {}): Event => ({type, data})
const message = (id: string, kind: string, text: string) => ({id, source: {kind}, content: [{type: 'text', text}]})

function fixture() {
  const end = locator.seq + 1
  const latest = 20_000
  const title = latest - 1
  const model = latest - 2
  const nodes = [locator.seq - 1, 15, locator.seq] // A replacement can put seqs out of log order.
  const events = new Map<number, Event>([
    [15, event('user/message', message('prompt', 'user', 'Visible prompt'))],
    [16, event('user/message', message('hidden', 'user', 'Compacted prompt'))],
    [locator.seq - 1, event('user/message', message('follow-up', 'user', 'Visible follow-up'))],
    [locator.seq, event('assistant/message', {turn: 1, message: {...message(locator.messageId, 'model', text),
      content: [{type: 'reasoning', text: 'Private reasoning'}, {type: 'text', text}]}})],
    [end, event('turn/end', {turn: 1, reason: {kind: 'stop'}})],
    [model, event('request/context', {provider: 'fixture-provider', model: 'fixture-model'})],
    [title, event('session/title', {title: 'Latest title'})],
    [latest, event('turn/end', {turn: 2, reason: {kind: 'stop'}})],
  ])
  const reads: [number, number][] = []
  const live: Live = {header: {id, cwd: '/synthetic'}, seq: latest + 1, surface: {nodes},
    async readEvents(from, to) {
      reads.push([from, to])
      return Array.from({length: to - from}, (_, offset) => events.get(from + offset) ?? event('assistant/attempt'))
    }}
  let current: Live | undefined = live
  const archived: string[] = []
  const controller = new AbortController()
  const sessionQuery: NonNullable<Context['sessionQuery']> = {
    async readSurface() { throw Error('Unexpected cold read') },
  }
  const ctx = {sessions: {get: () => current}, workspaceRegistry: {archivedSessionIds: archived}, sessionQuery}
  const resolve = (options: {locator?: typeof locator; role?: string; text?: string; draft?: boolean} = {}) =>
    resolveDshMessage(ctx, id, options.locator ?? locator, options.role ?? 'assistant', options.text ?? text, controller.signal, options.draft)
  const rowsRead = () => reads.reduce((sum, [from, to]) => sum + to - from, 0)
  return {ctx, live, reads, rowsRead, events, nodes, end, title, model, latest, archived, controller, resolve,
    replace(next: Live | undefined) { current = next }}
}

test('live validation rejects hidden or out-of-range locators without I/O and mismatches with one event', async () => {
  const f = fixture()
  for (const seq of [-1, 16, f.live.seq, Infinity]) {
    await assert.rejects(f.resolve({locator: {...locator, seq}}), conflict)
  }
  assert.deepEqual(f.reads, [])
  for (const options of [{locator: {...locator, messageId: 'wrong'}}, {text: 'Private reasoning'}, {role: 'user'}]) {
    f.reads.length = 0
    await assert.rejects(f.resolve(options), conflict)
    assert.deepEqual(f.reads, [[locator.seq, locator.seq + 1]])
  }
  for (const invalid of [event('assistant/message', {interrupted: true, message: message(locator.messageId, 'model', text)}),
    event('assistant/message', {message: message(locator.messageId, 'system', text)}),
    event('assistant/message', {message: {...message(locator.messageId, 'model', text), content: [{type: 'image'}]}})]) {
    f.reads.length = 0
    f.events.set(locator.seq, invalid)
    await assert.rejects(f.resolve(), conflict)
    assert.deepEqual(f.reads, [[locator.seq, locator.seq + 1]])
  }
})

test('a live send reads the selection, its closing turn and the current tail, not the intervening history', async () => {
  const f = fixture()
  const result = await f.resolve()
  assert.deepEqual(result.source, {id, cwd: '/synthetic', engine: 'native', title: 'Latest title'})
  assert.equal(result.draft, undefined)
  result.check()
  assert.equal(f.rowsRead(), 129)
  assert.deepEqual(f.reads, [[locator.seq, locator.seq + 1], [f.end, f.end + 64], [f.live.seq - 64, f.live.seq]])
})

test('assistant verification crosses batches but rejects invalid closures and later busy turns', async () => {
  for (const invalid of [event('turn/end', {turn: 2, reason: {kind: 'stop'}}),
    event('turn/end', {turn: 1, reason: {kind: 'interrupted'}}), event('turn/end', {turn: 1, reason: {kind: 'aborted'}}),
    event('turn/start', {turn: 2}), event('assistant/message'), event('turn/end', {turn: 1})]) {
    const f = fixture()
    f.events.delete(f.end)
    f.events.set(f.end + 130, invalid)
    await assert.rejects(f.resolve(), conflict)
    assert.ok(f.reads.every(([from, to]) => from >= locator.seq && to - from <= 64))
  }
  const f = fixture()
  f.events.delete(f.end)
  f.events.set(f.end + 130, event('turn/end', {turn: 1, reason: {kind: 'stop'}}))
  await f.resolve()
  f.events.set(f.latest - 130, event('turn/start', {turn: 3}))
  f.events.delete(f.latest)
  await assert.rejects(f.resolve(), conflict)
  await assert.rejects(f.resolve({role: 'user', text: 'Visible prompt', locator: {seq: 15, messageId: 'prompt'}}), conflict)
})

test('draft reads visible context in log order and finds the latest valid model and title', async () => {
  const f = fixture()
  f.events.set(f.title, event('session/title', {title: ''}))
  f.events.set(f.title - 130, event('session/title', {title: 'Earlier title'}))
  f.events.set(f.model, event('request/context', {provider: 'incomplete'}))
  f.events.set(f.model - 130, event('request/header', {header: {config: {provider: 'older', model: 'valid'}}}))
  const result = await f.resolve({draft: true})
  assert.equal(result.source.title, 'Earlier title')
  assert.deepEqual(result.draft, {modelSpec: {provider: 'older', model: 'valid'}, context: [
    {role: 'user', text: 'Visible prompt'}, {role: 'user', text: 'Visible follow-up'}, {role: 'assistant', text},
  ]})
  assert.ok(f.reads.every(([from, to]) => to <= 16 || from > 16), 'must not read the compacted prompt')
  assert.ok(f.reads.every(([from, to]) => to - from <= 64))
})

test('draft parity with local limits: skip commands and stop at the row or text budget', async () => {
  for (const size of [20, 15_000]) {
    const f = fixture()
    const rows = Array.from({length: 32}, (_, i) => ({role: 'user', text: i === 30 ? '/synthetic' : `${i}:` + 'x'.repeat(size)}))
    const start = locator.seq - rows.length
    rows.push({role: 'assistant', text})
    f.nodes.splice(0, f.nodes.length, ...rows.map((_, i) => start + i))
    for (let i = 0; i < rows.length - 1; i++) f.events.set(start + i, event('user/message', message(String(i), 'user', rows[i].text)))
    const {draft} = await f.resolve({draft: true})
    assert.ok(draft)
    assert.deepEqual(draft.context, draftContext(rows.length - 1, i => rows[i]))
    const priorReads = f.reads.filter(([from]) => from < locator.seq)
    assert.equal(priorReads.length, size === 20 ? 24 : 3)
    assert.ok(priorReads.every(([from, to]) => to === from + 1))
  }
})

test('missing title falls back to DSH and missing model does not create a draft', async () => {
  const f = fixture()
  f.events.delete(f.title)
  f.events.delete(f.model)
  const result = await f.resolve({draft: true})
  assert.equal(result.source.title, 'DSH')
  assert.equal(result.draft, undefined)
  assert.ok(f.reads.every(([from, to]) => to - from <= 64))
})

test('live validation and the returned commit guard reject changed owners, logs, and archive or abort', async () => {
  for (const change of [(f: ReturnType<typeof fixture>) => { f.live.seq++ },
    (f: ReturnType<typeof fixture>) => { f.replace({...f.live}) },
    (f: ReturnType<typeof fixture>) => { f.archived.push(id) },
    (f: ReturnType<typeof fixture>) => { f.controller.abort() }]) {
    const f = fixture()
    const result = await f.resolve()
    change(f)
    assert.throws(result.check, f.controller.signal.aborted ? {name: 'AbortError'} : conflict)
    const inFlight = fixture()
    const pending = inFlight.resolve()
    change(inFlight)
    await assert.rejects(pending, inFlight.controller.signal.aborted ? {name: 'AbortError'} : conflict)
    assert.deepEqual(inFlight.reads, [[locator.seq, locator.seq + 1]])
  }
  const short = fixture()
  short.live.readEvents = async () => []
  await assert.rejects(short.resolve(), conflict)
})

test('cold validation checks the paired observation and disposes it on success or mismatch', async () => {
  const f = fixture()
  f.replace(undefined)
  let capturedThroughSeq = f.latest
  let disposed = 0
  f.ctx.sessionQuery.readSurface = async () => ({session: f.live.header, capturedThroughSeq,
    events: [{...f.events.get(locator.seq)!, seq: locator.seq}]})
  f.ctx.sessionQuery.observeSession = async (_id, {signal, projectionMode}) => {
    assert.equal(signal, f.controller.signal)
    assert.equal(projectionMode, 'none')
    return {header: f.live.header, cursor: f.latest, data: f.live, [Symbol.dispose]() { disposed++ }}
  }
  const result = await f.resolve()
  assert.equal(disposed, 1)
  result.check()
  f.replace(f.live)
  assert.throws(result.check, conflict)
  f.replace(undefined)
  f.reads.length = 0
  capturedThroughSeq--
  await assert.rejects(f.resolve(), conflict)
  assert.equal(disposed, 2)
  assert.deepEqual(f.reads, [])
  f.ctx.sessionQuery.readSurface = async () => {
    throw Object.assign(Error('Missing synthetic session'), {code: 'SESSION_QUERY_SESSION_NOT_FOUND'})
  }
  await assert.rejects(f.resolve(), {status: 404})
  assert.equal(disposed, 3)
})

test('cold recent read honors cancellation before and after the non-cancellable host surface call', async () => {
  const controller = new AbortController()
  const pending = Promise.withResolvers<Surface>()
  let reads = 0
  const ctx = {workspaceRegistry: {archivedSessionIds: []}, sessionQuery: {readSurface() { reads++; return pending.promise }}}
  const read = () => recentDshMessages(ctx, id, '/synthetic', controller.signal)
  const result = read()
  controller.abort()
  await assert.rejects(read(), {name: 'AbortError'})
  assert.equal(reads, 1)
  pending.resolve({session: {id, cwd: '/synthetic'}, capturedThroughSeq: null, events: []})
  await assert.rejects(result, {name: 'AbortError'})
})
