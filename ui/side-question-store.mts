import { askSideQuestion } from './chat-api.mts'

export type SideQuestionEntry = {
  question: string
  status: 'pending' | 'done' | 'error'
  text: string
  error?: string
  collapsed: boolean
  updatedAt: number
}

type StoredEntry = {
  snapshot: SideQuestionEntry
  controller?: AbortController
}

const MAX_IDLE_ENTRIES = 24
const entries = new Map<string, StoredEntry>()
const listeners = new Map<string, Set<() => void>>()

function notify(sessionId: string) {
  const set = listeners.get(sessionId)
  if (!set) return
  for (const listener of set) listener()
}

function evictIdle() {
  const idle: [string, number][] = []
  for (const [id, entry] of entries) {
    if (entry.snapshot.status !== 'pending') idle.push([id, entry.snapshot.updatedAt])
  }
  if (idle.length <= MAX_IDLE_ENTRIES) return
  idle.sort((a, b) => a[1] - b[1])
  for (const [id] of idle.slice(0, idle.length - MAX_IDLE_ENTRIES)) {
    entries.delete(id)
    notify(id)
  }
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

export function getSideQuestion(sessionId: string | undefined): SideQuestionEntry | null {
  if (!sessionId) return null
  return entries.get(sessionId)?.snapshot ?? null
}

export function isSideQuestionPending(sessionId: string | undefined): boolean {
  if (!sessionId) return false
  return entries.get(sessionId)?.snapshot.status === 'pending'
}

export async function askSessionSideQuestion(
  sessionId: string,
  question: string,
  onAccepted?: () => void,
) {
  if (!sessionId || isSideQuestionPending(sessionId)) return
  const controller = new AbortController()
  const initial: StoredEntry = {
    snapshot: { question, status: 'pending', text: '', collapsed: false, updatedAt: Date.now() },
    controller,
  }
  entries.set(sessionId, initial)
  notify(sessionId)
  try {
    const { text } = await askSideQuestion(sessionId, question, controller.signal, delta => {
      if (controller.signal.aborted) return
      const current = entries.get(sessionId)
      if (!current || current.controller !== controller) return
      current.snapshot = {
        ...current.snapshot,
        text: current.snapshot.text + delta,
        updatedAt: Date.now(),
      }
      notify(sessionId)
    })
    if (controller.signal.aborted) return
    const current = entries.get(sessionId)
    if (!current || current.controller !== controller) return
    entries.set(sessionId, {
      snapshot: {
        question,
        status: 'done',
        text,
        collapsed: current.snapshot.collapsed,
        updatedAt: Date.now(),
      },
    })
    evictIdle()
    notify(sessionId)
    onAccepted?.()
  } catch (error) {
    if (controller.signal.aborted) return
    const current = entries.get(sessionId)
    if (!current || current.controller !== controller) return
    entries.set(sessionId, {
      snapshot: {
        question,
        status: 'error',
        text: current.snapshot.text,
        error: errorMessage(error),
        collapsed: current.snapshot.collapsed,
        updatedAt: Date.now(),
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
}
