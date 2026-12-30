import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createAcpEngine, startAcpSession } from 'dsh-direct-chat/acp'
import { createAcpToolNormalizer, createReplayAccumulator, extractAcpPlanEntries, normalizeAcpTurnUsage } from '../engines/acp/client.mjs'
import { createEngineRegistry } from 'dsh-direct-chat/registry'
import type { EngineEvents } from 'dsh-direct-chat/engine-types'

async function createFakeAcpScript(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'direct-chat-acp-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const script = join(dir, 'fake-acp.mjs')
  await writeFile(script, `
import readline from 'node:readline'

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
let currentModel = 'fast'
let activePromptId = null
const pendingApprovals = new Map()
let seq = 100

function send(msg) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n')
}

function configOptions() {
  return [{
    id: 'model',
    name: 'Model',
    type: 'select',
    currentValue: currentModel,
    options: [
      { value: 'fast', name: 'Fast' },
      { value: 'deep', name: 'Deep' },
    ],
  }]
}

rl.on('line', line => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  const { id, method, params, result } = msg
  if (!method && id != null && pendingApprovals.has(id)) {
    const resolve = pendingApprovals.get(id)
    pendingApprovals.delete(id)
    resolve(result)
    return
  }
  if (method === 'initialize') {
    send({
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          promptCapabilities: { image: true, audio: false },
          loadSession: true,
          sessionCapabilities: { fork: true, load: true },
        },
      },
    })
    return
  }
  if (method === 'session/new') {
    send({ id, result: { sessionId: 'acp-session-1', configOptions: configOptions() } })
    return
  }
  if (method === 'session/load') {
    send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'earlier question' } } } })
    send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'earlier answer' } } } })
    send({ id, result: { sessionId: params.sessionId, configOptions: configOptions() } })
    return
  }
  if (method === 'session/resume') {
    send({ id, result: { sessionId: params.sessionId, configOptions: configOptions() } })
    return
  }
  if (method === 'session/fork') {
    send({ id, result: { sessionId: params.sessionId + '-fork', configOptions: configOptions() } })
    return
  }
  if (method === 'session/set_config_option') {
    if (params.configId === 'model') currentModel = params.value
    send({ id, result: { configOptions: configOptions() } })
    return
  }
  if (method === 'session/prompt') {
    activePromptId = id
    const text = params.prompt.filter(b => b.type === 'text').map(b => b.text).join('')
    if (text.includes('ask-permission')) {
      const permId = ++seq
      pendingApprovals.set(permId, outcome => {
        const selected = outcome?.outcome?.optionId ?? 'cancelled'
        send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'approved:' + selected } } } })
        send({ id, result: { stopReason: 'end_turn' } })
        activePromptId = null
      })
      send({
        id: permId,
        method: 'session/request_permission',
        params: {
          sessionId: params.sessionId,
          toolCall: { toolCallId: 'tool-1', title: 'Run check', kind: 'execute', status: 'pending' },
          options: [
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          ],
        },
      })
      return
    }
    if (text.includes('wait-cancel')) {
      return
    }
    send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking...' } } } })
    send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '[' + currentModel + '] ' + text } } } })
    send({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 120, outputTokens: 30, cachedReadTokens: 20 } } })
    activePromptId = null
    return
  }
  if (method === 'session/cancel') {
    if (activePromptId != null) {
      const idToCancel = activePromptId
      activePromptId = null
      send({ id: idToCancel, result: { stopReason: 'cancelled' } })
    }
    return
  }
  if (method === 'session/close') {
    send({ id, result: {} })
    process.exit(0)
  }
})
`)
  return { dir, script }
}

test('createAcpEngine drives prompt, configure, permissions, cancel, replayHistory and fork over stdio ACP', async t => {
  const { dir, script } = await createFakeAcpScript(t)
  const engine = createAcpEngine({
    id: 'fake-acp',
    label: 'Fake ACP',
    command: process.execPath,
    args: [script],
    forkCapability: 'negotiated',
    replayHistory: true,
    localArchive: true,
  })

  // Must pass strict registry validation cleanly.
  const registry = createEngineRegistry({ engines: [] })
  const unregister = registry.register(engine)
  assert.equal(registry.has('fake-acp'), true)
  unregister()

  const controller = new AbortController()
  const updates: EngineEvents['update'][] = []
  const usages: EngineEvents['usage'][] = []
  const turnUsages: EngineEvents['turn_usage'][] = []
  let pendingPerm: EngineEvents['permission'] | undefined

  const session = await engine.start({
    cwd: dir,
    engine: 'fake-acp',
    replayHistory: false,
    signal: controller.signal,
    emit(event, payload) {
      if (event === 'update') updates.push(payload)
      else if (event === 'usage') usages.push(payload)
      else if (event === 'turn_usage') turnUsages.push(payload)
      else if (event === 'permission') pendingPerm = payload
    },
  })

  try {
    assert.equal(session.id, 'acp-session-1')
    assert.equal(session.capabilities?.image, true)
    assert.equal(session.capabilities?.fork, true)
    assert.equal(session.options[0]?.currentValue, 'fast')

    const configured = await session.configure('model', 'deep')
    assert.equal(configured[0]?.currentValue, 'deep')

    const first = await session.prompt('hello acp', [])
    assert.deepEqual(first, { stopReason: 'end_turn' })
    assert.ok(updates.some(u => u.update.sessionUpdate === 'agent_message_chunk' && u.update.content.text === '[deep] hello acp'))
    assert.equal(usages[0]?.inputTokens, 140)
    assert.equal(usages[0]?.outputTokens, 30)
    assert.equal(turnUsages[0]?.totalTokens, 170)

    // Interactive permission flow.
    const permPrompt = session.prompt('please ask-permission', [])
    for (let i = 0; i < 40 && !pendingPerm; i++) await new Promise(r => setTimeout(r, 10))
    assert.equal(pendingPerm?.toolCall.toolCallId, 'tool-1')
    await session.approve('tool-1', 'allow')
    await permPrompt
    assert.ok(updates.some(u => u.update.sessionUpdate === 'agent_message_chunk' && u.update.content.text === 'approved:allow'))

    // Cancel flow.
    const cancelPrompt = session.prompt('wait-cancel', [])
    await new Promise(r => setTimeout(r, 30))
    await session.cancel()
    assert.deepEqual(await cancelPrompt, { stopReason: 'cancelled' })
  } finally {
    await session.close()
  }

  // History replay via session/load.
  const replayed: EngineEvents['history'][] = []
  const loaded = await engine.start({
    cwd: dir,
    engine: 'fake-acp',
    resumeId: 'acp-session-1',
    replayHistory: true,
    signal: controller.signal,
    emit(event, payload) {
      if (event === 'history') replayed.push(payload)
    },
  })
  try {
    assert.equal(loaded.id, 'acp-session-1')
    assert.deepEqual(replayed[0]?.messages, [
      { role: 'user', text: 'earlier question' },
      { role: 'assistant', text: 'earlier answer' },
    ])
  } finally {
    await loaded.close()
  }

  // Fork flow.
  assert.ok(engine.fork)
  const forked = await engine.fork({
    cwd: dir,
    sourceId: 'acp-session-1',
    signal: controller.signal,
    emit() {},
  })
  try {
    assert.equal(forked.id, 'acp-session-1-fork')
  } finally {
    await forked.close()
  }
})

