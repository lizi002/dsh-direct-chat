import assert from 'node:assert/strict'
import test, { afterEach } from 'node:test'
import {
  askSessionSideQuestion,
  closeSideQuestion,
  getSideQuestion,
  isSideQuestionPending,
  resetSideQuestionsForTests,
  subscribeSideQuestion,
  toggleSideQuestionCollapsed,
} from './side-question-store.mts'

const originalFetch = globalThis.fetch

afterEach(() => {
  resetSideQuestionsForTests()
  globalThis.fetch = originalFetch
})

function sseResponse(chunks: string[]) {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}

test('side-question store streams SSE deltas, survives session isolation, and clears on explicit close', async () => {
  const seenA: string[] = []
  const unsubA = subscribeSideQuestion('s1', () => {
    const snap = getSideQuestion('s1')
    seenA.push(snap ? `${snap.status}:${snap.text}` : 'null')
  })
  let accepted = 0
  globalThis.fetch = async () => sseResponse([
    ': connected\n\n',
    'event: delta\ndata: {"delta":"Hel"}\n\n',
    'event: delta\ndata: {"delta":"lo"}\n\n',
    'event: done\ndata: {"text":"Hello!"}\n\n',
  ])
  await askSessionSideQuestion('s1', 'Why?', () => { accepted++ })
  assert.equal(accepted, 1)
  assert.equal(getSideQuestion('s2'), null)
  assert.equal(getSideQuestion('s1')?.status, 'done')
  assert.equal(getSideQuestion('s1')?.text, 'Hello!')
  assert.ok(seenA.includes('pending:Hel'))
  assert.ok(seenA.includes('pending:Hello'))
  toggleSideQuestionCollapsed('s1')
  assert.equal(getSideQuestion('s1')?.collapsed, true)
  closeSideQuestion('s1')
  assert.equal(getSideQuestion('s1'), null)
  unsubA()
})

test('side-question store supports JSON fallback and keeps real server error message', async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({ text: 'json-reply' }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
  await askSessionSideQuestion('s-json', 'Q1')
  assert.equal(getSideQuestion('s-json')?.text, 'json-reply')

  let accepted = 0
  globalThis.fetch = async () => new Response(JSON.stringify({ message: 'Side question is busy' }), {
    status: 409,
    headers: { 'Content-Type': 'application/json' },
  })
  await askSessionSideQuestion('s-err', 'Q2', () => { accepted++ })
  assert.equal(accepted, 0)
  assert.equal(getSideQuestion('s-err')?.status, 'error')
  assert.equal(getSideQuestion('s-err')?.error, 'Side question is busy')
})

test('closing a pending side question aborts only that session and never resurrects state', async () => {
  let aborted1 = false
  let aborted2 = false
  const gate1 = Promise.withResolvers<Response>()
  const gate2 = Promise.withResolvers<Response>()
  globalThis.fetch = async (input, init) => {
    const url = String(input)
    if (url.includes('/p1/')) {
      init?.signal?.addEventListener('abort', () => { aborted1 = true })
      return gate1.promise
    }
    init?.signal?.addEventListener('abort', () => { aborted2 = true })
    return gate2.promise
  }
  const run1 = askSessionSideQuestion('p1', 'one')
  const run2 = askSessionSideQuestion('p2', 'two')
  assert.equal(isSideQuestionPending('p1'), true)
  assert.equal(isSideQuestionPending('p2'), true)
  closeSideQuestion('p1')
  assert.equal(aborted1, true)
  assert.equal(aborted2, false)
  gate1.resolve(new Response(JSON.stringify({ text: 'late' }), { headers: { 'Content-Type': 'application/json' } }))
  gate2.resolve(new Response(JSON.stringify({ text: 'kept' }), { headers: { 'Content-Type': 'application/json' } }))
  await Promise.all([run1, run2])
  assert.equal(getSideQuestion('p1'), null)
  assert.equal(getSideQuestion('p2')?.text, 'kept')
})

test('side-question store caps idle entries at 24 without evicting pending ones', async () => {
  const gate = Promise.withResolvers<Response>()
  globalThis.fetch = async input => {
    if (String(input).includes('/pending/')) return gate.promise
    return new Response(JSON.stringify({ text: 'ok' }), { headers: { 'Content-Type': 'application/json' } })
  }
  const pending = askSessionSideQuestion('pending', 'keep')
  for (let i = 0; i < 28; i++) {
    await askSessionSideQuestion(`idle-${i}`, `q-${i}`)
  }
  let idleCount = 0
  for (let i = 0; i < 28; i++) {
    if (getSideQuestion(`idle-${i}`)) idleCount++
  }
  assert.equal(idleCount, 24)
  assert.equal(isSideQuestionPending('pending'), true)
  gate.resolve(new Response(JSON.stringify({ text: 'done' }), { headers: { 'Content-Type': 'application/json' } }))
  await pending
  assert.equal(getSideQuestion('pending')?.status, 'done')
})
