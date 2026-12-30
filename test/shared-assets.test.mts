import assert from 'node:assert/strict'
import fs, { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import {
  cleanCacheOnlyOrphans,
  deleteSkill,
  linkGlobalInstructions,
  migrateProfileHistories,
  composeInstructionFile,
  parseComposedInstruction,
  readGlobalInstructions,
  readSkillContent,
  saveEngineInstruction,
  saveSharedInstruction,
  saveSkill,
  scanSharedAssets,
  syncSharedSkills,
} from '../server/shared-assets.mjs'

function makeEnv() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-shared-assets-'))
  const home = join(root, 'home')
  const dshHome = join(home, '.dsh')
  const store = join(dshHome, 'direct-chat')
  mkdirSync(store, { recursive: true })
  return { root, home, dshHome, store }
}

type SummaryRow = { id: string; title: string; steps: number; modified: string }

function createAgySummaryDb(filePath: string, rows: readonly SummaryRow[] = []) {
  mkdirSync(join(filePath, '..'), { recursive: true })
  const db = new DatabaseSync(filePath)
  try {
    db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, step_count INTEGER, last_modified_time TEXT)')
    const stmt = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)')
    for (const r of rows) stmt.run(r.id, r.title, r.steps, r.modified)
  } finally {
    db.close()
  }
}

test('scanSharedAssets detects diverged profiles, distinguishes history-bearing vs cache-only orphans, and never writes to disk', () => {
  const { root, home, dshHome, store } = makeEnv()
  const oldCodexHome = process.env.CODEX_HOME
  const oldClaudeDir = process.env.CLAUDE_CONFIG_DIR
  delete process.env.CODEX_HOME
  delete process.env.CLAUDE_CONFIG_DIR
  try {
    // Active isolated AGY profile with diverged legacy conversation
    const activeAgyDir = join(store, 'profiles', 'agy', 'active-1', '.gemini', 'antigravity-cli')
    mkdirSync(join(activeAgyDir, 'conversations'), { recursive: true })
    writeFileSync(join(activeAgyDir, 'conversations', 'c-active.db'), 'active-conv')
    createAgySummaryDb(join(activeAgyDir, 'conversation_summaries.db'), [
      { id: 'c-active', title: 'Active Legacy', steps: 5, modified: '2026-12-07T10:00:00Z' },
    ])

    // Orphaned AGY profile WITH unmigrated history
    const orphanHistDir = join(store, 'profiles', 'agy', 'deleted-with-history', '.gemini', 'antigravity-cli')
    mkdirSync(join(orphanHistDir, 'conversations'), { recursive: true })
    writeFileSync(join(orphanHistDir, 'conversations', 'c-orphan.db'), 'orphan-conv')
    createAgySummaryDb(join(orphanHistDir, 'conversation_summaries.db'), [
      { id: 'c-orphan', title: 'Orphan Legacy', steps: 3, modified: '2026-12-06T10:00:00Z' },
    ])

    // Orphaned AGY profile with CACHE ONLY
    const orphanCacheDir = join(store, 'profiles', 'agy', 'deleted-cache-only', '.cache')
    mkdirSync(orphanCacheDir, { recursive: true })
    writeFileSync(join(orphanCacheDir, 'shader.bin'), 'cache-bytes')

    // Native MCP with env secret (must be redacted to hasAuthHints only)
    mkdirSync(join(home, '.gemini', 'config'), { recursive: true })
    writeFileSync(join(home, '.gemini', 'config', 'mcp_config.json'), JSON.stringify({
      mcpServers: { gitee: { command: 'npx', env: { GITEE_TOKEN: 'secret-never-return' } } },
    }))

    const profilesByEngine = {
      agy: [{ id: 'active-1', name: 'AGY #1', kind: 'isolated' as const }],
      codex: [],
      claude: [],
    }
    const scan = scanSharedAssets({ home, dshHome, store, profilesByEngine })

    assert.equal(scan.summary.profilesNeedingMigration, 1)
    assert.equal(scan.summary.orphansWithHistory, 1)
    assert.equal(scan.summary.orphansCacheOnly, 1)
    assert.deepEqual(scan.nativeMcp.agy, [{ name: 'gitee', hasAuthHints: true }])
    assert.equal(JSON.stringify(scan).includes('secret-never-return'), false)

    // cleanCacheOnlyOrphans MUST refuse to delete the history-bearing orphan, while cleaning the cache-only one
    const cleaned = cleanCacheOnlyOrphans({ home, dshHome, store, profilesByEngine })
    assert.equal(cleaned.cleaned.length, 1)
    assert.equal(cleaned.cleaned[0].profileId, 'deleted-cache-only')
    assert.equal(cleaned.skipped.length, 1)
    assert.equal(cleaned.skipped[0].profileId, 'deleted-with-history')
    assert.equal(existsSync(join(store, 'profiles', 'agy', 'deleted-cache-only')), false)
    assert.equal(existsSync(join(orphanHistDir, 'conversations', 'c-orphan.db')), true)

    // Explicit migration rescues BOTH active and orphan history into native with timestamped backup
    const migrated = migrateProfileHistories({ home, dshHome, store, profilesByEngine, includeOrphans: true })
    assert.equal(migrated.ok, true, migrated.warnings.join('; '))
    assert.equal(migrated.migratedCount, 2)
    assert.ok(migrated.backupDir && existsSync(migrated.backupDir))

    const nativeAgy = join(home, '.gemini', 'antigravity-cli')
    assert.equal(readFileSync(join(nativeAgy, 'conversations', 'c-active.db'), 'utf8'), 'active-conv')
    assert.equal(readFileSync(join(nativeAgy, 'conversations', 'c-orphan.db'), 'utf8'), 'orphan-conv')

    // Now the formerly history-bearing orphan has only symlinks and can be safely cleaned!
    const cleanedAfter = cleanCacheOnlyOrphans({ home, dshHome, store, profilesByEngine })
    assert.equal(cleanedAfter.cleaned.length, 1)
    assert.equal(cleanedAfter.cleaned[0].profileId, 'deleted-with-history')
    // Native history must remain completely intact after deleting the orphan directory!
    assert.equal(readFileSync(join(nativeAgy, 'conversations', 'c-orphan.db'), 'utf8'), 'orphan-conv')
  } finally {
    if (oldCodexHome !== undefined) process.env.CODEX_HOME = oldCodexHome
    if (oldClaudeDir !== undefined) process.env.CLAUDE_CONFIG_DIR = oldClaudeDir
    rmSync(root, { recursive: true, force: true })
  }
})

