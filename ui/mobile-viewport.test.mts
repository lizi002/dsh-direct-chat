import assert from 'node:assert/strict'
import test from 'node:test'
import { computeVisualViewportState } from './mobile-viewport.mts'

test('detects mobile keyboard open when visual viewport shrinks past threshold', () => {
  assert.deepEqual(
    computeVisualViewportState({ innerHeight: 844, visualHeight: 500, offsetTop: 0, isTouch: true }),
    { visualHeight: 500, offsetTop: 0, keyboardHeight: 344, keyboardOpen: true },
  )
})

test('ignores Safari collapsing toolbar shifts below keyboard threshold', () => {
  assert.deepEqual(
    computeVisualViewportState({ innerHeight: 844, visualHeight: 760, offsetTop: 0, isTouch: true }),
    { visualHeight: 760, offsetTop: 0, keyboardHeight: 0, keyboardOpen: false },
  )
})

test('subtracts visual viewport offsetTop from keyboard height', () => {
  assert.deepEqual(
    computeVisualViewportState({ innerHeight: 844, visualHeight: 500, offsetTop: 44, isTouch: true }),
    { visualHeight: 500, offsetTop: 44, keyboardHeight: 300, keyboardOpen: true },
  )
})

test('never reports keyboard open on non-touch desktop viewports', () => {
  assert.deepEqual(
    computeVisualViewportState({ innerHeight: 900, visualHeight: 500, offsetTop: 0, isTouch: false }),
    { visualHeight: 500, offsetTop: 0, keyboardHeight: 0, keyboardOpen: false },
  )
})

test('sanitizes non-finite and negative viewport values', () => {
  assert.deepEqual(
    computeVisualViewportState({ innerHeight: Number.NaN, visualHeight: -10, offsetTop: -5, isTouch: true }),
    { visualHeight: 0, offsetTop: 0, keyboardHeight: 0, keyboardOpen: false },
  )
})
