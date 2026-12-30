import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  Button, IconChevronDownOutlineRegular, IconChevronRightOutlineRegular, IconCloseOutlineRegular,
  IconPanelLeftOutlineRegular, IconPinFillRegular, IconPinOutlineRegular, StateDot, Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { Translate } from '@deepseek-ai/dsh-client-ui-slots'
import type { Metadata, RuntimeSummary } from './chat-panel.ts'
import type { CatalogEngine } from './engine-catalog.mts'
import { engineLabel } from './engine-catalog.mts'
import { HandoffOriginBadge } from './HandoffModal.tsx'
import { JobRow } from './RunningJobs.tsx'
import { stopForRunningJob } from './running-jobs.mts'
import { SubagentRow, type AgentSummary } from './session-subagents.tsx'
import type { SessionPanelMode, sessionIslandCounts } from './session-panel-state.mts'

type IslandCounts = ReturnType<typeof sessionIslandCounts>

export function SessionPanelToggle({ open, mode, island, onToggle, t }: {
  open: boolean
  mode: SessionPanelMode
  island: IslandCounts
  onToggle(): void
  t: Translate
}) {
  const showIsland = mode === 'hidden' && island.total > 0
  const label = showIsland
    ? `${t('sessionPanel.toggle')} · ${t('sessionPanel.runningCount', { count: island.total })}`
    : t('sessionPanel.toggle')
  return (
    <Tooltip label={label} side="bottom" align="end" portal>
      <Button size="sm" className="dchat-session-panel-toggle" aria-label={t('sessionPanel.toggle')}
        aria-expanded={open} data-panel-mode={mode} data-island-active={showIsland || undefined}
        onClick={onToggle}>
        <span className="dchat-session-panel-icon" aria-hidden="true">
          <IconPanelLeftOutlineRegular size={16} />
        </span>
        {showIsland && (
          <span className="dchat-session-island" aria-hidden="true">
            <StateDot state="ongoing" size={10} />
            <span className="dchat-session-island-count">{island.total}</span>
          </span>
        )}
      </Button>
    </Tooltip>
  )
}

type SectionKey = 'environment' | 'subagents' | 'jobs' | 'collaboration'

