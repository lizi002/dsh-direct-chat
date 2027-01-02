import {
  useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
  type ComponentProps, type ComponentType, type ReactNode,
} from 'react'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { EnvironmentResource, EnvironmentView, WorkspaceId } from '@deepseek-ai/dsh-api-workspace-controller/client'
import { workspaceDisplayTitle } from '@deepseek-ai/dsh-api-workspace-controller/default-workspace'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  IconCheckOutlineRegular, IconChevronDownOutlineRegular, IconChevronRightOutlineRegular, IconCopyOutlineRegular,
  IconCordisPluginOutlineRegular, IconCubeOutlineRegular, IconFilesDiffOutlineRegular, IconFolderCloseRegular,
  IconGitBranchOutlineRegular, IconInfoOutlineRegular, IconSettingsOutlineRegular, IconSlidersTwoOutlineRegular,
  IconTerminalOutlineRegular, IconUsersOutlineRegular, IconWarningTriangleOutlineRegular, MarqueeText, Menu,
  StateDot, Tooltip, useHoverMarquee, writeClipboard,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { HostObservable, PropsRenderFactories, Translate } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-responsive/client'
import { abbreviateHomePath, pathPartsOf } from '@deepseek-ai/dsh-util-workspace-path'
import { SessionPanel as NativeSessionPanel } from '@deepseek-ai/dsh-client-ui-session-panel/src/client/SessionPanel.tsx'
import { SessionPanelToggle as NativeSessionPanelToggle } from '@deepseek-ai/dsh-client-ui-session-panel/src/client/SessionPanelToggle.tsx'
import type { SessionPanelSectionOwnerProps } from '@deepseek-ai/dsh-client-ui-session-panel/src/client/slots.ts'
import { presentationOf } from '@deepseek-ai/dsh-client-ui-session-panel/src/client/visibility.ts'
import { getGitBranches, postChatSend } from './chat-api.mts'
import { chatSendAutoReturnErrorText, chatSendErrorMessage } from './chat-send.mts'
import type { DirectChatProps, Metadata, RuntimeSummary } from './chat-panel.ts'
import {
  createSessionPanelTranslator, ENVIRONMENT_SECTION_ID, jobItemId, useDirectMediaQuery, type DirectSessionPanelController,
} from './direct-session-panel.mts'
import { engineLabel, type CatalogEngine } from './engine-catalog.mts'
import { readForgeDiff } from './forge-changes-data.mts'
import { HandoffOriginBadge } from './HandoffModal.tsx'
import { runningJobStatus } from './running-jobs.mts'
import { buildSessionConfigMenuEntries, type SessionConfigMenuControl } from './session-config-menus.tsx'
import { sameCwd } from './sidebar-history.mts'
import { describeTool } from './TranscriptActivity.tsx'
import type { WorkspaceController } from './workspace-diff-view.mts'
import { workspaceEntryTarget } from './workspace-entry-menu.mts'

const noopContextMenu = () => ({ getTriggerProps: () => ({}) })
const emptyEnvironments: readonly EnvironmentView[] = []
const emptyUnavailableDirectories: ReadonlySet<string> = new Set()
const subscribeNoop = () => () => {}
const readEmptyEnvironments = () => emptyEnvironments
const readEmptyUnavailableDirectories = () => emptyUnavailableDirectories
const ROOT_PATH = /^(?:[/\\]|[A-Za-z]:[/\\])$/
const REFRESH_THROTTLE_MS = 10_000
const JOB_HOVER_COMMAND_MAX_CHARS = 200

const ToggleView = NativeSessionPanelToggle as ComponentType<Pick<ComponentProps<typeof NativeSessionPanelToggle>,
  'sessionId' | 'useVisibility' | 'useDockable' | 'useIsland' | 'watchIsland' | 'toggle' | 'useMediaQuery' | 'renderSlot' | 't'>>

const PanelView = NativeSessionPanel as ComponentType<Pick<ComponentProps<typeof NativeSessionPanel>,
  'sessionId' | 'useVisibility' | 'useSections' | 'useProbes' | 'useActivityItems' | 'watchActivityItems' |
  'createProbeRef' | 'closeOverlay' | 'moveSection' | 'renderSlot' | 'useContextMenu' | 'useMediaQuery' | 't'>>

type GitBranchResult = Awaited<ReturnType<typeof getGitBranches>>
type GitReadyInfo = Extract<GitBranchResult, { isGit: true }>
type DiffSummary = { fileCount: number; additions: number; deletions: number }
type UseWorkspacesFn = DirectChatProps['useWorkspaces']
type UseWorkspaceAccessFn = DirectChatProps['useWorkspaceAccess']
type UseRemoteAccessFn = DirectChatProps['useRemoteAccess']
type UseContextMenuFn = DirectChatProps['useContextMenu']

const fallbackUseWorkspaces: UseWorkspacesFn = select => select({ items: [] } as never)
const fallbackUseWorkspaceAccess: UseWorkspaceAccessFn = () => false
const fallbackUseRemoteAccess: UseRemoteAccessFn = () => false

function folderParts(path: string, home: string | undefined) {
  const shown = abbreviateHomePath(path, home)
  const { directory, name } = pathPartsOf(shown)
  const parent = ROOT_PATH.test(directory) ? directory : directory.replace(/[/\\]+$/, '')
  return { shown, name: name || shown, parent }
}

