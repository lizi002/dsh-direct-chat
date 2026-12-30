import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { messages } from '../engines/codex/transcript.mts'

const timestamp = '2026-10-04T08:04:02.345Z'
const event = (type: string, fields: Record<string, unknown>, time?: string) =>
  ({ type: 'event_msg', timestamp: time, payload: { type, ...fields } })
const response = (type: string, fields: Record<string, unknown>) => ({ type: 'response_item', payload: { type, ...fields } })

async function replay(t: TestContext, entries: unknown[], compressed = false) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-codex-transcript-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, compressed ? 'rollout.jsonl.zst' : 'rollout.jsonl')
  const jsonl = entries.map(entry => JSON.stringify(entry)).join('\n') + '\n'
  await writeFile(file, compressed ? zstdCompressSync(jsonl) : jsonl)
  return messages({ file })
}

test('replays mixed Codex records without duplicating messages, reasoning or shell wrappers', async t => {
  const command = { type: 'CommandExecution', id: 7, command: ['echo', 'hello world'], source: 'unified_exec_startup' }
  const rows = await replay(t, [
    response('message', { role: 'user', content: '  Question  ' }),
    event('item_completed', { item: { type: 'UserMessage', id: 'user', content: [{ type: 'Text', text: '  Question  ' }] } }, timestamp),
    event('agent_message', { message: 'Checking' }),
    event('agent_reasoning', { text: ' Inspect ' }),
    response('reasoning', { summary: [{ text: 'Inspect' }] }),
    response('custom_tool_call', { name: 'exec', call_id: 'wrapper', input: 'fixture wrapper' }),
    response('function_call', { name: 'exec_command', call_id: 7, arguments: '{"cmd":"echo initial"}' }),
    event('item_started', { item: command }),
    event('terminal_interaction', { call_id: 7, stdin: 'fixture input' }),
    response('function_call_output', { call_id: 7, output: 'Wall time: 1 seconds\nProcess exited with code 2\nOutput:\nprovisional' }),
    response('custom_tool_call_output', { call_id: 'wrapper' }),
    response('message', { role: 'assistant', id: 'answer', content: 'Done' }),
    event('item_completed', { item: { ...command, stdout: 'finished', exit_code: 0 } }),
    event('agent_message', { id: 'answer', message: 'Do not replace original text', phase: 'final_answer' }, timestamp),
  ])

  const tool = { toolCallId: 7, title: 'Shell: echo hello world', status: 'completed', kind: 'execute',
    execution: { command: "echo 'hello world'", input: 'fixture input', stdout: 'finished', exitCode: 0 } }
  assert.deepEqual(rows, [
    { role: 'user', text: '  Question  ', timestamp: Date.parse(timestamp) },
    { role: 'assistant', text: 'Checking', phase: 'commentary' },
    { role: 'assistant', text: 'Done', phase: 'final_answer', timestamp: Date.parse(timestamp), thought: 'Inspect',
      tools: [tool], steps: [{ kind: 'thought', text: 'Inspect' }, { kind: 'tool', tool }] },
  ])
  const reply = rows[2]
  assert.equal(reply.role, 'assistant')
  const step = reply.steps?.[1]
  assert.equal(step?.kind, 'tool')
  assert.equal(step.tool, reply.tools?.[0])
})

