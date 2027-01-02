import { useEffect, useSyncExternalStore, type ComponentProps, type ContextType, type ReactNode } from 'react'
import type { BloomSwitcher, DirectChatRightbarInput, Navigation, NavigationTarget } from './chat-panel.ts'
import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-api-workspace-files/client'
import type {} from '@deepseek-ai/dsh-client-input-trigger/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-modules/client'
import type { EnvironmentResource, WorkspaceId } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { ChatViewSlotProps, ChatNodeViewProps } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { ChatSettings } from '@deepseek-ai/dsh-client-ui-chat'
import type { ConversationSettings } from '@deepseek-ai/dsh-client-ui-conversation'
import type {} from '@deepseek-ai/dsh-client-ui-file-actions/client'
import type {} from '@deepseek-ai/dsh-client-ui-open-in-app/client'
import type {} from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-ui-theme/client'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type { Translate } from '@deepseek-ai/dsh-client-ui-slots'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { FishLogo, relativeTime } from '@deepseek-ai/dsh-client-ui-primitives'
import { abbreviateHomePath } from '@deepseek-ai/dsh-util-workspace-path'
import { DocumentModulesContext, documentCopy } from './DocumentPreview.tsx'
import { spreadsheetCopy } from './SpreadsheetPreview.tsx'
import { archiveSettingsCopy } from './ArchiveSettings.tsx'
import { DirectChatSettings, directChatSettingsCopy } from './DirectChatSettings.tsx'
import { TerminalHostContext } from './RightbarTerminal.tsx'
import { sharedAssetsCopy } from './SharedAssetsSettings.tsx'
import { forgeCopy } from './ForgeChanges.tsx'
import { WorkspaceDiffPane, diffCopy, type WorkspacePaneProps } from './WorkspaceDiff.tsx'
import { createWorkspaceSidebar } from './workspace-sidebar.ts'
import { registerMergedWorkspace } from './MergedWorkspaceBrowser.tsx'
import { directChatComposerActionsSlot, directChatMessageActionsSlot, directChatSettingsEngineSlot, directChatToolCardSlot } from './public-slots.ts'
import { sessionStatusCopy } from './SessionStatus.tsx'
import statusStyles from './session-status.css'
import { createQueueDockSource } from './MessageQueue.tsx'
import { createQuestionComposerSource } from './NativeQuestion.tsx'
import { writeClipboard } from '@deepseek-ai/dsh-client-ui-primitives'
import { nativeDirectoryDownloadMenu, nativeWorkspaceDownloadMenu, workspaceEntryMenu } from './workspace-entry-menu.mts'
import { installNativeFolderJump } from './native-folder-nav.mts'
import { DirectChat } from './DirectChat.tsx'
import { clearNativeHandoff, listEngines, openEvents } from './chat-api.mts'
import { ChatSendCollaborationBar, NativeChatSendApproval } from './ChatSend.tsx'
import { createNativeSessionMentions, NativeSessionMention } from './NativeSessionMention.tsx'
import { createEngineCatalog } from './engine-catalog.mts'
import { createDirectStatusStore } from './direct-status-store.mts'
import { createNavigation } from './navigation.mts'
import { createSessionSnapshotCache } from './session-cache.mts'
import { createSessionPrefetcher } from './session-prefetch.mts'
import { createDirectSessionPanelController } from './direct-session-panel.mts'
import { configureHostIntegration } from './host-integration.mts'
import { createComposerControls } from './composer-controls.ts'
import { claudeStyle } from './skins/claude-style.ts'
import { createNativeGroupDraft, openHandoffWithDraft, openNativeBlankSession, startDirectFromNative, startNativeFromDirect } from './native-draft.mts'
import { createNativeDraftBridge } from './native-draft-bridge.ts'
import { AgentSwitchControl, HandoffHistorySection, HandoffModalHost, HandoffOriginBadge } from './HandoffModal.tsx'
import { createInstantHandoffController, type HandoffRequest } from './handoff-controller.mts'
import { NativeAssistantHandoffAction, NativeMessageHandoffModalHost, NativeMessageHandoffOrigin } from './NativeMessageHandoff.tsx'
import { createNativeMessageHandoffRequests, selectNativeHandoffOrigin } from './native-message-handoff.ts'
import { nativeHandoffNode, nativeHandoffNodeKind } from './native-handoff-node.ts'
import { SessionPet } from './SessionPet.tsx'
import { createNativeApprovalBridge } from './attention-sounds.mts'
import { createNativeFailures, clearFailuresOnNativeNavigation } from './pet-failures.mts'
import petStyles from './session-pet.css'
import { en, zh } from './copy.mts'
import { createSidebarHistory, sidebarRowsForCwd } from './sidebar-history.mts'
import { createWorkspaceDiffController } from './workspace-diff-view.mts'
import { sidebarCopy } from './sidebar-copy.mts'
import { worktreeCopy } from './WorktreeToggle.tsx'
import { EnginePluginOverlay } from './EngineCapabilities.tsx'
import engineCapStyles from './engine-capabilities.css'
import archiveStyles from './archive-settings.css'
import engineStyles from './engine-hero.css'
import sidebarStyles from './sidebar.css'
import styles from './styles.css'
import sessionPanelStyles from './session-panel.css'
import workspaceStyles from './workspace-picker.css'
import diffStyles from './workspace-diff.css'

