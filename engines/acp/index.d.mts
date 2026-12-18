import type { EngineEvents, EngineSessionConfigAdapter, EngineStartContext, PermissionEngineDefinition } from '../types.mjs'

export type AcpMcpServer =
  | {
    readonly type?: 'stdio'
    readonly name: string
    readonly command: string
    readonly args?: readonly string[]
    readonly env?: readonly { readonly name: string; readonly value: string }[]
  }
  | {
    readonly type: 'http' | 'sse'
    readonly name: string
    readonly url: string
    readonly headers?: readonly { readonly name: string; readonly value: string }[]
  }

export type AcpSkillsDirConfig =
  | {
    readonly env: string
    readonly subdir?: string
  }
  | ((context: { readonly dir: string; readonly skills: readonly { readonly name: string; readonly path: string }[] }) => Readonly<Record<string, string | undefined>>)

type AcpStartContext = EngineStartContext<keyof EngineEvents>
type AcpForkContext = Parameters<NonNullable<PermissionEngineDefinition['fork']>>[0]

export interface AcpEngineOptions {
  readonly id: string
  readonly label: string
  readonly command: string
  readonly args?: readonly string[] | ((context: AcpStartContext | AcpForkContext) => readonly string[])
  readonly env?: Readonly<Record<string, string | undefined>> | ((context: AcpStartContext | AcpForkContext) => NodeJS.ProcessEnv | undefined)
  readonly mcpServers?: readonly AcpMcpServer[] | ((context: AcpStartContext | AcpForkContext) => readonly AcpMcpServer[])
  readonly skillsDir?: AcpSkillsDirConfig
  readonly sessionConfigAdapter?: EngineSessionConfigAdapter
  readonly requestTimeoutMs?: number
  readonly meta?: PermissionEngineDefinition['meta']
  readonly capabilities?: PermissionEngineDefinition['capabilities']
  readonly dshProtocol?: PermissionEngineDefinition['dshProtocol']
  readonly sharedHistoryEnv?: PermissionEngineDefinition['sharedHistoryEnv']
  readonly isolation?: PermissionEngineDefinition['isolation']
  readonly summarize?: PermissionEngineDefinition['summarize']
  readonly terminalResumeArgs?: PermissionEngineDefinition['terminalResumeArgs']
  readonly resumeEmpty?: boolean
  readonly replayHistory?: boolean
  readonly localArchive?: boolean
  readonly forkCapability?: 'negotiated' | false
  readonly acpHistory?: boolean
  readonly history?: PermissionEngineDefinition['history']
  readonly setArchived?: PermissionEngineDefinition['setArchived']
  readonly deleteSession?: PermissionEngineDefinition['deleteSession']
  readonly supportsDelete?: PermissionEngineDefinition['supportsDelete']
  readonly rename?: PermissionEngineDefinition['rename']
  readonly accountUsage?: PermissionEngineDefinition['accountUsage']
  readonly resetUrl?: PermissionEngineDefinition['resetUrl']
  readonly consumeResetCredit?: PermissionEngineDefinition['consumeResetCredit']
}

export declare function createAcpEngine(options: AcpEngineOptions): PermissionEngineDefinition
