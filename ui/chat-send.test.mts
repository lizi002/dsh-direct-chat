import assert from 'node:assert/strict'
import { test } from 'node:test'
import { postChatSend } from './chat-api.mts'
import {
  canPetSendDirectly,
  chatSendAutoReturnErrorText,
  chatSendErrorMessage,
  chatSendRequestedLabel,
  chatSendTarget,
  chatSendTargetSummary,
  petChatSendPayload,
  readAutoReturnPreference,
  readyChatSendBatch,
  saveAutoReturnPreference,
  type ChatSendAction,
} from './chat-send.mts'

const idle = { id: 'idle', engine: 'codex', cwd: '/tmp/review', title: 'Review', busy: false }
const busy = { ...idle, id: 'busy', busy: true }

test('only a single, idle candidate can be selected implicitly', () => {
  assert.equal(chatSendTarget([], ''), undefined)
  assert.equal(chatSendTarget([idle], ''), idle)
  assert.equal(chatSendTarget([busy], ''), undefined)
  assert.equal(chatSendTarget([idle, busy], ''), undefined)
  assert.equal(chatSendTarget([idle, busy], idle.id), idle)
  assert.equal(chatSendTarget([idle, busy], busy.id), undefined)
})

test('a disappearing or newly busy selection does not fall through to another target', () => {
  const other = { ...idle, id: 'other' }
  assert.equal(chatSendTarget([other], idle.id), undefined)
  assert.equal(chatSendTarget([{ ...idle, busy: true }, other], idle.id), undefined)
})

test('chat-send posts exact session-scoped actions without changing edited text', async t => {
  const actions = [
    { sourceSessionId: 'source', requestId: 'request', action: 'send', targetSessionId: idle.id, text: ' Edited\ntext. ', autoReturn: true },
    { sourceSessionId: 'source', requestId: 'request', action: 'cancel' },
    { sourceSessionId: 'source', action: 'revoke', grantId: 'grant' },
    { sourceSessionId: 'source', action: 'return', peerId: 'peer' },
  ] satisfies ChatSendAction[]
  const fetchStub = t.mock.method(globalThis, 'fetch', async (..._args: Parameters<typeof fetch>) => Response.json({ ok: true }))
  for (const action of actions) await postChatSend(action)
  assert.equal(fetchStub.mock.callCount(), actions.length)
  for (const [index, call] of fetchStub.mock.calls.entries()) {
    const [url, init] = call.arguments
    assert.equal(url, '/api/direct-chat/handoff/chat-send')
    assert.equal(init?.method, 'POST')
    assert.equal(init.credentials, 'same-origin')
    assert.equal(new Headers(init.headers).get('Content-Type'), 'application/json')
    assert.equal(typeof init.body, 'string')
    assert.deepEqual(JSON.parse(init.body as string), actions[index])
  }
})

test('chat-send requires ok:true and preserves HTTP errors for callers', async t => {
  const action = { sourceSessionId: 'source', requestId: 'request', action: 'cancel' } as const
  let response = Response.json({ ok: false })
  t.mock.method(globalThis, 'fetch', async () => response)
  await assert.rejects(postChatSend(action), /Invalid chat-send response/)
  response = Response.json({ code: 'target_busy' }, { status: 409 })
  await assert.rejects(postChatSend(action), { code: 'target_busy', status: 409 })
})

