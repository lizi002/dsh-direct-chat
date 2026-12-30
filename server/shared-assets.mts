import { randomUUID } from 'node:crypto'
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  closeSync,
  fsyncSync,
  readdirSync,
  readFileSync,
  readSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { migrateAgySharedHistory } from './agy-session-history.mjs'
import { resolveAssetPath, type RegisteredAssetEngine } from './asset-paths.mjs'
import { codexMcp } from './codex-mcp.mjs'
import { HISTORY_ENGINES, type HistoryEngine } from './history-layout.mjs'
import { profileHistoryLayout } from './session-history-layout.mjs'
import { requireNoHistoryWriter } from './history-write.mjs'
import { cleanVerifiedOrphan, inspectOrphanContents } from './orphan-cleanup.mjs'
import { filesEqual, migrateItem, migrationTag, type MigrationOptions } from './profile-files.mjs'
import {
  linkPortableEngineAssets,
  migrateClaudeSharedHistory,
  migrateCodexSharedHistory,
} from './profile-migration.mjs'

type Profile = {
  id: string
  kind: string
  name?: string
}
type Homes = { home?: string; dshHome?: string; extraEngines?: readonly RegisteredAssetEngine[] }
type Storage = Homes & { store?: string }
type ScanOptions = Storage & { profilesByEngine?: Partial<Record<HistoryEngine, Profile[]>> }
type WriteOptions = ScanOptions & Pick<MigrationOptions, 'logger'>
const isHistoryEngine = (id: string): id is HistoryEngine => HISTORY_ENGINES.some(engine => engine === id)

function sameTarget(linkPath: string, expectedTarget: string) {
  try {
    return realpathSync(linkPath) === realpathSync(expectedTarget)
  } catch {
    return false
  }
}

function countMatchingFiles(dir: string, predicate: (name: string, path: string) => boolean = () => true, maxDepth = 4, depth = 0): number {
  if (depth > maxDepth || !existsSync(dir)) return 0
  let count = 0
  try {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name)
      const ls = lstatSync(full)
      if (ls.isSymbolicLink()) continue
      if (ls.isDirectory()) count += countMatchingFiles(full, predicate, maxDepth, depth + 1)
      else if (ls.isFile() && predicate(ent.name, full)) count++
    }
  } catch {}
  return count
}

function dirStats(dir: string, maxDepth = 5, depth = 0): { files: number; bytes: number } {
  if (depth > maxDepth || !existsSync(dir)) return { files: 0, bytes: 0 }
  let files = 0
  let bytes = 0
  try {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name)
      const ls = lstatSync(full)
      if (ls.isSymbolicLink()) continue
      if (ls.isDirectory()) {
        const sub = dirStats(full, maxDepth, depth + 1)
        files += sub.files
        bytes += sub.bytes
      } else if (ls.isFile()) {
        files++
        bytes += ls.size
      }
    }
  } catch {}
  return { files, bytes }
}

function orphanHistoryLinks(engineId: HistoryEngine, dir: string, home: string) {
  const { isoRoot, nativeRoot, specs } = profileHistoryLayout(engineId, dir, home)
  return new Map(specs.map(({ name }) => [join(isoRoot, name), join(nativeRoot, name)]))
}

export function inspectIsolatedHistoryState<T extends string>(engineId: T, profileDir: string, home = homedir()) {
  const { nativeRoot, isoRoot, specs } = profileHistoryLayout(engineId, profileDir, home)
  const items = []
  let divergedCount = 0
  let divergedFiles = 0
  let staleLinks = 0

  for (const spec of specs) {
    const nativePath = join(nativeRoot, spec.name)
    const isoPath = join(isoRoot, spec.name)
    const isoStat = lstatSync(isoPath, { throwIfNoEntry: false })
    const nativeExists = existsSync(nativePath)

    if (!isoStat) {
      items.push({ name: spec.name, kind: spec.kind, status: 'missing', nativeExists })
      continue
    }
    if (isoStat.isSymbolicLink()) {
      if (nativeExists && sameTarget(isoPath, nativePath)) {
        items.push({ name: spec.name, kind: spec.kind, status: 'linked' })
      } else {
        staleLinks++
        items.push({ name: spec.name, kind: spec.kind, status: 'stale_symlink', target: (() => { try { return readlinkSync(isoPath) } catch { return '' } })() })
      }
      continue
    }
    // Check hard-link / same inode (Windows file link fallback)
    const nativeStat = lstatSync(nativePath, { throwIfNoEntry: false })
    if (nativeStat && !nativeStat.isSymbolicLink() && isoStat.ino && isoStat.dev === nativeStat.dev && isoStat.ino === nativeStat.ino) {
      items.push({ name: spec.name, kind: spec.kind, status: 'linked' })
      continue
    }

    const { ext } = spec
    const fileCount = spec.kind === 'directory'
      ? countMatchingFiles(isoPath, ext ? n => n.endsWith(ext) : () => true)
      : 1
    divergedCount++
    divergedFiles += fileCount
    items.push({
      name: spec.name,
      kind: spec.kind,
      status: 'diverged',
      fileCount,
      bytes: spec.kind === 'directory' ? dirStats(isoPath).bytes : isoStat.size,
    })
  }

  return {
    engineId,
    nativeRoot,
    isoRoot,
    items,
    divergedCount,
    divergedFiles,
    staleLinks,
    needsMigration: divergedCount > 0 || staleLinks > 0,
    allShared: divergedCount === 0 && staleLinks === 0,
  }
}

