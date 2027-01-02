import type { SessionSnapshotCache } from './session-cache.mts'
import type { Session } from './chat-api.mts'

export type PrefetchedStream = {
  source: EventSource
  snapshot: Session
  buffered: string[]
  errored: boolean
}

type ReadyEntry = PrefetchedStream & {
  kind: 'ready'
  timer: ReturnType<typeof setTimeout>
}

type PendingEntry = {
  kind: 'pending'
  source: EventSource
  promise: Promise<Session | null>
  resolve: (snapshot: Session | null) => void
  settled: boolean
}

type Entry = ReadyEntry | PendingEntry

export type SessionPrefetcherOptions = {
  openEvents: (id: string) => EventSource
  cache: SessionSnapshotCache
  ttlMs?: number
  maxBuffered?: number
}

const DEFAULT_TTL_MS = 5_000
const DEFAULT_MAX_BUFFERED = 200

function parseSnapshot(data: unknown): Session | null {
  if (typeof data !== 'string') return null
  let parsed: unknown
  try {
    parsed = JSON.parse(data)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object') return null
  const event = parsed as { type?: unknown; data?: unknown }
  if (event.type !== 'snapshot' || !event.data || typeof event.data !== 'object') return null
  const snapshot = event.data as Session
  return typeof snapshot.id === 'string' && snapshot.id ? snapshot : null
}

export function createSessionPrefetcher({
  openEvents,
  cache,
  ttlMs = DEFAULT_TTL_MS,
  maxBuffered = DEFAULT_MAX_BUFFERED,
}: SessionPrefetcherOptions) {
  const entries = new Map<string, Entry>()

  const closeQuietly = (source: EventSource) => {
    source.onmessage = null
    source.onerror = null
    try {
      source.close()
    } catch {}
  }

  const dropReady = (id: string, entry: ReadyEntry) => {
    clearTimeout(entry.timer)
    if (entries.get(id) === entry) entries.delete(id)
    closeQuietly(entry.source)
  }

  const settlePending = (id: string, entry: PendingEntry, result: Session | null) => {
    if (entry.settled) return
    entry.settled = true
    if (result === null && entries.get(id) === entry) entries.delete(id)
    entry.resolve(result)
  }

  const prefetch = (id: string): Promise<Session | null> => {
    if (!id) return Promise.resolve(null)
    const existing = entries.get(id)
    if (existing?.kind === 'ready') return Promise.resolve(existing.snapshot)
    if (existing?.kind === 'pending') return existing.promise
    const cached = cache.get(id)
    if (cached) return Promise.resolve(cached)

    let source: EventSource
    try {
      source = openEvents(id)
    } catch {
      return Promise.resolve(null)
    }

    let resolve!: (snapshot: Session | null) => void
    const promise = new Promise<Session | null>(r => { resolve = r })
    const pending: PendingEntry = { kind: 'pending', source, promise, resolve, settled: false }
    entries.set(id, pending)

    source.onerror = () => {
      const current = entries.get(id)
      if (current === pending) {
        closeQuietly(source)
        settlePending(id, pending, null)
      } else if (current?.kind === 'ready' && current.source === source) {
        current.errored = true
      }
    }

    source.onmessage = ({ data }) => {
      const current = entries.get(id)
      if (current === pending) {
        const snapshot = parseSnapshot(data)
        if (!snapshot) return
        cache.set(snapshot)
        const ready: ReadyEntry = {
          kind: 'ready',
          source,
          snapshot,
          buffered: [],
          errored: false,
          timer: setTimeout(() => dropReady(id, ready), ttlMs),
        }
        entries.set(id, ready)
        settlePending(id, pending, snapshot)
        return
      }
      if (current?.kind === 'ready' && current.source === source) {
        if (typeof data === 'string' && current.buffered.length < maxBuffered) {
          current.buffered.push(data)
        }
      }
    }

    return promise
  }

  const hasReady = (id: string | undefined): boolean => {
    if (!id) return false
    return entries.get(id)?.kind === 'ready'
  }

  const peekSnapshot = (id: string | undefined): Session | null => {
    if (!id) return null
    const entry = entries.get(id)
    return entry?.kind === 'ready' ? entry.snapshot : null
  }

  const claim = (id: string): PrefetchedStream | null => {
    const entry = entries.get(id)
    if (!entry || entry.kind !== 'ready') return null
    clearTimeout(entry.timer)
    entries.delete(id)
    entry.source.onmessage = null
    entry.source.onerror = null
    return {
      source: entry.source,
      snapshot: entry.snapshot,
      buffered: entry.buffered,
      errored: entry.errored,
    }
  }

  const cancel = (id: string) => {
    const entry = entries.get(id)
    if (!entry) return
    entries.delete(id)
    if (entry.kind === 'ready') {
      clearTimeout(entry.timer)
      closeQuietly(entry.source)
    } else {
      closeQuietly(entry.source)
      settlePending(id, entry, null)
    }
  }

  const dispose = () => {
    for (const id of [...entries.keys()]) cancel(id)
  }

  return { prefetch, hasReady, peekSnapshot, claim, cancel, dispose }
}

export type SessionPrefetcher = ReturnType<typeof createSessionPrefetcher>
