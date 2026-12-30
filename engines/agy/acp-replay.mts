import { createReplayAccumulator } from '../acp/client.mjs'
import { agyCommandExecution, agyCommandResult, agySearchPreview, agyToolActivity, agyToolError, agyToolTitle, extractAgyPlanEntries, extractAgyPlanMarkdown, type AgyPlanEntry } from '../../server/agy-tool-activity.mjs'
import { appendExecutionText, completeExecution } from '../../server/command-execution.mjs'
import { unwrapAgyUserText } from './user-text.mjs'
import type { toolDiffs, toolLocations } from '../../server/tool-preview.mjs'

type Row = Record<string, unknown>
type Execution = NonNullable<ReturnType<typeof completeExecution>>
type ToolUpdateKind = 'tool_call' | 'tool_call_update'

interface ToolFields {
  toolCallId?: string | null
  title?: string | null
  status?: string | null
}

// Updates other than tool calls pass through, including protocol extensions.
export interface AgyUpdate extends Row, ToolFields {
  sessionUpdate: string
  content?: unknown
  configOptions?: unknown
  kind?: string
  locations?: ReturnType<typeof toolLocations>
  diffs?: ReturnType<typeof toolDiffs>
  execution?: Execution
  error?: string
  read?: NonNullable<ReturnType<typeof agySearchPreview>>['read']
  search?: NonNullable<ReturnType<typeof agySearchPreview>>['search']
  planText?: string
  entries?: readonly AgyPlanEntry[]
}

interface RawAgyUpdate extends Row, ToolFields {
  sessionUpdate: string
  kind?: string | null
  locations?: unknown
  content?: unknown
  outputDelta?: unknown
  rawInput?: unknown
  rawOutput?: unknown
  toolName?: unknown
}

interface ToolUpdate extends AgyUpdate {
  sessionUpdate: ToolUpdateKind
  toolCallId: string | null | undefined
}

interface PromptBlock {
  type: string
  text?: unknown
  mimeType?: unknown
  data?: unknown
}

interface PromptEcho {
  prompt: readonly PromptBlock[]
  text: string
  received: string
}

function record(value: unknown): Row | undefined {
  return value !== null && typeof value === 'object' ? value as Row : undefined
}

function textBlock(value: unknown): string {
  const item = record(value)
  return item?.type === 'text' && typeof item.text === 'string' ? item.text : ''
}

function chunkText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map(textBlock).join('')
  return textBlock(content)
}

export function trackPromptEcho(prompt: readonly PromptBlock[]): PromptEcho {
  return { prompt, text: chunkText(prompt).trim(), received: '' }
}

function mayContinuePromptEcho(candidate: string, expected: string): boolean {
  const text = candidate.trimStart()
  if (expected.startsWith(text)) return true
  const opening = '<USER_REQUEST>'
  const prefix = text.slice(0, opening.length).toUpperCase()
  if (!opening.startsWith(prefix)) return false
  const body = text.slice(opening.length).trimStart()
  return expected.startsWith(body) ||
    (body.startsWith(expected) && '</USER_REQUEST>'.startsWith(body.slice(expected.length).trimStart().toUpperCase()))
}

function agyRequestBlocks(text: string): string[] {
  const blocks: string[] = []
  const pattern = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/gi
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text)) !== null) {
    const inner = match[1].trim()
    if (inner) blocks.push(inner)
  }
  return blocks
}

export function matchesPromptEcho(echo: PromptEcho, content: unknown): boolean {
  if (!echo.text) {
    const item = record(content)
    return !!item && echo.prompt.some(block => block.type === item.type && block.mimeType === item.mimeType && block.data === item.data)
  }
  const chunk = chunkText(content)
  if (!chunk) return false
  const combined = echo.received + chunk
  for (const candidate of [combined, chunk]) {
    if (candidate.trim() === echo.text || unwrapAgyUserText(candidate) === echo.text) return true
    if (agyRequestBlocks(candidate).includes(echo.text)) return true
  }
  echo.received = [combined, chunk].find(candidate => mayContinuePromptEcho(candidate, echo.text)) ?? ''
  return false
}

function isToolUpdate(update: AgyUpdate): update is ToolUpdate {
  return update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update'
}