test('replays both Codex web search history layouts and preserves the following answer', async t => {
  const url = 'https://example.test/manual'
  const rawUrl = 'https://fixture-user:fixture-pass@example.test/manual?token=fixture-token#fixture-anchor'
  const search = { type: 'search', query: 'fixture manual', queries: ['fixture manual', 'fixture setup'] }
  const open = { type: 'open_page', url: rawUrl }
  const rows = await replay(t, [
    event('task_started', { turn_id: 'search-turn' }),
    event('user_message', { message: 'Find the manual.' }),
    event('agent_message', { message: 'Checking.', phase: 'commentary' }),
    event('web_search_begin', { call_id: 'search' }),
    event('web_search_end', { call_id: 'search', query: 'fixture manual', action: search }),
    response('web_search_call', { id: 'search', status: 'completed', action: search }),
    event('item_completed', { item: { type: 'WebSearch', id: 'open', query: rawUrl, action: open } }),
    response('web_search_call', { id: 'open', status: 'completed', action: open }),
    response('function_call', { namespace: 'web', name: 'run', call_id: 'extension' }),
    event('item_completed', { item: { type: 'Extension', kind: 'web.search', id: 'extension', query: '',
      action: { type: 'findInPage', url: rawUrl, pattern: 'setup' } } }),
    response('web_search_call', { status: 'completed', action: { type: 'find_in_page', url: rawUrl, pattern: 'install' } }),
    event('item_completed', { item: { type: 'webSearch', id: 'fallback', query: 'legacy query', action: null } }),
    event('item_completed', { item: { type: 'AgentMessage', id: 'answer', phase: 'final_answer',
      content: [{ type: 'Text', text: 'See the manual.' }] } }),
    response('message', { id: 'answer', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'See the manual.' }] }),
    event('task_complete', { turn_id: 'search-turn' }, timestamp),
  ])
  assert.deepEqual(rows.map(row => row.text), ['Find the manual.', 'Checking.', 'See the manual.'])
  const reply = rows[2]
  assert.equal(reply.role, 'assistant')
  assert.equal(reply.phase, 'final_answer')
  assert.equal(reply.completedAt, Date.parse(timestamp))
  assert.deepEqual(reply.tools?.map(tool => [tool.kind, tool.status, tool.title, tool.locations]), [
    ['search', 'completed', 'Web search: fixture manual; fixture setup', undefined],
    ['search', 'completed', `Web search: ${url}`, undefined],
    ['search', 'completed', `Web search: 'setup' in ${url}`, undefined],
    ['search', 'completed', `Web search: 'install' in ${url}`, undefined],
    ['search', 'completed', 'Web search: legacy query', undefined],
  ])
  assert.deepEqual(reply.steps, reply.tools?.map(tool => ({ kind: 'tool', tool })))
})

test('retains the completed footer across rollback and distinguishes aborted and open turns', async t => {
  const usage = { input_tokens: 9, cached_input_tokens: 2, output_tokens: 4, reasoning_output_tokens: 1, total_tokens: 13 }
  const turn = (id: string) => [event('task_started', { turn_id: id }), event('user_message', { message: id }),
    event('agent_message', { message: `${id} reply`, phase: 'final_answer' })]
  const rows = await replay(t, [
    { type: 'session_meta', payload: {} }, ...turn('completed'),
    event('token_count', { info: { total_token_usage: usage, last_token_usage: usage } }),
    event('task_complete', { turn_id: 'completed' }, timestamp),
    ...turn('discarded'), event('thread_rolled_back', { num_turns: 1 }),
    ...turn('aborted'), event('turn_aborted', { turn_id: 'aborted' }, timestamp),
    ...turn('open'),
  ])
  assert.deepEqual(rows, [
    { role: 'user', text: 'completed' },
    { role: 'assistant', text: 'completed reply', phase: 'final_answer', completedAt: Date.parse(timestamp),
      turnUsage: { totalTokens: 13, uncachedInputTokens: 7, outputTokens: 4, cacheReadTokens: 2, reasoningTokens: 1 } },
    { role: 'user', text: 'aborted' },
    { role: 'assistant', text: 'aborted reply', phase: 'final_answer', interrupted: true },
    { role: 'user', text: 'open' },
    { role: 'assistant', text: 'open reply', phase: 'final_answer', branchUnavailable: true },
  ])
})

