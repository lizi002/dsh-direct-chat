import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { startAgy } from '../engines/agy/acp-adapter.mjs'
import { matchesPromptEcho, newAgyToolUpdates, trackPromptEcho } from '../engines/agy/acp-replay.mjs'
import { agySearchPreview, agyToolActivity, agyToolTitle } from '../server/agy-tool-activity.mjs'
import { agyFixtureEnv } from './fixtures/node-cli.mts'

test('AGY search tools populate query summaries, SearchDirectory locations, and expandable results', () => {
  assert.equal(agyToolTitle('search_web', { query: 'Agent Client Protocol' }, 'search_web'), 'Web search: Agent Client Protocol')
  assert.equal(agyToolTitle('grep_search', { Query: 'thought_level' }, 'grep_search'), 'grep_search: thought_level')
  assert.equal(agyToolTitle('find_by_name', { Pattern: '*.mts' }, 'find_by_name'), 'find_by_name: *.mts')
  assert.deepEqual(agyToolActivity('find_by_name', { SearchDirectory: '/repo/src', Pattern: '*.mts' }), {
    kind: 'search',
    locations: [{ path: '/repo/src' }],
  })

  const webPreview = agySearchPreview('search_web', { query: 'ACP spec' }, { output: 'Result 1\nResult 2' })
  assert.equal(webPreview?.read?.label, 'ACP spec')
  assert.equal(webPreview?.read?.lines.length, 2)

  const grepPreview = agySearchPreview('grep_search', { Query: 'foo' }, 'src/a.ts:12:const foo = 1\nsrc/a.ts:20:return foo')
  assert.equal(grepPreview?.search?.kind, 'matches')
  assert.equal(grepPreview?.search?.kind === 'matches' ? grepPreview.search.files[0]?.matches.length : 0, 2)

  // Live ACP sequence: tool_call carries name/args, later tool_call_update carries only rawOutput.
  const normalize = newAgyToolUpdates(() => {})
  const started = normalize({
    sessionUpdate: 'tool_call',
    toolCallId: 'web-1',
    toolName: 'search_web',
    title: 'search_web',
    status: 'in_progress',
    rawInput: { query: 'Direct Chat ACP' },
  })
  assert.equal(started.kind, 'search')
  assert.equal(started.title, 'Web search: Direct Chat ACP')

  const finished = normalize({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'web-1',
    status: 'completed',
    rawOutput: { output: 'Summary line A\nSummary line B' },
  })
  assert.equal(finished.title, 'Web search: Direct Chat ACP')
  assert.equal(finished.read?.label, 'Direct Chat ACP')
  assert.equal(finished.read?.lines.length, 2)

  // Fetch tool: completed populates read preview, failed populates error text.
  const fetchStart = normalize({
    sessionUpdate: 'tool_call',
    toolCallId: 'fetch-1',
    toolName: 'read_url_content',
    title: 'read_url_content',
    status: 'in_progress',
    rawInput: { Url: 'https://example.test/page' },
  })
  assert.equal(fetchStart.kind, 'fetch')
  assert.equal(fetchStart.title, 'read_url_content: https://example.test/page')

  const fetchDone = normalize({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'fetch-1',
    status: 'completed',
    rawOutput: { output: 'Line 1\nLine 2' },
  })
  assert.equal(fetchDone.read?.label, 'https://example.test/page')
  assert.equal(fetchDone.read?.lines.length, 2)

  normalize({
    sessionUpdate: 'tool_call',
    toolCallId: 'fetch-2',
    toolName: 'read_url_content',
    status: 'in_progress',
    rawInput: { Url: 'https://fail.test' },
  })
  const fetchFailed = normalize({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'fetch-2',
    status: 'failed',
    rawOutput: { error: '404 Not Found' },
  })
  assert.equal(fetchFailed.error, '404 Not Found')
  assert.equal(fetchFailed.read, undefined)
})

test('matchesPromptEcho matches a steered USER_REQUEST inside concatenated AGY user chunks', () => {
  const echo = trackPromptEcho([{ type: 'text', text: 'second follow-up' }])
  const batched =
    '<USER_REQUEST>\nfirst prompt\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>' +
    '<USER_REQUEST>\nsecond follow-up\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nlater\n</ADDITIONAL_METADATA>'
  assert.equal(matchesPromptEcho(echo, { type: 'text', text: batched }), true)
})

