import { isDeepStrictEqual } from 'node:util'
import type { EngineEvents } from '../engines/types.mjs'
import { streamText } from '../shared/stream-text.mjs'
import { historyQuestion } from './question-history.mjs'
import { hasPendingTools, syncTurnWait, type LiveSession, type Preview, type Elicitation } from './live-session.mjs'
import type { SessionMessage, SessionRecord } from './session-storage.mjs'
import { capabilityUpdates, compactMessages, compactTool, foldTurnActivity, hasDisplayActivity,
  isPendingToolStatus, type TranscriptStep, type TranscriptUpdate } from './transcript-activity.mjs'

type Question = Extract<TranscriptStep, { kind: 'question' }>['question']
type Events = EngineEvents & {
  usage: { sessionTokens?: Record<string, number> }
  elicitation: Elicitation
}
export type SessionEvent = { [K in keyof Events]: [K, Events[K]] }[keyof Events]
type Services = {
  broadcast(session: LiveSession, type: string, data: unknown): void
  broadcastGlobalStatus(): void
  publishMessage(session: LiveSession, message: SessionMessage, clearActivity?: boolean): void
  snapshot(session: LiveSession): object
  save(session: LiveSession, record?: SessionRecord, force?: boolean): void
  scheduleSave(session: LiveSession): void
  setNativeTitle(session: LiveSession, title: unknown): void
  scheduleRelease(session: LiveSession): void
  notifyAgents(session: LiveSession): void
  refreshAgents(session: LiveSession): void
  taskState(session: LiveSession, status: string): void
}