test('falls back to legacy text in compressed transcripts with only modern activity', async t => {
  const rows = await replay(t, [
    { type: 'message', role: 'user', content: '  <environment_context>hidden' },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Question' }] },
    { type: 'message', role: 'assistant', content: 'Progress' },
    { type: 'message', role: 'assistant', content: 'Answer', timestamp },
    response('message', { role: 'assistant', channel: 'analysis', content: 'Discard' }),
    response('custom_tool_call', { name: 'exec', input: 'fixture without visible answer' }),
  ], true)
  assert.deepEqual(rows, [
    { role: 'user', text: 'Question' },
    { role: 'assistant', text: 'Progress', phase: 'commentary' },
    { role: 'assistant', text: 'Answer', timestamp: Date.parse(timestamp) },
  ])
})

test('preserves replay errors for malformed falsy IDs and null write_stdin arguments', async t => {
  for (const id of [0, false, '']) {
    await assert.rejects(replay(t, [event('user_message', { id, message: 'Question' })]), { name: 'TypeError', message: /reading 'role'/ })
  }
  await assert.rejects(replay(t, [response('function_call', { name: 'write_stdin', arguments: 'null' })]), {
    name: 'TypeError', message: /reading 'chars'/,
  })
})

test('follows Codex paginated history_base rollout chains up to end_byte_offset', async t => {
  const { mkdir } = await import('node:fs/promises')
  const { dirname } = await import('node:path')
  const root = await mkdtemp(join(tmpdir(), 'dchat-codex-paginated-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const sessionsDir = join(root, 'sessions', '2026', '12', '18')
  await mkdir(sessionsDir, { recursive: true })
  const idA = '01a25854-6196-71c1-9d3e-14e91a9f0030'
  const idB = '01a2873e-b0c6-7440-8702-8e806ba1ce37'
  const idC = '01a2873f-804d-7220-8b0d-bd6ccdbe905e'
  const fileA = join(sessionsDir, `rollout-2026-12-18T10-00-00-${idA}.jsonl`)
  const fileB = join(sessionsDir, `rollout-2026-12-18T11-00-00-${idB}.jsonl`)
  const fileC = join(sessionsDir, `rollout-2026-12-18T12-00-00-${idC}.jsonl`)

  const linesAIncluded = [
    { ordinal: 0, type: 'session_meta', payload: { id: idA } },
    { ordinal: 1, ...response('message', { role: 'user', content: [{ type: 'input_text', text: 'root q1' }] }) },
    { ordinal: 2, ...response('message', { role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'root a1' }] }) },
  ].map(r => JSON.stringify(r)).join('\n') + '\n'
  const linesAExcluded = [
    { ordinal: 3, ...response('message', { role: 'user', content: [{ type: 'input_text', text: 'after fork on parent' }] }) },
    { ordinal: 4, ...response('message', { role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'parent branch reply' }] }) },
  ].map(r => JSON.stringify(r)).join('\n') + '\n'
  await writeFile(fileA, linesAIncluded + linesAExcluded)

  const linesB = [
    {
      ordinal: 3,
      type: 'session_meta',
      payload: {
        id: idB,
        forked_from_id: idA,
        history_mode: 'paginated',
        history_base: { thread_id: idA, end_ordinal_exclusive: 3, end_byte_offset: Buffer.byteLength(linesAIncluded) },
      },
    },
    { ordinal: 4, ...response('message', { role: 'user', content: [{ type: 'input_text', text: 'mid q2' }] }) },
    { ordinal: 5, ...response('message', { role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'mid a2' }] }) },
  ].map(r => JSON.stringify(r)).join('\n') + '\n'
  await writeFile(fileB, linesB)

  const linesC = [
    {
      ordinal: 6,
      type: 'session_meta',
      payload: {
        id: idC,
        forked_from_id: idB,
        history_mode: 'paginated',
        history_base: { thread_id: idB, end_ordinal_exclusive: 6, end_byte_offset: Buffer.byteLength(linesB) },
      },
    },
    { ordinal: 7, ...response('message', { role: 'user', content: [{ type: 'input_text', text: 'leaf q3' }] }) },
  ].map(r => JSON.stringify(r)).join('\n') + '\n'
  await writeFile(fileC, linesC)

  assert.equal(dirname(fileC), sessionsDir)
  const rows = await messages({ file: fileC })
  assert.deepEqual(rows.map(r => ({ role: r.role, text: r.text })), [
    { role: 'user', text: 'root q1' },
    { role: 'assistant', text: 'root a1' },
    { role: 'user', text: 'mid q2' },
    { role: 'assistant', text: 'mid a2' },
    { role: 'user', text: 'leaf q3' },
  ])
})