function parseSkillFrontmatter(skillDir: string) {
  const mdPath = join(skillDir, 'SKILL.md')
  if (!existsSync(mdPath)) return { name: basename(skillDir), description: '', hasSkillMd: false }
  try {
    let raw = ''
    const fd = openSync(mdPath, 'r')
    try {
      const buffer = Buffer.alloc(8192)
      const bytes = readSync(fd, buffer, 0, buffer.length, 0)
      raw = buffer.subarray(0, bytes).toString('utf8')
    } finally {
      closeSync(fd)
    }
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw)
    if (!fm) return { name: basename(skillDir), description: '', hasSkillMd: true }
    const block = fm[1]
    const nameMatch = /^name:\s*(.+)$/m.exec(block)
    const descSingle = /^description:\s*([^>|].*)$/m.exec(block)
    let description = descSingle ? descSingle[1].trim().replace(/^['"]|['"]$/g, '') : ''
    if (!description) {
      const descBlock = /^description:\s*[>|]-?\r?\n((?:[ \t]+.*\r?\n?)+)/m.exec(block)
      if (descBlock) description = descBlock[1].replace(/^[ \t]+/gm, '').replace(/\s+/g, ' ').trim()
    }
    return {
      name: nameMatch ? nameMatch[1].trim().replace(/^['"]|['"]$/g, '') : basename(skillDir),
      description: description.slice(0, 240),
      hasSkillMd: true,
    }
  } catch {
    return { name: basename(skillDir), description: '', hasSkillMd: false }
  }
}

function readTomlMcpInventory(file: string) {
  if (!existsSync(file)) return []
  try {
    const raw = readFileSync(file, 'utf8').trim()
    if (!raw) return []
    const servers = codexMcp(raw).servers
    return Object.entries(servers).sort(([a], [b]) => a.localeCompare(b)).map(([name, cfg]: [string, unknown]) => ({
      name,
      hasAuthHints: Boolean(cfg && typeof cfg === 'object' && (
        ('env' in cfg && cfg.env && Object.keys(cfg.env).length > 0) ||
        ('headers' in cfg && cfg.headers && Object.keys(cfg.headers).length > 0) ||
        ('http_headers' in cfg && cfg.http_headers && Object.keys(cfg.http_headers).length > 0) ||
        ('env_http_headers' in cfg && cfg.env_http_headers && Object.keys(cfg.env_http_headers).length > 0) ||
        ('bearer_token_env_var' in cfg && typeof cfg.bearer_token_env_var === 'string' && cfg.bearer_token_env_var.length > 0)
      )),
    }))
  } catch {
    return []
  }
}

export function listNativeMcpServers(engineId: string, home = homedir()) {
  if (engineId === 'agy') {
    const file = join(home, '.gemini', 'config', 'mcp_config.json')
    return readJsonMcpInventory(file)
  }
  if (engineId === 'claude') {
    const file = process.env.CLAUDE_CONFIG_DIR
      ? join(process.env.CLAUDE_CONFIG_DIR, '.claude.json')
      : join(home, '.claude.json')
    return readJsonMcpInventory(file)
  }
  if (engineId === 'codex') {
    const file = join(process.env.CODEX_HOME || join(home, '.codex'), 'config.toml')
    if (!existsSync(file)) return []
    try {
      const raw = readFileSync(file, 'utf8')
      const names = new Set<string>()
      for (const m of raw.matchAll(/^\s*\[mcp_servers\.([^\]\s.]+)/gm)) names.add(m[1])
      return [...names].sort().map(name => ({ name, hasAuthHints: false }))
    } catch {
      return []
    }
  }
  return []
}

function readJsonMcpInventory(file: string) {
  if (!existsSync(file)) return []
  try {
    const raw = readFileSync(file, 'utf8').trim()
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || !('mcpServers' in parsed)) return []
    const servers = parsed.mcpServers
    if (!servers || typeof servers !== 'object') return []
    return Object.entries(servers).sort(([a], [b]) => a.localeCompare(b)).map(([name, cfg]: [string, unknown]) => ({
      name,
      hasAuthHints: Boolean(cfg && typeof cfg === 'object' && (
        ('env' in cfg && cfg.env && Object.keys(cfg.env).length > 0) ||
        ('headers' in cfg && cfg.headers && Object.keys(cfg.headers).length > 0)
      )),
    }))
  } catch {
    return []
  }
}

export const ALL_SKILL_ENGINES = ['dsh', 'claude', 'codex', 'agy'] as const
type LinkMode = 'link' | 'copy'
type EngineOptions = WriteOptions & { engines?: readonly string[] }
type SaveSkillOptions = WriteOptions & {
  name?: unknown
  content?: unknown
  engines?: unknown
  isNew?: boolean
  sourceEngine?: string
  mode?: LinkMode
}
type SkillRow = {
  name: string
  displayName: string
  description: string
  inCanonical: boolean
  inScoped: boolean
  hasConflict: boolean
  hasDuplicate: boolean
  duplicateEngines: string[]
  duplicateFrontmatterName: boolean
  engines: Record<string, 'missing' | 'linked' | 'local'>
  sources: { engine: string; path: string; kind: 'canonical' | 'scoped' | 'link' | 'local' }[]
  enabledEngines: string[]
  scope: 'all' | 'single' | 'partial' | 'unassigned'
}
type ResolvedAssetEngine = {
  id: string
  label: string
  skillMode?: 'native-agents' | 'dir'
  skillDir?: string
  canScopeSkills: boolean
  instructionFile?: string
  instructionOverrideFile?: string
  mcpConfig?: { file: string; format: 'json' | 'toml' }
}
const RESERVED_ASSET_IDS = new Set(['dsh', 'canonical', 'scoped', 'claude', 'codex', 'agy'])
const SKILL_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,79}$/i
const SHARED_INSTRUCTION_START = '<!-- direct-chat:shared-start -->'
const SHARED_INSTRUCTION_END = '<!-- direct-chat:shared-end -->'

function canonicalSkillDirs(home: string) {
  return {
    canonical: resolve(join(home, '.agents', 'skills')),
    scoped: resolve(join(home, '.agents', 'skills-scoped')),
  }
}

function resolveAssetEngines(home: string, dshHome: string, extraEngines: readonly RegisteredAssetEngine[] = []): ResolvedAssetEngine[] {
  const { canonical: canonicalDir, scoped: scopedDir } = canonicalSkillDirs(home)
  const canonicalInst = resolve(join(home, '.agents', 'AGENTS.md'))
  const claudeDir = resolve(process.env.CLAUDE_CONFIG_DIR || join(home, '.claude'))
  const codexDir = resolve(process.env.CODEX_HOME || join(home, '.codex'))
  const agyConfig = resolve(join(home, '.gemini', 'config'))
  const resolved: ResolvedAssetEngine[] = [
    {
      id: 'dsh', label: 'DSH', skillMode: 'native-agents', skillDir: resolve(join(dshHome, 'skills')), canScopeSkills: true,
      instructionFile: resolve(join(dshHome, 'AGENTS.md')),
    },
    {
      id: 'claude', label: 'Claude', skillMode: 'dir', skillDir: join(claudeDir, 'skills'), canScopeSkills: true,
      instructionFile: join(claudeDir, 'CLAUDE.md'),
      mcpConfig: { file: resolve(join(process.env.CLAUDE_CONFIG_DIR || home, '.claude.json')), format: 'json' },
    },
    {
      id: 'codex', label: 'Codex', skillMode: 'native-agents', skillDir: join(codexDir, 'skills'), canScopeSkills: true,
      instructionFile: join(codexDir, 'AGENTS.md'), instructionOverrideFile: 'AGENTS.override.md',
      mcpConfig: { file: join(codexDir, 'config.toml'), format: 'toml' },
    },
    {
      id: 'agy', label: 'AGY', skillMode: 'dir', skillDir: join(agyConfig, 'skills'), canScopeSkills: true,
      instructionFile: join(agyConfig, 'GEMINI.md'),
      mcpConfig: { file: join(agyConfig, 'mcp_config.json'), format: 'json' },
    },
  ]
  const seen = new Set(RESERVED_ASSET_IDS)
  for (const extra of extraEngines) {
    if (!extra?.assets || typeof extra.id !== 'string' || seen.has(extra.id)) continue
    seen.add(extra.id)
    let skillMode: 'native-agents' | 'dir' | undefined
    let skillDir: string | undefined
    if (extra.assets.skills?.mode === 'dir') {
      const dir = resolveAssetPath(extra.assets.skills.dir, home)
      if (dir && dir !== scopedDir) {
        if (dir === canonicalDir) {
          skillMode = 'native-agents'
        } else {
          skillMode = 'dir'
          skillDir = dir
        }
      }
    } else if (extra.assets.skills?.mode === 'native-agents') {
      skillMode = 'native-agents'
      const legacy = resolveAssetPath(extra.assets.skills.legacyDir, home)
      if (legacy && legacy !== canonicalDir && legacy !== scopedDir) skillDir = legacy
    }
    const inst = resolveAssetPath(extra.assets.instructions?.file, home)
    const instructionFile = inst && inst !== canonicalInst ? inst : undefined
    const instructionOverrideFile = instructionFile ? extra.assets.instructions?.overrideFile : undefined
    const mcpFile = resolveAssetPath(extra.assets.mcpConfig?.file, home)
    const mcpConfig = mcpFile && extra.assets.mcpConfig ? { file: mcpFile, format: extra.assets.mcpConfig.format } : undefined
    if (!skillMode && !instructionFile && !mcpConfig) continue
    resolved.push({
      id: extra.id,
      label: extra.label || extra.id,
      ...(skillMode ? { skillMode } : {}),
      ...(skillDir ? { skillDir } : {}),
      canScopeSkills: Boolean(skillDir),
      ...(instructionFile ? { instructionFile } : {}),
      ...(instructionOverrideFile ? { instructionOverrideFile } : {}),
      ...(mcpConfig ? { mcpConfig } : {}),
    })
  }
  return resolved
}

function validateSkillName(name: unknown) {
  if (typeof name !== 'string' || !SKILL_NAME_RE.test(name.trim())) {
    throw Object.assign(new Error('Skill name must start with a letter or number and contain only letters, numbers, ., _, or -'), { status: 400 })
  }
  return name.trim()
}

function refreshIsolatedPortableLinks({ home, store, profilesByEngine = {}, engines = HISTORY_ENGINES, conflictDir, logger }:
  EngineOptions & { home: string; store: string; conflictDir?: string }) {
  const selected = new Set(engines.filter(isHistoryEngine))
  for (const engineId of HISTORY_ENGINES) {
    if (!selected.has(engineId)) continue
    const list = Array.isArray(profilesByEngine[engineId]) ? profilesByEngine[engineId] : []
    for (const prof of list) {
      if (prof.kind !== 'isolated') continue
      const isoDir = join(store, 'profiles', engineId, prof.id)
      if (!existsSync(isoDir)) continue
      try {
        if (engineId === 'agy') {
          linkPortableEngineAssets('agy', join(home, '.gemini'), join(isoDir, '.gemini'), { conflictDir, logger })
        } else if (engineId === 'codex') {
          linkPortableEngineAssets('codex', process.env.CODEX_HOME || join(home, '.codex'), isoDir, { conflictDir, logger })
        } else if (engineId === 'claude') {
          linkPortableEngineAssets('claude', process.env.CLAUDE_CONFIG_DIR || join(home, '.claude'), isoDir, { conflictDir, logger })
        }
      } catch (error) {
        const message = error && typeof error === 'object' && 'message' in error ? error.message : undefined
        logger?.(`Failed to refresh portable links for ${engineId}/${prof.id}: ${message}`)
      }
    }
  }
}

/**
 * If an engine's skills root (e.g. `~/.claude/skills` or `~/.gemini/config/skills`) is a legacy
 * whole-directory symlink to `~/.agents/skills`, expand it into a real directory with individual
 * per-skill symlinks so shared and engine-exclusive skills can coexist cleanly.
 */
function ensureRealSkillRoot(dir: string, canonicalDir: string, mode: LinkMode = 'link') {
  const ls = lstatSync(dir, { throwIfNoEntry: false })
  if (!ls?.isSymbolicLink()) return false
  if (!existsSync(canonicalDir) || !sameTarget(dir, canonicalDir)) return false
  unlinkSync(dir)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  for (const ent of readdirSync(canonicalDir, { withFileTypes: true })) {
    if (ent.name.startsWith('.')) continue
    const target = join(canonicalDir, ent.name)
    if (!statSync(target, { throwIfNoEntry: false })?.isDirectory()) continue
    linkOrCopyDir(target, join(dir, ent.name), mode)
  }
  return true
}

function scanSkillsMatrix(home: string, dshHome: string, extraEngines: readonly RegisteredAssetEngine[] = []) {
  const { canonical: canonicalDir, scoped: scopedDir } = canonicalSkillDirs(home)
  const skillEngines = resolveAssetEngines(home, dshHome, extraEngines).filter(e => e.skillMode !== undefined)
  const engineById = new Map(skillEngines.map(e => [e.id, e]))

  const byName = new Map<string, SkillRow>()
  const ensureRow = (skillName: string, entryPath: string) => {
    let row = byName.get(skillName)
    if (!row) {
      const meta = parseSkillFrontmatter(entryPath)
      row = {
        name: skillName,
        displayName: meta.name || skillName,
        description: meta.description,
        inCanonical: false,
        inScoped: false,
        hasConflict: false,
        hasDuplicate: false,
        duplicateEngines: [],
        duplicateFrontmatterName: false,
        engines: Object.fromEntries(skillEngines.map(e => [e.id, 'missing' as const])),
        sources: [],
        enabledEngines: [],
        scope: 'unassigned',
      }
      byName.set(skillName, row)
    }
    if (!row.description) {
      const meta = parseSkillFrontmatter(entryPath)
      if (meta.description) row.description = meta.description
      if (meta.name && row.displayName === skillName) row.displayName = meta.name
    }
    return row
  }

  const scanRoot = (rootKey: string, dir: string) => {
    if (!existsSync(dir)) return
    const dirIsLinkToCanonical = !['canonical', 'scoped'].includes(rootKey) && existsSync(canonicalDir) && sameTarget(dir, canonicalDir)
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue
      const full = join(dir, ent.name)
      const ls = lstatSync(full, { throwIfNoEntry: false })
      if (!ls) continue
      const targetStat = statSync(full, { throwIfNoEntry: false })
      if (!targetStat?.isDirectory()) continue
      const row = ensureRow(ent.name, full)

      if (rootKey === 'canonical') {
        row.inCanonical = true
        // Engines using ~/.agents/skills natively inherit every canonical skill.
        for (const e of skillEngines) {
          if (e.skillMode === 'native-agents' && row.engines[e.id] === 'missing') row.engines[e.id] = 'linked'
        }
        row.sources.push({ engine: 'canonical', path: full, kind: 'canonical' })
        continue
      }
      if (rootKey === 'scoped') {
        row.inScoped = true
        row.sources.push({ engine: 'scoped', path: full, kind: 'scoped' })
        continue
      }

      const linkedToCanonical = dirIsLinkToCanonical ||
        (existsSync(join(canonicalDir, ent.name)) && sameTarget(full, join(canonicalDir, ent.name)))
      const linkedToScoped = !linkedToCanonical &&
        existsSync(join(scopedDir, ent.name)) && sameTarget(full, join(scopedDir, ent.name))

      // For engines that natively scan ~/.agents/skills, a separate real copy in their legacy dir
      // causes duplicate loading or silent shadowing.
      if (engineById.get(rootKey)?.skillMode === 'native-agents' && row.inCanonical && !linkedToCanonical) {
        if (!row.duplicateEngines.includes(rootKey)) row.duplicateEngines.push(rootKey)
        row.hasDuplicate = true
      }

      if (linkedToCanonical || linkedToScoped) {
        row.engines[rootKey] = 'linked'
        row.sources.push({ engine: rootKey, path: full, kind: 'link' })
      } else {
        row.engines[rootKey] = 'local'
        row.sources.push({ engine: rootKey, path: full, kind: 'local' })
      }
    }
  }

  scanRoot('canonical', canonicalDir)
  scanRoot('scoped', scopedDir)
  for (const e of skillEngines) {
    if (e.skillDir) scanRoot(e.id, e.skillDir)
  }

  // Detect same-name different-SKILL.md conflicts across real roots.
  // Note: independent identical local copies in two *different* engines (e.g. Claude & AGY)
  // are NOT duplicates — each engine only loads its own single copy.
  const frontmatterNames = new Map<string, SkillRow[]>()
  for (const row of byName.values()) {
    const distinctSkillMds: { engine: string; resolved: string }[] = []
    for (const src of row.sources) {
      if (src.kind === 'link') continue
      const md = join(src.path, 'SKILL.md')
      if (!existsSync(md)) continue
      const resolvedMd = (() => { try { return realpathSync(md) } catch { return md } })()
      if (distinctSkillMds.some(prev => prev.resolved === resolvedMd)) continue
      if (distinctSkillMds.some(prev => !filesEqual(prev.resolved, resolvedMd))) {
        row.hasConflict = true
      }
      distinctSkillMds.push({ engine: src.engine, resolved: resolvedMd })
    }
    row.enabledEngines = skillEngines.filter(eng => row.engines[eng.id] !== 'missing').map(eng => eng.id)
    row.scope = row.enabledEngines.length === skillEngines.length && row.inCanonical
      ? 'all'
      : row.enabledEngines.length === 1
        ? 'single'
        : row.enabledEngines.length > 1
          ? 'partial'
          : 'unassigned'
    const fmKey = String(row.displayName || row.name).trim().toLowerCase()
    if (fmKey) {
      const list = frontmatterNames.get(fmKey) || []
      list.push(row)
      frontmatterNames.set(fmKey, list)
    }
  }
  for (const group of frontmatterNames.values()) {
    if (group.length > 1) {
      for (const row of group) row.duplicateFrontmatterName = true
    }
  }

  const skills = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
  // Only flag real hygiene issues (conflicts, duplicate copies, or frontmatter collisions),
  // NOT skills intentionally scoped to a subset of engines.
  const needsSyncCount = skills.filter(s => s.hasConflict || s.hasDuplicate || s.duplicateFrontmatterName).length

  return {
    canonicalDir,
    scopedDir,
    skills,
    totalCount: skills.length,
    needsSyncCount,
    conflictCount: skills.filter(s => s.hasConflict).length,
    duplicateCount: skills.filter(s => s.hasDuplicate || s.duplicateFrontmatterName).length,
  }
}

