import { posix, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import { commandExecution } from './command-execution.mjs'
import { textPrefix, titlePrefix } from './preview-text.mjs'
import { activity, toolDiffs, toolOutputText } from './tool-preview.mjs'
import { resultText } from './tool-result-text.mjs'

export const codexWebSearchLabel = 'Web search'
const webDetailLimit = 512

function webDetail(value: unknown) {
  return typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : ''
}

function webPageUrl(value: unknown) {
  if (typeof value !== 'string') return ''
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return ''
    url.username = url.password = url.search = url.hash = ''
    return url.href
  } catch {
    return ''
  }
}

function webActionDetail(action: unknown) {
  if (!action || typeof action !== 'object') return
  const fields = action as Record<string, unknown>
  switch (fields.type) {
    case 'search': {
      const queries = new Set<string>()
      const query = webDetail(fields.query)
      if (query) queries.add(query)
      let length = query.length
      for (const raw of Array.isArray(fields.queries) ? fields.queries as unknown[] : []) {
        if (length >= webDetailLimit) break
        const entry = webDetail(raw)
        if (!entry || queries.has(entry)) continue
        length += entry.length + (queries.size ? 2 : 0)
        queries.add(entry)
      }
      return [...queries].join('; ') || undefined
    }
    case 'openPage':
    case 'open_page':
      return webPageUrl(fields.url)
    case 'findInPage':
    case 'find_in_page': {
      const pattern = webDetail(fields.pattern), url = webPageUrl(fields.url)
      return pattern ? `'${pattern}'${url ? ` in ${url}` : ''}` : url
    }
  }
}

const mcpDetailKeys = ['skill', 'query', 'path', 'url', 'sessionId', 'action', 'title', 'name']

function mcpReferenceDetail(args: Record<string, unknown>) {
  const owner = webDetail(args.owner) || webDetail(args.org) || webDetail(args.organization)
  const repo = webDetail(args.repo) || webDetail(args.repository)
  if (!owner && !repo) return ''
  const ref = owner && repo ? `${owner}/${repo}` : (repo || owner)
  const rawNumber = args.number ?? args.iid ?? args.pr_number ?? args.pull_number ?? args.pullNumber ?? args.issue_number
  const number = typeof rawNumber === 'number' && Number.isFinite(rawNumber)
    ? String(rawNumber) : webDetail(rawNumber)
  const target = number ? `${ref}#${number}` : ref
  const extras = [webDetail(args.action), webDetail(args.state)].filter(Boolean)
  return extras.length ? `${target} · ${extras.join(' · ')}` : target
}

export function codexMcpTitle(item: Record<string, unknown>, original?: Record<string, unknown>) {
  const server = webDetail(item.server ?? original?.server)
  const tool = webDetail(item.tool ?? original?.tool)
  const base = tool ? (server && !tool.includes('/') ? `${server}/${tool}` : tool) : (server || 'MCP tool')
  const rawArgs = item.arguments ?? item.args ?? original?.arguments ?? original?.args
  let args: Record<string, unknown> | undefined
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) args = rawArgs as Record<string, unknown>
  else if (typeof rawArgs === 'string') {
    try {
      const parsed: unknown = JSON.parse(rawArgs)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed as Record<string, unknown>
    } catch { /* Ignore malformed argument JSON. */ }
  }
  let detail = ''
  if (args) {
    detail = webDetail(args.title) || mcpReferenceDetail(args) ||
      mcpDetailKeys.map(key => webDetail(args[key])).find(Boolean) || ''
  }
  return detail ? `${base}: ${titlePrefix(detail, 80)}` : base
}

function mcpContentText(content: unknown): string | undefined {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return resultText(content)
  const parts: string[] = []
  for (const raw of content) {
    if (typeof raw === 'string') {
      parts.push(raw)
      continue
    }
    if (!raw || typeof raw !== 'object') continue
    const block = raw as Record<string, unknown>
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block.type === 'content') {
      const nested = mcpContentText(block.content)
      if (nested) parts.push(nested)
    } else if (block.type === 'resource' && block.resource && typeof block.resource === 'object') {
      const text = (block.resource as Record<string, unknown>).text
      if (typeof text === 'string') parts.push(text)
    } else if (block.type === 'resource_link') {
      const detail = webDetail(block.uri) || webDetail(block.title) || webDetail(block.description)
      if (detail) parts.push(detail)
    }
  }
  return parts.length ? parts.join('\n') : undefined
}

