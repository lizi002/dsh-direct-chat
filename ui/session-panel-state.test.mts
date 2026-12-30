import assert from 'node:assert/strict'
import test from 'node:test'
import {
  resolveSessionPanelMode,
  SESSION_PANEL_DOCK_MIN_WIDTH,
  sessionIslandCounts,
} from './session-panel-state.mts'

test('resolveSessionPanelMode switches cleanly between hidden, overlay, and docked', () => {
  assert.equal(resolveSessionPanelMode({ hasSession: false, open: true, pinned: true, shellWidth: 1400, splitOpen: false }), 'hidden')
  assert.equal(resolveSessionPanelMode({ hasSession: true, open: false, pinned: true, shellWidth: 1400, splitOpen: false }), 'hidden')
  assert.equal(resolveSessionPanelMode({ hasSession: true, open: true, pinned: true, shellWidth: SESSION_PANEL_DOCK_MIN_WIDTH, splitOpen: false }), 'docked')
  assert.equal(resolveSessionPanelMode({ hasSession: true, open: true, pinned: true, shellWidth: SESSION_PANEL_DOCK_MIN_WIDTH - 1, splitOpen: false }), 'overlay')
  assert.equal(resolveSessionPanelMode({ hasSession: true, open: true, pinned: true, shellWidth: 1400, splitOpen: true }), 'overlay')
  assert.equal(resolveSessionPanelMode({ hasSession: true, open: true, pinned: false, shellWidth: 1400, splitOpen: false }), 'overlay')
})

test('sessionIslandCounts tallies running agents and background jobs', () => {
  const counts = sessionIslandCounts({
    agents: [
      { status: 'running' },
      { status: 'in_progress' },
      { status: 'completed' },
    ],
    jobs: [
      { status: 'in_progress', execution: { background: true } },
      { status: 'completed', execution: { background: true } },
    ],
    peerCount: 2,
  })
  assert.equal(counts.runningAgents, 2)
  assert.equal(counts.runningJobs, 1)
  assert.equal(counts.agentCount, 3)
  assert.equal(counts.jobCount, 2)
  assert.equal(counts.peerCount, 2)
  assert.equal(counts.total, 3)
})