test('chat-send helpers resolve exact mention labels, format errors, and gate direct pet send', () => {
  const engineLabel = (id: string) => ({ codex: 'Codex', claude: 'Claude Code' }[id] ?? id)
  assert.equal(chatSendRequestedLabel({
    pinned: true, title: 'Backend', engine: 'codex', targets: [idle],
  }, engineLabel), 'Review · Codex')
  assert.equal(chatSendRequestedLabel({
    pinned: false, title: 'Rev', engine: 'codex', targets: [idle, busy],
  }, engineLabel), 'Rev / Codex')
  assert.equal(chatSendRequestedLabel({
    pinned: false, title: '', engine: '', targets: [idle],
  }, engineLabel), 'Review · Codex')

  const t = (key: string) => ({
    'manualHandoff.targetBusy': 'BUSY',
    'manualHandoff.targetConflict': 'CONFLICT',
    'request.failed': 'FAILED',
    'custom_code': 'CUSTOM',
  }[key] ?? key)
  assert.equal(chatSendErrorMessage(Object.assign(new Error('x'), { code: 'handoff_target_busy' }), t), 'BUSY')
  assert.equal(chatSendErrorMessage(Object.assign(new Error('x'), { code: 'handoff_target_conflict' }), t), 'CONFLICT')
  assert.equal(chatSendErrorMessage(Object.assign(new Error('x'), { code: 'custom_code' }), t), 'CUSTOM')
  assert.equal(chatSendErrorMessage(Object.assign(new Error('x'), { code: 'unknown_code' }), t), 'FAILED')
  assert.equal(chatSendErrorMessage(new Error('boom'), t), 'FAILED')

  assert.equal(canPetSendDirectly({ pinned: true, targets: [idle], textTruncated: false }), true)
  assert.equal(canPetSendDirectly({ pinned: false, targets: [idle] }), false)
  assert.equal(canPetSendDirectly({ pinned: true, targets: [idle, busy] }), false)
  assert.equal(canPetSendDirectly({ pinned: true, targets: [busy] }), false)
  assert.equal(canPetSendDirectly({ pinned: true, targets: [idle], textTruncated: true }), false)

  assert.equal(chatSendTargetSummary(idle, engineLabel), 'Review · Codex · review')
  assert.equal(chatSendTargetSummary({ id: 'b', title: '', engine: 'claude', cwd: 'C:\\Work\\Shop\\' }, engineLabel), 'b · Claude Code · Shop')
})

test('readyChatSendBatch keeps only idle resolved requests with edited drafts and non-empty text', () => {
  const requests = [
    { id: 'r1', text: 'One', title: 'A', engine: 'codex', targets: [idle] },
    { id: 'r2', text: 'Two', title: 'B', engine: 'codex', targets: [idle, busy] },
    { id: 'r3', text: 'Three', title: 'C', engine: 'codex', targets: [busy] },
    { id: 'r4', text: 'Four', title: 'D', engine: 'codex', targets: [idle] },
  ]
  const drafts = new Map([
    ['r1', { text: 'Edited one' }],
    ['r2', { selectedId: 'idle', text: '  ' }],
  ])
  const batch = readyChatSendBatch(requests, drafts)
  assert.deepEqual(batch.map(item => [item.request.id, item.target.id, item.text]), [
    ['r1', 'idle', 'Edited one'],
    ['r4', 'idle', 'Four'],
  ])
})

test('autoReturn preference reads and writes localStorage safely', t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  })
  Reflect.deleteProperty(globalThis, 'localStorage')
  assert.equal(readAutoReturnPreference(), false)
  assert.doesNotThrow(() => saveAutoReturnPreference(true))

  const map = new Map<string, string>()
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => { map.set(key, value) },
    },
  })
  assert.equal(readAutoReturnPreference(), false)
  saveAutoReturnPreference(true)
  assert.equal(readAutoReturnPreference(), true)
  saveAutoReturnPreference(false)
  assert.equal(readAutoReturnPreference(), false)
})

test('petChatSendPayload forwards autoReturn only for non-native targets when enabled', () => {
  const req = { sourceSessionId: 'src-1', id: 'req-1', text: 'Run check' }
  assert.deepEqual(petChatSendPayload(req, { id: 'b', engine: 'claude' }, true), {
    sourceSessionId: 'src-1', requestId: 'req-1', action: 'send', targetSessionId: 'b', text: 'Run check', autoReturn: true,
  })
  assert.deepEqual(petChatSendPayload(req, { id: 'b', engine: 'claude' }, false), {
    sourceSessionId: 'src-1', requestId: 'req-1', action: 'send', targetSessionId: 'b', text: 'Run check',
  })
  assert.deepEqual(petChatSendPayload(req, { id: 'native:n1', engine: 'native' }, true), {
    sourceSessionId: 'src-1', requestId: 'req-1', action: 'send', targetSessionId: 'native:n1', text: 'Run check',
  })
})

test('chatSendAutoReturnErrorText formats known codes and falls back to raw text', () => {
  const t = (key: string) => ({
    'manualHandoff.targetBusy': 'BUSY',
    'manualHandoff.targetConflict': 'CONFLICT',
    'request.failed': 'FAILED',
    'known_err': 'KNOWN',
  }[key] ?? key)
  assert.equal(chatSendAutoReturnErrorText('handoff_target_busy', t), 'BUSY')
  assert.equal(chatSendAutoReturnErrorText('handoff_target_conflict', t), 'CONFLICT')
  assert.equal(chatSendAutoReturnErrorText('known_err', t), 'KNOWN')
  assert.equal(chatSendAutoReturnErrorText('raw backend failure', t), 'raw backend failure')
  assert.equal(chatSendAutoReturnErrorText('   ', t), 'FAILED')
})
