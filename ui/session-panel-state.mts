import { runningJobStatus } from './running-jobs.mts'

export const SESSION_PANEL_PINNED_KEY = 'dsh.directChat.sessionPanel.pinned'
export const SESSION_PANEL_DOCK_MIN_WIDTH = 1120

export type SessionPanelMode = 'hidden' | 'overlay' | 'docked'

export function readSessionPanelPinned(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(SESSION_PANEL_PINNED_KEY) === '1'
  } catch {
    return false
  }
}

export function writeSessionPanelPinned(pinned: boolean): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(SESSION_PANEL_PINNED_KEY, pinned ? '1' : '0')
  } catch {}
}

export function resolveSessionPanelMode({
  hasSession,
  open,
  pinned,
  shellWidth,
  splitOpen,
}: {
  hasSession: boolean
  open: boolean
  pinned: boolean
  shellWidth: number
  splitOpen: boolean
}): SessionPanelMode {
  if (!hasSession || !open) return 'hidden'
  if (pinned && !splitOpen && shellWidth >= SESSION_PANEL_DOCK_MIN_WIDTH) return 'docked'
  return 'overlay'
}

export function sessionIslandCounts({
  agents = [],
  jobs = [],
  peerCount = 0,
}: {
  agents?: readonly { status: string }[]
  jobs?: readonly Parameters<typeof runningJobStatus>[0][]
  peerCount?: number
}) {
  const runningAgents = agents.filter(agent => agent.status === 'running' || agent.status === 'in_progress').length
  const runningJobs = jobs.filter(tool => runningJobStatus(tool) === 'running').length
  const agentCount = agents.length
  const jobCount = jobs.length
  return {
    runningAgents,
    runningJobs,
    agentCount,
    jobCount,
    peerCount,
    total: runningAgents + runningJobs,
  }
}
