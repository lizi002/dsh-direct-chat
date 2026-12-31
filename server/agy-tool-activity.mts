import { commandExecution, completeExecution } from './command-execution.mjs'
import { textPrefix, titlePrefix } from './preview-text.mjs'
import { activity, toolDiffs, toolLocations, toolRead, toolSearch } from './tool-preview.mjs'
import { resultText } from './tool-result-text.mjs'

export const maxPlanMarkdownLength = 128 * 1024
export type AgyPlanEntry = { content: string; status: 'pending' | 'in_progress' | 'completed'; priority: 'medium' }

function parseJsonValue(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  try { return JSON.parse(trimmed) } catch { return undefined }
}

export function unwrapAgyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  let text = value.trim()
  if (!text) return undefined
  if (text.startsWith('"') && text.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(text)
      if (typeof parsed === 'string') text = parsed.trim()
    } catch { /* Preserve raw string when it is not valid JSON. */ }
  }
  return text || undefined
}

export function parseAgySteps(raw: unknown): AgyPlanEntry[] | undefined {
  const parsed = parseJsonValue(raw)
  if (!Array.isArray(parsed)) return undefined
  const entries: AgyPlanEntry[] = []
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue
    const row = item as Row
    const content = unwrapAgyString(row.title ?? row.content ?? row.step)
    if (!content) continue
    const rawStatus = typeof row.status === 'string' ? row.status.toLowerCase() : ''
    const status: AgyPlanEntry['status'] = rawStatus === 'done' || rawStatus === 'completed'
      ? 'completed'
      : rawStatus === 'in_progress' || rawStatus === 'inprogress'
        ? 'in_progress'
        : 'pending'
    entries.push({ content, status, priority: 'medium' })
  }
  return entries.length ? entries : undefined
}

export function extractAgyPlanEntries(name: string, args?: Row): AgyPlanEntry[] | undefined {
  if (name !== 'update_steps' && name !== 'update_plan' && name !== 'TodoWrite') return undefined
  return parseAgySteps(args?.steps ?? args?.todos ?? args?.plan)
}

export function extractAgyPlanMarkdown(name: string, args?: Row): string | undefined {
  if (name !== 'exit_plan_mode') return undefined
  const text = unwrapAgyString(args?.plan)
  return text ? textPrefix(text, maxPlanMarkdownLength) : undefined
}

function firstPlainLine(text: string | undefined): string | undefined {
  if (!text) return undefined
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim().replace(/^#{1,6}\s+/, '').replace(/^>\s*/, '').replace(/\*\*([^*]+)\*\*/g, '$1').replace(/`([^`]+)`/g, '$1').trim()
    if (line && !/^[-*_]{3,}$/.test(line)) return line
  }
  return undefined
}

type Row = Record<string, unknown>
const toolKinds = new Set(['read', 'write', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other'])

const agyShellTools = new Set(['run_command', 'command_status', 'send_command_input'])

export function agyCommandExecution(name: string, args?: Row) {
  if (!agyShellTools.has(name)) return undefined
  return commandExecution({
    command: args?.CommandLine ?? args?.command,
    input: name === 'send_command_input' ? args?.Input ?? args?.input : undefined,
  })
}

const agyTimestamp = '(?:Created|Completed) At: \\d{4}-\\d{2}-\\d{2}T[^\\r\\n]{8,32}\\r?\\n'
const agyResultHeader = new RegExp(
  `^(?:${agyTimestamp})*(?:(?:The tool's output was truncated[^\\r\\n]*\\r?\\n\\r?\\n[^\\r\\n]*\\r?\\n)(?:${agyTimestamp})*)?Command exited with code (-?\\d+)\\.(?:\\r?\\n\\r?\\n|$)`,
)
const agyBackgroundHeader = new RegExp(`^(?:${agyTimestamp})*Tool is running as a background task with task id: [^\\r\\n]+`)
const agyBackgroundTaskIdPattern = new RegExp(`^(?:${agyTimestamp})*Tool is running as a background task with task id:\\s*([^\\r\\n]+)`)
const agyBackgroundCompletionPattern = /Task id "([^"]+)" (finished|was canceled) with result:\r?\n([\s\S]*)/

export function agyBackgroundTaskId(text: unknown): string | undefined {
  if (typeof text !== 'string') return undefined
  const match = agyBackgroundTaskIdPattern.exec(text)
  const id = match?.[1]?.trim()
  return id || undefined
}

