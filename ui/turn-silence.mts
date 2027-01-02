import { isBackgroundTool } from '../shared/background-tool.mjs'
import type { SessionEvent, Tool } from './session-events.mts'

export const SILENT_TURN_THRESHOLD_MS = 90_000

const PROGRESS_UPDATES = new Set([
  'agent_message_chunk',
  'agent_thought_chunk',
  'tool_call',
  'tool_call_update',
  'plan',
  'usage_update',
])

export function isTurnProgressEvent(event: SessionEvent): boolean {
  switch (event.type) {
    case 'message':
    case 'metrics':
    case 'retry':
    case 'permission':
    case 'permission_resolved':
    case 'elicitation':
    case 'elicitation_resolved':
    case 'agents':
      return true
    case 'update':
      return PROGRESS_UPDATES.has(event.data?.update?.sessionUpdate)
    default:
      return false
  }
}

export function isForegroundPendingTool(tool: Tool | null | undefined): boolean {
  if (!tool) return false
  return (tool.status === 'pending' || tool.status === 'in_progress') && !isBackgroundTool(tool)
}

export type SilentTurnInput = {
  busy: boolean
  ready: boolean
  readOnly: boolean
  hasRetryNotice: boolean
  hasPendingInteraction: boolean
  hasForegroundPendingTool: boolean
  hasRunningSubagent: boolean
  lastActivityAt?: number
  now: number
  thresholdMs?: number
}

export type SilentTurnState = {
  stalled: boolean
  silentMs: number
  minutes: number
}

export function evaluateSilentTurn(input: SilentTurnInput): SilentTurnState {
  if (
    !input.busy
    || !input.ready
    || input.readOnly
    || input.hasRetryNotice
    || input.hasPendingInteraction
    || input.hasForegroundPendingTool
    || input.hasRunningSubagent
    || !input.lastActivityAt
  ) {
    return { stalled: false, silentMs: 0, minutes: 0 }
  }
  const thresholdMs = input.thresholdMs ?? SILENT_TURN_THRESHOLD_MS
  const silentMs = Math.max(0, input.now - input.lastActivityAt)
  if (silentMs < thresholdMs) {
    return { stalled: false, silentMs, minutes: 0 }
  }
  return {
    stalled: true,
    silentMs,
    minutes: Math.max(1, Math.floor(silentMs / 60_000)),
  }
}
