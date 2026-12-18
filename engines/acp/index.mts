import type { DshConnection, EngineEvents, EngineStartContext, PermissionEngineDefinition } from '../types.mjs'
import { startAcpSession, type AcpMcpServer } from './client.mjs'
import { createAcpHistory } from './history.mjs'

type AcpStartContext = EngineStartContext<keyof EngineEvents>
type AcpForkContext = Parameters<NonNullable<PermissionEngineDefinition['fork']>>[0]

export interface AcpEngineOptions {
  readonly id: string
  readonly label: string
  readonly command: string
  readonly args?: readonly string[] | ((context: AcpStartContext | AcpForkContext) => readonly string[])
  readonly env?: Readonly<Record<string, string | undefined>> | ((context: AcpStartContext | AcpForkContext) => NodeJS.ProcessEnv | undefined)
  readonly mcpServers?: readonly AcpMcpServer[] | ((context: AcpStartContext | AcpForkContext) => readonly AcpMcpServer[])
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
  /** Auto-discover CLI sessions via ACP `session/list` + `session/load` when no custom `history` is provided. Defaults to `true`. */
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

function resolveArgs(args: AcpEngineOptions['args'], context: AcpStartContext | AcpForkContext) {
  if (typeof args === 'function') return args(context)
  return args ?? ['acp']
}

function defaultDshEnv(dsh: DshConnection): NodeJS.ProcessEnv {
  switch (dsh.protocol) {
    case 'anthropic-messages':
      return { ANTHROPIC_BASE_URL: dsh.baseUrl, ANTHROPIC_API_KEY: dsh.token, ANTHROPIC_MODEL: dsh.controls.model }
    case 'openai-responses':
      return { OPENAI_BASE_URL: `${dsh.baseUrl}/v1`, OPENAI_API_KEY: dsh.token }
    case 'google-generative-ai':
      return { GOOGLE_GEMINI_BASE_URL: dsh.baseUrl, GEMINI_API_KEY: dsh.token }
  }
}

function contextDsh(context: AcpStartContext | AcpForkContext): DshConnection | undefined {
  return 'dsh' in context ? context.dsh : undefined
}

function resolveEnv(env: AcpEngineOptions['env'], context: AcpStartContext | AcpForkContext): NodeJS.ProcessEnv | undefined {
  const dsh = contextDsh(context)
  const dshDefaults = dsh ? defaultDshEnv(dsh) : undefined
  const configured = typeof env === 'function' ? env(context) : env
  if (!dshDefaults && !configured && !context.env) return undefined
  return { ...dshDefaults, ...configured, ...context.env }
}

function resolveMcpServers(servers: AcpEngineOptions['mcpServers'], context: AcpStartContext | AcpForkContext) {
  if (typeof servers === 'function') return servers(context)
  return servers ?? []
}

/**
 * Create a Direct Chat engine backed by any Agent Client Protocol (ACP) stdio CLI.
 */
export function createAcpEngine(options: AcpEngineOptions): PermissionEngineDefinition {
  const {
    id, label, command, args, env, mcpServers, requestTimeoutMs,
    forkCapability = 'negotiated',
    replayHistory = true,
    localArchive = true,
    acpHistory = true,
    history,
    ...rest
  } = options
  if (typeof command !== 'string' || !command.trim()) {
    throw new Error('createAcpEngine requires a non-empty command')
  }
  const resolvedHistory = history ?? (acpHistory
    ? createAcpHistory({
      label,
      command,
      args: Array.isArray(args) ? args : ['acp'],
      env: typeof env === 'function' ? undefined : env,
      timeoutMs: requestTimeoutMs ? Math.min(requestTimeoutMs, 15_000) : 10_000,
    })
    : undefined)
  const definition: PermissionEngineDefinition = {
    ...rest,
    id,
    label,
    replayHistory,
    localArchive,
    ...(resolvedHistory ? { history: resolvedHistory } : {}),
    ...(forkCapability === 'negotiated' ? { forkCapability } : {}),
    start(context) {
      return startAcpSession({
        label,
        command,
        args: resolveArgs(args, context),
        cwd: context.cwd,
        env: resolveEnv(env, context),
        dsh: context.dsh,
        resumeId: context.resumeId,
        replayHistory: context.replayHistory,
        mcpServers: resolveMcpServers(mcpServers, context),
        requestTimeoutMs,
        signal: context.signal,
        emit: context.emit,
      })
    },
    ...(forkCapability === 'negotiated' ? {
      fork(context) {
        return startAcpSession({
          label,
          command,
          args: resolveArgs(args, context),
          cwd: context.cwd,
          env: resolveEnv(env, context),
          dsh: contextDsh(context),
          forkFrom: context.sourceId,
          mcpServers: resolveMcpServers(mcpServers, context),
          requestTimeoutMs,
          signal: context.signal,
          emit: context.emit,
        })
      },
    } : {}),
  }
  return definition
}
