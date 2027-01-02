import assert from 'node:assert/strict'
import test from 'node:test'
import { evaluateSilentTurn, isForegroundPendingTool, isTurnProgressEvent, SILENT_TURN_THRESHOLD_MS } from './turn-silence.mts'

const base = {
  busy: true,
  ready: true,
  readOnly: false,
  hasRetryNotice: false,
  hasPendingInteraction: false,
  hasForegroundPendingTool: false,
  hasRunningSubagent: false,
  lastActivityAt: 100_000,
}

test('evaluateSilentTurn triggers at threshold and computes whole minutes', () => {
  assert.deepEqual(
    evaluateSilentTurn({ ...base, now: base.lastActivityAt + SILENT_TURN_THRESHOLD_MS - 1 }),
    { stalled: false, silentMs: SILENT_TURN_THRESHOLD_MS - 1, minutes: 0 },
  )
  assert.deepEqual(
    evaluateSilentTurn({ ...base, now: base.lastActivityAt + SILENT_TURN_THRESHOLD_MS }),
    { stalled: true, silentMs: SILENT_TURN_THRESHOLD_MS, minutes: 1 },
  )
  assert.deepEqual(
    evaluateSilentTurn({ ...base, now: base.lastActivityAt + 125_000 }),
    { stalled: true, silentMs: 125_000, minutes: 2 },
  )
  assert.deepEqual(
    evaluateSilentTurn({ ...base, now: base.lastActivityAt - 10_000 }),
    { stalled: false, silentMs: 0, minutes: 0 },
  )
})

test('evaluateSilentTurn suppresses notice during expected waits and non-active states', () => {
  const stalledNow = base.lastActivityAt + 180_000
  const cases: Array<Partial<typeof base>> = [
    { busy: false },
    { ready: false },
    { readOnly: true },
    { hasRetryNotice: true },
    { hasPendingInteraction: true },
    { hasForegroundPendingTool: true },
    { hasRunningSubagent: true },
    { lastActivityAt: undefined },
  ]
  for (const patch of cases) {
    assert.deepEqual(
      evaluateSilentTurn({ ...base, ...patch, now: stalledNow }),
      { stalled: false, silentMs: 0, minutes: 0 },
    )
  }
})

test('isForegroundPendingTool ignores background tasks and completed tools', () => {
  assert.equal(isForegroundPendingTool({ toolCallId: 'a', status: 'in_progress', kind: 'execute' }), true)
  assert.equal(isForegroundPendingTool({ toolCallId: 'b', status: 'pending', kind: 'read' }), true)
  assert.equal(isForegroundPendingTool({ toolCallId: 'c', status: 'completed', kind: 'execute' }), false)
  assert.equal(
    isForegroundPendingTool({ toolCallId: 'd', status: 'in_progress', kind: 'execute', execution: { background: true } }),
    false,
  )
  assert.equal(
    isForegroundPendingTool({ toolCallId: 'e', status: 'in_progress', kind: 'execute', _meta: { background: true } }),
    false,
  )
})

test('isTurnProgressEvent matches turn activity events and ignores metadata updates', () => {
  assert.equal(isTurnProgressEvent({ type: 'message', data: { index: 0, message: { role: 'assistant', text: 'hi' } } }), true)
  assert.equal(isTurnProgressEvent({ type: 'metrics', data: { outputTokens: 1 } }), true)
  assert.equal(isTurnProgressEvent({ type: 'retry', data: { detail: '429' } }), true)
  assert.equal(isTurnProgressEvent({ type: 'permission', data: { toolCall: { toolCallId: 't1' } } }), true)
  assert.equal(isTurnProgressEvent({ type: 'permission_resolved', data: { id: 't1' } }), true)
  assert.equal(isTurnProgressEvent({ type: 'elicitation', data: { id: 'e1' } }), true)
  assert.equal(isTurnProgressEvent({ type: 'elicitation_resolved', data: { id: 'e1' } }), true)
  assert.equal(isTurnProgressEvent({ type: 'agents', data: [] }), true)
  for (const kind of ['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'plan', 'usage_update']) {
    assert.equal(isTurnProgressEvent({ type: 'update', data: { update: { sessionUpdate: kind } } }), true, kind)
  }
  for (const kind of ['available_commands_update', 'config_option_update', 'session_info_update']) {
    assert.equal(isTurnProgressEvent({ type: 'update', data: { update: { sessionUpdate: kind } } }), false, kind)
  }
  assert.equal(isTurnProgressEvent({ type: 'options', data: [] }), false)
  assert.equal(isTurnProgressEvent({ type: 'capabilities', data: {} }), false)
  assert.equal(isTurnProgressEvent({ type: 'observedAgentStatus', data: 'running' }), false)
})