function truncateJobCommand(command: string): string {
  if (command.length <= JOB_HOVER_COMMAND_MAX_CHARS) return command
  return `${command.slice(0, JOB_HOVER_COMMAND_MAX_CHARS)}…`
}

function mergeStream(head?: string, tail?: string): string | undefined {
  if (head === undefined && tail === undefined) return undefined
  if (tail === undefined) return head
  if (head === undefined) return tail
  return `${head}\n…\n${tail}`
}

function combineExecutionOutput(execution: ReturnType<typeof describeTool>['execution']): string | undefined {
  if (!execution) return undefined
  const combined = mergeStream(execution.output, execution.outputTail)
  if (combined !== undefined) return combined
  const stdout = mergeStream(execution.stdout, execution.stdoutTail)
  const stderr = mergeStream(execution.stderr, execution.stderrTail)
  if (stdout && stderr) return `${stdout}\n${stderr}`
  return stdout ?? stderr
}

async function copyText(text: string): Promise<boolean> {
  if (!text) return false
  try {
    if (typeof writeClipboard === 'function') {
      const ok = await writeClipboard(text)
      if (ok !== false) return true
    }
  } catch {}
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {}
  return false
}

function PanelJobDrawer({
  command, label, detailedCommand, execution, running, failed, t,
}: {
  command: string
  label: string
  detailedCommand: boolean
  execution: ReturnType<typeof describeTool>['execution']
  running: boolean
  failed: boolean
  t: Translate
}) {
  const output = combineExecutionOutput(execution)
  const exitCode = !running && typeof execution?.exitCode === 'number' && Number.isSafeInteger(execution.exitCode)
    ? execution.exitCode
    : undefined
  const showNonZeroExit = failed && exitCode !== undefined && exitCode !== 0
  const showCommandRow = Boolean(command && (detailedCommand || command !== label))
  const truncatedText = [
    execution?.commandTruncated && t('activity.commandTruncated'),
    execution?.outputTruncated && t('activity.outputTruncated'),
  ].filter(Boolean).join(' · ')
  const outputRef = useRef<HTMLPreElement>(null)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [copied, setCopied] = useState<'cmd' | 'out' | null>(null)

  useLayoutEffect(() => {
    const node = outputRef.current
    if (node) node.scrollTop = node.scrollHeight
  }, [output])

  useEffect(() => () => {
    if (timerRef.current !== null) clearTimeout(timerRef.current)
  }, [])

  const triggerCopy = useCallback((kind: 'cmd' | 'out', text: string) => {
    void copyText(text).then(ok => {
      if (!ok) return
      if (timerRef.current !== null) clearTimeout(timerRef.current)
      setCopied(kind)
      timerRef.current = setTimeout(() => {
        timerRef.current = null
        setCopied(current => current === kind ? null : current)
      }, 1500)
    })
  }, [])

  const showCopyCommandInBar = Boolean(command && !showCommandRow)
  const showCopyOutput = Boolean(output)
  const showBar = showNonZeroExit || Boolean(truncatedText) || showCopyCommandInBar || showCopyOutput

  return (
    <div className="dchat-panel-job-drawer" data-panel-job-drawer="">
      {showCommandRow && (
        <div className="dchat-panel-job-cmd-row">
          <code className="dchat-panel-job-drawer-cmd">{command}</code>
          <button
            type="button"
            className="dchat-panel-job-drawer-copy"
            aria-label={t('sessionPanel.copyCommand')}
            title={t(copied === 'cmd' ? 'copied' : 'sessionPanel.copyCommand')}
            onClick={() => triggerCopy('cmd', command)}
          >
            {copied === 'cmd' ? <IconCheckOutlineRegular size={12} /> : <IconCopyOutlineRegular size={12} />}
          </button>
        </div>
      )}
      {showBar && (
        <div className="dchat-panel-job-drawer-bar">
          <span className="dchat-panel-job-drawer-meta">
            {showNonZeroExit && <span className="dchat-panel-job-drawer-exit">{t('sessionPanel.jobExitShort', { code: exitCode })}</span>}
            {truncatedText && <span>{truncatedText}</span>}
          </span>
          <span className="dchat-panel-job-drawer-actions">
            {showCopyCommandInBar && (
              <button
                type="button"
                className="dchat-panel-job-drawer-copy"
                aria-label={t('sessionPanel.copyCommand')}
                title={t(copied === 'cmd' ? 'copied' : 'sessionPanel.copyCommand')}
                onClick={() => triggerCopy('cmd', command)}
              >
                {copied === 'cmd' ? <IconCheckOutlineRegular size={12} /> : <IconCopyOutlineRegular size={12} />}
              </button>
            )}
            {showCopyOutput && (
              <button
                type="button"
                className="dchat-panel-job-drawer-copy"
                aria-label={t('sessionPanel.copyOutput')}
                title={t(copied === 'out' ? 'copied' : 'sessionPanel.copyOutput')}
                onClick={() => triggerCopy('out', output!)}
              >
                {copied === 'out' ? <IconCheckOutlineRegular size={12} /> : <IconCopyOutlineRegular size={12} />}
              </button>
            )}
          </span>
        </div>
      )}
      {output
        ? <pre ref={outputRef} className="dchat-panel-job-drawer-output">{output}</pre>
        : <div className="dchat-panel-job-drawer-empty">{t('sessionPanel.noOutput')}</div>}
    </div>
  )
}

