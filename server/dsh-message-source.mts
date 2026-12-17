import type { ModelSpec } from './handoff.mjs'
import type { DraftMessage } from './message-draft.mjs'
import { readTail, type RecentText } from './chat-read.mjs'
import { messageTextIssue } from '../shared/message-text.mjs'
import { normalizeCwdKey } from '../shared/workspace-path.mjs'

type Locator = { seq: number; messageId: string }
type Block = { type: string; text?: string }
type Message = { id: string; source?: {kind: string; directChatHandoff?:unknown}; content: readonly Block[] }
type EventData = Partial<Message> & ModelSpec & { header?: {config?: ModelSpec}; message?: Message; interrupted?: boolean; title?: string; turn?: number; reason?: {kind: string} }
type Event = {type: string; data: EventData}
type EventReader = { readEvents(from: number, to: number): Promise<readonly Event[]> }
type Session = {
  header: { id: string; cwd?: string; origin?: string }; seq: number
  surface: { nodes: readonly number[] }
}
type Live = Session & EventReader
type Surface = {session: Session['header']; capturedThroughSeq: number | null; events: readonly (Event & {seq: number})[]}
type Observation = Disposable & {header: Session['header']; cursor: number; data: EventReader}
type Source = {id: string; engine: 'native'; cwd: string; title: string}
type Context = {
  sessions?: {get(id: string): Live | undefined}
  sessionQuery?: {
    readSurface(id: string): Promise<Surface>
    observeSession?(id: string, options: {signal: AbortSignal; projectionMode: 'none'}): Promise<Observation>
  }
  workspaceRegistry?: {archivedSessionIds: readonly string[]}
}
const changed = () => Object.assign(new Error('The DSH source message is unavailable, busy or has changed.'), {status: 409})
const eventBatchSize = 64

async function recentSurface(ctx: Context, query: NonNullable<Context['sessionQuery']>, id: string) {
  const live = ctx.sessions?.get(id)
  if (!live) {
    // rc.3's canonical surface read has no AbortSignal option.
    const {session, events} = await query.readSurface(id)
    return {session, events:events.slice(-readTail), total:events.length}
  }
  // Visible nodes can be far apart after compaction. Avoid cloning the whole log or reading hidden gaps.
  const {header, seq, surface} = live
  const total = surface.nodes.length
  const events = await Promise.all(surface.nodes.slice(-readTail).map(async index => {
    const rows = await live.readEvents(index, index + 1)
    if (rows.length !== 1) throw changed()
    return rows[0]
  }))
  if (live.seq !== seq || ctx.sessions?.get(id) !== live) throw changed()
  return {session:header, events, total}
}

export async function recentDshMessages(ctx: Context, id:string, cwd:string, signal:AbortSignal) {
  const query=ctx.sessionQuery
  if (!validHostSessionId(id) || !query?.readSurface || !ctx.workspaceRegistry) throw changed()
  signal.throwIfAborted()
  const {session,events,total}=await recentSurface(ctx,query,id)
  signal.throwIfAborted()
  if (session.id!==id || session.origin==='subagent' || normalizeCwdKey(session.cwd)!==normalizeCwdKey(cwd) ||
      ctx.workspaceRegistry.archivedSessionIds.includes(id)) throw changed()
  const messages:RecentText['messages'][number][]=[]
  for (const event of events) {
    if (event.data.interrupted) continue
    const user=event.type==='user/message'
    const msg=user ? event.data : event.type==='assistant/message' ? event.data.message : undefined
    if (msg?.source?.kind!==(user ? 'user' : 'model') || msg.source.directChatHandoff!==undefined) continue
    const text=msg.content?.filter(b=>b.type==='text').map(b=>b.text).join('')
    if (text) messages.push({role:user ? 'user' : 'assistant',text})
  }
  return {messages,total:messages.length+total-events.length}
}

export const validHostSessionId = (id: unknown): id is string => typeof id === 'string' && id.length > 0 && id.length <= 256 && !/[\p{Cc}/\\]/u.test(id) && id !== '.' && id !== '..'
export function validDshMessage(value: unknown): value is Locator {
  if (!value || typeof value !== 'object' || !('seq' in value) || !('messageId' in value)) return false
  return typeof value.seq === 'number' && Number.isSafeInteger(value.seq) && value.seq >= 0 &&
    typeof value.messageId === 'string' && value.messageId.length > 0 && value.messageId.length <= 256
}

async function readDraftContext(nodes: readonly number[], seq: number, selected: Event, read: EventReader['readEvents']) {
  // Positional replacements can reorder nodes; drafts still use log order.
  const older = nodes.filter(i => i < seq).sort((a, b) => b - a)
  const context: DraftMessage[] = []
  // Match the local draftContext budget while stopping the asynchronous reads at the limit.
  let remaining = 24_000
  for (let i = -1; i < older.length && remaining > 0 && context.length < 24; i++) {
    const event = i < 0 ? selected : (await read(older[i], older[i] + 1))[0]
    if (event.data.interrupted) continue
    const user = event.type === 'user/message'
    const message = user ? event.data : event.type === 'assistant/message' ? event.data.message : undefined
    if (message?.source?.kind !== (user ? 'user' : 'model')) continue
    const text = message.content?.filter(b => b.type === 'text').map(b => b.text).join('')
    if (!text || messageTextIssue(text)) continue
    const excerpt = text.length > remaining ? `[...]${text.slice(-remaining)}` : text
    context.push({role: user ? 'user' : 'assistant', text: excerpt})
    remaining -= excerpt.length
  }
  return context.reverse()
}

