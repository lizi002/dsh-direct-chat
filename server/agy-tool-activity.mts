import { commandExecution, completeExecution } from './command-execution.mjs'
import { activity, toolLocations, toolRead, toolSearch } from './tool-preview.mjs'
import { resultText } from './tool-result-text.mjs'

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
}))

const agySearchTools = new Set(['search_web', 'grep_search', 'find_by_name', 'list_dir', 'list_directory', 'read_url_content'])

function firstText(...values: unknown[]) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return undefined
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

export function agyToolActivity(name: string, args?: Row, nativeKind?: string, nativeLocations?: unknown) {
  const namedKind = agyKinds.get(name)
  const kind = namedKind === 'write' || !toolKinds.has(nativeKind ?? '') || nativeKind === 'other' ? namedKind ?? 'other' : nativeKind!
  const locations = toolLocations(nativeLocations)
  if (locations.length) return { kind, locations }
  if (!['read', 'write', 'edit', 'delete', 'move', 'search'].includes(kind)) return { kind }
  const path = args?.Path ?? args?.AbsolutePath ?? args?.TargetFile ?? args?.SearchPath ?? args?.SearchDirectory ?? args?.DirectoryPath ?? args?.path
  const line = args?.StartLine ?? args?.StartLineNumber ?? args?.start_line
  const paths: { path: unknown; line?: unknown }[] = [{ path, line }]
  if (kind === 'move') paths.push({ path: args?.DestinationPath })
  return activity(kind, paths)
}
