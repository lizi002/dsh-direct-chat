import { useCallback, useMemo, useSyncExternalStore, type ComponentProps, type ComponentType, type ReactNode } from 'react'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  IconChevronRightOutlineRegular, IconCordisPluginOutlineRegular, IconFolderOpenOutlineRegular,
  IconInfoOutlineRegular, IconSlidersTwoOutlineRegular, IconTerminalOutlineRegular, IconUsersOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { Translate } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-responsive/client'
import { SessionPanel as NativeSessionPanel } from '@deepseek-ai/dsh-client-ui-session-panel/src/client/SessionPanel.tsx'
import { SessionPanelToggle as NativeSessionPanelToggle } from '@deepseek-ai/dsh-client-ui-session-panel/src/client/SessionPanelToggle.tsx'
import type { SessionPanelSectionOwnerProps } from '@deepseek-ai/dsh-client-ui-session-panel/src/client/slots.ts'
import type { Metadata, RuntimeSummary } from './chat-panel.ts'
import {
  createSessionPanelTranslator, ENVIRONMENT_SECTION_ID, jobItemId, useDirectMediaQuery, type DirectSessionPanelController,
} from './direct-session-panel.mts'
import { engineLabel, type CatalogEngine } from './engine-catalog.mts'
import { HandoffOriginBadge } from './HandoffModal.tsx'
import { runningJobStatus } from './running-jobs.mts'
import { CommandDetails, describeTool } from './TranscriptActivity.tsx'

const noopContextMenu = () => ({ getTriggerProps: () => ({}) })

const ToggleView = NativeSessionPanelToggle as ComponentType<Pick<ComponentProps<typeof NativeSessionPanelToggle>,
  'sessionId' | 'useVisibility' | 'useDockable' | 'useIsland' | 'watchIsland' | 'toggle' | 'useMediaQuery' | 'renderSlot' | 't'>>

const PanelView = NativeSessionPanel as ComponentType<Pick<ComponentProps<typeof NativeSessionPanel>,
  'sessionId' | 'useVisibility' | 'useSections' | 'useProbes' | 'useActivityItems' | 'watchActivityItems' |
  'createProbeRef' | 'closeOverlay' | 'moveSection' | 'renderSlot' | 'useContextMenu' | 'useMediaQuery' | 't'>>

function folderBaseName(cwd: string): string {
  const trimmed = cwd.replace(/[\\/]+$/, '')
  const parts = trimmed.split(/[\\/]/)
  return parts.at(-1) || cwd
}

function useToggleHooks(controller: DirectSessionPanelController) {
  const useVisibility = useCallback(
    <T,>(select: (value: ReturnType<typeof controller.state.visibility.getSnapshot>) => T) =>
      useSyncExternalStore(controller.state.visibility.subscribe, () => select(controller.state.visibility.getSnapshot())),
    [controller],
  )
  const useDockable = useCallback(
    <T,>(select: (value: ReturnType<typeof controller.state.dockable.getSnapshot>) => T) =>
      useSyncExternalStore(controller.state.dockable.subscribe, () => select(controller.state.dockable.getSnapshot())),
    [controller],
  )
  const useIsland = useCallback(
    <T,>(select: (value: ReturnType<typeof controller.island.getSnapshot>) => T) =>
      useSyncExternalStore(controller.island.subscribe, () => select(controller.island.getSnapshot())),
    [controller],
  )
  return { useVisibility, useDockable, useIsland }
}

