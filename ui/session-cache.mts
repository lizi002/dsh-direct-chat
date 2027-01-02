import type { Metadata } from './chat-panel.ts'
import type { Session } from './chat-api.mts'

export type CachedSessionMeta = Pick<
  Metadata,
  'id' | 'engine' | 'cwd' | 'title' | 'parentId' | 'handoffFrom' | 'handoffContext' |
  'accountLabel' | 'configId' | 'configName' | 'peers'
>

export type SessionSnapshotCacheOptions = {
  maxEntries?: number
  maxMessagesPerSession?: number
  maxTotalMessages?: number
  maxMetaEntries?: number
}

const MAX_BUSY_UPDATES = 64

export function createSessionSnapshotCache({
  maxEntries = 12,
  maxMessagesPerSession = 1000,
  maxTotalMessages = 3000,
  maxMetaEntries = 32,
}: SessionSnapshotCacheOptions = {}) {
  const snapshots = new Map<string, Session>()
  const metas = new Map<string, CachedSessionMeta>()
  let totalMessages = 0

  const touchSnapshot = (id: string, entry: Session) => {
    snapshots.delete(id)
    snapshots.set(id, entry)
  }

  const touchMeta = (id: string, entry: CachedSessionMeta) => {
    metas.delete(id)
    metas.set(id, entry)
  }

  const evictOldestSnapshots = () => {
    while (snapshots.size > maxEntries || totalMessages > maxTotalMessages) {
      const oldest = snapshots.entries().next()
      if (oldest.done) break
      const [oldestId, oldestSession] = oldest.value
      snapshots.delete(oldestId)
      totalMessages -= oldestSession.messages?.length ?? 0
    }
  }

  const evictOldestMetas = () => {
    while (metas.size > maxMetaEntries) {
      const oldest = metas.keys().next()
      if (oldest.done) break
      metas.delete(oldest.value)
    }
  }

  const setMeta = (meta: CachedSessionMeta) => {
    if (!meta.id) return
    const previous = metas.get(meta.id)
    const merged: CachedSessionMeta = {
      ...(previous ?? {}),
      ...meta,
    }
    touchMeta(meta.id, merged)
    evictOldestMetas()
  }

  const set = (session: Session) => {
    if (!session.id) return
    const previousMeta = metas.get(session.id)
    setMeta({
      id: session.id,
      engine: session.engine,
      cwd: session.cwd,
      title: session.title,
      parentId: session.parentId,
      handoffFrom: session.handoffFrom,
      handoffContext: session.handoffContext,
      configId: session.configId ?? previousMeta?.configId,
      accountLabel: previousMeta?.accountLabel,
      configName: previousMeta?.configName,
      peers: previousMeta?.peers,
    })

    const count = session.messages?.length ?? 0
    const existing = snapshots.get(session.id)
    if (existing) {
      totalMessages -= existing.messages?.length ?? 0
      snapshots.delete(session.id)
    }
    if (count > maxMessagesPerSession) return

    const keepUpdates = session.busy && session.updates && session.updates.length <= MAX_BUSY_UPDATES
      ? session.updates
      : []
    const compact: Session = { ...session, updates: keepUpdates }
    touchSnapshot(session.id, compact)
    totalMessages += count
    evictOldestSnapshots()
  }

  const get = (id: string | undefined): Session | null => {
    if (!id) return null
    const entry = snapshots.get(id)
    if (!entry) return null
    touchSnapshot(id, entry)
    return entry
  }

  const getMeta = (id: string | undefined): CachedSessionMeta | null => {
    if (!id) return null
    const entry = metas.get(id)
    if (!entry) return null
    touchMeta(id, entry)
    return entry
  }

  const evict = (ids: Iterable<string>) => {
    for (const id of ids) {
      const existing = snapshots.get(id)
      if (existing) {
        totalMessages -= existing.messages?.length ?? 0
        snapshots.delete(id)
      }
      metas.delete(id)
    }
  }

  const clear = () => {
    snapshots.clear()
    metas.clear()
    totalMessages = 0
  }

  return { get, set, getMeta, setMeta, evict, clear }
}

export type SessionSnapshotCache = ReturnType<typeof createSessionSnapshotCache>