test('createAcpEngine auto-integrates context.dsh controls, legacy models/modes, and ACP session/list history', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'direct-chat-acp-auto-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const script = join(dir, 'legacy-and-list-acp.mjs')
  await writeFile(script, `
import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
let currentModel = 'legacy-a'
let currentMode = 'build'
const send = msg => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n')

rl.on('line', line => {
  if (!line.trim()) return
  const { id, method, params } = JSON.parse(line)
  if (method === 'initialize') {
    send({
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          promptCapabilities: { image: true },
          loadSession: true,
          sessionCapabilities: { list: {}, fork: {} },
        },
      },
    })
    return
  }
  if (method === 'session/list') {
    send({
      id,
      result: {
        sessions: [
          { sessionId: 'draft-empty', cwd: ${JSON.stringify(dir)}, title: 'New session - 2026-12-18T08:05:00.000Z', updatedAt: '2026-12-18T08:05:00.000Z' },
          { sessionId: 'hist-1', cwd: ${JSON.stringify(dir)}, title: 'Saved ACP chat', updatedAt: '2026-12-18T08:00:00.000Z' },
        ],
      },
    })
    return
  }
  if (method === 'session/new') {
    send({
      id,
      result: {
        sessionId: 'legacy-1',
        models: {
          currentModelId: currentModel,
          availableModels: [
            { modelId: 'legacy-a', name: 'Legacy A' },
            { modelId: 'legacy-b', name: 'Legacy B' },
          ],
        },
        modes: {
          currentModeId: currentMode,
          availableModes: [
            { id: 'build', name: 'Build' },
            { id: 'plan', name: 'Plan' },
          ],
        },
      },
    })
    return
  }
  if (method === 'session/set_model') {
    currentModel = params.modelId
    send({ id, result: {} })
    return
  }
  if (method === 'session/set_mode') {
    currentMode = params.modeId
    send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'current_mode_update', currentModeId: currentMode } } })
    send({ id, result: {} })
    return
  }
  if (method === 'session/load') {
    send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'saved prompt' } } } })
    send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'saved thought' } } } })
    send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'saved answer' } } } })
    send({ id, result: {} })
    return
  }
  if (method === 'session/prompt') {
    send({
      method: 'session/update',
      params: {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'exec-1',
          kind: 'execute',
          status: 'completed',
          title: 'echo ok',
          rawInput: { command: 'echo ok' },
          rawOutput: { output: 'ok\\n', metadata: { exit: 0 } },
        },
      },
    })
    send({
      method: 'session/update',
      params: {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: JSON.stringify({ model: currentModel, mode: currentMode, baseUrl: process.env.OPENAI_BASE_URL ?? null, key: process.env.OPENAI_API_KEY ?? null }) },
        },
      },
    })
    send({ id, result: { stopReason: 'end_turn' } })
  }
})
`)

  // Minimal createAcpEngine call relies on automatic defaults (fork, replay, archive, acpHistory).
  const engine = createAcpEngine({
    id: 'auto-acp',
    label: 'Auto ACP',
    command: process.execPath,
    args: [script],
    dshProtocol: 'openai-responses',
  })
  assert.equal(engine.forkCapability, 'negotiated')
  assert.equal(engine.replayHistory, true)
  assert.equal(engine.localArchive, true)
  assert.ok(engine.history)

  // 1) Automatic ACP session/list + session/load history discovery (filters empty placeholder drafts).
  const listed = await engine.history.list({ home: dir, directory: dir })
  assert.equal(listed.length, 1)
  assert.equal(listed[0]?.remoteId, 'hist-1')
  assert.equal(listed[0]?.title, 'Saved ACP chat')
  const replayed = await engine.history.messages(listed[0]!)
  assert.deepEqual(replayed, [
    { role: 'user', text: 'saved prompt' },
    { role: 'assistant', text: 'saved answer', thought: 'saved thought', steps: [{ kind: 'thought', text: 'saved thought' }] },
  ])

  // 2) Legacy models/modes without DSH.
  const controller = new AbortController()
  const plain = await engine.start({ cwd: dir, engine: 'auto-acp', replayHistory: false, signal: controller.signal, emit() {} })
  try {
    assert.deepEqual(plain.options.map(o => [o.id, o.currentValue]), [['model', 'legacy-a'], ['mode', 'build']])
    const afterModel = await plain.configure('model', 'legacy-b')
    assert.equal(afterModel.find(o => o.id === 'model')?.currentValue, 'legacy-b')
    const afterMode = await plain.configure('mode', 'plan')
    assert.equal(afterMode.find(o => o.id === 'mode')?.currentValue, 'plan')
  } finally {
    await plain.close()
  }

  // 3) Automatic context.dsh takeover + default OPENAI_BASE_URL / OPENAI_API_KEY env injection.
  let dshModel = 'deepseek-chat'
  let dshEffort = 'medium'
  const dshUpdates: EngineEvents['update'][] = []
  const withDsh = await engine.start({
    cwd: dir,
    engine: 'auto-acp',
    replayHistory: false,
    signal: controller.signal,
    dsh: {
      protocol: 'openai-responses',
      baseUrl: 'http://127.0.0.1:43210',
      token: 'dsh-ephemeral-token',
      controls: {
        get model() { return dshModel },
        models: [
          { id: 'deepseek-chat', name: 'DeepSeek Chat', routeMode: 'converted' },
          { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner', routeMode: 'converted' },
        ],
        imageMimeTypes: ['image/png', 'image/webp'],
        get effort() {
          return {
            currentValue: dshEffort,
            options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }],
          }
        },
        async setModel(value) { dshModel = value },
        setEffort(value) { dshEffort = value },
        setTitleModel() {},
      },
    },
    emit(event, payload) {
      if (event === 'update') dshUpdates.push(payload)
    },
  })
  try {
    assert.deepEqual(withDsh.capabilities?.imageMimeTypes, ['image/png', 'image/webp'])
    assert.deepEqual(withDsh.options.map(o => [o.id, o.category, o.currentValue]), [
      ['model', 'model', 'deepseek-chat'],
      ['reasoning_effort', 'thought_level', 'medium'],
      ['mode', 'mode', 'build'],
    ])
    const afterDshModel = await withDsh.configure('model', 'deepseek-reasoner')
    assert.equal(dshModel, 'deepseek-reasoner')
    assert.equal(afterDshModel.find(o => o.id === 'model')?.currentValue, 'deepseek-reasoner')
    const afterEffort = await withDsh.configure('reasoning_effort', 'high')
    assert.equal(dshEffort, 'high')
    assert.equal(afterEffort.find(o => o.id === 'reasoning_effort')?.currentValue, 'high')
    const afterMode = await withDsh.configure('mode', 'plan')
    assert.equal(afterMode.find(o => o.id === 'mode')?.currentValue, 'plan')

    await withDsh.prompt('check env', [])
    const toolEvent = dshUpdates.find(u => u.update.sessionUpdate === 'tool_call_update')
    assert.ok(toolEvent && toolEvent.update.sessionUpdate === 'tool_call_update')
    assert.deepEqual((toolEvent.update as unknown as Record<string, unknown>).execution, { command: 'echo ok', output: 'ok\n', exitCode: 0 })
    const chunk = dshUpdates.find(u => u.update.sessionUpdate === 'agent_message_chunk')
    assert.ok(chunk && chunk.update.sessionUpdate === 'agent_message_chunk')
    const observed = JSON.parse(chunk.update.content.text)
    assert.equal(observed.baseUrl, 'http://127.0.0.1:43210/v1')
    assert.equal(observed.key, 'dsh-ephemeral-token')
    assert.equal(observed.mode, 'plan')
  } finally {
    await withDsh.close()
  }
})

