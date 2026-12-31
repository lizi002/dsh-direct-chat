import { useEffect, useState } from 'react'
import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { Translate, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  SessionPanelActivityHub,
  type SessionPanelActivityItem,
  type SessionPanelActivityItemStatus,
} from '@deepseek-ai/dsh-client-ui-session-panel/src/client/activities.ts'
import { islandSource } from '@deepseek-ai/dsh-client-ui-session-panel/src/client/island.ts'
import { en as panelEn, zh as panelZh, type NS as PanelNS, type SessionPanelKey } from '@deepseek-ai/dsh-client-ui-session-panel/src/client/locales.ts'
import { SessionPanelState } from '@deepseek-ai/dsh-client-ui-session-panel/src/client/visibility.ts'
import type { SessionPanelSection } from '@deepseek-ai/dsh-client-ui-session-panel/src/client/slots.ts'

export const ENVIRONMENT_SECTION_ID = 'environment'

function orderSections(
  sections: readonly SessionPanelSection[],
  preferred: readonly string[],
): readonly SessionPanelSection[] {
  const environment = sections.find(section => section.id === ENVIRONMENT_SECTION_ID)
  const rest = environment === undefined ? sections : sections.filter(section => section !== environment)
  const byId = new Map(rest.map(section => [section.id, section]))
  const ordered = [...new Set(preferred)].flatMap(id => byId.get(id) ?? [])
  if (ordered.length === 0) return environment === undefined || sections[0] === environment ? sections : [environment, ...rest]
  const named = new Set(ordered)
  let anchor: SessionPanelSection | undefined
  for (const section of rest) {
    if (!named.has(section)) ordered.splice(anchor === undefined ? 0 : ordered.indexOf(anchor) + 1, 0, section)
    anchor = section
  }
  return environment === undefined ? ordered : [environment, ...ordered]
}
import type { RuntimeSummary } from './chat-panel.ts'
import { runningJobStatus, stopForRunningJob } from './running-jobs.mts'
import type { AgentSummary } from './session-subagents.tsx'

export const SECTION_ORDER_STORAGE_KEY = 'dsh.directChat.sessionPanel.sectionOrder'

const EMPTY_ITEMS: readonly SessionPanelActivityItem[] = []
const AGENT_STATUS_MAP: Record<string, SessionPanelActivityItemStatus> = {
  running: 'running',
  in_progress: 'running',
  waiting: 'waiting',
  queued: 'waiting',
  pending: 'waiting',
  completed: 'done',
  failed: 'failed',
  cancelled: 'canceled',
  interrupted: 'canceled',
}
const JOB_STATUS_MAP: Record<ReturnType<typeof runningJobStatus>, SessionPanelActivityItemStatus> = {
  running: 'running',
  completed: 'done',
  failed: 'failed',
  stopped: 'canceled',
}

type Tool = RuntimeSummary['tools'][number]
export type DescribeToolResult = {
  execution?: { exitCode?: number; command?: string; background?: boolean; stdout?: string; stdoutTail?: string; stderr?: string; input?: string }
  locations: readonly { path?: string; uri?: string }[]
  title?: string
  command?: string
  detailedCommand?: boolean
  summary?: string
}
export type DescribeToolFn = (tool: Tool, t: Translate) => DescribeToolResult

export function jobItemId(tool: Tool, index: number): string {
  return tool.toolCallId ? `job:${tool.toolCallId}` : `missing:${index}`
}

export function agentActivityItems(
  agents: AgentSummary['agents'],
  openChild: (id: string) => void,
  t: Translate,
): readonly SessionPanelActivityItem[] {
  return agents.map(agent => {
    const status = AGENT_STATUS_MAP[agent.status] ?? 'inactive'
    const startedAt = status === 'running' && typeof agent.startedAt === 'number' && Number.isFinite(agent.startedAt) && agent.startedAt > 0
      ? agent.startedAt
      : null
    const parallel = agent.kind === 'parallel' || (!agent.kind && Boolean(agent.sessionId))
    const description = [parallel ? t('agents.parallel') : null, agent.detail].filter((line): line is string => Boolean(line))
    const targetId = agent.sessionId
    return {
      id: agent.id,
      status,
      text: agent.name || agent.id,
      time: startedAt,
      weight: status === 'running' || status === 'waiting' ? undefined : 0,
      action: targetId ? { kind: 'goto', onClick: () => openChild(targetId) } : undefined,
      details: {
        title: agent.name || agent.id,
        description: description.length ? description : undefined,
      },
    }
  })
}

