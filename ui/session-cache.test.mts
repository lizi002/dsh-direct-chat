import assert from 'node:assert/strict'
import test from 'node:test'
import { createSessionSnapshotCache } from './session-cache.mts'
import type { Session } from './chat-api.mts'

function makeSession(id: string, messageCount: number, overrides: Partial<Session> = {}): Session {
  return {
    id,
    engine: 'codex',
    cwd: '/work/app',
    title: `Title ${id}`,
    composerReady: true,
    messages: Array.from({ length: messageCount }, (_, i) => ({ role: 'user', text: `${id}-${i}` })),
    updates: [],
    queue: [],
    options: [],
    configId: 'default',
    nativeConflict: false,
    canFork: true,
    archived: false,
    ...overrides,
  }
}

test('session cache enforces maxEntries LRU order and updates recency on get', () => {
  const cache = createSessionSnapshotCache({ maxEntries: 2, maxMessagesPerSession: 100, maxTotalMessages: 100 })
  cache.set(makeSession('a', 2))
  cache.set(makeSession('b', 2))
  assert.equal(cache.get('a')?.id, 'a')
  cache.set(makeSession('c', 2))
  assert.equal(cache.get('b'), null)
  assert.equal(cache.get('a')?.id, 'a')
  assert.equal(cache.get('c')?.id, 'c')
})

test('session cache enforces maxTotalMessages and skips huge snapshots while retaining metadata', () => {
  const cache = createSessionSnapshotCache({ maxEntries: 10, maxMessagesPerSession: 5, maxTotalMessages: 7 })
  cache.set(makeSession('a', 4))
  cache.set(makeSession('b', 4))
  assert.equal(cache.get('a'), null)
  assert.equal(cache.get('b')?.id, 'b')
  assert.equal(cache.getMeta('a')?.title, 'Title a')

  cache.setMeta({ id: 'b', engine: 'codex', cwd: '/work/app', title: 'Title b', accountLabel: 'Work', configName: 'Review' })
  cache.set(makeSession('b', 9))
  assert.equal(cache.get('b'), null)
  const meta = cache.getMeta('b')
  assert.equal(meta?.title, 'Title b')
  assert.equal(meta?.accountLabel, 'Work')
  assert.equal(meta?.configName, 'Review')
})

test('session cache strips settled updates, keeps small busy updates, and evicts cleanly', () => {
  const cache = createSessionSnapshotCache()
  const sampleUpdate = { sessionUpdate: 'plan', entries: [] } as unknown as NonNullable<Session['updates']>[number]
  cache.set(makeSession('settled', 1, { busy: false, updates: [sampleUpdate] }))
  assert.deepEqual(cache.get('settled')?.updates, [])

  cache.set(makeSession('busy-small', 1, { busy: true, updates: [sampleUpdate] }))
  assert.equal(cache.get('busy-small')?.updates?.length, 1)

  cache.set(makeSession('busy-big', 1, { busy: true, updates: Array.from({ length: 65 }, () => sampleUpdate) }))
  assert.deepEqual(cache.get('busy-big')?.updates, [])

  cache.evict(['settled', 'busy-small'])
  assert.equal(cache.get('settled'), null)
  assert.equal(cache.getMeta('settled'), null)
  assert.equal(cache.get('busy-small'), null)
  assert.equal(cache.get('busy-big')?.id, 'busy-big')

  cache.clear()
  assert.equal(cache.get('busy-big'), null)
  assert.equal(cache.getMeta('busy-big'), null)
})