test('createAcpToolNormalizer populates search/fetch titles, previews, and failed tool errors across updates', () => {
  const normalize = createAcpToolNormalizer()

  // Search tool: initial tool_call has bare title + rawInput, later update has only rawOutput.
  const searchStart = normalize({
    sessionUpdate: 'tool_call',
    toolCallId: 's-1',
    kind: 'search',
    title: 'grep',
    status: 'in_progress',
    rawInput: { pattern: 'createAcpEngine' },
  })
  assert.equal(searchStart.title, 'grep: createAcpEngine')

  const searchDone = normalize({
    sessionUpdate: 'tool_call_update',
    toolCallId: 's-1',
    status: 'completed',
    rawOutput: { output: 'engines/acp/index.mts:12:export function createAcpEngine' },
  })
  assert.equal(searchDone.title, 'grep: createAcpEngine')
  assert.equal(searchDone.kind, 'search')
  const searchPreview = searchDone.search as { kind: string; files: Array<{ path: string }> }
  assert.equal(searchPreview?.kind, 'matches')
  assert.equal(searchPreview?.files[0]?.path, 'engines/acp/index.mts')

  // Fetch tool: completed builds read preview; failed populates error text.
  const fetchStart = normalize({
    sessionUpdate: 'tool_call',
    toolCallId: 'f-1',
    kind: 'fetch',
    title: 'webfetch',
    status: 'in_progress',
    rawInput: { url: 'https://example.test/docs' },
  })
  assert.equal(fetchStart.title, 'webfetch: https://example.test/docs')

  const fetchDone = normalize({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'f-1',
    status: 'completed',
    content: [{ type: 'content', content: { type: 'text', text: '# Docs\nHello world' } }],
  })
  const fetchRead = fetchDone.read as { label: string; lines: Array<{ text: string }> }
  assert.equal(fetchRead?.label, 'https://example.test/docs')
  assert.equal(fetchRead?.lines.length, 2)

  normalize({
    sessionUpdate: 'tool_call',
    toolCallId: 'f-2',
    kind: 'fetch',
    title: 'webfetch',
    status: 'in_progress',
    rawInput: { url: 'https://blocked.test' },
  })
  const fetchFailed = normalize({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'f-2',
    status: 'failed',
    rawOutput: { error: 'HTTP 403 Forbidden' },
  })
  assert.equal(fetchFailed.title, 'webfetch: https://blocked.test')
  assert.equal(fetchFailed.error, 'HTTP 403 Forbidden')

  // Execute tool with command in title (no rawInput.command) populates execution.command.
  const execDone = normalize({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'e-1',
    kind: 'execute',
    title: 'git status --short',
    status: 'completed',
    locations: [{ path: '/repo' }],
    rawOutput: { output: ' M index.mts\n', exitCode: 0 },
  })
  assert.deepEqual(execDone.execution, { command: 'git status --short', output: ' M index.mts\n', exitCode: 0 })

  // Edit tool with ACP spec diff content populates diffs + locations.
  const editDone = normalize({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'ed-1',
    kind: 'edit',
    title: 'edit',
    status: 'completed',
    content: [{ type: 'diff', path: '/repo/a.ts', oldText: 'const a = 1\n', newText: 'const a = 2\n' }],
  })
  const editDiffs = editDone.diffs as Array<{ path: string }>
  assert.equal(editDiffs?.[0]?.path, '/repo/a.ts')
  assert.deepEqual(editDone.locations, [{ path: '/repo/a.ts' }])

  // Follow-up tool_call_update preserves accumulated execution output/exitCode, strips nulls,
  // supports separate stdout/stderr, and keeps failed execute error text.
  normalize({
    sessionUpdate: 'tool_call',
    toolCallId: 'e-seq',
    kind: 'execute',
    title: 'Bash',
    status: 'in_progress',
    rawInput: { command: 'npm test' },
  })
  const execMid = normalize({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'e-seq',
    status: 'in_progress',
    title: null,
    locations: null,
    rawInput: {},
    rawOutput: { stdout: 'running...\n', stderr: 'warn: slow\n' },
  })
  assert.equal(execMid.title, 'Bash', 'null title must not overwrite known title')
  assert.equal('locations' in execMid, false, 'null optional fields should be stripped from tool_call_update')
  assert.deepEqual(execMid.execution, { command: 'npm test', stdout: 'running...\n', stderr: 'warn: slow\n' })

  const execEnd = normalize({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'e-seq',
    status: 'failed',
    rawOutput: { exitCode: 1, error: 'Command failed with exit code 1' },
  })
  assert.deepEqual(execEnd.execution, { command: 'npm test', stdout: 'running...\n', stderr: 'warn: slow\n', exitCode: 1 })
  assert.equal(execEnd.error, 'Command failed with exit code 1')

  // Windows drive-letter grep matches are parsed cleanly.
  const winSearch = normalize({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'win-s',
    kind: 'search',
    status: 'completed',
    rawOutput: { output: 'C:\\repo\\src\\app.ts:42:export const x = 1' },
  })
  const winPreview = winSearch.search as { kind: string; files: Array<{ path: string; matches: Array<{ lineNumber: number }> }> }
  assert.equal(winPreview?.kind, 'matches')
  assert.equal(winPreview?.files[0]?.path, 'C:\\repo\\src\\app.ts')
  assert.equal(winPreview?.files[0]?.matches[0]?.lineNumber, 42)
})

