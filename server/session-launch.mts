import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { claudeExternalAuthEnvKeys } from '../engines/claude/cli-admin.mjs'
import { mcpName } from '../shared/session-config-mcp.mjs'
import type { DshConnection, EngineSessionConfigAdapter } from '../engines/types.mjs'
import { agyDataDirectory } from './agy-session-history.mjs'
import { assertAgyFixedOAuthAvailable } from './agy-config-auth.mjs'
import { assertAgyConfigLayout } from './agy-config-directory.mjs'
import { agyDefaultMcpServers, type AgyStdioServer } from './agy-default-mcp.mjs'
import { startWithClaudeConfig } from './claude-config-directory.mjs'
import type { createDshGateway } from './dsh-gateway.mjs'
import { reject } from './http.mjs'
import { agyPrivateEnv, type createProfileDirectories } from './profile-directories.mjs'
import type { createProfileStore, ProfileOverride } from './profile-store.mjs'
import { requireSessionConfig as checkSessionConfig, sessionConfigCatalog } from './session-config.mjs'
import { profileSettings, type AccountLaunch, type ConnectionSource } from './session-profiles.mjs'
import { historyEnv } from './session-resume-policy.mjs'

type ConfigRecord = Parameters<typeof checkSessionConfig>[0]
type Catalog = ReturnType<typeof sessionConfigCatalog>
type Overrides = Record<string, ProfileOverride>
type Binding = Awaited<ReturnType<ReturnType<typeof createDshGateway>['launch']>>
export type LaunchCapabilities = {
  fixedOAuthConfigs?: boolean
  sessionConfigAdapter?: EngineSessionConfigAdapter
  dshLaunchOptions?(controls: ReturnType<typeof modelControls>): object
}
export type BoundAdapter = {
  close(): void | Promise<void>
  getDshModel?(): string
  getDshReasoningEffort?(): string | undefined
  getDshContextWindow?(): number | undefined
}
type StartOptions = Pick<AccountLaunch, 'env' | 'extraArgs' | 'geminiDirectory' | 'modelProvider'> & {
  dsh?: DshConnection
  agyMcpServers?: AgyStdioServer[]
  strictMcpServers?: Record<string, unknown>
  fixedConfig?: ReturnType<Catalog['resolve']> & { parent: string } & (
    | { mode?: 'isolated'; accountHome: string; sourceEnv: NodeJS.ProcessEnv }
    | { mode: 'native' | 'dsh'; nativeGemini: string }
  )
}
type Start<A> = (options: StartOptions) => A | Promise<A>
type Services = Pick<ReturnType<typeof createProfileStore>, 'engineProfiles'> &
  Pick<ReturnType<typeof createProfileDirectories>, 'prepareProfileLinks'> & {
    store: string; signal: AbortSignal
    presets?: Parameters<typeof sessionConfigCatalog>[0]['presets']
    dshGateway: Pick<ReturnType<typeof createDshGateway>, 'supports' | 'launch'>
    capabilities(engine: string): LaunchCapabilities | undefined
    agyAccountChanging(profileId: string): boolean
  }

function closeOnce(adapter: BoundAdapter, cleanup: () => void) {
  const close = adapter.close.bind(adapter)
  let closing: Promise<void> | undefined
  adapter.close = () => {
    if (!closing) {
      closing = Promise.resolve().then(close)
      cleanup()
    }
    return closing
  }
}

// The adapter needs live model choices, not the gateway credential or its revocation handle.
function modelControls(binding: Binding, preferredEffort: (model: string) => string | undefined) {
  return Object.freeze({
    get model() { return binding.model },
    get models() { return binding.models },
    get routeMode() { return binding.routeMode },
    get imageMimeTypes() { return binding.imageMimeTypes },
    get titleModel() { return binding.titleModel },
    get effort() { return binding.effort },
    setModel(value: string) { return binding.setModel(value, preferredEffort(value)) },
    setEffort(value: string) { binding.setEffort(value) },
    setTitleModel(value: string) { binding.setTitleModel(value) },
  })
}

