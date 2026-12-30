import { useMemo, useSyncExternalStore, type ReactNode } from 'react'
import { IconFolderOpenOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { LocaleNamespaceMap, PropsRenderSlots, SlotComponent, SlotMap, StoredEntry } from '@deepseek-ai/dsh-client-ui-slots'
import type { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { createWorkspaceViewStore } from '@deepseek-ai/dsh-client-ui-workspace/src/client/stores.ts'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type { DirectoryFlowOwnerProps, SessionRowOwnerProps, WorkspaceBrowserInjected, WorkspaceBrowserProps, WorkspaceHeaderActionOwnerProps } from '@deepseek-ai/dsh-client-ui-workspace/client'
import { WorkspaceBrowser } from '@deepseek-ai/dsh-client-ui-workspace/src/client/rows/WorkspaceBrowser.tsx'
import RowsCss from '@deepseek-ai/dsh-client-ui-workspace/src/client/rows/Rows.module.css'
import { connectSidebarChildren, nativeDirectorySlot, sidebarActionsSlot, sidebarDirectorySlot, sidebarHeaderActionSlot, sidebarHoverSlot, sidebarLeadingSlot, sidebarTrailingSlot, type ChildSlot, type DirectorySlots } from './sidebar-directory-flow.mts'
import { SidebarRefresh, useSidebarProjection, type SidebarServices } from './SidebarProjection.tsx'
import { normalizeCwdKey, sidebarNativeGroupTarget } from './sidebar-history.mts'
import { SessionGroupAction } from './SidebarSessionGroups.tsx'
import type { Translate } from './SidebarActions.tsx'
import type { createNativeGroupDraft } from './native-draft.mts'

type EnvironmentViewLike = { readonly environmentId: string; readonly resources: readonly { readonly kind?: string; readonly path: string }[] }
type EnvironmentsSource = { getSnapshot(): readonly EnvironmentViewLike[]; subscribe(listener: () => void): () => void }
type Services = SidebarServices & {
  directT: Translate
  nativeGroupDraftSource: ReturnType<typeof createNativeGroupDraft>
  environmentsSource?: EnvironmentsSource
}
const emptyEnvironments: readonly EnvironmentViewLike[] = []
const noEnvironmentsSource: EnvironmentsSource = { getSnapshot: () => emptyEnvironments, subscribe: () => () => {} }
declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    [sidebarDirectorySlot]: SlotMap[typeof nativeDirectorySlot]
    [sidebarHeaderActionSlot]: SlotMap['sidebar.workspaces.header.action']
    [sidebarActionsSlot]: SlotMap['sidebar.workspaces.session.row.action']
    [sidebarLeadingSlot]: SlotMap['sidebar.session.row.leading']
    [sidebarTrailingSlot]: SlotMap['sidebar.session.row.trailing']
    [sidebarHoverSlot]: SlotMap['sidebar.session.row.hover']
  }
}

function workspaceStore(store: StoredEntry['store']): store is ReturnType<typeof createWorkspaceViewStore> {
  return !!store && typeof store !== 'function' && typeof store.create === 'function' &&
    typeof store.spec?.actions?.setGroupBy === 'function'
}

function browserServices(value: Record<string, unknown>): value is WorkspaceBrowserInjected {
  return typeof value.startSession === 'function' && typeof value.open === 'function' &&
    typeof value.searchSessions === 'function' && !!value.hooks && typeof value.hooks === 'object' && 'directoryFlow' in value.hooks
}

// StoredEntry erases the registered component and locale. Only forward the
// elected entry unchanged to a slot with the exact same owner contract.
function mirrorChildren(slots: SlotRegistry): DirectorySlots {
  return {
    entriesOfSlot: name => slots.entriesOfSlot(name),
    subscribe: (name, notify) => slots.subscribe(name, notify),
    register({name, id, order, locale, inject}, component) {
      const options = { locale: locale as keyof LocaleNamespaceMap | undefined, inject: inject ?? (() => ({})) }
      const render = component as SlotComponent<object>
      if (name === sidebarDirectorySlot) return slots.register({name, ...options}, render)
      if (!id) throw new Error('Missing native workspace action id')
      return slots.register({name, id, order, ...options}, render)
    },
  }
}

