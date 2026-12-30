import type { createHandoffStore } from '../server/handoff-store.mjs'
import type { ChatSendPeer, ChatSendStatusItem } from './chat-send.mts'

type HandoffStore = ReturnType<typeof createHandoffStore>
type Pending = ReturnType<HandoffStore['listPendingNative']>[number]
type OptimisticPending = Omit<Pending, 'targetSessionId' | 'prompt'> & { prompt?: string }
type NativeHandoffs = {
  pending: Record<string, OptimisticPending & { targetSessionId: string }>
  links: ReturnType<HandoffStore['listNativeLinks']>
}
export type DirectStatus = {
  id: string; title: string; engine: string; cwd: string; updatedAt: number; error?: string
  state: 'attention' | 'running' | 'error' | 'done'
  permissions?: { id: string; title: string; detail: unknown; options: { optionId: string; name: string; kind: string }[] }[]
  elicitations?: { id: string; kind?: 'plan-review'; message?: string; mode?: string; url?: string; requestedSchema?: unknown; questionCount?: number }[]
  chatSends?: readonly ChatSendStatusItem[]
}
type Completion = { id: string; at: number }
type StatusFrame = { sessions?: DirectStatus[]; completed?: Completion; nativeHandoffs?: NativeHandoffs; petEnabled?: boolean; engines?: readonly string[]; nativeChatRequests?: Record<string, readonly ChatSendStatusItem[]>; nativeChatPeers?: Record<string, readonly ChatSendPeer[]> }
type Snapshot = {
  list: DirectStatus[]; byId: Map<string, DirectStatus>; lastCompleted: (Completion & { seq: number }) | null
  nativeHandoffs: NativeHandoffs; petEnabled?: boolean; engines?: readonly string[]
  nativeChatRequests?: Record<string, readonly ChatSendStatusItem[]>
  nativeChatPeers?: Record<string, readonly ChatSendPeer[]>
}

type StatusChannel = {
  postMessage(message: unknown): void
  close(): void
  onmessage: ((event: { data: unknown }) => void) | null
}
export type DirectStatusStoreOptions = {
  shared?: boolean
  channelName?: string
  leaseKey?: string
  tabId?: string
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null
  createChannel?: (name: string) => StatusChannel
  now?: () => number
}
type LeaderLease = { owner: string; expiresAt: number }
type ChannelMessage =
  | { type: 'hello'; from: string }
  | { type: 'leader'; owner: string }
  | { type: 'alive'; owner: string }
  | { type: 'release'; owner: string }
  | { type: 'frame'; owner: string; frame: StatusFrame }

const LEADER_LEASE_MS = 12_000
const LEADER_RENEW_MS = 4_000
const HELLO_ACK_MS = 1_500
const FOLLOWER_SILENCE_MS = 15_000