test('createAcpToolNormalizer refreshes recency on updates so active early tool metadata is not evicted', () => {
  const normalize = createAcpToolNormalizer()
  normalize({
    sessionUpdate: 'tool_call',
    toolCallId: 'early',
    kind: 'execute',
    title: 'Early command',
    rawInput: { command: 'echo early' },
  })
  for (let index = 0; index < 127; index += 1) {
    normalize({
      sessionUpdate: 'tool_call',
      toolCallId: `tool-${index}`,
      kind: 'read',
      title: `Read ${index}`,
    })
  }
  // Re-touch the early tool so it becomes most recently used before the next insertions.
  const refreshed = normalize({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'early',
    status: 'in_progress',
    rawInput: { command: 'echo early', extra: 'updated' },
  })
  assert.equal(refreshed.kind, 'execute')
  assert.deepEqual(refreshed.execution, { command: 'echo early' })

  normalize({
    sessionUpdate: 'tool_call',
    toolCallId: 'overflow-1',
    kind: 'read',
    title: 'Overflow read 1',
  })
  normalize({
    sessionUpdate: 'tool_call',
    toolCallId: 'overflow-2',
    kind: 'read',
    title: 'Overflow read 2',
  })
  // The refreshed early tool must still retain its metadata after the 129th insertion.
  const afterOverflow = normalize({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'early',
    status: 'completed',
    rawOutput: { stdout: 'done', exitCode: 0 },
  })
  assert.equal(afterOverflow.title, 'Early command')
  assert.equal(afterOverflow.kind, 'execute')
  assert.deepEqual(afterOverflow.execution, { command: 'echo early', stdout: 'done', exitCode: 0 })
})

