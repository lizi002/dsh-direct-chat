import { isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'
import { engine as agy } from './engines/agy/engine.mjs'
import { engine as codex } from './engines/codex/engine.mjs'
import { engine as claude } from './engines/claude/engine.mjs'
import { isBuiltInEngine } from './engines/common/builtin-grant.mjs'
import type { EngineChangeEvent, EngineRegistry, EngineRegistryConfig, RegisteredEngine } from './engines/registry-types.mjs'
import type { LoginProvider } from './server/engine-login.mjs'
import type { ProfileStatusProvider } from './server/profile-status.mjs'
import type { LaunchCapabilities } from './server/session-launch.mjs'
import type { PromptInput } from './server/session-turns.mjs'
import type { SessionView } from './server/live-session.mjs'
import type { AccountLaunch } from './server/session-profiles.mjs'
import type { SessionRecord } from './server/session-storage.mjs'
import type { ContinuationReader } from './server/native-continuation.mjs'
import type { listAgyReviewArtifacts, lastAgyUserInputAt } from './server/agy-artifacts.mjs'
import type { EngineDefinition, EngineEmit, EngineOption } from './engines/types.mjs'
import { builtInDshClient, protocolWire, type DshClient } from './server/dsh-native-protocols.mjs'

// Internal CLI launches can explicitly unset inherited variables. Do not remove
// undefined entries: the spawned process would inherit those credentials again.
type Operation = 'start' | 'fork' | 'deleteSession' | 'rename' | 'setArchived' | 'accountUsage' | 'consumeResetCredit'
type OperationInput<K extends Operation> = Omit<Parameters<NonNullable<EngineDefinition[K]>>[0], 'env' | 'emit'> &
  { env?: NodeJS.ProcessEnv } & (K extends 'start' | 'fork' ? { emit: EngineEmit; historyDirectory?: string } : object) &
  (K extends 'fork' ? { sourceRecipe?: unknown } : object)
type RuntimeOperations = {
  [K in keyof Pick<EngineDefinition, Operation>]: (input: OperationInput<K>) => ReturnType<NonNullable<EngineDefinition[K]>>
}

// These optional capabilities are consumed inside the plugin. The published registry
// only promises the engine-types contract to third-party adapters.
export type RuntimeEngine = RegisteredEngine & RuntimeOperations & ProfileStatusProvider & LoginProvider & LaunchCapabilities & {
  chatTool?: boolean
  meta?: object; capabilities?: object; composerVersion?: number; localRename?: boolean
  checksDeleteOnLaunch?: boolean
  logoutCli?(options: { signal: AbortSignal; env?: NodeJS.ProcessEnv }): Promise<unknown>
  cachedAccountUsage?: RuntimeOperations['accountUsage']
  readableRoots?(location: { home: string; cwd: string; env?: NodeJS.ProcessEnv }): readonly string[]
  prepareTerminalResume?(): Promise<Pick<RegisteredEngine, 'terminalResumeArgs'> | undefined>
  resolvePrompt?(input: PromptInput): unknown
  inspect?(options: AccountLaunch & { cwd: string; signal: AbortSignal; remoteId: string; savedOptions?: SessionRecord['options'] }): Promise<SessionView | undefined>
  inspectModels?(options: AccountLaunch & { cwd: string; signal: AbortSignal; remoteId: string }): Promise<EngineOption['options']>
  reviewArtifacts?: typeof listAgyReviewArtifacts
  lastUserInputAt?: typeof lastAgyUserInputAt
  history?: {
    continuation?: ContinuationReader
    prewarmAfterTurn?: boolean
  }
}
type RuntimeRegistry = Omit<EngineRegistry, 'get' | 'list'> & {
  dshClient(id: string): DshClient | undefined
  get(id: string): RuntimeEngine | undefined
  list(): RuntimeEngine[]
}

const builtIns = new Map<string, unknown>([agy, codex, claude].map(engine => [engine.id, engine]))

function hasProperties(value: unknown): value is Record<string, unknown> {
  return value !== null && (typeof value === 'object' || typeof value === 'function')
}

const inlineIconPattern = /^data:image\/(?:png|jpeg|webp|gif|svg\+xml);base64,[A-Za-z0-9+/=]+$/
const MAX_INLINE_ICON_LENGTH = 65_536

function isSafeAssetPathSpec(value: unknown): boolean {
  if (typeof value === 'function') return true
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) return false
  if (!(isAbsolute(value) || /^~[/\\]/.test(value))) return false
  return !value.split(/[/\\]/).includes('..')
}