export function parseComposedInstruction(raw: string) {
  const text = String(raw || '').replace(/\r\n/g, '\n')
  const startIdx = text.indexOf(SHARED_INSTRUCTION_START)
  const endIdx = text.indexOf(SHARED_INSTRUCTION_END)
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const sharedPart = text.slice(startIdx + SHARED_INSTRUCTION_START.length, endIdx).replace(/^\n+|\n+$/g, '')
    const before = text.slice(0, startIdx).trim()
    const after = text.slice(endIdx + SHARED_INSTRUCTION_END.length).trim()
    const specificPart = [before, after].filter(Boolean).join('\n\n')
    return { includeShared: true, sharedPart, specificPart }
  }
  return { includeShared: false, sharedPart: '', specificPart: text.trimEnd() }
}

export function composeInstructionFile(sharedContent: string, specificContent: string) {
  const shared = String(sharedContent || '').replace(/\r\n/g, '\n').trimEnd()
  const specific = String(specificContent || '').replace(/\r\n/g, '\n').trim()
  const block = `${SHARED_INSTRUCTION_START}\n${shared}\n${SHARED_INSTRUCTION_END}\n`
  return specific ? `${block}\n${specific}\n` : block
}

function linkInstruction(canonical: string, target: string) {
  try {
    symlinkSync(canonical, target)
    return 'linked'
  } catch (error) {
    if (!isWindowsPermissionError(error)) throw error
    // Mark even a shared-only file so later shared edits can safely update it.
    const content = composeInstructionFile(readFileSync(canonical, 'utf8'), '')
    writeFileSync(target, content, { flag: 'wx', mode: 0o644 })
    return 'composed'
  }
}

