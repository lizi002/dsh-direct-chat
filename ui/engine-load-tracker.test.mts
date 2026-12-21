import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { CatalogEngine, EngineFeatures } from './engine-catalog.mts'
import { createEngineLoadTracker } from './engine-load-tracker.mts'

function makeFeatures(overrides: Partial<EngineFeatures> = {}): EngineFeatures {
  return {
    builtin: false,
    history: true,
    fork: false,
    steer: false,
    accountUsage: false,
    sessionConfig: false,
    dshProvider: false,
    dshGranted: false,
    isolation: false,
    summarize: false,
    terminalResume: false,
    cliManage: false,
    sideQuestion: false,
    ...overrides,
  }
}

function makeEngine(id: string, overrides: Partial<CatalogEngine> = {}): CatalogEngine {
  return {
    id,
    label: id.toUpperCase(),
    features: makeFeatures(),
    ...overrides,
  }
}

function createClock() {
  let current = 1000
  let nextId = 1
  const timers = new Map<number, { at: number; fn: () => void }>()
  return {
    now: () => current,
    setTimer: (fn: () => void, ms: number) => {
      const id = nextId++
      timers.set(id, { at: current + ms, fn })
      return id
    },
    clearTimer: (id: unknown) => {
      timers.delete(id as number)
    },
    advance(ms: number) {
      current += ms
      for (const [id, entry] of [...timers.entries()]) {
        if (entry.at <= current) {
          timers.delete(id)
          entry.fn()
        }
      }
    },
  }
}

test('initial syncStatus ignores existing engines; initial syncCatalog surfaces unseen external engines only', () => {
  const tracker = createEngineLoadTracker()
  let notifications = 0
  tracker.subscribe(() => { notifications++ })

  tracker.syncStatus(['agy', 'opencode', 'seen-ext'])
  assert.deepEqual(tracker.getSnapshot(), [])
  assert.equal(notifications, 0)

  const builtin = makeEngine('agy', { features: makeFeatures({ builtin: true }) })
  const unseen = makeEngine('opencode')
  const seen = makeEngine('seen-ext')

  tracker.syncCatalog(
    { status: 'ready', engines: [builtin, unseen, seen] },
    new Set(['seen-ext']),
  )

  const cards = tracker.getSnapshot()
  assert.equal(cards.length, 1)
  assert.equal(cards[0].engineId, 'opencode')
  assert.equal(cards[0].phase, 'ready')
  assert.equal(cards[0].source, 'cold')
  assert.equal(cards[0].engine, unseen)
  assert.equal(notifications, 1)

  // Calling again with identical references must not re-publish.
  tracker.syncCatalog(
    { status: 'ready', engines: [builtin, unseen, seen] },
    new Set(['seen-ext']),
  )
  assert.equal(notifications, 1)
  tracker.dispose()
})

test('live hot-load emits loading, respects minLoadingMs, and updates ready engine snapshot', () => {
  const clock = createClock()
  const tracker = createEngineLoadTracker({
    minLoadingMs: 350,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  })
  tracker.syncStatus(['agy'])
  tracker.syncCatalog({ status: 'ready', engines: [makeEngine('agy', { features: makeFeatures({ builtin: true }) })] }, new Set())

  // Live register new engine
  tracker.syncStatus(['agy', 'pi-agent'])
  let cards = tracker.getSnapshot()
  assert.equal(cards.length, 1)
  assert.equal(cards[0].engineId, 'pi-agent')
  assert.equal(cards[0].phase, 'loading')
  assert.equal(cards[0].source, 'live')

  // Catalog arrives quickly (100ms later) — card stays loading until minLoadingMs
  clock.advance(100)
  const initialExt = makeEngine('pi-agent', {
    dshGrantable: true,
    dshGranted: false,
    features: makeFeatures({ dshProvider: true, dshGranted: false }),
  })
  tracker.syncCatalog({ status: 'ready', engines: [initialExt] }, new Set())
  assert.equal(tracker.getSnapshot()[0].phase, 'loading')

  // Updated engine arrives before timer fires (e.g. DSH granted already)
  clock.advance(100)
  const updatedExt = makeEngine('pi-agent', {
    dshGrantable: true,
    dshGranted: true,
    features: makeFeatures({ dshProvider: true, dshGranted: true }),
  })
  tracker.syncCatalog({ status: 'ready', engines: [updatedExt] }, new Set())
  assert.equal(tracker.getSnapshot()[0].phase, 'loading')

  // Advance past remaining 150ms
  clock.advance(150)
  cards = tracker.getSnapshot()
  assert.equal(cards[0].phase, 'ready')
  assert.equal(cards[0].engine, updatedExt)

  // Subsequent live refresh updates engine reference in-place
  const refreshedExt = makeEngine('pi-agent', {
    dshGrantable: true,
    dshGranted: false,
    features: makeFeatures({ dshProvider: true, dshGranted: false }),
  })
  tracker.syncCatalog({ status: 'ready', engines: [refreshedExt] }, new Set())
  assert.equal(tracker.getSnapshot()[0].engine, refreshedExt)
  tracker.dispose()
})

test('unregistering removes active card and clears session dismissal for future re-enable', () => {
  const tracker = createEngineLoadTracker({ minLoadingMs: 0 })
  tracker.syncStatus(['agy', 'opencode'])
  const opencode = makeEngine('opencode')
  tracker.syncCatalog({ status: 'ready', engines: [opencode] }, new Set())
  assert.equal(tracker.getSnapshot().length, 1)

  tracker.dismiss('opencode')
  assert.equal(tracker.getSnapshot().length, 0)

  // Still suppressed during same session while registered
  tracker.syncCatalog({ status: 'ready', engines: [opencode] }, new Set())
  assert.equal(tracker.getSnapshot().length, 0)

  // Unregister and re-register -> live loading flow appears again
  tracker.syncStatus(['agy'])
  tracker.syncCatalog({ status: 'ready', engines: [] }, new Set())
  tracker.syncStatus(['agy', 'opencode'])
  assert.equal(tracker.getSnapshot().length, 1)
  assert.equal(tracker.getSnapshot()[0].phase, 'loading')
  assert.equal(tracker.getSnapshot()[0].source, 'live')

  tracker.syncCatalog({ status: 'ready', engines: [opencode] }, new Set())
  assert.equal(tracker.getSnapshot()[0].phase, 'ready')
  tracker.dispose()
})

test('catalog error during live load transitions to error and retry recovers to ready', () => {
  const tracker = createEngineLoadTracker({ minLoadingMs: 0 })
  tracker.syncStatus(['agy'])
  tracker.syncStatus(['agy', 'broken'])
  assert.equal(tracker.getSnapshot()[0].phase, 'loading')

  tracker.syncCatalog({ status: 'error', engines: [] }, new Set())
  assert.equal(tracker.getSnapshot()[0].phase, 'error')

  tracker.retry('broken')
  assert.equal(tracker.getSnapshot()[0].phase, 'loading')

  const recovered = makeEngine('broken')
  tracker.syncCatalog({ status: 'ready', engines: [recovered] }, new Set())
  assert.equal(tracker.getSnapshot()[0].phase, 'ready')
  assert.equal(tracker.getSnapshot()[0].engine, recovered)
  tracker.dispose()
})