export function DirectSessionPanelToggle({ sessionId, controller, t }: {
  sessionId: string
  controller: DirectSessionPanelController
  t: Translate
}) {
  const brandedId = useMemo(() => brandString<SessionId>(sessionId), [sessionId])
  const { useVisibility, useDockable, useIsland } = useToggleHooks(controller)
  const watchIsland = useCallback((sid: SessionId) => controller.hub.hold(sid), [controller])
  const toggle = useCallback((sid: SessionId) => controller.state.toggle(sid), [controller])
  const panelT = useMemo(() => createSessionPanelTranslator(t), [t])
  const renderSlot = useCallback((name: string, _owner?: object, opts?: { entryKey?: string }): ReactNode => {
    if (name !== 'conversation.session.panel.activity.icon') return null
    if (opts?.entryKey === 'subagents') return <IconUsersOutlineRegular size={16} />
    if (opts?.entryKey === 'jobs') return <IconTerminalOutlineRegular size={16} />
    return null
  }, [])

  return (
    <ToggleView
      sessionId={brandedId}
      useVisibility={useVisibility}
      useDockable={useDockable}
      useIsland={useIsland}
      watchIsland={watchIsland}
      toggle={toggle}
      useMediaQuery={useDirectMediaQuery}
      renderSlot={renderSlot as never}
      t={panelT}
    />
  )
}

