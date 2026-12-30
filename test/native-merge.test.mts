import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { composeHandoffPrompt } from '../server/handoff.mjs'
import { inspectContinuation } from '../server/native-continuation.mjs'
import { compareNativeHistory, compareNativeTail, diagnoseNativeConflict, formatFilePrompt, planNativeMerge, preserveMatchingUserMetadata, recoverSwitchedHistory } from '../server/native-merge.mjs'

const user = <T extends object>(text: string, fields?: T) => ({ role: 'user', text, ...fields })
const assistant = <T extends object>(text: string, fields?: T) => ({ role: 'assistant', text, ...fields })

test('second-resolution CLI times do not make a distinct rapid follow-up ambiguous', () => {
  const base = 1800000000000
  const web = [user('web', { timestamp: base + 770 }), assistant('ok')]
  const native = [user('web', { timestamp: base }), assistant('ok')]
  for (const next of [[user('cli', {timestamp: base + 1000}), assistant('ok')],
    [user('web', {timestamp: base + 1000}), assistant('different')]]) {
    assert.deepEqual(compareNativeHistory(web, [...native, ...next]), {status: 'synced', additions: next})
  }
})

test('ordinary histories repair only a proven insertion, even with identical repeated turns', () => {
  const turn = (n: number) => [user('continue', { timestamp: 1800000000000 + n * 10000 }), assistant('ok')]
  const web = [user('start'), assistant('first'), ...turn(1), ...turn(2), ...turn(4)]
  const gap = turn(3), native = [...web.slice(0, -2), ...gap, ...turn(4), ...turn(5)]
  const options = { verified: 0, switched: false }
  const merged = planNativeMerge(web, native, options)
  assert.ok(merged.status === 'synced')
  assert.deepEqual(merged.messages, native)
  assert.equal(merged.messages.at(-4), web.at(-2))
  assert.equal(merged.nativeTailStart, web.length + 2)
  for (const other of [[user('edited'), ...native.slice(1)], [web[0], assistant('edited'), ...native.slice(2)],
    [...native.slice(0, 6), ...turn(3.9), ...native.slice(8)]]) {
    assert.equal(planNativeMerge(web, other, options).status, 'conflict')
  }
  assert.equal(compareNativeTail(turn(1), turn(2)).status, 'conflict')
})

test('provider fork recovery needs unique clocks and contiguous matching replies on both sides of a gap', () => {
  const turn = (n: number) => [user('continue', { timestamp: 1800000000000 + n * 10000 }), assistant('same answer')]
  const web = [user('original'), ...turn(1), ...turn(2), ...turn(4)]
  const native = [user('fork'), ...turn(1), ...turn(2), ...turn(3), ...turn(4)]
  const result = recoverSwitchedHistory(web, native)
  assert.ok(result)
  assert.deepEqual(result.prefix, [web[0], ...native.slice(1)])
  assert.equal(result.prefix.at(-1), web.at(-1))
  assert.equal(recoverSwitchedHistory(web, [...native, ...turn(5)])?.tail.length, 2)
  for (const other of [
    native.slice(3), [...native.slice(0, 3), ...turn(2.1), ...native.slice(3)],
    [...native.slice(0, 4), assistant('different'), ...native.slice(5)],
    [...native.slice(0, -1), assistant('different')], [...native, ...turn(2)],
    [...native.slice(0, 5), ...turn(0), ...native.slice(7)],
    [...native.slice(0, 5), user('no clock'), ...native.slice(6)],
  ]) assert.equal(recoverSwitchedHistory(web, other), undefined)
  assert.equal(recoverSwitchedHistory([web[0], ...turn(1), ...turn(2), ...turn(4), ...turn(6)],
    [...native, ...turn(5), ...turn(6)]), undefined)
})

test('adds only the native user turn after matching history and preserves the original web rows', () => {
  const web = [
    user(' question ', { attachments: [{ name: 'image.png' }], timestamp: 10, queueItemId: 'queue-id' }),
    assistant('', { plan: [{ content: 'Check it' }] }),
    assistant('Looking. ', { phase: 'commentary', tools: [{ toolCallId: 'web-tool' }] }),
    assistant('All good.'),
  ]
  const native = [
    user('question'),
    assistant('Looking. All good.'),
    user('terminal follow-up'),
    assistant('Found it.', { steps: [{ kind: 'tool', tool: { toolCallId: 'native-tool' } }] }),
  ]
  const original = structuredClone(web)

  assert.deepEqual(compareNativeHistory(web, native), { status: 'synced', additions: native.slice(2) })
  assert.deepEqual(web, original)
})

