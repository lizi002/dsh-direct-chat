import assert from 'node:assert/strict'
import test from 'node:test'
import { createSessionSnapshotCache } from './session-cache.mts'
import { createSessionPrefetcher } from './session-prefetch.mts'
import type { Session } from './chat-api.mts'

class FakeEventSource {
  onmessage: ((event: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  closed = false

  emit(payload: unknown) {
    this.onmessage?.({ data: typeof payload === 'string' ? payload : JSON.stringify(payload) })
  }

  fail() {
    this.onerror?.()
  }

  close() {
    this.closed = true
  }
}

function makeSession(id: string, messageCount = 1): Session {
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
  }
}

test('prefetch stores snapshot in cache, buffers post-snapshot events, and hands off ownership on claim', async () => {
  const sources: FakeEventSource[] = []
  const cache = createSessionSnapshotCache()
  const prefetcher = createSessionPrefetcher({
    openEvents: () => {
      const es = new FakeEventSource()
      sources.push(es)
      return es as unknown as EventSource
    },
    cache,
    ttlMs: 1000,
  })

  const p1 = prefetcher.prefetch('s1')
  const p2 = prefetcher.prefetch('s1')
  assert.equal(p1, p2)
  assert.equal(sources.length, 1)

  const snap = makeSession('s1', 2)
  sources[0].emit({ type: 'snapshot', data: snap })
  const resolved = await p1
  assert.deepEqual(resolved, snap)
  assert.equal(cache.get('s1')?.id, 's1')
  assert.equal(prefetcher.hasReady('s1'), true)
  assert.deepEqual(prefetcher.peekSnapshot('s1'), snap)

  const delta = JSON.stringify({ type: 'message', data: { index: 2, message: { role: 'assistant', text: 'hi' } } })
  sources[0].emit(delta)
  const claimed = prefetcher.claim('s1')
  assert.ok(claimed)
  assert.equal(claimed.source, sources[0] as unknown as EventSource)
  assert.deepEqual(claimed.snapshot, snap)
  assert.deepEqual(claimed.buffered, [delta])
  assert.equal(claimed.errored, false)
  assert.equal(sources[0].closed, false)
  assert.equal(prefetcher.hasReady('s1'), false)
  assert.equal(prefetcher.claim('s1'), null)

  prefetcher.dispose()
})

test('peekSnapshot retains oversized session snapshots skipped by cache', async () => {
  let source!: FakeEventSource
  const cache = createSessionSnapshotCache({ maxMessagesPerSession: 2, maxTotalMessages: 2 })
  const prefetcher = createSessionPrefetcher({
    openEvents: () => {
      source = new FakeEventSource()
      return source as unknown as EventSource
    },
    cache,
    ttlMs: 1000,
  })

  const promise = prefetcher.prefetch('huge')
  const snap = makeSession('huge', 5)
  source.emit({ type: 'snapshot', data: snap })
  await promise
  assert.equal(cache.get('huge'), null)
  assert.equal(prefetcher.hasReady('huge'), true)
  assert.deepEqual(prefetcher.peekSnapshot('huge'), snap)
  prefetcher.dispose()
  assert.equal(source.closed, true)
})

test('onerror before snapshot resolves null and closes socket; onerror after snapshot flags claimed stream', async () => {
  const sources: FakeEventSource[] = []
  const cache = createSessionSnapshotCache()
  const prefetcher = createSessionPrefetcher({
    openEvents: () => {
      const es = new FakeEventSource()
      sources.push(es)
      return es as unknown as EventSource
    },
    cache,
    ttlMs: 1000,
  })

  const failedBefore = prefetcher.prefetch('bad')
  sources[0].fail()
  assert.equal(await failedBefore, null)
  assert.equal(sources[0].closed, true)
  assert.equal(prefetcher.hasReady('bad'), false)

  const okThenFail = prefetcher.prefetch('flaky')
  sources[1].emit({ type: 'snapshot', data: makeSession('flaky') })
  await okThenFail
  sources[1].fail()
  const claimed = prefetcher.claim('flaky')
  assert.ok(claimed)
  assert.equal(claimed.errored, true)
  prefetcher.dispose()
})

test('cancel closes in-flight or ready streams and TTL auto-closes unclaimed streams', async () => {
  const sources: FakeEventSource[] = []
  const cache = createSessionSnapshotCache()
  const prefetcher = createSessionPrefetcher({
    openEvents: () => {
      const es = new FakeEventSource()
      sources.push(es)
      return es as unknown as EventSource
    },
    cache,
    ttlMs: 30,
  })

  const inflight = prefetcher.prefetch('cancel-me')
  prefetcher.cancel('cancel-me')
  assert.equal(await inflight, null)
  assert.equal(sources[0].closed, true)

  const expiring = prefetcher.prefetch('ttl-me')
  sources[1].emit({ type: 'snapshot', data: makeSession('ttl-me') })
  await expiring
  assert.equal(prefetcher.hasReady('ttl-me'), true)
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(sources[1].closed, true)
  assert.equal(prefetcher.hasReady('ttl-me'), false)

  prefetcher.dispose()
})