export function newAgyToolUpdates(onAgentChange: () => void) {
  // Command output can span turns. Only worker invocations belong to the current turn.
  const executions = new Map<string, Execution | undefined>()
  const toolMeta = new Map<string, { name: string; args?: Row }>()
  const planHashes = new Map<string, string>()

  return (update: RawAgyUpdate, agentCalls?: Set<string>, onPlan?: (entries: AgyPlanEntry[]) => void): AgyUpdate => {
    const { sessionUpdate } = update
    if (sessionUpdate !== 'tool_call' && sessionUpdate !== 'tool_call_update') return update as AgyUpdate

    const { toolCallId, title, status, kind, locations, rawInput, rawOutput, content, outputDelta } = update
    const input = record(rawInput)
    const knownMeta = toolCallId == null ? undefined : toolMeta.get(toolCallId)
    const rawName = update.toolName ?? input?.toolName ?? input?.tool_name ?? input?.name ?? knownMeta?.name ?? title
    const name = typeof rawName === 'string' ? rawName : ''
    if (agentCalls && toolCallId) {
      const known = agentCalls.has(toolCallId)
      const finished = status === 'completed' || status === 'failed'
      if (!known && /^invoke[ _-]?subagent\b/i.test(name)) {
        if (!finished) agentCalls.add(toolCallId)
        onAgentChange()
      } else if (known && finished) {
        agentCalls.delete(toolCallId)
        onAgentChange()
      }
    }
    const args = record(input?.arguments ?? rawInput) ?? knownMeta?.args
    if (toolCallId && (name || args)) {
      toolMeta.set(toolCallId, { name: name || knownMeta?.name || '', args })
      if (toolMeta.size > 128) {
        const oldest = toolMeta.keys().next()
        if (!oldest.done) toolMeta.delete(oldest.value)
      }
    }
    const metadata = agyToolActivity(name, args, typeof kind === 'string' ? kind : undefined, locations)
    const previous = toolCallId == null ? undefined : executions.get(toolCallId)
    const isCommand = metadata.kind === 'execute' || (toolCallId != null && executions.has(toolCallId))
    let execution: Execution | undefined
    if (isCommand) {
      const invocation = agyCommandExecution(name, args) ?? agyCommandExecution('run_command', args)
      execution = completeExecution(previous, invocation)
      execution = appendExecutionText(execution, 'output', outputDelta ?? record(rawOutput)?.delta)
      execution = completeExecution(execution, agyCommandResult(rawOutput, content))
      if (toolCallId) {
        executions.set(toolCallId, execution)
        if (executions.size > 128) {
          const oldest = executions.keys().next()
          if (!oldest.done) executions.delete(oldest.value)
        }
      }
    }
    const resolvedTitle = agyToolTitle(name, args, title)
    const toolError = agyToolError(status, rawOutput, content)
    const searchPreview = toolError ? undefined : agySearchPreview(name, args, rawOutput, content)
    const planText = extractAgyPlanMarkdown(name, args)
    const planEntries = onPlan ? extractAgyPlanEntries(name, args) : undefined
    if (onPlan && planEntries) {
      const hash = JSON.stringify(planEntries)
      const key = toolCallId ?? '__plan__'
      if (planHashes.get(key) !== hash) {
        planHashes.set(key, hash)
        if (planHashes.size > 128) {
          const oldest = planHashes.keys().next()
          if (!oldest.done) planHashes.delete(oldest.value)
        }
        onPlan(planEntries)
      }
    }
    const normalized: ToolUpdate = {
      sessionUpdate, toolCallId,
      ...(resolvedTitle !== undefined ? { title: resolvedTitle } : title !== undefined ? { title } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(sessionUpdate === 'tool_call' || typeof kind === 'string' || metadata.kind !== 'other'
        ? { kind: isCommand ? 'execute' : metadata.kind } : {}),
      ...(metadata.locations ? { locations: metadata.locations } : {}),
      ...(metadata.diffs ? { diffs: metadata.diffs } : {}),
      ...(execution ? { execution } : {}),
      ...(toolError ? { error: toolError } : {}),
      ...(searchPreview?.read ? { read: searchPreview.read } : {}),
      ...(searchPreview?.search ? { search: searchPreview.search } : {}),
      ...(planText ? { planText } : {}),
    }
    return normalized
  }
}

type ThoughtStep = { kind: 'thought'; text: string }
type ToolStep = { kind: 'tool'; tool: ToolUpdate }
type PlanStep = { kind: 'plan'; entries: readonly AgyPlanEntry[] }
type HistoryStep = ThoughtStep | ToolStep | PlanStep

interface HistoryRow {
  role: 'user' | 'assistant'
  text: string
  phase?: 'commentary'
  thought?: string
  tools?: ToolUpdate[]
  plan?: readonly AgyPlanEntry[]
  steps?: HistoryStep[]
}

export function createAgyReplay(): { receive(update: AgyUpdate): void; finish(): HistoryRow[] } {
  const replay = createReplayAccumulator({
    normalizeUpdate: update => update,
    transformUserText: unwrapAgyUserText,
    extractPlanEntries: () => undefined,
  })
  return {
    receive: update => replay.receive(update as Record<string, unknown>),
    finish: () => replay.finish() as HistoryRow[],
  }
}