test('ACP session handles dynamic DSH vision capabilities, session/load resume fallback, and fork DSH forwarding', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-acp-review-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const script = join(dir, 'mock-acp-review.mjs')
  await writeFile(script, `
import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
const send = msg => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n')

rl.on('line', line => {
  if (!line.trim()) return
  const { id, method, params } = JSON.parse(line)
  if (method === 'initialize') {
    send({
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          promptCapabilities: { image: true },
          loadSession: true,
          sessionCapabilities: { fork: {} },
        },
      },
    })
    return
  }
  if (method === 'session/new') {
    send({
      method: 'session/update',
      params: {
        sessionId: 'dyn-1',
        update: {
          sessionUpdate: 'config_option_update',
          configOptions: [{ id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: 'build', options: [{ value: 'build', name: 'Build' }] }],
        },
      },
    })
    send({ id, result: { sessionId: 'dyn-1' } })
    return
  }
  if (method === 'session/load') {
    send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'replayed' } } } })
    send({ id, result: {} })
    return
  }
  if (method === 'session/fork') {
    send({ id, result: { sessionId: 'forked-dsh-1' } })
    return
  }
  if (method === 'session/prompt') {
    send({ id, result: { stopReason: 'end_turn' } })
  }
})
`)

  const engine = createAcpEngine({
    id: 'review-acp',
    label: 'Review ACP',
    command: process.execPath,
    args: [script],
    dshProtocol: 'openai-responses',
    acpHistory: false,
  })
  const controller = new AbortController()
  let currentModel = 'vision-model'
  let mimes: string[] = ['image/png']
  const dsh = {
    protocol: 'openai-responses' as const,
    baseUrl: 'http://127.0.0.1:43210',
    token: 'secret-token-xyz',
    controls: {
      get model() { return currentModel },
      models: [
        { id: 'vision-model', name: 'Vision', routeMode: 'converted' as const },
        { id: 'text-only', name: 'Text Only', routeMode: 'converted' as const },
      ],
      get imageMimeTypes() { return mimes },
      get effort() { return undefined },
      async setModel(value: string) {
        currentModel = value
        mimes = value === 'text-only' ? [] : ['image/png']
      },
      setEffort() {},
      setTitleModel() {},
    },
  }

  // 1) Dynamic vision capabilities + config_option_update preserved when session/new omits configOptions.
  const session = await engine.start({ cwd: dir, engine: 'review-acp', dsh, replayHistory: false, signal: controller.signal, emit() {} })
  try {
    assert.equal(session.capabilities?.image, true)
    assert.deepEqual(session.capabilities?.imageMimeTypes, ['image/png'])
    assert.ok(session.options.some(o => o.id === 'mode'), 'config_option_update pushed during session/new must not be wiped')
    await assert.rejects(
      async () => { await session.prompt('bad mime', [{ type: 'image', name: 'pic.webp', mimeType: 'image/webp', data: 'AA==' }]) },
      /image\/webp/,
    )
    await session.configure('model', 'text-only')
    assert.equal(session.capabilities?.image, false)
    assert.equal(session.capabilities?.imageMimeTypes, undefined)
    await assert.rejects(
      async () => { await session.prompt('no vision', [{ type: 'image', name: 'pic.png', mimeType: 'image/png', data: 'AA==' }]) },
      /does not support image/,
    )
  } finally {
    await session.close()
  }

  // 2) Resume with replayHistory=false falls back to session/load when session/resume is unadvertised, without emitting history.
  let historyEmitted = false
  const resumed = await engine.start({
    cwd: dir,
    engine: 'review-acp',
    resumeId: 'dyn-1',
    replayHistory: false,
    signal: controller.signal,
    emit(event, _payload) { if (event === 'history') historyEmitted = true },
  })
  try {
    assert.equal(resumed.id, 'dyn-1')
    assert.equal(historyEmitted, false)
  } finally {
    await resumed.close()
  }

  // 3) Fork forwards dsh connection so DSH options/capabilities stay attached on forked sessions.
  currentModel = 'vision-model'
  mimes = ['image/png']
  const forked = await engine.fork!({
    cwd: dir,
    engine: 'review-acp',
    sourceId: 'dyn-1',
    dsh,
    signal: controller.signal,
    emit() {},
  } as Parameters<NonNullable<typeof engine.fork>>[0])
  try {
    assert.equal(forked.id, 'forked-dsh-1')
    assert.equal(forked.options.find(o => o.id === 'model')?.currentValue, 'vision-model')
    assert.equal(forked.capabilities?.image, true)
  } finally {
    await forked.close()
  }
})

test('normalizeAcpTurnUsage handles both separate and inclusive thought/cache token conventions accurately', () => {
  // OpenCode-style: inputTokens is uncached, thoughtTokens is separate from outputTokens (and > outputTokens).
  const openCodeStyle = normalizeAcpTurnUsage({
    inputTokens: 5661,
    cachedReadTokens: 92416,
    outputTokens: 213,
    thoughtTokens: 438,
    totalTokens: 98728,
  })
  assert.deepEqual(openCodeStyle?.counts, {
    inputTokens: 98077,
    outputTokens: 651,
    cacheReadTokens: 92416,
    reasoningTokens: 438,
  })
  assert.deepEqual(openCodeStyle?.footerUsage, {
    totalTokens: 98728,
    uncachedInputTokens: 5661,
    outputTokens: 651,
    cacheReadTokens: 92416,
    reasoningTokens: 438,
  })

  // Inclusive ACP spec: inputTokens already includes cachedReadTokens + cachedWriteTokens, outputTokens includes thoughtTokens.
  const inclusiveStyle = normalizeAcpTurnUsage({
    inputTokens: 15743,
    cachedReadTokens: 12500,
    cachedWriteTokens: 3042,
    outputTokens: 8193,
    thoughtTokens: 1000,
    totalTokens: 23936,
  })
  assert.deepEqual(inclusiveStyle?.counts, {
    inputTokens: 15743,
    outputTokens: 8193,
    cacheReadTokens: 12500,
    cacheWriteTokens: 3042,
    reasoningTokens: 1000,
  })
  assert.deepEqual(inclusiveStyle?.footerUsage, {
    totalTokens: 23936,
    uncachedInputTokens: 201,
    outputTokens: 8193,
    cacheReadTokens: 12500,
    cacheWriteTokens: 3042,
    reasoningTokens: 1000,
  })
})

