import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  directChatComposerActionsSlot,
  directChatMessageActionsSlot,
  directChatSettingsEngineSlot,
  directChatToolCardSlot,
} from './public-slots.ts'

test('each public direct-chat child slot is declared by exactly one owner entry in ui/index.tsx', () => {
  const source = readFileSync(new URL('./index.tsx', import.meta.url), 'utf8')
  const identifiers = [
    ['directChatMessageActionsSlot', directChatMessageActionsSlot],
    ['directChatToolCardSlot', directChatToolCardSlot],
    ['directChatComposerActionsSlot', directChatComposerActionsSlot],
    ['directChatSettingsEngineSlot', directChatSettingsEngineSlot],
  ] as const

  for (const [symbol, name] of identifiers) {
    const matches = source.match(new RegExp(`\\[${symbol}\\]:\\s*\\{`, 'g')) ?? []
    assert.equal(matches.length, 1, `Expected slot "${name}" (${symbol}) to be declared once, found ${matches.length}`)
  }
})
