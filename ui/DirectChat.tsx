import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { Button, IconChevronLeftOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import chatLayout from '@deepseek-ai/dsh-client-ui-chat/src/client/chat/ChatView.module.css'
import { ConversationWidthControls } from '@deepseek-ai/dsh-client-ui-conversation/src/client/skeleton/ConversationWidthControls.tsx'
import conversationLayout from '@deepseek-ai/dsh-client-ui-conversation/src/client/skeleton/ConversationRoot.module.css'
import { HandoffOriginBadge } from './HandoffModal.tsx'
import { SessionPet } from './SessionPet.tsx'
import { WorkspaceDiff } from './WorkspaceDiff.tsx'
import { sameCwd } from './sidebar-history.mts'
import { supportsNativeSync } from '../shared/native-sync.mjs'
import { NativeSyncAction } from './NativeSyncAction.tsx'
import { draftConfigKey } from './composer-draft.mts'
import { useVisualViewportSync } from './mobile-viewport.mts'
import type { ComponentProps, ComponentType, CSSProperties, PointerEvent, ReactNode } from 'react'
import { SessionPane } from './SessionPane.tsx'
import { type AgentSummary } from './session-subagents.tsx'
import { DirectSessionPanel, DirectSessionPanelToggle } from './SessionPanel.tsx'
import { createDirectSessionPanelController } from './direct-session-panel.mts'
import { describeTool } from './TranscriptActivity.tsx'
import { ConversationHeader } from '@deepseek-ai/dsh-client-ui-conversation/src/client/skeleton/ConversationHeader.tsx'
import type { Metadata, RuntimeSummary } from './chat-panel.ts'
import type { DirectChatProps } from './chat-panel.ts'
import type { SessionSummary } from './chat-api.mts'

const emptyHistory: { byCwd: ReadonlyMap<string, readonly SessionSummary[]> } = { byCwd: new Map() }
const subscribeNoop = () => () => {}
const readEmptyHistory = () => emptyHistory

function findHistoryRow(byCwd: ReadonlyMap<string, readonly SessionSummary[]>, id: string): SessionSummary | undefined {
  for (const rows of byCwd.values()) {
    const found = rows.find(row => row.id === id)
    if (found) return found
  }
  return undefined
}

// The native header reads only blank/defined state before rendering its two slots.
const ChatHeader = ConversationHeader as ComponentType<{
  sessionId?: string
  useSession<T>(select: (session?: { blank: false }) => T): T
  useConversation<T>(select: (conversation?: object) => T): T
  renderSlot(name: string): ReactNode
}>
const WidthControls = ConversationWidthControls as ComponentType<Pick<ComponentProps<typeof ConversationWidthControls>, 'container' | 'phase'>>

const RIGHTBAR_MIN = 300
const RIGHTBAR_DEFAULT_RATIO = 0.45
const RIGHTBAR_MAX_RATIO = 0.7
const RIGHTBAR_CENTER_MIN = 360
const RIGHTBAR_WIDTH_KEY = 'dsh-direct-chat.rightbar-width'
const COLD_SWITCH_HOLD_MS = 150

function clampRightbarWidth(width: number, maxWidth = 1200) {
  return Math.min(maxWidth, Math.max(RIGHTBAR_MIN, Math.round(width)))
}

function readSavedRightbarWidth() {
  try {
    const raw = Number(localStorage.getItem(RIGHTBAR_WIDTH_KEY))
    return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : null
  } catch {
    return null
  }
}

const noopRightbarLayout = { openRightbar() {}, closeRightbar() {} }
const draftConfigsStorageKey = 'dsh-direct-chat.draft-session-configs'


function readDraftConfigs(): Record<string, unknown> {
  try {
    const saved: unknown = JSON.parse(sessionStorage.getItem(draftConfigsStorageKey) ?? 'null')
    return saved && typeof saved === 'object' && !Array.isArray(saved) ? Object.fromEntries(Object.entries(saved)) : {}
  } catch { return {} }
}

export function DirectChat({ bloomSwitcher, navigation, startNative, instantHandoff, renderFactorySlot, renderSlot, useContextMenu, workspaceSource, hostHome, environmentsSource, unavailableDirectoriesSource, checkFolders, editWorkspace, engineSource, history, sessionCache, sessionPrefetcher, panelController: injectedPanelController, diffController, renderRightbar, performanceSettings, submissionSettings, queueDock, questionComposer, composerControls, statusStore, nativeFailures, nativeSessions, useSessions, useSessionStatus, useWorkspaces, useWorkspaceAccess, useRemoteAccess, usePanelInfo, openDirect, openNative, t }: DirectChatProps) {
  useVisualViewportSync()
  const BloomSwitcher = useSyncExternalStore(bloomSwitcher.subscribe, bloomSwitcher.getSnapshot)
  const navTarget = useSyncExternalStore(navigation.subscribe, navigation.getSnapshot)
  const [presented, setPresented] = useState(navTarget)
  const canSwapImmediately = !sessionPrefetcher
    || presented === navTarget
    || presented.id === navTarget.id
    || !navTarget.id
    || !presented.id
    || Boolean(sessionCache?.get(navTarget.id))
    || sessionPrefetcher.hasReady(navTarget.id)
  if (canSwapImmediately && presented !== navTarget) setPresented(navTarget)
  const target = canSwapImmediately ? navTarget : presented
  useEffect(() => {
    if (canSwapImmediately || !sessionPrefetcher || !navTarget.id) return
    const prefetchId = navTarget.id
    let active = true
    const commit = () => {
      if (!active) return
      active = false
      setPresented(current => current === navTarget ? current : navTarget)
    }
    const timer = setTimeout(() => {
      if (!sessionPrefetcher.hasReady(prefetchId)) sessionPrefetcher.cancel(prefetchId)
      commit()
    }, COLD_SWITCH_HOLD_MS)
    void sessionPrefetcher.prefetch(prefetchId).then(() => {
      clearTimeout(timer)
      commit()
    }, () => {
      clearTimeout(timer)
      commit()
    })
    return () => {
      active = false
      clearTimeout(timer)
      if (navigation.getSnapshot().id !== prefetchId) sessionPrefetcher.cancel(prefetchId)
    }
  }, [canSwapImmediately, sessionPrefetcher, navTarget, navigation])
  const { engines, status: engineStatus } = useSyncExternalStore(engineSource.subscribe, engineSource.getSnapshot)
  const historyState = useSyncExternalStore(history?.subscribe ?? subscribeNoop, history?.getSnapshot ?? readEmptyHistory)
  const [draftConfigs, setDraftConfigs] = useState(readDraftConfigs)
  const selectDraftConfig = (engine: string | undefined, cwd: string | undefined, configId: string) => {
    const key = draftConfigKey(engine, cwd, target.groupId && sameCwd(target.cwd ?? '', cwd ?? '') ? target.groupId : undefined)
    setDraftConfigs(previous => {
      const next = { ...previous }
      if (configId === 'default') delete next[key]
      else next[key] = configId
      try { sessionStorage.setItem(draftConfigsStorageKey, JSON.stringify(next)) } catch {}
      return next
    })
  }
  const diffState = useSyncExternalStore(diffController.subscribe, diffController.getSnapshot)
  const [column, setColumn] = useState<HTMLDivElement | null>(null)
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null)
  const [metadata, setMetadata] = useState<Metadata | null>(null)
  const parent = useRef<Metadata | null>(null)
  const [agentSummary, setAgentSummary] = useState<AgentSummary | null>(null)
  const [runtimeSummary, setRuntimeSummary] = useState<RuntimeSummary | null>(null)
  const shellRef = useRef<HTMLDivElement>(null)
  const [shellWidth, setShellWidth] = useState(() => typeof window !== 'undefined' ? window.innerWidth : 1200)
  const localPanelController = useMemo(
    () => injectedPanelController ? null : createDirectSessionPanelController(),
    [injectedPanelController],
  )
  const panelController = injectedPanelController ?? localPanelController!
  useEffect(() => {
    if (!localPanelController) return
    return () => localPanelController.dispose()
  }, [localPanelController])
  const diffReleaseRef = useRef<(() => void) | null>(null)
  const bindDiffTarget = useCallback((next: Parameters<typeof diffController.bindTarget>[0]) => {
    diffReleaseRef.current = diffController.bindTarget(next)
  }, [diffController])
  useEffect(() => () => {
    diffReleaseRef.current?.()
    diffReleaseRef.current = null
  }, [diffController])
  const panelPinned = useSyncExternalStore(
    panelController.state.visibility.subscribe,
    () => panelController.state.visibility.getSnapshot().pinned,
  )
  const [rightbarWidth, setRightbarWidth] = useState(readSavedRightbarWidth)
  const [draggingSplit, setDraggingSplit] = useState(false)
  const dragOriginRef = useRef<{ x: number; width: number } | null>(null)
  const latestRightbarWidthRef = useRef(rightbarWidth)

  useLayoutEffect(() => {
    const node = shellRef.current
    if (!node || typeof ResizeObserver === 'undefined') return
    const update = () => {
      const next = node.getBoundingClientRect().width
      if (next > 0) setShellWidth(next)
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : shellWidth
  const canShowSplit = Boolean(renderRightbar) && viewportWidth >= 768 && shellWidth >= 760
  const maxSplitWidth = Math.max(
    RIGHTBAR_MIN,
    Math.min(Math.floor(viewportWidth * RIGHTBAR_MAX_RATIO), shellWidth - RIGHTBAR_CENTER_MIN),
  )
  const preferredRightbarWidth = rightbarWidth ?? Math.round(viewportWidth * RIGHTBAR_DEFAULT_RATIO)
  const resolvedRightbarWidth = clampRightbarWidth(preferredRightbarWidth, maxSplitWidth)
  latestRightbarWidthRef.current = resolvedRightbarWidth

  useLayoutEffect(() => {
    if (!diffController) return
    diffController.useLayoutSeat(canShowSplit)
    return () => diffController.useLayoutSeat(false)
  }, [diffController, canShowSplit])

  const startSplitDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    event.preventDefault()
    event.currentTarget.setPointerCapture?.(event.pointerId)
    dragOriginRef.current = { x: event.clientX, width: resolvedRightbarWidth }
    setDraggingSplit(true)
  }
  const moveSplitDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (!dragOriginRef.current) return
    const next = clampRightbarWidth(dragOriginRef.current.width + (dragOriginRef.current.x - event.clientX), maxSplitWidth)
    latestRightbarWidthRef.current = next
    setRightbarWidth(next)
  }
  const endSplitDrag = () => {
    if (!dragOriginRef.current) return
    dragOriginRef.current = null
    setDraggingSplit(false)
    try { localStorage.setItem(RIGHTBAR_WIDTH_KEY, String(latestRightbarWidthRef.current)) } catch {}
  }

  const current: Metadata | null = useMemo(() => {
    if (!target.id) return null
    if (metadata?.id === target.id) return metadata
    const cachedMeta = sessionCache?.getMeta(target.id)
    const historyRow = findHistoryRow(historyState.byCwd, target.id)
    if (!cachedMeta && !historyRow) return null
    return {
      id: target.id,
      engine: cachedMeta?.engine ?? historyRow?.engine ?? '',
      cwd: cachedMeta?.cwd ?? historyRow?.cwd ?? '',
      title: cachedMeta?.title || historyRow?.title || '',
      parentId: cachedMeta?.parentId ?? historyRow?.parentId,
      handoffFrom: cachedMeta?.handoffFrom,
      handoffContext: cachedMeta?.handoffContext,
      accountLabel: cachedMeta?.accountLabel,
      configId: cachedMeta?.configId,
      configName: cachedMeta?.configName,
      peers: cachedMeta?.peers,
    }
  }, [target.id, metadata, sessionCache, historyState.byCwd])
  const currentAgents = agentSummary?.id === target.id ? agentSummary : null
  const currentRuntime = runtimeSummary?.id === target.id ? runtimeSummary : null
  const engine = engineStatus === 'ready' && !engines.some(item => item.id === target.engine && item.status?.installed !== false)
    ? undefined : target.engine
  const savedConfig = draftConfigs[draftConfigKey(target.engine, target.cwd, target.groupId)]
  const draftConfigId = !target.id && typeof savedConfig === 'string' && savedConfig ? savedConfig : 'default'
  const engineMeta = engines.find(item => item.id === engine)?.meta
  const showSplitPane = canShowSplit && Boolean(diffState?.open)
  const openChildSession = useMemo(() => (id: string) => {
    parent.current = current
    navigation.open(id)
  }, [current, navigation])
  useLayoutEffect(() => {
    if (!target.id) return
    return panelController.hub.hold(brandString<SessionId>(target.id))
  }, [panelController, target.id])
  useLayoutEffect(() => {
    panelController.syncLabels(t)
    if (!target.id) return
    panelController.syncSessionData(target.id, {
      agents: currentAgents?.agents ?? [],
      runtimeSummary: currentRuntime,
      openChild: openChildSession,
      describeTool,
      t,
    })
  }, [panelController, target.id, currentAgents, currentRuntime, openChildSession, t])
  useLayoutEffect(() => {
    if (!column || !scroller || typeof ResizeObserver === 'undefined') return
    let width: number | undefined
    let viewportHeight: number | undefined
    let seatHeight: number | undefined
    let scrollbarGutter: number | undefined
    let observedSeat: HTMLElement | null = null
    let observedTranscript: HTMLElement | null = null
    const measure = () => {
      const seat = scroller.querySelector<HTMLElement>('[data-composer-seat]')
      const transcript = scroller.querySelector<HTMLElement>('[data-conversation-scroll]')
      const hasTranscriptBox = Boolean(transcript && transcript.offsetWidth > 0)
      const nextSeatHeight = seat?.offsetHeight ?? 152
      if (nextSeatHeight !== seatHeight) {
        seatHeight = nextSeatHeight
        scroller.style.setProperty('--dsh-composer-height', `${nextSeatHeight}px`)
      }
      if (scroller.clientHeight !== viewportHeight) {
        viewportHeight = scroller.clientHeight
        scroller.style.setProperty('--dsh-conversation-viewport-height', `${viewportHeight}px`)
      }
      const nextScrollbarGutter = hasTranscriptBox ? Math.max(0, transcript!.offsetWidth - transcript!.clientWidth) : 0
      if (nextScrollbarGutter !== scrollbarGutter) {
        scrollbarGutter = nextScrollbarGutter
        scroller.style.setProperty('--dchat-scrollbar-gutter', `${nextScrollbarGutter}px`)
      }
      const nextWidth = hasTranscriptBox ? transcript!.clientWidth : scroller.clientWidth
      if (nextWidth !== width) {
        width = nextWidth
        column.style.setProperty('--dsh-conversation-viewport-width', `${nextWidth}px`)
      }
    }
    const observer = new ResizeObserver(measure)
    observer.observe(scroller, { box: 'border-box' })
    const attachObserved = () => {
      const seat = scroller.querySelector<HTMLElement>('[data-composer-seat]')
      if (seat !== observedSeat) {
        if (observedSeat) observer.unobserve(observedSeat)
        observedSeat = seat
        if (observedSeat) observer.observe(observedSeat)
      }
      const transcript = scroller.querySelector<HTMLElement>('[data-conversation-scroll]')
      if (transcript !== observedTranscript) {
        if (observedTranscript) observer.unobserve(observedTranscript)
        observedTranscript = transcript
        if (observedTranscript) observer.observe(observedTranscript, { box: 'border-box' })
      }
    }
    attachObserved()
    measure()
    const mutations = typeof MutationObserver === 'undefined' ? undefined : new MutationObserver(() => {
      attachObserved()
      measure()
    })
    mutations?.observe(scroller, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden'] })
    return () => {
      observer.disconnect()
      mutations?.disconnect()
    }
  }, [column, scroller, target.id])
  // The transition must be present when the grid track changes, before a
  // child layout effect can measure the new width. Don't animate resizes or session switches.
  const [split, setSplit] = useState({ open: showSplitPane, width: shellWidth, sessionId: target.id, moving: false })
  if (split.open !== showSplitPane || split.width !== shellWidth || split.sessionId !== target.id) {
    setSplit({
      open: showSplitPane,
      width: shellWidth,
      sessionId: target.id,
      moving: split.width === shellWidth && split.sessionId === target.id && split.open !== showSplitPane,
    })
  }
  useEffect(() => {
    if (!split.moving) return
    const track = shellRef.current?.getAnimations().find(animation =>
      'transitionProperty' in animation && animation.transitionProperty === 'grid-template-columns')
    const settle = () => setSplit(current => current === split ? { ...current, moving: false } : current)
    if (track) void track.finished.then(settle, settle)
    else settle()
  }, [split])

  const headerTitle = <div className="dchat-title">
    {target.id && <>
      {current?.parentId && <Button size="sm" className="dchat-parent" aria-label={t('parallel.parent')}
        title={t('parallel.parent')} onClick={() => current.parentId && navigation.open(current.parentId)}>
        <IconChevronLeftOutlineRegular size={16} />
        <span>{parent.current?.id === current.parentId ? parent.current.title : t('agents.parent')}</span>
      </Button>}
      <span className="dchat-title-text" title={current?.title}>{current?.title || t('panel')}</span>
      {current && (() => {
        const engStatus = engines.find(item => item.id === current.engine)?.status
        if (!engStatus?.updateAvailable) return null
        return <span className="dchat-engine-pill" data-tone="update">
          {t('engine.updateAvailable', { version: engStatus.latestVersion ?? '' })}
        </span>
      })()}
      {current?.handoffFrom && <HandoffOriginBadge handoffFrom={current.handoffFrom} handoffContext={current.handoffContext} engines={engines}
        openDirect={openDirect} openNative={openNative} t={t} />}
    </>}
  </div>
  const headerActions = <div className="dchat-header-actions">
    {BloomSwitcher && <span className="dchat-header-theme-slot"><BloomSwitcher /></span>}
    {target.id && supportsNativeSync(current?.engine ?? target.engine) && <NativeSyncAction
      key={`native-sync-${target.id}`} id={target.id} summary={currentRuntime} refreshHistory={navigation.refreshHistory} t={t} />}
    {target.id && <DirectSessionPanelToggle sessionId={target.id} controller={panelController} t={t} />}
    {diffController && <WorkspaceDiff controller={diffController} t={t} />}
    {statusStore && <SessionPet variant="header" statusStore={statusStore} nativeSessions={nativeSessions} nativeFailures={nativeFailures}
      useSessions={useSessions} useSessionStatus={useSessionStatus} useWorkspaces={useWorkspaces} usePanelInfo={usePanelInfo}
      engineSource={engineSource} openDirect={openDirect || (sessionId => navigation.open(sessionId))} openNative={openNative} t={t} />}
  </div>

  return <div ref={shellRef} className="dchat-shell"
    style={canShowSplit ? { gridTemplateColumns: `minmax(0, 1fr) ${showSplitPane ? resolvedRightbarWidth : 0}px` } : undefined}
    data-animating-split={split.moving || undefined}
    data-dragging-split={draggingSplit || undefined}>
    <section className={conversationLayout.root + ' dchat'} data-phase={target.id ? 'active' : undefined}
      data-blank={!target.id || undefined} data-hero-engine={!target.id ? engine : undefined}
      style={!target.id && engineMeta?.accentColor ? { '--dchat-hero-accent': engineMeta.accentColor } as CSSProperties : undefined} aria-label={t('panel')}>
      <ChatHeader sessionId={target.id || undefined}
        useSession={select => select(target.id ? { blank: false } : undefined)}
        useConversation={select => select(target.id ? current ?? target : undefined)}
        renderSlot={name => {
          if (name === 'conversation.header.leading') return target.id ? headerTitle : headerActions
          if (name === 'conversation.session.header') return headerActions
          return null
        }} />
      <div ref={setColumn} className={conversationLayout.body} data-conversation-region="chat" data-conversation-content="" data-conversation-variant="main"
        data-session-panel-reserve={panelPinned && target.id ? '' : undefined}>
        <div ref={setScroller} className={conversationLayout.scrollBody + ' dchat-scroll-body'}>
          <div className="dchat-panel-frame">
            {target.id && <div className={chatLayout.asideSlot} data-chat-aside="">
              <DirectSessionPanel key={target.id} sessionId={target.id} controller={panelController} metadata={current}
                runtimeSummary={currentRuntime} engines={engines} openChild={openChildSession}
                openDirect={openDirect} openNative={openNative}
                useContextMenu={useContextMenu} renderFactorySlot={renderFactorySlot}
                useWorkspaces={useWorkspaces} useWorkspaceAccess={useWorkspaceAccess} useRemoteAccess={useRemoteAccess}
                hostHome={hostHome} environmentsSource={environmentsSource}
                unavailableDirectoriesSource={unavailableDirectoriesSource}
                checkFolders={checkFolders} editWorkspace={editWorkspace}
                diffController={diffController} t={t} />
            </div>}
            <SessionPane key={target.key ?? target.id ?? target.engine} target={target} navigation={navigation} startNative={startNative} instantHandoff={instantHandoff} openDirect={openDirect} openNative={openNative} performanceSettings={performanceSettings} submissionSettings={submissionSettings}
              engine={engine} engines={engines} engineStatus={engineStatus} engineSource={engineSource} reloadEngines={engineSource.refresh} diffController={diffController} bindDiffTarget={bindDiffTarget} canAutoOpenPlan={canShowSplit}
              configId={draftConfigId} selectDraftConfig={selectDraftConfig}
              sessionCache={sessionCache} sessionPrefetcher={sessionPrefetcher} knownCwd={current?.cwd}
              queueDock={queueDock} questionComposer={questionComposer} composerControls={composerControls} onAgentSummary={setAgentSummary} onRuntimeSummary={setRuntimeSummary} onSession={setMetadata}
              renderFactorySlot={renderFactorySlot} renderSlot={renderSlot} workspaceSource={workspaceSource} t={t} />
          </div>
        </div>
        <WidthControls container={column} phase={target.id ? 'active' : 'hero'} />
      </div>
    </section>
    {canShowSplit && <div className="dchat-split-rightbar" data-open={showSplitPane || undefined}>
      {renderRightbar({ useContextMenu, renderFactorySlot, width: resolvedRightbarWidth, viewportWidth, canShow: true, layout: noopRightbarLayout })}
    </div>}
    {showSplitPane && <div className="dchat-split-handle" role="separator" aria-orientation="vertical"
      style={{ right: `${resolvedRightbarWidth}px` }}
      onPointerDown={startSplitDrag} onPointerMove={moveSplitDrag} onPointerUp={endSplitDrag} onPointerCancel={endSplitDrag} />}
  </div>
}
