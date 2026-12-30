import { chatSendTool, chatReadTool, readDenied } from './chat-tool.mjs'
import type { createChatSend } from './chat-send.mjs'
import { validDshMessage, validHostSessionId } from './dsh-message-source.mjs'
import { mentionedSessions, selectedSession } from '../shared/session-mention.mjs'
import { isObject, requestError } from './http.mjs'

type Session = {
  id:string; header:{id:string; cwd?:string; origin?:string; delegationDepth?:number}; seq:number
  eventAt(seq:number):{type:string; data:{title?:string; id?:string; content?:readonly {type:string;text?:string}[]; source?:{
    kind:string; rpcId?:string; principal?:unknown; directChatHandoff?:unknown
  }}} | undefined
}
type Agent = {id:string; session:Session; status:string}
type Definition = {
  name:string; description:string; parameters:Record<string,unknown>; timeoutMs:number
  output:{schema:{type:'string'}; render(args:unknown,value:string):{type:'text';text:string}[]}
  execute(args:unknown,exec:{agent?:Agent;signal:AbortSignal}):Promise<string>
}
export type DshChatHost = {
  tools?:{register(tool:Definition,options:{when(input:{agent:Agent}):boolean}):()=>void}
  agents?:{get(id:string):Agent|undefined; currentInitiator():Agent|undefined; turnBoundaryOf(session:Session):{openTurnStartSeq:number|null}}
  sessions?:{get(id:string):Session|undefined}
  workspaceRegistry?:{archivedSessionIds:readonly string[]}
}

// Host authority is separate from MCP: the model supplies neither the source
// session nor the user event. Only the owner RPC on the current turn qualifies.
export function registerDshChatTool(ctx:DshChatHost,signal:AbortSignal,call:ReturnType<typeof createChatSend>['callNative'],
    isLinked?:(sourceId:string,targetId:string)=>boolean) {
  const {tools,agents,sessions,workspaceRegistry} = ctx
  if (!tools?.register || !agents?.currentInitiator || !agents.turnBoundaryOf || !agents.get || !sessions?.get || !workspaceRegistry) return
  const used = new WeakMap<Session,{start:number;keys:Set<string>}>()
  function active(agent:Agent) {
    const {session,id} = agent
    return !signal.aborted && validHostSessionId(id) && session.id === id && session.header.id === id &&
      agent.status === 'running' && agents?.get(id) === agent && sessions?.get(id) === session &&
      !session.header.origin && !session.header.delegationDepth && !!session.header.cwd &&
      workspaceRegistry?.archivedSessionIds?.includes(id) === false
  }
  function ownerMessage(session:Session,start:number) {
    let locator
    for (let seq=start+1;seq<session.seq;seq++) {
      const event = session.eventAt(seq)
      if (event?.type !== 'user/message') continue
      const {source,id:messageId} = event.data
      if (source?.kind !== 'user') continue
      if (source.principal !== undefined || source.directChatHandoff !== undefined || !source.rpcId) return
      locator = {seq,messageId}
    }
    return validDshMessage(locator) ? locator : undefined
  }
  const registrations = [chatSendTool,chatReadTool].map(tool=>tools.register({
    name:tool.name,
    description:tool.description+(tool===chatReadTool ? ' For CLI markers only. Native DSH references use the host snapshot.' : ' Only existing CLI destinations are supported. The owner must confirm in Direct Chat.'),
    parameters:tool===chatReadTool ? tool.inputSchema : {...chatSendTool.inputSchema,properties:{...chatSendTool.inputSchema.properties,
      engine:{type:'string',description:'Destination CLI engine, e.g. codex, claude or agy.'}}},
    timeoutMs:65_000,
    output:{schema:{type:'string'},render:(_,text)=>[{type:'text',text}]},
    async execute(args,{agent,signal:execution}) {
      const sending=tool.name===chatSendTool.name
      const denied=sending ? 'Not available for this turn. Nothing sent.' : readDenied
      const quotaMsg='Send limit reached for this turn (duplicate target or max 3 destinations per turn). Nothing sent.'
      if (!agent || execution.aborted || !active(agent) || agents.currentInitiator() !== agent) return denied
      const {id,session} = agent
      const start = agents.turnBoundaryOf(session).openTurnStartSeq
      const cwd = session.header.cwd
      if (!cwd || start === null || !Number.isSafeInteger(start) || start < 0 ||
          session.eventAt(start)?.type !== 'turn/start') return denied
      const locator = ownerMessage(session,start)
      if (!locator) return denied
      const userText=session.eventAt(locator.seq)?.data.content?.filter(block=>block.type==='text').map(block=>block.text).join('') ?? ''
      if (sending) {
        const prev = used.get(session)
        const entry = prev && prev.start === start ? prev : {start, keys:new Set<string>()}
        const ids = mentionedSessions(userText)
        const rawSessionId = isObject(args) && typeof args.sessionId === 'string' ? args.sessionId.trim() : ''
        const explicitId = ids !== null && ids.length === 0 && Boolean(rawSessionId)
        if ((ids && ids.length > 1) || explicitId) {
          const recipient = ids && ids.length > 1
            ? (rawSessionId ? selectedSession(ids, rawSessionId) : undefined)
            : rawSessionId
          if (!recipient) return denied
          if (entry.keys.has(recipient) || entry.keys.size >= 3 || entry.keys.has('*')) return quotaMsg
          entry.keys.add(recipient)
        } else {
          if (entry.keys.size > 0) return quotaMsg
          entry.keys.add('*')
        }
        used.set(session,entry)
      }
      let title='DSH'
      for (let i=session.seq-1;sending && i>=0;i--) {
        const event=session.eventAt(i)
        if (event?.type === 'session/title') {title=event.data.title || title;break}
      }
      const checkLive = () => {
        if (execution.aborted || !active(agent) || agents.currentInitiator() !== agent || session.header.cwd !== cwd ||
            agents.turnBoundaryOf(session).openTurnStartSeq !== start) throw Error(denied)
        const current=ownerMessage(session,start)
        if (current?.seq !== locator.seq || current.messageId !== locator.messageId) throw Error(denied)
      }
      const checkOwner = () => {
        if (signal.aborted || !validHostSessionId(id) || session.id !== id || session.header.id !== id ||
            sessions?.get(id) !== session || session.header.origin || session.header.delegationDepth ||
            session.header.cwd !== cwd || workspaceRegistry?.archivedSessionIds?.includes(id) !== false) throw Error(denied)
        const event = session.eventAt(locator.seq)
        if (event?.type !== 'user/message' || event.data.id !== locator.messageId ||
            event.data.source?.kind !== 'user' || event.data.source.principal !== undefined ||
            event.data.source.directChatHandoff !== undefined || !event.data.source.rpcId) throw Error(denied)
      }
      try {
        return await call({kind:'native',info:{id,cwd,title,engine:'native'},locator},tool.name,args,
          AbortSignal.any([signal,execution]),checkLive,userText,checkOwner,signal)
      } catch (error) {
        if (!sending) return readDenied
        const code = requestError(error).code
        return code === 'handoff_target_busy' ? 'Destination busy. Nothing queued or sent.'
          : code === 'chat_send_quota_exceeded' ? quotaMsg
          : 'Delivery not confirmed. Do not retry. Ask the user to check Direct Chat.'
      }
    },
  },{when:({agent})=>active(agent)}))
  return ()=>registrations.forEach(dispose=>dispose())
}