const PANEL_INSPECTION_CACHE_LIMIT = 32
const panelInspectionCache = new Map<string, { gitInfo: GitReadyInfo | null; diffSummary: DiffSummary | null }>()

function readCachedInspection(key: string, cwd?: string): { gitInfo: GitReadyInfo | null; diffSummary: DiffSummary | null } | null {
  const exact = panelInspectionCache.get(key)
  if (exact) {
    panelInspectionCache.delete(key)
    panelInspectionCache.set(key, exact)
    return exact
  }
  if (!cwd) return null
  const suffix = `\0${cwd}`
  for (const [entryKey, value] of panelInspectionCache) {
    if (entryKey.endsWith(suffix) && value.gitInfo) return { gitInfo: value.gitInfo, diffSummary: null }
  }
  return null
}

function writeCachedInspection(key: string, value: { gitInfo: GitReadyInfo | null; diffSummary: DiffSummary | null }) {
  panelInspectionCache.delete(key)
  panelInspectionCache.set(key, value)
  while (panelInspectionCache.size > PANEL_INSPECTION_CACHE_LIMIT) {
    const oldest = panelInspectionCache.keys().next()
    if (oldest.done) break
    panelInspectionCache.delete(oldest.value)
  }
}

function usePanelWorkspaceInspection({
  sessionId, cwd, active, busy,
}: {
  sessionId: string
  cwd?: string
  active: boolean
  busy: boolean
}): { gitInfo: GitReadyInfo | null; diffSummary: DiffSummary | null } {
  const key = `${sessionId}\0${cwd ?? ''}`
  const [state, setState] = useState<{
    key: string
    gitInfo: GitReadyInfo | null
    diffSummary: DiffSummary | null
  }>(() => {
    const cached = readCachedInspection(key, cwd)
    return cached ? { key, ...cached } : { key: '', gitInfo: null, diffSummary: null }
  })
  const requestRef = useRef<AbortController | null>(null)
  const lastRefreshRef = useRef<{ key: string; at: number }>({ key: '', at: 0 })
  const prevBusyRef = useRef(busy)

  const refresh = useCallback((force = false) => {
    if (!active || !cwd) return
    const now = Date.now()
    if (!force && lastRefreshRef.current.key === key && now - lastRefreshRef.current.at < REFRESH_THROTTLE_MS) return
    lastRefreshRef.current = { key, at: now }
    requestRef.current?.abort()
    const controller = new AbortController()
    requestRef.current = controller
    void (async () => {
      try {
        const info = await getGitBranches(cwd, controller.signal)
        if (controller.signal.aborted) return
        if (!info?.isGit) {
          const next = { gitInfo: null, diffSummary: null }
          writeCachedInspection(key, next)
          setState({ key, ...next })
          return
        }
        let diffSummary: DiffSummary | null = null
        try {
          const diff = await readForgeDiff(sessionId, 'uncommitted', controller.signal)
          if (controller.signal.aborted) return
          let additions = 0
          let deletions = 0
          for (const file of diff.files) {
            additions += file.additions
            deletions += file.deletions
          }
          diffSummary = { fileCount: diff.files.length, additions, deletions }
        } catch {
          if (controller.signal.aborted) return
          diffSummary = null
        }
        const next = { gitInfo: info, diffSummary }
        writeCachedInspection(key, next)
        setState({ key, ...next })
      } catch {
        if (!controller.signal.aborted) setState({ key, gitInfo: null, diffSummary: null })
      }
    })()
  }, [active, cwd, key, sessionId])

  useEffect(() => {
    if (!active || !cwd) return () => { requestRef.current?.abort() }
    refresh(true)
    const onFocus = () => refresh(false)
    const onVisibility = () => { if (document.visibilityState === 'visible') refresh(false) }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisibility)
      requestRef.current?.abort()
    }
  }, [active, cwd, refresh])

  useEffect(() => {
    const wasBusy = prevBusyRef.current
    prevBusyRef.current = busy
    if (wasBusy && !busy && active && cwd) refresh(true)
  }, [active, busy, cwd, refresh])

  if (!cwd) return { gitInfo: null, diffSummary: null }
  if (state.key === key) return { gitInfo: state.gitInfo, diffSummary: state.diffSummary }
  return readCachedInspection(key, cwd) ?? { gitInfo: null, diffSummary: null }
}