test('createAcpToolNormalizer extracts fetch resource content, spaced titles, and structured errors', () => {
  const normalize = createAcpToolNormalizer()
  const started = normalize({
    sessionUpdate: 'tool_call',
    toolCallId: 'fetch-res-1',
    kind: 'fetch',
    title: 'Web Fetch',
    status: 'in_progress',
    rawInput: { url: 'https://example.test/spec' },
  })
  assert.equal(started.title, 'Fetch: https://example.test/spec')

  const done = normalize({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'fetch-res-1',
    status: 'completed',
    content: [{ type: 'content', content: { type: 'resource', resource: { uri: 'https://example.test/spec', text: 'ACP Spec Body' } } }],
  })
  assert.equal((done.read as { label: string; lines: Array<{ text: string }> })?.label, 'https://example.test/spec')
  assert.equal((done.read as { lines: Array<{ text: string }> })?.lines[0]?.text, 'ACP Spec Body')

  const failed = normalize({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'fetch-err-1',
    kind: 'fetch',
    title: 'webfetch',
    status: 'failed',
    rawInput: { url: 'https://down.test' },
    rawOutput: { error: { message: 'ECONNREFUSED' } },
  })
  assert.equal(failed.title, 'webfetch: https://down.test')
  assert.equal(failed.error, 'ECONNREFUSED')
})