export function agyBackgroundTaskCompletion(text: unknown): {
  taskId: string
  status: 'completed' | 'failed' | 'cancelled'
  execution?: ReturnType<typeof commandExecution>
} | undefined {
  if (typeof text !== 'string') return undefined
  const match = agyBackgroundCompletionPattern.exec(text)
  if (!match) return undefined
  const taskId = match[1].trim()
  if (!taskId) return undefined
  const kind = match[2]
  if (kind === 'was canceled') return { taskId, status: 'cancelled', execution: undefined }
  let body = match[3].replace(/\r?\n<\/SYSTEM_MESSAGE>\s*$/, '')
  body = body.replace(/\r?\nLog: [^\r\n]+$/, '')
  const outputSplit = /(?:^|\r?\n)Command output:\r?\n/.exec(body)
  const header = outputSplit ? body.slice(0, outputSplit.index) : body
  const output = outputSplit ? body.slice(outputSplit.index + outputSplit[0].length) : undefined
  const outputTruncated = /The tool's output was truncated/i.test(header)
  const exitMatch = /(?:^|\r?\n)Command exited with code (-?\d+)\.(?:\r?\n|$)/.exec(header)
  const exitCode = exitMatch ? Number(exitMatch[1]) : undefined
  const status = exitCode !== undefined && exitCode !== 0 ? 'failed' as const : 'completed' as const
  const execution = commandExecution({
    ...(output !== undefined ? { output } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(outputTruncated ? { outputTruncated: true } : {}),
  })
  return { taskId, status, execution }
}

export function agyBackgroundTasksStoppedAll(text: unknown): 'interrupted' | 'cancelled' | undefined {
  if (typeof text !== 'string') return undefined
  if (!/\[Notice\]\s+All your subagents and background tasks have been stopped\b/i.test(text)) return undefined
  return /user force cancel/i.test(text) ? 'cancelled' : 'interrupted'
}

export function agyTranscriptCommandResult(text: unknown) {
  if (typeof text !== 'string') return undefined
  const match = agyResultHeader.exec(text)
  if (match) return commandExecution({
    output: text.slice(match[0].length),
    exitCode: Number(match[1]),
    outputTruncated: match[0].includes('output was truncated'),
  })
  if (agyBackgroundHeader.test(text)) {
    const log = /\r?\nTask logs are available at: [^\r\n]+\r?\nLog output:(?:\r?\n|$)/.exec(text)
    return log ? commandExecution({ output: text.slice(log.index + log[0].length) }) : undefined
  }
}

export function agyCommandResult(value: unknown, content: unknown) {
  const raw = value as Row | null | undefined
  const stdout = raw?.stdout ?? raw?.Stdout
  const stderr = raw?.stderr ?? raw?.Stderr
  const exitCode = raw?.exitCode ?? raw?.exit_code ?? raw?.ExitCode
  if (typeof stdout === 'string' || typeof stderr === 'string') {
    return commandExecution({ stdout, stderr, exitCode })
  }
  const output = resultText(raw?.output ?? raw?.Output ?? raw) ??
    resultText(Array.isArray(content) ? content.filter(item => item?.type === 'content').map(item => item.content) : content)
  const transcript = agyTranscriptCommandResult(output)
  if (transcript || agyBackgroundHeader.test(output ?? '')) return completeExecution(transcript, commandExecution({ exitCode }))
  return commandExecution({ output, exitCode })
}

const agyKinds = new Map(Object.entries({
  read_file: 'read', view_file: 'read', view_file_outline: 'read', view_code_item: 'read',
  edit_file: 'edit', write_file: 'write', write_to_file: 'write', replace_file_content: 'edit', multi_replace_file_content: 'edit',
  delete_file: 'delete', move_file: 'move',
  grep_search: 'search', find_by_name: 'search', list_dir: 'search', list_directory: 'search', search_web: 'search',
  run_command: 'execute', command_status: 'execute', send_command_input: 'execute',
  read_url_content: 'fetch', browser_subagent: 'fetch',
  enter_plan_mode: 'switch_mode', exit_plan_mode: 'switch_mode',
}))

const agySearchTools = new Set(['search_web', 'grep_search', 'find_by_name', 'list_dir', 'list_directory', 'read_url_content'])
const agyWriteTools = new Set(['write_file', 'write_to_file'])
const agyEditTools = new Set(['edit_file', 'replace_file_content', 'multi_replace_file_content'])

function firstText(...values: unknown[]) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return undefined
}

function firstRawString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string') return value
  }
  return undefined
}

function agyEditPair(input: Row | undefined, fallbackPath: string) {
  if (!input) return undefined
  const path = firstText(input.Path, input.AbsolutePath, input.TargetFile, input.path) ?? fallbackPath
  const oldText = firstRawString(input.Target, input.TargetContent, input.oldText, input.old_string, input.oldString, input.old_str)
  const newText = firstRawString(input.Replacement, input.ReplacementContent, input.newText, input.new_string, input.newString, input.new_str)
  if (newText === undefined) return undefined
  return { path, oldText: oldText === undefined ? null : oldText, newText }
}

