import { randomUUID } from 'node:crypto'
import { messageTextIssue } from '../shared/message-text.mjs'
import { mentionedSessions, selectedSession } from '../shared/session-mention.mjs'
import { readSelection, recentContext, type ReadTarget, type RecentText } from './chat-read.mjs'
import type { ChatOperation } from './chat-tool.mjs'
import { normalizeCwdKey } from '../shared/workspace-path.mjs'
import { isObject, reject } from './http.mjs'
import type { Adapter, LiveSession, Turn } from './live-session.mjs'
import type { ChatDelivery, NativeChatSource } from './message-delivery.mjs'
import { changeKey, isChild } from './session-identity.mjs'
import { loadedMessages, type SessionMessage, type SessionRecord } from './session-storage.mjs'
import { finalReplyIndex } from './turn-reply.mjs'

type LoadRecord = (record: SessionRecord) => Promise<void> | undefined

type Row = {id:string; engine:string; title?:string; cwd:string; readOnly?:boolean; archived?:boolean; busy?:boolean}
export type ChatSendGrant = {id:string; engine:string; title:string; cwd:string}
export type ChatSendTarget = ChatSendGrant & {busy:boolean}
export type ChatSendPeerState = 'running' | 'done' | 'error' | 'idle'
export type ChatSendPeer = {
  id:string
  targetId:string
  title:string
  engine:string
  cwd:string
  state:ChatSendPeerState
  canReturn:boolean
  lastSentAt:number
}
export type ChatSendPreview = {id:string; text:string; engine:string; title:string; pinned?:boolean; targets:ChatSendTarget[]}
export type ChatSendStatusItem = ChatSendPreview & {sourceSessionId:string; sourceTitle?:string; textTruncated?:boolean}
type TargetSnapshot = {profileId?:string; configId?:string; remoteId?:string}
type PeerEntry = {
  id:string
  sourceId:string
  sourceEngine:string
  sourceCwd:string
  session?:LiveSession
  targetId:string
  title:string
  engine:string
  cwd:string
  lastDeliveryId?:string
  lastSentAt:number
  returnedReplyKey?:string
  knownReply?:{deliveryId:string; key:string}
  lastState?:ChatSendPeerState
  lastCanReturn?:boolean
}
type PendingRequest = {
  source:ChatDelivery['source']
  sourceId:string
  sourceTitle?:string
  session?:LiveSession
  userMessage?:SessionMessage
  sourceCwd?:string
  sourceEngine?:string
  nativeCheck?:()=>void
  cleanup?:()=>void
  targetSnapshots:Map<string,TargetSnapshot>
  preview:ChatSendPreview
  submitting:boolean
}
type DirectTurn = {session:LiveSession; turn:Turn}
type Services = {
  sessions: ReadonlyMap<string, LiveSession>
  list(sourceId:string): Promise<Row[]>
  recent(target:ReadTarget,signal:AbortSignal):Promise<RecentText>
  busy(s:LiveSession):boolean
  nativeBusy?(nativeSessionId:string):boolean
  changed(s:LiveSession):void
  nativeChanged?():void
  deliver(input:ChatDelivery):Promise<{deliveryId:string}>
  signal?:AbortSignal
}
const MAX_PENDING_PER_SOURCE = 8
const MAX_MULTI_SENDS_PER_TURN = 3
const MAX_RETURN_CHARS = 12_000
const PET_INLINE_MAX_CHARS = 280
const PET_INLINE_MAX_LINES = 5
const invalid = () => reject(400,'Invalid send request')
const expired = () => reject(409,'This send request has expired')
const busy = () => Object.assign(reject(409,'The destination is busy. Message not sent.'),{code:'handoff_target_busy'})
const quotaExceeded = () => Object.assign(reject(409,'Send limit reached for this turn. Nothing sent.'),{code:'chat_send_quota_exceeded'})
const normalize = (s:string) => s.trim().toLowerCase()
const validText = (s:unknown): s is string => typeof s === 'string' && s.length <= 64*1024 && !messageTextIssue(s)