function scanGlobalInstructions(home: string, dshHome: string, extraEngines: readonly RegisteredAssetEngine[] = []) {
  const canonical = join(home, '.agents', 'AGENTS.md')
  const canonicalExists = existsSync(canonical)
  const canonicalText = canonicalExists ? (() => { try { return readFileSync(canonical, 'utf8').replace(/\r\n/g, '\n').trim() } catch { return '' } })() : ''
  const instEngines = resolveAssetEngines(home, dshHome, extraEngines).filter(e => e.instructionFile !== undefined)
  const items = instEngines.map(entry => {
    const engine = entry.id
    const path = entry.instructionFile!
    let overridePath
    let shadowedByOverride = false
    if (entry.instructionOverrideFile) {
      const candidate = join(dirname(path), entry.instructionOverrideFile)
      const ovStat = statSync(candidate, { throwIfNoEntry: false })
      if (ovStat?.isFile()) {
        const ovText = (() => { try { return readFileSync(candidate, 'utf8').trim() } catch { return '' } })()
        if (ovText) {
          overridePath = candidate
          shadowedByOverride = true
        }
      }
    }
    const extra = shadowedByOverride ? { overridePath, shadowedByOverride: true } : {}
    const ls = lstatSync(path, { throwIfNoEntry: false })
    if (!ls) {
      return { engine, label: entry.label, path, status: 'missing', includeShared: false, hasSpecific: false, outOfSync: false, bytes: 0, ...extra }
    }
    if (canonicalExists && ls.isSymbolicLink() && sameTarget(path, canonical)) {
      return { engine, label: entry.label, path, status: 'linked', includeShared: true, hasSpecific: false, outOfSync: false, bytes: statSync(path, { throwIfNoEntry: false })?.size ?? 0, ...extra }
    }
    const raw = (() => { try { return readFileSync(path, 'utf8') } catch { return '' } })()
    const parsed = parseComposedInstruction(raw)
    if (parsed.includeShared) {
      return {
        engine,
        label: entry.label,
        path,
        status: 'composed',
        includeShared: true,
        hasSpecific: Boolean(parsed.specificPart.trim()),
        outOfSync: parsed.sharedPart.trim() !== canonicalText,
        bytes: statSync(path, { throwIfNoEntry: false })?.size ?? 0,
        ...extra,
      }
    }
    const normalizedRaw = raw.replace(/\r\n/g, '\n').trim()
    return {
      engine,
      label: entry.label,
      path,
      status: 'custom',
      includeShared: false,
      hasSpecific: Boolean(normalizedRaw),
      matchesShared: Boolean(canonicalText && normalizedRaw === canonicalText),
      outOfSync: false,
      bytes: statSync(path, { throwIfNoEntry: false })?.size ?? 0,
      ...extra,
    }
  })
  return { canonical, canonicalExists, engines: instEngines.map(e => ({ id: e.id, label: e.label })), items }
}

/**
 * Pure read-only scan across isolated profiles, orphaned profile directories,
 * Skills, global instructions, and native MCP server inventories.
 */
export function scanSharedAssets({
  home = homedir(),
  dshHome = process.env.DSH_HOME || join(home, '.dsh'),
  store = join(dshHome, 'direct-chat'),
  profilesByEngine = {},
  extraEngines = [],
}: ScanOptions = {}) {
  const profileReports = []
  const orphanReports = []

  for (const engineId of HISTORY_ENGINES) {
    const knownList = Array.isArray(profilesByEngine[engineId]) ? profilesByEngine[engineId] : []
    const knownById = new Map(knownList.filter(p => p.kind === 'isolated').map(p => [p.id, p]))
    const seen = new Set<string>()

    for (const [profileId, profile] of knownById) {
      seen.add(profileId)
      const dir = join(store, 'profiles', engineId, profileId)
      const { engineId: id, ...state } = inspectIsolatedHistoryState(engineId, dir, home)
      profileReports.push({
        engineId: id,
        profileId,
        name: profile.name || profileId,
        ...state,
      })
    }

    const engDir = join(store, 'profiles', engineId)
    if (lstatSync(dirname(engDir), { throwIfNoEntry: false })?.isDirectory() &&
        lstatSync(engDir, { throwIfNoEntry: false })?.isDirectory()) {
      for (const ent of readdirSync(engDir, { withFileTypes: true })) {
        if (!ent.isDirectory() || seen.has(ent.name)) continue
        const dir = join(engDir, ent.name)
        let state, reason
        try {
          state = inspectIsolatedHistoryState(engineId, dir, home)
          if (!state.divergedFiles) reason = inspectOrphanContents(dir, orphanHistoryLinks(engineId, dir, home)).reason
        } catch { reason = 'inspection_failed' }
        const hasHistory = (state?.divergedFiles ?? 0) > 0
        const stats = dirStats(dir)
        orphanReports.push({
          engineId,
          profileId: ent.name,
          dir,
          hasHistory,
          classification: hasHistory ? 'has_history' : reason ? 'unverified' : 'cache_only',
          ...(reason && { cleanupReason: reason }),
          nonSymlinkFiles: stats.files,
          bytes: stats.bytes,
          ...state,
        })
      }
    }
  }

  const resolved = resolveAssetEngines(home, dshHome, extraEngines)
  const skills = scanSkillsMatrix(home, dshHome, extraEngines)
  const instructions = scanGlobalInstructions(home, dshHome, extraEngines)
  const nativeMcp: Record<string, { name: string; hasAuthHints: boolean }[]> = {
    agy: listNativeMcpServers('agy', home),
    claude: listNativeMcpServers('claude', home),
    codex: listNativeMcpServers('codex', home),
  }
  for (const entry of resolved) {
    if (Object.hasOwn(nativeMcp, entry.id) || !entry.mcpConfig) continue
    nativeMcp[entry.id] = entry.mcpConfig.format === 'toml'
      ? readTomlMcpInventory(entry.mcpConfig.file)
      : readJsonMcpInventory(entry.mcpConfig.file)
  }

  return {
    scannedAt: Date.now(),
    engines: resolved.map(e => ({
      id: e.id,
      label: e.label,
      hasSkills: Boolean(e.skillMode),
      canScopeSkills: e.canScopeSkills,
      hasInstructions: Boolean(e.instructionFile),
    })),
    profiles: profileReports,
    orphans: orphanReports,
    skills,
    instructions,
    nativeMcp,
    summary: {
      profilesNeedingMigration: profileReports.filter(p => p.needsMigration).length,
      orphansWithHistory: orphanReports.filter(o => o.hasHistory).length,
      orphansCacheOnly: orphanReports.filter(o => o.classification === 'cache_only').length,
      orphansUnverified: orphanReports.filter(o => o.classification === 'unverified').length,
      skillsNeedingSync: skills.needsSyncCount,
      skillConflicts: skills.conflictCount,
    },
  }
}

const historyMigrations = {
  agy: migrateAgySharedHistory,
  codex: migrateCodexSharedHistory,
  claude: migrateClaudeSharedHistory,
}
type HistoryMigration = ReturnType<(typeof historyMigrations)[HistoryEngine]>

/**
 * Explicit user-triggered migration for diverged isolated profiles and/or
 * orphaned directories containing unmigrated history. Each run has its own backup path.
 */