// Provided by the wrapper generated by ui/build.mts.
declare const compiledNativeStyles: string

const panelId = 'direct-chat'
const mainPanelId = brandString<MainPanelId>(panelId)
const forgeLocale = 'direct-chat-forge'
export const inject = ['slots', 'layout', 'locale', 'uiWorkspace', 'workspaces', 'contextMenus', 'uiSession', 'uiSession.sessionStatus']

type Listener = () => void
type ArchiveRequest = NonNullable<ReturnType<Parameters<typeof registerMergedWorkspace>[1]['archiveRequest']['getSnapshot']>>
type NativeComposerProps = Pick<ChatViewSlotProps, 'sessionId' | 'useSessions' | 'useWorkspaces'> & {
  engineSource: ReturnType<typeof createEngineCatalog>
  statusStore: ReturnType<typeof createDirectStatusStore>
  startDirect(engine: string, cwd?: string, sessionId?: string): void
  t: Translate
}
type NativeHandoffProps = Pick<NativeComposerProps, 'sessionId' | 'engineSource' | 'statusStore' | 't'> & {
  openDirect(id: string): void
  openNative(id: string): void
}

const directChatCopy = {
  en: { ...en, ...sidebarCopy.en, ...directChatSettingsCopy.en, ...archiveSettingsCopy.en, ...sharedAssetsCopy.en, ...sessionStatusCopy.en, ...diffCopy.en, ...documentCopy.en, ...spreadsheetCopy.en, ...worktreeCopy.en },
  zh: { ...zh, ...sidebarCopy.zh, ...directChatSettingsCopy.zh, ...archiveSettingsCopy.zh, ...sharedAssetsCopy.zh, ...sessionStatusCopy.zh, ...diffCopy.zh, ...documentCopy.zh, ...spreadsheetCopy.zh, ...worktreeCopy.zh },
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    [panelId]: keyof typeof directChatCopy.en
    [forgeLocale]: keyof typeof forgeCopy.en
  }
}

function isBloomSwitcher(component: unknown): component is BloomSwitcher {
  if (typeof component === 'function') return true
  if (!component || typeof component !== 'object' || !('$$typeof' in component)) return false
  return component.$$typeof === Symbol.for('react.memo') || component.$$typeof === Symbol.for('react.forward_ref') ||
    component.$$typeof === Symbol.for('react.lazy')
}

