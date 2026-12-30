import { accessSync, constants, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { installAgySkills, skillConflict } from '../engines/agy/skill-install.mjs'
import { recoverAgyConfigurations, prepareAgyRecovery } from '../engines/agy/config-recovery.mjs'

interface AgyConfigDirectoryOptions {
  parent: string
  nativeGemini: string
  accountDataDirectory: string
  skills: ({ name?: unknown; path?: unknown } | null | undefined)[]
  mcpServers: unknown
  instructionHome?: string
  nativeLayout?: boolean
  signal?: AbortSignal
}

const requiredPolicyFiles = ['config.json', 'GEMINI.md'] as const
const optionalPolicyFiles = ['hooks.json'] as const
const policyFiles = [...requiredPolicyFiles, ...optionalPolicyFiles]
const knownConfigEntries = new Set([...policyFiles, 'skills', 'mcp_config.json'])
const nativeRootDirs = new Set(['antigravity-cli', 'antigravity', 'config', 'skills', 'tmp'])
const dshSessionDir = /^dsh-[A-Za-z0-9_-]+$/
const absolutePath = (value: unknown): value is string => typeof value === 'string' && isAbsolute(value) && !value.includes('\0')
const plainObject = (value: unknown) => value && [Object.prototype, null].includes(Object.getPrototypeOf(value))

function conflict(message: string) {
  return Object.assign(new Error(message), { status: 409, code: 'agy_config_unavailable' })
}

function isDefaultCliProjectFile(filePath: string) {
  try {
    const info = lstatSync(filePath)
    if (!info.isFile() || info.nlink !== 1 || info.size > 4096) return false
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'))
    if (!plainObject(parsed)) return false
    const record = parsed as Record<string, unknown>
    if (Object.keys(record).some(key => !['id', 'name', 'projectResources'].includes(key))) return false
    if (typeof record.id !== 'string' || typeof record.name !== 'string') return false
    if (Object.hasOwn(record, 'projectResources')) {
      if (!plainObject(record.projectResources) || Object.keys(record.projectResources as Record<string, unknown>).length !== 0) {
        return false
      }
    }
    return true
  } catch {
    return false
  }
}

function isPlainRegularFile(filePath: string) {
  const info = lstatSync(filePath)
  return info.isFile() && info.nlink === 1
}

function supportedProjectEntries(projectsDir: string, nativeLayout: boolean) {
  if (!lstatSync(projectsDir).isDirectory()) return false
  const entries = readdirSync(projectsDir)
  if (!nativeLayout) {
    return entries.length === 0 || (entries.length === 1 && entries[0] === 'default-cli-project.json' && isDefaultCliProjectFile(join(projectsDir, entries[0])))
  }
  return entries.every(name => name.endsWith('.json') && isPlainRegularFile(join(projectsDir, name)))
}

function supportedRootEntry(nativeGemini: string, name: string, nativeLayout: boolean) {
  if (!nativeLayout) return ['antigravity-cli', 'config', 'skills'].includes(name)
  const path = join(nativeGemini, name)
  if (name === 'settings.json') return isPlainRegularFile(path)
  if (name === '.env') return isPlainRegularFile(path) && lstatSync(path).size === 0
  if (nativeRootDirs.has(name) || dshSessionDir.test(name)) return lstatSync(path).isDirectory()
  return false
}

// Native ACP creates these empty placeholders even without any project configuration.
function supportedEntry(config: string, name: string, nativeLayout: boolean) {
  if (knownConfigEntries.has(name)) return true
  const path = join(config, name)
  if (name === 'plugins') return lstatSync(path).isDirectory() && readdirSync(path).length === 0
  if (name === 'projects') return supportedProjectEntries(path, nativeLayout)
  if (name !== '.migrated') return false
  const info = lstatSync(path)
  return info.isFile() && info.nlink === 1 && info.size === 0
}

// Do not advertise a lease that would drop other native customizations or policy.
export function assertAgyConfigLayout(nativeGemini: string, instructionHome?: string, { nativeLayout = false }: { nativeLayout?: boolean } = {}) {
  const config = join(nativeGemini, 'config')
  try {
    if (!lstatSync(config).isDirectory() || readdirSync(config).some(name => !supportedEntry(config, name, nativeLayout)) ||
        readdirSync(nativeGemini).some(name => !supportedRootEntry(nativeGemini, name, nativeLayout))) throw Error()
    for (const name of requiredPolicyFiles) requiredPolicy(join(config, name), name, instructionHome, false)
    for (const name of optionalPolicyFiles) requiredPolicy(join(config, name), name, instructionHome, true)
  } catch { throw conflict('Named AGY configurations require a supported native configuration layout with readable policy files') }
}

function within(root: string, path: string) {
  const delta = relative(root, path)
  return delta !== '..' && !delta.startsWith(`..${sep}`) && !isAbsolute(delta)
}

function serializeMcp(mcpServers: unknown) {
  if (!plainObject(mcpServers) || Object.values(mcpServers as Record<string, unknown>).some(value => !plainObject(value))) {
    throw conflict('Invalid AGY MCP selection')
  }
  try {
    return JSON.stringify({ mcpServers }, (_key, value: unknown) => {
      if (value === null || typeof value === 'string' || typeof value === 'boolean' ||
          Number.isFinite(value) || Array.isArray(value) || plainObject(value)) return value
      throw new Error('Not JSON data')
    })
  } catch {
    throw conflict('AGY MCP definitions must be JSON data')
  }
}

function requiredPolicy(source: string, name: string, instructionHome?: string, optional = false) {
  try {
    const info=lstatSync(source, { throwIfNoEntry: false })
    if (!info) {
      if (optional) return false
      throw Error()
    }
    if (!info.isFile()) {
      if (!info.isSymbolicLink() || name!=='GEMINI.md' || !absolutePath(instructionHome)) throw Error()
      const home=realpathSync(instructionHome), target=realpathSync(source)
      if (![join(home,'.gemini','config','GEMINI.md'),join(home,'.agents','AGENTS.md')].includes(target) || !statSync(target).isFile()) throw Error()
    }
    accessSync(source, constants.R_OK)
    return true
  } catch {
    throw conflict(`Named AGY configurations require a readable native config/${name} regular file`)
  }
}

// The caller owns the parent and keeps native policy paths present until AGY exits.
// An absent policy cannot be omitted (later additions would be invisible) or linked.
export async function prepareAgyConfigDirectory({ parent, nativeGemini, accountDataDirectory, skills, mcpServers, instructionHome, nativeLayout = false, signal }: AgyConfigDirectoryOptions) {
  signal?.throwIfAborted()
  if (process.platform !== 'linux') throw conflict('Named AGY configurations require Linux')
  if (![parent, nativeGemini, accountDataDirectory].every(absolutePath)) {
    throw conflict('Expected absolute AGY configuration and account directories')
  }
  const [leaseParent, nativeRoot, accountRoot] = await Promise.all(
    [parent, nativeGemini, accountDataDirectory].map(path => realpath(path)),
  )
  for (const path of [leaseParent, nativeRoot, accountRoot]) {
    if (!(await stat(path)).isDirectory()) throw conflict('Expected existing AGY directories')
  }
  const nativeConfig = join(nativeRoot, 'config')
  if (!(await lstat(nativeConfig).catch(() => undefined))?.isDirectory()) {
    throw conflict('Named AGY configurations require a native config directory')
  }
  if (within(nativeRoot, leaseParent) || within(accountRoot, leaseParent) || within(accountRoot, nativeConfig)) {
    throw conflict('AGY lease storage and native policy must be outside account data')
  }
  const mcp = serializeMcp(mcpServers)
  if (!Array.isArray(skills)) throw conflict('Invalid AGY skill selection')
  const names = new Set<string>()
  const selected: [name: string, source: string][] = []
  for (const skill of skills) {
    signal?.throwIfAborted()
    const { name, path } = skill ?? {}
    if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,79}$/i.test(name) ||
        names.has(name.toLowerCase()) || !absolutePath(path)) throw conflict('Invalid AGY skill selection')
    names.add(name.toLowerCase())
    const source = await realpath(path).catch(() => { throw skillConflict('missing or inaccessible skill directory') })
    if ([leaseParent, nativeRoot, accountRoot].some(root => within(root, source) || within(source, root))) {
      throw skillConflict('expected a skill directory separate from account, policy and temporary data')
    }
    const doc = await lstat(join(source, 'SKILL.md')).catch(() => undefined)
    if (!doc?.isFile() || doc.nlink !== 1) throw skillConflict('expected a regular SKILL.md file')
    selected.push([name, source])
  }
  for (const name of requiredPolicyFiles) requiredPolicy(join(nativeConfig, name), name, instructionHome, false)
  for (const name of optionalPolicyFiles) requiredPolicy(join(nativeConfig, name), name, instructionHome, true)

  await recoverAgyConfigurations(leaseParent, signal)
  const geminiDirectory = await mkdtemp(join(leaseParent, 'agy-config-'))
  let cleanup: Promise<void> | undefined
  const dispose = () => cleanup ??= rm(geminiDirectory, { recursive: true, force: true, maxRetries: 2 }).catch(() => {
    cleanup = undefined
    throw conflict('Could not remove the private AGY configuration directory')
  })
  try {
    const config = join(geminiDirectory, 'config')
    const skillRoot = join(config, 'skills')
    await mkdir(config, { mode: 0o700 })
    await mkdir(skillRoot, { mode: 0o700 })
    await installAgySkills(selected, skillRoot, signal)
    signal?.throwIfAborted()
    for (const name of requiredPolicyFiles) {
      const source = join(nativeConfig, name)
      await symlink(source, join(config, name))
      requiredPolicy(source, name, instructionHome, false)
    }
    for (const name of optionalPolicyFiles) {
      const source = join(nativeConfig, name)
      if (!requiredPolicy(source, name, instructionHome, true)) continue
      await symlink(source, join(config, name))
      requiredPolicy(source, name, instructionHome, false)
    }
    await writeFile(join(config, 'mcp_config.json'), mcp, { mode: 0o400, flag: 'wx' })
    if (nativeLayout) {
      const nativeProjects = join(nativeConfig, 'projects')
      const projectsInfo = await lstat(nativeProjects).catch(() => undefined)
      if (projectsInfo) {
        if (!supportedProjectEntries(nativeProjects, true)) {
          throw conflict('Named AGY configurations require plain JSON project files')
        }
        await symlink(nativeProjects, join(config, 'projects'))
      }
      const rootSettings = join(nativeRoot, 'settings.json')
      const settingsInfo = await lstat(rootSettings).catch(() => undefined)
      if (settingsInfo) {
        if (!settingsInfo.isFile() || settingsInfo.nlink !== 1) {
          throw conflict('Named AGY configurations require a regular native settings.json file')
        }
        await symlink(rootSettings, join(geminiDirectory, 'settings.json'))
      }
    }
    signal?.throwIfAborted()
    const recordChild = await prepareAgyRecovery(geminiDirectory, signal).catch(() => () => {})
    signal?.throwIfAborted()
    return { geminiDirectory, appDataDirectory: accountDataDirectory, dispose, recordChild }
  } catch (error) {
    await dispose()
    throw error
  }
}