export function migrateProfileHistories({
  home = homedir(),
  dshHome = process.env.DSH_HOME || join(home, '.dsh'),
  store = join(dshHome, 'direct-chat'),
  profilesByEngine = {},
  engineIds = HISTORY_ENGINES,
  profileIds,
  includeOrphans = true,
  logger,
}: WriteOptions & { engineIds?: readonly HistoryEngine[]; profileIds?: string[]; includeOrphans?: boolean } = {}) {
  const tag = `manual-${migrationTag()}`
  const backupRoot = join(store, 'migration-backups', tag)
  const conflictRoot = join(store, 'migration-conflicts', tag)
  const scan = scanSharedAssets({ home, dshHome, store, profilesByEngine })
  const allowedEngines = new Set(engineIds)
  const allowedProfiles = Array.isArray(profileIds) && profileIds.length ? new Set(profileIds) : null
  const results: { engineId: HistoryEngine; profileId: string; isOrphan: boolean; result: HistoryMigration }[] = []
  const warnings: string[] = []
  const log = (msg: string) => { warnings.push(msg); logger?.(msg) }
  let migratedCount = 0

  const migrateOne = (engineId: HistoryEngine, profileId: string, isOrphan: boolean) => {
    const dir = join(store, 'profiles', engineId, profileId)
    const { nativeRoot, isoRoot, items } = inspectIsolatedHistoryState(engineId, dir, home)
    const paths = items.filter(item => item.status === 'diverged').flatMap(({ name, kind }) =>
      [nativeRoot, isoRoot].flatMap(root => (kind === 'sqlite' ? ['', '-wal', '-journal'] : ['']).map(suffix => join(root, name + suffix))))
    try { requireNoHistoryWriter(...paths) } catch {
      log(`Skipped ${engineId} history: close external writers and retry.`)
      return
    }
    const safeId = String(profileId).replace(/[^A-Za-z0-9._-]/g, '_')
    const opts = {
      backupDir: join(backupRoot, engineId, safeId),
      conflictDir: join(conflictRoot, engineId, safeId),
      logger: log,
    }
    const result = historyMigrations[engineId](nativeRoot, isoRoot, opts)
    results.push({ engineId, profileId, isOrphan, result })
    if (!inspectIsolatedHistoryState(engineId, dir, home).needsMigration) migratedCount++
    else log(`Incomplete ${engineId} history migration. Check remaining entries before retrying.`)
  }

  const runOne = (engineId: HistoryEngine, profileId: string, isOrphan: boolean) =>
    migrateItem(`${engineId} history for ${profileId}`, { logger: log }, () => migrateOne(engineId, profileId, isOrphan))

  for (const prof of scan.profiles) {
    if (!allowedEngines.has(prof.engineId)) continue
    if (allowedProfiles && !allowedProfiles.has(prof.profileId)) continue
    if (!prof.needsMigration) continue
    runOne(prof.engineId, prof.profileId, false)
  }

  if (includeOrphans) {
    for (const orphan of scan.orphans) {
      if (!allowedEngines.has(orphan.engineId)) continue
      if (allowedProfiles && !allowedProfiles.has(orphan.profileId)) continue
      if (!orphan.hasHistory) continue
      runOne(orphan.engineId, orphan.profileId, true)
    }
  }

  return {
    ok: warnings.length === 0,
    migratedCount,
    backupDir: existsSync(backupRoot) ? backupRoot : undefined,
    conflictDir: existsSync(conflictRoot) ? conflictRoot : undefined,
    results,
    warnings,
  }
}

/**
 * Only clean orphan profiles whose contents are positively identified as disposable.
 */
export function cleanCacheOnlyOrphans({
  home = homedir(),
  dshHome = process.env.DSH_HOME || join(home, '.dsh'),
  store = join(dshHome, 'direct-chat'),
  profilesByEngine = {},
  targets,
}: ScanOptions & { targets?: { engineId: string; profileId: string }[] } = {}) {
  const scan = scanSharedAssets({ home, dshHome, store, profilesByEngine })
  const filterSet = Array.isArray(targets)
    ? new Set(targets.map(t => `${t.engineId}:${t.profileId}`))
    : null
  const cleaned = []
  const skipped = []

  for (const orphan of scan.orphans) {
    const key = `${orphan.engineId}:${orphan.profileId}`
    if (filterSet && !filterSet.has(key)) continue
    const reason = orphan.hasHistory ? 'contains_unmigrated_history' : orphan.cleanupReason ||
      cleanVerifiedOrphan(orphan.dir, orphanHistoryLinks(orphan.engineId, orphan.dir, home))
    if (reason) {
      skipped.push({ engineId: orphan.engineId, profileId: orphan.profileId, reason })
      continue
    }
    cleaned.push({ engineId: orphan.engineId, profileId: orphan.profileId, freedBytes: orphan.bytes })
  }

  return { ok: true, cleaned, skipped }
}

function isWindowsPermissionError(error: unknown) {
  return process.platform === 'win32' && error !== null && typeof error === 'object' && 'code' in error && error.code === 'EPERM'
}

function linkOrCopyDir(target: string, linkPath: string, mode: LinkMode) {
  const ls = lstatSync(linkPath, { throwIfNoEntry: false })
  if (ls?.isSymbolicLink()) {
    if (existsSync(linkPath) && sameTarget(linkPath, target)) return 'linked'
    unlinkSync(linkPath)
  } else if (ls) {
    rmSync(linkPath, { recursive: true, force: true })
  }
  mkdirSync(join(linkPath, '..'), { recursive: true, mode: 0o700 })
  if (mode === 'copy') {
    cpSync(target, linkPath, { recursive: true, dereference: true })
    return 'copied'
  }
  try {
    symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : undefined)
    return 'linked'
  } catch (error) {
    if (isWindowsPermissionError(error)) {
      cpSync(target, linkPath, { recursive: true, dereference: true })
      return 'copied_fallback'
    }
    throw error
  }
}

/**
 * Explicit user-triggered cross-engine Skill unification into `~/.agents/skills/`.
 * Creates a timestamped backup before moving/linking, preserves `~/.codex/skills/.system/`,
 * and updates active non-isolated engine profiles as well.
 */
export function syncSharedSkills({
  home = homedir(),
  dshHome = process.env.DSH_HOME || join(home, '.dsh'),
  store = join(dshHome, 'direct-chat'),
  profilesByEngine = {},
  extraEngines = [],
  engines,
  mode = 'link',
  logger,
}: EngineOptions & { mode?: LinkMode } = {}) {
  const { canonical: canonicalDir } = canonicalSkillDirs(home)
  const skillEngines = resolveAssetEngines(home, dshHome, extraEngines).filter(e => e.skillMode !== undefined)
  const selected = new Set(engines ?? skillEngines.map(e => e.id))
  const tag = `skills-${migrationTag()}`
  const backupRoot = join(store, 'migration-backups', tag)
  const conflictRoot = join(store, 'migration-conflicts', tag)
  mkdirSync(backupRoot, { recursive: true, mode: 0o700 })
  mkdirSync(canonicalDir, { recursive: true, mode: 0o700 })

  // Expand any legacy whole-directory symlinks for dir-mode engines into real dirs with per-skill links.
  for (const e of skillEngines) {
    if (e.skillMode === 'dir' && e.skillDir) ensureRealSkillRoot(e.skillDir, canonicalDir, mode)
  }

  // 1. Back up canonical and every selected existing engine skill directory
  cpSync(canonicalDir, join(backupRoot, 'agents-skills'), { recursive: true, dereference: false })
  for (const e of skillEngines) {
    if (selected.has(e.id) && e.skillDir && existsSync(e.skillDir)) {
      cpSync(e.skillDir, join(backupRoot, `${e.id}-skills`), { recursive: true, dereference: false })
    }
  }

  // 2. Consolidate local skills from selected engines into ~/.agents/skills/
  const consolidated = []
  const conflicts: { name: string; from: string; archived: string }[] = []
  for (const e of skillEngines) {
    if (!selected.has(e.id)) continue
    const dir = e.skillDir
    if (!dir || !existsSync(dir) || sameTarget(dir, canonicalDir)) continue
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name.startsWith('.')) continue
      const src = join(dir, ent.name)
      const dst = join(canonicalDir, ent.name)
      const targetStat = statSync(src, { throwIfNoEntry: false })
      if (!targetStat?.isDirectory()) continue
      if (existsSync(dst) && sameTarget(src, dst)) continue
      if (!existsSync(dst)) {
        cpSync(src, dst, { recursive: true, dereference: true })
        consolidated.push({ name: ent.name, from: e.id })
      } else {
        // Conflict check on SKILL.md
        const srcMd = join(src, 'SKILL.md')
        const dstMd = join(dst, 'SKILL.md')
        if (existsSync(srcMd) && existsSync(dstMd) && !filesEqual(srcMd, dstMd)) {
          const archived = join(conflictRoot, e.id, ent.name)
          mkdirSync(archived, { recursive: true, mode: 0o700 })
          cpSync(src, archived, { recursive: true, dereference: true })
          conflicts.push({ name: ent.name, from: e.id, archived })
        }
      }
    }
  }

  const allSkills = readdirSync(canonicalDir, { withFileTypes: true })
    .filter(e => !e.name.startsWith('.') && statSync(join(canonicalDir, e.name), { throwIfNoEntry: false })?.isDirectory())
    .map(e => e.name)
    .sort()

  // 3. Project canonical skills to each selected engine without creating duplicates
  type Projection = ReturnType<typeof linkOrCopyDir>
  const engineStatus: Record<string, 'native_root' | Projection> = {}
  const pruneNativeRootDuplicates = (eng: string, rootDir: string) => {
    if (!existsSync(rootDir)) return
    const archivedConflicts = new Set(conflicts.filter(c => c.from === eng).map(c => c.name))
    for (const ent of readdirSync(rootDir, { withFileTypes: true })) {
      if (ent.name.startsWith('.')) continue
      const p = join(rootDir, ent.name)
      const ls = lstatSync(p, { throwIfNoEntry: false })
      if (!ls) continue
      if (ls.isSymbolicLink()) {
        if (!existsSync(p) || sameTarget(p, join(canonicalDir, ent.name))) unlinkSync(p)
        continue
      }
      if (!ls.isDirectory()) continue
      const canMd = join(canonicalDir, ent.name, 'SKILL.md')
      const dupMd = join(p, 'SKILL.md')
      const identical = existsSync(dupMd) && existsSync(canMd) && filesEqual(dupMd, canMd)
      if (identical || archivedConflicts.has(ent.name)) {
        rmSync(p, { recursive: true, force: true })
      }
    }
  }

  for (const e of skillEngines) {
    if (!selected.has(e.id)) continue
    if (e.skillMode === 'native-agents') {
      if (e.skillDir) pruneNativeRootDuplicates(e.id, e.skillDir)
      engineStatus[e.id] = 'native_root'
      continue
    }
    const engDir = e.skillDir
    if (!engDir) continue
    mkdirSync(engDir, { recursive: true, mode: 0o700 })
    let status: Projection = 'linked'
    for (const name of allSkills) {
      const res = linkOrCopyDir(join(canonicalDir, name), join(engDir, name), mode)
      if (res !== 'linked') status = res
    }
    // Remove broken symlinks in this engine's skill directory
    for (const ent of readdirSync(engDir, { withFileTypes: true })) {
      if (ent.name.startsWith('.')) continue
      const p = join(engDir, ent.name)
      const ls = lstatSync(p, { throwIfNoEntry: false })
      if (ls?.isSymbolicLink() && !existsSync(p)) unlinkSync(p)
    }
    engineStatus[e.id] = status
  }

  // 4. Refresh portable asset links into active non-isolated engine profiles
  refreshIsolatedPortableLinks({ home, store, profilesByEngine, engines: [...selected], conflictDir: conflictRoot, logger })

  return {
    ok: true,
    backupDir: backupRoot,
    conflictDir: conflicts.length ? conflictRoot : undefined,
    totalSkills: allSkills.length,
    consolidated,
    conflicts,
    engineStatus,
  }
}

