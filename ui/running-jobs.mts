import { isBackgroundTool } from '../shared/background-tool.mjs'
import type { RuntimeSummary } from './chat-panel.ts'
import type { Tool } from './session-events.mts'

export function ownedJobSummary(sessionId?: string | null, summary?: RuntimeSummary | null) {
  return sessionId && summary?.id === sessionId && summary.tools.length ? summary : null
}

export function runningJobStatus(tool: Tool) {
  if (tool.status === 'pending' || tool.status === 'in_progress') return 'running'
  if (tool.status === 'cancelled' || tool.status === 'interrupted') return 'stopped'
  const exitCode = tool.execution?.exitCode
  if (tool.status === 'failed' || (Number.isSafeInteger(exitCode) && exitCode !== 0)) return 'failed'
  return 'completed'
}

export function stopForRunningJob(summary: RuntimeSummary | null, tool: Tool) {
  const jobId = tool.toolCallId
  const stop = summary?.stop
  if (!summary?.ready || !summary.busy || !stop || !jobId || runningJobStatus(tool) !== 'running'
    || (tool.kind !== 'execute' && !tool.execution) || isBackgroundTool(tool)) return undefined
  // The owner rechecks its live turn. The roster also contains transcript jobs and cannot authorize cancel.
  return () => stop(summary.id, jobId)
}