test('syncSharedSkills consolidates across four engines, preserves Codex .system, and archives same-name conflicts', () => {
  const { root, home, dshHome, store } = makeEnv()
  const oldCodexHome = process.env.CODEX_HOME
  const oldClaudeDir = process.env.CLAUDE_CONFIG_DIR
  delete process.env.CODEX_HOME
  delete process.env.CLAUDE_CONFIG_DIR
  try {
    // Seed skills scattered across engines + a Codex .system dir + a conflict
    mkdirSync(join(home, '.codex', 'skills', '.system', 'builtin'), { recursive: true })
    writeFileSync(join(home, '.codex', 'skills', '.system', 'builtin', 'SKILL.md'), 'system')
    mkdirSync(join(home, '.codex', 'skills', 'grill-me'), { recursive: true })
    writeFileSync(join(home, '.codex', 'skills', 'grill-me', 'SKILL.md'), '---\nname: grill-me\ndescription: Ask tough questions\n---\n# Grill')
    mkdirSync(join(home, '.dsh', 'skills', 'flow-video'), { recursive: true })
    writeFileSync(join(home, '.dsh', 'skills', 'flow-video', 'SKILL.md'), '---\nname: flow-video\ndescription: Video gen\n---\n# Flow')
    mkdirSync(join(home, '.agents', 'skills', 'shared-skill'), { recursive: true })
    writeFileSync(join(home, '.agents', 'skills', 'shared-skill', 'SKILL.md'), '---\nname: shared-skill\ndescription: Canonical\n---\n# Canonical')
    mkdirSync(join(home, '.gemini', 'config', 'skills', 'shared-skill'), { recursive: true })
    writeFileSync(join(home, '.gemini', 'config', 'skills', 'shared-skill', 'SKILL.md'), '---\nname: shared-skill\ndescription: Divergent\n---\n# Different')

    const beforeScan = scanSharedAssets({ home, dshHome, store })
    assert.equal(beforeScan.skills.totalCount, 3)
    assert.equal(beforeScan.skills.conflictCount, 1)
    assert.ok(beforeScan.skills.needsSyncCount > 0)

    const res = syncSharedSkills({ home, dshHome, store, engines: ['dsh', 'claude', 'codex', 'agy'] })
    assert.equal(res.ok, true)
    assert.equal(res.totalSkills, 3)
    assert.equal(res.conflicts.length, 1)
    assert.equal(existsSync(res.conflicts[0].archived), true)
    assert.equal(existsSync(join(home, '.codex', 'skills', '.system', 'builtin', 'SKILL.md')), true)
    // Claude and AGY stay real directories with per-skill symlinks so shared and exclusive skills can coexist.
    assert.equal(lstatSync(join(home, '.claude', 'skills')).isDirectory(), true)
    assert.equal(lstatSync(join(home, '.claude', 'skills', 'grill-me')).isSymbolicLink(), true)
    assert.equal(lstatSync(join(home, '.gemini', 'config', 'skills')).isDirectory(), true)
    assert.equal(lstatSync(join(home, '.gemini', 'config', 'skills', 'flow-video')).isSymbolicLink(), true)
    // Codex and DSH natively read ~/.agents/skills; deprecated duplicates under ~/.codex/skills and ~/.dsh/skills are cleaned up.
    assert.equal(res.engineStatus.codex, 'native_root')
    assert.equal(res.engineStatus.dsh, 'native_root')
    assert.equal(existsSync(join(home, '.agents', 'skills', 'grill-me', 'SKILL.md')), true)
    assert.equal(existsSync(join(home, '.codex', 'skills', 'grill-me')), false)
    assert.equal(existsSync(join(home, '.codex', 'skills', 'flow-video')), false)
    assert.equal(existsSync(join(home, '.dsh', 'skills', 'flow-video')), false)

    const afterScan = scanSharedAssets({ home, dshHome, store })
    assert.equal(afterScan.skills.needsSyncCount, 0)
    assert.equal(afterScan.skills.conflictCount, 0)
  } finally {
    if (oldCodexHome !== undefined) process.env.CODEX_HOME = oldCodexHome
    if (oldClaudeDir !== undefined) process.env.CLAUDE_CONFIG_DIR = oldClaudeDir
    rmSync(root, { recursive: true, force: true })
  }
})

