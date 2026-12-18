import { isAbsolute } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

type Attachment = { type?: string; name?: string; mimeType?: string; previewId?: string }
type Tool = { toolCallId?: unknown }
interface Message {
  role: string
  text: string
  timestamp?: number
  attachments?: readonly Attachment[]
  tools?: readonly Tool[]
  steps?: readonly { kind: string; tool?: Tool }[]
}
type Turn = { user?: Message; assistant: Message[]; start: number }
type ResolvePath = (file: Attachment) => string | undefined
type PromptCheck = { attachmentPath?: ResolvePath; verifyPrompt?(row: number, expected: string): boolean }
type Merge<M> = { status: 'current' | 'conflict' } | { status: 'synced'; additions: M[] }

export function formatFilePrompt(text: string, references: readonly {name: string; mimeType: string; path: string}[]) {
  return references.length ? `${text ? text + '\n\n' : ''}Attached files (local paths):\n${JSON.stringify(references)}` : text
}

function turns(messages: readonly Message[]) {
  const result: Turn[] = [{ assistant: [], start: 0 }]
  for (const [index, message] of messages.entries()) {
    if (typeof message?.text !== 'string') return
    if (message.role === 'user') {
      // Native readers omit attachment-only inputs, so a blank prompt cannot anchor a turn.
      if (!message.text.trim()) return
      result.push({ user: message, assistant: [], start: index })
    } else if (message.role === 'assistant') {
      result[result.length - 1].assistant.push(message)
    } else {
      return
    }
  }
  return result
}

export function nativeUserPrompt(web: Message, attachmentPath?: ResolvePath) {
  const files = web.attachments?.filter(attachment => attachment?.type === 'file') ?? []
  if (!files.length) return web.text
  const references = []
  for (const file of files) {
    const { name, mimeType } = file
    if (typeof name !== 'string' || !name || typeof mimeType !== 'string' || !mimeType) return
    const path = attachmentPath?.(file)
    if (typeof path !== 'string' || !isAbsolute(path)) return
    references.push({ name, mimeType, path })
  }
  return formatFilePrompt(web.text, references)
}

function sameUser(web?: Message, native?: Message, attachmentPath?: ResolvePath) {
  if (!web || !native) return web === native
  return nativeUserPrompt(web, attachmentPath)?.trim() === native.text.trim()
}

function reply(turn: Turn) {
  return turn.assistant.map(message => message.text).filter(text => text.trim())
}

function sameReply(left: string[], right: string[]) {
  // Display activity can split a reply into multiple rows in just one transcript.
  return (left.length === right.length && left.every((text, index) => text.trim() === right[index].trim())) ||
    left.join('').trim() === right.join('').trim()
}

function replyPrefix(earlier: string[], later: string[]) {
  return (earlier.length <= later.length && earlier.every((text, index) =>
    index === earlier.length - 1 ? later[index].trim().startsWith(text.trim()) : text.trim() === later[index].trim())) ||
    later.join('').trim().startsWith(earlier.join('').trim())
}

function retainsTools(previous: Turn, latest: Turn) {
  const ids = (turn: Turn) => new Set(turn.assistant.flatMap(message => [
    ...(message.tools ?? []),
    ...(message.steps ?? []).filter(step => step.kind === 'tool').map(step => step.tool),
  ]).map(tool => tool?.toolCallId).filter(Boolean))
  const latestIds = ids(latest)
  return [...ids(previous)].every(id => latestIds.has(id))
}

// A provider fork can retain a different preamble or omit older turns. Never
// align on text alone ("continue" is common), or modify an existing web row.
export function recoverSwitchedHistory<M extends Message>(webMessages: readonly M[], nativeMessages: readonly M[]) {
  const web = turns(webMessages), native = turns(nativeMessages)
  if (!web || !native || web.length < 3) return
  const time = (turn?: Turn) => turn?.user?.timestamp ?? NaN
  const tolerance = 2000
  function timeline(rows: Turn[]) {
    const buckets = new Map<number, number[]>()
    for (const [index, turn] of rows.entries()) {
      const t = time(turn)
      if (!Number.isSafeInteger(t) || t <= 0) continue
      const key = Math.floor(t / tolerance)
      const bucket = buckets.get(key) ?? []
      bucket.push(index)
      buckets.set(key, bucket)
    }
    return (t: number) => {
      const k = Math.floor(t / tolerance)
      const candidates = [k - 1, k, k + 1].flatMap(key => buckets.get(key) ?? [])
        .filter(i => Math.abs(time(rows[i]) - t) <= tolerance)
      if (candidates.length === 1) return candidates[0]
    }
  }
  const webAt = timeline(web), nativeAt = timeline(native)
  const match = (i: number, allowEmptyReply = false) => {
    const a = web[i], j = nativeAt(time(a))
    if (!j || webAt(time(native[j])) !== i || a.user?.attachments?.length) return
    const b = native[j], answer = reply(a), nativeAnswer = reply(b)
    if (!sameUser(a.user, b.user) || !sameReply(answer, nativeAnswer)) return
    if (!answer.length && !allowEmptyReply) return
    return { j, answered: answer.length > 0 }
  }
  const last = web.length - 1, endMatch = match(last)
  if (!endMatch) return
  const end = endMatch.j
  let right = end, run = 1
  let gap: { at: number; rows: M[] } | undefined
  for (let i = last - 1; i > 0; i--) {
    const found = match(i, true)
    if (!found) break
    const { j: left, answered } = found
    if (left >= right || time(web[i]) >= time(web[i + 1])) return
    if (left + 1 < right) {
      if (gap) return
      gap = { at: web[i + 1].start, rows: nativeMessages.slice(native[left + 1].start, native[right].start) }
      run = 0
    }
    if (answered) run++
    right = left
  }
  // Require two consecutive, independently timestamped questions AND replies
  // before the insertion, and revalidate every later web turn up to the end.
  if (run < 2) return
  for (let j = right + 1; j < native.length; j++) {
    if (!(time(native[j]) > time(native[j - 1]))) return
    if (j > end && !(time(native[j]) > time(web[last]) + tolerance)) return
  }
  const prefix = gap ? [...webMessages.slice(0, gap.at), ...gap.rows, ...webMessages.slice(gap.at)] : webMessages
  const tail = nativeMessages.slice(native[end + 1]?.start ?? nativeMessages.length)
  return { prefix, tail, gap: gap?.rows }
}