export function agyToolDiffs(name: string, args?: Row) {
  if (!args) return undefined
  const path = firstText(args.Path, args.AbsolutePath, args.TargetFile, args.path)
  if (!path) return undefined
  if (agyWriteTools.has(name)) {
    const content = firstRawString(args.Content, args.content, args.CodeContent, args.codeContent, args.Text, args.text, args.NewContent)
    return content === undefined ? undefined : toolDiffs([{ path, oldText: null, newText: content }])
  }
  if (!agyEditTools.has(name)) return undefined
  const edits = Array.isArray(args.Edits) ? args.Edits
    : Array.isArray(args.ReplacementChunks) ? args.ReplacementChunks
      : Array.isArray(args.edits) ? args.edits : undefined
  if (edits) {
    const items = edits
      .map(edit => edit && typeof edit === 'object' ? agyEditPair(edit as Row, path) : undefined)
      .filter((item): item is NonNullable<typeof item> => Boolean(item))
    return items.length ? toolDiffs(items) : undefined
  }
  const single = agyEditPair(args, path)
  return single ? toolDiffs([single]) : undefined
}

export function agyToolTitle(name: string, args?: Row, fallback?: unknown): string | undefined {
  const existing = typeof fallback === 'string' && fallback.trim() ? fallback.trim() : undefined
  if (name === 'search_web') {
    if (existing && /^(?:Web search|WebSearch):\s*\S/.test(existing)) return existing
    const query = firstText(args?.query, args?.Query)
    return query ? `Web search: ${query}` : 'Web search'
  }
  if (name === 'grep_search') {
    if (existing && /^grep_search:\s*\S/.test(existing)) return existing
    const query = firstText(args?.Query, args?.query, args?.pattern)
    return query ? `grep_search: ${query}` : existing
  }
  if (name === 'find_by_name') {
    if (existing && /^find_by_name:\s*\S/.test(existing)) return existing
    const pattern = firstText(args?.Pattern, args?.pattern)
    return pattern ? `find_by_name: ${pattern}` : existing
  }
  if (name === 'read_url_content') {
    if (existing && /^read_url_content:\s*\S/.test(existing)) return existing
    const url = firstText(args?.Url, args?.url)
    return url ? `read_url_content: ${url}` : existing
  }
  const bare = !existing || existing === name || existing === `Run ${name}`
  if (bare && name) {
    let detail: string | undefined
    if (name === 'invoke_subagent') {
      detail = unwrapAgyString(args?.Role) ?? unwrapAgyString(args?.TypeName)
    } else if (name === 'manage_task' || name === 'manage_subagents') {
      detail = [unwrapAgyString(args?.Action), unwrapAgyString(args?.TaskId)].filter(Boolean).join(' ') || undefined
    } else if (name === 'schedule') {
      const when = unwrapAgyString(args?.CronExpression) ??
        (typeof args?.DurationSeconds === 'number' && Number.isFinite(args.DurationSeconds) && args.DurationSeconds > 0
          ? `${args.DurationSeconds}s`
          : typeof args?.DurationSeconds === 'string' && args.DurationSeconds.trim()
            ? `${args.DurationSeconds.trim()}s`
            : undefined)
      detail = [when, unwrapAgyString(args?.Prompt)].filter(Boolean).join(' · ') || undefined
    } else if (name === 'ask_question') {
      const questions = parseJsonValue(args?.questions)
      if (Array.isArray(questions) && questions[0] && typeof questions[0] === 'object') {
        detail = unwrapAgyString((questions[0] as Row).question)
      }
    } else if (name === 'update_steps') {
      const steps = parseAgySteps(args?.steps)
      if (steps) {
        const done = steps.filter(step => step.status === 'completed').length
        const active = steps.find(step => step.status === 'in_progress')
        detail = active ? `${active.content} (${done}/${steps.length})` : `${done}/${steps.length} steps`
      }
    } else if (name === 'exit_plan_mode') {
      detail = firstPlainLine(unwrapAgyString(args?.plan))
    } else if (name === 'enter_plan_mode') {
      detail = firstPlainLine(unwrapAgyString(args?.reason))
    } else if (name === 'call_mcp_tool') {
      detail = [unwrapAgyString(args?.ServerName), unwrapAgyString(args?.ToolName)].filter(Boolean).join('/') || undefined
    } else if (name === 'read_resource' || name === 'list_resources') {
      detail = unwrapAgyString(args?.Uri) ?? unwrapAgyString(args?.ServerName)
    } else if (name === 'swarm') {
      detail = [unwrapAgyString(args?.action), unwrapAgyString(args?.name)].filter(Boolean).join(' ') || undefined
    } else if (name === 'run_workflow') {
      detail = unwrapAgyString(args?.Description) ?? unwrapAgyString(args?.ScriptPath)
    } else {
      const skill = unwrapAgyString(args?.skill)
      if (skill) {
        const skillArgs = unwrapAgyString(args?.args)
        detail = skillArgs ? `${skill} ${skillArgs}` : skill
      } else {
        detail = unwrapAgyString(args?.toolSummary) ?? unwrapAgyString(args?.Description) ??
          unwrapAgyString(args?.description) ?? unwrapAgyString(args?.title) ?? unwrapAgyString(args?.name)
      }
    }
    if (detail) {
      const normalized = detail.replace(/\s+/g, ' ').trim()
      if (normalized && normalized.toLowerCase() !== name.toLowerCase()) {
        return `${name}: ${titlePrefix(normalized, 80)}`
      }
    }
  }
  return existing
}

