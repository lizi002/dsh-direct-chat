import type { AuxiliaryModel } from '@deepseek-ai/dsh-auxiliary-model'
import { normalizeCwdKey } from '../shared/workspace-path.mjs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { DirectChatService, EngineRegistryConfig } from '../engines/registry-types.mjs'
import type { createDshGateway } from './dsh-gateway.mjs'
import type { resolveDshMessage } from './dsh-message-source.mjs'
import type { DshChatHost } from './dsh-chat-tool.mjs'
import type { deliverDshMessage } from './dsh-message-target.mjs'
import type { readNativeSessionForHandoff } from './handoff-messages.mjs'
import type { HandoffNativeHost } from './handoff-http.mjs'
import type { NativeHandoffHost } from './native-handoff-bridge.mjs'
import type { createSessionLaunch } from './session-launch.mjs'
import type { handleTerminal } from './session-terminal.mjs'
import type { sendDocument } from './workspace-file.mjs'

export type PluginConfig = EngineRegistryConfig & {
  nativeEndpoints?: unknown
  sessionConfigs?: Parameters<typeof createSessionLaunch>[0]['presets']
}

type Summary = {
  sessionId: string; cwd: string; blank?: boolean; origin?: string; formatStatus?: string; running?: boolean
  updatedAt: number; projections?: { values?: { title?: string } }
}
export type NativeWorkspaceRecord = {
  readonly id?: string
  readonly defaultEnvironmentId?: string
  readonly sessionIds?: readonly string[]
  attachSession?(sessionId: SessionId): void | Promise<void>
}
export type NativeWorkspaceRegistry = {
  readonly environments?: {
    mainDirectory?(id: string): string
    get?(id: string): { readonly resources: readonly { readonly path: string }[] } | undefined
  }
  list?(): readonly NativeWorkspaceRecord[] | undefined
  create?(path: string): NativeWorkspaceRecord | undefined | Promise<NativeWorkspaceRecord | undefined>
  readonly archivedSessionIds?: readonly string[]
}
export function nativeWorkspacePath(
  registry: Pick<NativeWorkspaceRegistry, 'environments'> | undefined,
  workspace: Pick<NativeWorkspaceRecord, 'defaultEnvironmentId'> | undefined,
): string | undefined {
  const envId = workspace?.defaultEnvironmentId
  if (!envId || !registry?.environments) return undefined
  if (typeof registry.environments.mainDirectory === 'function') {
    try { return registry.environments.mainDirectory(envId) } catch { return undefined }
  }
  return registry.environments.get?.(envId)?.resources?.[0]?.path
}

export function nativeWorkspacePaths(
  registry: Pick<NativeWorkspaceRegistry, 'environments'> | undefined,
  workspace: Pick<NativeWorkspaceRecord, 'defaultEnvironmentId'> | undefined,
): string[] {
  const envId = workspace?.defaultEnvironmentId
  if (!envId || !registry?.environments) return []
  const paths: string[] = []
  const seen = new Set<string>()
  const push = (value: unknown) => {
    if (typeof value !== 'string' || !value) return
    const key = normalizeCwdKey(value)
    if (!key || seen.has(key)) return
    seen.add(key)
    paths.push(value)
  }
  push(nativeWorkspacePath(registry, workspace))
  for (const resource of registry.environments.get?.(envId)?.resources ?? []) {
    push(resource?.path)
  }
  return paths
}

export function nativeWorkspaceForPath(
  registry: Pick<NativeWorkspaceRegistry, 'environments' | 'list'> | undefined,
  cwd: string,
): { workspace: NativeWorkspaceRecord; mainPath: string; paths: string[] } | undefined {
  const targetKey = normalizeCwdKey(cwd)
  if (!targetKey || !registry?.list) return undefined
  const items = registry.list() ?? []
  let secondary: { workspace: NativeWorkspaceRecord; mainPath: string; paths: string[] } | undefined
  for (const workspace of items) {
    const paths = nativeWorkspacePaths(registry, workspace)
    if (!paths.length) continue
    const mainPath = paths[0]
    if (normalizeCwdKey(mainPath) === targetKey) return { workspace, mainPath, paths }
    if (!secondary && paths.some(path => normalizeCwdKey(path) === targetKey)) {
      secondary = { workspace, mainPath, paths }
    }
  }
  return secondary
}

type Office = Parameters<typeof sendDocument>[4]['officeKit']
type Services = Pick<Parameters<typeof readNativeSessionForHandoff>[0], 'sessions' | 'sessionQuery'> & {
  officeKit?: Office; officeToPdf?: Office
  auxiliaryModel?: AuxiliaryModel
  workspaceRegistry?: NativeWorkspaceRegistry
  sessionController?: { list(options: object, signal: AbortSignal): Promise<{ items: readonly Summary[] }> }
} & HandoffNativeHost

export type PluginHost = Services & DshChatHost & Parameters<typeof createDshGateway>[0] & Parameters<typeof handleTerminal>[0]['ctx'] &
  Parameters<typeof deliverDshMessage>[0] & Parameters<typeof resolveDshMessage>[0] & NativeHandoffHost<string> & {
    get?<K extends keyof Services>(key: K): Services[K]
    root?: { get?<K extends keyof HandoffNativeHost>(key: K): HandoffNativeHost[K] }
    inject?(deps: readonly string[], callback: (child: {
      auxiliaryModel?: AuxiliaryModel
      effect(start: () => (() => void | Promise<void>)): void
    }) => void): void
    effect(start: () => () => Promise<void>): void
    provide?(name: 'directChat', value: DirectChatService): (() => void) | void
    on?(event: 'domain/changed', listener: (change: { domain:string; table:string; operation:string; value?:unknown }) => void): () => void
    connection: { admit(req: IncomingMessage): { rejection?: number; peer?: { principal: { kind: string } } } }
    webServer: { register(route: {
      kind: 'prefix'; path: string; handler(req: IncomingMessage, res: ServerResponse): Promise<void>
    }): () => void }
  }

export function nativeHandoffHost(ctx: PluginHost): HandoffNativeHost {
  function service<K extends keyof HandoffNativeHost>(key: K): HandoffNativeHost[K] {
    try { return (ctx.root ? ctx.root.get?.(key) : ctx.get?.(key)) ?? ctx[key] } catch { return ctx[key] }
  }
  return { agents: service('agents'), sessionData: service('sessionData'), workspaceRegistry: service('workspaceRegistry'), agentDefaultModel: service('agentDefaultModel') }
}
