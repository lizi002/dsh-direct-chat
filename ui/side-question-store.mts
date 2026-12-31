import { askSideQuestion } from './chat-api.mts'

export type SideQuestionTurn = {
  id: string
  question: string
  status: 'pending' | 'done' | 'error'
  text: string
  error?: string
  updatedAt: number
}

export type SideQuestionState = {
  open: boolean
  collapsed: boolean
  draft: string
  turns: readonly SideQuestionTurn[]
  updatedAt: number
}

type StoredEntry = {
  snapshot: SideQuestionState
  controller?: AbortController
  activeTurnId?: string
}

const MAX_IDLE_ENTRIES = 24
const MAX_TURNS_PER_SESSION = 8
let nextTurnSeq = 0
const entries = new Map<string, StoredEntry>()
const listeners = new Map<string, Set<() => void>>()

function hasPending(entry: StoredEntry | undefined): boolean {
  return Boolean(entry?.snapshot.turns.some(turn => turn.status === 'pending'))
}

function notify(sessionId: string) {
  const set = listeners.get(sessionId)
  if (!set) return
  for (const listener of [...set]) listener()
}

function evictIdle() {
  const idle: [string, number][] = []
  for (const [id, entry] of entries) {
    if (!hasPending(entry)) idle.push([id, entry.snapshot.updatedAt])
  }
  if (idle.length <= MAX_IDLE_ENTRIES) return
  idle.sort((a, b) => a[1] - b[1])
  for (const [id] of idle.slice(0, idle.length - MAX_IDLE_ENTRIES)) {
    entries.delete(id)
    notify(id)
  }
}

function capTurns(turns: readonly SideQuestionTurn[]): readonly SideQuestionTurn[] {
  if (turns.length <= MAX_TURNS_PER_SESSION) return turns
  const next = [...turns]
  while (next.length > MAX_TURNS_PER_SESSION) {
    const settledIndex = next.findIndex(turn => turn.status !== 'pending')
    if (settledIndex === -1) break
    next.splice(settledIndex, 1)
  }
  return next
}

function errorMessage(error: unknown) {
  if (error instanceof Error && error.message) return error.message
  return ''
}

export function subscribeSideQuestion(sessionId: string | undefined, listener: () => void) {
  if (!sessionId) return () => {}
  let set = listeners.get(sessionId)
  if (!set) {
    set = new Set()
    listeners.set(sessionId, set)
  }
  set.add(listener)
  return () => {
    const current = listeners.get(sessionId)
    if (!current) return
    current.delete(listener)
    if (!current.size) listeners.delete(sessionId)
  }
}

export function getSideQuestion(sessionId: string | undefined): SideQuestionState | null {
  if (!sessionId) return null
  return entries.get(sessionId)?.snapshot ?? null
}

export function isSideQuestionPending(sessionId: string | undefined): boolean {
  if (!sessionId) return false
  return hasPending(entries.get(sessionId))
}

export function openSideQuestionPanel(sessionId: string | undefined, initialDraft?: string) {
  if (!sessionId) return
  const now = Date.now()
  const current = entries.get(sessionId)
  if (current) {
    current.snapshot = {
      ...current.snapshot,
      open: true,
      collapsed: false,
      ...(initialDraft !== undefined ? { draft: initialDraft } : {}),
      updatedAt: now,
    }
  } else {
    entries.set(sessionId, {
      snapshot: {
        open: true,
        collapsed: false,
        draft: initialDraft ?? '',
        turns: [],
        updatedAt: now,
      },
    })
  }
  evictIdle()
  notify(sessionId)
}

export function setSideQuestionDraft(sessionId: string | undefined, draft: string) {
  if (!sessionId) return
  const current = entries.get(sessionId)
  if (!current || current.snapshot.draft === draft) return
  current.snapshot = {
    ...current.snapshot,
    draft,
    updatedAt: Date.now(),
  }
  notify(sessionId)
}

