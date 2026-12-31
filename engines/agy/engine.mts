import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { startAgy } from './acp-adapter.mjs'
import { assertAgyConfigLayout, prepareAgyConfigDirectory } from '../../server/agy-config-directory.mjs'
import { assertAgyFixedOAuthAvailable } from '../../server/agy-config-auth.mjs'
import { lastAgyUserInputAt, listAgyReviewArtifacts } from '../../server/agy-artifacts.mjs'
import { agyDataDirectory as dataDirectory, agyIdeDataDirectory, prepareAgyDshSessionDirectory } from '../../server/agy-session-history.mjs'
import { agyAccountUsage } from './usage.mjs'
import { agyCliAdmin } from './cli-admin.mjs'
import { nativeUuid } from '../../server/native-history.mjs'
import { writeAgyArchive, writeAgyTitle } from './archive.mjs'
import { deleteAgySession, supportsAgyDelete } from './delete.mjs'
import { conversationDirectory, hasAgyConversationData, history, sessionContext } from './history.mjs'
import type { TerminalResumeContext } from '../types.mjs'
import { agyPrivateEnv } from '../../server/profile-directories.mjs'
import { summarizeViaAgyCli } from '../../server/handoff-summary.mjs'

type AgyLaunch = Parameters<typeof startAgy>[0]
type BaseFixedConfig = Pick<Parameters<typeof prepareAgyConfigDirectory>[0], 'parent' | 'skills' | 'mcpServers'>
type IsolatedFixedConfig = BaseFixedConfig & { mode?: 'isolated'; accountHome: string; sourceEnv?: Record<string, unknown> }
type NativeFixedConfig = BaseFixedConfig & { mode: 'native' | 'dsh'; nativeGemini: string }
type Launch = AgyLaunch & { historyDirectory?: string } & (
  | { fixedConfig?: undefined }
  | { fixedConfig: IsolatedFixedConfig; geminiDirectory: string }
  | { fixedConfig: NativeFixedConfig; geminiDirectory?: string }
)
type Remote = { remoteId: string; signal?: AbortSignal; env?: NodeJS.ProcessEnv }

const isNativeFixedConfig = (config: IsolatedFixedConfig | NativeFixedConfig): config is NativeFixedConfig =>
  config.mode === 'native' || config.mode === 'dsh'