test('createAcpEngine skillsDir mounts selected skills, forwards session MCP servers, and cleans up', async t => {
  const { existsSync, lstatSync } = await import('node:fs')
  const { mkdir } = await import('node:fs/promises')
  const dir = await mkdtemp(join(tmpdir(), 'dsh-acp-skills-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const skillDir = join(dir, 'src-skills', 'my-skill')
  await mkdir(skillDir, { recursive: true })
  await writeFile(join(skillDir, 'SKILL.md'), '# My Skill\n')

  const script = join(dir, 'skills-acp.mjs')
  await writeFile(script, `
import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
const send = msg => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n')
let seenMcp = []
rl.on('line', line => {
  if (!line.trim()) return
  const { id, method, params } = JSON.parse(line)
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } })
  } else if (method === 'session/new') {
    seenMcp = params.mcpServers || []
    send({ id, result: { sessionId: 'skills-1' } })
  } else if (method === 'session/prompt') {
    send({
      method: 'session/update',
      params: {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: JSON.stringify({
            cfgDir: process.env.TEST_ACP_CONFIG_DIR ?? null,
            leakedInternal: '__DSH_ACP_SESSION_MCP_TOKEN__' in process.env,
            mcpNames: seenMcp.map(s => s.name),
          }) },
        },
      },
    })
    send({ id, result: { stopReason: 'end_turn' } })
  }
})
`)

  const engine = createAcpEngine({
    id: 'skills-acp',
    label: 'Skills ACP',
    command: process.execPath,
    args: [script],
    acpHistory: false,
    skillsDir: { env: 'TEST_ACP_CONFIG_DIR', subdir: 'agent/skills' },
  })
  assert.equal(engine.capabilities?.cacheWriteOptional, true)
  assert.equal(engine.capabilities?.sessionConfig, true)
  assert.ok(engine.sessionConfigAdapter)

  const prepared = await engine.sessionConfigAdapter.prepareLaunch({
    cwd: dir,
    configId: 'cfg-1',
    skills: [{ name: 'my-skill', path: skillDir }],
    mcpServers: {
      localTool: { command: 'node', args: ['-v'] },
      remoteHttp: { type: 'http', url: 'https://mcp.example/rpc', headers: { Authorization: 'Bearer x' } },
    },
    signal: t.signal,
  })
  const mountedRoot = prepared.env?.TEST_ACP_CONFIG_DIR
  assert.ok(mountedRoot)
  const linkedSkill = join(mountedRoot, 'agent', 'skills', 'my-skill')
  assert.ok(lstatSync(linkedSkill).isSymbolicLink())

  let replyText = ''
  const session = await engine.start({
    cwd: dir,
    engine: 'skills-acp',
    env: Object.fromEntries(Object.entries(prepared.env ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === 'string')),
    replayHistory: false,
    signal: t.signal,
    emit(event, payload) {
      if (event === 'update' && payload.update.sessionUpdate === 'agent_message_chunk') {
        replyText += payload.update.content.text
      }
    },
  })
  try {
    await session.prompt('inspect', [])
    const observed = JSON.parse(replyText) as { cfgDir: string; leakedInternal: boolean; mcpNames: string[] }
    assert.equal(observed.cfgDir, mountedRoot)
    assert.equal(observed.leakedInternal, false)
    assert.deepEqual(observed.mcpNames, ['localTool', 'remoteHttp'])
  } finally {
    await session.close()
    await prepared.cleanup?.()
  }
  assert.equal(existsSync(mountedRoot), false)

  assert.equal(engine.sessionConfigAdapter.supportsSource({ profileId: 'dsh:team', kind: 'dsh', env: {} }), false)
  const dshEngine = createAcpEngine({
    id: 'skills-acp-dsh',
    label: 'Skills ACP DSH',
    command: process.execPath,
    args: [script],
    acpHistory: false,
    dshProtocol: 'openai-responses',
    skillsDir: { env: 'TEST_ACP_CONFIG_DIR', subdir: 'agent/skills' },
  })
  assert.equal(dshEngine.sessionConfigAdapter?.supportsSource({ profileId: 'dsh:team', kind: 'dsh', env: {} }), true)
})

test('ACP normalizer enriches bare tool titles and extracts plan entries from todo/step tools', async () => {
  const normalize = createAcpToolNormalizer()
  const skill = normalize({
    sessionUpdate: 'tool_call',
    toolCallId: 's-1',
    title: 'Run Skill',
    kind: 'other',
    rawInput: { skill: 'code-review', args: '--base main' },
  })
  assert.equal(skill.title, 'Skill: code-review --base main')

  const todos = [{ content: 'Audit', status: 'completed' }, { content: 'Fix', status: 'in_progress' }]
  assert.deepEqual(extractAcpPlanEntries('todowrite', { todos }), [
    { content: 'Audit', status: 'completed', priority: 'medium' },
    { content: 'Fix', status: 'in_progress', priority: 'medium' },
  ])
  const replay = createReplayAccumulator()
  replay.receive({ sessionUpdate: 'tool_call', toolCallId: 't-1', title: 'todowrite', kind: 'other', rawInput: { todos } })
  replay.receive({ sessionUpdate: 'tool_call_update', toolCallId: 't-1', status: 'completed', rawInput: { todos } })
  replay.receive({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Updated.' } })
  const rows = replay.finish()
  assert.equal(rows.length, 1)
  assert.deepEqual(rows[0].plan, [
    { content: 'Audit', status: 'completed', priority: 'medium' },
    { content: 'Fix', status: 'in_progress', priority: 'medium' },
  ])
  assert.equal(rows[0].steps?.filter(step => step.kind === 'plan').length, 1)
})

test('createAcpEngine forwards transformToolUpdate, transformUserText, autoApprovePermission, and transformStartupError', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'direct-chat-acp-hooks-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const script = join(dir, 'hooks-acp.mjs')
  await writeFile(script, `
import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
const pending = new Map()
let seq = 50
const send = msg => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n')
if (process.env.TEST_FAIL_START === '1') process.exit(2)
rl.on('line', line => {
  if (!line.trim()) return
  const { id, method, params, result } = JSON.parse(line)
  if (!method && id != null && pending.has(id)) {
    const resolve = pending.get(id)
    pending.delete(id)
    resolve(result)
    return
  }
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
    return
  }
  if (method === 'session/load') {
    send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '<WRAP>hi</WRAP>' } } } })
    send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello' } } } })
    send({ id, result: { sessionId: params.sessionId, configOptions: [] } })
    return
  }
  if (method === 'session/new') {
    send({ id, result: { sessionId: 'hook-session', configOptions: [] } })
    return
  }
  if (method === 'session/prompt') {
    send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'CustomTool', kind: 'other', rawInput: {} } } })
    const permId = ++seq
    pending.set(permId, outcome => {
      send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'perm:' + outcome?.outcome?.optionId } } } })
      send({ id, result: { stopReason: 'end_turn' } })
    })
    send({ id: permId, method: 'session/request_permission', params: { sessionId: params.sessionId, toolCall: { toolCallId: 'p1', title: 'Run', kind: 'execute' }, options: [{ optionId: 'allow-id', name: 'Allow', kind: 'allow_once' }] } })
    return
  }
  if (method === 'session/close') {
    send({ id, result: {} })
    process.exit(0)
  }
})
`)
  const failing = createAcpEngine({
    id: 'hooks-fail',
    label: 'Hooks Fail',
    command: process.execPath,
    args: [script],
    env: { TEST_FAIL_START: '1' },
    acpHistory: false,
    transformStartupError: cause => Object.assign(new Error('mapped startup failure', { cause }), { code: 'custom_startup_error' }),
  })
  await assert.rejects(
    async () => failing.start({ cwd: dir, engine: 'hooks-fail', replayHistory: false, signal: t.signal, emit() {} }),
    { code: 'custom_startup_error', message: 'mapped startup failure' },
  )

  const engine = createAcpEngine({
    id: 'hooks-acp',
    label: 'Hooks ACP',
    command: process.execPath,
    args: [script],
    acpHistory: false,
    transformToolUpdate: (_raw, normalized) => normalized.title === 'CustomTool' ? { ...normalized, title: 'CustomTool: tagged' } : normalized,
    transformUserText: text => text.replace(/^<WRAP>([\s\S]*)<\/WRAP>$/, '$1'),
    autoApprovePermission: params => params.options?.find(o => o.kind === 'allow_once')?.optionId,
  })
  const events: Array<[string, unknown]> = []
  const session = await engine.start({
    cwd: dir,
    engine: 'hooks-acp',
    resumeId: 's-1',
    replayHistory: true,
    signal: t.signal,
    emit(event, payload) { events.push([event, payload]) },
  })
  try {
    const historyEvent = events.find(([type]) => type === 'history') as [string, { messages: Array<{ role: string; text: string }> }] | undefined
    assert.deepEqual(historyEvent?.[1].messages, [
      { role: 'user', text: 'hi' },
      { role: 'assistant', text: 'hello' },
    ])
    await session.prompt('go', [])
    assert.equal(events.some(([type]) => type === 'permission'), false)
    assert.ok(events.some(([type, data]) => type === 'update' && (data as { update: { title?: string } }).update.title === 'CustomTool: tagged'))
    assert.ok(events.some(([type, data]) => type === 'update' && (data as { update: { content?: { text?: string } } }).update.content?.text === 'perm:allow-id'))
  } finally {
    await session.close()
  }
})

test('startAcpSession buffers fork updates, rejects non-independent forks, forwards plan-review elicitations, and resolves disconnected', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'direct-chat-acp-ext-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const script = join(dir, 'ext-acp.mjs')
  await writeFile(script, `
import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })
const pending = new Map()
let seq = 80
const send = msg => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n')
rl.on('line', line => {
  if (!line.trim()) return
  const { id, method, params, result } = JSON.parse(line)
  if (!method && id != null && pending.has(id)) {
    const resolve = pending.get(id)
    pending.delete(id)
    resolve(result)
    return
  }
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { fork: true, close: true } } } })
    return
  }
  if (method === 'session/fork') {
    if (process.env.TEST_SAME_FORK === '1') {
      send({ id, result: { sessionId: params.sessionId } })
      return
    }
    send({ method: 'session/update', params: { sessionId: 'forked-1', update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'plan' }] } } })
    send({ id, result: { sessionId: 'forked-1', configOptions: [] } })
    return
  }
  if (method === 'session/prompt') {
    const elicitId = ++seq
    pending.set(elicitId, reply => {
      send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'elicit:' + reply?.action } } } })
      send({ id, result: { stopReason: 'end_turn' } })
    })
    send({
      id: elicitId,
      method: 'elicitation/create',
      params: {
        sessionId: params.sessionId,
        elicitationId: 'plan-1',
        mode: 'form',
        message: 'Review plan',
        _meta: { kind: 'plan-review', planText: '# Fork Plan' },
        requestedSchema: {
          type: 'object',
          properties: { decision: { type: 'string', oneOf: [{ const: 'approve', title: 'Approve' }, { const: 'revise', title: 'Revise' }] } },
        },
      },
    })
    return
  }
  if (method === 'session/close') {
    send({ id, result: {} })
    process.exit(0)
  }
})
`)
  await assert.rejects(
    startAcpSession({
      label: 'Ext', command: process.execPath, args: [script], cwd: dir, forkFrom: 'orig-1',
      env: { TEST_SAME_FORK: '1' }, signal: t.signal, emit() {},
    }),
    /independent session/,
  )
  const events: Array<[string, unknown]> = []
  const session = await startAcpSession({
    label: 'Ext', command: process.execPath, args: [script], cwd: dir, forkFrom: 'orig-1',
    signal: t.signal, emit(event, payload) { events.push([event, payload]) },
  })
  assert.ok(events.some(([type, data]) => type === 'update' && (data as { sessionId?: string; update: { sessionUpdate: string } }).sessionId === 'forked-1' && (data as { update: { sessionUpdate: string } }).update.sessionUpdate === 'available_commands_update'))
  const turn = session.prompt('review', [])
  let elicitPayload: EngineEvents['elicitation'] | undefined
  for (let i = 0; i < 40 && !elicitPayload; i++) {
    elicitPayload = events.find(([type]) => type === 'elicitation')?.[1] as EngineEvents['elicitation'] | undefined
    if (!elicitPayload) await new Promise(r => setTimeout(r, 10))
  }
  assert.equal(elicitPayload?.kind, 'plan-review')
  assert.equal(elicitPayload?.planText, '# Fork Plan')
  session.elicit?.(elicitPayload!.id, { action: 'accept', content: { decision: 'approve' } })
  await turn
  await session.close()
  assert.equal(await session.disconnected, true)
})

test('createAcpToolNormalizer derives edit diffs from raw input and shows generic tool output', () => {
  const normalize = createAcpToolNormalizer()
  const edit = normalize({
    sessionUpdate: 'tool_call', toolCallId: 'input-edit', kind: 'edit', title: 'edit',
    status: 'in_progress', rawInput: { filePath: '/repo/b.ts', oldString: 'old', newString: 'new' },
  })
  assert.deepEqual(edit.diffs, [{ path: '/repo/b.ts', oldText: 'old', newText: 'new' }])
  assert.deepEqual(edit.locations, [{ path: '/repo/b.ts' }])

  const multi = normalize({
    sessionUpdate: 'tool_call', toolCallId: 'input-multi', kind: 'edit', title: 'edit',
    status: 'in_progress', rawInput: { filePath: '/repo/c.ts', edits: [{ oldText: 'a', newText: 'b' }, { oldText: '', newText: 'c' }] },
  })
  assert.deepEqual(multi.diffs, [
    { path: '/repo/c.ts', oldText: 'a', newText: 'b' },
    { path: '/repo/c.ts', oldText: '', newText: 'c' },
  ])

  const write = normalize({
    sessionUpdate: 'tool_call', toolCallId: 'input-write', kind: 'write', title: 'write',
    status: 'in_progress', rawInput: { filePath: '/repo/d.ts', content: 'hello' },
  })
  assert.deepEqual(write.diffs, [{ path: '/repo/d.ts', oldText: null, newText: 'hello' }])

  const other = normalize({
    sessionUpdate: 'tool_call', toolCallId: 'mcp-1', kind: 'other', title: 'gitee/get_pull_detail',
    status: 'in_progress', rawInput: {}, rawOutput: { output: '{"ok":true}' },
  })
  assert.equal(other.output, '{"ok":true}')
  const failed = normalize({
    sessionUpdate: 'tool_call_update', toolCallId: 'mcp-1', status: 'failed', rawOutput: { error: 'HTTP 405' },
  })
  assert.equal(failed.error, 'HTTP 405')
  assert.equal('output' in failed, false)
})