export function agySearchPreview(name: string, args?: Row, rawOutput?: unknown, content?: unknown) {
  if (!agySearchTools.has(name)) return undefined
  const raw = rawOutput as Row | null | undefined
  const text = resultText(raw?.output ?? raw?.Output ?? raw?.summary ?? raw) ??
    resultText(Array.isArray(content) ? content.filter(item => item?.type === 'content').map(item => item.content) : content)
  if (!text) return undefined
  const cleaned = text.replace(new RegExp(`^(?:${agyTimestamp})+`), '').trim()
  if (!cleaned) return undefined
  if (name === 'search_web' || name === 'read_url_content') {
    const lines = cleaned.split(/\r?\n/)
    const label = name === 'read_url_content'
      ? (firstText(args?.Url, args?.url) ?? 'Fetch')
      : (firstText(args?.query, args?.Query) ?? 'Web search')
    const read = toolRead({
      label,
      lines: lines.map((line, index) => ({ number: index + 1, text: line })),
      totalLines: lines.length,
    }, true)
    return read ? { read } : undefined
  }
  if (name === 'grep_search') {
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
  }
  if (name === 'find_by_name' || name === 'list_dir' || name === 'list_directory') {
    const paths = cleaned.split(/\r?\n/).map(line => line.trim()).filter(line => line && !/^Found \d+/.test(line))
    if (paths.length) {
      const search = toolSearch({ kind: 'paths', paths }, true)
      if (search) return { search }
    }
  }
  return undefined
}

export function agyToolError(status: unknown, rawOutput?: unknown, content?: unknown): string | undefined {
  if (status !== 'failed') return undefined
  const raw = rawOutput as Row | null | undefined
  const text = firstText(raw?.error, raw?.Error, raw?.message, raw?.Message, raw?.stderr, raw?.Stderr) ??
    resultText(raw?.output ?? raw?.Output ?? raw) ??
    resultText(Array.isArray(content) ? content.filter(item => item?.type === 'content').map(item => item.content) : content)
  if (!text) return undefined
  const cleaned = text.replace(new RegExp(`^(?:${agyTimestamp})+`), '').trim()
  return cleaned || undefined
}

export function agyToolActivity(name: string, args?: Row, nativeKind?: string, nativeLocations?: unknown): {
  kind: string
  locations?: ReturnType<typeof toolLocations>
  diffs?: ReturnType<typeof toolDiffs>
} {
  const namedKind = agyKinds.get(name)
  const kind = namedKind === 'write' || !toolKinds.has(nativeKind ?? '') || nativeKind === 'other' ? namedKind ?? 'other' : nativeKind!
  const locations = toolLocations(nativeLocations)
  const diffs = agyToolDiffs(name, args)
  if (locations.length) return { kind, locations, ...(diffs ? { diffs } : {}) }
  if (!['read', 'write', 'edit', 'delete', 'move', 'search'].includes(kind)) return { kind, ...(diffs ? { diffs } : {}) }
  const path = args?.Path ?? args?.AbsolutePath ?? args?.TargetFile ?? args?.SearchPath ?? args?.SearchDirectory ?? args?.DirectoryPath ?? args?.path
  const line = args?.StartLine ?? args?.StartLineNumber ?? args?.start_line
  const paths: { path: unknown; line?: unknown }[] = [{ path, line }]
  if (kind === 'move') paths.push({ path: args?.DestinationPath })
  const preview = activity(kind, paths)
  return diffs ? { ...preview, diffs } : preview
}