export function createDirectStatusStore(options: DirectStatusStoreOptions = {}) {
  const shared = options.shared ?? (typeof window !== 'undefined' && typeof BroadcastChannel === 'function')
  const channelName = options.channelName ?? 'dsh-direct-chat:status:v1'
  const leaseKey = options.leaseKey ?? 'dsh-direct-chat:status-leader:v1'
  const tabId = options.tabId ?? (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`)
  const storage = options.storage !== undefined ? options.storage : (typeof localStorage !== 'undefined' ? localStorage : null)
  const createChannel: (name: string) => StatusChannel = options.createChannel ?? ((name: string) => {
    const bc = new BroadcastChannel(name)
    let onmessage: StatusChannel['onmessage'] = null
    return {
      postMessage: message => bc.postMessage(message),
      close: () => bc.close(),
      get onmessage() { return onmessage },
      set onmessage(handler) {
        onmessage = handler
        bc.onmessage = handler
      },
    }
  })
  const now = options.now ?? (() => Date.now())

  const listeners = new Set<() => void>()
  let completedSeq = 0
  // Order refreshes by start time, but advance the watermark only on a successful update.
  let handoffSeq = 0
  let appliedHandoff = 0
  let snapshot: Snapshot = { list: [], byId: new Map(), lastCompleted: null, nativeHandoffs: { pending: {}, links: {} } }
  let source: EventSource | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  let renewTimer: ReturnType<typeof setTimeout> | undefined
  let followerTimer: ReturnType<typeof setTimeout> | undefined
  let channel: StatusChannel | null = null
  let role: 'idle' | 'leader' | 'follower' = 'idle'
  let lastReplayFrame: StatusFrame | null = null
  let receivedFromLeader = false
  let pageHideAttached = false
  let reconnecting = false
  const publish = (list?: DirectStatus[], completed?: Completion, nativeHandoffs?: NativeHandoffs, petEnabled = snapshot.petEnabled,
    revision?: number, nativeChatRequests = snapshot.nativeChatRequests, engines = snapshot.engines, nativeChatPeers = snapshot.nativeChatPeers) => {
    if (nativeHandoffs && typeof nativeHandoffs === 'object') {
      if (revision !== undefined && revision < appliedHandoff) return
      appliedHandoff = revision ?? ++handoffSeq
    }
    const rows = Array.isArray(list) ? list : snapshot.list
    const lastCompleted = completed?.id
      ? { id: completed.id, at: completed.at || 0, seq: ++completedSeq }
      : snapshot.lastCompleted
    const nextNative = nativeHandoffs && typeof nativeHandoffs === 'object'
      ? {
          pending: nativeHandoffs.pending && typeof nativeHandoffs.pending === 'object' ? nativeHandoffs.pending : {},
          links: nativeHandoffs.links && typeof nativeHandoffs.links === 'object' ? nativeHandoffs.links : {},
        }
      : snapshot.nativeHandoffs
    snapshot = {
      list: rows,
      byId: new Map(rows.map(item => [item.id, item])),
      lastCompleted,
      nativeHandoffs: nextNative,
      nativeChatRequests,
      nativeChatPeers,
      petEnabled,
      engines,
    }
    for (const listener of listeners) listener()
  }
  const applyStatusFrame = (parsed: StatusFrame) => {
    if (!Array.isArray(parsed?.sessions)) return false
    publish(parsed.sessions, parsed.completed, parsed.nativeHandoffs, parsed.petEnabled === true, undefined,
      parsed.nativeChatRequests && typeof parsed.nativeChatRequests === 'object' ? parsed.nativeChatRequests : {},
      Array.isArray(parsed.engines) ? parsed.engines.filter((id): id is string => typeof id === 'string') : snapshot.engines,
      parsed.nativeChatPeers && typeof parsed.nativeChatPeers === 'object' ? parsed.nativeChatPeers : {})
    return true
  }
  const disconnectStream = () => {
    clearTimeout(timer)
    timer = undefined
    source?.close()
    source = null
  }
  const post = (message: ChannelMessage) => {
    try { channel?.postMessage(message) } catch {}
  }
  const readLease = (): LeaderLease | null => {
    if (!storage) return null
    try {
      const raw = storage.getItem(leaseKey)
      if (!raw) return null
      const parsed: unknown = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && typeof (parsed as LeaderLease).owner === 'string' &&
          typeof (parsed as LeaderLease).expiresAt === 'number' && Number.isFinite((parsed as LeaderLease).expiresAt)) {
        return parsed as LeaderLease
      }
    } catch {}
    return null
  }
  const writeLease = (lease: LeaderLease) => {
    if (!storage) return false
    try {
      storage.setItem(leaseKey, JSON.stringify(lease))
      return true
    } catch {
      return false
    }
  }
  const removeLease = () => {
    if (!storage) return
    try { storage.removeItem(leaseKey) } catch {}
  }
  const clearRoleTimers = () => {
    clearTimeout(renewTimer)
    renewTimer = undefined
    clearTimeout(followerTimer)
    followerTimer = undefined
  }
  const armFollowerTimeout = (ms: number) => {
    clearTimeout(followerTimer)
    followerTimer = setTimeout(() => {
      followerTimer = undefined
      if (listeners.size && role === 'follower') claimLeader()
    }, ms)
  }
  const closeChannel = () => {
    if (channel) {
      channel.onmessage = null
      try { channel.close() } catch {}
      channel = null
    }
    if (pageHideAttached && typeof window !== 'undefined') {
      window.removeEventListener('pagehide', onPageHide)
      pageHideAttached = false
    }
  }
  const openStream = () => {
    if (typeof EventSource !== 'function' || source || timer !== undefined || !listeners.size) return
    const es = new EventSource('/api/direct-chat/status')
    source = es
    let receivedSnapshot = false
    const reconnect = (reason: 'connection error' | 'initial snapshot timeout' | 'heartbeat timeout') => {
      if (source !== es) return
      if (!reconnecting) console.warn(`[Direct Chat] Status stream: ${reason}. Reconnecting.`)
      reconnecting = true
      disconnectStream()
      if (reason !== 'connection error') return openStream()
      timer = setTimeout(() => {
        timer = undefined
        openStream()
      }, 3000)
    }
    const armTimeout = () => {
      clearTimeout(timer)
      timer = setTimeout(() => reconnect(receivedSnapshot ? 'heartbeat timeout' : 'initial snapshot timeout'), 60_000)
    }
    armTimeout()
    // A heartbeat proves transport liveness only after this stream delivered its own snapshot.
    es.addEventListener('heartbeat', () => {
      if (source === es && receivedSnapshot) armTimeout()
    })
    es.onmessage = ({ data }) => {
      try {
        if (source !== es) return
        const parsed: StatusFrame = JSON.parse(data)
        if (!Array.isArray(parsed?.sessions)) return
        lastReplayFrame = { ...parsed, completed: undefined }
        applyStatusFrame(parsed)
        if (source !== es) return
        if (role === 'leader') post({ type: 'frame', owner: tabId, frame: parsed })
        receivedSnapshot = true
        armTimeout()
        if (reconnecting) {
          reconnecting = false
          console.info('[Direct Chat] Status stream recovered. Fresh snapshot received.')
        }
      } catch {}
    }
    es.onerror = () => reconnect('connection error')
  }
  const fallbackStandalone = () => {
    clearRoleTimers()
    closeChannel()
    role = 'idle'
    lastReplayFrame = null
    receivedFromLeader = false
    openStream()
  }
  const scheduleRenew = () => {
    clearTimeout(renewTimer)
    renewTimer = setTimeout(() => {
      renewTimer = undefined
      if (!listeners.size || role !== 'leader') return
      const lease = readLease()
      if (lease && lease.owner !== tabId && lease.expiresAt > now()) {
        becomeFollower(HELLO_ACK_MS)
        return
      }
      if (!writeLease({ owner: tabId, expiresAt: now() + LEADER_LEASE_MS })) {
        fallbackStandalone()
        return
      }
      post({ type: 'alive', owner: tabId })
      scheduleRenew()
    }, LEADER_RENEW_MS)
  }
  const becomeFollower = (initialTimeoutMs: number) => {
    disconnectStream()
    clearTimeout(renewTimer)
    renewTimer = undefined
    if (role !== 'follower') receivedFromLeader = false
    role = 'follower'
    reconnecting = false
    lastReplayFrame = null
    armFollowerTimeout(initialTimeoutMs)
    post({ type: 'hello', from: tabId })
  }
  const claimLeader = () => {
    clearTimeout(followerTimer)
    followerTimer = undefined
    if (!writeLease({ owner: tabId, expiresAt: now() + LEADER_LEASE_MS })) {
      fallbackStandalone()
      return
    }
    role = 'leader'
    receivedFromLeader = false
    post({ type: 'leader', owner: tabId })
    openStream()
    scheduleRenew()
  }
  const handleChannelMessage = (event: { data: unknown }) => {
    const msg = event?.data
    if (!msg || typeof msg !== 'object') return
    const data = msg as Partial<ChannelMessage> & { owner?: unknown; from?: unknown }
    if (data.owner === tabId || data.from === tabId) return
    if (data.type === 'hello') {
      if (role === 'leader') {
        post(lastReplayFrame
          ? { type: 'frame', owner: tabId, frame: lastReplayFrame }
          : { type: 'alive', owner: tabId })
      }
      return
    }
    if (data.type === 'frame') {
      const frame = (data as { frame?: unknown }).frame
      if (role === 'follower' && frame && typeof frame === 'object' && Array.isArray((frame as StatusFrame).sessions)) {
        receivedFromLeader = true
        armFollowerTimeout(FOLLOWER_SILENCE_MS)
        applyStatusFrame(frame as StatusFrame)
      }
      return
    }
    if (data.type === 'alive') {
      if (role === 'follower') armFollowerTimeout(FOLLOWER_SILENCE_MS)
      return
    }
    if (data.type === 'leader') {
      if (role === 'leader' && typeof data.owner === 'string') {
        if (data.owner < tabId) becomeFollower(HELLO_ACK_MS)
        else {
          writeLease({ owner: tabId, expiresAt: now() + LEADER_LEASE_MS })
          post({ type: 'leader', owner: tabId })
        }
      } else if (role === 'follower') {
        armFollowerTimeout(FOLLOWER_SILENCE_MS)
        if (snapshot.list.length === 0 && !receivedFromLeader) post({ type: 'hello', from: tabId })
      }
      return
    }
    if (data.type === 'release') {
      if (role === 'follower') {
        clearTimeout(followerTimer)
        followerTimer = undefined
        claimLeader()
      }
    }
  }
  const stop = () => {
    const wasLeader = role === 'leader'
    disconnectStream()
    clearRoleTimers()
    if (wasLeader) {
      if (readLease()?.owner === tabId) removeLease()
      post({ type: 'release', owner: tabId })
    }
    closeChannel()
    role = 'idle'
    lastReplayFrame = null
    receivedFromLeader = false
    reconnecting = false
  }
  const onPageHide = () => { stop() }
  const start = () => {
    if (role !== 'idle' || source || timer !== undefined || !listeners.size) return
    if (!shared) return openStream()
    try {
      const next = createChannel(channelName)
      channel = next
      next.onmessage = handleChannelMessage
    } catch {
      return fallbackStandalone()
    }
    if (typeof window !== 'undefined' && !pageHideAttached) {
      window.addEventListener('pagehide', onPageHide)
      pageHideAttached = true
    }
    const lease = readLease()
    if (lease && lease.owner !== tabId && lease.expiresAt > now()) becomeFollower(HELLO_ACK_MS)
    else claimLeader()
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      start()
      return () => {
        listeners.delete(listener)
        if (!listeners.size) stop()
      }
    },
    setNativePending(sessionId: string, entry: OptimisticPending | null) {
      if (!sessionId) return
      const nextPending = { ...snapshot.nativeHandoffs.pending }
      const previous = nextPending[sessionId]
      const provisional = entry && { ...entry, targetSessionId: sessionId }
      if (provisional) nextPending[sessionId] = provisional
      else delete nextPending[sessionId]
      publish(undefined, undefined, {
        pending: nextPending,
        links: snapshot.nativeHandoffs?.links || {},
      })
      // A later stream or refresh may already have confirmed or replaced this binding.
      return () => {
        if (!provisional || snapshot.nativeHandoffs.pending[sessionId] !== provisional) return
        const pending = { ...snapshot.nativeHandoffs.pending }
        if (previous) pending[sessionId] = previous
        else delete pending[sessionId]
        publish(undefined, undefined, { ...snapshot.nativeHandoffs, pending })
      }
    },
    async refreshNativeHandoffs() {
      const revision = ++handoffSeq
      try {
        const response = await fetch('/api/direct-chat/handoff/native', { credentials: 'same-origin' })
        if (!response.ok) return
        const data: NativeHandoffs = await response.json()
        publish(undefined, undefined, data, snapshot.petEnabled, revision)
      } catch {}
    },
    ack(id?: string) {
      const isTerminalUnread = (state: DirectStatus['state']) => state === 'done' || state === 'error'
      if (id) {
        const next = snapshot.list.filter(item => !(item.id === id && isTerminalUnread(item.state)))
        if (next.length !== snapshot.list.length) publish(next)
      } else {
        const next = snapshot.list.filter(item => !isTerminalUnread(item.state))
        if (next.length !== snapshot.list.length) publish(next)
      }
      return fetch('/api/direct-chat/status/ack', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(id ? { id } : {}),
      }).catch(() => {})
    },
  }
}