function boundedReturnText(raw:string) {
  if (raw.length <= MAX_RETURN_CHARS) return raw
  const marker = `\n\n[... 回传正文过长已截断（原长 ${raw.length} 字符，仅保留首尾）。完整内容请查看目标会话或使用 read_session / 交付文件 ...]\n\n`
  const budget = MAX_RETURN_CHARS - marker.length
  const headLen = Math.floor(budget / 2)
  const tailLen = budget - headLen
  const head = raw.slice(0, headLen).replace(/[\uD800-\uDBFF]$/, '')
  const tail = raw.slice(-tailLen).replace(/^[\uDC00-\uDFFF]/, '')
  return `${head}${marker}${tail}`
}

function latestReplyForDelivery(messages:readonly SessionMessage[], deliveryId:string) {
  let sentIdx = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user' && messages[i]?.manualHandoff?.deliveryId === deliveryId) {
      sentIdx = i
      break
    }
  }
  if (sentIdx < 0) return undefined
  let turnUserIdx = sentIdx
  for (let i = messages.length - 1; i > sentIdx; i--) {
    if (messages[i]?.role === 'user') {
      turnUserIdx = i
      break
    }
  }
  const assistantIndices: number[] = []
  for (let i = turnUserIdx + 1; i < messages.length; i++) {
    if (messages[i]?.role === 'user') break
    if (messages[i]?.role === 'assistant') assistantIndices.push(i)
  }
  const index = finalReplyIndex(messages, assistantIndices)
  if (index === undefined) return undefined
  const rawText = messages[index]?.text
  if (typeof rawText !== 'string' || messageTextIssue(rawText)) return undefined
  const text = boundedReturnText(rawText)
  if (messageTextIssue(text)) return undefined
  return {index, rawText, text, key:`${deliveryId}:${index}`}
}

function matchesSourceMessage(actual: SessionMessage | undefined, expected: SessionMessage | undefined) {
  if (!actual || !expected) return false
  if (actual === expected) return true
  return actual.role === 'user' && actual.role === expected.role &&
    actual.text === expected.text && actual.timestamp === expected.timestamp &&
    !actual.manualHandoff && !expected.manualHandoff
}

function query(args:unknown,userText:string,linkedIds?:ReadonlySet<string>) {
  if (!isObject(args) || Object.keys(args).some(key => !['engine','title','text','cwd','sessionId'].includes(key)) || !validText(args.text)) throw invalid()
  const {engine='',title='',text,cwd='',sessionId=''} = args
  const ids = mentionedSessions(userText)
  const recipient = ids && typeof sessionId==='string' && ids.length ? selectedSession(ids,sessionId.trim()) : undefined
  const linked = ids && !ids.length && linkedIds?.size && typeof sessionId==='string' && sessionId.trim()
    ? selectedSession([...linkedIds], sessionId.trim())
    : undefined
  if (typeof engine !== 'string' || typeof title !== 'string' || engine.length > 80 || title.length > 256 ||
      typeof cwd !== 'string' || cwd.length > 4096 || typeof sessionId !== 'string' || (!recipient && !linked && sessionId.length > 263) ||
      !ids || (ids.length && !recipient) ||
      !(recipient || linked || engine.trim() || title.trim() || sessionId.trim())) throw invalid()
  return {
    engine:normalize(engine),
    title:normalize(title),
    text,
    cwd:normalizeCwdKey(cwd),
    sessionId:recipient ?? linked ?? sessionId.trim(),
    pinned:!!recipient,
    linked:!!linked,
    multiple:ids.length>1,
  }
}

