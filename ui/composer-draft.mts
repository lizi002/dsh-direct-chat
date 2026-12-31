import { sideQuestionText } from '../shared/side-question.mts'

type DraftStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null | undefined
type Target = { id?: string; groupId?: string; cwd?: string }
export function draftConfigKey(engine?: string, cwd?: string, groupId?: string) {
  return JSON.stringify(groupId ? ['group', groupId, engine ?? null, cwd ?? ''] : [engine ?? null, cwd ?? ''])
}
type Draft = {
  text: string
  command: string | null
  quotes: readonly string[]
  attachments: { id: number; file: File }[]
  sending: boolean
  error: string | undefined
}
type Change<T> = T | ((current: T) => T)
export type DraftContents = Pick<Draft, 'text' | 'command' | 'attachments'> & { quotes?: readonly string[] }

const MAX_QUOTES = 8
const prefix = 'dsh-direct-chat.composer-draft.'
const empty: Draft = { text: '', command: null, quotes: [], attachments: [], sending: false, error: '' }

export function createComposerDrafts(storage?: DraftStorage) {
  const drafts = new Map<string, ReturnType<typeof createDraft>>()
  return {
    forTarget(target: Target, engine?: string) {
      const key = prefix + JSON.stringify(target.id ? ['session', target.id]
        : target.groupId ? ['group', target.groupId, engine ?? null, target.cwd ?? '']
        : ['new', engine ?? null, target.cwd ?? ''])
      let draft = drafts.get(key)
      if (!draft) {
        draft = createDraft(storage, key)
        drafts.set(key, draft)
      }
      return draft
    },
    forgetSession(id: string) {
      const key = prefix + JSON.stringify(['session', id])
      drafts.get(key)?.forget()
      drafts.delete(key)
      try { storage?.removeItem(key) } catch {}
    },
  }
}

function sameQuotes(left: readonly string[], right: readonly string[]) {
  return left.length === right.length && left.every((item, index) => item === right[index])
}

function createDraft(storage: DraftStorage, key: string) {
  let snapshot = { ...empty }
  try {
    const saved: unknown = JSON.parse(storage?.getItem(key) ?? 'null')
    if (saved && typeof saved === 'object') {
      if ('text' in saved && typeof saved.text === 'string') snapshot.text = saved.text
      if ('command' in saved && typeof saved.command === 'string' && /^[^/\\\s]+$/.test(saved.command)) snapshot.command = saved.command
      if ('quotes' in saved && Array.isArray(saved.quotes)) {
        snapshot.quotes = saved.quotes
          .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          .slice(0, MAX_QUOTES)
      }
    }
  } catch {}

  const listeners = new Set<() => void>()
  let forgotten = false
  const update = (next: Draft) => {
    if (next.text !== snapshot.text || next.command !== snapshot.command || !sameQuotes(next.quotes, snapshot.quotes)) {
      try {
        const { text, command, quotes } = next
        if ((text || command || quotes.length > 0) && command !== 'btw' && sideQuestionText(text) === undefined) {
          storage?.setItem(key, JSON.stringify({ text, command, ...(quotes.length > 0 ? { quotes } : {}) }))
        } else storage?.removeItem(key)
      } catch {}
    }
    snapshot = next
    for (const listener of listeners) listener()
  }
  const set = <K extends 'text' | 'command' | 'quotes' | 'attachments'>(field: K, value: Change<Draft[K]>) => {
    if (forgotten || snapshot.sending) return
    const next = typeof value === 'function' ? value(snapshot[field]) : value
    if (snapshot[field] !== next) update({ ...snapshot, [field]: next, error: '' })
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    setText: (value: Change<Draft['text']>) => set('text', value),
    setCommand: (value: Change<Draft['command']>) => set('command', value),
    setQuotes: (value: Change<Draft['quotes']>) => set('quotes', value),
    setAttachments: (value: Change<Draft['attachments']>) => set('attachments', value),
    addQuote(raw: string) {
      if (forgotten || snapshot.sending) return
      const text = raw.trim()
      if (!text || snapshot.quotes.length >= MAX_QUOTES) return
      update({ ...snapshot, quotes: [...snapshot.quotes, text], error: '' })
    },
    removeQuote(index: number) {
      if (forgotten || snapshot.sending || index < 0 || index >= snapshot.quotes.length) return
      update({ ...snapshot, quotes: snapshot.quotes.filter((_, i) => i !== index), error: '' })
    },
    acceptDraft({ text, command, quotes = [], attachments }: DraftContents) {
      if (forgotten || snapshot.sending || snapshot.text || snapshot.command || snapshot.quotes.length || snapshot.attachments.length) return false
      if (!text && !command && !quotes.length && !attachments.length) return false
      update({ ...empty, text, command, quotes: quotes.slice(0, MAX_QUOTES), attachments })
      return true
    },
    clearTransferred(expected: Draft) {
      if (!forgotten && !snapshot.sending && snapshot === expected) update(empty)
    },
    beginSend() {
      if (forgotten || snapshot.sending) return
      update({ ...snapshot, sending: true, error: '' })
      let settled = false
      return (accepted: boolean, error?: string) => {
        if (forgotten || settled) return
        settled = true
        update(accepted ? empty : { ...snapshot, sending: false, error })
      }
    },
    clearError() {
      if (!forgotten && snapshot.error) update({ ...snapshot, error: '' })
    },
    forget() {
      forgotten = true
      update(empty)
    },
  }
}
