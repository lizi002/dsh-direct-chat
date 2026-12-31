import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  configError, defaultMcpBinding, describeSessionConfigOptions, filterConfigOptions, mcpBinding, mcpCopyTargets,
  mcpOwners, mcpPartialOwners, parseConfigSnapshot, requestConfigs, resolveSessionConfigBlockedReason,
  resolveSessionConfigDisplayName, sessionConfigButtonLabel, showMcpBindingControl, sliceConfigPreview,
} from './session-config-settings.mts'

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

test('resolveSessionConfigBlockedReason distinguishes blank/live, unsupported/empty, busy, readOnly, and history', () => {
  const choice = { id: 'cfg-1', name: 'Review', selectable: true }
  const base = {
    blank: false, selectedId: 'default', choices: [choice], hasAnyConfigs: true,
    busy: false, pending: false, readOnly: false, archived: false, canSwitchLive: true,
  }
  assert.equal(resolveSessionConfigBlockedReason(base), undefined)
  assert.equal(resolveSessionConfigBlockedReason({ ...base, blank: true }), undefined)
  assert.equal(resolveSessionConfigBlockedReason({ ...base, blank: true, busy: true }), 'busy')
  assert.equal(resolveSessionConfigBlockedReason({ ...base, blank: true, pending: true }), 'busy')
  assert.equal(resolveSessionConfigBlockedReason({ ...base, blank: true, choices: [] }), 'unsupported')
  assert.equal(resolveSessionConfigBlockedReason({ ...base, blank: true, choices: [], hasAnyConfigs: false }), 'empty')
  assert.equal(resolveSessionConfigBlockedReason({ ...base, readOnly: true }), 'readOnly')
  assert.equal(resolveSessionConfigBlockedReason({ ...base, archived: true }), 'readOnly')
  assert.equal(resolveSessionConfigBlockedReason({ ...base, busy: true }), 'busy')
  assert.equal(resolveSessionConfigBlockedReason({ ...base, pending: true }), 'busy')
  assert.equal(resolveSessionConfigBlockedReason({ ...base, choices: [] }), 'unsupported')
  assert.equal(resolveSessionConfigBlockedReason({ ...base, choices: [], hasAnyConfigs: false }), 'empty')
  assert.equal(resolveSessionConfigBlockedReason({ ...base, canSwitchLive: false }), 'history')
  // Active named config stays on history/switchable instead of unsupported even when choices is empty.
  assert.equal(resolveSessionConfigBlockedReason({ ...base, selectedId: 'cfg-gone', choices: [], canSwitchLive: false }), 'history')
})

test('resolveSessionConfigDisplayName preserves deleted active config IDs instead of falling back to default', () => {
  const choices = [{ id: 'cfg-1', name: 'Review' }]
  assert.equal(resolveSessionConfigDisplayName(undefined, choices), undefined)
  assert.equal(resolveSessionConfigDisplayName('default', choices), undefined)
  assert.equal(resolveSessionConfigDisplayName('cfg-1', choices), 'Review')
  assert.equal(resolveSessionConfigDisplayName('cfg-gone', choices), 'cfg-gone')
})

test('describeSessionConfigOptions always includes built-in default and preserves missing selected config', () => {
  const items = describeSessionConfigOptions({
    selectedId: 'cfg-gone',
    disabled: false,
    choices: [
      { id: 'cfg-1', name: 'Review', selectable: true },
      { id: 'cfg-2', name: 'Docs', selectable: false, unavailable: true, missingMcpServers: ['gitea'] },
    ],
  })
  assert.deepEqual(items, [
    { id: '__cfg__:cfg-gone', configId: 'cfg-gone', kind: 'missing-selected', name: 'cfg-gone', active: true, disabled: true, unavailable: true },
    { id: '__cfg__:default', configId: 'default', kind: 'default', name: '', active: false, disabled: false },
    { id: '__cfg__:cfg-1', configId: 'cfg-1', kind: 'choice', name: 'Review', active: false, disabled: false },
    { id: '__cfg__:cfg-2', configId: 'cfg-2', kind: 'choice', name: 'Docs', active: false, disabled: true, unavailable: true, missingMcpServers: ['gitea'] },
  ])
  const emptyDefault = describeSessionConfigOptions({ selectedId: 'default', disabled: false, choices: [] })
  assert.deepEqual(emptyDefault, [
    { id: '__cfg__:default', configId: 'default', kind: 'default', name: '', active: true, disabled: true },
  ])
})

test('mcpPartialOwners stays silent when all engines are installed or snapshot is legacy', () => {
  const full = parseConfigSnapshot({
    ...legacy,
    mcpOrigins: {
      all: ['codex', 'claude', 'agy'],
      some: ['codex', 'claude'],
      one: ['agy'],
      none: [],
    },
  })
  assert.deepEqual(mcpPartialOwners(full, 'all'), [])
  assert.deepEqual(mcpPartialOwners(full, 'some'), ['claude', 'codex'])
  assert.deepEqual(mcpPartialOwners(full, 'one'), ['agy'])
  assert.deepEqual(mcpPartialOwners(full, 'none'), [])
  assert.deepEqual(mcpPartialOwners(parseConfigSnapshot(legacy), 'shared'), [])
})

test('sliceConfigPreview bounds card previews and filterConfigOptions matches case-insensitively', () => {
  const list = ['a', 'b', 'c', 'd', 'e', 'f', 'g']
  assert.deepEqual(sliceConfigPreview(list.slice(0, 5), false), { visible: ['a', 'b', 'c', 'd', 'e'], hiddenCount: 0 })
  assert.deepEqual(sliceConfigPreview(list, false), { visible: ['a', 'b', 'c', 'd', 'e'], hiddenCount: 2 })
  assert.deepEqual(sliceConfigPreview(list, true), { visible: list, hiddenCount: 0 })

  assert.deepEqual(filterConfigOptions(['UI-Check', 'docs', 'review'], ''), ['UI-Check', 'docs', 'review'])
  assert.deepEqual(filterConfigOptions(['UI-Check', 'docs', 'review'], '  ui '), ['UI-Check'])
  assert.deepEqual(filterConfigOptions(['UI-Check', 'docs', 'review'], 'zzz'), [])
})
