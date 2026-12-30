import { useEffect, useRef, useState } from 'react'
import { Button, IconBranchOutlineRegular, IconRefreshOutlineRegular, Modal, StateDot, Toast, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import { sessionAction, type NativePreviewMessage as Preview } from './chat-api.mts'
import type { NativeConflictInfo } from './session-events.mts'
import { toolIcons } from './TranscriptActivity.tsx'
import type { Translate } from './SidebarActions.tsx'

type SyncProps = { id: string; t: Translate; refreshHistory(): void
  summary: { nativeConflict: boolean; busy: boolean; pending: string | null; ready: boolean; readOnly?: boolean } | null }
const nativeSyncStatuses = new Set(['synced', 'current', 'busy', 'conflict', 'unavailable'])

function formatConflictText(info: NativeConflictInfo | undefined, mode: 'banner' | 'summary', t: Translate) {
  if (info?.kind === 'cli_shorter' && info.webTurns > info.cliTurns) {
    return t(mode === 'banner' ? 'nativeSync.conflictShorter' : 'nativeSync.diffSummaryShorter', {
      missing: info.webTurns - info.cliTurns,
      webTurns: info.webTurns,
      cliTurns: info.cliTurns,
    })
  }
  if (info?.kind === 'user_diverged' && info.divergedAtTurn) {
    return t(mode === 'banner' ? 'nativeSync.conflictDiverged' : 'nativeSync.diffSummaryDiverged', {
      turn: info.divergedAtTurn,
      webTurns: info.webTurns,
      cliTurns: info.cliTurns,
    })
  }
  return mode === 'banner' ? t('nativeSync.conflict') : ''
}

export function NativeSyncAction({ id, summary, refreshHistory, t }: SyncProps) {
  const [syncing, setSyncing] = useState(false)
  const [notice, setNotice] = useState<{ status: string; sequence: number } | null>(null)
  const [previewOpen, setPreviewOpen] = useState(false)
  const request = useRef(false)
  const noticeSequence = useRef(0)
  const conflict = summary?.nativeConflict || notice?.status === 'conflict'
  const busy = Boolean(summary?.busy || summary?.pending)
  const disabled = syncing || (!conflict && (!summary?.ready || busy))
  const label = t(syncing ? 'nativeSync.syncing' : conflict ? 'nativeSync.view' : busy ? 'nativeSync.busy' : 'nativeSync.action')

  const activate = async () => {
    if (disabled || request.current) return
    if (conflict) {
      setPreviewOpen(true)
      return
    }
    request.current = true
    setSyncing(true)
    setNotice(null)
    let status = 'failed'
    try {
      const result = await sessionAction(id, 'sync-native', {})
      if (nativeSyncStatuses.has(result?.status)) status = result.status
    } catch {}
    request.current = false
    setSyncing(false)
    setNotice({ status, sequence: ++noticeSequence.current })
    if (status === 'synced') void refreshHistory?.()
  }

  return <>
    <Tooltip label={label} side="bottom" align="end" portal>
      <Button className="dchat-native-sync" size="sm" aria-label={label} aria-disabled={disabled || undefined}
        data-conflict={conflict ? 'true' : undefined}
        aria-haspopup={conflict ? 'dialog' : undefined} aria-busy={syncing || undefined} onClick={activate}>
        {syncing ? <StateDot state="ongoing" /> : conflict
          ? <IconBranchOutlineRegular size={16} />
          : <IconRefreshOutlineRegular size={16} />}
      </Button>
    </Tooltip>
    {notice && <Toast key={notice.sequence} text={t(`nativeSync.${notice.status}`)}
      tone={['synced', 'current', 'adopted'].includes(notice.status) ? 'success' : undefined} onDone={() => setNotice(null)} />}
    {previewOpen && <NativeHistoryPreview id={id} busy={busy} canAdopt={!summary?.readOnly} close={() => setPreviewOpen(false)}
      onAdopted={() => {
        setPreviewOpen(false)
        setNotice({ status: 'adopted', sequence: ++noticeSequence.current })
        void refreshHistory?.()
      }} t={t} />}
  </>
}

export function NativeConflictBanner({ id, active = true, conflictInfo, busy, readOnly = false, refreshHistory, onResolved, t }: {
  id: string; active?: boolean; conflictInfo?: NativeConflictInfo; busy: boolean; readOnly?: boolean; refreshHistory(): void; onResolved?(): void; t: Translate
}) {
  const [previewOpen, setPreviewOpen] = useState(false)
  const [noticeSequence, setNoticeSequence] = useState(0)
  const [adopting, setAdopting] = useState(false)
  const [syncError, setSyncError] = useState('')
  const adoptingRef = useRef(false)
  if (!active && !previewOpen && !noticeSequence) return null

  const syncNow = async () => {
    if (adoptingRef.current || busy || readOnly) return
    adoptingRef.current = true
    setAdopting(true)
    setSyncError('')
    try {
      const result = await sessionAction(id, 'adopt-native', {})
      if (result?.status === 'adopted') {
        adoptingRef.current = false
        setAdopting(false)
        setPreviewOpen(false)
        setNoticeSequence(value => value + 1)
        onResolved?.()
        void refreshHistory?.()
        return
      }
      setSyncError(t(result?.status === 'busy'
        ? 'nativeSync.adoptBusy'
        : result?.status === 'unavailable' ? 'nativeSync.unavailable' : 'nativeSync.adoptFailed'))
    } catch (reason) {
      setSyncError(reason instanceof Error && reason.message || t('nativeSync.adoptFailed'))
    }
    adoptingRef.current = false
    setAdopting(false)
  }

  return <>
    {active && <div className="dchat-native-conflict" role="alert">
      <span className="dchat-native-conflict-text">
        <IconBranchOutlineRegular size={15} />
        <span>{formatConflictText(conflictInfo, 'banner', t)}</span>
      </span>
      <span className="dchat-native-conflict-actions">
        {readOnly ? (
          <Button size="sm" variant="outline" aria-haspopup="dialog" onClick={() => setPreviewOpen(true)}>
            {t('nativeSync.view')}
          </Button>
        ) : <>
          <Button size="sm" variant="outline" aria-haspopup="dialog" disabled={adopting} onClick={() => setPreviewOpen(true)}>
            {t('nativeSync.viewDiff')}
          </Button>
          <Button size="sm" variant="primary" disabled={adopting || busy} aria-busy={adopting || undefined}
            onClick={() => void syncNow()}>
            {t(adopting ? 'nativeSync.adopting' : 'nativeSync.syncNow')}
          </Button>
        </>}
      </span>
      {syncError && <p className="dchat-native-conflict-error" role="alert">{syncError}</p>}
    </div>}
    {noticeSequence > 0 && <Toast key={noticeSequence} text={t('nativeSync.adopted')} tone="success"
      onDone={() => setNoticeSequence(0)} />}
    {previewOpen && <NativeHistoryPreview id={id} busy={busy} conflictInfo={conflictInfo} canAdopt={!readOnly} close={() => setPreviewOpen(false)}
      onAdopted={() => {
        setPreviewOpen(false)
        setSyncError('')
        setNoticeSequence(value => value + 1)
        onResolved?.()
        void refreshHistory?.()
      }} t={t} />}
  </>
}

const PREVIEW_INITIAL_LIMIT = 60
const PREVIEW_PAGE_STEP = 100

function NativeHistoryPreview({ id, busy, conflictInfo, canAdopt = true, close, onAdopted, t }: Pick<SyncProps, 'id' | 't'> & {
  busy: boolean; conflictInfo?: NativeConflictInfo; canAdopt?: boolean; close(): void; onAdopted(): void
}) {
  const [messages, setMessages] = useState<readonly Preview[] | null>(null)
  const [serverConflict, setServerConflict] = useState<NativeConflictInfo | undefined>(undefined)
  const [startOverride, setStartOverride] = useState<number | null>(null)
  const [failed, setFailed] = useState(false)
  const [adopting, setAdopting] = useState(false)
  const [adoptError, setAdoptError] = useState('')
  const adoptingRef = useRef(false)
  useEffect(() => {
    let active = true
    setMessages(null)
    setServerConflict(undefined)
    setStartOverride(null)
    setFailed(false)
    setAdoptError('')
    sessionAction(id, 'native-preview', {}).then(result => {
      if (!active) return
      if (Array.isArray(result?.messages)) {
        setMessages(result.messages.filter(message => message?.role === 'user' || message?.role === 'assistant'))
        setServerConflict(result.conflict)
      } else {
        setFailed(true)
      }
    }, () => { if (active) setFailed(true) })
    return () => { active = false }
  }, [id])

  const dismiss = () => { if (!adoptingRef.current) close() }
  const adopt = async () => {
    if (adoptingRef.current || busy || !messages?.length) return
    adoptingRef.current = true
    setAdopting(true)
    setAdoptError('')
    try {
      const result = await sessionAction(id, 'adopt-native', {})
      if (result?.status === 'adopted') {
        adoptingRef.current = false
        setAdopting(false)
        onAdopted()
        return
      }
      setAdoptError(t(result?.status === 'busy'
        ? 'nativeSync.adoptBusy'
        : result?.status === 'unavailable' ? 'nativeSync.unavailable' : 'nativeSync.adoptFailed'))
    } catch (reason) {
      setAdoptError(reason instanceof Error && reason.message || t('nativeSync.adoptFailed'))
    }
    adoptingRef.current = false
    setAdopting(false)
  }

  const effectiveConflict = serverConflict ?? conflictInfo
  const summaryText = formatConflictText(effectiveConflict, 'summary', t)
  const anchorIndex = effectiveConflict?.divergedNativeIndex
  const hasAnchor = messages !== null && typeof anchorIndex === 'number' && anchorIndex > 0 && anchorIndex < messages.length
  const defaultStart = messages === null ? 0
    : hasAnchor ? Math.max(0, Math.min(anchorIndex - 1, messages.length - 1))
    : Math.max(0, messages.length - PREVIEW_INITIAL_LIMIT)
  const start = startOverride === null ? defaultStart : Math.max(0, Math.min(startOverride, messages?.length ?? 0))
  const loadEarlierLabel = hasAnchor
    ? t('nativeSync.previewLoadEarlierSame', { count: start })
    : t('nativeSync.previewLoadEarlier', { count: start })

  return <Modal open title={t('nativeSync.previewTitle')} description={t('nativeSync.previewDescription')}
    closeLabel={t('close')} onClose={dismiss} className="dchat-native-preview"
    footer={<>
      <Button variant="outline" data-modal-autofocus disabled={adopting} onClick={dismiss}>{t('close')}</Button>
      {canAdopt && messages && messages.length > 0 && <Button variant="primary" disabled={adopting || busy}
        aria-busy={adopting || undefined} onClick={() => void adopt()}>
        {t(adopting ? 'nativeSync.adopting' : 'nativeSync.adopt')}
      </Button>}
    </>}>
    {adoptError && <p className="dchat-error" role="alert">{adoptError}</p>}
    {summaryText && <p className="dchat-native-preview-summary" role="status">{summaryText}</p>}
    {failed ? <p className="dchat-error" role="alert">{t('nativeSync.previewFailed')}</p>
      : messages === null ? <p className="dchat-status" role="status">{t('nativeSync.previewLoading')}</p>
      : !messages.length ? <p className="dchat-status" role="status">{t('nativeSync.previewEmpty')}</p>
      : <div className="dchat-native-preview-transcript" tabIndex={0} aria-label={t('transcript')}>
        {start > 0 && <Button variant="outline" size="sm"
          onClick={() => setStartOverride(Math.max(0, start - PREVIEW_PAGE_STEP))}>
          {loadEarlierLabel}
        </Button>}
        {messages.slice(start).map((message, offset) => {
          const messageIndex = start + offset
          const diverged = hasAnchor && messageIndex === anchorIndex
          return <NativePreviewMessage key={messageIndex} message={message} diverged={diverged} t={t} />
        })}
      </div>}
  </Modal>
}

function NativePreviewMessage({ message, diverged = false, t }: { message: Preview; diverged?: boolean; t: Translate }) {
  const { text, role, thought, tools } = message
  return <article className="dchat-native-preview-message" data-diverged={diverged ? 'true' : undefined}
    aria-label={t(role === 'user' ? 'you' : 'nativeSync.assistant')}>
    <h3>
      {t(role === 'user' ? 'you' : 'nativeSync.assistant')}
      {diverged && <span className="dchat-native-preview-badge">{t('nativeSync.divergedHere')}</span>}
    </h3>
    {typeof thought === 'string' && thought && <details>
      <summary>{t('thought')}</summary>
      <p>{thought}</p>
    </details>}
    {tools && tools.length > 0 && <details>
      <summary>{t('nativeSync.tools', { count: tools.length })}</summary>
      <ul>{tools.map((tool, index) => <li key={index}>
        {t(tool?.kind && Object.hasOwn(toolIcons, tool.kind) ? `activity.${tool.kind}` : 'permission.tool')}
        {tool?.status && ['pending', 'in_progress', 'completed', 'failed'].includes(tool?.status) && ` · ${t(tool.status)}`}
      </li>)}</ul>
    </details>}
    {typeof text === 'string' && text && <p>{text}</p>}
  </article>
}