export function apply(ctx: Context) {
  configureHostIntegration(ctx)
  const nativeDraft = createNativeDraftBridge(ctx)
  const getModules: NonNullable<ContextType<typeof DocumentModulesContext>> = () => {
    const modules: unknown = ctx.get?.('modules') ?? ctx.modules
    if (modules === null || typeof modules !== 'object' || !('importChunk' in modules)) return
    const { importChunk } = modules
    if (typeof importChunk !== 'function') return
    // Host-owned terminal and document chunks have no extra prefetch hints.
    return { async importChunk(plugin, chunk) {
      const value: unknown = importChunk.call(modules, plugin, chunk, [])
      return value
    } }
  }
  const forgeT = ctx.locale.bind(forgeLocale)
  const DocumentWorkspacePane = (props: Omit<WorkspacePaneProps, 'forgeT'>) => <DocumentModulesContext.Provider value={getModules}>
    <WorkspaceDiffPane {...props} forgeT={forgeT} />
  </DocumentModulesContext.Provider>
  const history = createSidebarHistory()
  const statusStore = createDirectStatusStore()
  const engineSource = createEngineCatalog(listEngines)
  let seenEnginesKey: string | undefined
  ctx.effect(() => statusStore.subscribe(() => {
    const ids = statusStore.getSnapshot().engines
    if (!ids) return
    const key = ids.join('\0')
    if (seenEnginesKey !== undefined && seenEnginesKey !== key) {
      void engineSource.refreshAfterChange()
      void history.refresh()
    }
    seenEnginesKey = key
  }), 'direct-chat: refresh engines on status change')
  const queueDock = createQueueDockSource(ctx)
  const questionComposer = createQuestionComposerSource(ctx)
  const composerControls = createComposerControls(ctx.uiSession.adapter.current, claudeStyle)
  // Other utilities in this session-scoped slot act on the native DSH session.
  const utilitiesSlot = 'conversation.session.header.utilities'
  const bloomSwitcher = {
    subscribe: (listener: Listener) => ctx.slots.subscribe(utilitiesSlot, listener),
    getSnapshot: () => {
      const component = ctx.slots.entries(utilitiesSlot).find(entry => entry.options.id === 'dsh-bloom-theme.switcher')?.component
      return isBloomSwitcher(component) ? component : null
    },
  }
  const sessionCache = createSessionSnapshotCache()
  const sessionPrefetcher = createSessionPrefetcher({ openEvents, cache: sessionCache })
  const panelController = createDirectSessionPanelController()
  ctx.effect(() => () => sessionPrefetcher.dispose(), 'direct-chat: dispose session prefetcher')
  ctx.effect(() => () => panelController.dispose(), 'direct-chat: dispose session panel controller')
  const navigation = createNavigation(history.refresh, undefined, ids => {
    sessionCache.evict(ids)
    for (const id of ids) sessionPrefetcher.cancel(id)
  })
  const archiveListeners = new Set<Listener>()
  let archiveSnapshot: ArchiveRequest | null = null
  const archiveRequest = {
    getSnapshot: () => archiveSnapshot,
    subscribe: (listener: Listener) => {
      archiveListeners.add(listener)
      return () => archiveListeners.delete(listener)
    },
    set: (next: ArchiveRequest | null) => {
      archiveSnapshot = next
      for (const listener of archiveListeners) listener()
    },
  }
  const diffController = createWorkspaceDiffController()
  const workspaceSidebar = createWorkspaceSidebar()
  ctx.effect(workspaceSidebar.start, 'direct-chat: retain sidebar terminals')
  const panelSource = {
    getSnapshot: () => ctx.layout.panelInfo.getSnapshot(),
    subscribe: (listener: Listener) => ctx.layout.panelInfo.subscribe(listener),
  }
  const activePanelKey = 'dsh-direct-chat.active-panel'
  ctx.effect(() => {
    let restored = false
    const sync = () => {
      const current = ctx.layout.panelInfo.getSnapshot()?.activePanelId
      if (!restored) {
        restored = true
        try {
          if (localStorage.getItem(activePanelKey) === '1' && navigation.getSnapshot()?.id && current !== panelId) {
            ctx.layout.selectPanel(mainPanelId)
            return
          }
        } catch {}
      }
      if (current) {
        try { localStorage.setItem(activePanelKey, current === panelId ? '1' : '0') } catch {}
      }
    }
    queueMicrotask(sync)
    return ctx.layout.panelInfo.subscribe(sync)
  }, 'direct-chat: restore-active-panel')
  ctx.effect(() => ctx.locale.register(panelId, directChatCopy), 'direct-chat: locale')
  ctx.effect(() => ctx.locale.register(forgeLocale, forgeCopy), 'direct-chat: Forge locale')
  ctx.effect(() => {
    const style = document.createElement('style')
    style.dataset.plugin = 'dsh-direct-chat'
    style.textContent = compiledNativeStyles + styles + workspaceStyles + sidebarStyles + archiveStyles + engineStyles + engineCapStyles + statusStyles + diffStyles + petStyles + sessionPanelStyles
    document.head.append(style)
    return () => style.remove()
  }, 'direct-chat: styles')
  const runtimeNamespace: string = panelId
  const t = ctx.locale.bind(runtimeNamespace)
  const mentions = createNativeSessionMentions()
  ctx.inject(['inputTriggers'], child => {
    child.effect(() => child.inputTriggers.registerSource(mentions.source), 'direct-chat: recipient mention')
  })
  ctx.inject(['fileActions', 'remote', 'remote.desktopFiles'], child => {
    const menuDeps = {
      desktopFiles: child.remote.desktopFiles, fileActions: child.fileActions, writeClipboard,
      pathLabel: child.locale.bind('open-in-app'), fileLabel: child.locale.bind('fileActions'),
      notify: (message: string, success: boolean) => child.contextMenus.notify(message, success),
    }
    child.effect(() => child.contextMenus.register(workspaceEntryMenu(menuDeps)), 'direct-chat: workspace file menu')
    child.effect(() => child.contextMenus.register(nativeDirectoryDownloadMenu(menuDeps)), 'direct-chat: native directory download menu')
    child.effect(() => child.contextMenus.register(nativeWorkspaceDownloadMenu(menuDeps)), 'direct-chat: native workspace download menu')
  })
  ctx.inject(['sidebarRight', 'sessions'], child => {
    child.effect(() => installNativeFolderJump({
      sidebarRight: child.sidebarRight,
      sessions: child.sessions,
    }), 'direct-chat: native folder jump')
  })
  const workspaceList = ctx.workspaces.list
  const workspaceSource = {
    getSnapshot: () => workspaceList.getSnapshot(),
    subscribe: (listener: Listener) => workspaceList.subscribe(listener),
    mentionDetails(cwd: string | undefined, updatedAt: number, now: number) {
      const { unit, n } = relativeTime(updatedAt, now)
      return [cwd && abbreviateHomePath(cwd, ctx.get('remote')?.$host.home), updatedAt ? t(`mention.${unit}`, { n }) : undefined]
    },
  }
  const terminalHost = {
    getTheme: () => {
      try {
        return ctx.get('theme')?.getTheme()
      } catch { return undefined }
    },
    subscribeTheme: (listener: Listener) => {
      const cleanups: Listener[] = []
      try {
        const off = ctx.on?.('theme/change', listener)
        if (typeof off === 'function') cleanups.push(off)
      } catch {}
      if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined' && document.body) {
        const observer = new MutationObserver(listener)
        observer.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme'] })
        cleanups.push(() => observer.disconnect())
      }
      return () => {
        for (const stop of cleanups) {
          try { stop() } catch {}
        }
      }
    },
  }
  const EngineSettingsHost = ({ children }: { children: ReactNode }) => <DocumentModulesContext.Provider value={getModules}>
    <TerminalHostContext.Provider value={terminalHost}>{children}</TerminalHostContext.Provider>
  </DocumentModulesContext.Provider>
  const clearPending = async (sessionId: string) => {
    await clearNativeHandoff(sessionId)
    statusStore.setNativePending(sessionId, null)
  }
  const nativeGroupDraftSource = createNativeGroupDraft(nativeDraft.group, {
    selectNative: navigation.selectNative,
    clearPending,
    changeGroup: async change => {
      if (change.cwd === undefined) throw new Error(t('sidebar.group.failed'))
      return history.changeGroup({ ...change, cwd: change.cwd })
    },
    onError: error => ctx.contextMenus.notify(error instanceof Error && error.message || t('sidebar.group.failed'), false),
  })
  ctx.effect(() => nativeGroupDraftSource.cancel, 'direct-chat: dispose native group draft')
  const startNative = async (workspaceId?: string, cwd?: string, draft?: ReturnType<Navigation['draftFor']>, source?: NavigationTarget) => {
    const canOpen = () => !source || navigation.getSnapshot() === source
    if (!canOpen()) return false
    const group = navigation.groupForDraft(source, cwd)
    return startNativeFromDirect(nativeDraft.draft, workspaceId, cwd, source?.groupId && !group ? undefined : draft, clearPending, {
      groupDraft: nativeGroupDraftSource,
      group,
      canOpen,
    })
  }
  const openNativeBlank = (workspaceId?: string, cwd?: string, onBeforeOpen?: (id: string) => void) => openNativeBlankSession(nativeDraft.draft, workspaceId, cwd, onBeforeOpen)
  const openNative = (id: string) => {
    nativeGroupDraftSource.cancel()
    try { ctx.uiWorkspace.openSession(SessionId(id)) } catch {}
  }
  const startDirect = (engine: string, cwd?: string, sessionId?: string) => {
    if (startDirectFromNative(nativeDraft.draft, navigation, engine, cwd, { groupDraft: nativeGroupDraftSource, sessionId })) {
      ctx.layout.selectPanel(mainPanelId)
    }
  }
  const startGroupSession = async (engine: string, group: Parameters<ReturnType<typeof createNativeGroupDraft>['start']>[0]) => {
    if (!group?.id || !group.cwd) throw new Error(t('sidebar.newSessionFailed'))
    if (engine === 'native') return nativeGroupDraftSource.start(group)
    if (!engineSource.getSnapshot().engines.some(item => item.id === engine && item.status?.installed !== false)) {
      throw new Error(t('sidebar.newSessionFailed'))
    }
    nativeGroupDraftSource.cancel()
    navigation.rememberCwd(group.cwd)
    navigation.start(engine, group.cwd, group.id)
    ctx.layout.selectPanel(mainPanelId)
    return true
  }
  const openDirect = (id: string) => {
    nativeGroupDraftSource.cancel()
    navigation.open(id)
    ctx.layout.selectPanel(mainPanelId)
  }
  const openHandoff = (source: HandoffRequest, engine: string, id: string, alreadyOpen = false) => openHandoffWithDraft(
    nativeDraft.draft, navigation, source, engine, id, alreadyOpen ? undefined : engine === 'native' ? openNative : openDirect,
  )
  const handoffRequest = (() => {
    let current: HandoffRequest | null = null
    const listeners = new Set<Listener>()
    return {
      getSnapshot: () => current,
      subscribe(listener: Listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      set(next: HandoffRequest | null) {
        current = next
        for (const listener of listeners) listener()
      },
    }
  })()
  const requestHandoff = (payload: HandoffRequest) => handoffRequest.set(payload)
  const nativeMessageHandoffRequests = createNativeMessageHandoffRequests()
  const instantHandoff = createInstantHandoffController({
    navigation,
    history,
    statusStore,
    openNativeBlank,
    openHandoff,
  })
  const nativeFailures = createNativeFailures()
  ctx.inject(['remote'], child => {
    child.remote.$on('llm/adapters-updated', engineSource.invalidate)
    child.remote.$on('settings/document-updated', engineSource.invalidate)
    child.remote.$on('api-session/error', (id, message) => nativeFailures.fail(id, message))
    child.remote.$on('api-session/status', (id, running) => { if (running) nativeFailures.clear(id) })
    child.remote.$on('api-session/removed', id => nativeFailures.clear(id))
  })
  ctx.inject(['sessions'], child => {
    child.effect(() => clearFailuresOnNativeNavigation(child.sessions.list, ctx.layout.panelInfo, nativeFailures))
  })
  let nativeApprovalBridgeActive = false
  ctx.inject(['uiSession'], child => {
    if (typeof child.uiSession?.registerPendingInteraction !== 'function') return
    child.effect(() => {
      const publish = child.uiSession.registerPendingInteraction(() => 0)
      const bridge = createNativeApprovalBridge((interaction, answer) => publish({ ...interaction, sessionId: SessionId(interaction.sessionId) }, answer))
      nativeApprovalBridgeActive = true
      const sync = () => bridge.sync(statusStore.getSnapshot().list)
      const unsubscribe = statusStore.subscribe(sync)
      sync()
      return () => {
        unsubscribe()
        bridge.dispose()
        nativeApprovalBridgeActive = false
      }
    }, 'direct-chat: native pending approvals')
  })
  const sessionPetProps = () => ({
    nativeFailures,
    statusStore,
    nativeApprovalBridge: () => nativeApprovalBridgeActive,
    nativeSessions: (() => { try { return ctx.get?.('sessions')?.list } catch { return undefined } })(),
    engineSource,
    navigation,
    panelInfo: ctx.layout.panelInfo,
    panelId,
    openDirect,
    openNative,
  })

  ctx.effect(() => {
    const sync = () => {
      if (ctx.layout.panelInfo.getSnapshot()?.activePanelId === panelId) {
        ctx.layout.closeRightbar()
      }
    }
    sync()
    return ctx.layout.panelInfo.subscribe(sync)
  }, 'direct-chat: close-native-rightbar')

  const renderRightbar = (props: DirectChatRightbarInput) => <DocumentWorkspacePane {...props}
    controller={diffController} workspaceSidebar={workspaceSidebar} contextMenus={ctx.contextMenus} panelSource={panelSource} panelId={panelId} terminalHost={terminalHost} t={t} />

  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main', key: panelId, locale: panelId,
    children: {
      [directChatMessageActionsSlot]: { kind: 'list', scope: 'root', inline: true },
      [directChatToolCardSlot]: { kind: 'list', scope: 'root' },
      [directChatComposerActionsSlot]: { kind: 'list', scope: 'root', inline: true },
    },
    inject: () => ({ ...sessionPetProps(), navigation, startNative, instantHandoff, workspaceSource, history, sessionCache, sessionPrefetcher, panelController,
      hostHome: ctx.get('remote')?.$host.home, environmentsSource: ctx.workspaces.environments,
      unavailableDirectoriesSource: ctx.workspaces.unavailableDirectories,
      checkFolders: (resources: readonly EnvironmentResource[]) => { void ctx.workspaces.checkResources(resources) },
      editWorkspace: (workspaceId: WorkspaceId) => { ctx.uiWorkspace.editProject(workspaceId) },
      diffController, renderRightbar, queueDock, questionComposer, composerControls, bloomSwitcher,
      performanceSettings: ctx.get('configForms')?.get<ChatSettings>('ui-chat'),
      submissionSettings: ctx.get('configForms')?.get<ConversationSettings>('ui-conversation') }),
  }, props => <EngineSettingsHost><DirectChat {...props} t={t} /></EngineSettingsHost>))
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'direct-chat-handoff-modal', locale: panelId,
    inject: () => ({ handoffRequest, instantHandoff, engineSource }),
  }, props => <HandoffModalHost {...props} t={t} />))
  ctx.slots.inject('conversation.chat.assistant-actions', () => ctx.slots.register({
    name: 'conversation.chat.assistant-actions', id: 'direct-chat-native-message-handoff', order: 20, locale: panelId,
    inject: () => ({ requests: nativeMessageHandoffRequests }),
  }, props => <NativeAssistantHandoffAction {...props} t={t} />))
  ctx.slots.inject('conversation.chat.user.before', () => ctx.slots.register({
    name: 'conversation.chat.user.before', priority: 100, locale: panelId, select: selectNativeHandoffOrigin,
  }, props => <NativeMessageHandoffOrigin {...props} t={t} />))
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'direct-chat-native-message-handoff-modal', locale: panelId,
    inject: () => ({ requests: nativeMessageHandoffRequests, engineSource, workspaceSource, openDirect, onSent: () => history.refresh() }),
  }, props => <NativeMessageHandoffModalHost {...props} t={t} />))
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'direct-chat-workspace-diff', locale: panelId,
    inject: () => ({ controller: diffController, workspaceSidebar, contextMenus: ctx.contextMenus, panelSource, panelId, terminalHost }),
  }, props => <DocumentWorkspacePane {...props} t={t} />))
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section', id: 'direct-cli-engines', order: 45, locale: panelId,
    label: () => t('directSettings.nav'),
    children: {
      [directChatSettingsEngineSlot]: { kind: 'list', scope: 'root' },
    },
    inject: () => ({ engineSource, history, navigation }),
  }, props => <EngineSettingsHost><DirectChatSettings {...props} t={t} /></EngineSettingsHost>))
  ctx.slots.inject('plugins.item', () => ctx.slots.register({
    name: 'plugins.item', id: 'direct-chat-engines', locale: panelId,
    label: () => t('directSettings.nav'),
    inject: () => ({ engineSource, history, navigation }),
  }, ({ view, engineSource: src, history: hist, navigation: nav }) => view === 'page'
    ? <EngineSettingsHost><DirectChatSettings engineSource={src} history={hist} navigation={nav} t={t} /></EngineSettingsHost> : t('engineSettings.pluginSummary')))
  ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
    name: 'conversation.input.right', id: 'direct-chat-agent-switch', order: 10, locale: panelId,
    inject: sessionId => ({ sessionId, engineSource, statusStore, startDirect, instantHandoff }),
  }, props => <NativeComposerAgentSwitch {...props} t={t} />))
  // Headless auto-start hook. It must live in a list slot: `conversation.hero.agentPreset`
  // is a `single` slot, where any occupant shadows the shipped agent-preset chip.
  ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
    name: 'conversation.input.dock', id: 'direct-chat-native-blank-session', order: 5, locale: panelId,
    inject: sessionId => ({ sessionId, engineSource, statusStore, startDirect, navigation }),
  }, props => <NativeBlankSessionAutoStart {...props} />))
  ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
    name: 'conversation.input.dock', id: 'direct-chat-pending-handoff', order: 10, locale: panelId,
    inject: sessionId => ({ sessionId, statusStore, engineSource, openDirect, openNative }),
  }, props => <NativePendingHandoffDock {...props} t={t} />))
  ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
    name: 'conversation.input.dock', id: 'direct-chat-native-chat-send', order: 15, locale: panelId,
    inject: sessionId => ({ sessionId, statusStore, engineSource, mentions, workspaceSource, openDirect, openNative }),
  }, props => <NativeChatSendDock {...props} t={t} />))
  ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
    name: 'conversation.session.header.actions', id: 'direct-chat-handoff-origin', order: 120, locale: panelId,
    inject: sessionId => ({ sessionId, statusStore, engineSource, openDirect, openNative }),
  }, props => <NativeHandoffOrigin {...props} t={t} />))
  ctx.inject(['uiConversation'], child => {
    if (typeof child.uiConversation?.events?.register !== 'function') return
    child.effect(() => child.uiConversation.events.register(nativeHandoffNode), 'direct-chat: native handoff chat node')
  })
  ctx.slots.inject('conversation.chat.node', () => ctx.slots.register({
    name: 'conversation.chat.node', key: nativeHandoffNodeKind, locale: panelId,
    inject: () => ({ engineSource, openDirect, openNative }),
  }, props => <NativeHandoffChatNode {...props} t={t} />))

  registerMergedWorkspace(ctx.slots, {
    history, statusStore, nativeFailures, navigation, openDirect, startNative, startGroupSession, nativeGroupDraftSource,
    environmentsSource: ctx.workspaces.environments,
    requestHandoff, panelId, engineSource, archiveRequest, directT: t,
    registerWorkspace: path => ctx.workspaces.create({ path }),
  })
  ctx.effect(() => ctx.contextMenus.register({
    id: 'direct-chat.workspace.archive', target: 'workspace', order: 290,
    resolve: ({ path, displayTitle }) => {
      const cwd = path || ''
      const rows = sidebarRowsForCwd(history.getSnapshot().byCwd, cwd)
      const count = rows.filter(row => !row.archived && row.archiveMode !== 'unsupported').length
      return count > 0 ? [{
        id: 'direct-chat.archive-workspace',
        label: t('sidebar.archiveFolder'),
        icon: { key: 'workspace.archive' },
        separatorBefore: true,
        run: () => archiveRequest.set({ cwd, name: displayTitle, count }),
      }] : []
    },
  }), 'direct-chat: workspace archive menu')
  ctx.effect(() => ctx.contextMenus.register({
    id: 'direct-chat.session.handoff', target: 'session', order: 350,
    resolve: ({ sessionId, displayTitle }) => {
      const archived = ctx.workspaces?.list?.getSnapshot?.()?.archivedSessionIds?.includes(sessionId)
      if (archived) return []
      const sessionsList = (() => { try { return ctx.get?.('sessions')?.list?.getSnapshot?.() } catch { return undefined } })()
      const session = sessionsList?.byId?.[sessionId]
      if (session?.blank) return []
      const installed = engineSource.getSnapshot().engines.some(item => item.status?.installed !== false)
      if (!installed) return []
      const workspacePath = ctx.workspaces?.list?.getSnapshot?.()?.items?.find(ws => ws.sessionIds?.includes(sessionId))?.path || session?.cwd
      return [{
        id: 'direct-chat.handoff-session',
        label: t('handoff.menuTitle'),
        icon: { key: 'workspace.fork' },
        run: () => requestHandoff({
          sourceEngine: 'native',
          sourceSessionId: sessionId,
          sourceTitle: displayTitle || session?.title,
          cwd: workspacePath,
        }),
      }]
    },
  }), 'direct-chat: native session handoff menu')
  ctx.slots.inject('sidebar.session.row.leading', () => ctx.slots.register({
    name: 'sidebar.session.row.leading', id: 'direct-chat-native-logo', order: 100, locale: panelId,
  }, () => <span className="dchat-sidebar-native-logo" aria-hidden="true"><FishLogo size={14} /></span>))
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'direct-chat-session-pet', locale: panelId,
    inject: sessionPetProps,
  }, props => <SessionPet {...props} t={t} />))
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'direct-chat-engine-plugin-overlay', locale: panelId,
    inject: () => ({ engineSource, statusStore }),
  }, props => <EnginePluginOverlay {...props} t={t} />))
  ctx.slots.inject('conversation.header.leading', () => ctx.slots.register({
    name: 'conversation.header.leading', locale: panelId,
    inject: sessionPetProps,
  }, props => <SessionPet {...props} variant="header" t={t} />))
}