test('paginated Codex history respects end_byte_offset on .jsonl.zst and rejects symlinked directory segments', async t => {
  const { mkdir, symlink } = await import('node:fs/promises')
  const { DatabaseSync } = await import('node:sqlite')
  const dir = await mkdtemp(join(tmpdir(), 'dsh-codex-zst-symlink-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const sessionsDir = join(dir, 'sessions', '2026', '04', '20')
  await mkdir(sessionsDir, { recursive: true })

  // 1) Compressed .jsonl.zst parent honors end_byte_offset on decompressed bytes.
  const idParent = '019da411-0000-7000-8000-000000000001'
  const idChild = '019da411-0000-7000-8000-000000000002'
  const parentLine1 = JSON.stringify({ ordinal: 0, ...response('message', { role: 'user', content: [{ type: 'input_text', text: 'before cutoff' }] }) }) + '\n'
  const parentLine2 = JSON.stringify({ ordinal: 1, ...response('message', { role: 'user', content: [{ type: 'input_text', text: 'after cutoff' }] }) }) + '\n'
  const parentFile = join(sessionsDir, `rollout-2026-04-20T10-00-00-${idParent}.jsonl.zst`)
  await writeFile(parentFile, zstdCompressSync(parentLine1 + parentLine2))

  const childFile = join(sessionsDir, `rollout-2026-04-20T10-01-00-${idChild}.jsonl`)
  const childLines = [
    {
      ordinal: 1,
      type: 'session_meta',
      payload: {
        id: idChild,
        history_mode: 'paginated',
        history_base: { thread_id: idParent, end_byte_offset: Buffer.byteLength(parentLine1) },
      },
    },
    { ordinal: 2, ...response('message', { role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'child reply' }] }) },
  ].map(r => JSON.stringify(r)).join('\n') + '\n'
  await writeFile(childFile, childLines)

  const rows = await messages({ file: childFile })
  assert.deepEqual(rows.map(r => ({ role: r.role, text: r.text })), [
    { role: 'user', text: 'before cutoff' },
    { role: 'assistant', text: 'child reply' },
  ])

  // 2) Symlinked intermediate directory inside rollout_path is rejected.
  const outsideDir = await mkdtemp(join(tmpdir(), 'dsh-codex-outside-'))
  t.after(() => rm(outsideDir, { recursive: true, force: true }))
  const secretFile = join(outsideDir, 'secret.jsonl')
  await writeFile(secretFile, JSON.stringify(response('message', { role: 'user', content: [{ type: 'input_text', text: 'SECRET_OUTSIDE' }] })) + '\n')
  await symlink(outsideDir, join(dir, 'sessions', 'escape'))

  const idEscape = '019da411-0000-7000-8000-000000000009'
  const idLeaf = '019da411-0000-7000-8000-000000000010'
  const db = new DatabaseSync(join(dir, 'state_5.sqlite'))
  db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT)')
  db.prepare('INSERT INTO threads (id, rollout_path) VALUES (?, ?)').run(idEscape, join(dir, 'sessions', 'escape', 'secret.jsonl'))
  db.close()

  const leafFile = join(sessionsDir, `rollout-2026-04-20T10-02-00-${idLeaf}.jsonl`)
  await writeFile(leafFile, [
    {
      ordinal: 1,
      type: 'session_meta',
      payload: { id: idLeaf, history_mode: 'paginated', history_base: { thread_id: idEscape } },
    },
    { ordinal: 2, ...response('message', { role: 'user', content: [{ type: 'input_text', text: 'safe leaf' }] }) },
  ].map(r => JSON.stringify(r)).join('\n') + '\n')

  const safeRows = await messages({ file: leafFile })
  assert.deepEqual(safeRows.map(r => r.text), ['safe leaf'])
})

