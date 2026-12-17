import assert from 'node:assert/strict'
import test from 'node:test'
import { createComposerControls, type MountModel } from './composer-controls.ts'

function source<T>(value: T) {
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set(next: T) {
      value = next
      for (const listener of listeners) listener()
    },
  }
}

test('composer controls only delegate to one active renderer without a native session', () => {
  const current = source<{key?: string}>({})
  const first = source<MountModel | null>(null)
  const second = source<MountModel | null>(null)
  const controls = createComposerControls(current, first, second)
  let changes = 0
  const stop = controls.subscribe(() => { changes++ })
  assert.deepEqual(controls.getSnapshot(), {nativeComposerHooks: true})
  first.set(() => undefined)
  const active = controls.getSnapshot()
  assert.equal(active.nativeComposerHooks, false)
  assert.equal(active.mountModel, first.getSnapshot())
  assert.equal(controls.getSnapshot(), active)
  current.set({key: 'other-session'})
  assert.deepEqual(controls.getSnapshot(), {nativeComposerHooks: false})
  current.set({})
  second.set(() => undefined)
  assert.deepEqual(controls.getSnapshot(), {nativeComposerHooks: false})
  first.set(null)
  assert.equal(controls.getSnapshot().mountModel, second.getSnapshot())
  stop()
  current.set({key: 'native'})
  first.set(null)
  second.set(null)
  assert.equal(changes, 5)
})