function PanelEnvironmentRow({
  workspaceId, title, useWorkspaceAccess, editWorkspace, dismissOverlay, panelT, t,
}: {
  workspaceId: WorkspaceId
  title: string
  useWorkspaceAccess: UseWorkspaceAccessFn
  editWorkspace?: (workspaceId: WorkspaceId) => void
  dismissOverlay(): void
  panelT: ReturnType<typeof createSessionPanelTranslator>
  t: Translate
}) {
  const editable = useWorkspaceAccess(workspaceId, 'workspace/rename') && Boolean(editWorkspace)
  const name = workspaceDisplayTitle(title, t('sessionPanel.defaultWorkspace'))
  return (
    <div data-session-panel-row="" data-session-panel-environment="">
      <span data-row-part="body">
        <span data-row-part="icon" aria-hidden="true"><IconCubeOutlineRegular size={16} /></span>
        <span data-row-part="content">
          <Tooltip label={`${panelT('environment.label')}\n${name}`} side="left" delayMs={500}>
            <span tabIndex={0}>{name}</span>
          </Tooltip>
        </span>
      </span>
      {editable && editWorkspace && (
        <span data-row-part="menu" className="dchat-panel-env-action">
          <Tooltip label={panelT('project.edit')} side="bottom" align="end" delayMs={500} portal>
            <button
              type="button"
              aria-label={panelT('project.edit')}
              onClick={() => {
                dismissOverlay()
                editWorkspace(workspaceId)
              }}
            >
              <IconSettingsOutlineRegular size={16} />
            </button>
          </Tooltip>
        </span>
      )}
    </div>
  )
}

function PanelFolderRow({
  sessionId, workspaceId, path, home, child, otherCount, unavailable, unavailableOtherCount = 0, expanded, onPress,
  useContextMenu, renderFactorySlot, browseFiles, panelT, t,
}: {
  sessionId: string
  workspaceId?: string
  path: string
  home?: string
  child?: boolean
  otherCount?: number
  unavailable?: boolean
  unavailableOtherCount?: number
  expanded?: boolean
  onPress?: () => void
  useContextMenu: UseContextMenuFn
  renderFactorySlot?: PropsRenderFactories['renderFactorySlot']
  browseFiles?: () => void
  panelT: ReturnType<typeof createSessionPanelTranslator>
  t: Translate
}) {
  const { getTriggerProps } = useContextMenu()
  const { shown, name, parent } = folderParts(path, home)
  const target = {
    kind: workspaceEntryTarget,
    value: {
      sessionId,
      ...(workspaceId ? { workspaceId } : {}),
      absolutePath: path,
      entry: { directory: true, path: '', name },
      openIn: () => browseFiles?.(),
    },
  } as const
  const tooltipHead = panelT(
    child
      ? (unavailable ? 'folder.unavailable' : 'folder.label')
      : (unavailable ? 'project.unavailable' : 'project.label'),
  )
  const hasOthers = Boolean(otherCount && otherCount > 0)
  const attentionOthers = unavailableOtherCount > 0
  const content = (
    <>
      <span data-row-part="icon" aria-hidden="true">
        {unavailable ? <IconWarningTriangleOutlineRegular size={16} /> : <IconFolderCloseRegular size={16} />}
      </span>
      <span data-row-part="content">
        <Tooltip label={`${tooltipHead}\n${shown}`} side="left" delayMs={500}>
          <span className="dchat-panel-folder">
            <span className="dchat-panel-folder-name">{name}</span>
            {unavailable && (
              <span className="dchat-panel-folder-badge dchat-panel-folder-badge-attention" data-folder-badge="unavailable">
                {panelT('folder.unavailableTag')}
              </span>
            )}
            {hasOthers
              ? (
                <span
                  className={attentionOthers ? 'dchat-panel-folder-badge dchat-panel-folder-badge-attention' : 'dchat-panel-folder-badge'}
                  data-folder-badge="count"
                  data-attention={attentionOthers ? '' : undefined}
                >
                  +{otherCount}
                </span>
              )
              : (!unavailable && parent ? <span className="dchat-panel-folder-parent">{parent}</span> : null)}
          </span>
        </Tooltip>
      </span>
    </>
  )
  return (
    <div
      {...getTriggerProps(target, onPress ? { tabIndex: -1 } : undefined)}
      className={child ? 'dchat-panel-folder-child' : undefined}
      data-session-panel-row=""
      data-session-panel-folder={child ? '' : undefined}
      data-session-panel-project={child ? undefined : ''}
      data-unavailable={unavailable ? '' : undefined}
    >
      {onPress ? (
        <button
          type="button"
          data-row-part="body"
          aria-expanded={hasOthers ? Boolean(expanded) : undefined}
          onClick={onPress}
        >
          {content}
        </button>
      ) : (
        <span data-row-part="body">{content}</span>
      )}
      {renderFactorySlot && (
        <span data-row-part="menu">
          {renderFactorySlot('contextMenu.button', { target, label: t('sessionPanel.folderActions') })}
        </span>
      )}
    </div>
  )
}

