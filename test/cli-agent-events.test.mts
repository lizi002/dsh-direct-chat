import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { EngineEvents } from '../engines/types.mjs'
import { claudeAgentEvents, codexAgentEvents } from '../server/cli-agent-events.mjs'

test('Codex remembers native agent ids independently of visible changes', () => {
  const events: EngineEvents['agent'][] = [], seen: (string | undefined)[] = []
  const {onItem} = codexAgentEvents((_, event) => events.push(event), id => seen.push(id))
  assert.equal(onItem({ type: 'commandExecution' }), false)
  assert.equal(onItem({ type: 'subAgentActivity', agentThreadId: 'agent', kind: 'started' }), true)
  for (const status of ['running', 'completed', 'completed', 'unknown']) {
    onItem({ type: 'collabAgentToolCall', agentsStates: { agent: { status, message: 'detail' } } })
  }
  assert.deepEqual(seen, Array(5).fill('agent'))
  assert.deepEqual(events.map(({ status, detail }) => [status, detail]), [
    ['running', undefined], ['running', 'detail'], ['completed', 'detail'],
  ])
})

test('Codex close receipts describe the previous state, not a new child turn', () => {
  const events: string[] = []
  const { onItem, onChildTurn } = codexAgentEvents((_, e) => events.push(`${e.id}:${e.status}`), () => {})
  const close = (id: string, previous: string, status = 'completed') => onItem({
    type: 'collabAgentToolCall', tool: 'closeAgent', status, agentsStates: { [id]: { status: previous } },
  })
  onChildTurn('worker', 'turn/started', { id: 'first' })
  onChildTurn('worker', 'turn/completed', { id: 'first', status: 'interrupted' })
  close('worker', 'running')
  assert.deepEqual(events, ['worker:running', 'worker:interrupted'])

  onChildTurn('worker', 'turn/started', { id: 'next' })
  close('worker', 'completed', 'failed')
  close('worker', 'running', 'interrupted')
  assert.deepEqual(events.slice(2), ['worker:running'])
  onChildTurn('worker', 'turn/completed', { id: 'next', status: 'completed' })
  close('worker', 'running')
  close('worker', 'completed')
  close('other', 'errored')
  assert.deepEqual(events.slice(3), ['worker:completed', 'other:failed'])
})

test('Codex successful close settles active and queued agents without a child turn notification', () => {
  const events: string[] = []
  const { onItem } = codexAgentEvents((_, e) => events.push(`${e.id}:${e.status}`), () => {})
  for (const status of ['running', 'pendingInit']) {
    const agentsStates = { [status]: { status } }
    onItem({ type: 'collabAgentToolCall', tool: 'spawnAgent', status: 'completed', agentsStates })
    onItem({ type: 'collabAgentToolCall', tool: 'closeAgent', status: 'completed', agentsStates })
  }
  assert.deepEqual(events, ['running:running', 'running:interrupted', 'pendingInit:queued', 'pendingInit:interrupted'])
})

test('Codex close can supply the result of an already completed child', () => {
  const events: EngineEvents['agent'][] = []
  const { onItem, onChildTurn } = codexAgentEvents((_, e) => events.push(e), () => {})
  onChildTurn('worker', 'turn/started', { id: 'turn' })
  onChildTurn('worker', 'turn/completed', { id: 'turn', status: 'completed' })
  onItem({ type: 'collabAgentToolCall', tool: 'closeAgent', status: 'completed',
    agentsStates: { worker: { status: 'completed', message: 'Result' } } })
  assert.deepEqual(events.at(-1), { id: 'worker', name: 'Codex agent', status: 'completed', detail: 'Result' })
})

test('Claude ignores an old run notification and a late launch result cannot undo completion', () => {
  const events: EngineEvents['agent'][] = []
  const { onTask, onToolResult } = claudeAgentEvents((_, event) => events.push(event))
  const tool = { name: 'Agent', input: { description: 'test' } }
  const base = { task_id: 'task', tool_use_id: 'tool', run_id: 'now' }
  onTask({ ...base, subtype: 'task_started', description: 'test' }, new Map([['tool', tool]]))
  onTask({ ...base, run_id: 'before', subtype: 'task_updated', patch: { status: 'failed' } })
  onToolResult({ tool_use_id: 'tool' }, { status: 'completed', handbackReport: { warning: 'warn', text: 'text' } }, tool)
  onToolResult({ tool_use_id: 'tool' }, { status: 'async_launched' }, tool)
  onTask({ ...base, subtype: 'task_notification', status: 'completed' })
  onTask({ ...base, subtype: 'task_updated', patch: {status:'running'} })
  onTask({ ...base, subtype: 'task_started', description: 'test', task_type: 'local_agent' })
  assert.equal(events.at(-1)?.status, 'completed')
  onTask({ ...base, subtype: 'task_started', description: 'test', run_id:'next', task_type: 'local_agent' })
  onTask({ ...base, subtype: 'task_notification', status: 'failed' })
  assert.deepEqual(events, [
    { id: 'task', name: 'test', status: 'running' },
    { id: 'task', name: 'test', status: 'completed', detail: 'warn\ntext' },
    { id: 'task', name: 'test', status: 'running' },
  ])
})