function NativeBlankSessionAutoStart({ sessionId, useSessions, useWorkspaces, engineSource, statusStore, startDirect, navigation }:
  Omit<NativeComposerProps, 't'> & { navigation: Navigation }) {
  const session = useSessions(s => sessionId ? s.byId[sessionId] : undefined)
  const workspacePath = useWorkspaces(w => sessionId
    ? w.items.find(workspace => workspace.sessionIds.includes(sessionId))?.path
    : undefined) ?? (session?.cwd || undefined)
  const { engines, status } = useSyncExternalStore(engineSource.subscribe, engineSource.getSnapshot)
  const statusSnapshot = useSyncExternalStore(statusStore.subscribe, statusStore.getSnapshot, statusStore.getSnapshot)
  const hasPendingHandoff = Boolean(sessionId && statusSnapshot.nativeHandoffs?.pending?.[sessionId])
  const preferred = status === 'ready' && session?.blank && !hasPendingHandoff ? navigation.preferredEngine(engines) : undefined
  useEffect(() => {
    if (preferred) startDirect(preferred, workspacePath)
  }, [preferred, sessionId, workspacePath, startDirect])
  return null
}

function NativeComposerAgentSwitch({ sessionId, useSessions, useWorkspaces, engineSource, statusStore, startDirect, instantHandoff, t }:
  NativeComposerProps & { instantHandoff: ReturnType<typeof createInstantHandoffController> }) {
  const session = useSessions(s => sessionId ? s.byId[sessionId] : undefined)
  const workspacePath = useWorkspaces(w => sessionId
    ? w.items.find(workspace => workspace.sessionIds.includes(sessionId))?.path
    : undefined) ?? (session?.cwd || undefined)
  const { engines } = useSyncExternalStore(engineSource.subscribe, engineSource.getSnapshot, engineSource.getSnapshot)
  const statusSnapshot = useSyncExternalStore(statusStore.subscribe, statusStore.getSnapshot, statusStore.getSnapshot)
  const instantState = useSyncExternalStore(instantHandoff.subscribe, instantHandoff.getSnapshot, instantHandoff.getSnapshot)
  if (!sessionId) return null
  const pendingHandoff = statusSnapshot.nativeHandoffs?.pending?.[sessionId]
  const hasMessages = Boolean(session && !session.blank) || Boolean(pendingHandoff)
  return (
    <AgentSwitchControl
      currentEngine="native"
      engines={engines}
      hasMessages={hasMessages}
      switching={Boolean(instantState.busy && instantState.sourceKey === `native:${sessionId}`)}
      summarizing={Boolean(instantState.summarizing)}
      onSelectTarget={(target, opts) => {
        if (!hasMessages) {
          startDirect(target, workspacePath, sessionId)
          return
        }
        void instantHandoff.run({
          sourceEngine: 'native',
          sourceSessionId: sessionId,
          sourceTitle: session?.title || pendingHandoff?.source?.title,
          cwd: workspacePath || pendingHandoff?.source?.cwd,
          targetEngine: target,
          summarize: Boolean(opts?.summarize),
        })
      }}
      t={t}
    />
  )
}