function PanelConfigRow({
  configName, sessionConfig, openConfig, dismissOverlay, t,
}: {
  configName?: string
  sessionConfig?: SessionConfigMenuControl
  openConfig?: () => void
  dismissOverlay(): void
  t: Translate
}) {
  const [open, setOpen] = useState(false)
  const rowRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const activeLabel = configName || t('composer.sessionConfigDefault')
  if (sessionConfig) {
    const { items, footer, selectedMenuId } = buildSessionConfigMenuEntries(sessionConfig, {
      canManage: Boolean(sessionConfig.manage),
      includeCheck: false,
      t,
    })
    return (
      <div ref={rowRef} data-session-panel-row="" data-session-panel-config="" data-menu-open={open ? '' : undefined}>
        <button
          ref={buttonRef}
          type="button"
          data-row-part="body"
          aria-label={t('sessionPanel.configAria', { name: activeLabel })}
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={() => setOpen(current => !current)}
        >
          <span data-row-part="icon" aria-hidden="true"><IconSlidersTwoOutlineRegular size={16} /></span>
          <span data-row-part="content">{t('composer.sessionConfig')}</span>
        </button>
        <span data-row-part="trailing" className="dchat-panel-config-trailing">
          <span className="dchat-panel-config-value" title={activeLabel}>{activeLabel}</span>
          <IconChevronDownOutlineRegular size={12} aria-hidden="true" />
        </span>
        <Menu
          open={open}
          portal
          dense
          side="bottom"
          align="end"
          minWidthFromAnchor
          className="dchat-panel-menu-host"
          listClassName="dchat-panel-config-menu"
          anchor={null}
          anchorRef={rowRef}
          isExternalTrigger={node => Boolean(rowRef.current?.contains(node))}
          returnFocus={() => buttonRef.current}
          selectedId={selectedMenuId}
          items={items}
          footer={footer}
          onClose={() => setOpen(false)}
          onSelect={id => {
            setOpen(false)
            if (id === '__manage_configs__') {
              dismissOverlay()
              sessionConfig.manage?.()
              return
            }
            if (id.startsWith('__cfg__:')) {
              const next = id.slice('__cfg__:'.length)
              if (!sessionConfig.disabled && next !== sessionConfig.selectedId) {
                dismissOverlay()
                sessionConfig.change(next)
              }
            }
          }}
        />
      </div>
    )
  }
  if (openConfig) {
    return (
      <div data-session-panel-row="" data-session-panel-config="">
        <button
          type="button"
          data-row-part="body"
          aria-label={t('sessionPanel.openConfig')}
          onClick={() => {
            dismissOverlay()
            openConfig()
          }}
        >
          <span data-row-part="icon" aria-hidden="true"><IconSlidersTwoOutlineRegular size={16} /></span>
          <span data-row-part="content">{t('composer.sessionConfig')}</span>
        </button>
        <span data-row-part="trailing" className="dchat-panel-config-trailing">
          <span className="dchat-panel-config-value" title={activeLabel}>{activeLabel}</span>
          <IconChevronRightOutlineRegular size={14} aria-hidden="true" />
        </span>
      </div>
    )
  }
  return (
    <div data-session-panel-row="" data-session-panel-config="">
      <span data-row-part="body">
        <span data-row-part="icon" aria-hidden="true"><IconSlidersTwoOutlineRegular size={16} /></span>
        <span data-row-part="content">{t('composer.sessionConfig')}</span>
      </span>
      <span data-row-part="trailing" className="dchat-panel-config-trailing">
        <span className="dchat-panel-config-value" title={activeLabel}>{activeLabel}</span>
      </span>
    </div>
  )
}

