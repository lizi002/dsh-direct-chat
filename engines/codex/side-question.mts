import type { connect } from '../../server/cli-wire.mjs'
import { chatToolServerName } from '../../server/cli-launch.mjs'

type Wire = Pick<ReturnType<typeof connect>, 'request'>
type Settings = { threadId: string; cwd: string; model: string; modelProvider?: string; effort?: string; chatTool?: boolean }
type Frame = {
  threadId?: string; turnId?: string; itemId?: string; delta?: string
  turn?: { id?: string; status?: string }
  item?: { id?: string; type?: string; text?: string; phase?: string }
}
type Fork = { thread?: { id?: string; ephemeral?: boolean }; modelProvider?: string; sandbox?: { type?: string } }
type Active = {
  threadId: string; turnId?: string; answer?: string; phases: Map<string, string | undefined>; items: Map<string, string>
  unkeyedStreamed: string; onDelta?: (delta: string) => void; result: PromiseWithResolvers<string>
}

function streamedAnswer(active: Active) {
  const parts: string[] = []
  for (const [itemId, text] of active.items) {
    if (active.phases.get(itemId) !== 'commentary' && text) parts.push(text)
  }
  if (active.unkeyedStreamed) parts.push(active.unkeyedStreamed)
  return parts.join('')
}

// A side turn shares the transport, never the parent's turn state or approvals.
export function codexSideQuestion(wire: Wire, settings: () => Settings) {
  let active: Active | undefined
  function observe(method: string, frame: Frame) {
    if (!active || frame.threadId !== active.threadId) return false
    const id = frame.turnId ?? frame.turn?.id
    if (!id || (active.turnId && id !== active.turnId)) return true
    active.turnId = id
    if (method === 'item/started' && frame.item?.type === 'agentMessage' && frame.item.id) {
      active.phases.set(frame.item.id, frame.item.phase)
    }
    if (method === 'item/agentMessage/delta' && typeof frame.delta === 'string' && frame.delta) {
      const itemId = frame.itemId
      const phase = itemId ? active.phases.get(itemId) : undefined
      if (itemId) active.items.set(itemId, (active.items.get(itemId) ?? '') + frame.delta)
      else active.unkeyedStreamed += frame.delta
      if (phase !== 'commentary') {
        try { active.onDelta?.(frame.delta) } catch {}
      }
    }
    if (method === 'item/completed' && frame.item?.type === 'agentMessage') {
      if (frame.item.id) active.phases.set(frame.item.id, frame.item.phase)
      if (frame.item.phase !== 'commentary') active.answer = frame.item.text
    }
    if (method === 'turn/completed') {
      const text = active.answer?.trim() ? active.answer : streamedAnswer(active)
      if (frame.turn?.status === 'completed' && text.trim()) active.result.resolve(text)
      else active.result.reject(new Error('Codex did not complete the side question'))
    }
    return true
  }
  function close() { active?.result.reject(new Error('Codex side question closed')) }

  async function ask(question: string, signal: AbortSignal, onDelta?: (delta: string) => void) {
    signal.throwIfAborted()
    const { threadId: parent, cwd, model, modelProvider, effort, chatTool } = settings()
    const fork = await wire.request('thread/fork', {
      threadId: parent, cwd, model, modelProvider, ephemeral: true, excludeTurns: true,
      approvalPolicy: 'never', sandbox: 'read-only',
      config: { ...(chatTool ? { [`mcp_servers.${chatToolServerName}.enabled`]: false } : {}),
        'features.multi_agent': false, 'features.multi_agent_v2': false, 'features.goals': false,
        'features.shell_tool': false, web_search: 'disabled' },
      developerInstructions: 'Answer only the new side question. Inherited history is reference only. Do not continue earlier tasks, use tools or change any state.',
    }, 30_000) as Fork
    const threadId = fork?.thread?.id
    if (!threadId || threadId === parent) throw new Error('Invalid Codex side thread')
    const result = Promise.withResolvers<string>()
    // The wire can deliver the entire turn before the turn/start response.
    void result.promise.catch(() => {})
    const abort = () => result.reject(signal.reason)
    try {
      if (!fork.thread?.ephemeral || fork.sandbox?.type !== 'readOnly' || (modelProvider && fork.modelProvider !== modelProvider)) {
        throw new Error('Codex did not confirm an isolated side thread')
      }
      signal.throwIfAborted()
      active = { threadId, phases: new Map(), items: new Map(), unkeyedStreamed: '', onDelta, result }
      signal.addEventListener('abort', abort, { once: true })
      const started = await wire.request('turn/start', { threadId, model, effort, environments: [],
        input: [{ type: 'text', text: question, text_elements: [] }] }, 30_000) as Frame
      const id = started?.turn?.id
      if (!id || (active.turnId && active.turnId !== id)) throw new Error('Invalid Codex side turn')
      active.turnId = id
      return await result.promise
    } finally {
      signal.removeEventListener('abort', abort)
      const turnId = active?.turnId
      active = undefined
      if (turnId && signal.aborted) await wire.request('turn/interrupt', { threadId, turnId }, 3_000).catch(() => {})
      await wire.request('thread/unsubscribe', { threadId }, 3_000).catch(() => {})
    }
  }
  return { ask, observe, close }
}