export function createSessionLaunch({ store, presets, signal, engineProfiles, prepareProfileLinks,
  dshGateway, capabilities, agyAccountChanging }: Services) {
  const nativeRoot=process.env.CLAUDE_CONFIG_DIR || join(homedir(),'.claude')
  const nativeMcpFile=join(process.env.CLAUDE_CONFIG_DIR || homedir(),'.claude.json')
  const nativeCodexFile=join(process.env.CODEX_HOME || join(homedir(),'.codex'),'config.toml')
  const namedConfigs=sessionConfigCatalog({presets,file:join(store,'workspace-state','session-configs.json'),home:homedir(),nativeRoot,nativeMcpFile,nativeCodexFile})
  const requireSessionConfig = (record: ConfigRecord) => checkSessionConfig(record, namedConfigs, Boolean(capabilities(record.engine)?.sessionConfigAdapter))
  function codexConfigArgs(disabledMcpServers: readonly string[], disabledSkillPaths: readonly string[] = []) {
    const args: string[] = []
    const entries = disabledMcpServers.filter(mcpName).map(name => `${JSON.stringify(name).replaceAll('\x7f', '\\u007f')}={enabled=false}`)
    if (entries.length) args.push('-c', `mcp_servers={${entries.join(',')}}`)
    const skills = disabledSkillPaths.filter(path => typeof path === 'string' && path && !path.includes('\0'))
      .map(path => `{path=${JSON.stringify(path).replaceAll('\x7f', '\\u007f')},enabled=false}`)
    if (skills.length) args.push('-c', `skills.config=[${skills.join(',')}]`)
    return args
  }
  function codexIsolatedConfigFile(profileId: string) {
    if (!/^[a-z0-9_-]+$/i.test(profileId)) throw reject(409, 'This configuration requires a supported isolated Codex account')
    return join(store, 'profiles', 'codex', profileId, 'config.toml')
  }
  function codexCustomHomeConfigFile(env?: NodeJS.ProcessEnv): string | undefined | false {
    const keys = Object.keys(env ?? {}).filter(key => historyEnv.test(key))
    if (!keys.length) return undefined
    if (keys.length > 1 || !/^CODEX_HOME$/i.test(keys[0])) return false
    const value = env?.[keys[0]]
    if (typeof value !== 'string' || !isAbsolute(value) || value.includes('\0')) return false
    return join(value, 'config.toml')
  }
  function allowsCodexNamedLaunch(launch: Pick<AccountLaunch, 'isolatedProfile' | 'env'>) {
    if (launch.isolatedProfile) return launch.isolatedProfile.engine === 'codex' && /^[a-z0-9_-]+$/i.test(launch.isolatedProfile.profileId)
    return codexCustomHomeConfigFile(launch.env) !== false
  }
  function allowsClaudeFullConfig(launch: AccountLaunch) {
    if (launch.dshProfile) return supportsDsh('claude') && !launch.isolatedProfile
    const conflicts=claudeExternalAuthEnvKeys.some(key=>!['ANTHROPIC_API_KEY','ANTHROPIC_BASE_URL'].includes(key) && (launch.env?.[key] ?? process.env[key]))
    return !launch.isolatedProfile && Boolean(launch.env?.ANTHROPIC_API_KEY) && !conflicts && !Object.keys(launch.env ?? {}).some(key=>historyEnv.test(key))
  }
  function claudeIsolatedMcpFile(profileId: string) {
    if (!/^[a-z0-9_-]+$/i.test(profileId)) throw reject(409, 'This configuration requires a supported isolated Claude account')
    return join(store, 'profiles', 'claude', profileId, '.claude.json')
  }
  function allowsClaudeStrictMcp(launch: Pick<AccountLaunch, 'isolatedProfile' | 'dshProfile' | 'env'>) {
    if (launch.dshProfile) return false
    if (launch.isolatedProfile) return launch.isolatedProfile.engine === 'claude' && /^[a-z0-9_-]+$/i.test(launch.isolatedProfile.profileId)
    return !Object.keys(launch.env ?? {}).some(key => historyEnv.test(key))
  }
  const isReadOnlyPreset = (configId?: string) => Boolean(configId && configId !== 'default' && presets?.some(preset => preset.id === configId))
  const hasValidNativeAgyLayout = () => {
    try { assertAgyConfigLayout(nativeAgyGemini(), homedir(), { nativeLayout: true }); return true }
    catch { return false }
  }
  const nativeAgyGemini = () => join(homedir(), '.gemini')
  function allowsNativeAgyNamedLaunch(launch: Pick<AccountLaunch, 'isolatedProfile' | 'dshProfile' | 'env'>) {
    if (process.platform !== 'linux' || !capabilities('agy')?.fixedOAuthConfigs || launch.isolatedProfile) return false
    if (launch.dshProfile) return supportsDsh('agy')
    return !Object.keys(launch.env ?? {}).some(key => historyEnv.test(key))
  }
  function checkedAgyAccount(profileId: string | undefined, launch?: AccountLaunch) {
    const profiles=engineProfiles('agy'), profile=profiles.list.find(p=>p.id===profileId && p.kind==='isolated')
    if (!profileId || !capabilities('agy')?.fixedOAuthConfigs || !profile || !/^[a-z0-9_-]+$/i.test(profileId) || profiles.overrides[profileId]?.disabled) {
      throw reject(409,'This configuration requires a supported isolated AGY OAuth account')
    }
    if (agyAccountChanging(profileId)) throw reject(409,'Finish signing in or out before starting a named configuration')
    const {env:sourceEnv,baseUrl}=profileSettings(profile,profiles.overrides)
    // An isolated OAuth account needs no source overrides. In particular, never pass an endpoint or key through.
    if (baseUrl || Object.keys(sourceEnv).length) throw reject(409,'Fixed AGY OAuth does not accept source overrides')
    const accountHome=join(store,'profiles','agy',profileId), geminiDirectory=join(accountHome,'.gemini')
    assertAgyFixedOAuthAvailable({accountHome,geminiDirectory:launch ? launch.geminiDirectory : geminiDirectory,
      appDataDirectory:agyDataDirectory(accountHome),env:launch ? launch.env : agyPrivateEnv(accountHome), sourceEnv,hostEnv:process.env})
    return {accountHome,sourceEnv,geminiDirectory}
  }
  function fixedAgyAccount(profileId: string | undefined, launch?: AccountLaunch) {
    const {accountHome,sourceEnv,geminiDirectory}=checkedAgyAccount(profileId,launch)
    assertAgyConfigLayout(geminiDirectory,homedir())
    return {accountHome,sourceEnv,agyMcpFile:join(geminiDirectory,'config','mcp_config.json')}
  }
  function defaultAgyMcp(launch: AccountLaunch) {
    const native = join(homedir(),'.gemini')
    if (process.platform !== 'linux' || !existsSync(join(native,'config','mcp_config.json'))) return
    try {
      const {geminiDirectory} = checkedAgyAccount(launch.isolatedProfile?.profileId,launch)
      const servers = agyDefaultMcpServers(native,geminiDirectory)
      if (servers.length) return servers
    } catch { /* Eligibility for supplements never gates native default sessions. */ }
  }
  function checkNamedLaunch(record: ConfigRecord, launch: AccountLaunch) {
    const id=requireSessionConfig(record)
    if (id==='default') return
    const customAdapter = capabilities(record.engine)?.sessionConfigAdapter
    if (customAdapter) {
      if (launch.dshProfile && (!supportsDsh(record.engine) || !customAdapter.supportsSource({ profileId: launch.dshProfile, kind: 'dsh', env: {}, baseUrl: undefined }))) {
        throw reject(409, 'This configuration requires a compatible engine connection source')
      }
      const resolved = namedConfigs.resolve(id, 'claude')
      return { custom: { id, adapter: customAdapter, resolved } }
    }
    if (record.engine==='codex') {
      if (!allowsCodexNamedLaunch(launch)) {
        throw reject(409,'This configuration requires a Codex source using a supported config directory')
      }
      const codexConfigFile = launch.isolatedProfile
        ? codexIsolatedConfigFile(launch.isolatedProfile.profileId)
        : codexCustomHomeConfigFile(launch.env)
      if (codexConfigFile === false) {
        throw reject(409,'This configuration requires a Codex source using a supported config directory')
      }
      const resolved = namedConfigs.resolve(id, 'codex', codexConfigFile ? { codexConfigFile } : undefined)
      return { codex: { extraArgs: codexConfigArgs(resolved.disabledMcpServers ?? [], resolved.disabledSkillPaths ?? []) } }
    }
    if (record.engine==='agy') {
      if (launch.isolatedProfile) {
        const account=fixedAgyAccount(launch.isolatedProfile.profileId,launch)
        return {fixedConfig:{mode:'isolated' as const,accountHome:account.accountHome,sourceEnv:account.sourceEnv,parent:store,...namedConfigs.resolve(id,'agy',account)}}
      }
      if (!allowsNativeAgyNamedLaunch(launch)) {
        throw reject(409,'This configuration requires a supported AGY account on Linux')
      }
      const nativeGemini=nativeAgyGemini()
      assertAgyConfigLayout(nativeGemini,homedir(),{nativeLayout:true})
      return {fixedConfig:{mode:launch.dshProfile ? 'dsh' as const : 'native' as const,nativeGemini,parent:store,...namedConfigs.resolve(id,'agy')}}
    }
    if (allowsClaudeFullConfig(launch)) {
      return {claude:namedConfigs.resolve(id,'claude')}
    }
    if (!allowsClaudeStrictMcp(launch)) {
      throw reject(409,'This configuration requires a supported Claude source using native session history')
    }
    if (isReadOnlyPreset(id)) {
      throw reject(409,'This configuration is only available on Claude API-key or DSH sources')
    }
    const claudeMcpFile = launch.isolatedProfile ? claudeIsolatedMcpFile(launch.isolatedProfile.profileId) : undefined
    return {claudeStrict:namedConfigs.resolve(id,'claude',{...(claudeMcpFile ? {claudeMcpFile} : {}),ignoreSkills:true}).mcpServers}
  }
  async function startConfigured<A extends BoundAdapter>(record: ConfigRecord & { cwd: string }, launch: AccountLaunch, sessionId: string, start: Start<A>) {
    const selection=checkNamedLaunch(record,launch)
    if (selection?.fixedConfig) {
      if (selection.fixedConfig.mode === 'native' || selection.fixedConfig.mode === 'dsh') {
        return startAccountAdapter(launch, sessionId, options => start({ ...options, fixedConfig: selection.fixedConfig }))
      }
      const {isolatedProfile,...options}=launch
      return start({...options,fixedConfig:selection.fixedConfig})
    }
    if (selection?.claudeStrict) {
      return startAccountAdapter(launch, sessionId, options => start({ ...options, strictMcpServers: selection.claudeStrict }))
    }
    if (selection?.codex) {
      return startAccountAdapter(launch, sessionId, options => start({
        ...options,
        extraArgs: selection.codex.extraArgs.length
          ? [...(options.extraArgs ?? []), ...selection.codex.extraArgs]
          : options.extraArgs,
      }))
    }
    if (selection?.custom) {
      const { id, adapter: configAdapter, resolved } = selection.custom
      return startAccountAdapter(launch, sessionId, async options => {
        const prepared = await configAdapter.prepareLaunch({
          cwd: record.cwd,
          configId: id,
          skills: resolved.skills,
          mcpServers: resolved.mcpServers,
          env: options.env,
          signal,
        })
        try {
          const started = await start({
            ...options,
            env: prepared.env ? { ...options.env, ...prepared.env } : options.env,
            extraArgs: prepared.extraArgs ? [...(options.extraArgs ?? []), ...prepared.extraArgs] : options.extraArgs,
          })
          if (prepared.cleanup) closeOnce(started, () => { void Promise.resolve(prepared.cleanup?.()).catch(() => {}) })
          return started
        } catch (error) {
          await prepared.cleanup?.()
          throw error
        }
      })
    }
    return startAccountAdapter(launch,sessionId,options=>{
      return selection ? startWithClaudeConfig({parent:store,nativeRoot,nativeMcpFile,cwd:record.cwd,...selection.claude},
        {...options,signal},start) : start(options)
    })
  }
  function supportsNamedSource(engine: string, item: ConnectionSource, overrides: Overrides, configId?: string) {
    if (item.disabled) return false
    const customAdapter = capabilities(engine)?.sessionConfigAdapter
    if (item.kind==='dsh') {
      if (!supportsDsh(engine)) return false
      if (customAdapter) return customAdapter.supportsSource({ profileId: item.id, kind: 'dsh', env: {}, baseUrl: undefined })
      if (engine==='agy') return process.platform==='linux' && capabilities(engine)?.fixedOAuthConfigs===true &&
        !isReadOnlyPreset(configId) && hasValidNativeAgyLayout()
      if (engine==='codex') return !isReadOnlyPreset(configId)
      return engine==='claude'
    }
    const settings=profileSettings(item,overrides)
    if (customAdapter) {
      return customAdapter.supportsSource({ profileId: item.id, kind: item.kind, env: settings.env, baseUrl: settings.baseUrl })
    }
    if (engine==='codex') {
      if (isReadOnlyPreset(configId)) return false
      if (item.kind==='isolated') return /^[a-z0-9_-]+$/i.test(item.id)
      return codexCustomHomeConfigFile(settings.env) !== false
    }
    if (engine==='agy') {
      if (capabilities(engine)?.fixedOAuthConfigs!==true || process.platform!=='linux' || isReadOnlyPreset(configId)) return false
      if (item.kind==='isolated') return !settings.baseUrl && !Object.keys(settings.env).length
      return item.kind==='default' && !Object.keys(settings.env).some(key => historyEnv.test(key)) && hasValidNativeAgyLayout()
    }
    if (engine!=='claude') return false
    if (item.kind==='isolated') return !isReadOnlyPreset(configId) && /^[a-z0-9_-]+$/i.test(item.id)
    if (allowsClaudeFullConfig(settings)) return true
    return !isReadOnlyPreset(configId) && allowsClaudeStrictMcp(settings)
  }
  function profileConfigChoices(engine: string, item: ConnectionSource, overrides: Overrides, configs: ReturnType<Catalog['list']>) {
    if (!configs.length || !supportsNamedSource(engine,item,overrides)) return
    const customAdapter = capabilities(engine)?.sessionConfigAdapter
    let resolveOptions: { agyMcpFile?: string; codexConfigFile?: string; claudeMcpFile?: string } | undefined
    let claudeStrictOnly = false
    if (engine==='agy' && !customAdapter) {
      if (item.kind==='isolated') {
        try { resolveOptions=fixedAgyAccount(item.id) } catch { return }
      } else {
        try { assertAgyConfigLayout(nativeAgyGemini(),homedir(),{nativeLayout:true}) } catch { return }
      }
    } else if (engine==='codex' && !customAdapter) {
      if (item.kind==='isolated') {
        try { resolveOptions={ codexConfigFile: codexIsolatedConfigFile(item.id) } } catch { return }
      } else if (item.kind!=='dsh') {
        const customFile = codexCustomHomeConfigFile(profileSettings(item,overrides).env)
        if (customFile===false) return
        if (customFile) resolveOptions={ codexConfigFile: customFile }
      }
    } else if (engine==='claude' && !customAdapter && item.kind!=='dsh') {
      if (item.kind==='isolated') {
        try { resolveOptions={ claudeMcpFile: claudeIsolatedMcpFile(item.id) } } catch { return }
        claudeStrictOnly = true
      } else {
        claudeStrictOnly = !allowsClaudeFullConfig(profileSettings(item,overrides))
      }
    }
    return configs.flatMap(({id,name,readOnly})=>{
      if (((engine==='agy' || engine==='codex') && !customAdapter || claudeStrictOnly) && readOnly) return []
      try {
        const resolved = namedConfigs.resolve(id, customAdapter ? 'claude' : engine, claudeStrictOnly ? { ...resolveOptions, ignoreSkills: true } : resolveOptions)
        return [{ id, name, ...(resolved.missingMcpServers?.length ? { missingMcpServers: resolved.missingMcpServers } : {}) }]
      } catch (error) {
        const conflict = error && typeof error === 'object' && 'mcpName' in error && 'origin' in error &&
          typeof error.mcpName === 'string' && typeof error.origin === 'string' ? { mcpName: error.mcpName, origin: error.origin } : {}
        const missing = error && typeof error === 'object' && 'missingMcpServers' in error &&
          Array.isArray(error.missingMcpServers) && error.missingMcpServers.every((s): s is string => typeof s === 'string') && error.missingMcpServers.length
          ? { missingMcpServers: error.missingMcpServers } : {}
        return [{ id, name, unavailable: true, ...conflict, ...missing }]
      }
    })
  }
  function sessionMissingMcpServers(engine: string, profileId: string, configId: string): string[] | undefined {
    if (configId === 'default') return
    try {
      const profiles = engineProfiles(engine)
      const stored = profiles.list.find(p => p.id === profileId)
      const item: ConnectionSource | undefined = stored
        ? { ...stored, disabled: Boolean(profiles.overrides[stored.id]?.disabled) }
        : profileId.startsWith('dsh:')
          ? { id: profileId, kind: 'dsh', name: profileId, provider: '', models: [], disabled: false }
          : profileId === 'default'
            ? { id: 'default', kind: 'default', name: 'Default', disabled: false }
            : undefined
      if (!item) return
      const choice = profileConfigChoices(engine, item, profiles.overrides, namedConfigs.list())?.find(c => c.id === configId)
      return choice?.missingMcpServers?.length ? choice.missingMcpServers : undefined
    } catch { return }
  }

  const supportsDsh = dshGateway.supports

  async function startAccountAdapter<A extends BoundAdapter>(launch: AccountLaunch, sessionId: string, start: Start<A>) {
    if (!launch.dshProfile) {
      const { isolatedProfile, ...startLaunch } = launch
      if (isolatedProfile) prepareProfileLinks(isolatedProfile.engine, isolatedProfile.profileId)
      const agyMcpServers = isolatedProfile?.engine === 'agy' && defaultAgyMcp(launch)
      return start(agyMcpServers ? {...startLaunch, agyMcpServers} : startLaunch)
    }
    const { engine, dshProfile } = launch
    if (!engine || !supportsDsh(engine)) {
      throw reject(409, 'This engine cannot use a DSH connection source')
    }
    const binding = await dshGateway.launch(dshProfile,sessionId,launch.dshModel,launch.dshReasoningEffort,signal,engine,launch.dshTitleModel)
    const {connection, revoke} = binding
    try {
      signal.throwIfAborted()
      const controls = modelControls(binding, value => {
        const remembered = engineProfiles(engine).defaultDshModels?.[dshProfile]?.efforts?.[value]
        return typeof remembered === 'string' ? remembered : undefined
      })
      let options: StartOptions
      if (connection) {
        options = {dsh:Object.freeze({...connection,controls})}
      } else {
        const native = capabilities(engine)?.dshLaunchOptions?.(controls)
        if (!native) throw reject(409, 'This engine cannot use a DSH connection source')
        options = {...native,env:binding.env}
      }
      const adapter = await start(options)
      adapter.getDshModel = () => binding.model
      adapter.getDshReasoningEffort = () => binding.reasoningEffort
      adapter.getDshContextWindow = () => binding.contextWindow
      closeOnce(adapter, revoke)
      return adapter
    } catch (error) {
      revoke()
      throw error
    }
  }

  return { namedConfigs, requireSessionConfig, supportsNamedSource, checkNamedLaunch, profileConfigChoices, sessionMissingMcpServers, supportsDsh, startConfigured }
}