test('linkGlobalInstructions links missing engines without overwriting existing custom prompt files', () => {
  const { root, home, dshHome, store } = makeEnv()
  const oldCodexHome = process.env.CODEX_HOME
  const oldClaudeDir = process.env.CLAUDE_CONFIG_DIR
  delete process.env.CODEX_HOME
  delete process.env.CLAUDE_CONFIG_DIR
  try {
    mkdirSync(join(home, '.codex'), { recursive: true })
    writeFileSync(join(home, '.codex', 'AGENTS.md'), '# Codex Custom Rules')
    mkdirSync(join(store, 'profiles', 'agy', 'p1', '.gemini', 'config'), { recursive: true })

    const res = linkGlobalInstructions({
      home,
      dshHome,
      store,
      profilesByEngine: { agy: [{ id: 'p1', kind: 'isolated' }], codex: [], claude: [] },
      engines: ['dsh', 'claude', 'codex', 'agy'],
    })
    assert('dsh' in res.results && 'claude' in res.results && 'agy' in res.results && 'codex' in res.results)
    assert.equal(res.results.dsh, 'created')
    assert.equal(res.results.claude, 'created')
    assert.equal(res.results.agy, 'created')
    assert.equal(res.results.codex, 'skipped_custom')
    assert.equal(readFileSync(join(home, '.codex', 'AGENTS.md'), 'utf8'), '# Codex Custom Rules')
    assert.equal(lstatSync(join(store, 'profiles', 'agy', 'p1', '.gemini', 'config', 'GEMINI.md')).isSymbolicLink(), true)
  } finally {
    if (oldCodexHome !== undefined) process.env.CODEX_HOME = oldCodexHome
    if (oldClaudeDir !== undefined) process.env.CLAUDE_CONFIG_DIR = oldClaudeDir
    rmSync(root, { recursive: true, force: true })
  }
})

test('per-skill scope CRUD prevents duplicates across 1, 2-3, and 4 engines and guards name collisions and .system', () => {
  const { root, home, dshHome, store } = makeEnv()
  const oldCodexHome = process.env.CODEX_HOME
  const oldClaudeDir = process.env.CLAUDE_CONFIG_DIR
  delete process.env.CODEX_HOME
  delete process.env.CLAUDE_CONFIG_DIR
  try {
    mkdirSync(join(home, '.codex', 'skills', '.system', 'builtin'), { recursive: true })
    writeFileSync(join(home, '.codex', 'skills', '.system', 'builtin', 'SKILL.md'), 'system')

    // 1. Create a 4-engine shared skill -> lives in ~/.agents/skills, symlinked in Claude/AGY, zero duplicates in Codex/DSH
    const createdAll = saveSkill({
      home, dshHome, store, isNew: true,
      name: 'shared-review',
      content: '---\nname: shared-review\ndescription: All 4\n---\n# Shared\n',
      engines: ['dsh', 'claude', 'codex', 'agy'],
    })
    assert.equal(createdAll.ok, true)
    assert.equal(existsSync(join(home, '.agents', 'skills', 'shared-review', 'SKILL.md')), true)
    assert.equal(lstatSync(join(home, '.claude', 'skills', 'shared-review')).isSymbolicLink(), true)
    assert.equal(lstatSync(join(home, '.gemini', 'config', 'skills', 'shared-review')).isSymbolicLink(), true)
    assert.equal(existsSync(join(home, '.codex', 'skills', 'shared-review')), false)
    assert.equal(existsSync(join(dshHome, 'skills', 'shared-review')), false)

    // Frontmatter name collision with another folder is rejected on create
    assert.throws(() => saveSkill({
      home, dshHome, store, isNew: true,
      name: 'different-folder',
      content: '---\nname: shared-review\n---\n# Collision\n',
      engines: ['claude'],
    }), { status: 409 })

    // 2. Narrow scope from 4 engines -> 2 engines (Claude + AGY): moves to ~/.agents/skills-scoped, removed from ~/.agents/skills so DSH & Codex do NOT see it
    saveSkill({
      home, dshHome, store,
      name: 'shared-review',
      content: '---\nname: shared-review\ndescription: Claude and AGY only\n---\n# Partial\n',
      engines: ['claude', 'agy'],
    })
    assert.equal(existsSync(join(home, '.agents', 'skills', 'shared-review')), false)
    assert.equal(existsSync(join(home, '.agents', 'skills-scoped', 'shared-review', 'SKILL.md')), true)
    assert.equal(realpathSync(join(home, '.claude', 'skills', 'shared-review')), realpathSync(join(home, '.agents', 'skills-scoped', 'shared-review')))
    assert.equal(realpathSync(join(home, '.gemini', 'config', 'skills', 'shared-review')), realpathSync(join(home, '.agents', 'skills-scoped', 'shared-review')))
    assert.equal(existsSync(join(home, '.codex', 'skills', 'shared-review')), false)
    assert.equal(existsSync(join(dshHome, 'skills', 'shared-review')), false)

    // 3. Narrow scope further -> 1 engine (Codex only): lives directly in ~/.codex/skills, removed from scoped & Claude/AGY
    saveSkill({
      home, dshHome, store,
      name: 'shared-review',
      engines: ['codex'],
    })
    assert.equal(existsSync(join(home, '.agents', 'skills-scoped', 'shared-review')), false)
    assert.equal(existsSync(join(home, '.claude', 'skills', 'shared-review')), false)
    assert.equal(existsSync(join(home, '.gemini', 'config', 'skills', 'shared-review')), false)
    assert.equal(lstatSync(join(home, '.codex', 'skills', 'shared-review')).isSymbolicLink(), false)
    assert.equal(readSkillContent({ home, dshHome, name: 'shared-review' }).enabledEngines.join(','), 'codex')

    // Clean scan reports 0 conflicts and 0 duplicates for intentionally single-engine skill
    const scanAfter = scanSharedAssets({ home, dshHome, store })
    assert.equal(scanAfter.skills.needsSyncCount, 0)
    assert.equal(scanAfter.skills.duplicateCount, 0)

    // 3b. Unassign from the last engine (engines: []) -> safely stored in ~/.agents/skills-scoped without deleting files or loading in any engine
    saveSkill({ home, dshHome, store, name: 'shared-review', engines: [] })
    assert.equal(existsSync(join(home, '.codex', 'skills', 'shared-review')), false)
    assert.equal(existsSync(join(home, '.agents', 'skills', 'shared-review')), false)
    assert.equal(existsSync(join(home, '.agents', 'skills-scoped', 'shared-review', 'SKILL.md')), true)
    const unassignedDetail = readSkillContent({ home, dshHome, name: 'shared-review' })
    assert.deepEqual(unassignedDetail.enabledEngines, [])
    assert.equal(unassignedDetail.scope, 'unassigned')

    // 3c. Promote back from unassigned -> all 4 shared cleanly
    saveSkill({ home, dshHome, store, name: 'shared-review', engines: ['dsh', 'claude', 'codex', 'agy'] })
    assert.equal(existsSync(join(home, '.agents', 'skills-scoped', 'shared-review')), false)
    assert.equal(existsSync(join(home, '.agents', 'skills', 'shared-review', 'SKILL.md')), true)
    assert.equal(lstatSync(join(home, '.claude', 'skills', 'shared-review')).isSymbolicLink(), true)
    assert.equal(lstatSync(join(home, '.gemini', 'config', 'skills', 'shared-review')).isSymbolicLink(), true)
    assert.equal(existsSync(join(home, '.codex', 'skills', 'shared-review')), false)

    // 4. Delete skill creates backup and leaves .system untouched
    const deleted = deleteSkill({ home, dshHome, store, name: 'shared-review' })
    assert.equal(deleted.ok, true)
    assert(deleted.backupDir)
    assert.equal(existsSync(deleted.backupDir), true)
    assert.equal(existsSync(join(home, '.agents', 'skills', 'shared-review')), false)
    assert.equal(existsSync(join(home, '.claude', 'skills', 'shared-review')), false)
    assert.equal(existsSync(join(home, '.codex', 'skills', '.system', 'builtin', 'SKILL.md')), true)
  } finally {
    if (oldCodexHome !== undefined) process.env.CODEX_HOME = oldCodexHome
    if (oldClaudeDir !== undefined) process.env.CLAUDE_CONFIG_DIR = oldClaudeDir
    rmSync(root, { recursive: true, force: true })
  }
})