test('equal and shorter native histories leave the web history current', () => {
  const web = [user('first'), assistant('first reply'), user('next'), assistant('second reply')]
  for (const native of [[], web.slice(0, 2), web.slice(0, 3), [...web.slice(0, 3), assistant('second')], web]) {
    assert.deepEqual(compareNativeHistory(web, native), { status: 'current' })
  }
})

test('rejects an altered previous prompt or reply even when later text matches', () => {
  const shared = [user('repeated prompt'), assistant('shared reply')]
  const web = [user('first'), assistant('web reply'), ...shared]
  for (const native of [
    [user('changed'), ...web.slice(1), user('new')],
    [web[0], assistant('changed'), ...shared, user('new')],
    [web[0], assistant('web'), ...shared, user('new')],
    [...web, assistant('more from the previous turn'), user('new')],
  ]) {
    assert.deepEqual(compareNativeHistory(web, native), { status: 'conflict' })
  }
})

test('a prompt without native text cannot establish the shared history', () => {
  const web = [user('', { attachments: [{ name: 'image.png' }] }), assistant('image reviewed')]
  const native = [assistant('image reviewed'), user('terminal follow-up')]

  assert.deepEqual(compareNativeHistory(web, native), { status: 'conflict' })
  assert.deepEqual(compareNativeHistory(web, []), { status: 'current' })
})

test('matches the exact native suffix generated for web file attachments', () => {
  const files = [
    { type: 'file', name: 'results.csv', mimeType: 'text/csv', previewId: 'file-one' },
    { type: 'file', name: 'summary.txt', mimeType: 'text/plain', previewId: 'file-two' },
  ]
  const attachmentPath = (file: { previewId?: string }) => resolve('media', file.previewId!)
  const references = files.map(file => ({ name: file.name, mimeType: file.mimeType, path: attachmentPath(file) }))
  const web = [user('Inspect these', { attachments: [...files, { type: 'image', name: 'chart.png' }] }), assistant('Done')]
  const additions = [user('terminal follow-up')]
  const makeNative = (text: string) => [user(text), assistant('Done'), ...additions]
  const native = makeNative(formatFilePrompt('Inspect these', references))

  assert.deepEqual(compareNativeHistory(web, native, { attachmentPath }), { status: 'synced', additions })
  assert.deepEqual(compareNativeHistory(web, native), { status: 'conflict' })
  assert.deepEqual(compareNativeHistory(web, native, { attachmentPath: () => 'relative/path' }), { status: 'conflict' })
  for (const unverified of [
    [],
    references.slice(0, 1),
    [...references, references[0]],
    [{ ...references[0], name: 'changed.csv' }, references[1]],
    [{ ...references[0], mimeType: 'text/plain' }, references[1]],
    [{ ...references[0], path: resolve('elsewhere', 'file-one') }, references[1]],
    [{ ...references[0], path: 'file-one' }, references[1]],
    [{ ...references[0], type: 'file' }, references[1]],
  ]) {
    assert.deepEqual(compareNativeHistory(web, makeNative(formatFilePrompt('Inspect these', unverified)), { attachmentPath }),
      { status: 'conflict' })
  }
  const noPrompt = [user('', { attachments: files }), assistant('Done')]
  assert.deepEqual(compareNativeHistory(noPrompt, makeNative(formatFilePrompt('', references)), { attachmentPath }),
    { status: 'conflict' })
})

test('an exact handoff with file references admits a CLI continuation without rewriting either opening', async () => {
  const handoffPrompt = '<conversation_handoff>prior work</conversation_handoff>'
  const file = { name: 'note.txt', mimeType: 'text/plain' }, path = resolve('media', 'note.txt')
  const web = [{ role: 'user', text: 'Review', attachments: [{ type: 'file', ...file }] },
    { role: 'assistant', text: 'Reviewed' }] as const
  const prompt = composeHandoffPrompt(handoffPrompt, formatFilePrompt(web[0].text, [{ ...file, path }]))
  const next = { role: 'user', text: 'Next' } as const
  const rows = [{ role: 'user', text: prompt }, web[1], next] as const
  const check = (location: string) => inspectContinuation(web, { switched: false, handoffPrompt,
    attachmentPath: () => location }, async () => ({ rows, start: 0 }))
  assert.equal((await check(resolve('other', 'note.txt')))?.result.status, 'conflict')
  const result = (await check(path))?.result
  assert.ok(result?.status === 'synced')
  assert.deepEqual(result.messages, [...web, next])
  assert.equal(web[0].text, 'Review')
  assert.equal(rows[0].text, prompt)
})