function validateAssets(assets: unknown) {
  if (!hasProperties(assets) || Array.isArray(assets)) {
    throw new Error('Direct-chat engine assets must be an object')
  }
  if (assets.skills !== undefined) {
    const skills = assets.skills
    if (!hasProperties(skills) || Array.isArray(skills)) {
      throw new Error('Direct-chat engine assets.skills must be an object')
    }
    if (skills.mode === 'native-agents') {
      if (skills.legacyDir !== undefined && !isSafeAssetPathSpec(skills.legacyDir)) {
        throw new Error('Direct-chat engine assets.skills.legacyDir must be an absolute path, ~/ path, or resolver function without ".."')
      }
    } else if (skills.mode === 'dir') {
      if (!isSafeAssetPathSpec(skills.dir)) {
        throw new Error('Direct-chat engine assets.skills.dir must be an absolute path, ~/ path, or resolver function without ".."')
      }
    } else {
      throw new Error('Direct-chat engine assets.skills.mode must be "native-agents" or "dir"')
    }
  }
  if (assets.instructions !== undefined) {
    const inst = assets.instructions
    if (!hasProperties(inst) || Array.isArray(inst) || !isSafeAssetPathSpec(inst.file)) {
      throw new Error('Direct-chat engine assets.instructions.file must be an absolute path, ~/ path, or resolver function without ".."')
    }
    if (inst.overrideFile !== undefined &&
        (typeof inst.overrideFile !== 'string' || !inst.overrideFile.length || /[/\\\0]/.test(inst.overrideFile) ||
          inst.overrideFile === '.' || inst.overrideFile === '..')) {
      throw new Error('Direct-chat engine assets.instructions.overrideFile must be a plain filename')
    }
  }
  if (assets.mcpConfig !== undefined) {
    const mcp = assets.mcpConfig
    if (!hasProperties(mcp) || Array.isArray(mcp) || !isSafeAssetPathSpec(mcp.file) ||
        (mcp.format !== 'json' && mcp.format !== 'toml')) {
      throw new Error('Direct-chat engine assets.mcpConfig requires a safe file path and format "json" or "toml"')
    }
  }
}