test('Windows shared-only instructions stay synchronized without symlink permission', { skip: process.platform !== 'win32' }, t => {
  const { root, home, dshHome, store } = makeEnv()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const target = join(dshHome, 'AGENTS.md')
  writeFileSync(target, 'old')
  mkdirSync(join(home, '.agents'))
  writeFileSync(join(home, '.agents', 'AGENTS.md'), 'shared')
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })
  t.mock.method(fs, 'symlinkSync', () => {
    throw Object.assign(new Error('symlink denied'), { code: 'EPERM' })
  })
  syncBuiltinESMExports()
  const options = { home, dshHome, store }
  const result = saveEngineInstruction({ ...options, engine: 'dsh', includeShared: true })
  assert.equal(result.status, 'composed')
  assert.equal(lstatSync(target).isSymbolicLink(), false)
  assert.equal(parseComposedInstruction(readFileSync(target, 'utf8')).sharedPart, 'shared')
  assert.ok(result.backupDir)
  assert.equal(readFileSync(join(result.backupDir, 'AGENTS.md'), 'utf8'), 'old')
  assert.equal(linkGlobalInstructions({ ...options, engines: ['agy'] }).results.agy, 'composed')
  for (const content of ['updated', '', 'latest']) {
    const updated = saveSharedInstruction({ ...options, content })
    assert.deepEqual(updated.updatedEngines.sort(), ['agy', 'dsh'])
    const { items } = readGlobalInstructions(options)
    for (const engine of ['dsh', 'agy']) {
      const item = items.find(entry => entry.engine === engine)!
      assert.equal(item.status, 'composed')
      assert.equal(item.includeShared, true)
      assert.equal(item.outOfSync, false)
      assert.equal(item.specificContent, '')
      assert.equal(parseComposedInstruction(item.rawContent).sharedPart, content)
    }
  }
  saveEngineInstruction({ ...options, engine: 'dsh', specificContent: 'private' })
  saveSharedInstruction({ ...options, content: 'another edit' })
  assert.equal(readFileSync(target, 'utf8').trim(), 'private')
})

