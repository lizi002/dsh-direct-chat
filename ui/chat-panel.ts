import type { ComponentProps, ComponentType, ExoticComponent } from 'react'
import type { EnvironmentResource, EnvironmentView, WorkspaceId, WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { ChatSettings } from '@deepseek-ai/dsh-client-ui-chat'
import type { ConversationSettings } from '@deepseek-ai/dsh-client-ui-conversation'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { HostObservable, PropsRenderFactories, PropsRuntime, Translate } from '@deepseek-ai/dsh-client-ui-slots'
import type { WorkspacePaneProps } from './WorkspaceDiff.tsx'
import type { createQueueDockSource } from './MessageQueue.tsx'
import type { createQuestionComposerSource } from './NativeQuestion.tsx'
import type { ComposerControls } from './composer-controls.ts'
import type { createEngineCatalog } from './engine-catalog.mts'
import type { createDirectStatusStore } from './direct-status-store.mts'
import type { createNavigation } from './navigation.mts'
import type { createInstantHandoffController } from './handoff-controller.mts'
import type { SessionPet } from './SessionPet.tsx'
import type { createNativeFailures } from './pet-failures.mts'
import type { createWorkspaceDiffController } from './workspace-diff-view.mts'
import type { Session, SessionSummary } from './chat-api.mts'
import type { ChatSendPeer } from './chat-send.mts'
import type { SessionSnapshotCache } from './session-cache.mts'
import type { SessionPrefetcher } from './session-prefetch.mts'
import type { DirectSessionPanelController } from './direct-session-panel.mts'
import type { AgentSummary } from './session-subagents.tsx'
import type { Tool } from './session-events.mts'
import type { RecipientContext } from './recipient-candidates.mts'
import type { RenderDirectChatSlot } from './public-slots.ts'
import type { SessionConfigMenuControl } from './session-config-menus.tsx'

export type DirectChatRightbarInput = Omit<WorkspacePaneProps, 'controller' | 'workspaceSidebar' | 'contextMenus' | 'panelSource' | 'panelId' | 'terminalHost' | 't' | 'forgeT'>
export type Navigation = ReturnType<typeof createNavigation>
export type NavigationTarget = NonNullable<ReturnType<Navigation['getSnapshot']>>
export type BloomSwitcher = ComponentType | ExoticComponent
type ApplicableHostProps = Pick<PropsRuntime<'main'>, 'useSessions' | 'useSessionStatus' | 'useWorkspaces' | 'useWorkspaceAccess' | 'useRemoteAccess' | 'usePanelInfo' | 'useContextMenu'> & PropsRenderFactories
export type DirectChatProps = ApplicableHostProps & Pick<ComponentProps<typeof SessionPet>, 'nativeSessions' | 'openDirect' | 'openNative'> & {
  bloomSwitcher: HostObservable<BloomSwitcher | null>
  navigation: Navigation
  startNative(workspaceId?: string, cwd?: string, draft?: ReturnType<Navigation['draftFor']>, source?: NavigationTarget): Promise<boolean>
  instantHandoff: ReturnType<typeof createInstantHandoffController>
  workspaceSource: HostObservable<WorkspaceSnapshot> & RecipientContext['workspaceSource']
  hostHome?: string
  environmentsSource?: HostObservable<readonly EnvironmentView[]>
  unavailableDirectoriesSource?: HostObservable<ReadonlySet<string>>
  checkFolders?: (resources: readonly EnvironmentResource[]) => void
  editWorkspace?: (workspaceId: WorkspaceId) => void
  engineSource: ReturnType<typeof createEngineCatalog>
  history?: HostObservable<{ byCwd: ReadonlyMap<string, readonly SessionSummary[]> }>
  sessionCache?: SessionSnapshotCache
  sessionPrefetcher?: SessionPrefetcher
  panelController?: DirectSessionPanelController
  diffController: ReturnType<typeof createWorkspaceDiffController>
  renderRightbar(props: DirectChatRightbarInput): React.JSX.Element
  performanceSettings?: ConfigForm<ChatSettings>
  submissionSettings?: ConfigForm<ConversationSettings>
  queueDock: ReturnType<typeof createQueueDockSource>
  questionComposer: ReturnType<typeof createQuestionComposerSource>
  composerControls: HostObservable<ComposerControls>
  statusStore: ReturnType<typeof createDirectStatusStore>
  nativeFailures: ReturnType<typeof createNativeFailures>
  renderSlot?: RenderDirectChatSlot
  t: Translate
}

type Catalog = DirectChatProps['engineSource']
export type Metadata = Pick<Session, 'id' | 'engine' | 'cwd' | 'title' | 'parentId' | 'handoffFrom' | 'handoffContext'> & {
  accountLabel?: string
  configId?: string
  configName?: string
  sessionConfig?: SessionConfigMenuControl
  peers?: readonly ChatSendPeer[]
  openConfig?(): void
  openMcp?(): void
}
export type RuntimeSummary = {
  id: string; tools: readonly Tool[]; ready: boolean; busy: boolean; pending: string | null
  readOnly?: boolean; nativeConflict: boolean; stop: ((sessionId: string, jobId: string) => Promise<boolean>) | null
}
export type SessionPaneProps = Pick<DirectChatProps, 'navigation' | 'startNative' | 'instantHandoff' | 'openDirect' |
  'openNative' | 'performanceSettings' | 'submissionSettings' | 'renderFactorySlot' | 'renderSlot' | 'workspaceSource' | 'engineSource' |
  'diffController' | 'queueDock' | 'questionComposer' | 'composerControls' | 't'> & {
    target: ReturnType<Navigation['getSnapshot']>
    engine?: string
    engines: ReturnType<Catalog['getSnapshot']>['engines']
    engineStatus: ReturnType<Catalog['getSnapshot']>['status']
    reloadEngines: Catalog['refresh']
    configId: string
    selectDraftConfig(engine: string | undefined, cwd: string, configId: string): void
    sessionCache?: SessionSnapshotCache
    sessionPrefetcher?: SessionPrefetcher
    bindDiffTarget?: (target: Parameters<DirectChatProps['diffController']['bindTarget']>[0]) => void
    knownCwd?: string
    canAutoOpenPlan: boolean
    onAgentSummary(summary: AgentSummary): void
    onRuntimeSummary(summary: RuntimeSummary): void
    onSession(metadata: Metadata): void
  }
