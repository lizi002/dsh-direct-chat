import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { autoPrepareKey, createAutoPrepareController, shouldAutoPrepare, type AutoPrepareInput } from './auto-prepare.mts'

function baseInput(overrides: Partial<AutoPrepareInput> = {}): AutoPrepareInput {
  return {
    id: 'session-1',
    blank: false,
    ready: true,
    readOnly: false,
    busy: false,
    pending: null,
    nativeConflict: false,
    draftConfigBlocked: false,
    connectionError: '',
    openFailure: '',
    composerReady: false,
    engineDisabled: false,
    engineInstalled: true,
    hasModelOptions: false,
    accountId: 'default',
    configId: 'default',
    ...overrides,
  }
}

function createTimers() {
  let nextId = 1
  const queue = new Map<number, () => void>()
  return {
    setTimer: (fn: () => void, _ms: number) => {
      const id = nextId++
      queue.set(id, fn)
      return id
    },
    clearTimer: (id: unknown) => {
      queue.delete(id as number)
    },
    flush() {
      for (const [id, fn] of [...queue.entries()]) {
        queue.delete(id)
        fn()
      }
    },
    get pendingCount() {
      return queue.size
    },
  }
}

test('shouldAutoPrepare enforces every guard flag', () => {
  assert.equal(shouldAutoPrepare(baseInput()), true)
  const blocked: Partial<AutoPrepareInput>[] = [
    { id: undefined },
    { blank: true },
    { ready: false },
    { readOnly: true },
    { busy: true },
    { pending: 'prompt' },
    { nativeConflict: true },
    { draftConfigBlocked: true },
    { connectionError: 'disconnected' },
    { openFailure: 'failed' },
    { composerReady: true },
    { engineDisabled: true },
    { engineInstalled: false },
    { hasModelOptions: true },
  ]
  for (const override of blocked) {
    assert.equal(shouldAutoPrepare(baseInput(override)), false, `Expected false for ${JSON.stringify(override)}`)
  }
})

test('debounces session switches so only the settled session is prepared', async () => {
  const timers = createTimers()
  const calls: string[] = []
  const controller = createAutoPrepareController({
    delayMs: 250,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    prepare: async id => { calls.push(id) },
  })

  controller.sync(baseInput({ id: 'first' }))
  assert.equal(calls.length, 0)
  assert.equal(timers.pendingCount, 1)

  controller.sync(baseInput({ id: 'second' }))
  assert.equal(timers.pendingCount, 1)
  timers.flush()
  await setImmediate()

  assert.deepEqual(calls, ['second'])
  assert.equal(controller.getSnapshot().activeId, null)
  controller.dispose()
})

test('deduplicates failures per binding and retries once when account or config changes', async () => {
  const timers = createTimers()
  const calls: string[] = []
  const controller = createAutoPrepareController({
    delayMs: 250,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    prepare: async id => {
      calls.push(id)
      throw new Error('CLI unavailable')
    },
  })

  controller.sync(baseInput({ id: 's1', accountId: 'default', configId: 'default' }))
  timers.flush()
  assert.equal(controller.getSnapshot().activeId, 's1')
  await setImmediate()
  assert.equal(controller.getSnapshot().activeId, null)
  assert.deepEqual(calls, ['s1'])

  // Same binding must not retry on re-render
  controller.sync(baseInput({ id: 's1', accountId: 'default', configId: 'default' }))
  assert.equal(timers.pendingCount, 0)

  // Manual attempt suppresses auto-prepare for a new binding
  controller.markAttempted(autoPrepareKey('s1', 'work', 'default'))
  controller.sync(baseInput({ id: 's1', accountId: 'work', configId: 'default' }))
  assert.equal(timers.pendingCount, 0)

  // Switching configId triggers a single new prepare
  controller.sync(baseInput({ id: 's1', accountId: 'work', configId: 'review' }))
  timers.flush()
  await setImmediate()
  assert.deepEqual(calls, ['s1', 's1'])
  controller.dispose()
})

test('aborts in-flight prepare on competing state changes and publishes capabilities when settled', async () => {
  const timers = createTimers()
  const prepared: { id: string; capabilities: unknown }[] = []
  const signals: AbortSignal[] = []
  const resolvers: (() => void)[] = []

  const controller = createAutoPrepareController({
    delayMs: 0,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    prepare: (id, signal) => new Promise(resolve => {
      signals.push(signal)
      resolvers.push(() => resolve({ capabilities: { image: true } }))
    }),
    onPrepared: (id, capabilities) => { prepared.push({ id, capabilities }) },
  })

  // Abort when user starts sending (pending becomes non-null)
  controller.sync(baseInput({ id: 's1' }))
  assert.equal(controller.getSnapshot().activeId, 's1')
  await setImmediate()
  assert.equal(signals.length, 1)
  assert.equal(signals[0].aborted, false)

  controller.sync(baseInput({ id: 's1', pending: 'prompt' }))
  assert.equal(signals[0].aborted, true)
  assert.equal(controller.getSnapshot().activeId, null)
  resolvers[0]()
  await setImmediate()
  assert.equal(prepared.length, 0)

  // Succeed on a new session -> onPrepared receives capabilities
  controller.sync(baseInput({ id: 's2' }))
  await setImmediate()
  assert.equal(signals.length, 2)
  resolvers[1]()
  await setImmediate()
  assert.deepEqual(prepared, [{ id: 's2', capabilities: { image: true } }])
  assert.equal(controller.getSnapshot().activeId, null)

  // Also abort when options arrive via SSE
  controller.sync(baseInput({ id: 's3' }))
  await setImmediate()
  controller.sync(baseInput({ id: 's3', hasModelOptions: true }))
  assert.equal(signals[2].aborted, true)
  resolvers[2]()
  await setImmediate()
  assert.equal(prepared.length, 1)
  controller.dispose()
})
