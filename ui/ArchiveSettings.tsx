import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Button, Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import { SessionDelete } from './ActionConfirmModal.tsx'
import { archivedSessions } from './archive-settings.mts'
import { sessionAction, type SessionSummary } from './chat-api.mts'
import { engineLabel } from './engine-catalog.mts'
import type { createNavigation } from './navigation.mts'
import type { createSidebarHistory } from './sidebar-history.mts'

type Store<Snapshot> = { subscribe(listener: () => void): () => void; getSnapshot(): Snapshot }
type Props = {
  embedded?: boolean
  history: ReturnType<typeof createSidebarHistory>['archive']
  engineSource: Store<{ engines: readonly { id: string; label?: string }[] }>
  navigation?: Pick<ReturnType<typeof createNavigation>, 'forget'>
  t(key: string, values?: Record<string, string>): string
}
type ArchiveNotice = { name: string; success: boolean; key: keyof typeof archiveSettingsCopy.en }

export const archiveSettingsCopy = {
  en: {
    'archiveSettings.title': 'CLI session archive',
    'archiveSettings.note': 'Codex and Antigravity sync with their native CLI archive. Claude Code has no native archive, so archiving only hides those sessions locally in DSH without modifying local Claude CLI history.',
    'archiveSettings.convert': 'Archive in CLI',
    'archiveSettings.converted': 'Archived {name} in its CLI.',
    'archiveSettings.convertFailed': 'Could not archive {name} in its CLI.',
    'archiveSettings.loading': 'Loading archived CLI sessions…',
    'archiveSettings.empty': 'No archived CLI sessions.',
    'archiveSettings.loadFailed': 'Could not load the CLI session archive.',
    'archiveSettings.retry': 'Retry',
    'archiveSettings.restore': 'Restore',
    'archiveSettings.restoreNamed': 'Restore {name}',
    'archiveSettings.restoring': 'Restoring…',
    'archiveSettings.restored': 'Restored {name}.',
    'archiveSettings.restoreFailed': 'Could not restore {name}.',
    'archiveSettings.delete': 'Delete',
    'archiveSettings.deleteNamed': 'Delete {name}',
    'archiveSettings.deleted': 'Deleted {name}.',
    'archiveSettings.local': 'DSH local only',
    'archiveSettings.legacy': 'Old DSH archive',
    'archiveSettings.unavailable': 'Restore unavailable',
  },
  zh: {
    'archiveSettings.title': 'CLI 会话归档',
    'archiveSettings.note': 'Codex 与 Antigravity 会同步写入各自的 CLI 原生归档；Claude Code 不支持原生归档，归档仅在 DSH 本地隐藏，不会修改本机 Claude CLI 历史。',
    'archiveSettings.convert': '转为原生归档',
    'archiveSettings.converted': '已将 {name} 转为原生归档。',
    'archiveSettings.convertFailed': '无法将 {name} 转为原生归档。',
    'archiveSettings.loading': '正在加载已归档的 CLI 会话…',
    'archiveSettings.empty': '暂无已归档的 CLI 会话。',
    'archiveSettings.loadFailed': '无法加载 CLI 会话归档。',
    'archiveSettings.retry': '重试',
    'archiveSettings.restore': '恢复',
    'archiveSettings.restoreNamed': '恢复 {name}',
    'archiveSettings.restoring': '正在恢复…',
    'archiveSettings.restored': '已恢复 {name}。',
    'archiveSettings.restoreFailed': '无法恢复 {name}。',
    'archiveSettings.delete': '删除',
    'archiveSettings.deleteNamed': '删除 {name}',
    'archiveSettings.deleted': '已删除 {name}。',
    'archiveSettings.local': '仅 DSH 本地',
    'archiveSettings.legacy': '旧版 DSH 归档',
    'archiveSettings.unavailable': '无法恢复',
  },
}

