import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { createDirectStatusStore } from './direct-status-store.mts'

const pending = { id: 'new', source: { engine: 'cli', sessionId: 'source' }, createdAt: 1 }
const handoffs = { pending: { target: { ...pending, targetSessionId: 'target' } }, links: {} }

function fixture(t: TestContext) {
  const streams: Stream[] = []
  class Stream extends EventTarget {
    onmessage?: (message: { data: string }) => void
    onerror?: () => void
    closed = false
    constructor() { super(); streams.push(this) }
    close() { this.closed = true }
    heartbeat() { this.dispatchEvent(new Event('heartbeat')) }
    send(data: object) { this.onmessage?.({ data: JSON.stringify(data) }) }
  }
  const original = Object.getOwnPropertyDescriptor(globalThis, 'EventSource')
  Object.defineProperty(globalThis, 'EventSource', { configurable: true, value: Stream })
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'EventSource', original)
    else Reflect.deleteProperty(globalThis, 'EventSource')
  })
  const store = createDirectStatusStore()
  const warn = t.mock.method(console, 'warn', () => {})
  const info = t.mock.method(console, 'info', () => {})
  const subscribe = (listener = () => {}) => {
    const stop = store.subscribe(listener)
    t.after(stop)
    return stop
  }
  return { store, streams, subscribe, warn, info }
}

test('a silent status stream reconnects without guessing which session is running', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { store, streams, subscribe, warn, info } = fixture(t)
  const listener = t.mock.fn()
  subscribe(listener)
  const first = streams[0]
  first.send({ sessions: [{ id: 'a', state: 'running' }], petEnabled: true, nativeHandoffs: handoffs })
  const snapshot = store.getSnapshot()
  for (let i = 0; i < 4; i++) {
    t.mock.timers.tick(20_000)
    first.heartbeat()
  }
  assert.equal(streams.length, 1)
  assert.equal(listener.mock.callCount(), 1)
  assert.equal(warn.mock.callCount(), 0)
  t.mock.timers.tick(60_000)
  assert.ok(first.closed)
  assert.match(warn.mock.calls[0].arguments[0], /heartbeat timeout/)
  assert.equal(streams.length, 2)
  assert.equal(store.getSnapshot(), snapshot)
  streams[1].send({ sessions: [{ id: 'b', state: 'running' }] })
  first.send({ sessions: [], completed: { id: 'a', at: 2 } })
  first.onerror?.()
  assert.deepEqual([...store.getSnapshot().byId.keys()], ['b'])
  assert.equal(store.getSnapshot().lastCompleted, null)
  assert.equal(info.mock.callCount(), 1)
  assert.equal(listener.mock.callCount(), 2)
  t.mock.timers.tick(30_000)
  first.heartbeat()
  t.mock.timers.tick(30_000)
  assert.equal(streams.length, 3)
})

test('diagnostics report an outage once and wait for a fresh snapshot to report recovery', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { streams, subscribe, warn, info } = fixture(t)
  subscribe()
  streams[0].send({ sessions: [{ id: 'private-id', title: 'private-title', state: 'running' }] })
  streams[0].onerror?.()
  t.mock.timers.tick(3000)
  streams[1].onerror?.()
  t.mock.timers.tick(3000)
  streams[2].heartbeat()
  assert.equal(warn.mock.callCount(), 1)
  assert.match(warn.mock.calls[0].arguments[0], /connection error/)
  assert.equal(info.mock.callCount(), 0)
  streams[2].send({ sessions: [] })
  streams[2].send({ sessions: [] })
  assert.equal(info.mock.callCount(), 1)
  for (const call of [...warn.mock.calls, ...info.mock.calls]) {
    assert.doesNotMatch(JSON.stringify(call.arguments), /private-/)
  }
})

test('heartbeats cannot replace the initial snapshot or revive an unsubscribed stream', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { streams, subscribe } = fixture(t)
  const stop = subscribe()
  t.mock.timers.tick(40_000)
  streams[0].heartbeat()
  streams[0].send({ sessions: null })
  t.mock.timers.tick(20_000)
  assert.equal(streams.length, 2)
  stop()
  assert.ok(streams[1].closed)
  t.mock.timers.tick(90_000)
  assert.equal(streams.length, 2)
})

test('errors and timeouts share one retry and the final unsubscribe cancels it', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { streams, subscribe } = fixture(t)
  const stop = subscribe()
  t.mock.timers.tick(59_000)
  streams[0].onerror?.()
  const stopOther = subscribe()
  t.mock.timers.tick(1_000)
  assert.equal(streams.length, 1)
  t.mock.timers.tick(2_000)
  assert.equal(streams.length, 2)
  stop()
  streams[1].onerror?.()
  stopOther()
  t.mock.timers.tick(90_000)
  assert.equal(streams.length, 2)
})

