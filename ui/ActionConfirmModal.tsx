import { useRef, useState } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import { deleteSession, type SessionSummary } from './chat-api.mts'
import type { createSidebarHistory } from './sidebar-history.mts'
import type { createNavigation } from './navigation.mts'

type Dialog = { close(): void; t(key: string, params?: Record<string, string>): string }

export function ActionConfirmModal({ title, description, confirmLabel, pendingLabel, failedLabel, actionClassName, run, close, t }: Dialog & {
  title: string; description: string; confirmLabel: string; pendingLabel: string; failedLabel: string; actionClassName?: string; run(): Promise<void>
}) {
  const running = useRef(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const dismiss = () => { if (!running.current) close() }
  const confirm = async () => {
    if (running.current) return
    running.current = true
    setPending(true)
    setError('')
    try {
      await run()
      close()
    } catch (reason) {
      setError(reason instanceof Error && reason.message || failedLabel)
      running.current = false
      setPending(false)
    }
  }
  return <Modal open title={title} description={description}
    className="dchat-sidebar-delete-dialog" contentClassName="dchat-sidebar-delete-content"
    closeLabel={t('close')} onClose={dismiss} footer={<div className="dchat-sidebar-delete-actions">
      <Button variant="outline" data-modal-autofocus disabled={pending} onClick={dismiss}>{t('cancel')}</Button>
      <Button variant="outline" className={actionClassName} disabled={pending}
        onClick={() => void confirm()}>{confirmLabel}</Button>
    </div>}>
    {pending && <div className="dchat-sidebar-delete-status" role="status">{pendingLabel}</div>}
    {error && <div className="dchat-sidebar-dialog-error" role="alert">{error}</div>}
  </Modal>
}

export function SessionDelete({ row, name, history, navigation, onDeleted, close, t }: Dialog & {
  row: SessionSummary; name: string; onDeleted(): void
  history: Pick<ReturnType<typeof createSidebarHistory>, 'remove' | 'refresh'>
  navigation?: Pick<ReturnType<typeof createNavigation>, 'forget'>
}) {
  const remove = async () => {
    const { deletedIds } = await deleteSession(row.id)
    const removed = new Set(deletedIds)
    history.remove(removed)
    navigation?.forget(removed, row)
    void history.refresh()
    onDeleted()
  }
  return <ActionConfirmModal
    title={t('sidebar.deleteTitle')}
    description={t('sidebar.deleteDescription', { name })}
    confirmLabel={t('sidebar.confirmDelete')}
    pendingLabel={t('sidebar.deleting')}
    failedLabel={t('sidebar.deleteFailed')}
    actionClassName="dchat-sidebar-delete-action"
    run={remove} close={close} t={t} />
}