export async function askSessionSideQuestion(
  sessionId: string,
  question: string,
  onAccepted?: () => void,
) {
  const trimmed = question.trim()
  if (!sessionId || !trimmed || isSideQuestionPending(sessionId)) return
  const controller = new AbortController()
  const turnId = `btw-${++nextTurnSeq}`
  const now = Date.now()
  const existing = entries.get(sessionId)
  const turn: SideQuestionTurn = { id: turnId, question: trimmed, status: 'pending', text: '', updatedAt: now }
  const entry: StoredEntry = {
    snapshot: {
      open: true,
      collapsed: false,
      draft: '',
      turns: capTurns([...(existing?.snapshot.turns ?? []), turn]),
      updatedAt: now,
    },
    controller,
    activeTurnId: turnId,
  }
  entries.set(sessionId, entry)
  notify(sessionId)
  try {
    const { text } = await askSideQuestion(sessionId, trimmed, controller.signal, delta => {
      if (controller.signal.aborted) return
      const current = entries.get(sessionId)
      if (!current || current.controller !== controller) return
      const ts = Date.now()
      current.snapshot = {
        ...current.snapshot,
        turns: current.snapshot.turns.map(item =>
          item.id === turnId ? { ...item, text: item.text + delta, updatedAt: ts } : item,
        ),
        updatedAt: ts,
      }
      notify(sessionId)
    })
    if (controller.signal.aborted) return
    const current = entries.get(sessionId)
    if (!current || current.controller !== controller) return
    const ts = Date.now()
    entries.set(sessionId, {
      snapshot: {
        ...current.snapshot,
        turns: current.snapshot.turns.map(item =>
          item.id === turnId ? { ...item, status: 'done', text, error: undefined, updatedAt: ts } : item,
        ),
        updatedAt: ts,
      },
    })
    evictIdle()
    notify(sessionId)
    onAccepted?.()
  } catch (error) {
    if (controller.signal.aborted) return
    const current = entries.get(sessionId)
    if (!current || current.controller !== controller) return
    const ts = Date.now()
    entries.set(sessionId, {
      snapshot: {
        ...current.snapshot,
        turns: current.snapshot.turns.map(item =>
          item.id === turnId ? { ...item, status: 'error', error: errorMessage(error), updatedAt: ts } : item,
        ),
        updatedAt: ts,
      },
    })
    evictIdle()
    notify(sessionId)
  }
}

export function toggleSideQuestionCollapsed(sessionId: string | undefined) {
  if (!sessionId) return
  const current = entries.get(sessionId)
  if (!current) return
  current.snapshot = {
    ...current.snapshot,
    collapsed: !current.snapshot.collapsed,
    updatedAt: Date.now(),
  }
  notify(sessionId)
}

export function cancelSideQuestion(sessionId: string | undefined) {
  if (!sessionId) return
  const current = entries.get(sessionId)
  if (!current || !current.controller) return
  const { controller, activeTurnId } = current
  const ts = Date.now()
  entries.set(sessionId, {
    snapshot: {
      ...current.snapshot,
      turns: current.snapshot.turns.filter(item => item.id !== activeTurnId || item.text.trim().length > 0).map(item =>
        item.id === activeTurnId ? { ...item, status: 'error', error: '', updatedAt: ts } : item,
      ),
      updatedAt: ts,
    },
  })
  controller.abort()
  evictIdle()
  notify(sessionId)
}

export function clearSideQuestionTurns(sessionId: string | undefined) {
  if (!sessionId) return
  const current = entries.get(sessionId)
  if (!current) return
  const remaining = current.snapshot.turns.filter(item => item.status === 'pending')
  current.snapshot = {
    ...current.snapshot,
    turns: remaining,
    updatedAt: Date.now(),
  }
  notify(sessionId)
}

export function closeSideQuestion(sessionId: string | undefined) {
  if (!sessionId) return
  const current = entries.get(sessionId)
  if (!current) return
  entries.delete(sessionId)
  current.controller?.abort()
  notify(sessionId)
}

export function resetSideQuestionsForTests() {
  for (const entry of entries.values()) entry.controller?.abort()
  entries.clear()
  listeners.clear()
  nextTurnSeq = 0
}