export function registerMergedWorkspace(slots: SlotRegistry, services: Services) {
  const children = mirrorChildren(slots)
  for (const child of [sidebarDirectorySlot, sidebarHeaderActionSlot, sidebarActionsSlot, sidebarLeadingSlot, sidebarTrailingSlot, sidebarHoverSlot] as const) {
    slots.inject(child, () => connectSidebarChildren(children, child))
  }
  // The directory slot belongs to the native browser. Its declaration tracks
  // the owner's lifetime, including a late load or an unload/reload of DSH UI.
  slots.inject(nativeDirectorySlot, () => {
    const owner = slots.entries('sidebar.workspaces').find(entry => entry.children?.[nativeDirectorySlot])
    if (!owner?.inject || !workspaceStore(owner.store)) return []
    const injected = owner.inject()
    if (!browserServices(injected)) return []
    return slots.register({
      name: 'sidebar.workspaces', priority: -10, locale: 'workspace', store: owner.store,
      children: {
        [sidebarDirectorySlot]: { kind: 'single', scope: 'root' },
        [sidebarHeaderActionSlot]: { kind: 'list', scope: 'root' },
        [sidebarActionsSlot]: { kind: 'list', scope: 'root' },
        [sidebarLeadingSlot]: { kind: 'list', scope: 'root', inline: true },
        [sidebarTrailingSlot]: { kind: 'list', scope: 'root', inline: true },
        [sidebarHoverSlot]: { kind: 'list', scope: 'root' },
      },
      inject: () => ({ ...injected, ...services }),
    }, MergedWorkspaceBrowser)
  })
}

type ChildSlots = PropsRenderSlots<ChildSlot>
type Props = Services & Omit<WorkspaceBrowserProps, keyof ChildSlots> & ChildSlots

function isDirectoryOwner(owner: object): owner is DirectoryFlowOwnerProps {
  return 'open' in owner && 'busy' in owner && 'onPicked' in owner && 'onCancel' in owner && 'onError' in owner
}

function isHeaderActionOwner(owner: object): owner is WorkspaceHeaderActionOwnerProps {
  return 'busy' in owner && 'addWorkspace' in owner
}

function hasSessionId(owner: object): owner is Pick<SessionRowOwnerProps, 'sessionId'> {
  return 'sessionId' in owner && typeof owner.sessionId === 'string'
}

function isRowOwner(owner: object): owner is SessionRowOwnerProps {
  return hasSessionId(owner) && 'displayTitle' in owner && typeof owner.displayTitle === 'string'
}