test('an empty base can accept a first user turn, but a missing web prefix conflicts', () => {
  const native = [user('terminal'), assistant('native reply')]
  const web = [user('earlier web prompt'), assistant('web reply'), ...native]

  assert.deepEqual(compareNativeHistory([], native), { status: 'synced', additions: native })
  assert.deepEqual(compareNativeTail([], native), { status: 'synced', additions: native })
  assert.deepEqual(compareNativeHistory(web, native), { status: 'conflict' })
  assert.deepEqual(compareNativeTail([], [assistant('orphan text'), ...native]), { status: 'conflict' })
})

test('refreshes a growing native tail, including text and updated tool state', () => {
  const running = { toolCallId: 'cmd', status: 'in_progress' }
  const completed = { ...running, status: 'completed', execution: { exitCode: 0 } }
  const previous = [user('terminal'), assistant('Output: par'), assistant('', { tools: [running] })]
  const native = [
    user('terminal'), assistant('Output: partial', { tools: [completed] }),
    user('next'), assistant('another reply'),
  ]

  assert.deepEqual(compareNativeTail(previous, native), { status: 'synced', additions: native })
  assert.deepEqual(compareNativeTail(native, structuredClone(native)), { status: 'current' })
  assert.deepEqual(compareNativeTail(native, native.slice(0, 2)), { status: 'current' })
})

test('updates native tool state without duplicating an existing user turn', () => {
  const tool = { toolCallId: 'cmd', status: 'in_progress' }
  const previous = [user('terminal'), assistant('', { steps: [{ kind: 'tool', tool }] })]
  const native = [user('terminal'), assistant('', { tools: [{ ...tool, status: 'completed' }] })]

  assert.deepEqual(compareNativeTail(previous, native), { status: 'synced', additions: native })
  assert.deepEqual(compareNativeTail(previous, [user('terminal'), assistant('Output')]), { status: 'conflict' })
})

test('leaves a shorter pending native reply alone and rejects a diverged tail', () => {
  const previous = [user('terminal'), assistant('first reply'), user('other'), assistant('second reply')]
  assert.deepEqual(compareNativeTail(previous, [previous[0], assistant('first rep')]), { status: 'current' })
  for (const native of [
    [user('changed'), ...previous.slice(1)],
    [previous[0], assistant('first reply, revised'), ...previous.slice(2)],
    [...previous.slice(0, 3), assistant('different second reply')],
    [...previous.slice(0, 3), assistant('second rep'), user('next')],
  ]) {
    assert.deepEqual(compareNativeTail(previous, native), { status: 'conflict' })
  }
})

test('planNativeMerge auto-heals an interrupted last web reply prefix while still rejecting true divergence', () => {
  const base = 1800000000000
  const webUser = user('finish task', { timestamp: base + 10000, queueItemId: 'web-q2' })
  const web = [
    user('start', { timestamp: base }),
    assistant('started'),
    webUser,
    assistant('Working on'),
  ]
  const options = { verified: 0, switched: false }

  const completedWithNext = [
    user('start', { timestamp: base }),
    assistant('started'),
    user('finish task', { timestamp: base + 10500 }),
    assistant('Working on it. All done.'),
    user('cli follow-up', { timestamp: base + 20000 }),
    assistant('cli reply'),
  ]
  const merged = planNativeMerge(web, completedWithNext, options)
  assert.equal(merged.status, 'synced')
  if (merged.status === 'synced') {
    assert.equal(merged.messages[2], webUser)
    assert.deepEqual(merged.messages.slice(3), completedWithNext.slice(3))
    assert.equal(merged.nativeTailStart, 4)
  }

  // Empty interrupted stub (web crashed before assistant text arrived), without a new CLI turn yet.
  const emptyStub = [user('start', { timestamp: base }), assistant('started'), webUser]
  const onlyCompleted = completedWithNext.slice(0, 4)
  const healedStub = planNativeMerge(emptyStub, onlyCompleted, options)
  assert.equal(healedStub.status, 'synced')
  if (healedStub.status === 'synced') {
    assert.equal(healedStub.messages[2], webUser)
    assert.deepEqual(healedStub.messages[3], onlyCompleted[3])
    assert.equal(healedStub.nativeTailStart, undefined)
  }

  // Subsequent growth after healing a partial turn without tail still heals cleanly.
  const growing = [
    ...onlyCompleted.slice(0, 3),
    assistant('Working on it. All done. Extra summary.'),
    ...completedWithNext.slice(4),
  ]
  assert.equal(healedStub.status, 'synced')
  if (healedStub.status === 'synced') {
    const second = planNativeMerge(healedStub.messages, growing, options)
    assert.equal(second.status, 'synced')
    if (second.status === 'synced') {
      assert.equal(second.messages[2], webUser)
      assert.equal(second.nativeTailStart, 4)
    }
  }

  // True divergences, earlier-turn changes, dropped tools, drifted clocks, or blocked users MUST still conflict.
  const webWithTool = [
    user('start', { timestamp: base }),
    assistant('started'),
    webUser,
    assistant('Working on', { tools: [{ toolCallId: 'tool-1' }] }),
  ]
  for (const divergent of [
    // Different reply text (e.g. concurrent double-write)
    [...completedWithNext.slice(0, 3), assistant('Completely different reply'), ...completedWithNext.slice(4)],
    // Earlier turn altered/partial
    [user('start', { timestamp: base }), assistant('started and expanded'), webUser, assistant('Working on')],
    // Clock mismatch on boundary turn (>2s)
    [user('start', { timestamp: base }), assistant('started'), user('finish task', { timestamp: base + 60000 }), assistant('Working on it.')],
    // Subsequent CLI turn goes backwards in time
    [...onlyCompleted, user('cli follow-up', { timestamp: base + 5000 }), assistant('cli reply')],
  ]) {
    assert.equal(planNativeMerge(web, divergent, options).status, 'conflict')
  }
  // Dropped web tool call on the boundary turn
  assert.equal(planNativeMerge(webWithTool, completedWithNext, options).status, 'conflict')
  // Blocked user on boundary or added turn
  assert.equal(planNativeMerge(web, completedWithNext, { ...options, blockedUsers: new Set([2]) }).status, 'conflict')
  assert.equal(planNativeMerge(web, completedWithNext, { ...options, blockedUsers: new Set([4]) }).status, 'conflict')
})