export function ArchiveSettings({ embedded = false, history, engineSource, navigation, t }: Props) {
  const { byCwd, pending, error } = useSyncExternalStore(history.subscribe, history.getSnapshot)
  const { engines } = useSyncExternalStore(engineSource.subscribe, engineSource.getSnapshot)
  const rows = useMemo(() => archivedSessions(byCwd), [byCwd])
  const heading = useRef<HTMLHeadingElement>(null)
  const headingId = useId()
  const restoringId = useRef<string | null>(null)
  const [restoring, setRestoring] = useState<{ id: string; archived: boolean } | null>(null)
  const [pendingDelete, setPendingDelete] = useState<{ row: SessionSummary; name: string } | null>(null)
  const [notice, setNotice] = useState<ArchiveNotice | null>(null)
  const busy = restoring !== null || pendingDelete !== null

  useEffect(() => {
    if (!history.getSnapshot().pending) void history.refresh()
  }, [history])

  async function changeArchive(row: SessionSummary, name: string, button: HTMLButtonElement, archived: boolean) {
    if (restoringId.current !== null || pendingDelete) return
    restoringId.current = row.id
    setRestoring({ id: row.id, archived })
    setNotice(null)
    const wasFocused = document.activeElement === button
    try {
      await sessionAction(row.id, 'archive', { archived })
      if (wasFocused && (document.activeElement === button || document.activeElement === document.body)) {
        heading.current?.focus({ preventScroll: true })
      }
      setNotice({ name, success: true, key: archived ? 'archiveSettings.converted' : 'archiveSettings.restored' })
      await history.refresh()
    } catch {
      setNotice({ name, success: false, key: archived ? 'archiveSettings.convertFailed' : 'archiveSettings.restoreFailed' })
    } finally {
      restoringId.current = null
      setRestoring(null)
    }
  }

  return <section className="dchat-archive-settings" aria-labelledby={embedded ? undefined : headingId}>
    {!embedded && <h2 ref={heading} id={headingId} tabIndex={-1}>{t('archiveSettings.title')}</h2>}
    <p className="dchat-archive-note">{t('archiveSettings.note')}</p>
    {error && <div className="dchat-archive-load-error">
      <span role="alert">{t('archiveSettings.loadFailed')}</span>
      <Button variant="outline" size="sm" onClick={() => void history.refresh()}>{t('archiveSettings.retry')}</Button>
    </div>}
    {notice && <p role={notice.success ? 'status' : 'alert'}
      className={notice.success ? 'dchat-settings-notice' : 'dchat-settings-notice dchat-archive-error'}
      data-tone={notice.success ? 'info' : 'error'}>
      {t(notice.key, { name: notice.name })}
    </p>}
    {rows.length > 0 ? <ul className="dchat-archive-rows">
      {rows.map(row => {
        const engine: string = engineLabel(engines, row.engine)
        const name = row.title || row.id
        const canRestore = row.archiveMode === 'native' || row.archiveMode === 'local' || row.archiveMode === 'legacy'
        const canDelete = row.actions?.delete === true
        return <li className="dchat-archive-row" key={row.id}>
          <div className="dchat-archive-detail">
            <span className="dchat-archive-title" title={name}>{name}</span>
            <div className="dchat-archive-meta">
              <span className="dchat-archive-engine">{engine}</span>
              {row.archiveMode === 'local' && <Tag tone="neutral">{t('archiveSettings.local')}</Tag>}
              {row.archiveMode === 'legacy' && <Tag tone="neutral">{t('archiveSettings.legacy')}</Tag>}
              {row.cwd && <span className="dchat-archive-path" title={row.cwd}>{row.cwd}</span>}
            </div>
          </div>
          <div className="dchat-archive-actions">
            {row.archiveMode === 'legacy' && row.canNativeArchive && <Button variant="outline" size="sm" disabled={busy}
              onClick={event => void changeArchive(row, name, event.currentTarget, true)}>{t('archiveSettings.convert')}</Button>}
            {canRestore ? <Button variant="outline" size="sm"
              aria-label={t('archiveSettings.restoreNamed', { name })} aria-disabled={busy || undefined}
              onClick={event => void changeArchive(row, name, event.currentTarget, false)}>
              {t(restoring?.id === row.id && !restoring.archived ? 'archiveSettings.restoring' : 'archiveSettings.restore')}
            </Button> : <span className="dchat-archive-unavailable">{t('archiveSettings.unavailable')}</span>}
            {canDelete && <Button variant="outline" size="sm" className="dchat-profile-danger"
              aria-label={t('archiveSettings.deleteNamed', { name })} disabled={busy}
              onClick={() => { setNotice(null); setPendingDelete({ row, name }) }}>
              {t('archiveSettings.delete')}
            </Button>}
          </div>
        </li>
      })}
    </ul> : !error && <p role="status">{t(pending ? 'archiveSettings.loading' : 'archiveSettings.empty')}</p>}
    {pendingDelete && <SessionDelete key={pendingDelete.row.id} row={pendingDelete.row} name={pendingDelete.name}
      history={history} navigation={navigation} close={() => setPendingDelete(null)} t={t}
      onDeleted={() => setNotice({ name: pendingDelete.name, success: true, key: 'archiveSettings.deleted' })} />}
  </section>
}