test('AGY 1.6 turn-ownership handoff confirms consecutive steers and keeps the turn alive until final usage reply', { timeout: 5_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dchat-agy-handoff-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const mockAgy = String.raw`
const { createReadStream, writeSync } = require('node:fs');
const { createInterface } = require('node:readline');
const send = msg => writeSync(1, JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
let activePromptId;
let promptCount = 0;
createInterface({ input: createReadStream(null, { fd: 0 }) }).on('line', line => {
  const { id, method, params, result } = JSON.parse(line);
  if (id === 'perm-after-steer') {
    if (result?.outcome?.outcome === 'selected') {
      send({ method: 'session/update', params: { sessionId: 'handoff-1', update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'STEERED_OK' }
      } } });
      send({ id: activePromptId, result: { stopReason: 'end_turn', usage: {
        inputTokens: 100, outputTokens: 20, cachedReadTokens: 10, cachedWriteTokens: 0, thoughtTokens: 5
      } } });
    } else {
      send({ id: activePromptId, result: { stopReason: 'cancelled' } });
    }
    activePromptId = undefined;
    return;
  }
  switch (method) {
    case 'initialize':
      send({ id, result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, audio: false },
          _meta: { antigravity: { turnUsage: true } },
        },
      } });
      break;
    case 'session/new':
      send({ id, result: { sessionId: 'handoff-1', configOptions: [
        { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'gemini-4-neon',
          options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }] },
      ] } });
      break;
    case 'session/prompt':
      promptCount++;
      if (activePromptId !== undefined) {
        // Real AGY 1.6 behavior: immediately end previous prompt RPC (without usage before
        // first model call, or WITH accumulated usage after >=1 model step) and no user_message_chunk.
        const prev = activePromptId;
        activePromptId = id;
        const handoffResult = promptCount === 3
          ? { stopReason: 'end_turn', usage: { inputTokens: 40, outputTokens: 10, cachedReadTokens: 5, cachedWriteTokens: 0, thoughtTokens: 2 } }
          : { stopReason: 'end_turn' };
        send({ id: prev, result: handoffResult });
        if (promptCount === 3) {
          setTimeout(() => {
            send({ id: 'perm-after-steer', method: 'session/request_permission', params: {
              sessionId: 'handoff-1',
              toolCall: { toolCallId: 'cmd-1', title: 'echo ok' },
              options: [{ optionId: 'allow-once', kind: 'allow_once', name: 'Allow' }],
            } });
          }, 20);
        }
      } else {
        activePromptId = id;
      }
      break;
    case 'session/cancel':
      if (activePromptId !== undefined) {
        const cur = activePromptId;
        activePromptId = undefined;
        send({ id: cur, result: { stopReason: 'cancelled' } });
      }
      break;
    case 'session/close':
      send({ id, result: {} });
      break;
  }
});
`
  const env = await agyFixtureEnv(dir, mockAgy)
  const permission = Promise.withResolvers<{ toolCall: { toolCallId: string } }>()
  const chunks: string[] = []
  let usageSeen = false
  let turnUsageSeen = false
  const session = await startAgy({
    cwd: dir, env, signal: t.signal,
    emit(type, data) {
      if (type === 'permission') permission.resolve(data)
      if (type === 'update' && data.update.sessionUpdate === 'agent_message_chunk') {
        chunks.push(String((data.update.content as { text?: string })?.text ?? ''))
      }
      if (type === 'usage') usageSeen = true
      if (type === 'turn_usage') turnUsageSeen = true
    },
  })
  t.after(() => session.close())

  let turnDone = false
  const turn = session.prompt('initial prompt').then(res => { turnDone = true; return res })
  await new Promise(resolve => setTimeout(resolve, 20))
  let accepted = 0
  await session.steer('steer 1', [], () => { accepted++ })
  assert.equal(accepted, 1)
  assert.equal(turnDone, false, 'Turn must remain active after AGY handoff to steer 1')

  await session.steer('steer 2', [], () => { accepted++ })
  assert.equal(accepted, 2)
  assert.equal(turnDone, false, 'Turn must remain active after AGY handoff to steer 2')

  const perm = await permission.promise
  session.approve(perm.toolCall.toolCallId, 'allow-once')
  const finalResult = await turn
  assert.equal(finalResult.stopReason, 'end_turn')
  assert.equal(chunks.join(''), 'STEERED_OK')
  assert.equal(usageSeen, true)
  assert.equal(turnUsageSeen, true)

  // Cancellation after handoff cancels the handed-off prompt RPC cleanly.
  const secondTurn = session.prompt('second turn')
  await new Promise(resolve => setTimeout(resolve, 20))
  await session.steer('steer before cancel', [], () => { accepted++ })
  assert.equal(accepted, 3)
  session.cancel()
  assert.equal((await secondTurn).stopReason, 'cancelled')
})

test('cancelling an AGY 1.6 turn while a steer is in flight never deadlocks prompt()', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-agy-cancel-steer-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const mockAgy = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const send = msg => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n');
let activePromptId;
let steerPromptId;
let promptCount = 0;

rl.on('line', line => {
  if (!line.trim()) return;
  const { id, method } = JSON.parse(line);
  switch (method) {
    case 'initialize':
      send({ id, result: { protocolVersion: 1, agentInfo: { version: '1.6.10' }, agentCapabilities: {} } });
      break;
    case 'session/new':
      send({ id, result: {
        sessionId: 'cancel-race-1',
        configOptions: [{ id: 'model', category: 'model', name: 'Model', type: 'select', currentValue: 'm1', options: [{ value: 'm1', name: 'M1' }] }],
      } });
      break;
    case 'session/prompt':
      promptCount += 1;
      if (promptCount === 1) {
        activePromptId = id;
      } else {
        // Simulate steer still in flight when cancel arrives:
        // original prompt ends with end_turn right as cancel fires, while steer responds cancelled.
        steerPromptId = id;
      }
      break;
    case 'session/cancel':
      if (activePromptId !== undefined) {
        const cur = activePromptId;
        activePromptId = undefined;
        send({ id: cur, result: { stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 2 } } });
      }
      if (steerPromptId !== undefined) {
        const st = steerPromptId;
        steerPromptId = undefined;
        send({ id: st, result: { stopReason: 'cancelled' } });
      }
      break;
    case 'session/close':
      send({ id, result: {} });
      break;
  }
});
`
  const env = await agyFixtureEnv(dir, mockAgy)
  const session = await startAgy({ cwd: dir, env, signal: t.signal, emit() {} })
  t.after(() => session.close())

  const turn = session.prompt('first prompt')
  await new Promise(resolve => setTimeout(resolve, 20))
  const steerPromise = session.steer('in-flight steer', [], () => {}).catch(() => {})
  await new Promise(resolve => setTimeout(resolve, 15))
  session.cancel()
  await steerPromise
  const result = await Promise.race([
    turn,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('prompt() deadlocked after cancel during steer')), 2_000)),
  ])
  assert.ok(result.stopReason === 'end_turn' || result.stopReason === 'cancelled')
})
