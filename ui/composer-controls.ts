import { useLayoutEffect, useRef, useState } from 'react'
import type { HostObservable } from '@deepseek-ai/dsh-client-ui-slots'

type Choice = Readonly<{ value: string; name: string }>
export type ModelView = Readonly<{
  groups: readonly { name: string; choices: readonly Choice[] }[]
  model: string
  efforts: readonly Choice[]
  effort?: string
  disabled: boolean
}>
type ModelActions = {
  select(kind: 'model' | 'effort', value: string): Promise<void>
  refresh(): Promise<void>
}
export type MountModel = (slot: HTMLElement, view: ModelView, actions: ModelActions) => (() => void) | undefined
export type ComposerControls = { nativeComposerHooks: boolean; mountModel?: MountModel }

// Native slots and session-scoped menu extensions must never target a different conversation.
export function createComposerControls(current: HostObservable<{key?: unknown} | undefined>, ...skins: HostObservable<MountModel | null>[]) {
  const standard: ComposerControls = { nativeComposerHooks: true }
  const isolated: ComposerControls = { nativeComposerHooks: false }
  let external: ComposerControls = isolated
  return {
    getSnapshot() {
      let active: MountModel | null = null
      for (const skin of skins) {
        const mount = skin.getSnapshot()
        if (!mount) continue
        if (active || current.getSnapshot()?.key != null) return isolated
        active = mount
      }
      if (!active) return standard
      if (external.mountModel !== active) external = { ...isolated, mountModel: active }
      return external
    },
    subscribe(listener: () => void) {
      const cleanups = [current, ...skins].map(source => source.subscribe(listener))
      return () => cleanups.forEach(cleanup => cleanup())
    },
  }
}

// Bind callbacks to one mounted directory, not to the lifetime of the session pane.
export function useModelControl(mount: MountModel | undefined, view: ModelView | undefined, actions: ModelActions) {
  const host = useRef<HTMLDivElement>(null)
  const [mounted, setMounted] = useState(false)
  const latest = useRef(actions)
  useLayoutEffect(() => { latest.current = actions })
  useLayoutEffect(() => {
    const parent = host.current
    if (!parent || !mount || !view) {
      setMounted(false)
      return
    }
    const slot = document.createElement('div')
    parent.append(slot)
    let active = false
    let dispose: (() => void) | undefined
    try {
      dispose = mount(slot, view, {
        async select(kind, value) {
          if (active && !view.disabled) await latest.current.select(kind, value)
        },
        async refresh() {
          if (active && !view.disabled) await latest.current.refresh()
        },
      })
      active = typeof dispose === 'function' && slot.hasChildNodes()
    } catch { /* The standard menu is always available. */ }
    setMounted(active)
    const remove = () => {
      active = false
      try { dispose?.() } catch { /* Discard the entire foreign subtree below. */ }
      slot.remove()
    }
    if (active) return remove
    remove()
  }, [mount, view])
  return { host, mounted }
}