function skillSource(row: SkillRow, sourceEngine: string | undefined, operation: 'read' | 'save') {
  const sources = row.sources.filter(source => source.kind !== 'link')
  const selected = sources.find(source => source.engine === sourceEngine)
  if (!selected && (sourceEngine !== undefined || (operation === 'save' && row.hasConflict))) {
    throw Object.assign(new Error(`Select a current source for skill "${row.name}"`), { status: 409 })
  }
  // The scan visits the canonical pool, scoped pool, then engine directories.
  const chosen = selected ?? sources[0]
  if (!chosen) throw Object.assign(new Error(`Skill "${row.name}" has no readable files`), { status: 404 })
  return { chosen, sources }
}

/** Read a skill's `SKILL.md` content and all its discovered source locations. */
const MAX_SKILL_CONTENT_BYTES = 1024 * 1024

export function readSkillContent({
  home = homedir(),
  dshHome = process.env.DSH_HOME || join(home, '.dsh'),
  extraEngines = [],
  name,
  sourceEngine,
}: Homes & { name?: string; sourceEngine?: string } = {}) {
  const safeName = validateSkillName(name)
  const matrix = scanSkillsMatrix(home, dshHome, extraEngines)
  const row = matrix.skills.find(s => s.name === safeName)
  if (!row) throw Object.assign(new Error(`Skill "${safeName}" was not found`), { status: 404 })

  const { chosen, sources } = skillSource(row, sourceEngine, 'read')

  const mdPath = join(chosen.path, 'SKILL.md')
  let content = ''
  if (existsSync(mdPath)) {
    const stat = statSync(mdPath)
    if (stat.size > MAX_SKILL_CONTENT_BYTES) {
      throw Object.assign(new Error(`Skill "${safeName}" content exceeds the size limit`), { status: 413 })
    }
    content = readFileSync(mdPath, 'utf8')
  }
  return {
    name: row.name,
    displayName: row.displayName,
    description: row.description,
    content,
    path: mdPath,
    sourceEngine: chosen.engine,
    enabledEngines: row.enabledEngines,
    scope: row.scope,
    hasConflict: row.hasConflict,
    hasDuplicate: row.hasDuplicate,
    duplicateEngines: row.duplicateEngines,
    duplicateFrontmatterName: row.duplicateFrontmatterName,
    sources: sources.map(s => ({ engine: s.engine, path: join(s.path, 'SKILL.md'), kind: s.kind })),
  }
}

function materializeSkill(source: string, destination: string, content: unknown, replace: boolean) {
  const id = randomUUID()
  const stage = join(dirname(destination), `.skill-stage-${id}`)
  const previous = join(dirname(destination), `.skill-previous-${id}`)
  mkdirSync(dirname(destination), {recursive:true, mode:0o700})
  try {
    cpSync(source, stage, {recursive:true, dereference:true})
    const markdown = join(stage, 'SKILL.md')
    if (typeof content === 'string') writeFileSync(markdown, content, {mode:0o644})
    if (!statSync(markdown, {throwIfNoEntry:false})?.isFile()) {
      throw Object.assign(new Error(`Missing SKILL.md in "${basename(destination)}"`), {status:400})
    }
    if (replace) renameSync(destination, previous)
    try {
      renameSync(stage, destination)
    } catch (error) {
      if (replace) renameSync(previous, destination)
      throw error
    }
    if (replace) rmSync(previous, {recursive:true, force:true})
  } finally {
    rmSync(stage, {recursive:true, force:true})
  }
}

/**
 * Create, edit, resolve conflicts, or change the active engine scope (0–4 engines) of a single skill.
 * - 4 engines: `~/.agents/skills/<name>` (shared canonical pool; DSH & Codex native, Claude & AGY symlinked)
 * - 1 engine: `<engineDir>/<name>` (engine-exclusive real directory)
 * - 2–3 engines: `~/.agents/skills-scoped/<name>` (symlinked only into selected engines)
 * - 0 engines: `~/.agents/skills-scoped/<name>` (unassigned pool; no engine loads it, file preserved safely)
 * Guarantees at most ONE copy is visible to each selected engine and ZERO copies to unselected engines.
 */