function validate(input: unknown): RuntimeEngine {
  const definition = hasProperties(input) ? input : {}
  const { id, label, start, history } = definition
  if (id === 'native') throw new Error('The engine ID native is reserved for DSH host sessions')
  if (typeof id !== 'string' || !/^[a-z][a-z0-9_-]*$/.test(id) ||
      typeof label !== 'string' || !label.trim() || typeof start !== 'function') {
    throw new Error('A direct-chat engine requires an id, label and start function')
  }
  const entry: Record<string, unknown> = { ...definition, id, label: label.trim() }
  for (const key of ['start', 'fork', 'setArchived', 'supportsDelete', 'deleteSession', 'rename', 'accountUsage', 'consumeResetCredit',
    'excludesSubscriptionQuota', 'readableRoots', 'resolvePrompt', 'inspectModels', 'terminalResumeArgs', 'dshLaunchOptions', 'cliInfo',
    'checkUpdate', 'updateCli', 'authStatus', 'logoutCli', 'configProfiles', 'summarize']) {
    const method = key === 'start' ? start : definition[key]
    if (method !== undefined && typeof method !== 'function') {
      throw new Error(`Direct-chat engine ${key} must be a function`)
    }
    // Object spread omits prototype methods. Preserve the receiver for private fields.
    if (method) entry[key] = Object.hasOwn(entry, key) ? method : method.bind(definition)
  }
  for (const key of ['localArchive', 'resumeEmpty', 'replayHistory', 'checksDeleteOnLaunch']) {
    const value = definition[key]
    if (value === undefined) continue
    if (typeof value !== 'boolean') throw new Error(`Direct-chat engine ${key} must be a boolean`)
    entry[key] = value
  }
  if (definition.resetUrl !== undefined) {
    const url = typeof definition.resetUrl === 'string' ? URL.parse(definition.resetUrl) : null
    if (!url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
      throw new Error('Direct-chat engine resetUrl must be a static HTTPS page')
    }
    entry.resetUrl = url.href
  }
  if (definition.forkCapability !== undefined) {
    if (definition.forkCapability !== 'negotiated') throw new Error('Direct-chat engine forkCapability must be negotiated')
    entry.forkCapability = definition.forkCapability
  }
  if (definition.loginCommand !== undefined && typeof definition.loginCommand !== 'string') {
    throw new Error('Direct-chat engine loginCommand must be a string')
  }
  for (const key of ['composerVersion', 'transcriptVersion']) {
    const value = definition[key]
    if (value !== undefined && (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)) {
      throw new Error(`Direct-chat engine ${key} must be a positive integer`)
    }
  }
  for (const key of ['meta', 'capabilities', 'loginSpec']) {
    if (definition[key] !== undefined && (!definition[key] || typeof definition[key] !== 'object' || Array.isArray(definition[key]))) {
      throw new Error(`Direct-chat engine ${key} must be an object`)
    }
  }
  if (hasProperties(definition.meta) && definition.meta.icon !== undefined) {
    const icon = definition.meta.icon
    if (typeof icon !== 'string' || icon.length > MAX_INLINE_ICON_LENGTH || !inlineIconPattern.test(icon)) {
      throw new Error('Direct-chat engine meta.icon must be an inline base64 data:image/* URI within 64 KiB')
    }
  }
  if (definition.dshProtocol !== undefined) {
    if (!protocolWire(definition.dshProtocol)) {
      throw new Error(`Unsupported direct-chat engine dshProtocol: ${String(definition.dshProtocol)}`)
    }
    entry.dshProtocol = definition.dshProtocol
  }
  if (definition.isolation !== undefined) {
    if (!hasProperties(definition.isolation) || typeof definition.isolation.env !== 'function') {
      throw new Error('Direct-chat engine isolation requires an env function')
    }
    for (const key of ['prepareHome', 'nativeRoot', 'isolatedRoot']) {
      if (definition.isolation[key] !== undefined && typeof definition.isolation[key] !== 'function') {
        throw new Error(`Direct-chat engine isolation.${key} must be a function`)
      }
    }
    entry.isolation = definition.isolation
  }
  if (definition.sessionConfigAdapter !== undefined) {
    if (!hasProperties(definition.sessionConfigAdapter) ||
        typeof definition.sessionConfigAdapter.supportsSource !== 'function' ||
        typeof definition.sessionConfigAdapter.prepareLaunch !== 'function') {
      throw new Error('Direct-chat engine sessionConfigAdapter requires supportsSource and prepareLaunch functions')
    }
    entry.sessionConfigAdapter = definition.sessionConfigAdapter
  }
  if (definition.assets !== undefined) {
    validateAssets(definition.assets)
    entry.assets = definition.assets
  }
  if (history !== undefined) {
    if (!hasProperties(history) || typeof history.list !== 'function' || typeof history.messages !== 'function') {
      throw new Error('Direct-chat engine history requires list and messages functions')
    }
    for (const key of ['metrics', 'continuation']) {
      if (history[key] !== undefined && typeof history[key] !== 'function') {
        throw new Error(`Direct-chat engine history.${key} must be a function`)
      }
    }
    if (history.prewarmAfterTurn !== undefined && (typeof history.prewarmAfterTurn !== 'boolean' ||
        (history.prewarmAfterTurn && !history.continuation))) {
      throw new Error('Direct-chat engine history.prewarmAfterTurn must be a boolean and requires a continuation reader when enabled')
    }
    entry.history = history
  }
  const keys = definition.sharedHistoryEnv
  if (keys !== undefined && (!Array.isArray(keys) || !Array.from(keys).every(key =>
    typeof key === 'string' && /^[A-Z_][A-Z0-9_]*$/i.test(key)))) {
    throw new Error('Direct-chat engine sharedHistoryEnv must be an array of environment variable names')
  }
  // Function signatures belong to the adapter contract; registration checks shape without starting a CLI.
  if (keys !== undefined) entry.sharedHistoryEnv = Object.freeze([...keys])
  return Object.freeze(entry) as RuntimeEngine
}