function NativeChatSendDock({ sessionId, statusStore, engineSource, t, useSessions, useAccess, workspaceSource, mentions, openDirect, openNative }:
  Pick<NativeComposerProps,'sessionId'|'statusStore'|'engineSource'|'t'|'useSessions'> &
  Pick<ComponentProps<typeof NativeSessionMention>, 'workspaceSource'|'mentions'> &
  { useAccess(action:'session/prompt'):boolean; openDirect?(id:string):void; openNative?(id:string):void }) {
  const sourceSessionId = `native:${sessionId}`
  const requests = useSyncExternalStore(statusStore.subscribe, () => statusStore.getSnapshot().nativeChatRequests?.[sourceSessionId])
  const peers = useSyncExternalStore(statusStore.subscribe, () => statusStore.getSnapshot().nativeChatPeers?.[sourceSessionId])
  const { engines } = useSyncExternalStore(engineSource.subscribe, engineSource.getSnapshot, engineSource.getSnapshot)
  const session = useSessions(s => sessionId ? s.byId[sessionId] : undefined)
  const writable = useAccess('session/prompt')
  if (!sessionId) return null
  return <>
    {writable && session && !session.origin && <NativeSessionMention key={sessionId} sourceCwd={session.cwd || ''}
      {...{sessionId, workspaceSource, mentions, engines, t}} />}
    {((peers?.length ?? 0) > 0 || (requests?.length ?? 0) > 0) && <div className="dchat-approvals dchat-chat-send-approvals dchat-native-chat-send">
      {peers && peers.length > 0 && <ChatSendCollaborationBar sourceSessionId={sourceSessionId} peers={peers}
        engines={engines} ready sourceBusy={Boolean(session?.running)} openDirect={openDirect} openNative={openNative} t={t} />}
      {(requests ?? []).map(item => <NativeChatSendApproval key={item.id} requestId={item.id} liveTargets={item.targets}
        sourceSessionId={sourceSessionId} engines={engines} t={t} ready />)}
    </div>}
  </>
}