test('global instructions compose shared + engine-specific rules, propagate shared edits, and safely detach symlinks', () => {
  const { root, home, dshHome, store } = makeEnv()
  const oldCodexHome = process.env.CODEX_HOME
  const oldClaudeDir = process.env.CLAUDE_CONFIG_DIR
  delete process.env.CODEX_HOME
  delete process.env.CLAUDE_CONFIG_DIR
  try {
    // Save shared instructions and link all 4 engines
    saveSharedInstruction({ home, dshHome, store, content: '# Shared Rule v1\nAlways be concise.' })
    linkGlobalInstructions({ home, dshHome, store, engines: ['dsh', 'claude', 'codex', 'agy'] })
    assert.equal(lstatSync(join(home, '.claude', 'CLAUDE.md')).isSymbolicLink(), true)

    // Give Claude engine-specific rules while keeping shared rules included -> composed file, symlink detached without clobbering ~/.agents/AGENTS.md
    const composedRes = saveEngineInstruction({
      home, dshHome, store,
      engine: 'claude',
      includeShared: true,
      specificContent: 'Use Claude-specific tool guidelines.',
    })
    assert.equal(composedRes.status, 'composed')
    assert.equal(lstatSync(join(home, '.claude', 'CLAUDE.md')).isSymbolicLink(), false)
    assert.equal(readFileSync(join(home, '.agents', 'AGENTS.md'), 'utf8').trim(), '# Shared Rule v1\nAlways be concise.')

    // Detach Codex completely to engine-specific only
    const customRes = saveEngineInstruction({
      home, dshHome, store,
      engine: 'codex',
      includeShared: false,
      specificContent: 'Codex standalone rule only.',
    })
    assert.equal(customRes.status, 'custom')
    assert.equal(lstatSync(join(home, '.codex', 'AGENTS.md')).isSymbolicLink(), false)

    // Update shared instructions -> updates Claude's shared section while preserving Claude's specific rules, and leaves Codex untouched
    const updated = saveSharedInstruction({ home, dshHome, store, content: '# Shared Rule v2\nVerify before claiming done.' })
    assert.deepEqual(updated.updatedEngines, ['claude'])
    const claudeParsed = parseComposedInstruction(readFileSync(join(home, '.claude', 'CLAUDE.md'), 'utf8'))
    assert.equal(claudeParsed.includeShared, true)
    assert.match(claudeParsed.sharedPart, /Shared Rule v2/)
    assert.equal(claudeParsed.specificPart, 'Use Claude-specific tool guidelines.')
    assert.equal(readFileSync(join(home, '.codex', 'AGENTS.md'), 'utf8').trim(), 'Codex standalone rule only.')
    // DSH & AGY remain linked symlinks and immediately see v2
    assert.match(readFileSync(join(dshHome, 'AGENTS.md'), 'utf8'), /Shared Rule v2/)
    assert.match(readFileSync(join(home, '.gemini', 'config', 'GEMINI.md'), 'utf8'), /Shared Rule v2/)

    // Read API returns parsed structure for UI editing
    const { items } = readGlobalInstructions({ home, dshHome })
    const claude = items.find(i => i.engine === 'claude')
    const codex = items.find(i => i.engine === 'codex')
    const dsh = items.find(i => i.engine === 'dsh')
    assert(claude && codex && dsh)
    assert.equal(claude.status, 'composed')
    assert.equal(claude.specificContent, 'Use Claude-specific tool guidelines.')
    assert.equal(codex.status, 'custom')
    assert.equal(dsh.status, 'linked')
    assert.equal(codex.shadowedByOverride, undefined)

    // Non-empty ~/.codex/AGENTS.override.md shadows ~/.codex/AGENTS.md in Codex
    writeFileSync(join(home, '.codex', 'AGENTS.override.md'), '   \n')
    const blankOverride = readGlobalInstructions({ home, dshHome }).items.find(i => i.engine === 'codex')
    assert(blankOverride)
    assert.equal(blankOverride.shadowedByOverride, undefined)
    writeFileSync(join(home, '.codex', 'AGENTS.override.md'), '# Codex Override\n')
    const withOverride = readGlobalInstructions({ home, dshHome }).items.find(i => i.engine === 'codex')
    assert(withOverride)
    assert.equal(withOverride.shadowedByOverride, true)
    assert.equal(withOverride.overridePath, join(home, '.codex', 'AGENTS.override.md'))

    // An unlinked real file whose content matches ~/.agents/AGENTS.md is flagged matchesShared: true
    rmSync(join(home, '.codex', 'AGENTS.md'))
    writeFileSync(join(home, '.codex', 'AGENTS.md'), '# Shared Rule v2\nVerify before claiming done.\n')
    const copiedCodex = readGlobalInstructions({ home, dshHome }).items.find(i => i.engine === 'codex')
    assert(copiedCodex)
    assert.equal(copiedCodex.status, 'custom')
    assert('matchesShared' in copiedCodex)
    assert.equal(copiedCodex.matchesShared, true)
  } finally {
    if (oldCodexHome !== undefined) process.env.CODEX_HOME = oldCodexHome
    if (oldClaudeDir !== undefined) process.env.CLAUDE_CONFIG_DIR = oldClaudeDir
    rmSync(root, { recursive: true, force: true })
  }
})