async function loadModule(spec: unknown) {
  const file = hasProperties(spec) ? spec.path : spec
  const grant = hasProperties(spec) && Object.hasOwn(spec, 'dsh') ? spec.dsh : undefined
  const id = hasProperties(grant) && Object.hasOwn(grant, 'engineId') ? grant.engineId : undefined
  const protocol = hasProperties(grant) && Object.hasOwn(grant, 'protocol') ? grant.protocol : undefined
  if (typeof file !== 'string' || !(isAbsolute(file) || file.startsWith('file:'))) {
    throw new Error('Direct-chat engineModules must contain absolute paths or file URLs')
  }
  const module: { engine?: unknown; default?: unknown } = await import(isAbsolute(file) ? pathToFileURL(file).href : new URL(file).href)
  const entry = validate(module.engine ?? module.default)
  const wire = protocolWire(protocol)
  const client = wire && id === entry.id && entry.dshProtocol === protocol
    ? Object.freeze({ id, wire, external: true }) : undefined
  return { entry, client }
}

function parseGrant(spec: unknown) {
  if (!hasProperties(spec)) return undefined
  const engineId = Object.hasOwn(spec, 'engineId') ? spec.engineId : undefined
  const protocol = Object.hasOwn(spec, 'protocol') ? spec.protocol : undefined
  const wire = protocolWire(protocol)
  if (typeof engineId !== 'string' || !engineId || !wire || typeof protocol !== 'string') return undefined
  return Object.freeze({ engineId, protocol, wire })
}

// Cordis can configure a subset of built-ins and load additional local ESM providers.
export function createEngineRegistry(config: EngineRegistryConfig | null = {}): RuntimeRegistry {
  const { engines = [...builtIns.keys()], engineModules = [], dshGrants = [] } = config ?? {}
  if (!Array.isArray(engines) || !Array.isArray(engineModules) || !Array.isArray(dshGrants)) {
    throw new Error('Direct-chat engines, engineModules and dshGrants must be arrays')
  }
  const definitions = new Map<string, RuntimeEngine>()
  // Only the configured loader, explicit dshGrants, or trusted built-in tokens can grant DSH access.
  const clients = new Map<string, DshClient>()
  const listeners = new Set<(event: EngineChangeEvent) => void>()
  const configuredGrants = new Map<string, { protocol: string; wire: DshClient['wire'] }>()
  for (const item of dshGrants) {
    const grant = parseGrant(item)
    if (grant) configuredGrants.set(grant.engineId, { protocol: grant.protocol, wire: grant.wire })
  }

  function notify(event: EngineChangeEvent) {
    for (const listener of [...listeners]) {
      try { listener(event) } catch { /* Isolate observer errors from registry mutations. */ }
    }
  }

  function add(entry: RuntimeEngine, client?: DshClient, silent = false) {
    if (definitions.has(entry.id)) throw new Error('Direct-chat engine already registered: ' + entry.id)
    definitions.set(entry.id, entry)
    if (client) clients.set(entry.id, client)
    if (!silent) notify({ kind: 'registered', id: entry.id })
    return () => {
      if (definitions.get(entry.id) !== entry) return
      definitions.delete(entry.id)
      clients.delete(entry.id)
      notify({ kind: 'unregistered', id: entry.id })
    }
  }

  function resolveDynamicClient(raw: unknown, entry: RuntimeEngine): DshClient | undefined {
    if (isBuiltInEngine(raw)) return builtInDshClient(entry.id)
    const grant = configuredGrants.get(entry.id)
    if (grant && entry.dshProtocol === grant.protocol) {
      return Object.freeze({ id: entry.id, wire: grant.wire, external: true })
    }
    return undefined
  }

  for (const id of engines) {
    if (!builtIns.has(id)) throw new Error('Unknown built-in direct-chat engine: ' + id)
    add(validate(builtIns.get(id)), builtInDshClient(id), true)
  }

  const ready = Promise.all(engineModules.map(loadModule)).then(entries => {
    const seen = new Set(definitions.keys())
    for (const {entry} of entries) {
      if (seen.has(entry.id)) throw new Error('Direct-chat engine already registered: ' + entry.id)
      seen.add(entry.id)
    }
    for (const {entry, client} of entries) add(entry, client)
  })
  void ready.catch(() => {})

  return {
    ready,
    dshClient: id => clients.get(id),
    has: id => definitions.has(id),
    get: id => definitions.get(id),
    list: () => [...definitions.values()],
    register: definition => {
      const entry = validate(definition)
      return add(entry, resolveDynamicClient(definition, entry))
    },
    subscribe: listener => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}
