import assert from 'node:assert/strict'
import test from 'node:test'
import type { EngineEvents } from '../engines/types.mjs'
import { createLiveSession } from '../server/live-session.mjs'
import { createSessionEvents } from '../server/session-events.mjs'

type Harness = {
  events: ReturnType<typeof createSessionEvents>
  session: ReturnType<typeof createLiveSession>
  calls: { broadcasts: number; broadcastsGlobal: number; refresh: number; notify: number; saves: number; scheduled: number }
}

function fixture(): Harness {
  const session = createLiveSession({
    id: 'local-0123456789abcdef0123456789abcdef',
    engine: 'codex',
    cwd: '/tmp',
    messages: [],
    createdAt: 1,
    updatedAt: 1,
  })
  const calls = { broadcasts: 0, broadcastsGlobal: 0, refresh: 0, notify: 0, saves: 0, scheduled: 0 }
  const events = createSessionEvents({
    broadcast: () => { calls.broadcasts++ },
    broadcastGlobalStatus: () => { calls.broadcastsGlobal++ },
    publishMessage: () => {},
    snapshot: () => ({}),
    save: () => { calls.saves++ },
    scheduleSave: () => { calls.scheduled++ },
    setNativeTitle: () => {},
    scheduleRelease: () => {},
    notifyAgents: () => { calls.notify++ },
    refreshAgents: () => { calls.refresh++ },
    taskState: () => {},
  })
  return { events, session, calls }
}

function emitAgent(h: Harness, data: Record<string, unknown>) {
  h.events.emit(h.session, 'agent', data as unknown as EngineEvents['agent'])
}

test('native agent events project declared fields and ignore forged properties', () => {
  const h = fixture()
  emitAgent(h, { id: 'worker', name: 'Worker', status: 'running', detail: 'step 1', startedAt: 1000 })
  assert.deepEqual(h.session.record.nativeAgents, [
    { id: 'native:worker', name: 'Worker', status: 'running', detail: 'step 1', startedAt: 1000, kind: 'native' },
  ])
  assert.equal(h.calls.refresh, 1)
  assert.equal(h.calls.notify, 1)
  assert.equal(h.calls.broadcastsGlobal, 1)

  emitAgent(h, {
    id: 'worker', name: 'Renamed', status: 'completed', detail: 'done', startedAt: 1000,
    kind: 'parallel', extra: 'ignored', sessionId: 'injected', started: 7,
  })
  assert.deepEqual(h.session.record.nativeAgents, [
    { id: 'native:worker', name: 'Renamed', status: 'completed', detail: 'done', kind: 'native' },
  ])
  assert.equal(h.calls.refresh, 1)
})

test('non-string agent fields keep existing values and do not start a new run', () => {
  const h = fixture()
  emitAgent(h, { id: 'worker', name: 'Worker', status: 'in_progress', detail: 'working', startedAt: 500 })
  emitAgent(h, {
    id: 'worker', name: 42, status: 7, detail: null, startedAt: 'bad', extra: true,
  } as unknown as Record<string, unknown>)
  assert.deepEqual(h.session.record.nativeAgents, [
    { id: 'native:worker', name: 'Worker', status: 'in_progress', detail: 'working', startedAt: 500, kind: 'native' },
  ])
  assert.equal(h.session.record.nativeAgents?.[0].startedAt, 500)

  emitAgent(h, { id: 'worker' })
  assert.deepEqual(h.session.record.nativeAgents, [
    { id: 'native:worker', name: 'Worker', status: 'in_progress', detail: 'working', startedAt: 500, kind: 'native' },
  ])
  assert.equal(h.session.record.nativeAgents?.[0].startedAt, 500)
})

test('startedAt is cleared on completion and regenerated on a fresh run', () => {
  const h = fixture()
  emitAgent(h, { id: 'worker', name: 'Worker', status: 'running', startedAt: 12345 })
  emitAgent(h, { id: 'worker', name: 'Worker', status: 'in_progress', startedAt: 12345 })
  assert.equal(h.session.record.nativeAgents?.[0].startedAt, 12345)
  const before = Date.now()
  emitAgent(h, { id: 'worker', name: 'Worker', status: 'completed' })
  const row = h.session.record.nativeAgents?.[0]
  assert(row)
  assert.equal(row.startedAt, undefined)
  assert.equal('startedAt' in row, false)
  assert.equal(h.calls.refresh, 1)

  const restart = Date.now()
  emitAgent(h, { id: 'worker', name: 'Worker', status: 'running' })
  const restarted = h.session.record.nativeAgents?.[0]
  assert(restarted)
  assert.equal(typeof restarted.startedAt, 'number')
  assert.ok((restarted.startedAt ?? 0) >= restart && (restarted.startedAt ?? 0) <= Date.now())
  assert.ok((restarted.startedAt ?? 0) >= before)
  assert.equal(h.calls.refresh, 2)
})

test('repeated running updates do not refresh agents or overwrite explicit start time', () => {
  const h = fixture()
  emitAgent(h, { id: 'worker', name: 'Worker', status: 'running' })
  const startedAt = h.session.record.nativeAgents?.[0].startedAt
  assert.equal(typeof startedAt, 'number')
  emitAgent(h, { id: 'worker', name: 'Worker 2', status: 'running' })
  assert.equal(h.session.record.nativeAgents?.[0].startedAt, startedAt)
  assert.equal(h.calls.refresh, 1)
  assert.equal(h.calls.notify, 2)
})
