import type { DshConnection, EngineEmit, EngineEvents, EngineMedia, EngineOption, EngineSession, EngineSessionConfigAdapter, EngineStartContext, PermissionEngineDefinition } from '../types.mjs'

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

export type AcpPlanEntry = { content: string; status: 'pending' | 'in_progress' | 'completed'; priority: 'medium' }
export type AcpPromptBlock = Pick<EngineMedia, 'type' | 'mimeType' | 'data'> | { type: 'text'; text: string }
export type AcpCapabilities = { image: boolean; audio: boolean; imageMimeTypes?: readonly string[]; fork?: boolean }

export type AcpSessionReply = {
  sessionId?: string
  configOptions?: Record<string, unknown>[]
  models?: { currentModelId?: unknown; availableModels?: readonly { modelId?: unknown; name?: unknown; description?: unknown }[] }
  modes?: { currentModeId?: unknown; availableModes?: readonly { id?: unknown; name?: unknown; description?: unknown }[] }
}

export type AcpTurnReply = {
  stopReason?: string
  usage?: Partial<Record<'totalTokens' | 'inputTokens' | 'outputTokens' | 'cachedReadTokens' | 'cachedWriteTokens' | 'thoughtTokens', number>>
}

export type AcpInitializeReply = {
  protocolVersion?: number
  agentInfo?: { name?: string; version?: string }
  authMethods?: readonly { id?: string; name?: string; description?: string }[]
  agentCapabilities?: {
    promptCapabilities?: { image?: boolean; audio?: boolean }
    mcpCapabilities?: { http?: boolean; sse?: boolean }
    loadSession?: boolean
    sessionCapabilities?: { fork?: unknown; load?: unknown; close?: unknown; list?: unknown; resume?: unknown }
    session_capabilities?: { fork?: unknown; load?: unknown; close?: unknown; list?: unknown; resume?: unknown }
    _meta?: Record<string, unknown>
  }
}

export type AcpRequestFn = (method: string, params: Record<string, unknown>, timeout?: number, explicitId?: number | string) => Promise<unknown>

export interface AcpReplayOptions {
  readonly normalizeUpdate?: (update: Record<string, unknown>) => Record<string, unknown>
  readonly transformUserText?: (text: string) => string
  readonly extractPlanEntries?: (rawUpdate: Record<string, unknown>, normalized: Record<string, unknown>) => AcpPlanEntry[] | undefined
}

export interface AcpToolNormalizerState {
  readonly turnActive: boolean
  readonly replaying: boolean
  readonly onPlan?: (entries: AcpPlanEntry[]) => void
}

export interface AcpExtensionContext {
  readonly sessionId: string
  readonly request: AcpRequestFn
  readonly nextRequestId: () => number
  readonly hasPending: (id: number | string) => boolean
  readonly deletePending: (id: number | string) => boolean
  readonly promptContent: (text: string, attachments?: readonly EngineMedia[]) => AcpPromptBlock[]
  readonly requireOpen: () => void
  readonly isTurnSent: () => boolean
  readonly isTurnCancelled: () => boolean
}

export interface AcpSessionHooks {
  onInitialize?(reply: AcpInitializeReply): Promise<void> | void
  onSessionReady?(session: AcpSessionReply | undefined, ctx: {
    sessionId: string
    request: AcpRequestFn
    isTurnActive: () => boolean
    replayForkUpdates: () => void
  }): Promise<void> | void
  onUpdate?(params: { sessionId?: string; update: Record<string, unknown> }, ctx: { replaying: boolean; turnActive: boolean }): { handled?: boolean; update?: Record<string, unknown> } | void
  getOptions?(): EngineOption[]
  configure?(configId: string, value: string): Promise<EngineOption[]>
  getCapabilities?(base: AcpCapabilities): AcpCapabilities
  isBusy?(): boolean
  beforePrompt?(content: readonly AcpPromptBlock[], ctx: { isCancelled: () => boolean; requireOpen: () => void }): Promise<void>
  onPromptResult?(result: AcpTurnReply, ctx: { isCancelled: () => boolean }): { handoffRpc?: Promise<AcpTurnReply>; skipUsage?: boolean } | void
  onTurnEnd?(): void
  onCancel?(): void
  onForkError?(error: unknown): unknown
  onStartupError?(error: unknown): unknown
  buildSession?(ctx: AcpExtensionContext): Partial<Pick<EngineSession, 'steer' | 'steeringConfirmation'>>
}

export interface AcpSessionLaunch {
  readonly label: string
  readonly processLabel?: string
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env?: NodeJS.ProcessEnv
  readonly dsh?: DshConnection
  readonly resumeId?: string
  readonly forkFrom?: string
  readonly replayHistory?: boolean
  readonly mcpServers?: readonly AcpMcpServer[]
  readonly requestTimeoutMs?: number
  readonly resumeMethod?: 'negotiated' | 'resume'
  readonly closeAlways?: boolean
  readonly redactTokens?: readonly (string | undefined)[]
  readonly signal?: AbortSignal
  readonly onSpawn?: (exited: Promise<true>, pid: number | undefined) => void
  readonly transformUserText?: (text: string) => string
  readonly createToolNormalizer?: () => (rawUpdate: Record<string, unknown>, state: AcpToolNormalizerState) => Record<string, unknown>
  readonly autoApprovePermission?: (params: EngineEvents['permission']) => string | undefined
  readonly hooks?: AcpSessionHooks
  readonly emit: EngineEmit<keyof EngineEvents>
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
  readonly assets?: PermissionEngineDefinition['assets']
  readonly requestTimeoutMs?: number
  readonly transformToolUpdate?: (rawUpdate: Record<string, unknown>, normalized: Record<string, unknown>) => Record<string, unknown>
  readonly transformUserText?: (text: string) => string
  readonly autoApprovePermission?: (params: EngineEvents['permission']) => string | undefined
  readonly transformStartupError?: (error: unknown) => unknown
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
export interface AcpSession {
  readonly id: string
  readonly options: EngineOption[]
  readonly capabilities: AcpCapabilities
  prompt(text: string, attachments?: readonly EngineMedia[]): Promise<{ stopReason: string }>
  configure(configId: string, value: string): Promise<EngineOption[]>
  approve(toolCallId: string, optionId: string): void
  elicit(id: string, response?: { action?: string; content?: unknown }): void
  cancel(): void
  close(): Promise<void>
  readonly disconnected: Promise<true>
  steer?: NonNullable<EngineSession['steer']>
  steeringConfirmation?: EngineSession['steeringConfirmation']
}

export declare function startAcpSession(options: AcpSessionLaunch): Promise<AcpSession>
export declare function createAcpToolNormalizer(): (rawUpdate: Record<string, unknown>) => Record<string, unknown>
export declare function createReplayAccumulator(options?: AcpReplayOptions): {
  receive(rawUpdate: Record<string, unknown>): void
  finish(): { role: 'user' | 'assistant'; text: string; phase?: 'commentary'; thought?: string; plan?: readonly AcpPlanEntry[]; tools?: Record<string, unknown>[]; steps?: unknown[] }[]
}
export declare function extractAcpPlanEntries(title: unknown, rawInput: Record<string, unknown> | undefined): AcpPlanEntry[] | undefined
export declare function normalizeAcpTurnUsage(raw: AcpTurnReply['usage']): {
  counts: Record<string, number>
  footerUsage: ReturnType<typeof import('../common/turn-usage.mjs').turnUsage>
} | undefined