test('planNativeMerge recovers a single unrecorded steered user message after a steered empty-reply turn', () => {
  const base = 1800000000000
  const t = (offsetSec: number) => base + offsetSec * 1000
  const web = [
    user('q1', { timestamp: t(10) + 200 }), assistant('a1'),
    user('q2', { timestamp: t(20) + 300 }), assistant('a2'),
    // Steered before any assistant text arrived (empty reply on both sides).
    user('q3', { timestamp: t(30) + 400 }), assistant(''),
    // Second steer succeeded and got the reply; first unconfirmed steer was missing from web.
    user('steer', { timestamp: t(42) + 357 }), assistant('reply to steer'),
    user('q4', { timestamp: t(60) + 100 }), assistant('a4'),
  ]
  const missingSteer = user('steer', { timestamp: t(34) })
  const nextTurn = [user('q5', { timestamp: t(80) }), assistant('a5')]
  const native = [
    user('q1', { timestamp: t(10) }), assistant('a1'),
    user('q2', { timestamp: t(20) }), assistant('a2'),
    user('q3', { timestamp: t(30) }), assistant(''),
    missingSteer,
    user('steer', { timestamp: t(42) }), assistant('reply to steer'),
    user('q4', { timestamp: t(60) }), assistant('a4'),
    ...nextTurn,
  ]
  const merged = planNativeMerge(web, native, { verified: 0, switched: false })
  assert.equal(merged.status, 'synced')
  if (merged.status === 'synced') {
    assert.equal(merged.messages.length, web.length + 1 + nextTurn.length)
    assert.deepEqual(merged.messages[6], missingSteer)
    assert.deepEqual(merged.messages.slice(-2), nextTurn)
  }
  // Without two answered turns before the empty-reply turn, recovery must still refuse.
  const tooShort = planNativeMerge(web.slice(2), native.slice(2), { verified: 0, switched: false })
  assert.equal(tooShort.status, 'conflict')
})

test('whitespace and block-boundary normalization treats equivalent replies as identical', () => {
  const web = [user('check\r\nit  '), assistant('Step 1.'), assistant('Step 2.')]
  const native = [user('check\nit'), assistant('Step 1.\n\nStep 2.'), user('next'), assistant('ok')]
  assert.deepEqual(compareNativeHistory(web, native), { status: 'synced', additions: native.slice(2) })
})

test('multi-turn sessions allow an attachment-only image turn while keeping unanchored image turns conflicted', () => {
  const imageOnly = user('', { attachments: [{ name: 'shot.png' }] })
  const web = [user('start'), assistant('ready'), imageOnly, assistant('saw image')]
  const native = [user('start'), assistant('ready'), user(''), assistant('saw image'), user('follow-up'), assistant('done')]
  assert.deepEqual(compareNativeHistory(web, native), { status: 'synced', additions: native.slice(4) })
  assert.deepEqual(compareNativeHistory([imageOnly, assistant('saw image')], [user(''), assistant('saw image'), user('next')]), { status: 'conflict' })
})