function matchesUserTurn(saved: Turn, actual: Turn, { attachmentPath, verifyPrompt }: PromptCheck) {
  if (!saved.user || !actual.user) return saved.user === actual.user
  const expected = nativeUserPrompt(saved.user, attachmentPath)
  return expected !== undefined && (expected.trim() === actual.user.text.trim() || verifyPrompt?.(actual.start, expected))
}

export function compareNativeHistory<M extends Message>(webMessages: readonly Message[], nativeMessages: readonly M[], { attachmentPath, verifyPrompt, exact = false }: PromptCheck & { exact?: boolean } = {}): Merge<M> {
  if (!nativeMessages.length) return { status: 'current' }
  const web = turns(webMessages)
  const native = turns(nativeMessages)
  if (!web || !native) return { status: 'conflict' }
  if (exact && web.length !== native.length) return { status: 'conflict' }

  let candidate = 0
  const matchesUser = (saved: Turn, actual: Turn) => matchesUserTurn(saved, actual, { attachmentPath, verifyPrompt })
  for (let index = 0; index < Math.min(web.length, native.length); index++) {
    if (!matchesUser(web[index], native[index])) return { status: 'conflict' }
    const savedReply = reply(web[index])
    // Some CLIs round timestamps to seconds. Only a repeated question AND
    // answer at a later matching clock needs disambiguation by the gap planner.
    const clock = web[index].user?.timestamp, other = native[index].user?.timestamp
    if (native.length > web.length && clock && other && other < clock) {
      candidate = Math.max(candidate, index + 1)
      while (candidate < native.length && (native[candidate].user?.timestamp ?? NaN) < clock - 2000) candidate++
      const later = native[candidate]
      if (later && (later.user?.timestamp ?? NaN) <= clock + 2000 && matchesUser(web[index], later) &&
          sameReply(savedReply, reply(later))) return { status: 'conflict' }
    }
    const nativeReply = reply(native[index])
    if (sameReply(savedReply, nativeReply)) continue
    if (!exact && index === native.length - 1 && replyPrefix(nativeReply, savedReply)) return { status: 'current' }
    return { status: 'conflict' }
  }

  if (native.length <= web.length) return { status: 'current' }
  return { status: 'synced', additions: nativeMessages.slice(native[web.length].start) }
}

export function compareNativeTail<M extends Message>(previousMessages: readonly Message[], nativeMessages: M[]): Merge<M> {
  if (!previousMessages.length) return compareNativeHistory(previousMessages, nativeMessages)
  if (!nativeMessages.length) return { status: 'current' }
  if (previousMessages[0]?.role !== 'user' || nativeMessages[0]?.role !== 'user') return { status: 'conflict' }
  const previous = turns(previousMessages)
  const native = turns(nativeMessages)
  if (!previous || !native) return { status: 'conflict' }

  for (let index = 1; index < Math.min(previous.length, native.length); index++) {
    if (previous[index].user?.text.trim() !== native[index].user?.text.trim()) return { status: 'conflict' }
    const savedAt = previous[index].user?.timestamp
    if (savedAt && savedAt !== native[index].user?.timestamp) return { status: 'conflict' }
    const savedReply = reply(previous[index])
    const nativeReply = reply(native[index])
    if (!sameReply(savedReply, nativeReply)) {
      if (index === native.length - 1 && replyPrefix(nativeReply, savedReply)) return { status: 'current' }
      if (index !== previous.length - 1 || !replyPrefix(savedReply, nativeReply)) return { status: 'conflict' }
    }
    if (!retainsTools(previous[index], native[index])) return { status: 'conflict' }
  }

  if (native.length < previous.length || isDeepStrictEqual(previousMessages, nativeMessages)) return { status: 'current' }
  return { status: 'synced', additions: nativeMessages }
}

