import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { RuntimeSummary } from './chat-panel.ts'
import { ownedJobSummary, runningJobStatus, stopForRunningJob } from './running-jobs.mts'

test('job list is only available for the matching session with jobs, including settled jobs offline', () => {
  const summary: RuntimeSummary = {
    id: 'direct-1', tools: [{ status: 'completed', execution: { output: 'retained' } }],
    ready: false, busy: false, pending: null, nativeConflict: false, stop: null,
  }
  assert.equal(ownedJobSummary(undefined, summary), null)
  assert.equal(ownedJobSummary('direct-2', summary), null)
  assert.equal(ownedJobSummary('direct-1', null), null)
  assert.equal(ownedJobSummary('direct-1', { ...summary, tools: [] }), null)
  assert.equal(ownedJobSummary('direct-1', summary), summary)
})

test('job status distinguishes live, stopped, failed, and successful executions', () => {
  for (const status of ['pending', 'in_progress']) assert.equal(runningJobStatus({ status }), 'running')
  for (const status of ['cancelled', 'interrupted']) assert.equal(runningJobStatus({ status }), 'stopped')
  assert.equal(runningJobStatus({ status: 'failed' }), 'failed')
  assert.equal(runningJobStatus({ status: 'completed', execution: { exitCode: 1 } }), 'failed')
  assert.equal(runningJobStatus({ status: 'completed', execution: { exitCode: 0 } }), 'completed')
})

test('Stop delegates an identifiable live foreground job to its owner and respects a refusal', async () => {
  const foreground = { toolCallId: 'foreground', kind: 'execute', status: 'in_progress' }
  const calls: [string, string][] = []
  const stop: NonNullable<RuntimeSummary['stop']> = async (...args) => { calls.push(args); return false }
  const summary: RuntimeSummary = {
    id: 'direct-1', tools: [foreground], ready: true, busy: true, pending: null, nativeConflict: false, stop,
  }
  assert.equal(stopForRunningJob(ownedJobSummary('direct-2', summary), foreground), undefined)
  assert.equal(stopForRunningJob({ ...summary, stop: null }, foreground), undefined)
  assert.equal(stopForRunningJob(summary, { ...foreground, toolCallId: undefined }), undefined)
  assert.equal(stopForRunningJob(summary, { ...foreground, status: 'completed' }), undefined)
  assert.equal(stopForRunningJob(summary, { ...foreground, _meta: { background: true } }), undefined)
  assert.equal(stopForRunningJob(summary, { ...foreground, execution: { output: 'running as a background task' } }), undefined)
  assert.deepEqual(calls, [])
  const stopJob = stopForRunningJob(summary, foreground)
  assert.ok(stopJob)
  assert.equal(await stopJob(), false)
  assert.deepEqual(calls, [['direct-1', 'foreground']])
})