async function inspectSource(s: Session, read: EventReader['readEvents'], id: string, locator: Locator, role: string, text: string, forDraft: boolean) {
  const {header, seq, surface} = s
  if (header.id !== id || header.origin === 'subagent' || !header.cwd || !validDshMessage(locator) ||
      locator.seq >= seq || !surface.nodes.includes(locator.seq)) throw changed()
  const [event] = await read(locator.seq, locator.seq + 1)
  if (event.type !== `${role}/message` || event.data.interrupted) throw changed()
  const msg = role === 'user' ? event.data : event.data.message
  if (!msg || msg.id !== locator.messageId || msg.source?.kind !== (role === 'user' ? 'user' : 'model') || !Array.isArray(msg.content)) throw changed()
  if (msg.content.some(b => b.type !== 'text' && !(role === 'assistant' && b.type === 'reasoning'))) throw changed()
  if (msg.content.filter(b => b.type === 'text').map(b => b.text).join('') !== text) throw changed()
  if (role === 'assistant') {
    let closed = false
    turn: for (let from = locator.seq + 1; from < seq; from += eventBatchSize) {
      for (const next of await read(from, Math.min(seq, from + eventBatchSize))) {
        if (next.type === 'assistant/message' || next.type === 'turn/start') throw changed()
        if (next.type !== 'turn/end') continue
        const reason = next.data.reason?.kind
        closed = !!reason && reason !== 'interrupted' && reason !== 'aborted' && next.data.turn === event.data.turn
        break turn
      }
    }
    if (!closed) throw changed()
  }

  let title = '', settled = false
  let modelSpec: {provider: string; model: string} | undefined
  tail: for (let to = seq; to > 0; ) {
    const from = Math.max(0, to - eventBatchSize)
    const rows = await read(from, to)
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i]
      if (!title && row.type === 'session/title') title = row.data.title || ''
      if (!settled && row.type === 'turn/start') throw changed()
      if (row.type === 'turn/end') settled = true
      if (forDraft && !modelSpec) {
        const model = row.type === 'request/header' ? row.data.header?.config : row.type === 'request/context' ? row.data : undefined
        if (model?.provider && model.model) modelSpec = {provider: model.provider, model: model.model}
      }
      if (settled && title && (!forDraft || modelSpec)) break tail
    }
    to = from
  }
  if (!settled) throw changed()
  const source: Source = {id, engine: 'native', cwd: header.cwd, title: title || 'DSH'}
  const draft = modelSpec && {modelSpec, context: await readDraftContext(surface.nodes, locator.seq, event, read)}
  return {source, ...(draft && {draft})}
}

export async function resolveDshMessage(ctx: Context, id: string, locator: Locator, role: string, text: string, signal: AbortSignal, forDraft = false) {
  const query = ctx.sessionQuery
  if (!query?.readSurface || !ctx.sessions?.get || !ctx.workspaceRegistry) throw Object.assign(new Error('DSH message lookup is unavailable.'), {status: 503})
  const original = ctx.sessions.get(id)
  const liveSeq = original?.seq
  const check = () => {
    signal.throwIfAborted()
    const live = ctx.sessions?.get(id)
    if (ctx.workspaceRegistry?.archivedSessionIds.includes(id) || live !== original || live?.seq !== liveSeq) throw changed()
  }
  const inspect = (session: Session, reader: EventReader) => inspectSource(session, async (from, to) => {
    check()
    const rows = await reader.readEvents(from, to)
    check()
    if (rows.length !== to - from) throw changed()
    return rows
  }, id, locator, role, text, forDraft)

  try {
    check()
    let result: Awaited<ReturnType<typeof inspectSource>>
    if (original) {
      result = await inspect(original, original)
    } else {
      // A cold surface omits turn boundaries. Only pair it with the same observed log.
      if (!query.observeSession) throw changed()
      using observation = await query.observeSession(id, {signal, projectionMode: 'none'})
      check()
      const {session, events, capturedThroughSeq} = await query.readSurface(id)
      check()
      if (session.id !== id || observation.header.id !== id || session.cwd !== observation.header.cwd ||
          session.origin !== observation.header.origin || capturedThroughSeq !== observation.cursor) throw changed()
      result = await inspect({header: session, seq: observation.cursor + 1, surface: {nodes: events.map(event => event.seq)}}, observation.data)
    }
    check()
    return {...result, check}
  } catch (err: unknown) {
    if (!signal.aborted && err && typeof err === 'object' && 'code' in err && err.code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
      throw Object.assign(new Error('Unknown DSH source session'), {status: 404})
    }
    throw err
  }
}
