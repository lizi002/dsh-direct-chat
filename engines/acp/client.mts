import { resolve } from 'node:path'
import { commandExecution, completeExecution } from '../../server/command-execution.mjs'
import { jsonFrame, jsonLines } from '../../server/json-lines.mjs'
import { pluginVersion } from '../../server/plugin-version.mjs'
import { metricCount, totalInput } from '../../server/persisted-metrics.mjs'
import { titlePrefix } from '../../server/preview-text.mjs'
import { toolDiffs, toolLocations, toolOutputText, toolRead, toolSearch } from '../../server/tool-preview.mjs'
import { resultText } from '../../server/tool-result-text.mjs'
import { spawnSessionCli } from '../common/cli-process.mjs'
import { turnUsage } from '../common/turn-usage.mjs'
import type { DshConnection, EngineEmit, EngineEvents, EngineMedia, EngineOption, EngineSession, EngineUpdate } from '../types.mjs'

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
export type AcpInitializeReply = Replies['initialize']
export type AcpSessionReply = SessionReply
export type AcpTurnReply = TurnReply
export type AcpRequestFn = <M extends keyof Replies>(method: M, params: Record<string, unknown>, timeout?: number, explicitId?: RequestId) => Promise<Replies[M]>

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
  readonly hasPending: (id: RequestId) => boolean
  readonly deletePending: (id: RequestId) => boolean
  readonly promptContent: (text: string, attachments?: readonly EngineMedia[]) => AcpPromptBlock[]
  readonly requireOpen: () => void
  readonly isTurnSent: () => boolean
  readonly isTurnCancelled: () => boolean
}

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
  readonly autoApprovePermission?: (params: Permission) => string | undefined
  readonly hooks?: AcpSessionHooks
  readonly emit: EngineEmit<keyof EngineEvents>
}