test('scanSkillsMatrix only flags real same-engine duplicates (not cross-engine copies or canonical symlinks)', () => {
  const { root, home, dshHome, store } = makeEnv()
  const oldCodexHome = process.env.CODEX_HOME
  const oldClaudeDir = process.env.CLAUDE_CONFIG_DIR
  delete process.env.CODEX_HOME
  delete process.env.CLAUDE_CONFIG_DIR
  try {
    // 1. Identical independent local copies in Claude & AGY -> NOT a duplicate (neither engine loads twice)
    mkdirSync(join(home, '.claude', 'skills', 'cross-engine-copy'), { recursive: true })
    mkdirSync(join(home, '.gemini', 'config', 'skills', 'cross-engine-copy'), { recursive: true })
    const sameMd = '---\nname: cross-engine-copy\ndescription: Same content\n---\n# Same\n'
    writeFileSync(join(home, '.claude', 'skills', 'cross-engine-copy', 'SKILL.md'), sameMd)
    writeFileSync(join(home, '.gemini', 'config', 'skills', 'cross-engine-copy', 'SKILL.md'), sameMd)

    // 2. Canonical shared skill + legacy Codex symlink pointing to canonical -> NOT a duplicate (Codex dedupes realpath)
    mkdirSync(join(home, '.agents', 'skills', 'linked-shared'), { recursive: true })
    writeFileSync(join(home, '.agents', 'skills', 'linked-shared', 'SKILL.md'), '---\nname: linked-shared\n---\n# Linked\n')
    mkdirSync(join(home, '.codex', 'skills'), { recursive: true })
    symlinkSync(join(home, '.agents', 'skills', 'linked-shared'), join(home, '.codex', 'skills', 'linked-shared'))
    symlinkSync(join(home, '.agents', 'skills', 'linked-shared'), join(home, '.claude', 'skills', 'linked-shared'))
    symlinkSync(join(home, '.agents', 'skills', 'linked-shared'), join(home, '.gemini', 'config', 'skills', 'linked-shared'))

    // 3. Canonical shared skill + separate REAL copy in Codex -> TRUE duplicate in Codex (while still scope: 'all')
    mkdirSync(join(home, '.agents', 'skills', 'real-codex-dup'), { recursive: true })
    writeFileSync(join(home, '.agents', 'skills', 'real-codex-dup', 'SKILL.md'), '---\nname: real-codex-dup\n---\n# Shared\n')
    mkdirSync(join(home, '.codex', 'skills', 'real-codex-dup'), { recursive: true })
    writeFileSync(join(home, '.codex', 'skills', 'real-codex-dup', 'SKILL.md'), '---\nname: real-codex-dup\n---\n# Shared\n')
    symlinkSync(join(home, '.agents', 'skills', 'real-codex-dup'), join(home, '.claude', 'skills', 'real-codex-dup'))
    symlinkSync(join(home, '.agents', 'skills', 'real-codex-dup'), join(home, '.gemini', 'config', 'skills', 'real-codex-dup'))

    const scan = scanSharedAssets({ home, dshHome, store })
    const byName = Object.fromEntries(scan.skills.skills.map(s => [s.name, s]))

    assert.equal(byName['cross-engine-copy'].hasDuplicate, false)
    assert.equal(byName['cross-engine-copy'].hasConflict, false)
    assert.deepEqual(byName['cross-engine-copy'].duplicateEngines, [])

    assert.equal(byName['linked-shared'].hasDuplicate, false)
    assert.equal(byName['linked-shared'].scope, 'all')
    assert.deepEqual(byName['linked-shared'].duplicateEngines, [])

    assert.equal(byName['real-codex-dup'].hasDuplicate, true)
    assert.equal(byName['real-codex-dup'].hasConflict, false)
    assert.equal(byName['real-codex-dup'].scope, 'all')
    assert.deepEqual(byName['real-codex-dup'].duplicateEngines, ['codex'])
  } finally {
    if (oldCodexHome !== undefined) process.env.CODEX_HOME = oldCodexHome
    if (oldClaudeDir !== undefined) process.env.CLAUDE_CONFIG_DIR = oldClaudeDir
    rmSync(root, { recursive: true, force: true })
  }
})

test('saveSharedInstruction detaches canonical symlinks, backs up composed instructions, and leaves no temp files', t => {
  const { root, home, dshHome, store } = makeEnv()
  const oldCodexHome = process.env.CODEX_HOME
  const oldClaudeDir = process.env.CLAUDE_CONFIG_DIR
  delete process.env.CODEX_HOME
  delete process.env.CLAUDE_CONFIG_DIR
  t.after(() => {
    if (oldCodexHome !== undefined) process.env.CODEX_HOME = oldCodexHome
    if (oldClaudeDir !== undefined) process.env.CLAUDE_CONFIG_DIR = oldClaudeDir
    rmSync(root, { recursive: true, force: true })
  })

  const outside = join(root, 'outside-agents.md')
  writeFileSync(outside, 'outside original')
  mkdirSync(join(home, '.agents'), { recursive: true })
  symlinkSync(outside, join(home, '.agents', 'AGENTS.md'))
  mkdirSync(join(home, '.claude'), { recursive: true })
  const oldComposed = composeInstructionFile('old shared', 'claude specific')
  writeFileSync(join(home, '.claude', 'CLAUDE.md'), oldComposed)

  const options = { home, dshHome, store }
  const saved = saveSharedInstruction({ ...options, content: '# New shared' })
  assert.deepEqual(saved.updatedEngines, ['claude'])
  assert.ok(saved.backupDir)
  const canonical = join(home, '.agents', 'AGENTS.md')
  assert.equal(lstatSync(canonical).isSymbolicLink(), false)
  assert.equal(readFileSync(canonical, 'utf8'), '# New shared\n')
  assert.equal(readFileSync(outside, 'utf8'), 'outside original')
  assert.equal(lstatSync(join(home, '.claude', 'CLAUDE.md')).isSymbolicLink(), false)
  assert.deepEqual(parseComposedInstruction(readFileSync(join(home, '.claude', 'CLAUDE.md'), 'utf8')), {
    includeShared: true,
    sharedPart: '# New shared',
    specificPart: 'claude specific',
  })
  assert.equal(readFileSync(join(saved.backupDir, 'engines', 'claude', 'CLAUDE.md'), 'utf8'), oldComposed)
  assert.equal(existsSync(join(saved.backupDir, 'shared')), false)
  for (const dir of [join(home, '.agents'), join(home, '.claude')]) {
    assert.equal(fs.readdirSync(dir).some(name => name.endsWith('.tmp')), false)
  }
})