export function codexMcpOutputText(value: unknown) {
  if (value === null || value === undefined) return undefined
  if (typeof value === 'object' && !Array.isArray(value)) {
    const row = value as Record<string, unknown>
    if ('content' in row || 'structuredContent' in row) {
      const text = mcpContentText(row.content)
      if (text) return toolOutputText(text)
      if (row.structuredContent !== undefined) {
        try { return toolOutputText(JSON.stringify(row.structuredContent)) } catch {}
      }
      return undefined
    }
  }
  const text = mcpContentText(value)
  return text === undefined ? undefined : toolOutputText(text)
}

export function codexMcpOutput(item: Record<string, unknown>, original?: Record<string, unknown>) {
  const result = item.result ?? original?.result
  return result === null || result === undefined ? undefined : codexMcpOutputText(result)
}

function cleanMcpError(text: string) {
  const stripped = text
    .replace(/^tool call error:\s*tool call failed for\s+`[^`]*`\s*/i, '')
    .replace(/^Caused by:\s*/im, '')
    .trim()
  return stripped || text.trim()
}

export function codexMcpError(item: Record<string, unknown>, original?: Record<string, unknown>) {
  const raw = item.error ?? original?.error
  if (typeof raw === 'string') return raw.trim() ? cleanMcpError(raw) : undefined
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const row = raw as Record<string, unknown>
    const message = typeof row.message === 'string' && row.message.trim()
      ? row.message : typeof row.detail === 'string' && row.detail.trim() ? row.detail : undefined
    if (message) return cleanMcpError(message)
  }
  return undefined
}

export function codexWebSearchTitle(item: Record<string, unknown>, original?: Record<string, unknown>) {
  const current = webActionDetail(item.action)
  const previous = current ? undefined : webActionDetail(original?.action)
  // A page action's legacy query may contain the original URL, even if the structured URL was rejected.
  const detail = current || previous || (current === undefined && previous === undefined ? webDetail(item.query) || webDetail(original?.query) : '')
  if (!detail) return
  const preview = detail.length > webDetailLimit ? `${textPrefix(detail, webDetailLimit - 3)}...` : detail
  return `${codexWebSearchLabel}: ${preview}`
}

export function codexExecution(item?: Record<string, unknown> | null) {
  const raw = item?.command ?? item?.cmd
  const command = Array.isArray(raw) && raw.every((part): part is string => typeof part === 'string')
    ? raw.map(part => /^[\w@%+=:,./-]+$/.test(part) ? part : "'" + part.replaceAll("'", "'\\''") + "'").join(' ')
    : raw
  const output = item?.aggregatedOutput ?? item?.aggregated_output
  const { stdout, stderr } = item ?? {}
  return commandExecution({ command, input: item?.interaction_input,
    ...(typeof output === 'string' && (output.length || typeof stdout !== 'string' && typeof stderr !== 'string')
      ? { output } : { stdout, stderr }), exitCode: item?.exitCode ?? item?.exit_code })
}

export function codexCommandResult(content: unknown) {
  const text = resultText(content)
  if (text === undefined) return
  const header = /^(?:Chunk ID: [^\r\n]+\r?\n)?(?:Exit code: (-?\d+)\r?\n)?Wall time: -?\d+(?:\.\d+)? seconds\r?\n(?:(?:Process exited with code (-?\d+)|Process running with session ID \d+)\r?\n)?(?:Original token count: \d+\r?\n)?(?:Total output lines: \d+\r?\n)?(?:Final )?Output:(?:\r?\n|$)/.exec(text)
  if (!header) return
  const output = text.slice(header[0].length)
  const warning = /^Warning: truncated output \(original token count: \d+\)\r?\n(?:Total output lines: \d+\r?\n)?\r?\n?/.exec(output)
  const exit = header[1] ?? header[2]
  return commandExecution({ output: warning ? output.slice(warning[0].length) : output,
    exitCode: exit === undefined ? undefined : Number(exit), outputTruncated: Boolean(warning) || header[0].includes('Total output lines: ') })
}

function localPath(path: unknown) {
  if (typeof path !== 'string' || !path.trim() || path.includes('\0')) return
  if (!path.startsWith('file://')) return path
  try {
    const url = new URL(path)
    // Imported transcripts may have been recorded on another OS.
    return fileURLToPath(url, { windows: /^\/[a-z]:\//i.test(url.pathname) || (process.platform === 'win32' && !!url.hostname) })
  } catch { return }
}

function shellPath(path: unknown, cwd: unknown) {
  const file = localPath(path)
  if (!file) return
  if (win32.isAbsolute(file)) return file
  const directory = localPath(cwd)
  if (!directory) return
  if (directory.startsWith('/') && !directory.startsWith('//')) return posix.resolve(directory, file)
  if (win32.isAbsolute(directory)) return win32.resolve(directory, file)
}

const commandKinds = new Map([['read', 'read'], ['listFiles', 'search'], ['list_files', 'search'], ['search', 'search']])

export function codexCommandActivity(actions: unknown, cwd?: unknown) {
  const entries: { type?: string; path?: unknown; line?: unknown }[] = Array.isArray(actions) ? actions : []
  const kinds = new Set(entries.map(action => commandKinds.get(action?.type ?? '') ?? 'execute'))
  return activity(kinds.size === 1 ? kinds.values().next().value! : 'execute', entries
    .filter(action => action?.type === 'read' || action?.type === 'search').map(action => ({ path: shellPath(action.path, cwd), line: action.line })))
}

type Change = {
  path?: string
  kind?: { type?: string; move_path?: string; movePath?: string }
  diff?: unknown
  unified_diff?: unknown
}

function unifiedDiffSides(diff: string, kindType?: string) {
  const oldLines: string[] = []
  const newLines: string[] = []
  let changed = false
  for (const line of diff.split(/\r?\n/)) {
    if (!line || line.startsWith('\\') || line.startsWith('@@') || line.startsWith('--- ') ||
        line.startsWith('+++ ') || line.startsWith('diff ') || line.startsWith('index ')) continue
    const marker = line[0]
    if (marker === ' ') {
      const text = line.slice(1)
      oldLines.push(text)
      newLines.push(text)
      changed = true
    } else if (marker === '-') {
      oldLines.push(line.slice(1))
      changed = true
    } else if (marker === '+') {
      newLines.push(line.slice(1))
      changed = true
    }
  }
  if (!changed) return undefined
  return {
    oldText: kindType === 'add' ? null : oldLines.join('\n'),
    newText: newLines.join('\n'),
  }
}

export function codexFileActivity(changes: unknown) {
  const items: Change[] = Array.isArray(changes) ? changes as Change[] : Object.entries(changes ?? {}).map(([path, raw]) => {
    const change = raw as { type?: string; move_path?: string; unified_diff?: unknown; diff?: unknown } | null
    return { path, kind: { type: change?.type, move_path: change?.move_path }, diff: change?.unified_diff ?? change?.diff }
  })
  const locations = [], kinds = new Set<string>(), diffs: { path: string; oldText: string | null; newText: string }[] = []
  for (const change of items) {
    const type = change?.kind?.type, destination = change?.kind?.move_path ?? change?.kind?.movePath
    kinds.add(type === 'delete' ? 'delete' : type === 'add' ? 'write' : destination ? 'move' : 'edit')
    locations.push({ path: change?.path })
    if (destination) locations.push({ path: destination })
    const rawDiff = change?.diff ?? change?.unified_diff
    const path = change?.path
    if (typeof rawDiff === 'string' && typeof path === 'string' && path.trim()) {
      const sides = unifiedDiffSides(rawDiff, type)
      if (sides) diffs.push({ path, ...sides })
    }
  }
  const bounded = toolDiffs(diffs)
  return activity(kinds.size === 1 ? kinds.values().next().value! : 'edit', locations, bounded ? { diffs: bounded } : {})
}

export function codexPatchActivity(patch: unknown) {
  if (typeof patch !== 'string') return { kind: 'edit' }
  const lines = patch.trim().split(/\r?\n/)
  if (lines[0] !== '*** Begin Patch' || lines.at(-1) !== '*** End Patch') return { kind: 'edit' }
  const changes: { path: string; kind: { type: string; move_path?: string } }[] = []
  for (const line of lines) {
    const file = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line)
    if (file) changes.push({ path: file[2], kind: { type: file[1].toLowerCase() } })
    const move = /^\*\*\* Move to: (.+)$/.exec(line), last = changes.at(-1)
    if (move && last?.kind.type === 'update') last.kind.move_path = move[1]
  }
  return codexFileActivity(changes)
}
