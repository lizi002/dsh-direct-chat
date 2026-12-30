import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, normalize } from 'node:path'
import type { DshConnection, EngineEvents, EngineSessionConfigAdapter, EngineStartContext, PermissionEngineDefinition } from '../types.mjs'
import {
  startAcpSession, createAcpToolNormalizer, createReplayAccumulator, extractAcpPlanEntries, normalizeAcpTurnUsage,
  type AcpCapabilities, type AcpExtensionContext, type AcpInitializeReply, type AcpMcpServer, type AcpPlanEntry,
  type AcpPromptBlock, type AcpReplayOptions, type AcpRequestFn, type AcpSessionHooks, type AcpSessionLaunch,
  type AcpSessionReply, type AcpToolNormalizerState, type AcpTurnReply,
} from './client.mjs'
export { startAcpSession, createAcpToolNormalizer, createReplayAccumulator, extractAcpPlanEntries, normalizeAcpTurnUsage }
export type {
  AcpCapabilities, AcpExtensionContext, AcpInitializeReply, AcpMcpServer, AcpPlanEntry,
  AcpPromptBlock, AcpReplayOptions, AcpRequestFn, AcpSessionHooks, AcpSessionLaunch,
  AcpSessionReply, AcpToolNormalizerState, AcpTurnReply,
}
import { createAcpHistory } from './history.mjs'

type AcpStartContext = EngineStartContext<keyof EngineEvents>
type AcpForkContext = Parameters<NonNullable<PermissionEngineDefinition['fork']>>[0]

const ACP_LAUNCH_MCP_KEY = '__DSH_ACP_SESSION_MCP_TOKEN__'

export type AcpSkillsDirConfig =
  | {
    /** Environment variable pointing to the isolated root directory (e.g. 'XDG_CONFIG_HOME' or 'OPENCODE_CONFIG_DIR'). */
    readonly env: string
    /** Optional relative subdirectory inside the root where selected SKILL.md folders are symlinked (e.g. 'opencode/skills' or 'skills'). */
    readonly subdir?: string
  }
  | ((context: { readonly dir: string; readonly skills: readonly { readonly name: string; readonly path: string }[] }) => Readonly<Record<string, string | undefined>>)

