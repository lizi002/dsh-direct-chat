import assert from 'node:assert/strict'
import { test } from 'node:test'
import { configError, defaultMcpBinding, mcpBinding, mcpCopyTargets, mcpOwners, parseConfigSnapshot, requestConfigs, sessionConfigButtonLabel, showMcpBindingControl } from './session-config-settings.mts'

const config = { id: 'a', name: 'A', readOnly: false, skills: [], mcpServers: ['shared'] }
const legacy = { skills: [], mcpServers: ['shared'], configs: [config] }

test('configuration errors distinguish MCP sources and saved settings without displaying raw errors', async t => {
  for (const code of ['config_claude_mcp_unavailable', 'config_agy_mcp_unavailable', 'config_codex_mcp_unavailable', 'config_saved_unavailable', 'unknown']) {
    const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ code, message: 'private' }, { status: 409 }))
    await assert.rejects(requestConfigs(), (error: unknown) => {
      assert.deepEqual(configError(error, 'fallback'), { key: code === 'unknown' ? 'fallback' : code, error: true, status: 409 })
      return true
    })
    fetch.mock.restore()
  }
})

test('config inventory keeps legacy sources and resolves names as own keys only', () => {
  assert.deepEqual(mcpOwners(parseConfigSnapshot(legacy), 'shared'), ['claude'])
  const bindings = { ['__proto__']: 'engine', shared: 'agy', codexOnly: 'codex' }
  const snapshot = parseConfigSnapshot({ ...legacy, configs: [{ ...config, mcpBindings: bindings }],
    mcpOrigins: { shared: ['agy', 'claude', 'codex'], ['__proto__']: ['agy'] } })
  assert.deepEqual(snapshot.mcpServers, ['shared', '__proto__'])
  assert.deepEqual(mcpOwners(snapshot, 'constructor'), [])
  assert.deepEqual(mcpOwners(snapshot, 'shared'), ['agy', 'claude', 'codex'])
  assert.equal(mcpBinding(snapshot.configs[0], '__proto__'), 'engine')
  assert.equal(mcpBinding(snapshot.configs[0], 'shared'), 'agy')
  assert.equal(mcpBinding(snapshot.configs[0], 'codexOnly'), 'codex')
  assert.equal(mcpBinding(config, 'shared'), 'claude')
})

test('config inventory rejects unknown owners and malformed saved bindings', () => {
  for (const fields of [{ mcpOrigins: { shared: ['engine'] } }, { mcpServers: false },
    { configs: [{ ...config, mcpBindings: { shared: 'unknown' } }] }]) {
    assert.throws(() => parseConfigSnapshot({ ...legacy, ...fields }), /Invalid session configuration snapshot/)
  }
})

test('new MCP selections default to engine and hide binding controls unless explicitly pinned with ambiguity', () => {
  assert.equal(defaultMcpBinding(), 'engine')
  assert.equal(showMcpBindingControl('engine', ['claude', 'codex']), false)
  assert.equal(showMcpBindingControl('claude', ['claude']), false)
  assert.equal(showMcpBindingControl('claude', ['claude', 'codex']), true)
  assert.equal(showMcpBindingControl('claude', ['codex']), true)
})

test('sessionConfigButtonLabel stays compact on default and appends active preset name', () => {
  const choices = [{ id: 'cfg-1', name: 'Review' }]
  assert.equal(sessionConfigButtonLabel('Default', 'default', choices), 'Default')
  assert.equal(sessionConfigButtonLabel('Default', undefined, choices), 'Default')
  assert.equal(sessionConfigButtonLabel('Default', 'cfg-1', choices), 'Default · Review')
  assert.equal(sessionConfigButtonLabel('Default', 'cfg-missing', choices), 'Default · cfg-missing')
})

test('parseConfigSnapshot validates mcpCopySources and orders one-click install targets', async t => {
  const snap = parseConfigSnapshot({
    ...legacy,
    mcpOrigins: { gitea: ['agy'] },
    mcpCopySources: { gitea: { codex: 'agy', claude: 'agy' } },
  })
  assert.deepEqual(mcpCopyTargets(snap, 'gitea'), [
    { to: 'claude', from: 'agy' },
    { to: 'codex', from: 'agy' },
  ])
  assert.deepEqual(mcpCopyTargets(snap, 'constructor'), [])
  assert.throws(() => parseConfigSnapshot({ ...legacy, mcpCopySources: { gitea: { codex: 'codex' } } }), /Invalid session configuration snapshot/)
  assert.throws(() => parseConfigSnapshot({ ...legacy, mcpCopySources: { gitea: { unknown: 'agy' } } }), /Invalid session configuration snapshot/)

  for (const code of ['mcp_already_exists', 'mcp_not_portable', 'mcp_source_missing', 'mcp_copy_failed']) {
    const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ code, message: 'private' }, { status: 409 }))
    await assert.rejects(requestConfigs({ action: 'copy-mcp', name: 'gitea', from: 'agy', to: 'codex' }), (error: unknown) => {
      assert.deepEqual(configError(error, 'fallback'), { key: code, error: true, status: 409 })
      return true
    })
    fetch.mock.restore()
  }
})