async function startSession(options: Launch) {
  options.signal?.throwIfAborted()
  const sourceId = options.forkFrom ?? options.resumeId
  const defaultHome = homedir()
  const ideHistory = !options.env?.HOME && sourceId && nativeUuid.test(sourceId) &&
    !hasAgyConversationData(dataDirectory(defaultHome), sourceId) &&
    hasAgyConversationData(agyIdeDataDirectory(defaultHome), sourceId) ? agyIdeDataDirectory(defaultHome) : undefined
  if (options.fixedConfig) {
    const fixed = options.fixedConfig
    if (isNativeFixedConfig(fixed)) {
      const { mode, nativeGemini, parent, skills, mcpServers } = fixed
      const home = mode === 'dsh' ? (options.env?.HOME || defaultHome) : defaultHome
      if (mode === 'native' && (options.agyDsh || options.appDataDirectory)) {
        throw Object.assign(new Error('Native AGY configuration cannot change authentication source or account data directories'), { status: 409 })
      }
      if (mode === 'dsh' && (!options.agyDsh || options.appDataDirectory)) {
        throw Object.assign(new Error('DSH AGY configuration requires a DSH authentication source'), { status: 409 })
      }
      const historyDirectory = options.historyDirectory ?? ideHistory ?? dataDirectory(home)
      const instructionHome = defaultHome
      assertAgyConfigLayout(nativeGemini, instructionHome, { nativeLayout: true })
      const dshDir = mode === 'dsh' ? prepareAgyDshSessionDirectory({ home, historyDirectory }) : undefined
      const appDataDirectory = dshDir ? dshDir.appDataDirectory : historyDirectory
      let lease: Awaited<ReturnType<typeof prepareAgyConfigDirectory>> | undefined
      let running = false
      let dshCleaned = false
      const cleanupDsh = () => {
        if (dshCleaned || !dshDir) return
        dshCleaned = true
        dshDir.cleanup()
      }
      const cleanupAll = async () => {
        try { await lease?.dispose() }
        finally { cleanupDsh() }
      }
      try {
        lease = await prepareAgyConfigDirectory({
          parent, nativeGemini, accountDataDirectory: appDataDirectory,
          skills, mcpServers, instructionHome, nativeLayout: true, signal: options.signal,
        })
        assertAgyConfigLayout(nativeGemini, instructionHome, { nativeLayout: true })
        const adapter = await startAgy({ ...options, geminiDirectory: lease.geminiDirectory, appDataDirectory }, (exited, pid) => {
          running = true
          lease?.recordChild(pid)
          void exited.then(() => {
            running = false
            return cleanupAll()
          }).catch(() => process.emitWarning('Direct Chat could not clean up a private AGY configuration directory'))
        })
        const close = adapter.close.bind(adapter)
        let closing: Promise<void> | undefined
        adapter.close = () => closing ??= Promise.resolve().then(close).finally(cleanupAll)
        return Object.assign(adapter, {
          context: async () => sessionContext({ remoteId: adapter.id, file: join(historyDirectory, 'conversation_summaries.db') }),
        })
      } catch (error) {
        if (!running) await cleanupAll()
        throw error
      }
    }
    // Internal launch only: the host resolves the account and resource definitions.
    const { accountHome, parent, skills, mcpServers, sourceEnv } = fixed
    const geminiDirectory = options.geminiDirectory
    if (!geminiDirectory) {
      throw Object.assign(new Error('Fixed AGY configuration requires a native configuration directory'), { status: 409 })
    }
    const appDataDirectory = dataDirectory(accountHome)
    if (options.agyDsh || options.appDataDirectory || (options.historyDirectory && options.historyDirectory !== appDataDirectory)) {
      throw Object.assign(new Error('Fixed AGY configuration cannot change account data directories or authentication source'), { status: 409 })
    }
    const check = () => assertAgyFixedOAuthAvailable({ accountHome, geminiDirectory,
      appDataDirectory, env: options.env, sourceEnv, hostEnv: process.env })
    check()
    const instructionHome=homedir()
    assertAgyConfigLayout(geminiDirectory,instructionHome)
    const lease = await prepareAgyConfigDirectory({ parent, nativeGemini: geminiDirectory,
      accountDataDirectory: appDataDirectory, skills, mcpServers, instructionHome, signal: options.signal })
    let running = false
    try {
      check()
      assertAgyConfigLayout(geminiDirectory, instructionHome)
      const adapter = await startAgy({ ...options, geminiDirectory: lease.geminiDirectory, appDataDirectory }, (exited, pid) => {
        // Abort and transport failure can close ACP without calling the adapter's public close.
        running = true
        lease.recordChild(pid)
        void exited.then(() => {
          running = false
          return lease.dispose()
        }).catch(() => process.emitWarning('Direct Chat could not clean up a private AGY configuration directory'))
      })
      const close = adapter.close.bind(adapter)
      adapter.close = async () => {
        await close()
        await lease.dispose()
      }
      return Object.assign(adapter, {
        context: async () => sessionContext({ remoteId: adapter.id, file: join(appDataDirectory, 'conversation_summaries.db') }),
      })
    } catch (error) {
      if (!running) await lease.dispose()
      throw error
    }
  }
  if (options.agyDsh) {
    const home = options.env?.HOME || defaultHome
    const historyDirectory = options.historyDirectory ?? ideHistory ?? dataDirectory(home)
    const { appDataDirectory, cleanup } = prepareAgyDshSessionDirectory({ home, historyDirectory })
    try {
      const adapter = await startAgy({ ...options, appDataDirectory })
      const close = adapter.close
      let closing: ReturnType<typeof close> | undefined
      adapter.close = () => closing ??= Promise.resolve().then(close).finally(cleanup)
      return Object.assign(adapter, {
        context: async () => sessionContext({ remoteId: adapter.id, file: join(historyDirectory, 'conversation_summaries.db') }),
      })
    } catch (error) {
      cleanup()
      throw error
    }
  }
  const adapter = await startAgy({ ...options, appDataDirectory: ideHistory })
  const contextFile = ideHistory && join(ideHistory, 'conversation_summaries.db')
  return Object.assign(adapter, {
    context: async () => sessionContext({ remoteId: adapter.id, home: options.env?.HOME,
      ...(contextFile ? { file: contextFile } : {}) }),
  })
}

