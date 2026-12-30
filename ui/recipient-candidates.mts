import type { InputTriggerCandidate } from '@deepseek-ai/dsh-client-input-trigger/client'
import { sessionMention } from '../shared/session-mention.mts'
import { listSessions, type SessionSummary } from './chat-api.mts'
import { engineLabel } from './engine-catalog.mts'
import { sessionMentionTargets } from './manual-handoff.mts'
import { normalizeCwdKey } from '../shared/workspace-path.mts'
import { manualTargetGroups, searchManualTargetGroups } from './manual-target-picker.mts'
import type { ManualWorkspaceSource } from './ManualTargetPicker.tsx'

export type RecipientContext = {
  engines: Parameters<typeof engineLabel>[0]; sourceCwd: string; t(key: string): string
  workspaceSource: ManualWorkspaceSource & {
    mentionDetails(cwd: string | undefined, updatedAt: number, now: number): (string | undefined)[]
  }
}

export function recipientQuery(query: string, quoted = false) {
  if (quoted || /[/\\「」]/.test(query)) return undefined
  const zh = /^会话[:：]?(.*)$/.exec(query)
  if (zh) return zh[1]
  const en = /^session(?:[:：](.*))?$/i.exec(query)
  if (en) return en[1] ?? ''
  return query
}

export function recipientCandidates(rows: readonly SessionSummary[], source: string, query: string,
  { engines, sourceCwd, workspaceSource, t }: RecipientContext) {
  const targets = sessionMentionTargets(rows, source).filter(row => row.cwd)
  const now = Date.now(), current = normalizeCwdKey(sourceCwd)
  const catalog = [...engines, { id: 'native', label: t('engine.native') }]
  const all = manualTargetGroups(targets, workspaceSource.getSnapshot().items, t('cwd.default'), sourceCwd)
  const { groups } = searchManualTargetGroups(all, query, catalog, '')
  const alias = t('mention.alias') === '会话' ? '会话' : 'session'
  const candidates: { row: SessionSummary; group: (typeof groups)[number] }[] = []
  for (const group of groups) {
    for (const row of group.targets) candidates.push({ row, group })
    for (const section of group.sessionGroups) for (const row of section.targets) candidates.push({ row, group })
  }
  // Related sessions come first across all workspaces; otherwise newest first.
  candidates.sort((a, b) => Number(Boolean(b.row.related)) - Number(Boolean(a.row.related)) ||
    b.row.updatedAt - a.row.updatedAt)
  const items: InputTriggerCandidate[] = []
  for (const { row, group } of candidates) {
    if (items.length >= 30) break
    const label = engineLabel(catalog, row.engine)
    const details = workspaceSource.mentionDetails(group.key === current ? undefined : row.cwd, row.updatedAt, now)
    items.push({ name: row.title || row.id, icon: 'session', section: t('mention.sessions'),
      description: [label, row.readOnly && t('mention.readOnly'), row.sessionGroup?.name, ...details].filter(Boolean).join(' · '),
      value: sessionMention(row.id, label, alias) })
  }
  return items
}

// Reuse only the current composer's in-flight directory and short-lived results while filtering.
export function recipientDirectory(source: string) {
  const controller = new AbortController()
  let pending: Promise<SessionSummary[]> | undefined
  let expiry: ReturnType<typeof setTimeout> | undefined
  return {
    dispose() {
      controller.abort()
      clearTimeout(expiry)
      pending = undefined
    },
    load() {
      if (!pending) {
        pending = listSessions(controller.signal, source).then(rows => {
          if (!controller.signal.aborted) expiry = setTimeout(() => { pending = undefined }, 5_000)
          return rows
        }, () => { pending = undefined; return [] })
      }
      return pending
    },
  }
}
