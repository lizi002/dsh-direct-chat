import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type ServerResponse } from 'node:http'
import { test, type TestContext } from 'node:test'
import { json, requestError } from '../server/http.mjs'
import { handleTerminal, type SessionTerminals } from '../server/session-terminal.mjs'
import { TerminalRetention } from '../server/terminal-retention.mjs'

type TerminalMap = NonNullable<SessionTerminals['terminals']>
type Terminal = TerminalMap extends Map<string, infer T> ? T : never

const termId = 'terminal:test'
const limit = 65536
const tooLargeMessage = 'Terminal input exceeds the configured limit'

async function fixture(t: TestContext) {
  const writes: string[] = []
  const resizes: [number, number][] = []
  const aborts: AbortController[] = []
  const readers: Promise<void>[] = []
  const retention = new TerminalRetention({ terminate: async () => {} })
  t.after(() => retention.dispose())
  const invalidate = t.mock.method(retention, 'invalidate')
  const terminal: Terminal = {
    id: termId,
    info: { id: termId, title: 'test', cwd: '/tmp', cols: 80, rows: 24, state: 'running', exitCode: null },
    environment: { cwd: '/tmp', maxInputBytes: limit, maxCols: 500, maxRows: 200, scrollback: 1000 },
    ptyProcess: {
      onData: () => undefined,
      onExit: () => undefined,
      write: async data => { writes.push(data) },
      resize: async (cols, rows) => { resizes.push([cols, rows]) },
      terminate: async () => {},
    },
    headless: {
      loadAddon: () => {},
      write: (_data, done) => { done() },
      resize: () => {},
      dispose: () => {},
    },
    serializer: { serialize: () => 'restored' },
    clients: new Set<ServerResponse>(),
    holds: new Map(),
    retention,
    broadcastTerm: () => {},
  }
  const session = { record: { cwd: '/tmp' }, terminals: new Map([[termId, terminal]]) }
  const signal = new AbortController().signal
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    void handleTerminal({
      ctx: {}, signal, session, requirePresent: () => {}, scheduleRelease: () => {},
    }, req, res, url).catch((error: unknown) => {
      const { status, message } = requestError(error)
      if (!res.headersSent) json(res, status ?? 500, { error: message, message })
      else res.end()
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    for (const abort of aborts) abort.abort()
    await Promise.all(readers)
    server.closeAllConnections()
    await new Promise<void>((resolve, fail) => server.close(error => error ? fail(error) : resolve()))
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const endpoint = `http://127.0.0.1:${address.port}/api/direct-chat/sessions/test/terminal`
  const attach = async (attachmentId: string) => {
    const abort = new AbortController()
    aborts.push(abort)
    const query = new URLSearchParams({ attach: '1', termId, attachmentId })
    const response = await fetch(`${endpoint}?${query}`, { signal: abort.signal })
    assert.equal(response.status, 200)
    const reader = response.body!.getReader()
    readers.push((async () => {
      try { while (!(await reader.read()).done) {} } catch {}
    })())
    return { response, abort }
  }
  const write = (fields: Record<string, unknown>) => fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'write', termId, ...fields }),
  })
  return { terminal, retention, invalidate, writes, resizes, attach, write }
}

test('terminal write enforces the configured input byte limit at the boundary', async t => {
  const h = await fixture(t)
  await h.attach('tab')
  const invalidations = h.invalidate.mock.callCount()
  const accepted = 'a'.repeat(limit)
  const ok = await h.write({ attachmentId: 'tab', data: accepted })
  assert.equal(ok.status, 200)
  assert.deepEqual(await ok.json(), { ok: true })
  assert.deepEqual(h.writes, [accepted])
  assert.equal(h.invalidate.mock.callCount(), invalidations + 1)

  const rejected = await h.write({ attachmentId: 'tab', data: 'a'.repeat(limit + 1) })
  assert.equal(rejected.status, 413)
  assert.deepEqual(await rejected.json(), { error: tooLargeMessage, message: tooLargeMessage })
  assert.deepEqual(h.writes, [accepted])
  assert.equal(h.invalidate.mock.callCount(), invalidations + 1)
})

test('terminal input byte counting uses UTF-8 bytes and follows the terminal environment', async t => {
  const h = await fixture(t)
  await h.attach('tab')
  const exact = 'a' + '测'.repeat(21845)
  assert.equal(Buffer.byteLength(exact), limit)
  assert.equal((await h.write({ attachmentId: 'tab', data: exact })).status, 200)
  const tooLarge = '测'.repeat(21846)
  assert.ok(tooLarge.length < limit && Buffer.byteLength(tooLarge) > limit)
  const rejected = await h.write({ attachmentId: 'tab', data: tooLarge })
  assert.equal(rejected.status, 413)
  assert.equal((await rejected.json() as { message?: string }).message, tooLargeMessage)
  assert.deepEqual(h.writes, [exact])

  h.terminal.environment.maxInputBytes = 4
  assert.equal((await h.write({ attachmentId: 'tab', data: '1234' })).status, 200)
  const custom = await h.write({ attachmentId: 'tab', data: '12345' })
  assert.equal(custom.status, 413)
  assert.deepEqual(h.writes, [exact, '1234'])
})

test('terminal input ownership is checked before the byte limit', async t => {
  const h = await fixture(t)
  await h.attach('owner')
  const oversized = 'a'.repeat(limit + 1)
  const invalidations = h.invalidate.mock.callCount()
  for (const fields of [{ attachmentId: 'other', data: oversized }, { data: oversized }]) {
    const response = await h.write(fields)
    assert.equal(response.status, 409)
    assert.deepEqual(await response.json(), {
      error: 'Terminal input belongs to another connection',
      message: 'Terminal input belongs to another connection',
    })
  }
  assert.deepEqual(h.writes, [])
  assert.equal(h.invalidate.mock.callCount(), invalidations)
})

test('terminal writes with empty, non-string, or non-running input remain no-ops', async t => {
  const h = await fixture(t)
  await h.attach('tab')
  const invalidations = h.invalidate.mock.callCount()
  for (const data of ['', undefined, 42, null]) {
    const response = await h.write({ attachmentId: 'tab', data })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { ok: true })
  }
  h.terminal.info = { ...h.terminal.info, state: 'exited' }
  assert.equal((await h.write({ attachmentId: 'tab', data: 'ignored' })).status, 200)
  assert.deepEqual(h.writes, [])
  assert.equal(h.invalidate.mock.callCount(), invalidations)
  const rejected = await h.write({ attachmentId: 'tab', data: 'a'.repeat(limit + 1) })
  assert.equal(rejected.status, 413)
  assert.deepEqual(h.writes, [])
  assert.equal(h.invalidate.mock.callCount(), invalidations)
})