export const engine = {
  chatTool: true,
  dshLaunchOptions: (binding: NonNullable<AgyLaunch['agyDsh']>) => ({ agyDsh: binding }),
  id: 'agy',
  fixedOAuthConfigs: true,
  label: 'Antigravity',
  terminalResumeArgs({remoteId, profileId, historyProfileId}: Pick<TerminalResumeContext, 'remoteId' | 'profileId' | 'historyProfileId'>) {
    if (profileId === 'default' && historyProfileId === 'default' && nativeUuid.test(remoteId)) return ['agy','--conversation',remoteId] as const
  },
  composerVersion: 2,
  transcriptVersion: 13,
  summarize: summarizeViaAgyCli,
  isolation: {
    env: (dir: string) => agyPrivateEnv(dir),
    prepareHome(dir: string) {
      const env = agyPrivateEnv(dir)
      for (const path of [env.XDG_CONFIG_HOME, env.APPDATA, env.LOCALAPPDATA]) {
        if (path) mkdirSync(path, { recursive: true, mode: 0o700 })
      }
    },
    nativeRoot: (home: string) => dataDirectory(home),
    isolatedRoot: (dir: string) => dataDirectory(dir),
  },
  assets: {
    skills: { mode: 'dir' as const, dir: (home: string) => join(home, '.gemini', 'config', 'skills') },
    instructions: { file: (home: string) => join(home, '.gemini', 'config', 'GEMINI.md') },
    mcpConfig: { file: (home: string) => join(home, '.gemini', 'config', 'mcp_config.json'), format: 'json' as const },
  },
  meta: { accentColor: '#7396ec' },
  capabilities: {
    fileUriLinks: true,
    dynamicCatalog: true,
    titleModel: true,
    deferredSteeringHistory: true,
    sessionConfig: true,
  },
  ...agyCliAdmin,
  readableRoots: ({ home = homedir() } = {}) => [...new Set([dataDirectory(home), agyIdeDataDirectory(home)])],
  start: startSession,
  reviewArtifacts: listAgyReviewArtifacts,
  lastUserInputAt: lastAgyUserInputAt,
  forkCapability: 'negotiated' as const,
  async fork({ sourceId, ...options }: Launch & { sourceId: string }) {
    if (!nativeUuid.test(sourceId)) throw new Error('A native Antigravity session ID is required to fork')
    return startSession({ ...options, forkFrom: sourceId })
  },
  replayHistory: true,
  resumeEmpty: true,
  accountUsage: agyAccountUsage,
  async rename({ remoteId, title, signal, env }: Remote & { title: string }) {
    signal?.throwIfAborted()
    if (typeof title !== 'string' || !title.trim() || title.length > 256 || !title.isWellFormed()) throw new Error('Invalid AGY session title')
    writeAgyTitle(conversationDirectory(remoteId,env?.HOME), remoteId, title, signal)
  },
  async setArchived({ remoteId, archived, signal, env }: Remote & { archived: boolean }) {
    signal?.throwIfAborted()
    if (typeof archived !== 'boolean') throw new Error('An AGY archive state is required')
    writeAgyArchive(conversationDirectory(remoteId,env?.HOME), remoteId, archived, signal)
  },
  supportsDelete: supportsAgyDelete,
  checksDeleteOnLaunch: true,
  async deleteSession({ remoteId, signal, env }: Remote) {
    signal?.throwIfAborted()
    const directory = conversationDirectory(remoteId, env?.HOME)
    await deleteAgySession({ remoteId, directory, signal, env })
  },
  history,
}

export default engine