// Only heal the final web turn when a crash/restart saved an empty or partial
// assistant prefix and CLI finished that turn (and optionally continued).
function recoverInterruptedWebTurn<M extends Message>(webMessages: readonly M[], nativeMessages: readonly M[],
  options: PromptCheck & { blocked: ReadonlySet<M> }) {
  const web = turns(webMessages)
  const native = turns(nativeMessages)
  if (!web || !native || web.length < 2 || native.length < web.length) return
  const last = web.length - 1
  if ((web[last].start === 0) !== (native[last].start === 0)) return
  if (web[last].start > 0 && compareNativeHistory(webMessages.slice(0, web[last].start),
      nativeMessages.slice(0, native[last].start), { ...options, exact: true }).status !== 'current') return
  const webTurn = web[last], nativeTurn = native[last]
  if (!matchesUserTurn(webTurn, nativeTurn, options)) return
  const webTime = webTurn.user?.timestamp, nativeTime = nativeTurn.user?.timestamp
  if (webTime && nativeTime && Math.abs(webTime - nativeTime) > 2000) return
  const savedReply = reply(webTurn), nativeReply = reply(nativeTurn)
  if (!nativeReply.length || sameReply(savedReply, nativeReply) || !replyPrefix(savedReply, nativeReply)) return
  if (!retainsTools(webTurn, nativeTurn)) return
  if (native.length > web.length && webTime && nativeTime && nativeTime < webTime) {
    for (let j = last + 1; j < native.length; j++) {
      const laterTime = native[j].user?.timestamp ?? NaN
      if (laterTime > webTime + 2000) break
      if (laterTime >= webTime - 2000 && matchesUserTurn(webTurn, native[j], options) &&
          sameReply(savedReply, reply(native[j]))) return
    }
  }
  for (let j = last + 1; j < native.length; j++) {
    const prevTime = native[j - 1].user?.timestamp, nextTime = native[j].user?.timestamp
    if (prevTime && nextTime && nextTime < prevTime) return
  }
  const nextStart = native[last + 1]?.start ?? nativeMessages.length
  const completedAssistant = nativeMessages.slice(nativeTurn.start + 1, nextStart)
  const tail = nativeMessages.slice(nextStart)
  if (options.blocked.has(nativeMessages[nativeTurn.start]) ||
      completedAssistant.some(row => options.blocked.has(row)) ||
      tail.some(row => options.blocked.has(row))) return
  return {
    prefix: [...webMessages.slice(0, webTurn.start + 1), ...completedAssistant],
    tail,
  }
}

export function planNativeMerge<M extends Message>(web: readonly M[], native: readonly M[], options: PromptCheck & {
  nativeTailStart?: number; verified: number; switched: boolean
  blockedUsers?: ReadonlySet<number>
}) {
  const { nativeTailStart, verified, switched, attachmentPath, verifyPrompt } = options
  const start = nativeTailStart ?? web.length
  if (start < verified || start > web.length || !Number.isSafeInteger(start)) return { status: 'conflict' as const }
  const blocked = new Set(Array.from(options.blockedUsers ?? [], index => native[index]))
  let prefix: readonly M[] = start === web.length ? web : web.slice(0, start)
  let result = compareNativeHistory(verified ? prefix.slice(verified) : prefix, native, { attachmentPath, verifyPrompt })
  if (!verified && result.status === 'conflict') {
    const interrupted = nativeTailStart == null
      ? recoverInterruptedWebTurn(prefix, native, { attachmentPath, verifyPrompt, blocked })
      : undefined
    if (interrupted) {
      return {
        status: 'synced' as const,
        messages: [...interrupted.prefix, ...interrupted.tail],
        nativeTailStart: interrupted.tail.length ? interrupted.prefix.length : undefined,
      }
    }
    const recovered = recoverSwitchedHistory(prefix, native)
    if (recovered && (switched || (recovered.gap && compareNativeHistory(recovered.prefix,
        native.slice(0, native.length - recovered.tail.length), { attachmentPath, verifyPrompt, exact: true }).status === 'current'))) {
      if (recovered.gap?.some(row => blocked.has(row))) return { status: 'conflict' as const }
      prefix = recovered.prefix
      result = recovered.tail.length ? { status: 'synced', additions: recovered.tail } : { status: 'current' }
    }
  }
  if (result.status === 'synced' && result.additions.some(row => blocked.has(row))) return { status: 'conflict' as const }
  if (options.blockedUsers && start < web.length && result.status === 'current') return { status: 'conflict' as const }
  if (nativeTailStart != null && result.status === 'synced') {
    result = compareNativeTail(web.slice(start), result.additions)
  }
  if (result.status === 'conflict' || (result.status === 'current' && prefix.length === start)) return result
  const tail = result.status === 'synced' ? result.additions : web.slice(start)
  return { status: 'synced' as const, messages: [...prefix, ...tail], nativeTailStart: tail.length ? prefix.length : undefined }
}