function PanelBranchRow({
  sessionId, workspaceId, gitInfo, home, useContextMenu, renderFactorySlot, browseFiles, t,
}: {
  sessionId: string
  workspaceId?: string
  gitInfo: GitReadyInfo
  home?: string
  useContextMenu: UseContextMenuFn
  renderFactorySlot?: PropsRenderFactories['renderFactorySlot']
  browseFiles?: () => void
  t: Translate
}) {
  const { getTriggerProps } = useContextMenu()
  const nameRef = useRef<HTMLSpanElement>(null)
  const marquee = useHoverMarquee(nameRef)
  const { name, shown } = folderParts(gitInfo.root, home)
  const branchText = gitInfo.current
    || (gitInfo.commit ? `${t('sessionPanel.detached')} · ${gitInfo.commit}` : t('sessionPanel.detached'))
  const target = {
    kind: workspaceEntryTarget,
    value: {
      sessionId,
      ...(workspaceId ? { workspaceId } : {}),
      absolutePath: gitInfo.root,
      entry: { directory: true, path: '', name },
      openIn: () => browseFiles?.(),
    },
  } as const
  return (
    <div {...getTriggerProps(target)} data-session-panel-row="" data-session-panel-branch="" {...marquee}>
      <span data-row-part="body">
        <span data-row-part="icon" aria-hidden="true"><IconGitBranchOutlineRegular size={16} /></span>
        <span data-row-part="content">
          <Tooltip label={shown} side="left" delayMs={500}>
            <MarqueeText ref={nameRef} tabIndex={0}>{branchText}</MarqueeText>
          </Tooltip>
        </span>
      </span>
      {gitInfo.isWorktree && (
        <span data-row-part="trailing">
          <span className="dchat-panel-branch-note">{t('sessionPanel.worktree')}</span>
        </span>
      )}
      {renderFactorySlot && (
        <span data-row-part="menu">
          {renderFactorySlot('contextMenu.button', { target, label: t('sessionPanel.branchActions') })}
        </span>
      )}
    </div>
  )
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
  sessionId, controller, metadata, runtimeSummary, engines, openChild, openDirect, openNative,
  useContextMenu, renderFactorySlot, useWorkspaces, useWorkspaceAccess, useRemoteAccess,
  hostHome, environmentsSource, unavailableDirectoriesSource, checkFolders, editWorkspace, diffController, t,
}: {
  sessionId: string
  controller: DirectSessionPanelController
  metadata: Metadata | null
  runtimeSummary: RuntimeSummary | null
  engines: readonly CatalogEngine[]
  openChild(id: string): void
  openDirect?: (id: string) => void
  openNative?: (id: string) => void
  useContextMenu?: UseContextMenuFn
  renderFactorySlot?: PropsRenderFactories['renderFactorySlot']
  useWorkspaces?: UseWorkspacesFn
  useWorkspaceAccess?: UseWorkspaceAccessFn
  useRemoteAccess?: UseRemoteAccessFn
  hostHome?: string
  environmentsSource?: HostObservable<readonly EnvironmentView[]>
  unavailableDirectoriesSource?: HostObservable<ReadonlySet<string>>
  checkFolders?: (resources: readonly EnvironmentResource[]) => void
  editWorkspace?: (workspaceId: WorkspaceId) => void
  diffController?: Pick<WorkspaceController, 'openChanges' | 'browseFiles'>
  t: Translate
}) {
  const brandedId = useMemo(() => brandString<SessionId>(sessionId), [sessionId])
  const [foldersChosen, setFoldersChosen] = useState<boolean | null>(null)
  const [returningPeerId, setReturningPeerId] = useState<string | null>(null)
  const [peerReturnError, setPeerReturnError] = useState('')
  useEffect(() => { setPeerReturnError('') }, [sessionId])
  const resolvedContextMenu = (useContextMenu ?? noopContextMenu) as UseContextMenuFn
  const workspaceHook = useWorkspaces ?? fallbackUseWorkspaces
  const workspaceAccessHook = useWorkspaceAccess ?? fallbackUseWorkspaceAccess
  const remoteAccessHook = useRemoteAccess ?? fallbackUseRemoteAccess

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
  const dockable = useSyncExternalStore(
    controller.state.dockable.subscribe,
    () => controller.state.dockable.getSnapshot().get(brandedId) === true,
  )
  const panelActive = useSyncExternalStore(
    controller.state.visibility.subscribe,
    () => presentationOf(dockable, controller.state.visibility.getSnapshot(), brandedId) !== 'hidden',
  )
  const environments = useSyncExternalStore(
    environmentsSource?.subscribe ?? subscribeNoop,
    environmentsSource?.getSnapshot ?? readEmptyEnvironments,
  )
  const unavailableDirs = useSyncExternalStore(
    unavailableDirectoriesSource?.subscribe ?? subscribeNoop,
    unavailableDirectoriesSource?.getSnapshot ?? readEmptyUnavailableDirectories,
  )
  const matchedWorkspaceId = workspaceHook(snapshot => {
    const matched = snapshot.items.find(item => item.sessionIds.includes(brandedId))
      ?? (metadata?.cwd ? snapshot.items.find(item => sameCwd(item.path, metadata.cwd)) : undefined)
      ?? (metadata?.cwd ? snapshot.items.find(item => {
        const resources = environments.find(env => env.environmentId === item.defaultEnvironmentId)?.resources ?? []
        return resources.some(resource => sameCwd(resource.path, metadata.cwd))
      }) : undefined)
    return matched?.workspaceId
  })
  const environmentId = workspaceHook(snapshot =>
    matchedWorkspaceId ? snapshot.items.find(item => item.workspaceId === matchedWorkspaceId)?.defaultEnvironmentId : undefined,
  )
  const workspaceTitle = workspaceHook(snapshot =>
    matchedWorkspaceId ? snapshot.items.find(item => item.workspaceId === matchedWorkspaceId)?.title : undefined,
  )
  const otherFolders = useMemo(() => {
    if (!metadata?.cwd || !environmentId) return []
    const resources = environments.find(env => env.environmentId === environmentId)?.resources ?? []
    return resources.map(resource => resource.path).filter(path => !sameCwd(path, metadata.cwd))
  }, [environmentId, environments, metadata?.cwd])
  const folderResources = useMemo<readonly EnvironmentResource[]>(() => (
    metadata?.cwd
      ? [{ kind: 'dir', path: metadata.cwd }, ...otherFolders.map(path => ({ kind: 'dir' as const, path }))]
      : []
  ), [metadata?.cwd, otherFolders])
  const mayCheckFolders = remoteAccessHook('workspace/checkResources')
  useEffect(() => {
    if (!panelActive || !mayCheckFolders || !checkFolders || folderResources.length === 0) return
    const check = () => checkFolders(folderResources)
    check()
    window.addEventListener('focus', check)
    return () => window.removeEventListener('focus', check)
  }, [checkFolders, folderResources, mayCheckFolders, panelActive])
  const unavailableOtherCount = otherFolders.filter(path => unavailableDirs.has(path)).length
  const foldersExpanded = foldersChosen ?? unavailableOtherCount > 0

  const { gitInfo, diffSummary } = usePanelWorkspaceInspection({
    sessionId,
    cwd: metadata?.cwd,
    active: panelActive,
    busy: Boolean(runtimeSummary?.busy),
  })

  const watchActivityItems = useCallback((sid: SessionId) => controller.hub.hold(sid), [controller])
  const createProbeRef = useCallback(
    (sid: SessionId, probe: string) => controller.state.createProbeRef(sid, probe),
    [controller],
  )
  const closeOverlay = useCallback((sid: SessionId) => controller.state.closeOverlay(sid), [controller])
  const panelT = useMemo(() => createSessionPanelTranslator(t), [t])
  const browseFiles = useMemo(
    () => (diffController ? () => diffController.browseFiles() : undefined),
    [diffController],
  )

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
        const peersDismiss = () => sectionOwner.dismissOverlay()
        return (
          <div data-slot="">
            {matchedWorkspaceId && workspaceTitle !== undefined && (
              <PanelEnvironmentRow
                workspaceId={matchedWorkspaceId}
                title={workspaceTitle}
                useWorkspaceAccess={workspaceAccessHook}
                editWorkspace={editWorkspace}
                dismissOverlay={peersDismiss}
                panelT={panelT}
                t={t}
              />
            )}
            {metadata.cwd && (
              <>
                <PanelFolderRow
                  sessionId={sessionId}
                  path={metadata.cwd}
                  home={hostHome}
                  otherCount={otherFolders.length}
                  unavailable={unavailableDirs.has(metadata.cwd)}
                  unavailableOtherCount={unavailableOtherCount}
                  expanded={foldersExpanded}
                  onPress={otherFolders.length > 0
                    ? () => setFoldersChosen(!foldersExpanded)
                    : browseFiles ? () => { peersDismiss(); browseFiles() } : undefined}
                  useContextMenu={resolvedContextMenu}
                  renderFactorySlot={renderFactorySlot}
                  browseFiles={browseFiles}
                  panelT={panelT}
                  t={t}
                />
                {foldersExpanded && otherFolders.map(folderPath => (
                  <PanelFolderRow
                    key={folderPath}
                    sessionId={sessionId}
                    workspaceId={matchedWorkspaceId}
                    path={folderPath}
                    home={hostHome}
                    child
                    unavailable={unavailableDirs.has(folderPath)}
                    useContextMenu={resolvedContextMenu}
                    renderFactorySlot={renderFactorySlot}
                    browseFiles={browseFiles}
                    panelT={panelT}
                    t={t}
                  />
                ))}
              </>
            )}
            {gitInfo && (
              <PanelBranchRow
                sessionId={sessionId}
                workspaceId={metadata.cwd && !sameCwd(gitInfo.root, metadata.cwd) ? matchedWorkspaceId : undefined}
                gitInfo={gitInfo}
                home={hostHome}
                useContextMenu={resolvedContextMenu}
                renderFactorySlot={renderFactorySlot}
                browseFiles={browseFiles}
                t={t}
              />
            )}
            {gitInfo && diffSummary !== null && (
              <div data-session-panel-row="" data-session-panel-changes="">
                <button
                  type="button"
                  data-row-part="body"
                  aria-label={t('sessionPanel.openChanges')}
                  onClick={() => {
                    peersDismiss()
                    diffController?.openChanges()
                  }}
                >
                  <span data-row-part="icon" aria-hidden="true"><IconFilesDiffOutlineRegular size={16} /></span>
                  <span data-row-part="content">
                    {diffSummary.fileCount === 0
                      ? t('sessionPanel.localChanges')
                      : t('sessionPanel.localChangesCount', { count: diffSummary.fileCount })}
                  </span>
                </button>
                <span data-row-part="trailing">
                  <span className="dchat-panel-diff-counts">
                    <span className="dchat-panel-diff-added">+{diffSummary.additions}</span>
                    <span className="dchat-panel-diff-deleted">−{diffSummary.deletions}</span>
                  </span>
                </span>
              </div>
            )}
            {metadata.engine && (
              <div data-session-panel-row="">
                <span data-row-part="body">
                  <span data-row-part="icon"><IconInfoOutlineRegular size={16} /></span>
                  <span data-row-part="content">{engineLabel(engines, metadata.engine)}</span>
                </span>
                {metadata.accountLabel && (
                  <Tooltip label={metadata.accountLabel} side="left" delayMs={500}>
                    <span data-row-part="trailing" title={metadata.accountLabel}>{metadata.accountLabel}</span>
                  </Tooltip>
                )}
              </div>
            )}
            <PanelConfigRow
              configName={metadata.configName}
              sessionConfig={metadata.sessionConfig}
              openConfig={metadata.openConfig}
              dismissOverlay={peersDismiss}
              t={t}
            />
            {metadata.openMcp && (
              <div data-session-panel-row="">
                <button type="button" data-row-part="body" onClick={() => {
                  peersDismiss()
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
        const peers = metadata?.peers ?? []
        if (!metadata?.parentId && !metadata?.handoffFrom && peers.length === 0) {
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
            {peers.map(peer => {
              const errorDetail = peer.autoReturnError ? chatSendAutoReturnErrorText(peer.autoReturnError, t) : ''
              const dotState = peer.state === 'error' || peer.state === 'interrupted' || Boolean(peer.autoReturnError) ? 'error'
                : peer.state === 'running' ? 'ongoing'
                : peer.state === 'done' || Boolean(peer.autoReturned) ? 'done'
                : 'idle'
              const engineName = engineLabel(engines, peer.engine)
              const trailingLabel = peer.state === 'interrupted'
                ? `${engineName} · ${peer.autoReturn ? t('chatSend.peerInterruptedNoReturn') : t('chatSend.peerInterrupted')}`
                : peer.state === 'running' && peer.autoReturn && !peer.canToggleAutoReturn
                ? `${engineName} · ${t('chatSend.autoReturnBadge')}`
                : peer.state === 'done' && peer.autoReturnError
                ? `${engineName} · ${t('chatSend.autoReturnFailed')}`
                : peer.state === 'done' && peer.autoReturn
                ? `${engineName} · ${t('chatSend.autoReturnWaiting')}`
                : peer.state === 'idle' && peer.autoReturned
                ? `${engineName} · ${t('chatSend.autoReturned')}`
                : engineName
              return (
                <div key={peer.id} data-session-panel-row="" data-session-panel-peer={peer.id}>
                  <button
                    type="button"
                    data-row-part="body"
                    onClick={() => {
                      sectionOwner.dismissOverlay()
                      if (peer.engine === 'native') openNative?.(peer.targetId.slice('native:'.length))
                      else openDirect?.(peer.targetId)
                    }}
                  >
                    <span data-row-part="icon"><StateDot size={10} state={dotState} /></span>
                    <span data-row-part="content">{peer.title || peer.targetId}</span>
                  </button>
                  <span data-row-part="trailing">
                    {peer.canToggleAutoReturn && (
                      <button
                        type="button"
                        className="dchat-panel-peer-toggle"
                        data-session-panel-peer-auto-return={peer.id}
                        aria-pressed={Boolean(peer.autoReturn)}
                        title={t(peer.autoReturn ? 'chatSend.autoReturnToggleOff' : 'chatSend.autoReturnToggleOn')}
                        disabled={returningPeerId === peer.id}
                        onClick={() => {
                          setPeerReturnError('')
                          setReturningPeerId(peer.id)
                          void postChatSend({ sourceSessionId: sessionId, action: 'autoReturn', peerId: peer.id, enabled: !peer.autoReturn })
                            .catch(reason => setPeerReturnError(chatSendErrorMessage(reason, t)))
                            .finally(() => setReturningPeerId(current => current === peer.id ? null : current))
                        }}
                      >
                        {t('chatSend.autoReturnBadge')}
                      </button>
                    )}
                    {peer.canReturn && (
                      <button
                        type="button"
                        className="dchat-panel-peer-return"
                        data-session-panel-peer-return={peer.id}
                        title={t('chatSend.returnReplyTitle')}
                        disabled={Boolean(runtimeSummary?.busy) || returningPeerId === peer.id}
                        onClick={() => {
                          setPeerReturnError('')
                          setReturningPeerId(peer.id)
                          void postChatSend({ sourceSessionId: sessionId, action: 'return', peerId: peer.id })
                            .catch(reason => setPeerReturnError(chatSendErrorMessage(reason, t)))
                            .finally(() => setReturningPeerId(current => current === peer.id ? null : current))
                        }}
                      >
                        {t('chatSend.returnReply')}
                      </button>
                    )}
                    <span className={peer.autoReturnError ? 'dchat-panel-peer-status-error' : undefined}
                      title={errorDetail || undefined}>{trailingLabel}</span>
                  </span>
                </div>
              )
            })}
            {peerReturnError && <div className="dchat-error dchat-panel-peer-error" role="alert">{peerReturnError}</div>}
          </div>
        )
      }
      return <div data-slot="" />
    }
    if (name === 'conversation.session.panel.activity.item.content' && opts?.entryKey === 'jobs') {
      const tool = toolsById.get(String(owner.itemId ?? ''))
      if (!tool) return null
      const { execution, title, command, detailedCommand, summary } = describeTool(tool, t)
      const status = runningJobStatus(tool)
      const label = summary || command || title || t('permission.tool')
      return (
        <PanelJobDrawer
          command={command}
          label={label}
          detailedCommand={detailedCommand}
          execution={execution}
          running={status === 'running'}
          failed={status === 'failed'}
          t={t}
        />
      )
    }
    if (name === 'conversation.session.panel.activity.item.details' && opts?.entryKey === 'jobs') {
      const tool = toolsById.get(String(owner.itemId ?? ''))
      if (!tool) return null
      const { command, summary, title } = describeTool(tool, t)
      const label = summary || command || title || t('permission.tool')
      if (!command || command === label) return null
      return <code className="dchat-panel-job-cmd">{truncateJobCommand(command)}</code>
    }
    return opts?.fallback ?? null
  }, [
    browseFiles, diffController, diffSummary, editWorkspace, engines, foldersExpanded, gitInfo, hostHome,
    matchedWorkspaceId, metadata, openChild, openDirect, openNative, otherFolders, panelT, renderFactorySlot,
    resolvedContextMenu, peerReturnError, returningPeerId, runtimeSummary?.busy, sessionId, t, toolsById,
    unavailableDirs, unavailableOtherCount, workspaceAccessHook, workspaceTitle,
  ])

  return (
    <PanelView
      key={sessionId}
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
      useContextMenu={resolvedContextMenu as never}
      useMediaQuery={useDirectMediaQuery}
      t={panelT}
    />
  )
}