export function DirectSessionPanel({
  sessionId, controller, metadata, runtimeSummary, engines, openChild, openDirect, openNative, t,
}: {
  sessionId: string
  controller: DirectSessionPanelController
  metadata: Metadata | null
  runtimeSummary: RuntimeSummary | null
  engines: readonly CatalogEngine[]
  openChild(id: string): void
  openDirect?: (id: string) => void
  openNative?: (id: string) => void
  t: Translate
}) {
  const brandedId = useMemo(() => brandString<SessionId>(sessionId), [sessionId])
  const useVisibility = useCallback(
    <T,>(select: (value: ReturnType<typeof controller.state.visibility.getSnapshot>) => T) =>
      useSyncExternalStore(controller.state.visibility.subscribe, () => select(controller.state.visibility.getSnapshot())),
    [controller],
  )
  const useSections = useCallback(
    <T,>(select: (value: ReturnType<typeof controller.sections.getSnapshot>) => T) =>
      useSyncExternalStore(controller.sections.subscribe, () => select(controller.sections.getSnapshot())),
    [controller],
  )
  const useProbes = useCallback(
    <T,>(select: (value: ReturnType<typeof controller.state.probes.getSnapshot>) => T) =>
      useSyncExternalStore(controller.state.probes.subscribe, () => select(controller.state.probes.getSnapshot())),
    [controller],
  )
  const useActivityItems = useCallback(
    <T,>(select: (value: ReturnType<typeof controller.hub.items.getSnapshot>) => T) =>
      useSyncExternalStore(controller.hub.items.subscribe, () => select(controller.hub.items.getSnapshot())),
    [controller],
  )
  const watchActivityItems = useCallback((sid: SessionId) => controller.hub.hold(sid), [controller])
  const createProbeRef = useCallback(
    (sid: SessionId, probe: string) => controller.state.createProbeRef(sid, probe),
    [controller],
  )
  const closeOverlay = useCallback((sid: SessionId) => controller.state.closeOverlay(sid), [controller])
  const panelT = useMemo(() => createSessionPanelTranslator(t), [t])

  const toolsById = useMemo(() => {
    const map = new Map<string, RuntimeSummary['tools'][number]>()
    for (const [index, tool] of (runtimeSummary?.tools ?? []).entries()) {
      map.set(jobItemId(tool, index), tool)
    }
    return map
  }, [runtimeSummary])

  const renderSlot = useCallback((
    name: string,
    owner: Record<string, unknown>,
    opts?: { only?: string; entryKey?: string; fallback?: ReactNode },
  ): ReactNode => {
    if (name === 'conversation.session.panel.section') {
      const sectionOwner = owner as unknown as SessionPanelSectionOwnerProps
      if (opts?.only === ENVIRONMENT_SECTION_ID) {
        if (!metadata) return <div data-slot="" />
        return (
          <div data-slot="">
            {metadata.engine && (
              <div data-session-panel-row="">
                <span data-row-part="body">
                  <span data-row-part="icon"><IconInfoOutlineRegular size={16} /></span>
                  <span data-row-part="content">{engineLabel(engines, metadata.engine)}</span>
                </span>
                {metadata.accountLabel && (
                  <span data-row-part="trailing" title={metadata.accountLabel}>{metadata.accountLabel}</span>
                )}
              </div>
            )}
            {metadata.cwd && (
              <div data-session-panel-row="" title={metadata.cwd}>
                <span data-row-part="body">
                  <span data-row-part="icon"><IconFolderOpenOutlineRegular size={16} /></span>
                  <span data-row-part="content">{folderBaseName(metadata.cwd)}</span>
                </span>
              </div>
            )}
            <div data-session-panel-row="">
              <span data-row-part="body">
                <span data-row-part="icon"><IconSlidersTwoOutlineRegular size={16} /></span>
                <span data-row-part="content">{metadata.configName || t('composer.sessionConfigDefault')}</span>
              </span>
            </div>
            {metadata.openMcp && (
              <div data-session-panel-row="">
                <button type="button" data-row-part="body" onClick={() => {
                  sectionOwner.dismissOverlay()
                  metadata.openMcp?.()
                }}>
                  <span data-row-part="icon"><IconCordisPluginOutlineRegular size={16} /></span>
                  <span data-row-part="content">{t('sessionPanel.openMcp')}</span>
                </button>
              </div>
            )}
          </div>
        )
      }
      if (opts?.only === 'collaboration') {
        const peerCount = metadata?.peerCount ?? 0
        if (!metadata?.parentId && !metadata?.handoffFrom && peerCount === 0) {
          return <div data-slot="" />
        }
        return (
          <div data-slot="">
            {metadata?.parentId && (
              <div data-session-panel-row="">
                <button type="button" data-row-part="body" onClick={() => {
                  sectionOwner.dismissOverlay()
                  if (metadata.parentId) openChild(metadata.parentId)
                }}>
                  <span data-row-part="content">{t('agents.parent')}</span>
                  <span data-row-part="trailing"><IconChevronRightOutlineRegular size={14} /></span>
                </button>
              </div>
            )}
            {metadata?.handoffFrom && (
              <div data-session-panel-row="" className="dchat-panel-handoff-row">
                <HandoffOriginBadge handoffFrom={metadata.handoffFrom} handoffContext={metadata.handoffContext}
                  engines={engines} openDirect={openDirect} openNative={openNative} t={t} />
              </div>
            )}
            {peerCount > 0 && (
              <div data-session-panel-row="">
                <span data-row-part="body">
                  <span data-row-part="content">{t('sessionPanel.peersCount', { count: peerCount })}</span>
                </span>
              </div>
            )}
          </div>
        )
      }
      return <div data-slot="" />
    }
    if (name === 'conversation.session.panel.activity.item.content' && opts?.entryKey === 'jobs') {
      const tool = toolsById.get(String(owner.itemId ?? ''))
      if (!tool) return null
      const { execution, title, command, summary } = describeTool(tool, t)
      const status = runningJobStatus(tool)
      const running = status === 'running'
      const label = command || summary || title || t('permission.tool')
      return (
        <div className="dchat-panel-job-content">
          <CommandDetails
            execution={{ ...execution, command: label, input: undefined, inputTruncated: undefined }}
            exitCode={running ? undefined : execution?.exitCode}
            running={running}
            failed={status === 'failed'}
            stopped={status === 'stopped'}
            t={t}
          />
        </div>
      )
    }
    if (name === 'conversation.session.panel.activity.item.details' && opts?.entryKey === 'jobs') {
      const tool = toolsById.get(String(owner.itemId ?? ''))
      if (!tool) return null
      const { command } = describeTool(tool, t)
      if (!command) return null
      return <pre className="dchat-panel-job-cmd">{command}</pre>
    }
    return opts?.fallback ?? null
  }, [engines, metadata, openChild, openDirect, openNative, t, toolsById])

  return (
    <PanelView
      sessionId={brandedId}
      useVisibility={useVisibility}
      useSections={useSections}
      useProbes={useProbes}
      useActivityItems={useActivityItems}
      watchActivityItems={watchActivityItems}
      createProbeRef={createProbeRef}
      closeOverlay={closeOverlay}
      moveSection={controller.moveSection}
      renderSlot={renderSlot as never}
      useContextMenu={noopContextMenu as never}
      useMediaQuery={useDirectMediaQuery}
      t={panelT}
    />
  )
}