export function createChatSend({sessions,list,recent,busy:isBusy,nativeBusy,changed,nativeChanged,deliver,signal:hostSignal}: Services) {
  const used = new WeakMap<Turn,Set<string>>()
  const pending = new Map<string,Map<string,PendingRequest>>()
  const peers = new Map<string,Map<string,PeerEntry>>()

  function removeEntry(entry:PendingRequest) {
    entry.cleanup?.()
    entry.cleanup = undefined
    const bucket = pending.get(entry.sourceId)
    if (!bucket || bucket.get(entry.preview.id) !== entry) return false
    bucket.delete(entry.preview.id)
    if (!bucket.size) pending.delete(entry.sourceId)
    return true
  }

  function clearAll() {
    for (const bucket of [...pending.values()]) {
      for (const entry of [...bucket.values()]) removeEntry(entry)
    }
    peers.clear()
  }
  hostSignal?.addEventListener('abort', clearAll, {once:true})

  function linkedTargetIds(sourceId:string) {
    const map = peers.get(sourceId)
    return map ? new Set(map.keys()) : new Set<string>()
  }
  function targetBusy(t:ChatSendTarget) {
    if (t.engine === 'native') return nativeBusy ? Boolean(nativeBusy(t.id.slice('native:'.length))) : t.busy
    const to = sessions.get(t.id)
    return Boolean(to && isBusy(to))
  }
  function liveTargets(targets:readonly ChatSendTarget[]): ChatSendTarget[] {
    return targets.map(t => ({...t, busy:targetBusy(t)}))
  }
  function peerSnapshot(entry:PeerEntry): ChatSendPeer {
    let state: ChatSendPeerState = 'idle'
    let canReturn = false
    if (entry.engine === 'native') {
      state = nativeBusy?.(entry.targetId.slice('native:'.length)) ? 'running' : 'idle'
    } else {
      const to = sessions.get(entry.targetId)
      if (to && !to.record.archived) {
        if (isBusy(to)) {
          state = 'running'
        } else {
          const messages = loadedMessages(to.record)
          if (messages) {
            const reply = entry.lastDeliveryId ? latestReplyForDelivery(messages, entry.lastDeliveryId) : undefined
            entry.knownReply = reply && entry.lastDeliveryId ? { deliveryId: entry.lastDeliveryId, key: reply.key } : undefined
            if (reply && reply.key !== entry.returnedReplyKey) {
              state = 'done'
              canReturn = true
            } else if (to.record.lastError && to.unreadError) {
              state = 'error'
            }
          } else if (entry.lastDeliveryId && entry.knownReply?.deliveryId === entry.lastDeliveryId && entry.knownReply.key !== entry.returnedReplyKey) {
            state = 'done'
            canReturn = true
          } else if (to.record.lastError && to.unreadError) {
            state = 'error'
          }
        }
      }
    }
    const title = (entry.engine !== 'native' ? sessions.get(entry.targetId)?.record.title : undefined) || entry.title
    return {
      id: entry.id,
      targetId: entry.targetId,
      title,
      engine: entry.engine,
      cwd: entry.cwd,
      state,
      canReturn,
      lastSentAt: entry.lastSentAt,
    }
  }
  function upsertPeer(input:{
    sourceId:string
    sourceEngine:string
    sourceCwd:string
    session?:LiveSession
    target:ChatSendTarget
    deliveryId:string
  }) {
    let map = peers.get(input.sourceId)
    if (!map) {
      map = new Map()
      peers.set(input.sourceId, map)
    }
    const existing = map.get(input.target.id)
    const entry: PeerEntry = {
      id: existing?.id ?? randomUUID(),
      sourceId: input.sourceId,
      sourceEngine: input.sourceEngine,
      sourceCwd: input.sourceCwd,
      session: input.session,
      targetId: input.target.id,
      title: input.target.title,
      engine: input.target.engine,
      cwd: input.target.cwd,
      lastDeliveryId: input.deliveryId,
      lastSentAt: Date.now(),
      returnedReplyKey: undefined,
      knownReply: undefined,
    }
    const snap = peerSnapshot(entry)
    entry.lastState = snap.state
    entry.lastCanReturn = snap.canReturn
    map.set(input.target.id, entry)
  }
  function linkReadPeer(input:{
    sourceId:string
    sourceEngine:string
    sourceCwd:string
    session?:LiveSession
    target:ChatSendTarget
  }) {
    if (peers.get(input.sourceId)?.has(input.target.id)) return false
    let map = peers.get(input.sourceId)
    if (!map) {
      map = new Map()
      peers.set(input.sourceId, map)
    }
    const entry: PeerEntry = {
      id: randomUUID(),
      sourceId: input.sourceId,
      sourceEngine: input.sourceEngine,
      sourceCwd: input.sourceCwd,
      session: input.session,
      targetId: input.target.id,
      title: input.target.title,
      engine: input.target.engine,
      cwd: input.target.cwd,
      lastDeliveryId: undefined,
      lastSentAt: 0,
      knownReply: undefined,
    }
    const snap = peerSnapshot(entry)
    entry.lastState = snap.state
    entry.lastCanReturn = snap.canReturn
    map.set(input.target.id, entry)
    return true
  }
  function toStatusItem(entry:PendingRequest): ChatSendStatusItem {
    const lines = entry.preview.text.split(/\r?\n/)
    const chars = Array.from(entry.preview.text)
    const truncated = chars.length > PET_INLINE_MAX_CHARS || lines.length > PET_INLINE_MAX_LINES
    let text = entry.preview.text
    if (truncated) {
      const cappedLines = lines.slice(0, PET_INLINE_MAX_LINES).join('\n')
      const cappedChars = Array.from(cappedLines)
      const trimmed = (cappedChars.length > PET_INLINE_MAX_CHARS ? cappedChars.slice(0, PET_INLINE_MAX_CHARS).join('') : cappedLines).trimEnd()
      text = `${trimmed}…`
    }
    return {
      ...entry.preview,
      text,
      targets: liveTargets(entry.preview.targets),
      sourceSessionId: entry.sourceId,
      ...(entry.sourceTitle ? {sourceTitle:entry.sourceTitle} : {}),
      ...(truncated ? {textTruncated:true} : {}),
    }
  }
  function entriesForSession(s:LiveSession) {
    const bucket = pending.get(s.record.id)
    if (!bucket) return []
    return [...bucket.values()].filter(entry => entry.session === s)
  }
  function view(s:LiveSession) {
    const requests = entriesForSession(s).map(entry => ({
      ...entry.preview,
      targets: liveTargets(entry.preview.targets),
    }))
    const peerList = [...(peers.get(s.record.id)?.values() ?? [])]
      .filter(entry => entry.session === s)
      .map(peerSnapshot)
    return requests.length || peerList.length
      ? {...(requests.length ? {requests} : {}), ...(peerList.length ? {peers:peerList} : {})}
      : undefined
  }
  function statusFor(s:LiveSession): ChatSendStatusItem[] {
    return entriesForSession(s).map(toStatusItem)
  }
  function verifyEntrySource(entry:PendingRequest) {
    if (entry.session) {
      const s = entry.session
      const messages = loadedMessages(s.record)
      if (sessions.get(entry.sourceId) !== s || s.closing || s.record.archived || isChild(s.record) ||
          s.record.cwd !== entry.sourceCwd || s.record.engine !== entry.sourceEngine ||
          entry.source.kind !== 'direct' || !messages || !matchesSourceMessage(messages[entry.source.index], entry.userMessage)) throw expired()
      return
    }
    entry.nativeCheck?.()
  }
  async function decide(data: Record<string,unknown>, load?: LoadRecord) {
    const id = data.sourceSessionId
    if (typeof id !== 'string') throw expired()
    const s = sessions.get(id)
    if (data.action === 'revoke') {
      const peerMap = peers.get(id)
      if (!peerMap) throw expired()
      const refId = typeof data.peerId === 'string' ? data.peerId : data.grantId
      const matched = [...peerMap.entries()].find(([,entry]) => entry.id === refId)
      if (!matched || (matched[1].session && matched[1].session !== s)) throw expired()
      peerMap.delete(matched[0])
      if (!peerMap.size) peers.delete(id)
      if (matched[1].session) changed(matched[1].session)
      else nativeChanged?.()
      return
    }
    if (data.action === 'return') {
      const peerMap = peers.get(id)
      const peer = peerMap && [...peerMap.values()].find(entry => entry.id === data.peerId)
      if (!peer || (peer.session && peer.session !== s)) throw expired()
      if (peer.session && (sessions.get(id) !== peer.session || peer.session.closing || peer.session.record.archived || isBusy(peer.session))) {
        throw peer.session && isBusy(peer.session) ? busy() : expired()
      }
      const to = sessions.get(peer.targetId)
      if (!to || to.closing || to.record.archived || isChild(to.record)) throw expired()
      if (isBusy(to)) throw busy()
      if (load) {
        const pendingLoads: Promise<void>[] = []
        const targetLoad = load(to.record)
        if (targetLoad) pendingLoads.push(targetLoad)
        if (peer.session) {
          const sourceLoad = load(peer.session.record)
          if (sourceLoad) pendingLoads.push(sourceLoad)
        }
        if (pendingLoads.length) await Promise.all(pendingLoads)
      }
      if (peers.get(id)?.get(peer.targetId) !== peer || sessions.get(peer.targetId) !== to ||
          to.closing || to.record.archived || isChild(to.record) ||
          (peer.session && (sessions.get(id) !== peer.session || peer.session.closing || peer.session.record.archived))) throw expired()
      if (isBusy(to) || (peer.session && isBusy(peer.session))) throw busy()
      const targetMessages = loadedMessages(to.record)
      const reply = targetMessages && peer.lastDeliveryId ? latestReplyForDelivery(targetMessages, peer.lastDeliveryId) : undefined
      if (!reply || reply.key === peer.returnedReplyKey) throw expired()
      await deliver({
        source: {kind:'direct', id:to.record.id, index:reply.index},
        target: {id:peer.sourceId, engine:peer.sourceEngine, cwd:peer.sourceCwd},
        text: reply.text,
        requestId: randomUUID(),
        check() {
          const liveMessages = loadedMessages(to.record)
          if (sessions.get(peer.targetId) !== to || to.closing || to.record.archived || isChild(to.record) ||
              isBusy(to) || !liveMessages || liveMessages[reply.index]?.text !== reply.rawText ||
              peers.get(id)?.get(peer.targetId) !== peer ||
              (peer.session && (sessions.get(id) !== peer.session || peer.session.closing || peer.session.record.archived))) throw expired()
        },
      })
      peer.returnedReplyKey = reply.key
      const snap = peerSnapshot(peer)
      peer.lastState = snap.state
      peer.lastCanReturn = snap.canReturn
      if (peer.session) changed(peer.session)
      else nativeChanged?.()
      return
    }
    const entry = typeof data.requestId === 'string' ? pending.get(id)?.get(data.requestId) : undefined
    if (!entry || (entry.session && entry.session !== s) || entry.submitting) throw expired()
    const notify = () => entry.session ? changed(entry.session) : nativeChanged?.()
    if (data.action === 'cancel') {
      removeEntry(entry)
      notify()
      return
    }
    if (data.action !== 'send') throw invalid()
    const target = entry.preview.targets.find(t => t.id === data.targetSessionId)
    if (!target || !validText(data.text) || Object.hasOwn(data, 'remember')) throw invalid()
    const verifyTargetBinding = () => {
      const snap = entry.targetSnapshots.get(target.id)
      const current = sessions.get(target.id)?.record
      if (snap && current && (current.profileId !== snap.profileId || current.configId !== snap.configId ||
          (snap.remoteId && current.remoteId !== snap.remoteId))) throw expired()
    }
    if (entry.session && load) {
      await load(entry.session.record)
      if (pending.get(id)?.get(entry.preview.id) !== entry || entry.session !== sessions.get(id) || entry.submitting) throw expired()
    }
    try {
      verifyEntrySource(entry)
    } catch {
      removeEntry(entry)
      notify()
      throw expired()
    }
    if (targetBusy(target)) {
      entry.preview.text = data.text
      entry.preview.targets = entry.preview.targets.map(t => t.id === target.id ? {...t, busy:true} : {...t, busy:targetBusy(t)})
      notify()
      throw busy()
    }
    entry.submitting = true
    let sourceInvalid = false
    const verify = () => {
      try { verifyEntrySource(entry) } catch { sourceInvalid = true; throw expired() }
      verifyTargetBinding()
    }
    try {
      const receipt = await deliver({source:entry.source, target:{id:target.id, cwd:target.cwd, engine:target.engine}, text:data.text, requestId:entry.preview.id, check:verify})
      removeEntry(entry)
      const sourceEngine = entry.session ? entry.sourceEngine ?? entry.session.record.engine : 'native'
      const sourceCwd = entry.session ? entry.sourceCwd ?? entry.session.record.cwd : (entry.source.kind === 'native' ? entry.source.info.cwd : '')
      upsertPeer({
        sourceId: entry.sourceId,
        sourceEngine,
        sourceCwd,
        session: entry.session,
        target,
        deliveryId: receipt.deliveryId,
      })
      notify()
    } catch (error) {
      entry.submitting = false
      if (sourceInvalid) removeEntry(entry)
      else {
        entry.preview.text = data.text
        entry.preview.targets = liveTargets(entry.preview.targets)
      }
      notify()
      throw error
    }
  }
  async function read(sourceId:string,userText:string,args:unknown,signal:AbortSignal,check:()=>void,
      linkedIds?:ReadonlySet<string>,sourceMeta?:{sourceEngine:string;sourceCwd:string;session?:LiveSession}) {
    const selection=readSelection(args,userText,linkedIds)
    if (!selection || selection.id===sourceId) throw invalid()
    check()
    const row=(await list(sourceId)).find(r=>r.id===selection.id)
    check()
    if (!row || row.archived || !row.cwd || (sourceId.startsWith('native:') && row.engine==='native')) throw expired()
    const target=sessions.get(row.id), source=sessions.get(sourceId)
    const record=target?.record, key=record && changeKey(record)
    const verify=()=>{
      check()
      if (signal.aborted || target!==sessions.get(row.id) || target?.record!==record || (record && (record.archived || isChild(record) ||
          record.engine!==row.engine || record.cwd!==row.cwd || changeKey(record)!==key ||
          (source && changeKey(source.record)===key)))) throw expired()
    }
    verify()
    const context=selection.context ? recentContext(await recent(row,signal)) : undefined
    verify()
    const targetBusyNow = !!row.busy || !!target && isBusy(target)
    if (sourceMeta && linkReadPeer({
      sourceId,
      ...sourceMeta,
      target: {id:row.id, engine:row.engine, cwd:row.cwd, title:row.title || row.engine, busy:targetBusyNow},
    })) {
      if (sourceMeta.session) changed(sourceMeta.session)
      else nativeChanged?.()
    }
    return JSON.stringify({sessionId:row.id,engine:row.engine,busy:targetBusyNow,readOnly:!!row.readOnly,...context})
  }
  async function call(sourceId:string, adapter:Adapter, name:ChatOperation, args:unknown, signal:AbortSignal) {
    const s = sessions.get(sourceId)
    const turn = s?.turn, user = turn?.userMessage
    if (!s || !turn || !user || user.role !== 'user' || user.manualHandoff || isChild(s.record)) throw expired()
    const index = s.record.messages.lastIndexOf(user)
    const check = () => {
      if (signal.aborted || !s.busy || s.turn !== turn || turn.settling || s.cancelling || s.closing || s.adapter !== adapter ||
          sessions.get(sourceId) !== s || index < 0 || s.record.messages[index] !== user) throw expired()
    }
    check()
    const linkedIds = linkedTargetIds(sourceId)
    if (name==='read_session') {
      return read(sourceId,user.text,args,signal,check,linkedIds,{sourceEngine:s.record.engine,sourceCwd:s.record.cwd,session:s})
    }
    const turnUsed = used.get(turn) ?? new Set<string>()
    if (turnUsed.has('*')) throw quotaExceeded()
    const filter = query(args,user.text,linkedIds)
    const multiAllowed = filter.multiple || filter.linked || Boolean(filter.sessionId)
    const quotaKey = multiAllowed ? filter.sessionId : '*'
    if (turnUsed.has(quotaKey) || (!multiAllowed && turnUsed.size > 0) || turnUsed.size >= MAX_MULTI_SENDS_PER_TURN) throw quotaExceeded()
    turnUsed.add(quotaKey)
    used.set(turn,turnUsed)
    return send({kind:'direct',id:sourceId,index},filter,signal,check,{session:s,turn})
  }
  function callNative(source:NativeChatSource,name:ChatOperation,args:unknown,signal:AbortSignal,check:()=>void,userText:string,
      checkOwner?:()=>void,shutdownSignal?:AbortSignal) {
    const linkedIds = linkedTargetIds('native:'+source.info.id)
    if (name==='read_session') return read('native:'+source.info.id,userText,args,signal,check,linkedIds,{sourceEngine:'native',sourceCwd:source.info.cwd})
    return send(source,query(args,userText,linkedIds),signal,check,undefined,checkOwner ?? check,shutdownSignal)
  }
  async function send(source:ChatDelivery['source'],filter:ReturnType<typeof query>,signal:AbortSignal,guard:()=>void,
      direct?:DirectTurn,nativeCheck?:()=>void,shutdownSignal?:AbortSignal) {
    const {engine,title,text,cwd,sessionId} = filter
    const sourceId = source.kind === 'native' ? 'native:'+source.info.id : source.id
    const notify = () => direct ? changed(direct.session) : nativeChanged?.()
    const check = () => {
      if (signal.aborted) throw expired()
      guard()
    }
    check()
    const rows = await list(sourceId)
    check()
    const targets:ChatSendTarget[] = []
    for (const row of rows) {
      if (row.id === sourceId || row.archived || row.readOnly || !row.cwd || (!direct && row.engine === 'native')) continue
      // An exact mention marker or linked peer pins the destination by ID,
      // ignoring model-supplied engine/title/cwd hints.
      if (filter.pinned || filter.linked) {
        if (row.id !== sessionId) continue
      } else if ((engine && normalize(row.engine) !== engine) ||
          (title && !normalize(row.title ?? '').includes(title)) ||
          (cwd && normalizeCwdKey(row.cwd) !== cwd) ||
          (sessionId && row.id !== sessionId && (row.engine !== 'native' || row.id !== 'native:'+sessionId))) continue
      const to = sessions.get(row.id)
      if (to && (isChild(to.record) || (direct && changeKey(to.record) === changeKey(direct.session.record)))) continue
      targets.push({id:row.id,engine:row.engine,cwd:row.cwd,title:row.title || row.engine,busy:Boolean(row.busy || (to && isBusy(to)))})
    }
    if (!targets.length) return 'No matching destination. Nothing sent. Ask for the engine or session title.'
    if (targets.length > 100) return 'Too many matches. Nothing sent. Ask for a more specific title.'
    const requestId = randomUUID()
    check()
    if (shutdownSignal?.aborted || hostSignal?.aborted) throw expired()
    let bucket = pending.get(sourceId)
    if (bucket && bucket.size >= MAX_PENDING_PER_SOURCE) {
      return 'Too many pending send requests in Direct Chat. Ask the user to send or cancel existing requests first.'
    }
    const resolvedSingle = targets.length === 1 && (filter.pinned || filter.linked || (!title && !engine))
    const preview:ChatSendPreview = {
      id: requestId,
      text,
      engine: resolvedSingle ? targets[0].engine : engine,
      title: resolvedSingle ? targets[0].title : title,
      pinned: (filter.pinned || filter.linked) && targets.length === 1,
      targets,
    }
    const targetSnapshots = new Map<string,TargetSnapshot>()
    for (const target of targets) {
      const record = sessions.get(target.id)?.record
      if (record) targetSnapshots.set(target.id, {profileId:record.profileId, configId:record.configId, remoteId:record.remoteId})
    }
    const entry:PendingRequest = {
      source,
      sourceId,
      sourceTitle: direct ? direct.session.record.title : source.kind === 'native' ? source.info.title : undefined,
      session: direct?.session,
      userMessage: direct?.turn.userMessage,
      sourceCwd: direct?.session.record.cwd,
      sourceEngine: direct?.session.record.engine,
      nativeCheck: direct ? undefined : nativeCheck,
      targetSnapshots,
      preview,
      submitting: false,
    }
    if (shutdownSignal) {
      const onShutdown = () => {
        if (removeEntry(entry)) nativeChanged?.()
      }
      shutdownSignal.addEventListener('abort', onShutdown, {once:true})
      entry.cleanup = () => shutdownSignal.removeEventListener('abort', onShutdown)
    }
    if (!bucket) {
      bucket = new Map()
      pending.set(sourceId, bucket)
    }
    bucket.set(requestId, entry)
    notify()
    if (targets.every(t => t.busy)) {
      return 'Destination is currently busy. Created a pending send request in Direct Chat (not sent yet) so the user can send it once the destination is available.'
    }
    return 'Created a pending send request in Direct Chat. Nothing sent yet; the user must confirm in Direct Chat.'
  }
  function nativeRequests(): Record<string,ChatSendStatusItem[]> {
    const out: Record<string,ChatSendStatusItem[]> = {}
    for (const [key, bucket] of [...pending.entries()]) {
      const items: ChatSendStatusItem[] = []
      for (const entry of [...bucket.values()]) {
        if (entry.session) continue
        try {
          entry.nativeCheck?.()
        } catch {
          removeEntry(entry)
          continue
        }
        items.push(toStatusItem(entry))
      }
      if (items.length) out[key] = items
    }
    return out
  }
  function nativePeers(): Record<string,ChatSendPeer[]> {
    const out: Record<string,ChatSendPeer[]> = {}
    for (const [key, map] of peers.entries()) {
      if (!key.startsWith('native:') || !map.size) continue
      const items = [...map.values()].map(peerSnapshot)
      if (items.length) out[key] = items
    }
    return out
  }
  function nativePreview(key:string,requestId:string): ChatSendPreview {
    const entry = pending.get(key)?.get(requestId)
    if (!entry || entry.session) throw expired()
    try {
      entry.nativeCheck?.()
    } catch {
      removeEntry(entry)
      nativeChanged?.()
      throw expired()
    }
    return {...entry.preview, targets:liveTargets(entry.preview.targets)}
  }
  function isLinked(sourceId:string, targetId:string) {
    const ids = linkedTargetIds(sourceId)
    return ids.size > 0 && Boolean(selectedSession([...ids], targetId))
  }
  function syncTargets(): LiveSession[] {
    const updated = new Set<LiveSession>()
    for (const bucket of pending.values()) {
      for (const entry of bucket.values()) {
        if (!entry.session || !entry.session.clients.size) continue
        let changedTarget = false
        const nextTargets = entry.preview.targets.map(t => {
          const busyNow = targetBusy(t)
          if (busyNow !== t.busy) changedTarget = true
          return busyNow === t.busy ? t : {...t, busy:busyNow}
        })
        if (changedTarget) {
          entry.preview.targets = nextTargets
          updated.add(entry.session)
        }
      }
    }
    for (const map of peers.values()) {
      for (const entry of map.values()) {
        const snap = peerSnapshot(entry)
        const changedState = snap.state !== entry.lastState || snap.canReturn !== entry.lastCanReturn
        entry.lastState = snap.state
        entry.lastCanReturn = snap.canReturn
        if (entry.session && entry.session.clients.size > 0 && changedState) {
          updated.add(entry.session)
        }
      }
    }
    return [...updated]
  }
  function forget(sessionId:string) {
    let notifyNative = false
    const notifyDirect = new Set<LiveSession>()
    const bucket = pending.get(sessionId)
    if (bucket?.size) {
      for (const entry of [...bucket.values()]) {
        if (entry.session) notifyDirect.add(entry.session)
        else notifyNative = true
        removeEntry(entry)
      }
    }
    if (peers.delete(sessionId)) {
      const s = sessions.get(sessionId)
      if (s) notifyDirect.add(s)
      else if (sessionId.startsWith('native:')) notifyNative = true
    }
    for (const [sourceId, map] of [...peers.entries()]) {
      const removed = map.get(sessionId)
      if (!removed) continue
      map.delete(sessionId)
      if (!map.size) peers.delete(sourceId)
      if (removed.session) notifyDirect.add(removed.session)
      else notifyNative = true
    }
    for (const s of notifyDirect) changed(s)
    if (notifyNative) nativeChanged?.()
  }
  return {view,statusFor,decide,call,callNative,nativeRequests,nativePeers,nativePreview,isLinked,syncTargets,forget}
}