test('diagnoseNativeConflict auto-reconciles assistant-only drift and preserves web user metadata', () => {
  const webUser = user('question', { timestamp: 1000, attachments: [{ name: 'a.png' }], queueItemId: 'q1' })
  const web = [webUser, assistant('streamed draft')]
  const native = [user('question'), assistant('final cli answer'), user('cli next'), assistant('cli done')]
  const diagnosis = diagnoseNativeConflict(web, native)
  assert.equal(diagnosis.autoReconcile, true)
  if (diagnosis.autoReconcile) {
    assert.deepEqual(diagnosis.messages[0], { ...user('question'), attachments: [{ name: 'a.png' }], queueItemId: 'q1', timestamp: 1000 })
    assert.equal(diagnosis.messages[1].text, 'final cli answer')
    assert.equal(diagnosis.messages.length, 4)
  }

  const shorter = diagnoseNativeConflict([...web, user('extra'), assistant('web only')], [user('question'), assistant('final cli answer')])
  assert.deepEqual(shorter, {
    autoReconcile: false,
    info: { kind: 'cli_shorter', webTurns: 2, cliTurns: 1, divergedAtTurn: 2, divergedNativeIndex: 2 },
  })

  const diverged = diagnoseNativeConflict(web, [user('edited question'), assistant('other')])
  assert.deepEqual(diverged, {
    autoReconcile: false,
    info: { kind: 'user_diverged', webTurns: 1, cliTurns: 1, divergedAtTurn: 1, divergedNativeIndex: 0 },
  })

  const blocked = diagnoseNativeConflict(web, native, { blockedUsers: new Set([2]) })
  assert.deepEqual(blocked, { autoReconcile: false, info: { kind: 'unanchored', webTurns: 1, cliTurns: 2 } })

  const matchedBlocked = diagnoseNativeConflict(web, [user('question'), assistant('final cli answer')], { blockedUsers: new Set([0]) })
  assert.equal(matchedBlocked.autoReconcile, true)
  if (matchedBlocked.autoReconcile) {
    assert.deepEqual(matchedBlocked.messages[0], { ...user('question'), attachments: [{ name: 'a.png' }], queueItemId: 'q1', timestamp: 1000 })
    assert.equal(matchedBlocked.messages[1].text, 'final cli answer')
  }

  const matchedBlockedWithCliTurn = diagnoseNativeConflict(web, native, { blockedUsers: new Set([0]) })
  assert.equal(matchedBlockedWithCliTurn.autoReconcile, true)
  if (matchedBlockedWithCliTurn.autoReconcile) assert.equal(matchedBlockedWithCliTurn.messages.length, 4)

  assert.deepEqual(preserveMatchingUserMetadata(web, [user('different')]), [user('different')])
})

test('preserveMatchingUserMetadata keeps handoff and route metadata across shifted turns without mis-attaching ambiguous continue prompts', () => {
  const base = 1800000000000
  const handoff = { deliveryId: 'del-1' }
  const route = [{ provider: 'p', model: 'm', routeMode: 'direct' as const }]
  type MetaMsg = { role: string; text: string; timestamp?: number; manualHandoff?: { deliveryId: string }; dshRoutes?: typeof route }
  const web: MetaMsg[] = [
    assistant('post-compaction tail'),
    user('continue', { timestamp: base + 20_000, manualHandoff: { deliveryId: 'del-c' } }),
    user('unique shifted task', { dshRoutes: route }),
    user('continue', { manualHandoff: { deliveryId: 'del-ambig' } }),
    user('specific follow-up', { timestamp: base + 60_000, manualHandoff: handoff }),
  ]
  const native: MetaMsg[] = [
    user('pre-compaction opening', { timestamp: base }),
    assistant('opening answer'),
    user('continue', { timestamp: base + 10_000 }),
    assistant('first continue'),
    user('continue', { timestamp: base + 20_500 }),
    assistant('second continue'),
    user('unique shifted task'),
    assistant('shifted answer'),
    user('continue'),
    user('continue'),
    user('specific follow-up', { timestamp: base + 61_000 }),
  ]
  const preserved = preserveMatchingUserMetadata(web, native)
  assert.deepEqual(preserved[4].manualHandoff, { deliveryId: 'del-c' })
  assert.deepEqual(preserved[6].dshRoutes, route)
  assert.equal(preserved[8].manualHandoff, undefined)
  assert.equal(preserved[9].manualHandoff, undefined)
  assert.deepEqual(preserved[10].manualHandoff, handoff)
})