export interface AcpEngineOptions {
  readonly id: string
  readonly label: string
  readonly command: string
  readonly args?: readonly string[] | ((context: AcpStartContext | AcpForkContext) => readonly string[])
  readonly env?: Readonly<Record<string, string | undefined>> | ((context: AcpStartContext | AcpForkContext) => NodeJS.ProcessEnv | undefined)
  readonly mcpServers?: readonly AcpMcpServer[] | ((context: AcpStartContext | AcpForkContext) => readonly AcpMcpServer[])
  /**
   * Enable Direct Chat named session configurations (selected SKILL.md folders + MCP subset)
   * by mounting selected skills into an isolated temp directory exposed via this env mapping,
   * while forwarding selected MCP servers via ACP's native `mcpServers` parameter.
   */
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
  const merged = { ...dshDefaults, ...configured, ...context.env }
  delete merged[ACP_LAUNCH_MCP_KEY]
  return merged
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function convertSessionMcpServers(mcpServers: Readonly<Record<string, unknown>>): AcpMcpServer[] {
  const out: AcpMcpServer[] = []
  for (const [name, raw] of Object.entries(mcpServers)) {
    if (!isRecord(raw)) continue
    const type = raw.type
    if ((type === 'http' || type === 'sse') && typeof raw.url === 'string' && raw.url) {
      const headers = isRecord(raw.headers)
        ? Object.entries(raw.headers)
          .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
          .map(([k, v]) => ({ name: k, value: v }))
        : undefined
      out.push({ type, name, url: raw.url, ...(headers?.length ? { headers } : {}) })
    } else if (typeof raw.command === 'string' && raw.command) {
      const args = Array.isArray(raw.args) ? raw.args.filter((a): a is string => typeof a === 'string') : undefined
      const env = isRecord(raw.env)
        ? Object.entries(raw.env)
          .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
          .map(([k, v]) => ({ name: k, value: v }))
        : undefined
      out.push({
        type: 'stdio',
        name,
        command: raw.command,
        ...(args?.length ? { args } : {}),
        ...(env?.length ? { env } : {}),
      })
    }
  }
  return out
}

function safeSubdir(subdir: string | undefined): string {
  if (!subdir) return ''
  const cleaned = normalize(subdir).replace(/^[/\\]+/, '')
  if (!cleaned || cleaned === '.' || cleaned.split(/[/\\]/).includes('..')) {
    throw new Error('skillsDir.subdir must be a relative path inside the isolated root')
  }
  return cleaned
}

function createSkillsDirAdapter(
  skillsDir: AcpSkillsDirConfig,
  pendingMcp: Map<string, AcpMcpServer[]>,
  allowDsh = false,
): EngineSessionConfigAdapter {
  const subdir = typeof skillsDir === 'function' ? '' : safeSubdir(skillsDir.subdir)
  const symlinkType = process.platform === 'win32' ? 'junction' : 'dir'
  return {
    supportsSource: ({ kind }) => kind !== 'dsh' || allowDsh,
    prepareLaunch({ skills, mcpServers }) {
      const root = mkdtempSync(join(tmpdir(), 'dsh-acp-skills-'))
      const token = randomUUID()
      const convertedMcp = convertSessionMcpServers(mcpServers)
      try {
        const target = subdir ? join(root, subdir) : root
        mkdirSync(target, { recursive: true, mode: 0o700 })
        for (const skill of skills) {
          if (!skill.name || skill.name === '.' || skill.name === '..' || /[/\\]/.test(skill.name)) continue
          symlinkSync(skill.path, join(target, skill.name), symlinkType)
        }
        const envVars = typeof skillsDir === 'function'
          ? skillsDir({ dir: target, skills })
          : { [skillsDir.env]: root }
        if (convertedMcp.length) pendingMcp.set(token, convertedMcp)
        return {
          env: {
            ...envVars,
            ...(convertedMcp.length ? { [ACP_LAUNCH_MCP_KEY]: token } : {}),
          },
          cleanup() {
            pendingMcp.delete(token)
            try { rmSync(root, { recursive: true, force: true }) } catch {}
          },
        }
      } catch (error) {
        pendingMcp.delete(token)
        try { rmSync(root, { recursive: true, force: true }) } catch {}
        throw error
      }
    },
  }
}

function resolveMcpServers(
  servers: AcpEngineOptions['mcpServers'],
  context: AcpStartContext | AcpForkContext,
  pendingMcp: Map<string, AcpMcpServer[]>,
) {
  const base = typeof servers === 'function' ? servers(context) : (servers ?? [])
  const token = context.env?.[ACP_LAUNCH_MCP_KEY]
  const sessionMcp = typeof token === 'string' ? pendingMcp.get(token) : undefined
  if (typeof token === 'string') pendingMcp.delete(token)
  if (!sessionMcp?.length) return base
  const merged = new Map<string, AcpMcpServer>()
  for (const s of base) merged.set(s.name, s)
  for (const s of sessionMcp) merged.set(s.name, s)
  return [...merged.values()]
}

/**
 * Create a Direct Chat engine backed by any Agent Client Protocol (ACP) stdio CLI.
 */
export function createAcpEngine(options: AcpEngineOptions): PermissionEngineDefinition {
  const {
    id, label, command, args, env, mcpServers, skillsDir, sessionConfigAdapter, requestTimeoutMs,
    transformToolUpdate, transformUserText, autoApprovePermission, transformStartupError,
    capabilities,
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
  const pendingMcp = new Map<string, AcpMcpServer[]>()
  const resolvedConfigAdapter = sessionConfigAdapter ?? (skillsDir ? createSkillsDirAdapter(skillsDir, pendingMcp, Boolean(options.dshProtocol)) : undefined)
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
    capabilities: {
      cacheWriteOptional: true,
      ...(resolvedConfigAdapter ? { sessionConfig: true } : {}),
      ...capabilities,
    },
    ...(resolvedConfigAdapter ? { sessionConfigAdapter: resolvedConfigAdapter } : {}),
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
        mcpServers: resolveMcpServers(mcpServers, context, pendingMcp),
        requestTimeoutMs,
        transformUserText,
        autoApprovePermission,
        ...(transformToolUpdate ? {
          createToolNormalizer: () => {
            const base = createAcpToolNormalizer()
            return rawUpdate => transformToolUpdate(rawUpdate, base(rawUpdate))
          },
        } : {}),
        ...(transformStartupError ? { hooks: { onStartupError: transformStartupError } } : {}),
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
          mcpServers: resolveMcpServers(mcpServers, context, pendingMcp),
          requestTimeoutMs,
          transformUserText,
          autoApprovePermission,
          ...(transformToolUpdate ? {
            createToolNormalizer: () => {
              const base = createAcpToolNormalizer()
              return rawUpdate => transformToolUpdate(rawUpdate, base(rawUpdate))
            },
          } : {}),
          ...(transformStartupError ? { hooks: { onStartupError: transformStartupError } } : {}),
          signal: context.signal,
          emit: context.emit,
        })
      },
    } : {}),
  }
  return definition
}