export function DirectSessionPanel({
  mode, pinned, canDock, onTogglePin, onClose, metadata, agentSummary, runtimeSummary,
  engines, openChild, openDirect, openNative, t,
}: {
  mode: 'overlay' | 'docked'
  pinned: boolean
  canDock: boolean
  onTogglePin(): void
  onClose(): void
  metadata: Metadata | null
  agentSummary: AgentSummary | null
  runtimeSummary: RuntimeSummary | null
  engines: readonly CatalogEngine[]
  openChild(id: string): void
  openDirect?: (id: string) => void
  openNative?: (id: string) => void
  t: Translate
}) {
  const agents = agentSummary?.agents ?? []
  const jobs = runtimeSummary?.tools ?? []
  const peerCount = metadata?.peerCount ?? 0
  const hasCollaboration = Boolean(metadata?.parentId || metadata?.handoffFrom || peerCount > 0)
  const [sections, setSections] = useState<Record<SectionKey, boolean>>({
    environment: true,
    subagents: true,
    jobs: true,
    collaboration: true,
  })
  const [now, setNow] = useState(() => Date.now())
  const [stopping, setStopping] = useState<string | null>(null)
  const [stopFailed, setStopFailed] = useState(false)
  const stopRequest = useRef(false)

  const hasTimedAgent = sections.subagents && agents.some(agent =>
    (agent.status === 'running' || agent.status === 'in_progress') &&
    typeof agent.startedAt === 'number' && Number.isFinite(agent.startedAt) && agent.startedAt > 0,
  )
  useLayoutEffect(() => {
    if (!hasTimedAgent) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [hasTimedAgent])

  useEffect(() => {
    if (mode !== 'overlay') return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      if (document.querySelector('[aria-modal="true"], [role="listbox"], [role="menu"]')) return
      event.preventDefault()
      onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [mode, onClose])

  async function requestStop(key: string, stop: () => Promise<boolean>) {
    if (stopRequest.current) return
    stopRequest.current = true
    setStopping(key)
    setStopFailed(false)
    try {
      if (!(await stop())) setStopFailed(true)
    } catch {
      setStopFailed(true)
    } finally {
      stopRequest.current = false
      setStopping(null)
    }
  }

  const toggleSection = (key: SectionKey) => setSections(current => ({ ...current, [key]: !current[key] }))
  const pinLabel = t(pinned ? 'sessionPanel.unpin' : 'sessionPanel.pin')

  return (
    <aside className="dchat-session-panel" data-mode={mode} data-no-quote=""
      role={mode === 'overlay' ? 'dialog' : 'complementary'}
      aria-label={t('sessionPanel.title')}>
      <header className="dchat-session-panel-header">
        <span className="dchat-session-panel-title">{t('sessionPanel.title')}</span>
        <div className="dchat-session-panel-actions">
          {canDock && (
            <Tooltip label={pinLabel} side="bottom" align="end" portal>
              <Button size="sm" variant="ghost" aria-label={pinLabel} aria-pressed={pinned} onClick={onTogglePin}>
                {pinned ? <IconPinFillRegular size={14} /> : <IconPinOutlineRegular size={14} />}
              </Button>
            </Tooltip>
          )}
          <Button size="sm" variant="ghost" aria-label={t('close')} title={t('close')} onClick={onClose}>
            <IconCloseOutlineRegular size={14} />
          </Button>
        </div>
      </header>

      <div className="dchat-session-panel-body">
        <section className="dchat-panel-section" data-open={sections.environment || undefined}>
          <button type="button" className="dchat-panel-section-header" aria-expanded={sections.environment}
            onClick={() => toggleSection('environment')}>
            <span className="dchat-panel-section-title">
              {sections.environment ? <IconChevronDownOutlineRegular size={13} /> : <IconChevronRightOutlineRegular size={13} />}
              <span>{t('sessionPanel.environment')}</span>
            </span>
          </button>
          {sections.environment && (
            <div className="dchat-panel-section-body dchat-panel-env">
              <dl className="dchat-panel-env-list">
                {metadata?.engine && <>
                  <dt>{t('sessionPanel.engine')}</dt>
                  <dd>{engineLabel(engines, metadata.engine)}</dd>
                </>}
                {metadata?.cwd && <>
                  <dt>{t('sessionPanel.cwd')}</dt>
                  <dd className="dchat-panel-mono" title={metadata.cwd}>{metadata.cwd}</dd>
                </>}
                {metadata?.accountLabel && <>
                  <dt>{t('sessionPanel.source')}</dt>
                  <dd>{metadata.accountLabel}</dd>
                </>}
                <dt>{t('sessionPanel.config')}</dt>
                <dd>{metadata?.configName || t('composer.sessionConfigDefault')}</dd>
              </dl>
              {metadata?.openMcp && (
                <Button size="sm" variant="outline" className="dchat-panel-mcp-btn" onClick={metadata.openMcp}>
                  {t('sessionPanel.openMcp')}
                </Button>
              )}
            </div>
          )}
        </section>

        <section className="dchat-panel-section" data-open={sections.subagents || undefined}>
          <button type="button" className="dchat-panel-section-header" aria-expanded={sections.subagents}
            onClick={() => toggleSection('subagents')}>
            <span className="dchat-panel-section-title">
              {sections.subagents ? <IconChevronDownOutlineRegular size={13} /> : <IconChevronRightOutlineRegular size={13} />}
              <span>{t('sessionPanel.subagents')}</span>
            </span>
            {agents.length > 0 && <span className="dchat-panel-count">{agents.length}</span>}
          </button>
          {sections.subagents && (
            <div className="dchat-panel-section-body">
              {agentSummary?.error && <p className="dchat-agent-notice" role="alert">{agentSummary.error}</p>}
              {agents.length > 0 ? (
                <div role="tree" aria-label={t('agents.catalog')} className="dchat-panel-list">
                  {agents.map(agent => <SubagentRow key={agent.id} agent={agent} now={now} openChild={openChild} t={t} />)}
                </div>
              ) : !agentSummary?.error && (
                <p className="dchat-panel-empty">{t(agentSummary?.ready ? 'agents.empty' : 'agents.loading')}</p>
              )}
            </div>
          )}
        </section>

        <section className="dchat-panel-section" data-open={sections.jobs || undefined}>
          <button type="button" className="dchat-panel-section-header" aria-expanded={sections.jobs}
            onClick={() => toggleSection('jobs')}>
            <span className="dchat-panel-section-title">
              {sections.jobs ? <IconChevronDownOutlineRegular size={13} /> : <IconChevronRightOutlineRegular size={13} />}
              <span>{t('sessionPanel.jobs')}</span>
            </span>
            {jobs.length > 0 && <span className="dchat-panel-count">{jobs.length}</span>}
          </button>
          {sections.jobs && (
            <div className="dchat-panel-section-body dchat-panel-jobs">
              {jobs.length > 0 ? jobs.map((tool, index) => {
                const key = tool.toolCallId ? `job:${tool.toolCallId}` : `missing:${index}`
                const stop = runtimeSummary ? stopForRunningJob(runtimeSummary, tool) : undefined
                return (
                  <JobRow key={key} tool={tool} t={t}
                    stop={stop && (() => void requestStop(key, stop))}
                    stopping={stopping === key}
                    stopDisabled={stopping !== null} />
                )
              }) : <p className="dchat-panel-empty">{t('sessionPanel.jobsEmpty')}</p>}
              {stopFailed && <p className="dchat-error" role="alert">{t('request.failed')}</p>}
            </div>
          )}
        </section>

        <section className="dchat-panel-section" data-open={sections.collaboration || undefined}>
          <button type="button" className="dchat-panel-section-header" aria-expanded={sections.collaboration}
            onClick={() => toggleSection('collaboration')}>
            <span className="dchat-panel-section-title">
              {sections.collaboration ? <IconChevronDownOutlineRegular size={13} /> : <IconChevronRightOutlineRegular size={13} />}
              <span>{t('sessionPanel.collaboration')}</span>
            </span>
            {peerCount > 0 && <span className="dchat-panel-count">{peerCount}</span>}
          </button>
          {sections.collaboration && (
            <div className="dchat-panel-section-body dchat-panel-collab">
              {metadata?.parentId && (
                <button type="button" className="dchat-panel-link" onClick={() => metadata.parentId && openChild(metadata.parentId)}>
                  <span>{t('agents.parent')}</span>
                  <IconChevronRightOutlineRegular size={13} />
                </button>
              )}
              {metadata?.handoffFrom && (
                <HandoffOriginBadge handoffFrom={metadata.handoffFrom} handoffContext={metadata.handoffContext}
                  engines={engines} openDirect={openDirect} openNative={openNative} t={t} />
              )}
              {peerCount > 0 && (
                <p className="dchat-panel-empty">{t('sessionPanel.peersCount', { count: peerCount })}</p>
              )}
              {!hasCollaboration && <p className="dchat-panel-empty">{t('sessionPanel.collaborationEmpty')}</p>}
            </div>
          )}
        </section>
      </div>
    </aside>
  )
}
