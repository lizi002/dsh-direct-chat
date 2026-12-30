import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mcpCounts, mcpToggle } from './isolated-mcp.mts'
import { en, zh } from './copy.mts'

test('isolated MCP counts only local entries, keeps divergent copies checked and protects private entries',()=>{
  const statuses=['enabled','outdated','available','account-only'] as const
  assert.deepEqual(mcpCounts(statuses.map(status=>({name:status,status,transport:'stdio',hasSecrets:true}))),{total:3,enabled:2})
  assert.deepEqual(statuses.map(mcpToggle),['disable','disable','enable',undefined])
  for(const status of statuses) {
    assert.ok(en[`isolatedMcp.${status}`])
    assert.ok(zh[`isolatedMcp.${status}`])
  }
  for (const key of ['syncAll', 'compactSummary', 'compactPending'] as const) {
    assert.ok(en[`isolatedMcp.${key}`])
    assert.ok(zh[`isolatedMcp.${key}`])
  }
})
