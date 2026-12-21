import type { Session } from './session-events.mts'

export type AutoPrepareInput = {
  id?: string
  blank: boolean
  ready: boolean
  readOnly: boolean
  busy: boolean
  pending: string | null
  nativeConflict: boolean
  draftConfigBlocked: boolean
  connectionError: string
  openFailure: string
  composerReady: boolean
  engineDisabled: boolean
  engineInstalled: boolean
  hasModelOptions: boolean
  accountId?: string
  configId?: string
}

export type AutoPrepareOptions = {
  delayMs?: number
  prepare: (id: string, signal: AbortSignal) => Promise<{ capabilities?: Session['capabilities'] } | void>
  onPrepared?: (id: string, capabilities: NonNullable<Session['capabilities']>) => void
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (id: unknown) => void
}

export function autoPrepareKey(id: string, accountId?: string, configId?: string) {
  return `${id}\0${accountId ?? ''}\0${configId ?? ''}`
}

export function shouldAutoPrepare(input: AutoPrepareInput): boolean {
  return Boolean(input.id) &&
    !input.blank &&
    input.ready &&
    !input.readOnly &&
    !input.busy &&
    !input.pending &&
    !input.nativeConflict &&
    !input.draftConfigBlocked &&
    !input.connectionError &&
    !input.openFailure &&
    !input.composerReady &&
    !input.engineDisabled &&
    input.engineInstalled &&
    !input.hasModelOptions
}

export function createAutoPrepareController(options: AutoPrepareOptions) {
  const delayMs = options.delayMs ?? 250
  const setTimer = options.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms))
  const clearTimer = options.clearTimer ?? ((id: unknown) => clearTimeout(id as ReturnType<typeof setTimeout>))

  const attempted = new Set<string>()
  const listeners = new Set<() => void>()
  let scheduled: { id: string; key: string; timer: unknown } | null = null
  let active: { id: string; key: string; controller: AbortController } | null = null
  let snapshot: { activeId: string | null } = { activeId: null }

  const publish = (activeId: string | null) => {
    if (snapshot.activeId === activeId) return
    snapshot = { activeId }
    for (const listener of listeners) listener()
  }

  const cancelScheduled = () => {
    if (!scheduled) return
    clearTimer(scheduled.timer)
    scheduled = null
  }

  const abortActive = () => {
    if (!active) return
    const current = active
    active = null
    current.controller.abort()
    publish(null)
  }

  const start = (id: string, key: string) => {
    attempted.add(key)
    const controller = new AbortController()
    active = { id, key, controller }
    publish(id)
    Promise.resolve()
      .then(() => options.prepare(id, controller.signal))
      .then(result => {
        if (!controller.signal.aborted && result?.capabilities) {
          options.onPrepared?.(id, result.capabilities)
        }
      }, () => {
        // Silent fallback: leave the manual Load models button visible without surfacing an error banner.
      })
      .finally(() => {
        if (active?.controller === controller) {
          active = null
          publish(null)
        }
      })
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    markAttempted(key: string) {
      attempted.add(key)
    },
    sync(input: AutoPrepareInput) {
      const eligible = shouldAutoPrepare(input)
      const key = input.id ? autoPrepareKey(input.id, input.accountId, input.configId) : null

      if (!eligible || !input.id || !key) {
        cancelScheduled()
        if (active && (active.key !== key || !input.id || input.busy || input.pending || input.composerReady || input.hasModelOptions)) {
          abortActive()
        }
        return
      }

      if (attempted.has(key) || active?.key === key || scheduled?.key === key) return

      cancelScheduled()
      abortActive()

      const id = input.id
      if (delayMs <= 0) {
        start(id, key)
        return
      }
      scheduled = {
        id,
        key,
        timer: setTimer(() => {
          scheduled = null
          start(id, key)
        }, delayMs),
      }
    },
    dispose() {
      cancelScheduled()
      abortActive()
      listeners.clear()
    },
  }
}