function MergedWorkspaceBrowser({
  history, statusStore, nativeFailures, navigation, openDirect, startNative, startGroupSession, nativeGroupDraftSource,
  environmentsSource, requestHandoff, panelId, engineSource, archiveRequest, registerWorkspace, directT, renderSlot, __renders, ...browser
}: Props) {
  const workspaces = browser.useWorkspaces(state => state)
  const envSource = environmentsSource ?? noEnvironmentsSource
  const environments = useSyncExternalStore(envSource.subscribe, envSource.getSnapshot)
  const { workspacePathsById, registeredCwds, canonicalCwdByKey } = useMemo(() => {
    const envById = new Map(environments.map(env => [env.environmentId, env]))
    const byId = new Map<string, readonly string[]>()
    const registered = new Set<string>()
    const canonical = new Map<string, string>()
    for (const item of workspaces.items) {
      const paths: string[] = []
      const seen = new Set<string>()
      const add = (raw: string | undefined) => {
        if (!raw) return
        const key = normalizeCwdKey(raw)
        if (!key || seen.has(key)) return
        seen.add(key)
        paths.push(raw)
        registered.add(key)
      }
      add(item.path)
      const primaryKey = normalizeCwdKey(item.path)
      if (primaryKey && !canonical.has(primaryKey)) canonical.set(primaryKey, item.path)
      const env = 'defaultEnvironmentId' in item && typeof item.defaultEnvironmentId === 'string'
        ? envById.get(item.defaultEnvironmentId) : undefined
      for (const resource of env?.resources ?? []) {
        if (!resource.kind || resource.kind === 'dir') add(resource.path)
      }
      byId.set(item.workspaceId, paths)
    }
    for (const item of workspaces.items) {
      for (const path of byId.get(item.workspaceId) ?? []) {
        const key = normalizeCwdKey(path)
        if (key && !canonical.has(key)) canonical.set(key, item.path)
      }
    }
    return { workspacePathsById: byId, registeredCwds: registered, canonicalCwdByKey: canonical }
  }, [workspaces.items, environments])
  const nativeSessions = browser.useSessions(state => state.byId)
  const nativeGroupDraft = useSyncExternalStore(nativeGroupDraftSource.subscribe, nativeGroupDraftSource.getSnapshot)
  const nativeWorkspaces = useMemo(() => new Map(workspaces.items.flatMap(workspace => {
    const paths = workspacePathsById.get(workspace.workspaceId)
    const entry = paths?.length ? { ...workspace, paths } : workspace
    return workspace.sessionIds.map(id => [id, entry] as const)
  })), [workspaces.items, workspacePathsById])
  const archivedNativeIds = useMemo(() => new Set(workspaces.archivedSessionIds), [workspaces.archivedSessionIds])
  const { extension, dialogs } = useSidebarProjection({
    history, statusStore, nativeFailures, navigation, openDirect, workspacePathsById, canonicalCwdByKey, registeredCwds, startNative, startGroupSession, requestHandoff,
    panelId, engineSource, archiveRequest, registerWorkspace, nativeGroupDraft, nativeSessions, nativeWorkspaces, archivedNativeIds,
    usePanelInfo: browser.usePanelInfo, useWorkspaceAccess: browser.useWorkspaceAccess, t: directT,
  })

  const renderChild: WorkspaceBrowserProps['renderSlot'] = (slot, owner) => {
    if (slot === nativeDirectorySlot && isDirectoryOwner(owner)) return renderSlot(sidebarDirectorySlot, owner)
    if (slot === 'sidebar.workspaces.header.action' && isHeaderActionOwner(owner)) return renderSlot(sidebarHeaderActionSlot, owner)
    if (slot === 'sidebar.session.row.leading' && hasSessionId(owner)) return renderSlot(sidebarLeadingSlot, owner)
    if (slot === 'sidebar.session.row.trailing' && hasSessionId(owner)) return renderSlot(sidebarTrailingSlot, owner)
    if (slot === 'sidebar.session.row.hover' && hasSessionId(owner)) return renderSlot(sidebarHoverSlot, owner)
    if (slot !== 'sidebar.workspaces.session.row.action' || !isRowOwner(owner)) return null
    const { sessionId } = owner
    const target = sidebarNativeGroupTarget(nativeSessions[sessionId], nativeWorkspaces.get(sessionId), extension.definitionsByCwd)
    return <>
      {target && <SessionGroupAction Icon={IconFolderOpenOutlineRegular} label={directT('sidebar.group.move')}
        className={RowsCss.iconButton} onClick={() => extension.moveGroup(target)} />}
      {renderSlot(sidebarActionsSlot, owner)}
    </>
  }
  const props = {
    ...browser,
    renderSlot: renderChild,
    startSession(workspaceId, options) {
      nativeGroupDraftSource.cancel()
      if (!workspaceId || options?.agentPreset || options?.prompt !== undefined || options?.clearPreviousDraft || options?.whenDraftExists) {
        browser.startSession(workspaceId, options)
      } else {
        void startNative(workspaceId, undefined).catch(error => console.warn('Could not start native session:', error))
      }
    },
    open(sessionId) {
      nativeGroupDraftSource.cancel()
      browser.open(sessionId)
    },
    extension: { ...extension, renderToolbar: () => <SidebarRefresh history={history} t={directT} /> },
  } satisfies WorkspaceBrowserProps & { extension: typeof extension & { renderToolbar(): ReactNode } }
  return <><WorkspaceBrowser {...props} />{dialogs}</>
}