type RequestId = number | string
type PromptBlock = AcpPromptBlock
type Permission = EngineEvents['permission'] & { sessionId?: string }
type Elicitation = { sessionId?: string; mode?: string; elicitationId?: string; requestedSchema?: unknown; message?: string; url?: string; toolCallId?: string; kind?: string; planText?: string; _meta?: Record<string, unknown> }
type Frame = { id?: RequestId; method?: string; params?: unknown; result?: unknown; error?: { message?: string; code?: number } }
type RawOption = {
  id?: unknown; name?: unknown; category?: unknown; description?: unknown; type?: unknown
  currentValue?: unknown; options?: unknown
}
type LegacyModels = {
  currentModelId?: unknown
  availableModels?: readonly { modelId?: unknown; name?: unknown; description?: unknown }[]
}
type LegacyModes = {
  currentModeId?: unknown
  availableModes?: readonly { id?: unknown; name?: unknown; description?: unknown }[]
}
type SessionReply = { sessionId?: string; configOptions?: RawOption[]; models?: LegacyModels; modes?: LegacyModes }
type TurnReply = {
  stopReason?: string
  usage?: Partial<Record<'totalTokens' | 'inputTokens' | 'outputTokens' | 'cachedReadTokens' | 'cachedWriteTokens' | 'thoughtTokens', number>>
}
type Replies = {
  initialize: {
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
  'session/new': SessionReply
  'session/resume': SessionReply
  'session/load': SessionReply
  'session/fork': SessionReply
  'session/set_config_option': SessionReply
  'session/set_model': unknown
  'session/set_mode': unknown
  'session/close': unknown
  'session/prompt': TurnReply
}

const cancelledPermission = { outcome: { outcome: 'cancelled' } }
const controlUpdates = new Set(['available_commands_update', 'config_option_update', 'current_mode_update', 'session_info_update', 'usage_update'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function normalizeChoices(raw: unknown): EngineOption['options'] {
  if (!Array.isArray(raw)) return []
  const result: Array<{ value: string; name: string; description?: string } | { group: string; name: string; options: { value: string; name: string; description?: string }[] }> = []
  for (const item of raw) {
    if (!isRecord(item)) continue
    if (typeof item.value === 'string' && typeof item.name === 'string') {
      result.push({
        value: item.value,
        name: item.name,
        ...(typeof item.description === 'string' ? { description: item.description } : {}),
      })
    } else if (typeof item.group === 'string' && typeof item.name === 'string' && Array.isArray(item.options)) {
      const grouped = item.options
        .filter((opt): opt is Record<string, unknown> => isRecord(opt) && typeof opt.value === 'string' && typeof opt.name === 'string')
        .map(opt => ({
          value: opt.value as string,
          name: opt.name as string,
          ...(typeof opt.description === 'string' ? { description: opt.description } : {}),
        }))
      if (grouped.length) result.push({ group: item.group, name: item.name, options: grouped })
    }
  }
  return result
}

function normalizeOptions(raw: unknown): EngineOption[] {
  if (!Array.isArray(raw)) return []
  const out: EngineOption[] = []
  for (const item of raw) {
    if (!isRecord(item) || typeof item.id !== 'string' || typeof item.name !== 'string') continue
    if (item.type !== undefined && item.type !== 'select') continue
    const options = normalizeChoices(item.options)
    out.push({
      id: item.id,
      name: item.name,
      ...(typeof item.category === 'string' ? { category: item.category } : {}),
      ...(typeof item.description === 'string' ? { description: item.description } : {}),
      type: 'select',
      currentValue: typeof item.currentValue === 'string' ? item.currentValue : '',
      options,
    })
  }
  return out
}

function normalizeLegacySessionOptions(session: SessionReply | undefined): { options: EngineOption[]; legacy: boolean; hasOptions: boolean } {
  if (!session) return { options: [], legacy: false, hasOptions: false }
  if (Array.isArray(session.configOptions)) {
    return { options: normalizeOptions(session.configOptions), legacy: false, hasOptions: true }
  }
  const out: EngineOption[] = []
  if (isRecord(session.models) && Array.isArray(session.models.availableModels)) {
    const choices = session.models.availableModels
      .filter((item): item is Record<string, unknown> => isRecord(item) && typeof item.modelId === 'string' && typeof item.name === 'string')
      .map(item => ({
        value: item.modelId as string,
        name: item.name as string,
        ...(typeof item.description === 'string' ? { description: item.description } : {}),
      }))
    if (choices.length) {
      out.push({
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: typeof session.models.currentModelId === 'string' ? session.models.currentModelId : choices[0].value,
        options: choices,
      })
    }
  }
  if (isRecord(session.modes) && Array.isArray(session.modes.availableModes)) {
    const choices = session.modes.availableModes
      .filter((item): item is Record<string, unknown> => isRecord(item) && typeof item.id === 'string' && typeof item.name === 'string')
      .map(item => ({
        value: item.id as string,
        name: item.name as string,
        ...(typeof item.description === 'string' ? { description: item.description } : {}),
      }))
    if (choices.length) {
      out.push({
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        currentValue: typeof session.modes.currentModeId === 'string' ? session.modes.currentModeId : choices[0].value,
        options: choices,
      })
    }
  }
  return { options: out, legacy: out.length > 0, hasOptions: out.length > 0 }
}

function isDshManagedOption(option: EngineOption) {
  return option.id === 'model' || option.category === 'model' ||
    option.id === 'effort' || option.id === 'reasoning_effort' ||
    option.category === 'thought_level' || option.category === 'reasoning'
}

function buildDshOptions(dsh: DshConnection): EngineOption[] {
  const { controls } = dsh
  const out: EngineOption[] = []
  if (controls.models.length) {
    out.push({
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: controls.model,
      options: controls.models.map(item => ({ value: item.id, name: item.name })),
    })
  }
  if (controls.effort?.options.length) {
    out.push({
      id: 'reasoning_effort',
      name: 'Reasoning effort',
      category: 'thought_level',
      type: 'select',
      currentValue: controls.effort.currentValue,
      options: controls.effort.options,
    })
  }
  return out
}

function mergeSessionOptions(acpOptions: readonly EngineOption[], dsh?: DshConnection): EngineOption[] {
  if (!dsh) return [...acpOptions]
  return [...buildDshOptions(dsh), ...acpOptions.filter(option => !isDshManagedOption(option))]
}

function filterMcpServers(
  servers: readonly AcpMcpServer[],
  caps?: { http?: boolean; sse?: boolean },
): readonly AcpMcpServer[] {
  return servers.filter(server => {
    if (server.type === 'http') return caps?.http === true
    if (server.type === 'sse') return caps?.sse === true
    return true
  })
}

function chunkText(content: unknown): string {
  if (typeof content === 'string') return content
  if (isRecord(content) && content.type === 'text' && typeof content.text === 'string') return content.text
  if (Array.isArray(content)) return content.map(chunkText).join('')
  return ''
}

function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return undefined
}

function extractAcpContentText(content: unknown): string | undefined {
  if (!Array.isArray(content)) return resultText(content)
  const parts: string[] = []
  for (const item of content) {
    if (!isRecord(item)) continue
    if (item.type === 'content' && isRecord(item.content)) {
      const inner = item.content
      if (inner.type === 'text' && typeof inner.text === 'string') {
        parts.push(inner.text)
      } else if (inner.type === 'resource' && isRecord(inner.resource)) {
        const resText = firstNonEmptyString(inner.resource.text, inner.resource.uri)
        if (resText) parts.push(resText)
      } else if (inner.type === 'resource_link') {
        const linkText = firstNonEmptyString(inner.description, inner.title, inner.uri)
        if (linkText) parts.push(linkText)
      }
    } else if (item.type === 'text' && typeof item.text === 'string') {
      parts.push(item.text)
    } else if (item.type === 'resource' && isRecord(item.resource)) {
      const resText = firstNonEmptyString(item.resource.text, item.resource.uri)
      if (resText) parts.push(resText)
    } else if (item.type === 'resource_link') {
      const linkText = firstNonEmptyString(item.description, item.title, item.uri)
      if (linkText) parts.push(linkText)
    }
  }
  const joined = parts.join('\n').trim()
  return joined || undefined
}

function extractAcpToolOutput(rawOutput: unknown, content: unknown): string | undefined {
  if (typeof rawOutput === 'string') return rawOutput
  if (isRecord(rawOutput)) {
    const metadata = isRecord(rawOutput.metadata) ? rawOutput.metadata : undefined
    const direct = rawOutput.output ?? metadata?.output ?? rawOutput.content ?? rawOutput.text ?? rawOutput.body
      ?? rawOutput.markdown ?? rawOutput.result ?? rawOutput.response ?? rawOutput.summary
    if (typeof direct === 'string') return direct
    const fromDirect = resultText(direct)
    if (fromDirect) return fromDirect
    const stdout = typeof rawOutput.stdout === 'string' ? rawOutput.stdout : typeof metadata?.stdout === 'string' ? metadata.stdout : undefined
    const stderr = typeof rawOutput.stderr === 'string' ? rawOutput.stderr : typeof metadata?.stderr === 'string' ? metadata.stderr : undefined
    if (stdout !== undefined || stderr !== undefined) {
      return [stdout, stderr].filter((part): part is string => Boolean(part)).join('\n') || (stdout ?? stderr)
    }
  }
  return extractAcpContentText(content) ?? resultText(rawOutput)
}

function extractAcpToolError(rawUpdate: Record<string, unknown>, rawOutput: unknown, content: unknown): string | undefined {
  if (typeof rawUpdate.error === 'string' && rawUpdate.error.trim()) return rawUpdate.error.trim()
  if (isRecord(rawUpdate.error)) {
    const nested = firstNonEmptyString(rawUpdate.error.message, rawUpdate.error.detail)
    if (nested) return nested
  }
  if (isRecord(rawOutput)) {
    const metadata = isRecord(rawOutput.metadata) ? rawOutput.metadata : undefined
    const nestedErr = isRecord(rawOutput.error) ? firstNonEmptyString(rawOutput.error.message, rawOutput.error.detail) : rawOutput.error
    const metaErr = isRecord(metadata?.error) ? firstNonEmptyString(metadata.error.message, metadata.error.detail) : metadata?.error
    const err = firstNonEmptyString(nestedErr, rawOutput.message, rawOutput.stderr, metaErr, metadata?.message, rawOutput.output)
    if (err) return err
  }
  if (typeof rawOutput === 'string' && rawOutput.trim()) return rawOutput.trim()
  return extractAcpContentText(content)
}

export function normalizeAcpTurnUsage(raw: TurnReply['usage']) {
  if (!raw || typeof raw !== 'object') return undefined
  const rawInput = metricCount(raw.inputTokens) ? raw.inputTokens : undefined
  const rawOutput = metricCount(raw.outputTokens) ? raw.outputTokens : undefined
  const cacheReadTokens = metricCount(raw.cachedReadTokens) ? raw.cachedReadTokens : undefined
  const cacheWriteTokens = metricCount(raw.cachedWriteTokens) ? raw.cachedWriteTokens : undefined
  const reasoningTokens = metricCount(raw.thoughtTokens) ? raw.thoughtTokens : undefined
  const reportedTotal = metricCount(raw.totalTokens) ? raw.totalTokens : undefined
  const cacheSum = (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0)

  let inputTokens: number | undefined
  if (rawInput !== undefined) {
    if (reportedTotal !== undefined && rawOutput !== undefined) {
      const inclusiveMatches = rawInput >= cacheSum && (
        reportedTotal === rawInput + rawOutput ||
        (reasoningTokens !== undefined && reportedTotal === rawInput + rawOutput + reasoningTokens)
      )
      const exclusiveMatches = (
        reportedTotal === rawInput + cacheSum + rawOutput ||
        (reasoningTokens !== undefined && reportedTotal === rawInput + cacheSum + rawOutput + reasoningTokens)
      )
      if (inclusiveMatches && !exclusiveMatches) inputTokens = rawInput
      else if (exclusiveMatches) inputTokens = rawInput + cacheSum
      else inputTokens = rawInput >= cacheSum ? rawInput : rawInput + cacheSum
    } else {
      inputTokens = totalInput(rawInput, cacheReadTokens ?? 0, cacheWriteTokens ?? 0)
    }
  }

  let outputTokens = rawOutput
  if (rawOutput !== undefined && reasoningTokens !== undefined) {
    if (reportedTotal !== undefined && inputTokens !== undefined && reportedTotal === inputTokens + rawOutput + reasoningTokens) {
      outputTokens = rawOutput + reasoningTokens
    } else if (reportedTotal !== undefined && inputTokens !== undefined && reportedTotal === inputTokens + rawOutput) {
      outputTokens = rawOutput
    } else if (reasoningTokens > rawOutput) {
      outputTokens = rawOutput + reasoningTokens
    }
  }

  const counts = Object.fromEntries(
    Object.entries({ inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens })
      .filter(([, count]) => metricCount(count)),
  )
  if (!Object.keys(counts).length) return undefined
  return {
    counts,
    footerUsage: turnUsage({ inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens }),
  }
}

function extractAcpDiffs(content: unknown) {
  if (!Array.isArray(content)) return undefined
  const items: Array<{ path: string; oldText: string | null; newText: string }> = []
  for (const item of content) {
    if (!isRecord(item) || item.type !== 'diff' || typeof item.path !== 'string' || !item.path || typeof item.newText !== 'string') continue
    items.push({
      path: item.path,
      oldText: typeof item.oldText === 'string' ? item.oldText : null,
      newText: item.newText,
    })
  }
  return items.length ? toolDiffs(items) : undefined
}

function firstRawString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string') return value
  }
  return undefined
}