export function jobActivityItems(
  runtimeSummary: RuntimeSummary | null | undefined,
  describeTool: DescribeToolFn,
  t: Translate,
): readonly SessionPanelActivityItem[] {
  const tools = runtimeSummary?.tools ?? []
  if (!tools.length) return EMPTY_ITEMS
  return tools.map((tool, index) => {
    const statusKey = runningJobStatus(tool)
    const status = JOB_STATUS_MAP[statusKey]
    const described = describeTool(tool, t)
    const label = described.command || described.summary || described.title || t('permission.tool')
    const exitCode = described.execution?.exitCode
    const location = described.locations[0]?.path ?? described.locations[0]?.uri
    const time = status === 'running'
      ? null
      : typeof exitCode === 'number' && Number.isSafeInteger(exitCode)
        ? t('activity.exitCode', { code: exitCode })
        : null
    const description = [
      described.detailedCommand && described.command ? described.command : null,
      location,
    ].filter((line): line is string => Boolean(line))
    const stop = runtimeSummary ? stopForRunningJob(runtimeSummary, tool) : undefined
    const statusText = typeof exitCode === 'number' && Number.isSafeInteger(exitCode) && exitCode !== 0
      ? t('activity.exitCode', { code: exitCode })
      : undefined
    return {
      id: jobItemId(tool, index),
      status,
      text: label,
      time,
      weight: status === 'running' ? undefined : 0,
      action: { kind: 'expand' },
      onStop: stop,
      details: {
        title: null,
        statusText,
        description: description.length ? description : undefined,
      },
    }
  })
}

function formatTemplate(template: string, params?: Record<string, string | number>): string {
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (_, key: string) =>
    Object.hasOwn(params, key) ? String(params[key]) : `{${key}}`,
  )
}

export function createSessionPanelTranslator(t: Translate): TranslateNS<typeof PanelNS> {
  const dict: Record<SessionPanelKey, string> = t('panel') === '直连会话' ? panelZh : panelEn
  return ((key: SessionPanelKey, params?: Record<string, string | number>) => {
    const template = Object.hasOwn(dict, key) ? dict[key] : panelEn[key] ?? key
    return formatTemplate(template, params)
  }) as TranslateNS<typeof PanelNS>
}

export function useDirectMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
    return window.matchMedia(query).matches
  })
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const media = window.matchMedia(query)
    const update = () => setMatches(media.matches)
    update()
    media.addEventListener?.('change', update)
    return () => media.removeEventListener?.('change', update)
  }, [query])
  return matches
}

type SessionDataInput = {
  agents: AgentSummary['agents']
  runtimeSummary: RuntimeSummary | null
  openChild(id: string): void
  describeTool: DescribeToolFn
  t: Translate
}