function NativePendingHandoffDock({ sessionId, statusStore, engineSource, openDirect, openNative, t }: NativeHandoffProps) {
  const statusSnapshot = useSyncExternalStore(statusStore.subscribe, statusStore.getSnapshot, statusStore.getSnapshot)
  const { engines } = useSyncExternalStore(engineSource.subscribe, engineSource.getSnapshot, engineSource.getSnapshot)
  const pending = sessionId ? statusSnapshot.nativeHandoffs?.pending?.[sessionId] : null
  if (!pending || !sessionId) return null
  return (
    <HandoffHistorySection
      handoffId={pending.id || pending.source?.id}
      handoffFrom={pending.source}
      pendingPrompt={pending.prompt}
      pending
      nativePending
      targetEngine="native"
      engines={engines}
      openDirect={openDirect}
      openNative={openNative}
      onClearPending={async () => {
        await clearNativeHandoff(sessionId)
        await statusStore.refreshNativeHandoffs?.()
      }}
      t={t}
    />
  )
}

function NativeHandoffChatNode({ node, engineSource, openDirect, openNative, t }: Omit<NativeHandoffProps, 'sessionId' | 'statusStore'> & {
  node: ChatNodeViewProps<typeof nativeHandoffNodeKind>['node']
}) {
  const { engines } = useSyncExternalStore(engineSource.subscribe, engineSource.getSnapshot, engineSource.getSnapshot)
  const data = node?.data
  if (!data?.handoffId && !data?.source) return null
  return (
    <HandoffHistorySection
      handoffId={data.handoffId}
      handoffFrom={data.source}
      targetEngine="native"
      engines={engines}
      openDirect={openDirect}
      openNative={openNative}
      t={t}
    />
  )
}

function NativeHandoffOrigin({ sessionId, statusStore, engineSource, openDirect, openNative, t }: NativeHandoffProps) {
  const statusSnapshot = useSyncExternalStore(statusStore.subscribe, statusStore.getSnapshot, statusStore.getSnapshot)
  const { engines } = useSyncExternalStore(engineSource.subscribe, engineSource.getSnapshot, engineSource.getSnapshot)
  const link = sessionId ? statusSnapshot.nativeHandoffs?.links?.[sessionId] : null
  if (!link) return null
  return (
    <HandoffOriginBadge
      handoffFrom={link}
      engines={engines}
      openDirect={openDirect}
      openNative={openNative}
      t={t}
    />
  )
}