export function saveSkill({
  home = homedir(),
  dshHome = process.env.DSH_HOME || join(home, '.dsh'),
  store = join(dshHome, 'direct-chat'),
  profilesByEngine = {},
  extraEngines = [],
  name,
  content,
  engines,
  isNew = false,
  sourceEngine,
  mode = 'link',
  logger,
}: SaveSkillOptions = {}) {
  const safeName = validateSkillName(name)
  const { canonical: canonicalDir, scoped: scopedDir } = canonicalSkillDirs(home)
  const skillEngines = resolveAssetEngines(home, dshHome, extraEngines).filter(e => e.skillMode !== undefined)
  const byId = new Map(skillEngines.map(e => [e.id, e]))
  const requested: readonly unknown[] = Array.isArray(engines) ? engines : skillEngines.map(e => e.id)
  const targetEngines = [...new Set(requested.filter((id): id is string => typeof id === 'string' && byId.has(id)))]

  const matrix = scanSkillsMatrix(home, dshHome, extraEngines)
  const existing = matrix.skills.find(s => s.name === safeName)
  if (isNew && existing) {
    throw Object.assign(new Error(`A skill named "${safeName}" already exists`), { status: 409 })
  }
  if (!isNew && !existing) {
    throw Object.assign(new Error(`Skill "${safeName}" was not found`), { status: 404 })
  }
  if (isNew && typeof content !== 'string') {
    throw Object.assign(new Error('Skill content is required'), { status: 400 })
  }

  // Prevent frontmatter `name:` collision with a differently-named folder when creating/saving content
  if (typeof content === 'string') {
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content)
    const fmName = fm?.[1] ? /^name:\s*(.+)$/m.exec(fm[1])?.[1]?.trim().replace(/^['"]|['"]$/g, '') : ''
    if (fmName) {
      const collision = matrix.skills.find(s => s.name !== safeName && String(s.displayName || s.name).trim().toLowerCase() === fmName.toLowerCase())
      if (collision && isNew) {
        throw Object.assign(new Error(`Another skill ("${collision.name}") already uses the name "${fmName}"`), { status: 409 })
      }
    }
  }

  let destDir: string
  if (targetEngines.length === skillEngines.length) {
    destDir = join(canonicalDir, safeName)
  } else if (targetEngines.length === 1) {
    const only = byId.get(targetEngines[0])!
    if (!only.skillDir) {
      throw Object.assign(new Error(`Engine "${only.id}" uses ~/.agents/skills natively and cannot hold isolated per-engine skills`), { status: 400 })
    }
    destDir = join(only.skillDir, safeName)
  } else if (targetEngines.length > 1) {
    for (const id of targetEngines) {
      if (!byId.get(id)?.skillDir) {
        throw Object.assign(new Error(`Engine "${id}" uses ~/.agents/skills natively and cannot hold isolated per-engine skills`), { status: 400 })
      }
    }
    destDir = join(scopedDir, safeName)
  } else {
    destDir = join(scopedDir, safeName)
  }

  const source = existing && skillSource(existing, sourceEngine, 'save')
  const realSources = source?.sources ?? []
  const primarySource = source?.chosen.path

  for (const e of skillEngines) {
    if (e.skillMode === 'dir' && e.skillDir) ensureRealSkillRoot(e.skillDir, canonicalDir, mode)
  }

  // Back up displaced real copies before mutating anything
  const tag = `skill-${safeName}-${migrationTag()}`
  const backupRoot = join(store, 'migration-backups', tag)
  let backedUp = false
  const backupOnce = (label: string, dirPath: string) => {
    if (!existsSync(dirPath)) return
    const ls = lstatSync(dirPath, { throwIfNoEntry: false })
    if (!ls || ls.isSymbolicLink()) return
    const dst = join(backupRoot, label)
    mkdirSync(dst, { recursive: true, mode: 0o700 })
    cpSync(dirPath, dst, { recursive: true, dereference: true })
    backedUp = true
  }

  const destLs = lstatSync(destDir, { throwIfNoEntry: false })
  // A link to the source still needs its own full copy when becoming the only owner.
  const moving = primarySource && (destLs?.isSymbolicLink() || !sameTarget(primarySource, destDir))
  // Equal SKILL.md files say nothing about bundled scripts or references.
  if (moving || realSources.some(src => !sameTarget(src.path, destDir))) {
    for (const src of realSources) {
      backupOnce(src.engine, src.path)
    }
  }

  if (primarySource && moving) {
    materializeSkill(primarySource, destDir, content, !!destLs)
  } else {
    if (destLs?.isSymbolicLink()) unlinkSync(destDir)
    mkdirSync(destDir, { recursive: true, mode: 0o700 })
    if (typeof content === 'string') writeFileSync(join(destDir, 'SKILL.md'), content, {mode:0o644})
  }

  if (!existsSync(join(destDir, 'SKILL.md'))) {
    throw Object.assign(new Error(`Missing SKILL.md in "${safeName}"`), { status: 400 })
  }

  // Reconcile canonical, scoped, and all engine roots so every selected engine sees 1 copy and unselected engines see 0.
  const removeIfNotDest = (entryPath: string) => {
    const ls = lstatSync(entryPath, { throwIfNoEntry: false })
    if (!ls) return
    if (entryPath === destDir) return
    if (ls.isSymbolicLink()) {
      unlinkSync(entryPath)
      return
    }
    if (sameTarget(entryPath, destDir)) return
    rmSync(entryPath, { recursive: true, force: true })
  }

  const canonicalEntry = join(canonicalDir, safeName)
  const scopedEntry = join(scopedDir, safeName)
  if (destDir !== canonicalEntry) removeIfNotDest(canonicalEntry)
  if (destDir !== scopedEntry) removeIfNotDest(scopedEntry)

  const targetSet = new Set(targetEngines)
  for (const e of skillEngines) {
    if (!e.skillDir) continue
    const entryPath = join(e.skillDir, safeName)
    if (entryPath === destDir) continue
    if (!targetSet.has(e.id)) {
      removeIfNotDest(entryPath)
      continue
    }
    // Selected engine:
    if (destDir === canonicalEntry && e.skillMode === 'native-agents') {
      removeIfNotDest(entryPath)
    } else {
      linkOrCopyDir(destDir, entryPath, mode)
    }
  }

  refreshIsolatedPortableLinks({ home, store, profilesByEngine, engines: HISTORY_ENGINES, logger })

  return {
    ok: true,
    name: safeName,
    path: join(destDir, 'SKILL.md'),
    enabledEngines: targetEngines,
    backupDir: backedUp ? backupRoot : undefined,
  }
}

/**
 * Delete a skill across all roots after creating a timestamped backup.
 * Never touches dotfiles or `~/.codex/skills/.system/`.
 */
export function deleteSkill({
  home = homedir(),
  dshHome = process.env.DSH_HOME || join(home, '.dsh'),
  store = join(dshHome, 'direct-chat'),
  extraEngines = [],
  name,
}: Storage & { name?: unknown } = {}) {
  const safeName = validateSkillName(name)
  const { canonical: canonicalDir, scoped: scopedDir } = canonicalSkillDirs(home)
  const skillEngines = resolveAssetEngines(home, dshHome, extraEngines).filter(e => e.skillMode !== undefined)
  for (const e of skillEngines) {
    if (e.skillMode === 'dir' && e.skillDir) ensureRealSkillRoot(e.skillDir, canonicalDir)
  }

  const tag = `delete-skill-${safeName}-${migrationTag()}`
  const backupRoot = join(store, 'migration-backups', tag)
  const removedPaths = []
  let backedUp = false

  const rootEntries: [string, string][] = [
    ['canonical', canonicalDir],
    ['scoped', scopedDir],
    ...skillEngines.filter((e): e is ResolvedAssetEngine & { skillDir: string } => Boolean(e.skillDir)).map(e => [e.id, e.skillDir] as [string, string]),
  ]
  for (const [key, rootDir] of rootEntries) {
    const entryPath = join(rootDir, safeName)
    const ls = lstatSync(entryPath, { throwIfNoEntry: false })
    if (!ls) continue
    if (!ls.isSymbolicLink() && ls.isDirectory()) {
      const dst = join(backupRoot, key)
      mkdirSync(dst, { recursive: true, mode: 0o700 })
      cpSync(entryPath, dst, { recursive: true, dereference: true })
      backedUp = true
    }
    if (ls.isSymbolicLink()) unlinkSync(entryPath)
    else rmSync(entryPath, { recursive: true, force: true })
    removedPaths.push(entryPath)
  }

  if (!removedPaths.length) {
    throw Object.assign(new Error(`Skill "${safeName}" was not found`), { status: 404 })
  }

  return {
    ok: true,
    name: safeName,
    removedPaths,
    backupDir: backedUp ? backupRoot : undefined,
  }
}

/**
 * Read shared `~/.agents/AGENTS.md` and all four engines' global instructions
 * (parsed into `includeShared` + `specificContent` for online editing).
 */
export function readGlobalInstructions({
  home = homedir(),
  dshHome = process.env.DSH_HOME || join(home, '.dsh'),
  extraEngines = [],
}: Homes = {}) {
  const canonicalPath = join(home, '.agents', 'AGENTS.md')
  const canonicalExists = existsSync(canonicalPath)
  const canonicalContent = canonicalExists ? readFileSync(canonicalPath, 'utf8') : ''
  const scanned = scanGlobalInstructions(home, dshHome, extraEngines)
  const items = scanned.items.map(item => {
    if (item.status === 'missing') {
      return { ...item, specificContent: '', rawContent: '' }
    }
    if (item.status === 'linked') {
      return { ...item, specificContent: '', rawContent: canonicalContent }
    }
    const rawContent = existsSync(item.path) ? readFileSync(item.path, 'utf8') : ''
    const parsed = parseComposedInstruction(rawContent)
    return {
      ...item,
      specificContent: parsed.specificPart,
      rawContent,
    }
  })
  return {
    canonicalPath,
    canonicalExists,
    canonicalContent,
    engines: scanned.engines,
    items,
  }
}

function writeFileAtomic(filePath: string, content: string) {
  const tempPath = join(dirname(filePath), `.${basename(filePath)}.${randomUUID()}.tmp`)
  let fd: number | undefined
  try {
    fd = openSync(tempPath, 'wx', 0o644)
    writeFileSync(fd, content)
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(tempPath, filePath)
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd) } catch {}
    }
    try { unlinkSync(tempPath) } catch {}
    throw error
  }
}