function acpInputPath(input: Record<string, unknown> | undefined) {
  return firstNonEmptyString(input?.filePath, input?.file_path, input?.path, input?.Path,
    input?.target_file, input?.TargetFile, input?.AbsolutePath)
}

function acpInputEdit(input: Record<string, unknown> | undefined, fallbackPath: string | undefined) {
  if (!input) return undefined
  const path = acpInputPath(input) ?? fallbackPath
  if (!path) return undefined
  const oldText = firstRawString(input.oldText, input.old_string, input.oldString, input.Target,
    input.TargetContent, input.target, input.old_str)
  const newText = firstRawString(input.newText, input.new_string, input.newString, input.Replacement,
    input.ReplacementContent, input.new_str, input.content, input.Content)
  if (newText === undefined) return undefined
  return { path, oldText: oldText === undefined ? null : oldText, newText }
}

function extractAcpInputDiffs(kind: string | undefined, input: Record<string, unknown> | undefined) {
  if (!input) return undefined
  const path = acpInputPath(input)
  if (!path) return undefined
  if (kind === 'write') {
    const content = firstRawString(input.content, input.contents, input.text, input.newText,
      input.new_string, input.newString, input.Content, input.ReplacementContent)
    return content === undefined ? undefined : toolDiffs([{ path, oldText: null, newText: content }])
  }
  if (kind !== 'edit') return undefined
  const list = Array.isArray(input.edits) ? input.edits
    : Array.isArray(input.Edits) ? input.Edits
      : Array.isArray(input.replacements) ? input.replacements
        : Array.isArray(input.ReplacementChunks) ? input.ReplacementChunks : undefined
  if (list) {
    const items = list
      .map(item => isRecord(item) ? acpInputEdit(item, path) : undefined)
      .filter((item): item is NonNullable<typeof item> => Boolean(item))
    return items.length ? toolDiffs(items) : undefined
  }
  const single = acpInputEdit(input, path)
  return single ? toolDiffs([single]) : undefined
}

