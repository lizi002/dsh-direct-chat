import { isExternalEngine, type CatalogEngine } from './engine-catalog.mts'

export type EngineLoadPhase = 'loading' | 'ready' | 'error'

export type EngineLoadCard = {
  engineId: string
  phase: EngineLoadPhase
  engine?: CatalogEngine
  source: 'live' | 'cold'
  startedAt: number
}

export type EngineLoadTrackerOptions = {
  minLoadingMs?: number
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (id: unknown) => void
}

type CatalogSnapshot = {
  engines: readonly CatalogEngine[]
  status: 'idle' | 'loading' | 'ready' | 'error'
}

type PendingReady = {
  timer: unknown
  engine: CatalogEngine
}

export function createEngineLoadTracker(options: EngineLoadTrackerOptions = {}) {
  const minLoadingMs = options.minLoadingMs ?? 350
  const now = options.now ?? (() => Date.now())
  const setTimer = options.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms))
  const clearTimer = options.clearTimer ?? ((id: unknown) => clearTimeout(id as ReturnType<typeof setTimeout>))

  let knownStatusIds: Set<string> | null = null
  let cards: readonly EngineLoadCard[] = []
  const dismissedInSession = new Set<string>()
  const readyTimers = new Map<string, PendingReady>()
  const listeners = new Set<() => void>()

  const publish = (next: readonly EngineLoadCard[]) => {
    cards = next
    for (const listener of listeners) listener()
  }

  const cancelTimer = (engineId: string) => {
    const pending = readyTimers.get(engineId)
    if (!pending) return
    readyTimers.delete(engineId)
    clearTimer(pending.timer)
  }

  const scheduleReady = (engineId: string, engine: CatalogEngine, delayMs: number) => {
    const existing = readyTimers.get(engineId)
    if (existing) {
      existing.engine = engine
      return
    }
    const entry: PendingReady = {
      engine,
      timer: setTimer(() => {
        readyTimers.delete(engineId)
        const index = cards.findIndex(card => card.engineId === engineId)
        if (index === -1) return
        const current = cards[index]
        if (current.phase !== 'loading') return
        const next = cards.slice()
        next[index] = { ...current, phase: 'ready', engine: entry.engine }
        publish(next)
      }, delayMs),
    }
    readyTimers.set(engineId, entry)
  }

  return {
    getSnapshot: () => cards,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    syncStatus(engineIds: readonly string[] | undefined) {
      if (!engineIds) return
      const nextSet = new Set(engineIds)
      if (knownStatusIds === null) {
        knownStatusIds = nextSet
        return
      }
      let nextCards = cards.slice()
      let changed = false

      for (const id of knownStatusIds) {
        if (nextSet.has(id)) continue
        cancelTimer(id)
        dismissedInSession.delete(id)
        const index = nextCards.findIndex(card => card.engineId === id)
        if (index !== -1) {
          nextCards.splice(index, 1)
          changed = true
        }
      }

      for (const id of nextSet) {
        if (knownStatusIds.has(id)) continue
        cancelTimer(id)
        dismissedInSession.delete(id)
        const card: EngineLoadCard = { engineId: id, phase: 'loading', source: 'live', startedAt: now() }
        const index = nextCards.findIndex(item => item.engineId === id)
        if (index === -1) nextCards.push(card)
        else nextCards[index] = card
        changed = true
      }

      knownStatusIds = nextSet
      if (changed) publish(nextCards)
    },
    syncCatalog(catalog: CatalogSnapshot, persistedDismissed: ReadonlySet<string>) {
      const byId = new Map(catalog.engines.map(engine => [engine.id, engine]))
      const nextCards: EngineLoadCard[] = []
      let changed = false

      for (const card of cards) {
        const engine = byId.get(card.engineId)
        if (card.phase === 'loading' || (card.phase === 'error' && catalog.status === 'ready')) {
          if (engine?.features) {
            const elapsed = now() - card.startedAt
            const remaining = Math.max(0, minLoadingMs - elapsed)
            if (remaining === 0) {
              cancelTimer(card.engineId)
              nextCards.push({ ...card, phase: 'ready', engine })
              changed = true
            } else {
              if (card.phase === 'error') {
                nextCards.push({ ...card, phase: 'loading', startedAt: now() })
                changed = true
              } else {
                nextCards.push(card)
              }
              scheduleReady(card.engineId, engine, remaining)
            }
            continue
          }
          if (catalog.status === 'error' && card.phase === 'loading') {
            cancelTimer(card.engineId)
            nextCards.push({ ...card, phase: 'error' })
            changed = true
            continue
          }
          nextCards.push(card)
          continue
        }

        // card.phase === 'ready'
        if (engine) {
          if (engine !== card.engine) {
            nextCards.push({ ...card, engine })
            changed = true
          } else {
            nextCards.push(card)
          }
        } else if (catalog.status === 'ready') {
          cancelTimer(card.engineId)
          changed = true
        } else {
          nextCards.push(card)
        }
      }

      if (catalog.status === 'ready') {
        for (const engine of catalog.engines) {
          if (!isExternalEngine(engine) || !engine.features) continue
          if (persistedDismissed.has(engine.id) || dismissedInSession.has(engine.id)) continue
          if (nextCards.some(card => card.engineId === engine.id)) continue
          nextCards.push({ engineId: engine.id, phase: 'ready', engine, source: 'cold', startedAt: now() })
          changed = true
        }
      }

      if (changed) publish(nextCards)
    },
    dismiss(engineId: string) {
      cancelTimer(engineId)
      dismissedInSession.add(engineId)
      const index = cards.findIndex(card => card.engineId === engineId)
      if (index === -1) return
      const next = cards.slice()
      next.splice(index, 1)
      publish(next)
    },
    retry(engineId: string) {
      cancelTimer(engineId)
      const index = cards.findIndex(card => card.engineId === engineId)
      if (index === -1 || cards[index].phase !== 'error') return
      const next = cards.slice()
      next[index] = { ...cards[index], phase: 'loading', startedAt: now() }
      publish(next)
    },
    dispose() {
      for (const pending of readyTimers.values()) clearTimer(pending.timer)
      readyTimers.clear()
      listeners.clear()
    },
  }
}