function ensureCanonicalInstruction(filePath: string) {
  const ls = lstatSync(filePath, { throwIfNoEntry: false })
  if (ls && !ls.isSymbolicLink()) return
  if (ls?.isSymbolicLink()) unlinkSync(filePath)
  writeFileAtomic(filePath, '# Global Agent Instructions\n\n')
}

/**
 * Save the shared `~/.agents/AGENTS.md` and propagate it to every engine file that
 * embeds the shared block (`status === 'composed'`), preserving each engine's specific rules.
 */
export function saveSharedInstruction({
  home = homedir(),
  dshHome = process.env.DSH_HOME || join(home, '.dsh'),
  store = join(dshHome, 'direct-chat'),
  profilesByEngine = {},
  extraEngines = [],
  content,
  logger,
}: WriteOptions & { content?: unknown } = {}) {
  if (typeof content !== 'string') {
    throw Object.assign(new Error('Shared instruction content must be a string'), { status: 400 })
  }
  const canonicalPath = join(home, '.agents', 'AGENTS.md')
  mkdirSync(join(home, '.agents'), { recursive: true, mode: 0o700 })
  const normalized = content.endsWith('\n') || content === '' ? content : content + '\n'

  // Collect composed engine files before mutating shared instructions.
  const instEngines = resolveAssetEngines(home, dshHome, extraEngines).filter(e => e.instructionFile !== undefined)
  const composed: { engine: string; targetPath: string; next: string }[] = []
  for (const entry of instEngines) {
    const targetPath = entry.instructionFile!
    const ls = lstatSync(targetPath, { throwIfNoEntry: false })
    if (!ls || ls.isSymbolicLink()) continue
    const raw = readFileSync(targetPath, 'utf8')
    const parsed = parseComposedInstruction(raw)
    if (!parsed.includeShared) continue
    composed.push({ engine: entry.id, targetPath, next: composeInstructionFile(normalized, parsed.specificPart) })
  }

  const canonicalLink = lstatSync(canonicalPath, { throwIfNoEntry: false })
  const backupRoot = join(store, 'migration-backups', `instruction-shared-${migrationTag()}`)
  let backupDir: string | undefined
  const backupFile = (label: string, filePath: string, ls: { isFile(): boolean; isSymbolicLink(): boolean } | undefined) => {
    if (!ls || ls.isSymbolicLink() || !ls.isFile()) return
    const dir = join(backupRoot, label)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    copyFileSync(filePath, join(dir, basename(filePath)))
    backupDir = backupRoot
  }
  backupFile('shared', canonicalPath, canonicalLink)
  for (const item of composed) {
    backupFile(join('engines', item.engine), item.targetPath, lstatSync(item.targetPath, { throwIfNoEntry: false }))
  }

  if (canonicalLink?.isSymbolicLink()) unlinkSync(canonicalPath)
  writeFileAtomic(canonicalPath, normalized)
  for (const item of composed) writeFileAtomic(item.targetPath, item.next)
  const updatedEngines = composed.map(item => item.engine)

  refreshIsolatedPortableLinks({ home, store, profilesByEngine, engines: HISTORY_ENGINES, logger })
  return { ok: true, canonicalPath, updatedEngines, backupDir }
}

/**
 * Save one engine's global instruction configuration (`includeShared` + `specificContent`).
 * Safely unlinks symlinks before writing so `~/.agents/AGENTS.md` is never mutated by accident,
 * and backs up replaced real files automatically.
 */
export function saveEngineInstruction({
  home = homedir(),
  dshHome = process.env.DSH_HOME || join(home, '.dsh'),
  store = join(dshHome, 'direct-chat'),
  profilesByEngine = {},
  extraEngines = [],
  engine,
  includeShared = false,
  specificContent = '',
  logger,
}: WriteOptions & { engine?: unknown; includeShared?: boolean; specificContent?: string } = {}) {
  const instEngines = resolveAssetEngines(home, dshHome, extraEngines).filter(e => e.instructionFile !== undefined)
  const entry = typeof engine === 'string' ? instEngines.find(e => e.id === engine) : undefined
  if (!entry) {
    throw Object.assign(new Error(`Unknown engine "${engine}"`), { status: 400 })
  }
  const canonicalPath = join(home, '.agents', 'AGENTS.md')
  const targetPath = entry.instructionFile!
  const specific = String(specificContent || '').replace(/\r\n/g, '\n').trim()

  const tag = `instruction-${entry.id}-${migrationTag()}`
  const backupRoot = join(store, 'migration-backups', tag)
  let backupDir
  const ls = lstatSync(targetPath, { throwIfNoEntry: false })
  if (ls && !ls.isSymbolicLink() && ls.isFile()) {
    mkdirSync(backupRoot, { recursive: true, mode: 0o700 })
    copyFileSync(targetPath, join(backupRoot, basename(targetPath)))
    backupDir = backupRoot
  }

  mkdirSync(join(targetPath, '..'), { recursive: true, mode: 0o700 })

  let status
  if (includeShared && !specific) {
    mkdirSync(join(home, '.agents'), { recursive: true, mode: 0o700 })
    ensureCanonicalInstruction(canonicalPath)
    if (ls?.isSymbolicLink() && sameTarget(targetPath, canonicalPath)) {
      status = 'linked'
    } else {
      if (ls) unlinkSync(targetPath)
      status = linkInstruction(canonicalPath, targetPath)
    }
  } else if (includeShared && specific) {
    mkdirSync(join(home, '.agents'), { recursive: true, mode: 0o700 })
    ensureCanonicalInstruction(canonicalPath)
    const sharedText = readFileSync(canonicalPath, 'utf8')
    if (ls?.isSymbolicLink()) unlinkSync(targetPath)
    writeFileAtomic(targetPath, composeInstructionFile(sharedText, specific))
    status = 'composed'
  } else if (!includeShared && specific) {
    if (ls?.isSymbolicLink()) unlinkSync(targetPath)
    writeFileAtomic(targetPath, specific + '\n')
    status = 'custom'
  } else {
    if (ls) unlinkSync(targetPath)
    status = 'missing'
  }

  if (isHistoryEngine(entry.id)) {
    refreshIsolatedPortableLinks({ home, store, profilesByEngine, engines: [entry.id], logger })
  }
  return { ok: true, engine: entry.id, path: targetPath, status, backupDir }
}

/**
 * Link unset global instruction paths to `~/.agents/AGENTS.md`.
 * Never overwrites existing custom files.
 */
export function linkGlobalInstructions({
  home = homedir(),
  dshHome = process.env.DSH_HOME || join(home, '.dsh'),
  store = join(dshHome, 'direct-chat'),
  profilesByEngine = {},
  extraEngines = [],
  engines,
  logger,
}: EngineOptions = {}) {
  const instEngines = resolveAssetEngines(home, dshHome, extraEngines).filter(e => e.instructionFile !== undefined)
  const selected = new Set(engines ?? instEngines.map(e => e.id))
  const canonical = join(home, '.agents', 'AGENTS.md')
  mkdirSync(join(home, '.agents'), { recursive: true, mode: 0o700 })
  ensureCanonicalInstruction(canonical)

  const results: Record<string, 'linked' | 'skipped_custom' | 'created' | 'composed'> = {}
  for (const entry of instEngines) {
    if (!selected.has(entry.id)) continue
    const targetPath = entry.instructionFile!
    const ls = lstatSync(targetPath, { throwIfNoEntry: false })
    if (ls?.isSymbolicLink() && sameTarget(targetPath, canonical)) {
      results[entry.id] = 'linked'
      continue
    }
    if (ls) {
      results[entry.id] = 'skipped_custom'
      continue
    }
    mkdirSync(join(targetPath, '..'), { recursive: true, mode: 0o700 })
    results[entry.id] = linkInstruction(canonical, targetPath) === 'linked' ? 'created' : 'composed'
  }

  refreshIsolatedPortableLinks({ home, store, profilesByEngine, engines: [...selected].filter(isHistoryEngine), logger })
  return { ok: true, canonical, results }
}