function buildSearchOrFetchPreview(kind: string, title: string | undefined, rawInput: Record<string, unknown> | undefined, text: string) {
  const cleaned = text.trim()
  if (!cleaned) return undefined
  if (kind === 'fetch' || kind === 'read') {
    const lines = cleaned.split(/\r?\n/)
    const label = kind === 'read'
      ? (firstNonEmptyString(rawInput?.filePath, rawInput?.file_path, rawInput?.path, rawInput?.Path, title) ?? 'Read')
      : (firstNonEmptyString(rawInput?.url, rawInput?.Url, rawInput?.uri, title) ?? 'Fetch')
    const read = toolRead({
      label,
      lines: lines.map((line, index) => ({ number: index + 1, text: line })),
      totalLines: lines.length,
    }, true)
    return read ? { read } : undefined
  }
  if (kind === 'search') {
    const byFile = new Map<string, { lineNumber: number; line: string }[]>()
    for (const rawLine of cleaned.split(/\r?\n/)) {
      const match = /^((?:[A-Za-z]:)?[^:\s][^:]*):(\d+):(.*)$/.exec(rawLine)
      if (!match) continue
      const [, filePath, lineNo, contentLine] = match
      const lineNumber = Number(lineNo)
      if (!Number.isSafeInteger(lineNumber) || lineNumber < 1) continue
      const list = byFile.get(filePath) ?? []
      list.push({ lineNumber, line: contentLine })
      byFile.set(filePath, list)
    }
    if (byFile.size) {
      const search = toolSearch({
        kind: 'matches',
        files: [...byFile.entries()].map(([path, matches]) => ({ path, matches })),
      }, true)
      if (search) return { search }
    }
    const rawLines = cleaned.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    const isWeb = Boolean(title && /^(?:web[ _-]?search|search_web)\b/i.test(title))
    if (!isWeb && rawLines.length && rawLines.every(line => line.length <= 260 && !/\s{2,}/.test(line) && /[./\\]/.test(line) && !/^https?:\/\//i.test(line))) {
      const search = toolSearch({ kind: 'paths', paths: rawLines }, true)
      if (search) return { search }
    }
    const lines = cleaned.split(/\r?\n/)
    const label = firstNonEmptyString(rawInput?.query, rawInput?.Query, rawInput?.pattern, rawInput?.Pattern, rawInput?.search, title) ?? 'Search'
    const read = toolRead({
      label,
      lines: lines.map((line, index) => ({ number: index + 1, text: line })),
      totalLines: lines.length,
    }, true)
    return read ? { read } : undefined
  }
}

const acpPlanToolNames = /^(?:Run\s+)?(?:todowrite|todo_write|update_steps|update_plan|write_todos)$/i
const acpBareDetailKeys = ['skill', 'description', 'subagent_type', 'role', 'Role', 'action', 'Action', 'subject', 'task_id', 'taskId', 'query', 'url', 'name', 'title']

function parseAcpPlanList(raw: unknown): AcpPlanEntry[] | undefined {
  let list = raw
  if (typeof raw === 'string') {
    try { list = JSON.parse(raw) } catch { return undefined }
  }
  if (!Array.isArray(list)) return undefined
  const entries: AcpPlanEntry[] = []
  for (const item of list) {
    if (!isRecord(item)) continue
    const content = firstNonEmptyString(item.content, item.title, item.step)
    if (!content) continue
    const rawStatus = typeof item.status === 'string' ? item.status.toLowerCase() : ''
    const status: AcpPlanEntry['status'] = rawStatus === 'done' || rawStatus === 'completed'
      ? 'completed'
      : rawStatus === 'in_progress' || rawStatus === 'inprogress'
        ? 'in_progress'
        : 'pending'
    entries.push({ content, status, priority: 'medium' })
  }
  return entries.length ? entries : undefined
}

export function extractAcpPlanEntries(title: unknown, rawInput: Record<string, unknown> | undefined): AcpPlanEntry[] | undefined {
  if (!rawInput) return undefined
  const nameMatch = typeof title === 'string' && acpPlanToolNames.test(title.trim())
  const rawList = rawInput.todos ?? rawInput.steps ?? rawInput.plan
  if (!nameMatch && !Array.isArray(rawList)) return undefined
  return parseAcpPlanList(rawList)
}

export function createAcpToolNormalizer() {
  type Execution = ReturnType<typeof commandExecution>
  const toolMeta = new Map<string, { kind?: string; title?: string; rawInput?: Record<string, unknown>; execution?: Execution; hasLocations?: boolean }>()

  return function normalizeToolUpdate(rawUpdate: Record<string, unknown>): Record<string, unknown> {
    if (rawUpdate.sessionUpdate !== 'tool_call' && rawUpdate.sessionUpdate !== 'tool_call_update') {
      return rawUpdate
    }
    const baseUpdate = rawUpdate.sessionUpdate === 'tool_call_update'
      ? Object.fromEntries(Object.entries(rawUpdate).filter(([, value]) => value !== null && value !== undefined))
      : rawUpdate
    const toolCallId = typeof baseUpdate.toolCallId === 'string' ? baseUpdate.toolCallId : undefined
    const known = toolCallId ? toolMeta.get(toolCallId) : undefined
    const incomingInput = isRecord(baseUpdate.rawInput) && Object.keys(baseUpdate.rawInput).length > 0 ? baseUpdate.rawInput : undefined
    const rawInput = incomingInput ? { ...known?.rawInput, ...incomingInput } : known?.rawInput
    const rawOutput = baseUpdate.rawOutput
    const rawOutputObj = isRecord(rawOutput) ? rawOutput : undefined
    const metadata = rawOutputObj && isRecord(rawOutputObj.metadata) ? rawOutputObj.metadata : undefined
    const kind = typeof baseUpdate.kind === 'string' && baseUpdate.kind ? baseUpdate.kind : known?.kind
    const rawTitle = typeof baseUpdate.title === 'string' && baseUpdate.title.trim() ? baseUpdate.title.trim() : known?.title

    let resolvedTitle = rawTitle
    if (kind === 'search') {
      const query = firstNonEmptyString(rawInput?.query, rawInput?.Query, rawInput?.pattern, rawInput?.Pattern, rawInput?.search, rawInput?.q, rawInput?.glob)
      if (query) {
        if (!resolvedTitle) resolvedTitle = `Search: ${query}`
        else if (/^(?:web[ _-]?search|search_web)$/i.test(resolvedTitle)) resolvedTitle = `Web search: ${query}`
        else if (/^[A-Za-z_][A-Za-z0-9_-]*$/.test(resolvedTitle) && !resolvedTitle.includes(':')) resolvedTitle = `${resolvedTitle}: ${query}`
      }
    } else if (kind === 'fetch') {
      const url = firstNonEmptyString(rawInput?.url, rawInput?.Url, rawInput?.uri)
      if (url) {
        if (!resolvedTitle || /^(?:web[ _-]fetch|http[ _-]fetch)$/i.test(resolvedTitle)) resolvedTitle = `Fetch: ${url}`
        else if (/^[A-Za-z_][A-Za-z0-9_-]*$/.test(resolvedTitle) && !resolvedTitle.includes(':')) resolvedTitle = `${resolvedTitle}: ${url}`
      }
    }
    if (resolvedTitle && !resolvedTitle.includes(':') && (!kind || !['read', 'edit', 'write', 'delete', 'execute'].includes(kind))) {
      const bareMatch = /^(?:Run\s+)?([A-Za-z_][A-Za-z0-9_./-]*)$/.exec(resolvedTitle)
      if (bareMatch && rawInput) {
        const skill = firstNonEmptyString(rawInput.skill)
        const skillArgs = skill ? firstNonEmptyString(rawInput.args) : undefined
        const detail = skill
          ? (skillArgs ? `${skill} ${skillArgs}` : skill)
          : acpBareDetailKeys.map(key => firstNonEmptyString(rawInput[key])).find(Boolean)
        if (detail) {
          const clean = detail.replace(/\s+/g, ' ').trim()
          if (clean && clean.toLowerCase() !== bareMatch[1].toLowerCase()) {
            resolvedTitle = `${bareMatch[1]}: ${titlePrefix(clean, 80)}`
          }
        }
      }
    }

    const extra: Record<string, unknown> = {}
    if (resolvedTitle && resolvedTitle !== baseUpdate.title) extra.title = resolvedTitle
    if (kind && !baseUpdate.kind) extra.kind = kind

    const diffs = !baseUpdate.diffs
      ? extractAcpDiffs(baseUpdate.content) ?? extractAcpInputDiffs(kind, rawInput)
      : undefined
    if (diffs) extra.diffs = diffs

    const incomingLocations = Array.isArray(baseUpdate.locations) && baseUpdate.locations.length > 0
    if (!incomingLocations && !known?.hasLocations) {
      if (kind === 'read' || kind === 'edit' || kind === 'write' || kind === 'delete') {
        const path = firstNonEmptyString(rawInput?.filePath, rawInput?.file_path, rawInput?.path, rawInput?.Path, diffs?.[0]?.path)
        const line = typeof rawInput?.line === 'number' ? rawInput.line : typeof rawInput?.offset === 'number' ? rawInput.offset : undefined
        const locs = path ? toolLocations([{ path, ...(line ? { line } : {}) }]) : []
        if (locs.length) extra.locations = locs
      }
    }

    const rawCmd = typeof rawInput?.command === 'string' && rawInput.command ? rawInput.command : undefined
    const titleCmd = kind === 'execute' && resolvedTitle && !/^(?:execute|bash|sh|shell|run_command|terminal)$/i.test(resolvedTitle)
      ? resolvedTitle : undefined
    const command = rawCmd ?? titleCmd
    const stdout = rawOutputObj && typeof rawOutputObj.stdout === 'string' ? rawOutputObj.stdout
      : typeof metadata?.stdout === 'string' ? metadata.stdout : undefined
    const stderr = rawOutputObj && typeof rawOutputObj.stderr === 'string' ? rawOutputObj.stderr
      : typeof metadata?.stderr === 'string' ? metadata.stderr : undefined
    const output = extractAcpToolOutput(rawOutput, baseUpdate.content)
    const rawExit = rawOutputObj?.exitCode ?? rawOutputObj?.exit ?? metadata?.exitCode ?? metadata?.exit
    const exitCode = typeof rawExit === 'number' && Number.isSafeInteger(rawExit) ? rawExit : undefined

    let nextExecution = known?.execution
    if (baseUpdate.execution) {
      nextExecution = completeExecution(known?.execution, commandExecution(baseUpdate.execution))
      if (nextExecution) extra.execution = nextExecution
    } else if (kind === 'execute' || rawCmd || exitCode !== undefined || known?.execution) {
      const hasSplitStreams = stdout !== undefined || stderr !== undefined
      const patch = commandExecution({
        ...(command ? { command } : {}),
        ...(stdout !== undefined ? { stdout } : {}),
        ...(stderr !== undefined ? { stderr } : {}),
        ...(!hasSplitStreams && output !== undefined ? { output } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
      })
      nextExecution = completeExecution(known?.execution, patch)
      if (nextExecution) extra.execution = nextExecution
    }

    if (baseUpdate.status === 'failed' && typeof baseUpdate.error !== 'string') {
      const errText = extractAcpToolError(baseUpdate, rawOutput, baseUpdate.content)
      if (errText) extra.error = errText
    } else if (!nextExecution && baseUpdate.status !== 'failed' && !diffs && !baseUpdate.read && !baseUpdate.search && output) {
      if (kind === 'search' || kind === 'fetch' || kind === 'read') {
        const preview = buildSearchOrFetchPreview(kind, resolvedTitle, rawInput, output)
        if (preview?.read) extra.read = preview.read
        if (preview?.search) extra.search = preview.search
      } else {
        const text = toolOutputText(output)
        if (text) extra.output = text
      }
    }

    if (toolCallId) {
      toolMeta.delete(toolCallId)
      toolMeta.set(toolCallId, {
        kind,
        title: resolvedTitle,
        rawInput,
        execution: nextExecution,
        hasLocations: Boolean(known?.hasLocations || incomingLocations || extra.locations),
      })
      if (toolMeta.size > 128) {
        const oldest = toolMeta.keys().next()
        if (!oldest.done) toolMeta.delete(oldest.value)
      }
    }

    return Object.keys(extra).length ? { ...baseUpdate, ...extra } : baseUpdate
  }
}

export function createReplayAccumulator(options: AcpReplayOptions = {}) {
  type ReplayStep = { kind: 'thought'; text: string } | { kind: 'tool'; tool: Record<string, unknown> } | { kind: 'plan'; entries: readonly AcpPlanEntry[] }
  type ReplayRow = { role: 'user' | 'assistant'; text: string; phase?: 'commentary'; thought?: string; plan?: readonly AcpPlanEntry[]; tools?: Record<string, unknown>[]; steps?: ReplayStep[] }
  const messages: ReplayRow[] = []
  const normalizeTool = options.normalizeUpdate ?? createAcpToolNormalizer()
  const extractPlan = options.extractPlanEntries ?? ((raw, normalized) =>
    extractAcpPlanEntries(raw.title ?? normalized.title, isRecord(raw.rawInput) ? raw.rawInput : undefined))
  const transformUserText = options.transformUserText
  const newActivity = () => ({
    thought: '',
    plan: [] as readonly AcpPlanEntry[],
    planStep: undefined as Extract<ReplayStep, { kind: 'plan' }> | undefined,
    tools: new Map<string, Record<string, unknown>>(),
    steps: [] as ReplayStep[],
    toolStepById: new Map<string, Extract<ReplayStep, { kind: 'tool' }>>(),
  })
  const planHashes = new Map<string, string>()
  let activity = newActivity()
  let afterActivity = false

  const applyPlan = (entries: readonly AcpPlanEntry[]) => {
    activity.plan = entries
    if (!entries.length) return
    markActivity()
    if (!activity.planStep) {
      activity.planStep = { kind: 'plan', entries }
      activity.steps.push(activity.planStep)
    } else {
      activity.planStep.entries = entries
    }
  }

  const markActivity = () => {
    const last = messages.at(-1)
    if (last?.role === 'assistant' && last.text) {
      last.phase = 'commentary'
      afterActivity = true
    }
  }
  const flushActivity = (target?: ReplayRow) => {
    const thought = activity.thought.trim()
    const plan = activity.plan
    const tools = [...activity.tools.values()]
    const steps = activity.steps
      .map((step): ReplayStep => step.kind === 'thought' ? { kind: 'thought', text: step.text.trim() } : step)
      .filter(step => (step.kind !== 'thought' || step.text) && (step.kind !== 'plan' || step.entries.length))
    activity = newActivity()
    afterActivity = false
    if (!target && (thought || plan.length || tools.length || steps.length)) {
      target = { role: 'assistant', text: '' }
      messages.push(target)
    }
    if (!target) return
    if (thought) target.thought = target.thought ? `${target.thought}\n\n${thought}` : thought
    if (plan.length) target.plan = plan
    if (tools.length) target.tools = [...(target.tools ?? []), ...tools]
    if (steps.length) target.steps = [...(target.steps ?? []), ...steps]
  }
  return {
    receive(rawUpdate: Record<string, unknown>) {
      const update = normalizeTool(rawUpdate)
      if (update.sessionUpdate === 'plan' && Array.isArray(update.entries)) {
        applyPlan(update.entries as AcpPlanEntry[])
        return
      }
      if (update.sessionUpdate === 'agent_thought_chunk') {
        const text = chunkText(update.content)
        if (!text) return
        if (text.trim()) markActivity()
        activity.thought += text
        const last = activity.steps.at(-1)
        if (last?.kind === 'thought') last.text += text
        else activity.steps.push({ kind: 'thought', text })
        return
      }
      if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
        const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : undefined
        if (!toolCallId) return
        const current = activity.tools.get(toolCallId)
        if (!current && update.sessionUpdate === 'tool_call_update') {
          const stored = messages.findLast(m => m.tools?.some(t => t.toolCallId === toolCallId))
            ?.tools?.find(t => t.toolCallId === toolCallId)
          if (stored) { Object.assign(stored, update); return }
        }
        markActivity()
        const nextTool = { ...current, ...update }
        activity.tools.set(toolCallId, nextTool)
        const existingStep = activity.toolStepById.get(toolCallId)
        if (existingStep) existingStep.tool = nextTool
        else {
          const step: Extract<ReplayStep, { kind: 'tool' }> = { kind: 'tool', tool: nextTool }
          activity.toolStepById.set(toolCallId, step)
          activity.steps.push(step)
        }
        const entries = extractPlan(rawUpdate, update)
        if (entries) {
          const hash = JSON.stringify(entries)
          if (planHashes.get(toolCallId) !== hash) {
            planHashes.set(toolCallId, hash)
            if (planHashes.size > 128) planHashes.delete(planHashes.keys().next().value!)
            applyPlan(entries)
          }
        }
        return
      }
      const role = update.sessionUpdate === 'user_message_chunk' ? 'user'
        : update.sessionUpdate === 'agent_message_chunk' ? 'assistant' : undefined
      if (!role) return
      const text = chunkText(update.content)
      if (role === 'user') flushActivity()
      if (!text) return
      const last = messages.at(-1)
      if (last?.role === role && !(role === 'assistant' && afterActivity)) {
        last.text += text
      } else {
        const row: ReplayRow = { role, text }
        if (role === 'assistant') flushActivity(row)
        messages.push(row)
      }
    },
    finish() {
      flushActivity()
      const mapped = transformUserText
        ? messages.map(message => message.role === 'user' ? { ...message, text: transformUserText(message.text) } : message)
        : messages
      return mapped.filter(message => message.text.trim() || message.thought || message.tools?.length || message.plan?.length)
    },
  }
}

export async function startAcpSession({
  label, processLabel = label, command, args, cwd, env, dsh, resumeId, forkFrom, replayHistory, mcpServers = [],
  requestTimeoutMs = 30_000, resumeMethod = 'negotiated', closeAlways = false, redactTokens = [], signal, onSpawn,
  transformUserText, createToolNormalizer, autoApprovePermission, hooks, emit,
}: AcpSessionLaunch): Promise<AcpSession> {
  signal?.throwIfAborted()
  const directory = resolve(cwd)
  const spawnEnv = env ? { ...process.env, ...env } : undefined
  const child = spawnSessionCli(processLabel, command, [...args], {
    cwd: directory,
    ...(spawnEnv ? { env: spawnEnv } : {}),
    stdio: ['pipe', 'pipe', 'ignore'],
  }, failTransport)

  const pending = new Map<RequestId, { resolve(reply: unknown): void; reject(cause: unknown): void; timer: NodeJS.Timeout | 0 }>()
  const permissions = new Map<string, { id: RequestId; options: Permission['options'] }>()
  const elicitations = new Map<string, { id: RequestId }>()
  const forkUpdates: Frame[] = []
  const planHashes = new Map<string, string>()
  const defaultNormalizer = createToolNormalizer ? undefined : createAcpToolNormalizer()
  const customNormalizer = createToolNormalizer?.()
  const normalizeIncoming = (rawUpdate: Record<string, unknown>, state: AcpToolNormalizerState) => {
    if (customNormalizer) return customNormalizer(rawUpdate, state)
    const normalized = defaultNormalizer!(rawUpdate)
    if (state.onPlan && (rawUpdate.sessionUpdate === 'tool_call' || rawUpdate.sessionUpdate === 'tool_call_update')) {
      const entries = extractAcpPlanEntries(rawUpdate.title ?? normalized.title, isRecord(rawUpdate.rawInput) ? rawUpdate.rawInput : undefined)
      if (entries) {
        const key = typeof rawUpdate.toolCallId === 'string' ? rawUpdate.toolCallId : '__plan__'
        const hash = JSON.stringify(entries)
        if (planHashes.get(key) !== hash) {
          planHashes.set(key, hash)
          if (planHashes.size > 128) planHashes.delete(planHashes.keys().next().value!)
          state.onPlan(entries)
        }
      }
    }
    return normalized
  }
  const secretTokens = [dsh?.token, ...redactTokens].filter((token): token is string => typeof token === 'string' && token.length > 0)
  let requestId = 0
  let elicitationSeq = 0
  let sessionId: string | undefined
  let acpOptions: EngineOption[] = []
  let currentOptions: EngineOption[] = []
  let legacyConfig = false
  let supportsClose = false
  let agentSupportsImage = false
  let agentSupportsAudio = false
  let agentSupportsFork = false
  let replay: ReturnType<typeof createReplayAccumulator> | undefined
  let turn: { sent: boolean; cancelled: boolean; timer?: NodeJS.Timeout } | undefined
  let transportError: unknown
  let closing: Promise<void> | undefined

  function currentCapabilities(): AcpCapabilities {
    const imageMimeTypes = dsh?.controls.imageMimeTypes
    const image = agentSupportsImage && (!dsh || Boolean(imageMimeTypes?.length))
    const base: AcpCapabilities = {
      image,
      audio: agentSupportsAudio,
      ...(image && imageMimeTypes?.length ? { imageMimeTypes } : {}),
      ...(agentSupportsFork ? { fork: true } : {}),
    }
    return hooks?.getCapabilities ? hooks.getCapabilities(base) : base
  }

  function redactError(message: string): string {
    let redacted = message
    for (const token of secretTokens) redacted = redacted.replaceAll(token, '[redacted]')
    return redacted
  }

  const exited = new Promise<true>(done => child.once('close', async (code, exitSignal) => {
    await reading
    failTransport(Object.assign(new Error(`${label} ACP exited (${exitSignal ?? code})`), { acpExited: true }))
    done(true)
  }))
  onSpawn?.(exited, child.pid)

  child.stdin.on('error', failTransport)

  function receiveLine(line: string) {
    if (!line.trim() || transportError) return
    let message: Frame
    try {
      message = JSON.parse(line)
    } catch {
      failTransport(new Error(`Invalid ${label} ACP message`))
      return
    }
    try {
      receive(message)
    } catch (error) {
      failTransport(error)
    }
  }

  const reading = (async () => {
    for await (const line of jsonLines(child.stdout)) receiveLine(line)
  })().catch(failTransport)

  signal?.addEventListener('abort', abort, { once: true })

  function send(message: Record<string, unknown>) {
    if (transportError) throw transportError
    try {
      child.stdin.write(jsonFrame({ jsonrpc: '2.0', ...message }))
    } catch (error) {
      failTransport(error)
      throw error
    }
  }

  function request<M extends keyof Replies>(method: M, params: Record<string, unknown>, timeout = requestTimeoutMs, explicitId?: RequestId): Promise<Replies[M]> {
    if (transportError) return Promise.reject(transportError)
    const id = explicitId ?? ++requestId
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = timeout ? setTimeout(() => {
        pending.delete(id)
        rejectPromise(Object.assign(new Error(`${label} ACP timed out during ${method}`), { acpTimeout: true, method }))
      }, timeout).unref() : 0
      pending.set(id, { resolve: value => resolvePromise(value as Replies[M]), reject: rejectPromise, timer })
      send({ id, method, params })
    })
  }

  function promptContent(text: string, attachments: readonly EngineMedia[] = []): PromptBlock[] {
    const content: PromptBlock[] = text ? [{ type: 'text', text }] : []
    const caps = currentCapabilities()
    for (const { type, mimeType, data } of attachments) {
      if ((type !== 'image' && type !== 'audio') || !caps[type]) {
        throw new Error(`${label} ACP does not support ${type} attachments`)
      }
      if (type === 'image' && caps.imageMimeTypes?.length && !caps.imageMimeTypes.includes(mimeType)) {
        throw new Error(`${label} ACP does not support ${mimeType} image attachments`)
      }
      content.push({ type, mimeType, data })
    }
    if (!content.length) throw new Error('Enter a message or attach a file')
    return content
  }

  function flushForkUpdates() {
    if (!forkUpdates.length) return
    const queued = forkUpdates.splice(0)
    for (const update of queued) receive(update)
  }

  function receive(message: Frame) {
    const { id, method, result, error } = message
    if (method === 'session/update') {
      const params = isRecord(message.params) ? message.params : undefined
      const rawUpdate = params && isRecord(params.update) ? params.update : undefined
      if (!rawUpdate || typeof rawUpdate.sessionUpdate !== 'string') return
      if (forkFrom && !sessionId) {
        if (controlUpdates.has(rawUpdate.sessionUpdate)) forkUpdates.push(message)
        return
      }
      const expected = sessionId ?? resumeId
      if (expected && typeof params?.sessionId === 'string' && params.sessionId !== expected) return
      const sessionMeta = typeof params?.sessionId === 'string' ? { sessionId: params.sessionId } : {}
      let derivedPlan: AcpPlanEntry[] | undefined
      const normalized = normalizeIncoming(rawUpdate, {
        turnActive: Boolean(turn),
        replaying: Boolean(replay),
        onPlan: entries => { derivedPlan = entries },
      })
      if (replay && !controlUpdates.has(rawUpdate.sessionUpdate)) {
        replay.receive(normalized)
        if (derivedPlan) replay.receive({ sessionUpdate: 'plan', entries: derivedPlan })
        return
      }
      if (!turn && !controlUpdates.has(rawUpdate.sessionUpdate) && (!sessionId || closing)) return
      let outgoing = normalized
      if (hooks?.configure && (outgoing.sessionUpdate === 'config_option_update' || outgoing.sessionUpdate === 'current_mode_update')) {
        const hooked = hooks.onUpdate?.({ ...sessionMeta, update: outgoing }, { replaying: false, turnActive: Boolean(turn) })
        if (hooked?.handled) return
        if (hooked?.update) outgoing = hooked.update
        emit('update', { ...sessionMeta, update: outgoing as unknown as EngineUpdate })
        return
      }
      if (outgoing.sessionUpdate === 'config_option_update') {
        if (!Array.isArray(outgoing.configOptions)) return
        acpOptions = normalizeOptions(outgoing.configOptions)
        legacyConfig = false
        currentOptions = mergeSessionOptions(acpOptions, dsh)
        emit('update', { ...sessionMeta, update: { sessionUpdate: 'config_option_update', configOptions: currentOptions } })
        return
      }
      if (outgoing.sessionUpdate === 'current_mode_update') {
        if (typeof outgoing.currentModeId !== 'string') return
        acpOptions = acpOptions.map(option => (option.id === 'mode' || option.category === 'mode') ? { ...option, currentValue: outgoing.currentModeId as string } : option)
        currentOptions = mergeSessionOptions(acpOptions, dsh)
        emit('update', { ...sessionMeta, update: { sessionUpdate: 'config_option_update', configOptions: currentOptions } })
        return
      }
      const hooked = hooks?.onUpdate?.({ ...sessionMeta, update: outgoing }, { replaying: false, turnActive: Boolean(turn) })
      if (hooked?.handled) return
      if (hooked?.update) outgoing = hooked.update
      emit('update', { ...sessionMeta, update: outgoing as unknown as EngineUpdate })
      if (derivedPlan) emit('update', { ...sessionMeta, update: { sessionUpdate: 'plan', entries: derivedPlan } as EngineUpdate })
      return
    }
    if (method === 'session/request_permission' && id != null) {
      const params = message.params as Permission | undefined
      const key = params?.toolCall?.toolCallId
      if (!turn?.sent || turn.cancelled || closing || !key || !Array.isArray(params?.options) || (params.sessionId && params.sessionId !== sessionId) || permissions.has(key)) {
        send({ id, result: cancelledPermission })
      } else {
        const autoOptionId = autoApprovePermission?.(params)
        const allowed = autoOptionId && params.options.find(option => option.optionId === autoOptionId)
        if (allowed) {
          send({ id, result: { outcome: { outcome: 'selected', optionId: allowed.optionId } } })
        } else {
          permissions.set(key, { id, options: params.options })
          emit('permission', params)
        }
      }
      return
    }
    if (method === 'elicitation/create' && id != null) {
      const params = message.params as Elicitation | undefined
      if (!turn?.sent || turn.cancelled || closing || (params?.sessionId && params.sessionId !== sessionId)) {
        send({ id, result: { action: 'cancel' } })
        return
      }
      if (params?.mode && !['form', 'url'].includes(params.mode)) {
        send({ id, result: { action: 'decline' } })
        return
      }
      const key = String(params?.elicitationId || `elicitation-${++elicitationSeq}`)
      if (elicitations.has(key)) {
        send({ id, result: { action: 'cancel' } })
        return
      }
      const requestedSchema = isRecord(params?.requestedSchema) ? params.requestedSchema : {}
      const meta = isRecord(params?._meta) ? params._meta : undefined
      const rawKind = params?.kind ?? meta?.kind
      const rawPlanText = params?.planText ?? meta?.planText
      const props = isRecord(requestedSchema.properties) ? requestedSchema.properties : undefined
      const decision = props && isRecord(props.decision) ? props.decision : undefined
      const hasPlanDecision = Array.isArray(decision?.oneOf) && decision.oneOf.length === 2 &&
        decision.oneOf.some(item => isRecord(item) && (item.const === 'approve' || item.const === 'implement')) &&
        decision.oneOf.some(item => isRecord(item) && (item.const === 'revise' || item.const === 'stay'))
      const isPlanReview = rawKind === 'plan-review' || (hasPlanDecision && typeof rawPlanText === 'string' && rawPlanText.trim().length > 0)
      elicitations.set(key, { id })
      emit('elicitation', {
        id: key,
        sessionId: sessionId ?? '',
        mode: (params?.mode === 'url' ? 'url' : 'form'),
        message: typeof params?.message === 'string' ? params.message : '',
        ...(typeof params?.url === 'string' && params.url ? { url: params.url } : {}),
        ...(isPlanReview ? { kind: 'plan-review' as const, ...(typeof rawPlanText === 'string' && rawPlanText.trim() ? { planText: rawPlanText } : {}) } : {}),
        requestedSchema,
        ...(typeof params?.toolCallId === 'string' && params.toolCallId ? { toolCallId: params.toolCallId } : {}),
      })
      return
    }
    if (method && id != null) {
      send({ id, error: { code: -32601, message: 'Method not found' } })
      return
    }
    if (method || id == null) return
    const entry = pending.get(id)
    if (!entry) return
    pending.delete(id)
    clearTimeout(entry.timer)
    if (error) {
      entry.reject(Object.assign(new Error(redactError(typeof error.message === 'string' ? error.message : `${label} ACP request failed`)), { rpcCode: error.code }))
    } else {
      entry.resolve(result)
    }
  }

  function requireOpen() {
    if (transportError) throw transportError
    if (closing) throw new Error(`${label} ACP session is closing`)
  }

  function cancelPermissions() {
    for (const { id } of permissions.values()) {
      try { send({ id, result: cancelledPermission }) } catch {}
    }
    permissions.clear()
  }

  function cancelElicitations() {
    for (const [key, { id }] of elicitations.entries()) {
      try { send({ id, result: { action: 'cancel' } }) } catch {}
      emit('elicitation_resolved', { id: key })
    }
    elicitations.clear()
  }

  function failTransport(error: unknown) {
    if (transportError) return
    transportError = error
    for (const entry of pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    pending.clear()
    permissions.clear()
    elicitations.clear()
    void close().catch(() => {})
  }

  function abort() {
    if (!sessionId) failTransport(signal?.reason)
    else void close().catch(() => {})
  }

  function waitForExit(timeout: number) {
    let timer: NodeJS.Timeout | undefined
    const elapsed = new Promise<false>(done => { timer = setTimeout(() => done(false), timeout).unref() })
    return Promise.race([exited, elapsed]).finally(() => clearTimeout(timer))
  }

  function cancel() {
    hooks?.onCancel?.()
    if (!turn || turn.cancelled || transportError) return
    turn.cancelled = true
    if (!turn.sent) return
    send({ method: 'session/cancel', params: { sessionId } })
    cancelPermissions()
    cancelElicitations()
    turn.timer = setTimeout(() => {
      failTransport(new Error(`${label} ACP did not finish the cancelled turn`))
    }, 15_000).unref()
  }

  function close() {
    closing ??= Promise.resolve().then(async () => {
      signal?.removeEventListener('abort', abort)
      try {
        cancel()
        if (sessionId && (supportsClose || closeAlways) && !transportError) await request('session/close', { sessionId }, 2_000)
      } catch {
        // Closing stdin ends the ACP session cleanly when session/close is unsupported.
      } finally {
        child.stdin.end()
      }
      if (await waitForExit(1_000)) return
      child.kill('SIGTERM')
      if (await waitForExit(1_000)) return
      child.kill('SIGKILL')
      await waitForExit(1_000)
    })
    return closing
  }

  async function prompt(text: string, attachments: readonly EngineMedia[] = []) {
    requireOpen()
    if (turn || hooks?.isBusy?.()) throw new Error(`A ${label} turn is already running`)
    const content = promptContent(text, attachments)
    turn = { sent: false, cancelled: false }
    try {
      if (hooks?.beforePrompt) {
        await hooks.beforePrompt(content, { isCancelled: () => Boolean(turn?.cancelled), requireOpen })
        if (turn.cancelled) return { stopReason: 'cancelled' }
        requireOpen()
      }
      turn.sent = true
      let activeRpc = request('session/prompt', { sessionId, prompt: content }, 0)
      let result: TurnReply
      let skipUsage = false
      for (;;) {
        result = await activeRpc
        const hookResult = hooks?.onPromptResult?.(result, { isCancelled: () => Boolean(turn?.cancelled) })
        if (hookResult?.handoffRpc) {
          activeRpc = hookResult.handoffRpc
          continue
        }
        skipUsage = Boolean(hookResult?.skipUsage)
        break
      }
      if (!skipUsage) {
        const normalizedUsage = normalizeAcpTurnUsage(result?.usage)
        if (normalizedUsage) {
          emit('usage', normalizedUsage.counts)
          if (result?.stopReason === 'end_turn' && !turn.cancelled && normalizedUsage.footerUsage) {
            emit('turn_usage', normalizedUsage.footerUsage)
          }
        }
      }
      return { stopReason: result?.stopReason ?? 'end_turn' }
    } finally {
      clearTimeout(turn.timer)
      turn = undefined
      hooks?.onTurnEnd?.()
      cancelPermissions()
      cancelElicitations()
    }
  }

  async function configure(configId: string, value: string) {
    requireOpen()
    if (hooks?.configure) return hooks.configure(configId, value)
    if (dsh) {
      if (configId === 'model') {
        await dsh.controls.setModel(value)
        currentOptions = mergeSessionOptions(acpOptions, dsh)
        emit('update', { update: { sessionUpdate: 'config_option_update', configOptions: currentOptions } })
        return currentOptions
      }
      if (configId === 'reasoning_effort') {
        dsh.controls.setEffort(value)
        currentOptions = mergeSessionOptions(acpOptions, dsh)
        emit('update', { update: { sessionUpdate: 'config_option_update', configOptions: currentOptions } })
        return currentOptions
      }
    }
    if (legacyConfig && configId === 'model') {
      await request('session/set_model', { sessionId, modelId: value })
      acpOptions = acpOptions.map(option => option.id === 'model' ? { ...option, currentValue: value } : option)
      currentOptions = mergeSessionOptions(acpOptions, dsh)
      return currentOptions
    }
    if (legacyConfig && configId === 'mode') {
      await request('session/set_mode', { sessionId, modeId: value })
      acpOptions = acpOptions.map(option => option.id === 'mode' ? { ...option, currentValue: value } : option)
      currentOptions = mergeSessionOptions(acpOptions, dsh)
      return currentOptions
    }
    const reply = await request('session/set_config_option', { sessionId, configId, value })
    if (Array.isArray(reply?.configOptions)) {
      acpOptions = normalizeOptions(reply.configOptions)
    } else {
      acpOptions = acpOptions.map(option => option.id === configId ? { ...option, currentValue: value } : option)
    }
    currentOptions = mergeSessionOptions(acpOptions, dsh)
    return currentOptions
  }

  function approve(toolCallId: string, optionId: string) {
    requireOpen()
    const permission = permissions.get(toolCallId)
    if (!permission) throw new Error(`${label} permission request has expired`)
    if (!permission.options.some(option => option.optionId === optionId)) {
      throw new Error(`Unknown ${label} permission option`)
    }
    permissions.delete(toolCallId)
    send({ id: permission.id, result: { outcome: { outcome: 'selected', optionId } } })
  }

  function elicit(id: string, response: { action?: string; content?: unknown } = {}) {
    requireOpen()
    const entry = elicitations.get(id)
    if (!entry) throw new Error(`${label} elicitation request has expired`)
    const action = response?.action
    if (action !== 'accept' && action !== 'decline' && action !== 'cancel') {
      throw new Error(`Unknown ${label} elicitation action`)
    }
    elicitations.delete(id)
    if (action === 'accept') {
      send({ id: entry.id, result: { action: 'accept', content: isRecord(response?.content) ? response.content : {} } })
    } else {
      send({ id: entry.id, result: { action } })
    }
  }

  try {
    const initialized = await request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { elicitation: { form: {} } },
      clientInfo: { name: 'dsh-direct-chat', version: pluginVersion },
    })
    if (initialized?.protocolVersion !== 1) throw new Error(`Unsupported ${label} ACP protocol version`)
    await hooks?.onInitialize?.(initialized)
    const agent = initialized.agentCapabilities
    agentSupportsFork = Boolean(agent?.sessionCapabilities?.fork || agent?.session_capabilities?.fork)
    const closeCap = agent?.sessionCapabilities?.close ?? agent?.session_capabilities?.close
    supportsClose = closeCap !== undefined && closeCap !== false
    agentSupportsImage = agent?.promptCapabilities?.image === true
    agentSupportsAudio = agent?.promptCapabilities?.audio === true
    const supportsLoad = agent?.loadSession === true || agent?.sessionCapabilities?.load != null || agent?.session_capabilities?.load != null
    const supportsResume = agent?.sessionCapabilities?.resume != null || agent?.session_capabilities?.resume != null
    const params = { cwd: directory, mcpServers: filterMcpServers(mcpServers, agent?.mcpCapabilities) }
    let session: SessionReply | undefined
    let replayed: { role: 'user' | 'assistant'; text: string }[] | undefined
    const loadSession = async (captureHistory: boolean) => {
      replay = createReplayAccumulator({
        normalizeUpdate: update => update,
        transformUserText,
        extractPlanEntries: () => undefined,
      })
      try {
        const reply = await request('session/load', { ...params, sessionId: resumeId }, 90_000)
        if (captureHistory) replayed = replay.finish()
        return reply
      } finally {
        replay = undefined
      }
    }
    if (forkFrom) {
      if (!agentSupportsFork) {
        const error = Object.assign(new Error(`${label} ACP does not support session forking`), { status: 409 })
        throw hooks?.onForkError ? hooks.onForkError(error) : error
      }
      try {
        session = await request('session/fork', { ...params, sessionId: forkFrom }, 90_000)
      } catch (error) {
        throw hooks?.onForkError ? hooks.onForkError(error) : error
      }
      if (session?.sessionId === forkFrom) throw new Error(`${label} did not return an independent session`)
    } else if (resumeId) {
      let loaded = false
      if (replayHistory && supportsLoad) {
        try {
          session = await loadSession(true)
          loaded = true
        } catch {
          signal?.throwIfAborted()
          requireOpen()
        }
      }
      if (!loaded) {
        if (resumeMethod === 'resume' || supportsResume || !supportsLoad) {
          try {
            session = await request('session/resume', { ...params, sessionId: resumeId })
            loaded = true
          } catch (error) {
            if (resumeMethod !== 'resume' && (error as { rpcCode?: unknown })?.rpcCode === -32601 && supportsLoad) {
              signal?.throwIfAborted()
              requireOpen()
              session = await loadSession(Boolean(replayHistory))
              loaded = true
            } else {
              throw error
            }
          }
        } else {
          session = await loadSession(false)
          loaded = true
        }
      }
    } else {
      session = await request('session/new', params)
    }
    sessionId = session?.sessionId ?? resumeId
    if (typeof sessionId !== 'string' || !sessionId) throw new Error(`${label} ACP did not return a session ID`)
    if (resumeId && sessionId !== resumeId) throw new Error(`${label} did not reopen the requested conversation`)
    if (hooks?.onSessionReady) {
      await hooks.onSessionReady(session, {
        sessionId,
        request,
        isTurnActive: () => Boolean(turn),
        replayForkUpdates: flushForkUpdates,
      })
      flushForkUpdates()
    } else {
      const normalized = normalizeLegacySessionOptions(session)
      if (normalized.hasOptions) {
        acpOptions = normalized.options
        legacyConfig = normalized.legacy
      }
      currentOptions = mergeSessionOptions(acpOptions, dsh)
      flushForkUpdates()
    }
    signal?.throwIfAborted()
    requireOpen()
    if (replayed?.length) emit('history', { messages: replayed })
    const ext = hooks?.buildSession?.({
      sessionId,
      request,
      nextRequestId: () => ++requestId,
      hasPending: id => pending.has(id),
      deletePending: id => pending.delete(id),
      promptContent,
      requireOpen,
      isTurnSent: () => Boolean(turn?.sent),
      isTurnCancelled: () => Boolean(turn?.cancelled),
    })
    return {
      id: sessionId,
      get options() { return hooks?.getOptions ? hooks.getOptions() : currentOptions },
      get capabilities() { return currentCapabilities() },
      prompt,
      configure,
      approve,
      elicit,
      cancel,
      close,
      disconnected: exited,
      ...(ext ?? {}),
    }
  } catch (error) {
    await close().catch(() => {})
    throw hooks?.onStartupError ? hooks.onStartupError(error) : error
  }
}