test('atomic instruction writes clean up temp files and preserve previous content on failure', t => {
  const { root, home, dshHome, store } = makeEnv()
  const oldCodexHome = process.env.CODEX_HOME
  const oldClaudeDir = process.env.CLAUDE_CONFIG_DIR
  delete process.env.CODEX_HOME
  delete process.env.CLAUDE_CONFIG_DIR
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
    if (oldCodexHome !== undefined) process.env.CODEX_HOME = oldCodexHome
    if (oldClaudeDir !== undefined) process.env.CLAUDE_CONFIG_DIR = oldClaudeDir
    rmSync(root, { recursive: true, force: true })
  })

  const options = { home, dshHome, store }
  const canonical = join(home, '.agents', 'AGENTS.md')
  saveSharedInstruction({ ...options, content: 'shared before' })
  const claude = join(home, '.claude', 'CLAUDE.md')
  saveEngineInstruction({ ...options, engine: 'claude', includeShared: true, specificContent: 'claude rule' })

  const originalRename = fs.renameSync
  const renameMock = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (to === canonical) throw new Error('rename failed')
    return originalRename(from, to)
  })
  syncBuiltinESMExports()
  assert.throws(() => saveSharedInstruction({ ...options, content: 'shared after' }), /rename failed/)
  renameMock.mock.restore()
  syncBuiltinESMExports()

  assert.equal(readFileSync(canonical, 'utf8'), 'shared before\n')
  assert.equal(readFileSync(claude, 'utf8').includes('shared before'), true)
  assert.equal(fs.readdirSync(join(home, '.agents')).some(name => name.endsWith('.tmp')), false)

  saveEngineInstruction({ ...options, engine: 'dsh', includeShared: false, specificContent: 'dsh custom' })
  const dsh = join(dshHome, 'AGENTS.md')
  assert.equal(readFileSync(dsh, 'utf8'), 'dsh custom\n')
  for (const dir of [join(home, '.agents'), join(home, '.claude'), dshHome]) {
    assert.equal(fs.readdirSync(dir).some(name => name.endsWith('.tmp')), false)
  }
})

test('readSkillContent enforces the 1 MiB limit and parses frontmatter from a bounded prefix', t => {
  const { root, home, dshHome } = makeEnv()
  const oldCodexHome = process.env.CODEX_HOME
  const oldClaudeDir = process.env.CLAUDE_CONFIG_DIR
  delete process.env.CODEX_HOME
  delete process.env.CLAUDE_CONFIG_DIR
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
    if (oldCodexHome !== undefined) process.env.CODEX_HOME = oldCodexHome
    if (oldClaudeDir !== undefined) process.env.CLAUDE_CONFIG_DIR = oldClaudeDir
    rmSync(root, { recursive: true, force: true })
  })

  const skillDir = join(home, '.codex', 'skills', 'limit-skill')
  mkdirSync(skillDir, { recursive: true })
  const skillMd = join(skillDir, 'SKILL.md')
  const limit = 1024 * 1024
  writeFileSync(skillMd, 'a'.repeat(limit))
  assert.equal(readSkillContent({ home, dshHome, name: 'limit-skill' }).content.length, limit)
  writeFileSync(skillMd, 'a'.repeat(limit + 1))
  assert.throws(() => readSkillContent({ home, dshHome, name: 'limit-skill' }), {
    status: 413,
    message: 'Skill "limit-skill" content exceeds the size limit',
  })

  const prefix = '---\nname: prefixed\ndescription: parsed from prefix\n---\n\n'
  writeFileSync(skillMd, prefix + 'x'.repeat(20_000))
  const lengths: number[] = []
  const originalReadSync = fs.readSync
  t.mock.method(fs, 'readSync', (fd: number, buffer: NodeJS.ArrayBufferView, offset: number, length: number, position: number | bigint | null) => {
    lengths.push(length)
    return originalReadSync(fd, buffer, offset, length, position)
  })
  syncBuiltinESMExports()
  const detail = readSkillContent({ home, dshHome, name: 'limit-skill' })
  assert.equal(detail.displayName, 'prefixed')
  assert.equal(detail.description, 'parsed from prefix')
  assert.ok(lengths.includes(8192))
  assert.equal(lengths.every(length => length <= 8192), true)
})

test('saveEngineInstruction and linkGlobalInstructions detach a symlinked canonical instruction path', t => {
  const { root, home, dshHome, store } = makeEnv()
  const oldCodexHome = process.env.CODEX_HOME
  const oldClaudeDir = process.env.CLAUDE_CONFIG_DIR
  delete process.env.CODEX_HOME
  delete process.env.CLAUDE_CONFIG_DIR
  t.after(() => {
    if (oldCodexHome !== undefined) process.env.CODEX_HOME = oldCodexHome
    if (oldClaudeDir !== undefined) process.env.CLAUDE_CONFIG_DIR = oldClaudeDir
    rmSync(root, { recursive: true, force: true })
  })

  const outside = join(root, 'external-instructions.md')
  writeFileSync(outside, 'do not overwrite')
  mkdirSync(join(home, '.agents'), { recursive: true })
  const canonical = join(home, '.agents', 'AGENTS.md')
  symlinkSync(outside, canonical)
  const options = { home, dshHome, store }

  const composed = saveEngineInstruction({ ...options, engine: 'claude', includeShared: true, specificContent: 'claude-only' })
  assert.equal(composed.status, 'composed')
  assert.equal(lstatSync(canonical).isSymbolicLink(), false)
  assert.equal(readFileSync(outside, 'utf8'), 'do not overwrite')
  assert.equal(readFileSync(canonical, 'utf8'), '# Global Agent Instructions\n\n')
  assert.equal(readFileSync(join(home, '.claude', 'CLAUDE.md'), 'utf8').includes('claude-only'), true)

  rmSync(canonical)
  symlinkSync(outside, canonical)
  const linked = linkGlobalInstructions({ ...options, engines: ['codex'] })
  assert.equal(linked.results.codex, 'created')
  assert.equal(lstatSync(canonical).isSymbolicLink(), false)
  assert.equal(readFileSync(outside, 'utf8'), 'do not overwrite')
  assert.equal(lstatSync(join(home, '.codex', 'AGENTS.md')).isSymbolicLink(), true)
  assert.equal(existsSync(join(home, '.codex', 'AGENTS.md')), true)
})