for (const source of ['stream', 'local', 'refresh']) {
  test(`an older handoff refresh cannot erase a newer ${source} result`, async t => {
    const { store, streams, subscribe } = fixture(t)
    subscribe()
    const slow = Promise.withResolvers<Response>()
    const request = t.mock.method(globalThis, 'fetch', () => slow.promise)
    const reading = store.refreshNativeHandoffs()
    if (source === 'stream') streams[0].send({ sessions: [], nativeHandoffs: handoffs })
    else if (source === 'local') store.setNativePending('target', pending)
    else {
      request.mock.mockImplementation(async () => Response.json(handoffs))
      await store.refreshNativeHandoffs()
    }
    slow.resolve(Response.json({ pending: {}, links: {} }))
    await reading
    assert.deepEqual(store.getSnapshot().nativeHandoffs, handoffs)
  })
}

test('a failed refresh does not discard an earlier successful response', async t => {
  const { store } = fixture(t)
  const slow = Promise.withResolvers<Response>()
  const request = t.mock.method(globalThis, 'fetch', () => slow.promise)
  const reading = store.refreshNativeHandoffs()
  request.mock.mockImplementation(async () => new Response(null, { status: 503 }))
  await store.refreshNativeHandoffs()
  slow.resolve(Response.json(handoffs))
  await reading
  assert.deepEqual(store.getSnapshot().nativeHandoffs, handoffs)
})

test('closed status streams cannot overwrite a new subscription or duplicate completion signals', t => {
  const { store, streams, subscribe } = fixture(t)
  const stop = subscribe()
  stop()
  assert.ok(streams[0].closed)
  subscribe()
  streams[1].send({ sessions: [{ id: 'active', state: 'running' }], completed: { id: 'new', at: 1 } })
  const current = store.getSnapshot()
  assert.equal(current.byId.get('active')?.state, 'running')
  assert.equal(current.lastCompleted?.seq, 1)
  streams[0].send({ sessions: [], completed: { id: 'old', at: 0 } })
  assert.equal(store.getSnapshot(), current)
})

function sharedHub(t: TestContext) {
  const streams: Stream[] = []
  class Stream extends EventTarget {
    onmessage?: (message: { data: string }) => void
    onerror?: () => void
    closed = false
    constructor() { super(); streams.push(this) }
    close() { this.closed = true }
    heartbeat() { this.dispatchEvent(new Event('heartbeat')) }
    send(data: object) { this.onmessage?.({ data: JSON.stringify(data) }) }
  }
  const original = Object.getOwnPropertyDescriptor(globalThis, 'EventSource')
  Object.defineProperty(globalThis, 'EventSource', { configurable: true, value: Stream })
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'EventSource', original)
    else Reflect.deleteProperty(globalThis, 'EventSource')
  })

  type Peer = {
    name: string
    onmessage: ((event: { data: unknown }) => void) | null
    postMessage(data: unknown): void
    close(): void
  }
  const peers = new Set<Peer>()
  const createChannel = (name: string) => {
    const peer: Peer = {
      name,
      onmessage: null,
      postMessage(data: unknown) {
        const cloned = structuredClone(data)
        for (const other of [...peers]) {
          if (other !== peer && other.name === name) other.onmessage?.({ data: cloned })
        }
      },
      close() { peers.delete(peer) },
    }
    peers.add(peer)
    return peer
  }

  const values = new Map<string, string>()
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) },
    removeItem: (key: string) => { values.delete(key) },
  }
  let clock = 1_000
  const makeStore = (tabId: string) => createDirectStatusStore({
    shared: true,
    tabId,
    storage,
    createChannel,
    now: () => clock,
  })
  return {
    streams,
    storage,
    values,
    makeStore,
    advance(ms: number) { clock += ms },
    openStreams: () => streams.filter(s => !s.closed),
  }
}

test('shared tabs reuse one status stream and replay state without stale completions', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const hub = sharedHub(t)
  const tabA = hub.makeStore('a')
  const tabB = hub.makeStore('b')
  const tabC = hub.makeStore('c')

  const stopA = tabA.subscribe(() => {})
  t.after(stopA)
  assert.equal(hub.openStreams().length, 1)

  const stopB = tabB.subscribe(() => {})
  t.after(stopB)
  assert.equal(hub.streams.length, 1)

  hub.streams[0].send({ sessions: [{ id: 's1', state: 'running' }], completed: { id: 's0', at: 10 }, petEnabled: true })
  assert.equal(tabA.getSnapshot().byId.get('s1')?.state, 'running')
  assert.equal(tabB.getSnapshot().byId.get('s1')?.state, 'running')
  assert.equal(tabA.getSnapshot().lastCompleted?.id, 's0')
  assert.equal(tabB.getSnapshot().lastCompleted?.id, 's0')

  const stopC = tabC.subscribe(() => {})
  t.after(stopC)
  assert.equal(hub.streams.length, 1)
  assert.equal(tabC.getSnapshot().byId.get('s1')?.state, 'running')
  assert.equal(tabC.getSnapshot().petEnabled, true)
  assert.equal(tabC.getSnapshot().lastCompleted, null)
})

