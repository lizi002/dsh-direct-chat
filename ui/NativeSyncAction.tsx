import { useEffect, useRef, useState } from 'react'
import { Button, IconBranchOutlineRegular, IconRefreshOutlineRegular, Modal, StateDot, Toast, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import { sessionAction, type NativePreviewMessage as Preview } from './chat-api.mts'
import { toolIcons } from './TranscriptActivity.tsx'
import type { Translate } from './SidebarActions.tsx'

type SyncProps = { id: string; t: Translate; refreshHistory(): void
  summary: { nativeConflict: boolean; busy: boolean; pending: string | null; ready: boolean; readOnly?: boolean } | null }
const nativeSyncStatuses = new Set(['synced', 'current', 'busy', 'conflict', 'unavailable'])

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

export function NativeConflictBanner({ id, active = true, busy, readOnly = false, refreshHistory, onResolved, t }: {
  id: string; active?: boolean; busy: boolean; readOnly?: boolean; refreshHistory(): void; onResolved?(): void; t: Translate
}) {
  const [previewOpen, setPreviewOpen] = useState(false)
  const [noticeSequence, setNoticeSequence] = useState(0)
  if (!active && !previewOpen && !noticeSequence) return null

  return <>
    {active && <div className="dchat-native-conflict" role="alert">
      <span className="dchat-native-conflict-text">
        <IconBranchOutlineRegular size={15} />
        <span>{t('nativeSync.conflict')}</span>
      </span>
      <Button size="sm" variant={readOnly ? 'outline' : 'primary'} aria-haspopup="dialog" onClick={() => setPreviewOpen(true)}>
        {t(readOnly ? 'nativeSync.view' : 'nativeSync.resolve')}
      </Button>
    </div>}
    {noticeSequence > 0 && <Toast key={noticeSequence} text={t('nativeSync.adopted')} tone="success"
      onDone={() => setNoticeSequence(0)} />}
    {previewOpen && <NativeHistoryPreview id={id} busy={busy} canAdopt={!readOnly} close={() => setPreviewOpen(false)}
      onAdopted={() => {
        setPreviewOpen(false)
        setNoticeSequence(value => value + 1)
        onResolved?.()
        void refreshHistory?.()
      }} t={t} />}
  </>
}

const PREVIEW_INITIAL_LIMIT = 60
const PREVIEW_PAGE_STEP = 100

function NativeHistoryPreview({ id, busy, canAdopt = true, close, onAdopted, t }: Pick<SyncProps, 'id' | 't'> & {
  busy: boolean; canAdopt?: boolean; close(): void; onAdopted(): void
}) {
  const [messages, setMessages] = useState<readonly Preview[] | null>(null)
  const [visibleCount, setVisibleCount] = useState(PREVIEW_INITIAL_LIMIT)
  const [failed, setFailed] = useState(false)
  const [adopting, setAdopting] = useState(false)
  const [adoptError, setAdoptError] = useState('')
  const adoptingRef = useRef(false)
  useEffect(() => {
    let active = true
    setMessages(null)
    setVisibleCount(PREVIEW_INITIAL_LIMIT)
    setFailed(false)
    setAdoptError('')
    sessionAction(id, 'native-preview', {}).then(result => {
      if (!active) return
      if (Array.isArray(result?.messages)) {
        setMessages(result.messages.filter(message => message?.role === 'user' || message?.role === 'assistant'))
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
    {failed ? <p className="dchat-error" role="alert">{t('nativeSync.previewFailed')}</p>
      : messages === null ? <p className="dchat-status" role="status">{t('nativeSync.previewLoading')}</p>
      : !messages.length ? <p className="dchat-status" role="status">{t('nativeSync.previewEmpty')}</p>
      : <div className="dchat-native-preview-transcript" tabIndex={0} aria-label={t('transcript')}>
        {messages.length > visibleCount && <Button variant="outline" size="sm"
          onClick={() => setVisibleCount(count => count + PREVIEW_PAGE_STEP)}>
          {t('nativeSync.previewLoadEarlier', { count: messages.length - visibleCount })}
        </Button>}
        {messages.slice(-visibleCount).map((message, index) => (
          <NativePreviewMessage key={messages.length - Math.min(messages.length, visibleCount) + index} message={message} t={t} />
        ))}
      </div>}
  </Modal>
}

function NativePreviewMessage({ message, t }: { message: Preview; t: Translate }) {
  const { text, role, thought, tools } = message
  return <article className="dchat-native-preview-message" aria-label={t(role === 'user' ? 'you' : 'nativeSync.assistant')}>
    <h3>{t(role === 'user' ? 'you' : 'nativeSync.assistant')}</h3>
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