test('replays MCP results, cleaned errors, and file change diffs', async t => {
  const rows = await replay(t, [
    event('item_completed', { item: {
      type: 'McpToolCall', id: 'mcp-detail', server: 'gitee', tool: 'get_pull_detail',
      arguments: { owner: 'acme', repo: 'app', number: 2 }, status: 'completed',
      result: { content: [{ type: 'text', text: '{"number":2,"state":"open"}' }] },
    } }),
    event('item_completed', { item: {
      type: 'McpToolCall', id: 'mcp-review', server: 'gitee', tool: 'manage_pull_review',
      arguments: { owner: 'acme', repo: 'app', number: 2, action: 'approve' }, status: 'completed',
      result: { content: [{ type: 'text', text: 'Operation completed successfully' }] },
    } }),
    event('item_completed', { item: {
      type: 'McpToolCall', id: 'mcp-merge', server: 'gitee', tool: 'merge_pull',
      arguments: { owner: 'acme', repo: 'app', number: 2 }, status: 'failed',
      error: { message: 'tool call error: tool call failed for `gitee/merge_pull`\n\nCaused by:\n    Mcp error: -32603: API returned error status: 405' },
    } }),
    event('item_completed', { item: {
      type: 'FileChange', id: 'patch-1', status: 'completed',
      changes: { 'src/a.ts': { type: 'update', unified_diff: '@@ -1,2 +1,2 @@\n-const a = 1\n+const a = 2\n keep\n' } },
    } }),
    response('function_call', { name: 'gitee/list_repo_pulls', call_id: 'fn-mcp', arguments: '{"owner":"acme","repo":"app","state":"open"}' }),
    response('function_call_output', { call_id: 'fn-mcp', output: '{"pulls":[]}' }),
  ])
  assert.equal(rows.length, 1)
  const message = rows[0]
  assert.equal(message.role, 'assistant')
  assert.deepEqual(message.role === 'assistant' ? message.tools?.map(tool => ({
    id: tool.toolCallId, title: tool.title, kind: tool.kind, status: tool.status,
    error: tool.error, output: tool.output, locations: tool.locations, diffs: tool.diffs,
  })) : [], [
    { id: 'mcp-detail', title: 'gitee/get_pull_detail: acme/app#2', kind: 'other', status: 'completed',
      error: undefined, output: '{"number":2,"state":"open"}', locations: undefined, diffs: undefined },
    { id: 'mcp-review', title: 'gitee/manage_pull_review: acme/app#2 · approve', kind: 'other', status: 'completed',
      error: undefined, output: 'Operation completed successfully', locations: undefined, diffs: undefined },
    { id: 'mcp-merge', title: 'gitee/merge_pull: acme/app#2', kind: 'other', status: 'failed',
      error: 'Mcp error: -32603: API returned error status: 405', output: undefined, locations: undefined, diffs: undefined },
    { id: 'patch-1', title: 'File changes', kind: 'edit', status: 'completed',
      error: undefined, output: undefined, locations: [{ path: 'src/a.ts' }],
      diffs: [{ path: 'src/a.ts', oldText: 'const a = 1\nkeep', newText: 'const a = 2\nkeep' }] },
    { id: 'fn-mcp', title: 'gitee/list_repo_pulls: acme/app · open', kind: 'other', status: 'completed',
      error: undefined, output: '{"pulls":[]}', locations: undefined, diffs: undefined },
  ])
})
