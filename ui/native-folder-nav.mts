import type { SidebarRightOpenResourceOptions, SidebarRightPlacement } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-documentpreview/client'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { parseFileAddress } from '@deepseek-ai/dsh-util-workspace-path'
import { normalizeCwdKey } from '../shared/workspace-path.mjs'

type TabOptions = Pick<SidebarRightPlacement, 'paneId'>
type ResourceOptions = SidebarRightOpenResourceOptions & { line?: number }
type SidebarRight = {
  openResource?(address: string, options?: ResourceOptions): void
  openResourceIn?(sessionId: SessionId, address: string, options?: ResourceOptions): void
  openTab?(kind: string, options: TabOptions): void
  openTabIn?(sessionId: SessionId, kind: string, options: TabOptions): void
  isExpanded?(): boolean
  toggleExpanded?(): void
}
type FolderJump = {
  sidebarRight?: SidebarRight
  sessions?: { list: { getSnapshot(): { byId: Readonly<Record<string, { cwd?: string } | undefined>> } } }
}

export function parseNativeFileAddress(address: unknown) {
  if (typeof address !== 'string') return null
  const parsed = parseFileAddress(address)
  if (parsed?.scope !== 'session') return null
  return {
    sessionId: parsed.sessionId,
    path: parsed.path,
    ...(parsed.hostId ? { hostId: parsed.hostId } : {}),
  }
}

export function installNativeFolderJump({ sidebarRight, sessions }: FolderJump) {
  if (!sidebarRight) return () => {}
  if (typeof sidebarRight.openResource !== 'function' && typeof sidebarRight.openResourceIn !== 'function') return () => {}

  const hasOwnOpenResource = Object.prototype.hasOwnProperty.call(sidebarRight, 'openResource')
  const hasOwnOpenResourceIn = Object.prototype.hasOwnProperty.call(sidebarRight, 'openResourceIn')
  const origOpenResource = sidebarRight.openResource
  const origOpenResourceIn = sidebarRight.openResourceIn
  let disposed = false

  const openFilesTab = (sessionId: string, options?: ResourceOptions) => {
    const tabOptions = options?.paneId !== undefined ? { paneId: options.paneId } : {}
    if (typeof sidebarRight.openTabIn === 'function') {
      sidebarRight.openTabIn(SessionId(sessionId), 'files', tabOptions)
    } else if (typeof sidebarRight.openTab === 'function') {
      sidebarRight.openTab('files', tabOptions)
    }
    if (typeof sidebarRight.isExpanded === 'function' && !sidebarRight.isExpanded() && typeof sidebarRight.toggleExpanded === 'function') {
      sidebarRight.toggleExpanded()
    }
  }

  // DSH 0.4.0-rc.1 natively opens subdirectories in the Files tab; only workspace root links need interception.
  const intercept = (explicitSessionId: string | undefined, address: string, options: ResourceOptions | undefined, fallback: () => void) => {
    if (disposed) return fallback()
    if (options?.line !== undefined || (options?.params && 'line' in options.params && options.params.line !== undefined)) return fallback()
    const parsed = parseNativeFileAddress(address)
    if (!parsed || parsed.hostId) return fallback()
    const targetSessionId = explicitSessionId ?? parsed.sessionId
    const cwd = sessions?.list?.getSnapshot?.()?.byId?.[targetSessionId]?.cwd || ''
    const isRoot = parsed.path === '' || parsed.path === '.' || (cwd !== '' && normalizeCwdKey(parsed.path) === normalizeCwdKey(cwd))
    if (!isRoot) return fallback()
    openFilesTab(targetSessionId, options)
  }

  if (typeof origOpenResource === 'function') {
    sidebarRight.openResource = function openResourceWithFolderJump(address, options) {
      return intercept(undefined, address, options, () => origOpenResource.call(this, address, options))
    }
  }
  if (typeof origOpenResourceIn === 'function') {
    sidebarRight.openResourceIn = function openResourceInWithFolderJump(sessionId, address, options) {
      return intercept(sessionId, address, options, () => origOpenResourceIn.call(this, sessionId, address, options))
    }
  }

  const installedOpenResource = sidebarRight.openResource
  const installedOpenResourceIn = sidebarRight.openResourceIn
  return () => {
    disposed = true
    if (typeof origOpenResource === 'function' && sidebarRight.openResource === installedOpenResource) {
      if (hasOwnOpenResource) sidebarRight.openResource = origOpenResource
      else delete sidebarRight.openResource
    }
    if (typeof origOpenResourceIn === 'function' && sidebarRight.openResourceIn === installedOpenResourceIn) {
      if (hasOwnOpenResourceIn) sidebarRight.openResourceIn = origOpenResourceIn
      else delete sidebarRight.openResourceIn
    }
  }
}
