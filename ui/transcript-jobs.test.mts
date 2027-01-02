import assert from 'node:assert/strict'
import test from 'node:test'
import { soleForegroundJob, transcriptJobs } from './transcript-jobs.mts'

test('turn cancellation cannot target an unrelated, parallel, finished or detached command', () => {
  const job = { toolCallId:'current', kind:'execute', status:'in_progress' }
  assert.equal(soleForegroundJob([job], 'current'), true)
  assert.equal(soleForegroundJob([job], 'old'), false)
  assert.equal(soleForegroundJob([job, {...job,toolCallId:'other'}], 'current'), false)
  assert.equal(soleForegroundJob([{...job,status:'completed'}], 'current'), false)
  assert.equal(soleForegroundJob([{...job,execution:{background:true}}], 'current'), false)
  assert.equal(soleForegroundJob([{...job,execution:{output:'Running as a background task'}}], 'current'), false)
})

test('transcriptJobs excludes foreground commands and only tracks true background jobs', () => {
  const foregroundRunning = { toolCallId: 'fg-run', kind: 'execute', status: 'in_progress', execution: { command: 'git status' } }
  const foregroundDone = { ...foregroundRunning, toolCallId: 'fg-done', status: 'completed', execution: { command: 'ls', exitCode: 0 } }
  const read = { toolCallId: 'read', kind: 'read', status: 'in_progress' }
  const bgExec = { toolCallId: 'bg-exec', kind: 'execute', status: 'in_progress', execution: { command: 'npm run dev', background: true } }
  const bgMeta = { toolCallId: 'bg-meta', kind: 'execute', status: 'in_progress', _meta: { background: true }, execution: { command: 'watch' } }
  const bgMarker = { toolCallId: 'bg-marker', kind: 'execute', status: 'completed', execution: { output: 'Running as a background task with task id: 42' } }
  const row = { role: 'assistant', activityRef: 'ref', tools: [foregroundRunning, foregroundDone, read, bgMeta, bgMarker] }

  const jobs = transcriptJobs([foregroundRunning, bgExec], [row])
  assert.deepEqual([...jobs.keys()], ['bg-exec', 'bg-meta', 'bg-marker'])
  assert.equal(jobs.get('fg-run'), undefined)
  assert.equal(jobs.get('fg-done'), undefined)
})

test('a folded snapshot settles a background job without losing its output or importing foreground work', () => {
  const live = { toolCallId: 'job', kind: 'execute', status: 'in_progress', execution: { command: 'fixture', output: 'result', background: true } }
  const finished = { ...live, status: 'completed', execution: { ...live.execution, exitCode: 0 } }
  const running = transcriptJobs([live], [])
  const seen = transcriptJobs([finished], [], running)
  const row = { role: 'assistant', activityRef: 'ref', tools: [{ toolCallId: 'job', status: 'completed' }] }
  assert.deepEqual(transcriptJobs([], [row], seen).get('job'), finished)
  assert.equal(transcriptJobs([], [row], running).get('job')?.status, 'completed')
  assert.equal(transcriptJobs([], [row]).size, 0)
  assert.equal(transcriptJobs([], [], seen).size, 0)
  const foreground = { toolCallId: 'fg', kind: 'execute', status: 'in_progress', execution: { command: 'sleep 1' } }
  assert.equal(transcriptJobs([foreground], [{ ...row, tools: [{ toolCallId: 'fg', status: 'completed' }] }]).size, 0)
})
