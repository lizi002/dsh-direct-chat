import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdir, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { fixtureHome, fixturePlugin } from './fixture-runtime.mts'

type Handler = (req: Readable & { url: string; method: string; headers: Record<string, string> }, res: EventEmitter & {
  headersSent: boolean; setHeader(name: string, value: string): void; writeHead(code: number): void; write(chunk: string): void; end(chunk?: string): void
}) => Promise<void>
type Apply = (ctx: Record<string, unknown>, options: Record<string, unknown>) => void
type Group = { id: string; name: string; cwd: string; nativeIds: string[] }
type RecordLike = Record<string, unknown>
const record = (value: unknown): RecordLike => (value && typeof value === 'object' ? value as RecordLike : {})
const groupsOf = (body: unknown): Group[] => (Array.isArray(record(body).groups) ? record(body).groups as Group[] : [])

test('handoff, fork, and manual new-session send inherit or assign session groups across CLI and native', async t => {
  const { temp, store, defer } = await fixtureHome(t, 'dchat-handoff-groups-')
  const repoDir = join(temp, 'repo')
  const otherDir = join(temp, 'other')
  await mkdir(repoDir, { recursive: true })
  await mkdir(otherDir, { recursive: true })
  const realRepo = await realpath(repoDir)
  const realOther = await realpath(otherDir)

  const sourceId = randomUUID()
  await mkdir(store, { recursive: true })
  await writeFile(join(store, `${sourceId}.json`), JSON.stringify({
    id: sourceId, engine: 'claude', remoteId: randomUUID(), cwd: realRepo, title: 'Grouped Claude',
    createdAt: 1, updatedAt: 2, options: [],
    messages: [{ role: 'user', text: 'Plan' }, { role: 'assistant', text: 'Done' }],
  }))

  const stubClaude = join(temp, 'stub-claude.mjs')
  const stubCodex = join(temp, 'stub-codex.mjs')
  const stubBody = (id: string, label: string) => `
    import { randomUUID } from 'node:crypto'
    const make = (sessionId = randomUUID()) => ({
      id: sessionId, options: [], capabilities: { fork: true },
      async prompt() { return { stopReason: 'end_turn' } }, close() {},
    })
    export default {
      id: ${JSON.stringify(id)}, label: ${JSON.stringify(label)},
      async start() { return make() },
      async fork() { return make() },
      history: { async list() { return [] }, async messages() { return [] } },
    }
  `
  await writeFile(stubClaude, stubBody('claude', 'Claude Code'))
  await writeFile(stubCodex, stubBody('codex', 'Codex'))

  const createdAgents: RecordLike[] = []
  let handler: Handler | undefined
  let dispose: (() => void) | undefined
  const ctx = {
    effect(fn: () => () => void) { dispose = fn() },
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    webServer: { register(route: { handler: Handler }) { handler = route.handler; return () => {} } },
    sessionQuery: {
      async observeSession(id: string) {
        const created = createdAgents.find(entry => entry.sessionId === id)
        if (!created) return null
        const seed = Array.isArray(created.seed) ? created.seed : []
        const events = [...seed, { type: 'user/message', data: { content: 'follow-up' } }]
        return {
          header: { id, cwd: realRepo },
          cursor: events.length - 1,
          data: { async readEvents(from: number, to: number) { return events.slice(from, to) } },
          [Symbol.dispose]() {},
        }
      },
    },
    sessionData: {
      async create(sessionId: string, meta: RecordLike, opts: RecordLike) {
        return { sessionId, meta, seed: opts.seed }
      },
    },
    agents: {
      async createFromData(data: RecordLike, opts: RecordLike) {
        createdAgents.push({ ...data, ...opts })
        return { agent: { id: data.sessionId } }
      },
    },
    agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) },
    workspaceRegistry: {
      environments: { mainDirectory: (id: string) => id === 'env-1' ? realRepo : id },
      list: () => [{ id: 'ws-1', defaultEnvironmentId: 'env-1', async attachSession() {} }],
      async create(path: string) { return { id: 'ws-new', defaultEnvironmentId: path, async attachSession() {} } },
    },
  }
  defer(() => dispose?.())

  const { apply } = await fixturePlugin<{ apply: Apply }>(pathToFileURL(join(process.cwd(), 'index.mjs')).href + `?groups=${Date.now()}`)
  apply(ctx, { engines: [], engineModules: [stubClaude, stubCodex] })
  assert.ok(handler)
  const dispatch = handler

  const request = async (method: string, url: string, body?: object) => {
    const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {
      method, url, headers: { 'content-type': 'application/json' },
    })
    let status = 200
    let text = ''
    const res = Object.assign(new EventEmitter(), {
      headersSent: false,
      setHeader() {},
      writeHead(code: number) { status = code; this.headersSent = true },
      write(chunk: string) { text += chunk },
      end(chunk?: string) { if (chunk) text += chunk },
    })
    await dispatch(req, res)
    return { status, body: text ? JSON.parse(text) as unknown : undefined }
  }

  const g1Res = await request('POST', '/api/direct-chat/session-groups', { action: 'create', cwd: realRepo, name: 'Alpha' })
  assert.equal(g1Res.status, 200)
  const g1 = groupsOf(g1Res.body)[0].id
  const g2Res = await request('POST', '/api/direct-chat/session-groups', { action: 'create', cwd: realRepo, name: 'Beta' })
  const g2 = groupsOf(g2Res.body).find(g => g.name === 'Beta')!.id
  const otherGroupRes = await request('POST', '/api/direct-chat/session-groups', { action: 'create', cwd: realOther, name: 'Other' })
  const otherGroup = groupsOf(otherGroupRes.body).find(g => g.name === 'Other')!.id
  await request('POST', '/api/direct-chat/session-groups', { action: 'move', kind: 'direct', sessionId: sourceId, cwd: realRepo, groupId: g1 })

  const preview = await request('POST', '/api/direct-chat/handoff/preview', {
    sourceEngine: 'claude', sourceSessionId: sourceId, targetEngine: 'codex',
  })
  assert.equal(preview.status, 200)
  assert.equal(record(preview.body).sourceGroupId, g1)
  assert.deepEqual((record(preview.body).workspaceGroups as { id: string; name: string }[]).map(g => g.id).sort(), [g1, g2].sort())

  // 1. CLI -> CLI inherits source group by default
  const inheritCli = await request('POST', '/api/direct-chat/handoff/create', {
    sourceEngine: 'claude', sourceSessionId: sourceId, targetEngine: 'codex',
  })
  assert.equal(inheritCli.status, 201)
  const inheritedCliId = String(record(record(inheritCli.body).session).id)

  // 2. CLI -> CLI with groupId: null stays ungrouped
  const ungroupedCli = await request('POST', '/api/direct-chat/handoff/create', {
    sourceEngine: 'claude', sourceSessionId: sourceId, targetEngine: 'codex', groupId: null,
  })
  assert.equal(ungroupedCli.status, 201)
  const ungroupedCliId = String(record(record(ungroupedCli.body).session).id)

  // 3. CLI -> CLI with explicit groupId picks Beta
  const explicitCli = await request('POST', '/api/direct-chat/handoff/create', {
    sourceEngine: 'claude', sourceSessionId: sourceId, targetEngine: 'codex', groupId: g2,
  })
  assert.equal(explicitCli.status, 201)
  const explicitCliId = String(record(record(explicitCli.body).session).id)

  // 4. Invalid / missing / cross-workspace groupId rejected
  assert.equal((await request('POST', '/api/direct-chat/handoff/create', {
    sourceEngine: 'claude', sourceSessionId: sourceId, targetEngine: 'codex', groupId: 'not-a-uuid',
  })).status, 400)
  assert.equal((await request('POST', '/api/direct-chat/handoff/create', {
    sourceEngine: 'claude', sourceSessionId: sourceId, targetEngine: 'codex', groupId: randomUUID(),
  })).status, 404)
  assert.equal((await request('POST', '/api/direct-chat/handoff/create', {
    sourceEngine: 'claude', sourceSessionId: sourceId, targetEngine: 'codex', groupId: otherGroup,
  })).status, 409)

  // 5. CLI -> Native (seeded) inherits source group, then Native -> CLI inherits it back
  const seededNative = await request('POST', '/api/direct-chat/handoff/create', {
    sourceEngine: 'claude', sourceSessionId: sourceId, targetEngine: 'native',
  })
  assert.equal(seededNative.status, 201)
  const nativeId = String(record(seededNative.body).targetSessionId)
  const listedAfterNative = groupsOf((await request('GET', '/api/direct-chat/session-groups')).body)
  assert.ok(listedAfterNative.find(g => g.id === g1)?.nativeIds.includes(nativeId))

  const nativeBack = await request('POST', '/api/direct-chat/handoff/create', {
    sourceEngine: 'native', sourceSessionId: nativeId, targetEngine: 'codex',
  })
  assert.equal(nativeBack.status, 201)
  const nativeBackId = String(record(record(nativeBack.body).session).id)

  // 6. Fork inherits source group
  const forkRes = await request('POST', `/api/direct-chat/sessions/${sourceId}/fork`, {})
  assert.equal(forkRes.status, 201)
  const forkedId = String(record(forkRes.body).id)

  // 7. Manual handoff -> newSession.groupId assigns Beta on first message, rejects cross-workspace group
  assert.equal((await request('POST', '/api/direct-chat/handoff/message', {
    sourceSessionId: sourceId, messageIndex: 1, role: 'assistant', text: 'Done',
    targetEngine: 'codex', targetCwd: realRepo, requestId: randomUUID(),
    newSession: { groupId: otherGroup },
  })).status, 409)
  assert.equal((await request('POST', '/api/direct-chat/handoff/message', {
    sourceSessionId: sourceId, messageIndex: 1, role: 'assistant', text: 'Done',
    targetEngine: 'codex', targetCwd: realRepo, requestId: randomUUID(),
    newSession: { groupId: 'bad' },
  })).status, 400)
  const manualNew = await request('POST', '/api/direct-chat/handoff/message', {
    sourceSessionId: sourceId, messageIndex: 1, role: 'assistant', text: 'Done',
    targetEngine: 'codex', targetCwd: realRepo, requestId: randomUUID(),
    newSession: { groupId: g2 },
  })
  assert.equal(manualNew.status, 202)
  const manualNewId = String(record(manualNew.body).sessionId)

  const rows = (record((await request('GET', '/api/direct-chat/sessions')).body).sessions as { id: string; sessionGroup?: { id: string } }[])
  const groupOf = (id: string) => rows.find(row => row.id === id)?.sessionGroup?.id ?? null
  assert.equal(groupOf(inheritedCliId), g1)
  assert.equal(groupOf(ungroupedCliId), null)
  assert.equal(groupOf(explicitCliId), g2)
  assert.equal(groupOf(nativeBackId), g1)
  assert.equal(groupOf(forkedId), g1)
  assert.equal(groupOf(manualNewId), g2)
})