export function createSessionEvents({ broadcast, broadcastGlobalStatus, publishMessage, snapshot, save, scheduleSave,
  setNativeTitle, scheduleRelease, notifyAgents, refreshAgents, taskState }: Services) {
  function isExecutionProgress(previous: TranscriptUpdate | undefined, next: TranscriptUpdate) {
    return next.execution && previous && isPendingToolStatus(next.status) && next.status === previous.status &&
      next.title === previous.title && next.kind === previous.kind && isDeepStrictEqual(next.locations, previous.locations)
  }
  function queueExecutionPreview(s: LiveSession, id: string, preview: Preview) {
    if (!s.clients.size) return
    const previews = s.executionPreviews ??= new Map()
    previews.set(id, preview)
    s.executionPreviewTimer ??= setTimeout(() => {
      s.executionPreviewTimer = undefined
      const messages = new Set<SessionMessage>()
      for (const item of previews.values()) {
        if ('message' in item) messages.add(item.message)
        else if (s.updates.includes(item)) broadcast(s, 'update', item)
      }
      previews.clear()
      for (const message of messages) {
        if (s.record.messages.includes(message)) publishMessage(s, message)
      }
    }, 50).unref()
  }
  function emit(s: LiveSession, ...[type, data]: SessionEvent) {
    if (type === 'codexLoginWarning') {
      if (!s.codexLoginWarning) {
        s.codexLoginWarning = true
        broadcast(s,'snapshot',snapshot(s))
      }
      return
    }
    if (type === 'history' && s.record.imported && Array.isArray(data?.messages)) {
      if (data.messages.length && !s.record.messages.length) {
        s.record.messages = compactMessages<EngineEvents['history']['messages']>(data.messages)
        delete s.record.historyNotice
        broadcast(s,'snapshot',snapshot(s))
      }
      return
    }
    if (type === 'turn_usage') {
      if (s.startedAt == null || !s.turn) return
      if (s.busy) s.lastActivityAt = Date.now()
      const { totalTokens, uncachedInputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens } = data ?? {}
      const valid = (count: unknown): count is number => typeof count === 'number' && Number.isSafeInteger(count) && count >= 0
      if (valid(totalTokens) && totalTokens > 0 && valid(uncachedInputTokens) && valid(outputTokens) &&
          valid(cacheReadTokens ?? 0) && valid(cacheWriteTokens ?? 0) &&
          totalTokens >= uncachedInputTokens + outputTokens + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0)) {
        s.turn.footerUsage = { totalTokens, uncachedInputTokens, outputTokens, cacheReadTokens, cacheWriteTokens,
          ...(valid(reasoningTokens) && reasoningTokens <= outputTokens ? { reasoningTokens } : {}) }
      }
      return
    }
    if (type === 'usage') {
      if (s.startedAt == null) return
      if (s.busy) s.lastActivityAt = Date.now()
      const firstInTurn = !s.turnHasUsage
      s.turnHasUsage = true
      const metrics = s.record.metrics ??= {}
      if (firstInTurn) {
        delete metrics.inputTokens
        delete metrics.outputTokens
        delete metrics.cacheReadTokens
        delete metrics.cacheWriteTokens
        delete metrics.reasoningTokens
        delete metrics.tps
      }
      for (const key of ['inputTokens','outputTokens','cacheReadTokens','cacheWriteTokens','reasoningTokens','contextUsed','contextSize'] as const) {
        const value = data[key]
        if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) metrics[key] = value
      }
      const totalsByKey = data.sessionTokens
      if (totalsByKey) {
        const totals = Object.fromEntries(['input','output','cacheRead','cacheWrite','reasoning','total']
          .filter(key => Number.isSafeInteger(totalsByKey[key]) && totalsByKey[key] >= 0)
          .map(key => [key, totalsByKey[key]]))
        if (Object.keys(totals).length) metrics.sessionTokens = totals
      } else if (metrics.inputTokens !== undefined || metrics.outputTokens !== undefined) {
        const base = s.turnBaselineTokens ?? {}
        const input = (base.input ?? 0) + (metrics.inputTokens ?? 0)
        const output = (base.output ?? 0) + (metrics.outputTokens ?? 0)
        const cacheRead = (base.cacheRead !== undefined || metrics.cacheReadTokens !== undefined)
          ? (base.cacheRead ?? 0) + (metrics.cacheReadTokens ?? 0) : undefined
        const cacheWrite = (base.cacheWrite !== undefined || metrics.cacheWriteTokens !== undefined)
          ? (base.cacheWrite ?? 0) + (metrics.cacheWriteTokens ?? 0) : undefined
        const reasoning = (base.reasoning !== undefined || metrics.reasoningTokens !== undefined)
          ? (base.reasoning ?? 0) + (metrics.reasoningTokens ?? 0) : undefined
        const total = input + output
        if (Number.isSafeInteger(total) && total > 0) {
          metrics.sessionTokens = {
            input,
            output,
            total,
            ...(cacheRead !== undefined ? { cacheRead } : {}),
            ...(cacheWrite !== undefined ? { cacheWrite } : {}),
            ...(reasoning !== undefined ? { reasoning } : {}),
          }
        }
      }
      if (metrics.outputTokens !== undefined) {
        const waitMs = (s.waitMs || 0) + (s.waitStartedAt != null ? Math.max(0, performance.now() - s.waitStartedAt) : 0)
        const genMs = Math.max(1, performance.now() - s.startedAt - waitMs)
        metrics.tps = Math.round(metrics.outputTokens / (genMs / 1000) * 10) / 10
      }
      broadcast(s,'metrics',metrics)
      return
    }
    if (type === 'agentIndexChanged') return refreshAgents(s)
    if (type === 'agent' && data?.id) {
      if (s.busy) s.lastActivityAt = Date.now()
      const agents = s.record.nativeAgents ??= []
      const id = 'native:' + data.id
      const existing = agents.find(agent => agent.id === id)
      const existingStatus = existing?.status
      const name = typeof data.name === 'string' ? data.name : existing?.name ?? ''
      const status = typeof data.status === 'string' ? data.status : existingStatus ?? ''
      const running = status === 'running' || status === 'in_progress'
      const wasRunning = existingStatus === 'running' || existingStatus === 'in_progress'
      const reported = data.startedAt && Number.isSafeInteger(data.startedAt) && data.startedAt > 0 ? data.startedAt : undefined
      const startedAt = reported ?? (wasRunning ? existing?.startedAt : Date.now())
      const detail = typeof data.detail === 'string' ? data.detail : existing?.detail
      const fields = {
        id,
        name,
        status,
        ...(detail !== undefined ? { detail } : {}),
        ...(startedAt ? { startedAt } : {}),
      }
      const agent = existing ? Object.assign(existing, fields) : { ...fields, kind: 'native' as const }
      if (!existing) agents.push(agent)
      if (running && startedAt) agent.startedAt = startedAt
      else delete agent.startedAt
      if (!existing || (running && !wasRunning)) refreshAgents(s)
      if (!s.busy && !s.importViewOnly && s.record.messages.length) scheduleSave(s)
      notifyAgents(s)
      broadcastGlobalStatus()
      return
    }
    const u = type === 'update' ? data.update : undefined
    if (type === 'update' && u?.sessionUpdate === 'session_info_update' && Object.hasOwn(u,'title') && !s.record.parentId) {
      setNativeTitle(s,u.title)
    }
    if (type === 'update' && u?.sessionUpdate === 'agent_message_chunk') {
      const chunk = streamText(u.content)
      if (!chunk) return
      if (s.busy) s.lastActivityAt = Date.now()
      s.retryNotice = null
      const boundary = !s.lastText || s.afterActivity || (u.messageId && s.lastMessageId !== u.messageId)
      if (boundary) {
        if (s.lastText && !s.lastText.phase) {
          s.lastText.phase = 'commentary'
          publishMessage(s, s.lastText)
        }
        s.lastMessageId = u.messageId
        s.lastText = { role: 'assistant', text: '', timestamp:Date.now() }
        if (u.phase === 'commentary' || u.phase === 'final_answer') s.lastText.phase = u.phase
        collectActivity(s, s.lastText)
        s.record.messages.push(s.lastText)
      }
      if (!s.lastText) return
      s.lastText.text += chunk
      scheduleSave(s)
      if (boundary) {
        publishMessage(s, s.lastText, true)
        return
      }
    } else if (type === 'update' && u?.sessionUpdate === 'config_option_update') {
      if (s.adapter && (s.configuring || s.unconfirmedOptions === s.adapter)) return
      s.record.options = u.configOptions
      broadcast(s, 'options', u.configOptions)
    } else if (type === 'update' && (u?.sessionUpdate === 'available_commands_update' || u?.sessionUpdate === 'usage_update')) {
      s.record.capabilities = [...(s.record.capabilities || []).filter(item => item.update.sessionUpdate !== u.sessionUpdate),data]
      s.updates = s.updates.filter(item => item.update.sessionUpdate !== u.sessionUpdate)
      s.updates.push(data)
      if (u.sessionUpdate === 'usage_update') {
        if (s.busy) s.lastActivityAt = Date.now()
        const used = typeof u.used === 'number' && Number.isSafeInteger(u.used) && u.used >= 0 ? u.used : undefined
        const size = typeof u.size === 'number' && Number.isSafeInteger(u.size) && u.size > 0 ? u.size : undefined
        if (used !== undefined || size !== undefined) {
          const metrics = s.record.metrics ??= {}
          if (used !== undefined) {
            metrics.contextUsed = used
            delete metrics.contextEstimated
          }
          if (size !== undefined) metrics.contextSize = size
          broadcast(s, 'metrics', metrics)
        }
        if (!s.busy && !s.importViewOnly && s.record.messages.length) scheduleSave(s)
      }
    } else if (type === 'update' && u) {
      const isTool = u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update'
      const wasPending = hasPendingTools(s)
      if (u.sessionUpdate === 'tool_call') s.retryNotice = null
      if (isTool && u.toolCallId && u.status) {
        const execution = 'execution' in u ? u.execution : undefined
        const background = u.sessionUpdate === 'tool_call_update' && execution && typeof execution === 'object' &&
          'background' in execution && execution.background === true
        if (isPendingToolStatus(u.status) && (background || s.backgroundTools?.has(u.toolCallId))) {
          s.pendingTools?.delete(u.toolCallId)
          const tasks = s.backgroundTools ??= new Set()
          tasks.add(u.toolCallId)
        } else if (isPendingToolStatus(u.status)) (s.pendingTools ??= new Set()).add(u.toolCallId)
        else {
          s.pendingTools?.delete(u.toolCallId)
          s.backgroundTools?.delete(u.toolCallId)
        }
        syncTurnWait(s)
      }
      function refreshIdleTools() {
        if (s.busy) return
        const pending = hasPendingTools(s)
        if (!pending) scheduleRelease(s)
        if (wasPending !== pending) {
          if (s.clients.size) broadcast(s,'snapshot',snapshot(s))
          broadcastGlobalStatus()
        }
      }
      if (u.sessionUpdate === 'agent_thought_chunk') {
        const chunk = streamText(u.content)
        if (!chunk) return
        if (s.busy) s.lastActivityAt = Date.now()
        if (hasDisplayActivity(u) && s.lastText && !s.afterActivity) {
          s.afterActivity = true
          if (!s.lastText.phase) {
            s.lastText.phase = 'commentary'
            publishMessage(s, s.lastText)
          }
        }
        const prev = s.updates.at(-1)
        if (prev?.update?.sessionUpdate === 'agent_thought_chunk') {
          s.updates[s.updates.length - 1] = {
            update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: (streamText(prev.update.content) ?? '') + chunk } },
          }
        } else {
          s.updates.push({ update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: chunk } } })
        }
        if (!s.busy && hasDisplayActivity(u)) {
          const activity = finishActivity(s)
          if (activity) {
            scheduleSave(s)
            publishMessage(s, activity, true)
          }
          refreshIdleTools()
          return
        }
        broadcast(s, type, data)
        return
      }
      const index = isTool && u.toolCallId
        ? s.updates.findIndex(({ update }) => update?.toolCallId === u.toolCallId) : -1
      const previous = index >= 0 ? s.updates[index].update : undefined
      const stored = isTool ? { update: compactTool({ ...previous, ...u }) } : data
      if (u.sessionUpdate === 'tool_call_update' && u.toolCallId && index < 0) {
        const pos = s.record.messages.findLastIndex(message => message.tools?.some(tool => tool?.toolCallId === u.toolCallId))
        const row = s.record.messages[pos]
        if (row?.tools) {
          const previous = row.tools.find(tool => tool?.toolCallId === u.toolCallId)
          const tool = compactTool({ ...previous, ...u })
          if (isDeepStrictEqual(tool, previous)) return
          if (s.busy) s.lastActivityAt = Date.now()
          const target = Object.isFrozen(row) ? (s.record.messages[pos] = {...row}) : row
          target.tools = row.tools.map(item => item === previous ? tool : item)
          if (Array.isArray(target.steps)) target.steps = target.steps.map(step =>
            step?.kind === 'tool' && step.tool?.toolCallId === u.toolCallId ? { kind: 'tool', tool } : step)
          scheduleSave(s)
          if (isExecutionProgress(previous, tool)) {
            queueExecutionPreview(s, u.toolCallId, { message: target })
          } else {
            s.executionPreviews?.delete(u.toolCallId)
            publishMessage(s, target)
          }
          refreshIdleTools()
          return
        }
      }
      if (s.busy && (isTool || u.sessionUpdate === 'plan')) s.lastActivityAt = Date.now()
      if (hasDisplayActivity(u) && s.lastText && !s.afterActivity) {
        s.afterActivity = true
        if (!s.lastText.phase) {
          s.lastText.phase = 'commentary'
          publishMessage(s, s.lastText)
        }
      }
      if (index < 0) s.updates.push(stored)
      else s.updates[index] = stored
      if (!s.busy && hasDisplayActivity(u)) {
        const activity = finishActivity(s)
        if (activity) {
          scheduleSave(s)
          publishMessage(s, activity, true)
        }
        refreshIdleTools()
        return
      }
      if (isTool && u.toolCallId && isExecutionProgress(previous, stored.update)) {
        queueExecutionPreview(s, u.toolCallId, stored)
      } else {
        if (isTool) s.executionPreviews?.delete(u.toolCallId)
        broadcast(s, type, stored)
      }
      return
    } else if (type === 'retry') {
      if (s.busy) s.lastActivityAt = Date.now()
      s.retryNotice = data
    } else if (type === 'permission') {
      if (s.busy) s.lastActivityAt = Date.now()
      s.retryNotice = null
      s.permissions.set(data.toolCall.toolCallId, data)
      syncTurnWait(s)
      if (s.record.requestId) taskState(s,'waiting')
      broadcastGlobalStatus()
    } else if (type === 'elicitation') {
      if (s.busy) s.lastActivityAt = Date.now()
      s.retryNotice = null
      s.elicitations.set(data.id, data)
      persistQuestionStep(s, data)
      syncTurnWait(s)
      if (s.record.requestId) taskState(s,'waiting')
      broadcastGlobalStatus()
    } else if (type === 'elicitation_resolved') {
      if (!s.elicitations.delete(data.id)) return
      if (s.busy) s.lastActivityAt = Date.now()
      updateQuestionStep(s, data.id, { status: 'cancelled' })
      syncTurnWait(s)
      if (s.record.requestId && !s.permissions.size && !s.elicitations.size) taskState(s,'running')
      broadcastGlobalStatus()
    }
    broadcast(s, type, data)
  }
  function collectActivity(s: LiveSession, message: SessionMessage) {
    const activity = foldTurnActivity(s.updates)
    if (activity.thought) message.thought = activity.thought
    if (activity.plan.length) message.plan = activity.plan
    if (activity.tools.length) message.tools = activity.tools
    if (activity.steps.length) message.steps = activity.steps
    s.updates = capabilityUpdates(s.updates)
    s.afterActivity = false
    return Boolean(message.thought || message.plan || message.tools)
  }
  function finishActivity(s: LiveSession) {
    const message: SessionMessage = { role: 'assistant', text: '' }
    if (!collectActivity(s, message)) return
    s.record.messages.push(message)
    return message
  }
  function persistQuestionStep(s: LiveSession, data: Elicitation) {
    const message: SessionMessage = { role: 'assistant', text: '' }
    collectActivity(s, message)
    const question = historyQuestion({
      id: data.id,
      message: data.message || '',
      mode: data.mode || 'form',
      ...(data.kind === 'plan-review' ? { kind: data.kind, ...(data.planText ? { planText: data.planText } : {}) } : {}),
      ...(data.requestedSchema ? { requestedSchema: data.requestedSchema } : {}),
      status: 'pending',
    })
    message.steps = [...(message.steps || []), { kind: 'question', question }]
    s.record.messages.push(message)
    s.afterActivity = true
    publishMessage(s, message, true)
    save(s, s.record, true)
  }
  function updateQuestionStep(s: LiveSession, id: string, patch: Partial<Question>) {
    for (let i = s.record.messages.length - 1; i >= 0; i--) {
      const msg = s.record.messages[i]
      if (!Array.isArray(msg?.steps)) continue
      const idx = msg.steps.findIndex(step => step?.kind === 'question' && step.question?.id === id)
      if (idx < 0) continue
      const steps = msg.steps.slice()
      const step = steps[idx]
      if (step.kind !== 'question') continue
      steps[idx] = { ...step, question: historyQuestion({ ...step.question, ...patch }) }
      const updated = { ...msg, steps }
      s.record.messages[i] = updated
      publishMessage(s, updated)
      save(s, s.record, true)
      return true
    }
    return false
  }
  function settlePendingQuestions(s: LiveSession, status: string) {
    let changed = false
    for (let i = 0; i < s.record.messages.length; i++) {
      const msg = s.record.messages[i]
      if (!Array.isArray(msg?.steps) || !msg.steps.some(st => st?.kind === 'question' && st.question?.status === 'pending')) continue
      const steps = msg.steps.map(st => st?.kind === 'question' && st.question?.status === 'pending'
        ? { ...st, question: { ...st.question, status } }
        : st)
      const updated = { ...msg, steps }
      s.record.messages[i] = updated
      publishMessage(s, updated)
      changed = true
    }
    return changed
  }
  return { emit, finishActivity, updateQuestionStep, settlePendingQuestions }
}
