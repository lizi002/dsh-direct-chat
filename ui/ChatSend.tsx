import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { Button, IconCloseOutlineRegular, StateDot, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import { getNativeChatSend, postChatSend } from './chat-api.mts'
import {
  chatSendAutoReturnErrorText,
  chatSendErrorMessage,
  chatSendRequestedLabel,
  chatSendTarget,
  readAutoReturnPreference,
  readyChatSendBatch,
  saveAutoReturnPreference,
  type ChatSendAction,
  type ChatSendDraft,
  type ChatSendPeer,
  type ChatSendRequest,
  type ChatSendTarget,
} from './chat-send.mts'
import { engineLabel } from './engine-catalog.mts'
import { EngineLogo } from './EngineHero.tsx'
import type { Translate } from './SidebarActions.tsx'

type Controls = { sourceSessionId: string; engines: Parameters<typeof engineLabel>[0]; ready: boolean; t: Translate }

function useChatSendAction(t: Translate) {
  const submitting = useRef(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')

  const submit = async (action: ChatSendAction) => {
    if (submitting.current) return
    submitting.current = true
    setPending(true)
    setError('')
    try {
      // Leave the action locked after success until the snapshot replaces it.
      await postChatSend(action)
    } catch (reason) {
      setError(chatSendErrorMessage(reason, t))
      submitting.current = false
      setPending(false)
    }
  }
  return { pending, error, submit }
}

export function NativeChatSendApproval({requestId, liveTargets, ...controls}:Controls & {requestId:string; liveTargets?: readonly ChatSendTarget[]}) {
  const [request,setRequest] = useState<ChatSendRequest>()
  const [failed,setFailed] = useState(false)
  const {sourceSessionId,t}=controls
  useEffect(()=>{
    const controller=new AbortController()
    void getNativeChatSend(sourceSessionId,requestId,controller.signal).then(value=>{
      if (!controller.signal.aborted && value.id === requestId) setRequest(value)
    }).catch(()=>{ if (!controller.signal.aborted) setFailed(true) })
    return ()=>controller.abort()
  },[sourceSessionId,requestId])
  const merged = useMemo(() => {
    if (!request || request.id !== requestId) return undefined
    if (!liveTargets?.length) return request
    const busyById = new Map(liveTargets.map(target => [target.id, target.busy]))
    return {
      ...request,
      targets: request.targets.map(target => busyById.has(target.id) ? { ...target, busy: busyById.get(target.id)! } : target),
    }
  }, [request, requestId, liveTargets])
  if (failed) return <p role="alert" className="dchat-error">{t('request.failed')}</p>
  if (!merged) return null
  return <ChatSendApproval {...controls} request={merged} />
}

export function ChatSendRequestList({ sourceSessionId, requests, engines, ready, t }: Controls & { requests: readonly ChatSendRequest[] }) {
  const [drafts, setDrafts] = useState<Map<string, ChatSendDraft>>(() => new Map())
  const [batchPending, setBatchPending] = useState(false)
  const [batchError, setBatchError] = useState('')
  const submitting = useRef(false)

  useEffect(() => {
    setDrafts(prev => {
      if (!prev.size) return prev
      const validIds = new Set(requests.map(request => request.id))
      let changed = false
      const next = new Map(prev)
      for (const key of next.keys()) {
        if (!validIds.has(key)) {
          next.delete(key)
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [requests])

  const updateDraft = (requestId: string, patch: ChatSendDraft) => {
    setBatchError('')
    setDrafts(prev => {
      const next = new Map(prev)
      next.set(requestId, { ...prev.get(requestId), ...patch })
      return next
    })
  }

  const readyBatch = useMemo(() => readyChatSendBatch(requests, drafts), [requests, drafts])

  const sendAll = async () => {
    if (submitting.current || readyBatch.length < 2) return
    submitting.current = true
    setBatchPending(true)
    setBatchError('')
    try {
      const results = await Promise.allSettled(readyBatch.map(({ request, target, text }) => {
        const autoReturn = drafts.get(request.id)?.autoReturn ?? readAutoReturnPreference()
        return postChatSend({
          sourceSessionId,
          requestId: request.id,
          action: 'send',
          targetSessionId: target.id,
          text,
          ...(autoReturn && target.engine !== 'native' ? { autoReturn: true } : {}),
        })
      }))
      const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
      if (failed) setBatchError(chatSendErrorMessage(failed.reason, t))
    } finally {
      submitting.current = false
      setBatchPending(false)
    }
  }

  return <>
    {requests.length >= 2 && readyBatch.length >= 2 && <div className="dchat-chat-send-batch" data-chat-send="batch">
      <span className="dchat-chat-send-detail">{t('chatSend.pendingCount', { count: requests.length })}</span>
      <Button size="sm" variant="primary" data-chat-send-action="send-all" disabled={!ready || batchPending}
        onClick={() => void sendAll()}>{t('chatSend.sendAll', { count: readyBatch.length })}</Button>
    </div>}
    {batchError && <p className="dchat-error" role="alert">{batchError}</p>}
    {requests.map(request => <ChatSendApproval key={`request:${request.id}`} sourceSessionId={sourceSessionId}
      request={request} engines={engines} ready={ready && !batchPending} t={t}
      draft={drafts.get(request.id)} onDraftChange={patch => updateDraft(request.id, patch)} />)}
  </>
}

export function ChatSendApproval({
  sourceSessionId,
  request,
  engines,
  ready,
  t,
  draft,
  onDraftChange,
}: Controls & {
  request: ChatSendRequest
  draft?: ChatSendDraft
  onDraftChange?(patch: ChatSendDraft): void
}) {
  const id = useId()
  const [localText, setLocalText] = useState(request.text)
  const [localSelectedId, setLocalSelectedId] = useState('')
  const [localAutoReturn, setLocalAutoReturn] = useState(readAutoReturnPreference)
  const { pending, error, submit } = useChatSendAction(t)
  const text = draft?.text ?? localText
  const selectedId = draft?.selectedId ?? localSelectedId
  const autoReturn = draft?.autoReturn ?? localAutoReturn
  const target = chatSendTarget(request.targets, selectedId)
  const blocked = !ready || pending
  const hasCliTarget = request.targets.some(row => row.engine !== 'native')

  const setText = (next: string) => onDraftChange ? onDraftChange({ text: next }) : setLocalText(next)
  const setTarget = (targetId: string) => onDraftChange ? onDraftChange({ selectedId: targetId }) : setLocalSelectedId(targetId)
  const setAutoReturn = (next: boolean) => {
    saveAutoReturnPreference(next)
    if (onDraftChange) onDraftChange({ autoReturn: next })
    else setLocalAutoReturn(next)
  }

  return <section className="dchat-approval dchat-chat-send" data-chat-send="request" aria-labelledby={`${id}-heading`} aria-busy={pending}>
    <h3 id={`${id}-heading`}>{t('chatSend.confirmTitle')}</h3>
    <p className="dchat-chat-send-detail">{t('chatSend.requestedTarget', {
      target: chatSendRequestedLabel(request, engine => engineLabel(engines, engine)),
    })}</p>
    {request.targets.length > 0 ? <div className="dchat-review-targets dchat-chat-send-targets" role="radiogroup"
      aria-label={t('manualHandoff.targetLabel')}>
      {request.targets.map(row => {
        const checked = target?.id === row.id
        const label = engineLabel(engines, row.engine)
        return <label key={row.id} className="dchat-chat-send-target" data-selected={checked || undefined} data-busy={row.busy || undefined}>
          <input type="radio" name={`${id}-chat-send-target`} value={row.id} data-chat-send-target=""
            checked={checked} disabled={blocked || row.busy} onChange={() => setTarget(row.id)} />
          <span className="dchat-chat-send-target-body">
            <span className="dchat-chat-send-target-head">
              <EngineLogo engine={row.engine === 'native' ? null : row.engine} label={label} size={14} />
              <strong className="dchat-chat-send-target-title" title={row.title || row.id}>{row.title || row.id}</strong>
              <span className="dchat-chat-send-target-engine">{label}</span>
              {row.busy && <Tag tone="warning">{t('chatSend.busy')}</Tag>}
            </span>
            <span className="dchat-chat-send-target-meta">
              {row.cwd && <code title={row.cwd}>{row.cwd}</code>}
              <code className="dchat-chat-send-id" title={row.id}>ID: {row.id}</code>
            </span>
          </span>
        </label>
      })}
    </div> : <p className="dchat-chat-send-detail" role="status">{t('manualHandoff.noTargets')}</p>}
    <label className="dchat-review-argument">
      {t('manualHandoff.outgoing')}
      <textarea rows={3} data-chat-send-draft="" value={text} disabled={blocked} onChange={event => setText(event.target.value)} />
    </label>
    {hasCliTarget && <label className="dchat-chat-send-option" title={t('chatSend.autoReturnHint')}>
      <input type="checkbox" data-chat-send-auto-return="" checked={autoReturn}
        disabled={blocked || target?.engine === 'native'} onChange={event => setAutoReturn(event.target.checked)} />
      <span>{t('chatSend.autoReturn')}</span>
    </label>}
    {request.targets.length === 1 && request.targets[0].busy && !error && <p className="dchat-chat-send-detail" role="status">{t('manualHandoff.targetBusy')}</p>}
    {error && <p className="dchat-error" role="alert">{error}</p>}
    <div className="dchat-approval-actions">
      <Button size="sm" variant="outline" data-chat-send-action="cancel" disabled={blocked}
        onClick={() => void submit({ sourceSessionId, requestId: request.id, action: 'cancel' })}>{t('cancel')}</Button>
      <Button size="sm" variant="primary" data-chat-send-action="send" disabled={blocked || !target || !text.trim()}
        onClick={() => {
          if (!target || !text.trim()) return
          void submit({
            sourceSessionId,
            requestId: request.id,
            action: 'send',
            targetSessionId: target.id,
            text,
            ...(autoReturn && target.engine !== 'native' ? { autoReturn: true } : {}),
          })
        }}>{error ? t('manualHandoff.retry') : t('manualHandoff.confirm')}</Button>
    </div>
  </section>
}

export function ChatSendCollaborationBar({
  sourceSessionId,
  peers,
  engines,
  ready,
  sourceBusy = false,
  openDirect,
  openNative,
  t,
}: Controls & {
  peers: readonly ChatSendPeer[]
  sourceBusy?: boolean
  openDirect?(id: string): void
  openNative?(id: string): void
}) {
  const [busyPeerId, setBusyPeerId] = useState<string | null>(null)
  const [error, setError] = useState('')
  const submitting = useRef(false)

  const run = async (peerId: string, action: ChatSendAction) => {
    if (submitting.current) return
    submitting.current = true
    setBusyPeerId(peerId)
    setError('')
    try {
      await postChatSend(action)
    } catch (reason) {
      setError(chatSendErrorMessage(reason, t))
    } finally {
      submitting.current = false
      setBusyPeerId(null)
    }
  }

  return <div className="dchat-chat-send-bar-wrap">
    <div className="dchat-chat-send-bar" role="region" aria-label={t('chatSend.collaborating')}>
      <span className="dchat-chat-send-bar-label">{t('chatSend.collaborating')}</span>
      {peers.map(peer => {
        const label = engineLabel(engines, peer.engine)
        let status = ''
        let dotState: 'ongoing' | 'done' | 'error' | undefined
        let errorDetail = ''
        if (peer.state === 'running') {
          dotState = 'ongoing'
          status = peer.canToggleAutoReturn
            ? t('chatSend.peerRunning')
            : (peer.autoReturn ? `${t('chatSend.peerRunning')} · ${t('chatSend.autoReturnBadge')}` : t('chatSend.peerRunning'))
        } else if (peer.state === 'interrupted') {
          dotState = 'error'
          status = peer.autoReturn ? t('chatSend.peerInterruptedNoReturn') : t('chatSend.peerInterrupted')
        } else if (peer.state === 'done') {
          if (peer.autoReturnError) {
            dotState = 'error'
            status = t('chatSend.autoReturnFailed')
            errorDetail = chatSendAutoReturnErrorText(peer.autoReturnError, t)
          } else if (peer.autoReturn) {
            dotState = 'done'
            status = t('chatSend.autoReturnWaiting')
          } else {
            dotState = 'done'
            status = t('chatSend.peerDone')
          }
        } else if (peer.state === 'error') {
          dotState = 'error'
          status = t('chatSend.peerError')
        } else if (peer.state === 'idle' && peer.autoReturned) {
          dotState = 'done'
          status = t('chatSend.autoReturned')
        }
        const busy = busyPeerId === peer.id
        const openTarget = () => {
          if (peer.engine === 'native') openNative?.(peer.targetId.slice('native:'.length))
          else openDirect?.(peer.targetId)
        }
        return <div key={peer.id} className="dchat-chat-send-pill" data-chat-send="peer" data-peer-state={peer.state}
          data-auto-return-error={peer.autoReturnError ? 'true' : undefined}>
          <button type="button" className="dchat-chat-send-pill-main"
            title={[peer.title || peer.targetId, label, peer.cwd, errorDetail].filter(Boolean).join(' · ')}
            onClick={openTarget}>
            <EngineLogo engine={peer.engine === 'native' ? null : peer.engine} label={label} size={13} />
            <span className="dchat-chat-send-pill-title">{peer.title || peer.targetId}</span>
            {dotState && status && <span className="dchat-chat-send-pill-state">
              <StateDot size={peer.state === 'running' ? 10 : 6} state={dotState} />
              <span>{status}</span>
            </span>}
          </button>
          {peer.canToggleAutoReturn && <button type="button" className="dchat-chat-send-pill-toggle"
            data-chat-send-action="autoReturn" aria-pressed={Boolean(peer.autoReturn)}
            title={t(peer.autoReturn ? 'chatSend.autoReturnToggleOff' : 'chatSend.autoReturnToggleOn')}
            disabled={!ready || busy}
            onClick={() => void run(peer.id, { sourceSessionId, action: 'autoReturn', peerId: peer.id, enabled: !peer.autoReturn })}>
            {t('chatSend.autoReturnBadge')}
          </button>}
          {peer.canReturn && <button type="button" className="dchat-chat-send-pill-return" data-chat-send-action="return"
            title={t('chatSend.returnReplyTitle')} disabled={!ready || sourceBusy || busy}
            onClick={() => void run(peer.id, { sourceSessionId, action: 'return', peerId: peer.id })}>
            {t('chatSend.returnReply')}
          </button>}
          <button type="button" className="dchat-chat-send-pill-unlink" data-chat-send-action="revoke"
            aria-label={t('chatSend.unlink')} title={t('chatSend.unlink')} disabled={!ready || busy}
            onClick={() => void run(peer.id, { sourceSessionId, action: 'revoke', grantId: peer.id })}>
            <IconCloseOutlineRegular size={12} />
          </button>
        </div>
      })}
    </div>
    {error && <p className="dchat-error dchat-chat-send-bar-error" role="alert">{error}</p>}
  </div>
}