export function createDirectSessionPanelController() {
  const state = new SessionPanelState()
  const hub = new SessionPanelActivityHub()
  const storedOrder = createSnapshotStore<unknown>([], { persist: { name: SECTION_ORDER_STORAGE_KEY } })

  const labels = {
    environment: 'Environment',
    subagents: 'Subagents',
    jobs: 'Background jobs',
    collaboration: 'Collaboration',
  }

  let sectionsCache: readonly SessionPanelSection[] = []
  let sectionsKey = ''
  const sectionListeners = new Set<() => void>()
  const readSections = (): readonly SessionPanelSection[] => {
    const rawOrder = storedOrder.getSnapshot()
    const preferred = Array.isArray(rawOrder) ? rawOrder.filter((id): id is string => typeof id === 'string') : []
    const nextKey = JSON.stringify([labels, preferred])
    if (nextKey !== sectionsKey) {
      sectionsKey = nextKey
      sectionsCache = orderSections([
        { id: ENVIRONMENT_SECTION_ID, label: labels.environment, kind: 'slot' },
        { id: 'subagents', label: labels.subagents, kind: 'activity' },
        { id: 'jobs', label: labels.jobs, kind: 'activity' },
        { id: 'collaboration', label: labels.collaboration, kind: 'slot' },
      ], preferred)
    }
    return sectionsCache
  }
  const notifySections = () => {
    const prev = sectionsCache
    const next = readSections()
    if (prev !== next) {
      for (const listener of [...sectionListeners]) listener()
    }
  }
  const sections: ObservableSnapshot<readonly SessionPanelSection[]> = {
    getSnapshot: readSections,
    subscribe: listener => {
      sectionListeners.add(listener)
      const offOrder = storedOrder.subscribe(listener)
      return () => {
        sectionListeners.delete(listener)
        offOrder()
      }
    },
  }
  const moveSection = (id: string, target: string, placement: 'before' | 'after') => {
    const ids = readSections().map(section => section.id)
    if (id === target || id === ENVIRONMENT_SECTION_ID || !ids.includes(id) || !ids.includes(target)) return
    const rest = ids.filter(other => other !== id)
    rest.splice(rest.indexOf(target) + (placement === 'after' || target === ENVIRONMENT_SECTION_ID ? 1 : 0), 0, id)
    storedOrder.set(rest)
    notifySections()
  }

  const agentStores = new Map<string, ReturnType<typeof createSnapshotStore<readonly SessionPanelActivityItem[]>>>()
  const jobStores = new Map<string, ReturnType<typeof createSnapshotStore<readonly SessionPanelActivityItem[]>>>()
  const childActions = new Map<string, { target: (id: string) => void; fn: () => void }>()
  const stopActions = new Map<string, { source: () => Promise<boolean>; fn: () => Promise<boolean> }>()

  const storeFor = (
    map: Map<string, ReturnType<typeof createSnapshotStore<readonly SessionPanelActivityItem[]>>>,
    key: string,
  ) => {
    let store = map.get(key)
    if (!store) {
      store = createSnapshotStore<readonly SessionPanelActivityItem[]>(EMPTY_ITEMS)
      map.set(key, store)
    }
    return store
  }

  const disposeSubagents = hub.register({
    id: 'subagents',
    title: () => labels.subagents,
    order: 100,
    observe: (sessionId: SessionId) => storeFor(agentStores, String(sessionId)),
  })
  const disposeJobs = hub.register({
    id: 'jobs',
    title: () => labels.jobs,
    order: 200,
    observe: (sessionId: SessionId) => storeFor(jobStores, String(sessionId)),
  })

  const island = islandSource(hub, sections)

  const syncLabels = (t: Translate) => {
    const next = {
      environment: t('sessionPanel.environment'),
      subagents: t('sessionPanel.subagents'),
      jobs: t('sessionPanel.jobs'),
      collaboration: t('sessionPanel.collaboration'),
    }
    if (
      next.environment === labels.environment &&
      next.subagents === labels.subagents &&
      next.jobs === labels.jobs &&
      next.collaboration === labels.collaboration
    ) return
    Object.assign(labels, next)
    notifySections()
  }

  const syncSessionData = (sessionId: string, { agents, runtimeSummary, openChild, describeTool, t }: SessionDataInput) => {
    syncLabels(t)
    const rawAgents = agentActivityItems(agents, openChild, t)
    const stableAgents = rawAgents.map(item => {
      if (item.action?.kind !== 'goto') return item
      const agent = agents.find(entry => entry.id === item.id)
      const targetId = agent?.sessionId
      if (!targetId) return item
      const cached = childActions.get(targetId)
      if (cached && cached.target === openChild) return { ...item, action: { kind: 'goto' as const, onClick: cached.fn } }
      const fn = () => openChild(targetId)
      childActions.set(targetId, { target: openChild, fn })
      return { ...item, action: { kind: 'goto' as const, onClick: fn } }
    })
    storeFor(agentStores, sessionId).set(stableAgents)

    const rawJobs = jobActivityItems(runtimeSummary, describeTool, t)
    const stableJobs = rawJobs.map(item => {
      const stop = item.onStop as (() => Promise<boolean>) | undefined
      if (!stop) return item
      const key = `${sessionId}:${item.id}`
      const cached = stopActions.get(key)
      if (cached && cached.source === stop) return { ...item, onStop: cached.fn }
      const fn = () => stop()
      stopActions.set(key, { source: stop, fn })
      return { ...item, onStop: fn }
    })
    storeFor(jobStores, sessionId).set(stableJobs)
  }

  const dispose = () => {
    disposeSubagents()
    disposeJobs()
    state.dispose()
    hub.dispose()
    sectionListeners.clear()
    agentStores.clear()
    jobStores.clear()
    childActions.clear()
    stopActions.clear()
  }

  return {
    state,
    hub,
    sections,
    island,
    moveSection,
    syncLabels,
    syncSessionData,
    dispose,
  }
}

export type DirectSessionPanelController = ReturnType<typeof createDirectSessionPanelController>