test('leader unsubscribe releases its lease and hands off to a follower', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const hub = sharedHub(t)
  const tabA = hub.makeStore('a')
  const tabB = hub.makeStore('b')

  const stopA = tabA.subscribe(() => {})
  const stopB = tabB.subscribe(() => {})
  t.after(stopB)
  assert.equal(hub.streams.length, 1)

  stopA()
  assert.ok(hub.streams[0].closed)
  assert.equal(hub.streams.length, 2)
  assert.equal(hub.openStreams().length, 1)

  hub.streams[1].send({ sessions: [{ id: 's2', state: 'done' }] })
  assert.equal(tabB.getSnapshot().byId.get('s2')?.state, 'done')
})

test('follower takes over after dead-lease hello timeout', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const hub = sharedHub(t)
  hub.storage.setItem('dsh-direct-chat:status-leader:v1', JSON.stringify({ owner: 'dead', expiresAt: 13_000 }))
  const follower = hub.makeStore('b')
  const stopFollower = follower.subscribe(() => {})
  t.after(stopFollower)
  assert.equal(hub.streams.length, 0)

  hub.advance(1_500)
  t.mock.timers.tick(1_500)
  assert.equal(hub.streams.length, 1)
  assert.equal(hub.openStreams().length, 1)
})

test('follower silence timeout waits 15s after last leader frame before taking over', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const hub = sharedHub(t)
  let silentPeer: { onmessage: ((ev: { data: unknown }) => void) | null; postMessage(msg: unknown): void; close(): void } | null = null
  const peers = new Set<{ onmessage: ((ev: { data: unknown }) => void) | null; postMessage(msg: unknown): void; close(): void }>()
  const createChannel = () => {
    const p = {
      onmessage: null as ((ev: { data: unknown }) => void) | null,
      postMessage(data: unknown) {
        for (const other of [...peers]) if (other !== p) other.onmessage?.({ data: structuredClone(data) })
      },
      close() { peers.delete(p) },
    }
    peers.add(p)
    return p
  }
  silentPeer = createChannel()
  silentPeer.onmessage = ({ data }) => {
    if (data && typeof data === 'object' && (data as { type?: string }).type === 'hello') {
      silentPeer?.postMessage({ type: 'frame', owner: 'leader-a', frame: { sessions: [{ id: 's9', state: 'running' }] } })
    }
  }
  const storage = {
    data: new Map<string, string>([['dsh-direct-chat:status-leader:v1', JSON.stringify({ owner: 'leader-a', expiresAt: 50_000 })]]),
    getItem(k: string) { return this.data.get(k) ?? null },
    setItem(k: string, v: string) { this.data.set(k, v) },
    removeItem(k: string) { this.data.delete(k) },
  }
  const follower = createDirectStatusStore({ shared: true, tabId: 'follower-b', storage, createChannel, now: () => 1_000 })
  const stop = follower.subscribe(() => {})
  t.after(stop)
  t.after(() => silentPeer?.close())
  assert.equal(hub.streams.length, 0)
  assert.equal(follower.getSnapshot().byId.get('s9')?.state, 'running')
  t.mock.timers.tick(14_999)
  assert.equal(hub.streams.length, 0)
  t.mock.timers.tick(1)
  assert.equal(hub.streams.length, 1)
})

test('split-brain leaders converge on the lexicographically smallest tabId', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const hub = sharedHub(t)
  const listeners = new Map<string, (ev: { data: unknown }) => void>()
  const queued: { id: string; msg: unknown }[] = []
  let deliver = false
  const makeDeferredChannel = (id: string) => {
    let handler: ((ev: { data: unknown }) => void) | null = null
    return {
      get onmessage() { return handler },
      set onmessage(fn) {
        handler = fn
        if (fn) listeners.set(id, fn)
        else listeners.delete(id)
      },
      postMessage(data: unknown) {
        const cloned = structuredClone(data)
        if (!deliver) { queued.push({ id, msg: cloned }); return }
        for (const [peerId, fn] of listeners) {
          if (peerId !== id) fn({ data: cloned })
        }
      },
      close() { listeners.delete(id) },
    }
  }
  const storeA = createDirectStatusStore({ shared: true, tabId: 'a', storage: hub.storage, createChannel: () => makeDeferredChannel('a'), now: () => 1_000 })
  const storeB = createDirectStatusStore({ shared: true, tabId: 'b', storage: hub.storage, createChannel: () => makeDeferredChannel('b'), now: () => 1_000 })
  const stopA = storeA.subscribe(() => {})
  t.after(stopA)
  hub.values.clear()
  const stopB = storeB.subscribe(() => {})
  t.after(stopB)
  assert.equal(hub.openStreams().length, 2)
  deliver = true
  for (const item of queued.splice(0)) {
    for (const [peerId, fn] of listeners) {
      if (peerId !== item.id) fn({ data: item.msg })
    }
  }
  assert.equal(hub.openStreams().length, 1)
  assert.ok(!hub.streams[0].closed)
  assert.ok(hub.streams[1].closed)
})