test('declarative extraEngines integrate custom dir-mode and native-agents engines across skills, instructions, and MCP inventory', t => {
  const { root, home, dshHome, store } = makeEnv()
  const oldCodexHome = process.env.CODEX_HOME
  const oldClaudeDir = process.env.CLAUDE_CONFIG_DIR
  delete process.env.CODEX_HOME
  delete process.env.CLAUDE_CONFIG_DIR
  t.after(() => {
    if (oldCodexHome !== undefined) process.env.CODEX_HOME = oldCodexHome
    if (oldClaudeDir !== undefined) process.env.CLAUDE_CONFIG_DIR = oldClaudeDir
    rmSync(root, { recursive: true, force: true })
  })

  mkdirSync(join(home, 'custom-cli'), { recursive: true })
  writeFileSync(join(home, 'custom-cli', 'mcp.json'), JSON.stringify({
    mcpServers: { ext: { command: 'ext-bin', env: { TOKEN: 'ext-secret' } } },
  }))
  const extraEngines = [
    {
      id: 'custom',
      label: 'Custom CLI',
      assets: {
        skills: { mode: 'dir' as const, dir: '~/custom-cli/skills' },
        instructions: { file: '~/custom-cli/AGENTS.md' },
        mcpConfig: { file: '~/custom-cli/mcp.json', format: 'json' as const },
      },
    },
    {
      id: 'native-ext',
      label: 'Native Ext',
      assets: {
        skills: { mode: 'native-agents' as const },
      },
    },
  ]
  const opts = { home, dshHome, store, extraEngines }
  const initial = scanSharedAssets(opts)
  assert.deepEqual(initial.engines.map(e => [e.id, e.hasSkills, e.canScopeSkills, e.hasInstructions]), [
    ['dsh', true, true, true],
    ['claude', true, true, true],
    ['codex', true, true, true],
    ['agy', true, true, true],
    ['custom', true, true, true],
    ['native-ext', true, false, false],
  ])
  assert.deepEqual(initial.nativeMcp.custom, [{ name: 'ext', hasAuthHints: true }])
  assert.equal(JSON.stringify(initial).includes('ext-secret'), false)

  // Saving across all skill engines writes canonical and links dir-mode custom engine.
  saveSkill({ ...opts, name: 'shared-ext', content: '---\nname: shared-ext\n---\nbody\n', isNew: true })
  const sharedScan = scanSharedAssets(opts)
  const sharedRow = sharedScan.skills.skills.find(s => s.name === 'shared-ext')!
  assert.equal(sharedRow.scope, 'all')
  assert.equal(sharedRow.engines.custom, 'linked')
  assert.equal(sharedRow.engines['native-ext'], 'linked')
  assert.equal(existsSync(join(home, 'custom-cli', 'skills', 'shared-ext', 'SKILL.md')), true)

  // Assigning exclusively to custom dir-mode engine keeps ~/.agents/skills clean.
  saveSkill({ ...opts, name: 'custom-only', content: '---\nname: custom-only\n---\nbody\n', engines: ['custom'], isNew: true })
  assert.equal(existsSync(join(home, '.agents', 'skills', 'custom-only')), false)
  assert.equal(existsSync(join(home, 'custom-cli', 'skills', 'custom-only', 'SKILL.md')), true)

  // Native-agents engine without legacyDir cannot hold isolated per-engine skills.
  assert.throws(() => saveSkill({ ...opts, name: 'native-only', content: 'body', engines: ['native-ext'], isNew: true }), { status: 400 })

  // Instructions sync to custom engine file.
  const instSaved = saveEngineInstruction({ ...opts, engine: 'custom', includeShared: true, specificContent: 'custom-rule' })
  assert.equal(instSaved.status, 'composed')
  const updated = saveSharedInstruction({ ...opts, content: '# Shared Base\n' })
  assert.deepEqual(updated.updatedEngines, ['custom'])
  const readInst = readGlobalInstructions(opts)
  assert.ok(readInst.engines.some(e => e.id === 'custom' && e.label === 'Custom CLI'))
  assert.ok(readFileSync(join(home, 'custom-cli', 'AGENTS.md'), 'utf8').includes('custom-rule'))
  assert.ok(readFileSync(join(home, 'custom-cli', 'AGENTS.md'), 'utf8').includes('# Shared Base'))

  // Deleting removes from custom skill dir too.
  deleteSkill({ ...opts, name: 'custom-only' })
  assert.equal(existsSync(join(home, 'custom-cli', 'skills', 'custom-only')), false)
})
