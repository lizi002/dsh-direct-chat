import assert from 'node:assert/strict'
import test from 'node:test'
import { createAgyReplay, newAgyToolUpdates } from '../engines/agy/acp-replay.mjs'
import { agyToolActivity, agyToolTitle, extractAgyPlanEntries, extractAgyPlanMarkdown } from '../server/agy-tool-activity.mjs'
import { codexMcpTitle } from '../server/codex-tool-activity.mjs'

test('only substantive thought splits an assistant reply; spaces between thought chunks survive', () => {
  const replay = createAgyReplay()
  for (const [kind, text] of [['message', 'first '], ['thought', '\n'], ['message', 'part'],
    ['thought', 'two'], ['thought', ' '], ['thought', 'words'], ['message', 'final']]) {
    replay.receive({ sessionUpdate: `agent_${kind}_chunk`, content: { type: 'text', text } })
  }
  assert.deepEqual(replay.finish(), [
    { role: 'assistant', text: 'first part', phase: 'commentary' },
    { role: 'assistant', text: 'final', thought: 'two words', steps: [{ kind: 'thought', text: 'two words' }] },
  ])
})

test('AGY tool updates enrich bare titles, emit deduplicated plan entries from update_steps, and preserve exit_plan_mode markdown', () => {
  const plans: unknown[] = []
  const normalize = newAgyToolUpdates(() => {})
  const stepArgs = { steps: JSON.stringify([
    { status: 'done', title: 'Inspect code' },
    { status: 'in_progress', title: 'Fix search' },
    { status: 'pending', title: 'Run tests' },
  ]) }
  const first = normalize({
    sessionUpdate: 'tool_call',
    toolCallId: 'call-steps',
    title: 'Run update_steps',
    toolName: 'update_steps',
    rawInput: stepArgs,
  }, undefined, entries => plans.push(entries))
  const duplicate = normalize({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'call-steps',
    title: 'Run update_steps',
    status: 'completed',
  }, undefined, entries => plans.push(entries))

  assert.equal(first.title, 'update_steps: Fix search (1/3)')
  assert.equal(duplicate.title, 'update_steps: Fix search (1/3)')
  assert.equal(plans.length, 1)
  assert.deepEqual(plans[0], [
    { content: 'Inspect code', status: 'completed', priority: 'medium' },
    { content: 'Fix search', status: 'in_progress', priority: 'medium' },
    { content: 'Run tests', status: 'pending', priority: 'medium' },
  ])

  const exit = normalize({
    sessionUpdate: 'tool_call',
    toolCallId: 'call-exit',
    title: 'Run exit_plan_mode',
    toolName: 'exit_plan_mode',
    rawInput: { plan: JSON.stringify('# Align Plan UI\n\n- Use PlanChip') },
  })
  assert.equal(exit.kind, 'switch_mode')
  assert.equal(exit.title, 'exit_plan_mode: Align Plan UI')
  assert.equal(exit.planText, '# Align Plan UI\n\n- Use PlanChip')

  assert.equal(agyToolTitle('invoke_subagent', { Role: 'Codebase Researcher' }, 'Run invoke_subagent'), 'invoke_subagent: Codebase Researcher')
  assert.equal(agyToolTitle('manage_task', { Action: 'kill', TaskId: 't-1' }, 'Run manage_task'), 'manage_task: kill t-1')
  assert.equal(agyToolTitle('schedule', { DurationSeconds: 30, Prompt: 'Check build' }, 'Run schedule'), 'schedule: 30s · Check build')
  assert.equal(agyToolTitle('ask_question', { questions: JSON.stringify([{ question: 'Which mode?' }]) }, 'Run ask_question'), 'ask_question: Which mode?')
  assert.equal(agyToolActivity('enter_plan_mode', {}).kind, 'switch_mode')
  assert.equal(agyToolActivity('exit_plan_mode', {}).kind, 'switch_mode')
  assert.deepEqual(extractAgyPlanEntries('update_steps', stepArgs)?.length, 3)
  assert.equal(extractAgyPlanMarkdown('exit_plan_mode', { plan: '# Direct' }), '# Direct')
  assert.equal(codexMcpTitle({ server: 'dsh', tool: 'read_session', arguments: '{"sessionId":"abc"}' }), 'dsh/read_session: abc')

  const replay = createAgyReplay()
  replay.receive({ sessionUpdate: 'plan', entries: plans[0] as NonNullable<ReturnType<typeof extractAgyPlanEntries>> })
  replay.receive({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working' } })
  assert.deepEqual(replay.finish(), [
    { role: 'assistant', text: 'Working', plan: plans[0], steps: [{ kind: 'plan', entries: plans[0] }] },
  ])
})

test('AGY edit and write tools expose diffs from raw arguments', () => {
  const single = agyToolActivity('edit_file', { Path: '/repo/a.ts', Target: 'old', Replacement: 'new' })
  assert.equal(single.kind, 'edit')
  assert.deepEqual(single.locations, [{ path: '/repo/a.ts' }])
  assert.deepEqual(single.diffs, [{ path: '/repo/a.ts', oldText: 'old', newText: 'new' }])

  const multi = agyToolActivity('edit_file', {
    Path: '/repo/a.ts',
    Edits: [{ Target: 'a', Replacement: 'b' }, { Target: 'c', Replacement: 'd' }],
  })
  assert.deepEqual(multi.diffs, [
    { path: '/repo/a.ts', oldText: 'a', newText: 'b' },
    { path: '/repo/a.ts', oldText: 'c', newText: 'd' },
  ])

  const replace = agyToolActivity('replace_file_content', {
    TargetFile: '/repo/b.ts', TargetContent: 'x', ReplacementContent: 'y',
  })
  assert.deepEqual(replace.diffs, [{ path: '/repo/b.ts', oldText: 'x', newText: 'y' }])

  const write = agyToolActivity('write_file', { Path: '/repo/c.ts', Content: 'hello' })
  assert.equal(write.kind, 'write')
  assert.deepEqual(write.diffs, [{ path: '/repo/c.ts', oldText: null, newText: 'hello' }])

  const normalize = newAgyToolUpdates(() => {})
  const started = normalize({
    sessionUpdate: 'tool_call', toolCallId: 'edit-1', toolName: 'edit_file', title: 'edit_file',
    status: 'in_progress', rawInput: { Path: '/repo/a.ts', Target: 'old', Replacement: 'new' },
  })
  assert.deepEqual(started.diffs, [{ path: '/repo/a.ts', oldText: 'old', newText: 'new' }])
  const completed = normalize({ sessionUpdate: 'tool_call_update', toolCallId: 'edit-1', status: 'completed' })
  assert.deepEqual(completed.diffs, [{ path: '/repo/a.ts', oldText: 'old', newText: 'new' }])
})
