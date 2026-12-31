import { IsolatedMcpPanel } from './IsolatedMcpPanel.tsx'
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type FormEvent } from 'react'
import {
  Button, IconCheckOutlineRegular, IconChevronDownOutlineRegular, IconChevronUpOutlineRegular,
  IconCloseOutlineRegular, IconCopyOutlineRegular, IconPlusOutlineRegular, IconRefreshOutlineRegular,
  IconSendOutlineRegular, IconStopFillRegular, MarkdownText, Modal, StateDot,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { isMcpEngine, type McpEngine } from '../shared/session-config-mcp.mjs'
import { addSessionMcpToConfig, reconnectSession, sessionAction, sessionMcp } from './chat-api.mts'
import { configError, requestConfigs } from './session-config-settings.mts'
import { canCreateRequestId, createRequestId } from './request-id.mts'
import {
  askSessionSideQuestion, cancelSideQuestion, clearSideQuestionTurns, closeSideQuestion,
  getSideQuestion, openSideQuestionPanel, setSideQuestionDraft, subscribeSideQuestion,
  toggleSideQuestionCollapsed,
} from './side-question-store.mts'
import type { Translate } from './SidebarActions.tsx'

type DialogProps = { id?: string; close(): void; t: Translate }

const SIDE_SCROLL_FOLLOW_THRESHOLD = 25

export function resolveSideQuestionScrollFollow({
  scrollTop,
  previousScrollTop,
  scrollHeight,
  clientHeight,
  following,
}: {
  scrollTop: number
  previousScrollTop: number
  scrollHeight: number
  clientHeight: number
  following: boolean
}): boolean {
  const distanceFromBottom = Math.max(0, scrollHeight - clientHeight - scrollTop)
  if (scrollTop < previousScrollTop - 0.5 && distanceFromBottom > 1) return false
  if (distanceFromBottom <= SIDE_SCROLL_FOLLOW_THRESHOLD) return true
  return following
}

export function useSideQuestion(id: string | undefined, t: Translate) {
  const subscribe = useCallback((listener: () => void) => subscribeSideQuestion(id, listener), [id])
  const getSnapshot = useCallback(() => getSideQuestion(id), [id])
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const turnsRef = useRef<HTMLDivElement>(null)
  const followingRef = useRef(true)
  const lastScrollTopRef = useRef(0)
  const programmaticTopRef = useRef<number | null>(null)
  const scrollContextRef = useRef<{ id?: string; visible: boolean; turnId?: string }>({
    id: undefined,
    visible: false,
    turnId: undefined,
  })
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const pending = Boolean(state?.turns.some(turn => turn.status === 'pending'))
  const hasSettled = Boolean(state?.turns.some(turn => turn.status !== 'pending'))
  const latestTurn = state?.turns.at(-1)
  const hasCard = Boolean(state?.open)
  const collapsed = Boolean(state?.collapsed)

  useEffect(() => () => clearTimeout(copyTimer.current), [])
  useEffect(() => { setCopiedId(null) }, [id])

  useLayoutEffect(() => {
    if (!id || !hasCard || collapsed) return
    inputRef.current?.focus({ preventScroll: true })
  }, [id, hasCard, collapsed])

  useLayoutEffect(() => {
    const visible = Boolean(hasCard && !collapsed)
    const prev = scrollContextRef.current
    const contextChanged = id !== prev.id || visible !== prev.visible || latestTurn?.id !== prev.turnId
    if (contextChanged) {
      const shouldReset = id !== prev.id || (visible && !prev.visible) || latestTurn?.id !== prev.turnId
      scrollContextRef.current = { id, visible, turnId: latestTurn?.id }
      if (shouldReset) {
        followingRef.current = true
        lastScrollTopRef.current = 0
        programmaticTopRef.current = null
      }
    }
    if (!visible || !followingRef.current) return
    const node = turnsRef.current
    if (!node) return
    const targetTop = Math.max(0, node.scrollHeight - node.clientHeight)
    if (Math.abs(node.scrollTop - targetTop) >= 0.5) {
      node.scrollTop = targetTop
      lastScrollTopRef.current = node.scrollTop
      programmaticTopRef.current = node.scrollTop
    }
  }, [id, hasCard, collapsed, state?.turns.length, latestTurn?.id, latestTurn?.text, latestTurn?.status])

  const handleTurnsScroll = () => {
    const node = turnsRef.current
    if (!node) return
    const top = node.scrollTop
    const previousTop = lastScrollTopRef.current
    lastScrollTopRef.current = top
    if (programmaticTopRef.current !== null && Math.abs(top - programmaticTopRef.current) < 1) {
      programmaticTopRef.current = null
      return
    }
    programmaticTopRef.current = null
    followingRef.current = resolveSideQuestionScrollFollow({
      scrollTop: top,
      previousScrollTop: previousTop,
      scrollHeight: node.scrollHeight,
      clientHeight: node.clientHeight,
      following: followingRef.current,
    })
  }

  useEffect(() => {
    if (!id || !hasCard) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      if (document.querySelector('[aria-modal="true"], [role="dialog"]:not(.dchat-side-card), [role="listbox"], [role="menu"]')) return
      event.preventDefault()
      if (pending) toggleSideQuestionCollapsed(id)
      else closeSideQuestion(id)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [id, hasCard, pending])

  const open = useCallback((initialDraft?: string) => {
    if (!id) return
    openSideQuestionPanel(id, initialDraft)
    requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }))
  }, [id])

  const ask = useCallback((question: string, accepted?: () => void) => {
    if (!id) return
    return askSessionSideQuestion(id, question, accepted)
  }, [id])

  const close = () => {
    if (id) closeSideQuestion(id)
  }
  const copyAnswer = (turnId: string, text: string) => {
    if (!text || !navigator.clipboard?.writeText) return
    void navigator.clipboard.writeText(text).then(() => {
      setCopiedId(turnId)
      clearTimeout(copyTimer.current)
      copyTimer.current = setTimeout(() => setCopiedId(current => current === turnId ? null : current), 1500)
    }).catch(() => {})
  }
  const submitQuickAsk = (event?: FormEvent<HTMLFormElement>) => {
    event?.preventDefault()
    if (!id || pending) return
    const question = state?.draft.trim() ?? ''
    if (!question) return
    void askSessionSideQuestion(id, question)
  }

  const closeLabel = t(pending ? 'cancel' : 'close')
  const labels = { footnotes: t('footnotes'), code: { copyLabel: t('copy'), copiedLabel: t('copied') } }
  const card = state?.open && (
    <section className="dchat-side-card" role="dialog" aria-label={t('cmd.btw')}
      data-state={pending ? 'pending' : latestTurn?.status ?? 'idle'}
      data-collapsed={state.collapsed || undefined} data-no-quote="">
      <header className="dchat-side-card-header">
        <div className="dchat-side-card-title">
          <span className="dchat-side-card-badge">{t('cmd.btw')}</span>
          {pending && <StateDot state="ongoing" size={12} />}
          <span className="dchat-side-card-question" title={state.collapsed ? latestTurn?.question : t('btw.description')}>
            {state.collapsed ? (latestTurn?.question || t('btw.description')) : t('btw.description')}
          </span>
        </div>
        <div className="dchat-side-card-actions">
          {!state.collapsed && hasSettled && (
            <Button size="sm" variant="ghost" aria-label={t('btw.clear')} title={t('btw.clear')}
              onClick={() => clearSideQuestionTurns(id)}>
              {t('btw.clear')}
            </Button>
          )}
          <Button size="sm" variant="ghost" aria-label={t(state.collapsed ? 'btw.expand' : 'btw.collapse')}
            title={t(state.collapsed ? 'btw.expand' : 'btw.collapse')}
            onClick={() => toggleSideQuestionCollapsed(id)}>
            {state.collapsed ? <IconChevronUpOutlineRegular size={14} /> : <IconChevronDownOutlineRegular size={14} />}
          </Button>
          <Button size="sm" variant="ghost" aria-label={closeLabel} title={closeLabel} onClick={close}>
            <IconCloseOutlineRegular size={14} />
          </Button>
        </div>
      </header>
      {!state.collapsed && (
        <div className="dchat-side-card-body">
          {state.turns.length > 0 && (
            <div ref={turnsRef} className="dchat-side-turns" onScroll={handleTurnsScroll}>
              {state.turns.map(turn => (
                <article key={turn.id} className="dchat-side-turn" data-status={turn.status}>
                  <div className="dchat-side-turn-head">
                    <span className="dchat-side-turn-question">{turn.question}</span>
                    <div className="dchat-side-turn-actions">
                      {turn.text && (
                        <Button size="sm" variant="ghost"
                          aria-label={t(copiedId === turn.id ? 'copied' : 'copy')}
                          title={t(copiedId === turn.id ? 'copied' : 'copy')}
                          onClick={() => copyAnswer(turn.id, turn.text)}>
                          {copiedId === turn.id ? <IconCheckOutlineRegular size={13} /> : <IconCopyOutlineRegular size={13} />}
                        </Button>
                      )}
                      {turn.status === 'error' && !pending && (
                        <Button size="sm" variant="ghost" aria-label={t('btw.retry')} title={t('btw.retry')}
                          onClick={() => { if (id) void askSessionSideQuestion(id, turn.question) }}>
                          <IconRefreshOutlineRegular size={13} />
                        </Button>
                      )}
                    </div>
                  </div>
                  {turn.text && <div className="dchat-side-answer"><MarkdownText text={turn.text} labels={labels} /></div>}
                  {turn.status === 'pending' && (
                    <p className="dchat-status dchat-side-status" role="status">
                      <StateDot state="ongoing" size={12} />
                      {t(turn.text ? 'btw.streaming' : 'btw.pending')}
                    </p>
                  )}
                  {turn.status === 'error' && (
                    <p role="alert" className="dchat-error dchat-side-error">
                      {turn.error || t('btw.failed')}
                    </p>
                  )}
                </article>
              ))}
            </div>
          )}
          <form className="dchat-side-form" onSubmit={submitQuickAsk}>
            <textarea
              ref={inputRef}
              className="dchat-side-input"
              rows={1}
              value={state.draft}
              disabled={pending}
              aria-label={t('cmd.btw')}
              placeholder={t('btw.placeholder')}
              onChange={event => setSideQuestionDraft(id, event.target.value)}
              onKeyDown={event => {
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                  event.preventDefault()
                  submitQuickAsk()
                }
              }}
            />
            {pending ? (
              <Button size="sm" type="button" variant="outline" aria-label={t('btw.stop')} title={t('btw.stop')}
                onClick={() => cancelSideQuestion(id)}>
                <IconStopFillRegular size={12} />
              </Button>
            ) : (
              <Button size="sm" type="submit" variant="primary" disabled={!state.draft.trim()}
                aria-label={t('send')} title={t('send')}>
                <IconSendOutlineRegular size={13} />
              </Button>
            )}
          </form>
        </div>
      )}
    </section>
  )
  return { open, ask, card }
}
type McpState = { loading: true } | ({ loading: false; error?: string } & Partial<Awaited<ReturnType<typeof sessionMcp>>>)

function errorMessage(error: unknown) {
  return error && typeof error === 'object' && 'message' in error && typeof error.message === 'string' ? error.message : ''
}

const engineShortLabel: Record<McpEngine, string> = { claude: 'Claude', codex: 'Codex', agy: 'AGY' }

export function McpStatusDialog({ id, close, t, onChanged }: DialogProps & {onChanged():void}) {
  const [state, setState] = useState<McpState>({ loading: true })
  const [reloadKey, setReloadKey] = useState(0)
  const [actionBusy, setActionBusy] = useState(false)
  const [actionError, setActionError] = useState('')
  const [actionNotice, setActionNotice] = useState('')
  const [needsReconnect, setNeedsReconnect] = useState(false)
  const [copiedPath, setCopiedPath] = useState(false)
  const labels = { footnotes: t('footnotes'), code: { copyLabel: t('copy'), copiedLabel: t('copied') } }
  useEffect(() => {
    if (!id) return
    const controller = new AbortController()
    sessionMcp(id,controller.signal)
      .then(data => { if (!controller.signal.aborted) setState({ loading: false, ...data }) },
        (error: unknown) => { if (!controller.signal.aborted) setState({ loading: false, error: errorMessage(error) }) })
    return () => controller.abort()
  }, [id, reloadKey])
  const summary = state.loading ? undefined : state.summary
  const hasHostList = !state.loading && !state.isolatedMcp && Boolean(summary?.hostServers)
  const hasIsolated = !state.loading && Boolean(state.isolatedMcp)
  const hasRuntime = !state.loading && state.status === 'available' && Boolean(state.text)
  const showReadOnlyLeaseNote = Boolean(summary && summary.configId !== 'default' && (
    summary.engineId === 'agy' || (summary.engineId === 'claude' && (summary.sourceKind === 'dsh' || summary.sourceKind === 'env'))
  ))
  const copyHostPath = () => {
    const path = summary?.hostConfigPath
    if (!path || !navigator.clipboard?.writeText) return
    void navigator.clipboard.writeText(path).then(() => {
      setCopiedPath(true)
      setTimeout(() => setCopiedPath(false), 1500)
    }).catch(() => {})
  }
  const runAction = async (work: () => Promise<void>, successMessage: string, markReconnect = false) => {
    if (actionBusy) return
    setActionBusy(true)
    setActionError('')
    setActionNotice('')
    try {
      await work()
      if (markReconnect) setNeedsReconnect(true)
      else setNeedsReconnect(false)
      setActionNotice(successMessage)
      setReloadKey(k => k + 1)
    } catch (error) {
      const parsed = configError(error, '')
      const translated = parsed.key ? t(`sessionConfigs.${parsed.key}`) : ''
      setActionError((translated && translated !== `sessionConfigs.${parsed.key}` ? translated : '') || errorMessage(error) || t('request.failed'))
    } finally {
      setActionBusy(false)
    }
  }
  const installMissing = (name: string, from: string) => {
    if (!summary || !isMcpEngine(summary.engineId) || !isMcpEngine(from)) return
    const to = summary.engineId
    void runAction(async () => {
      await requestConfigs({ action: 'copy-mcp', name, from, to })
      onChanged()
    }, t('composer.mcpInstalledNotice', { name, engine: engineShortLabel[to] }), true)
  }
  const addHostServerToConfig = (name: string) => {
    if (!id) return
    void runAction(async () => {
      await addSessionMcpToConfig(id, name)
      onChanged()
    }, t('composer.mcpAddedToConfigNotice', { name }), false)
  }
  const reconnect = () => {
    if (!id) return
    void runAction(async () => {
      await reconnectSession(id)
      onChanged()
    }, t('composer.mcpReconnectedNotice'), false)
  }
  const canReconnectNow = Boolean(summary?.canReconnect && (summary.hasActiveAdapter || needsReconnect))
  return <Modal open title={t('composer.mcpTitle')} closeLabel={t('close')} onClose={close}
    footer={<div className="dchat-mcp-dialog-footer">
      {canReconnectNow && <Button variant={needsReconnect ? 'primary' : 'outline'} disabled={actionBusy} onClick={reconnect}>
        {t(actionBusy ? 'composer.mcpReconnecting' : 'composer.mcpReconnectBtn')}
      </Button>}
      <Button variant={needsReconnect && canReconnectNow ? 'outline' : 'primary'} data-modal-autofocus onClick={close}>{t('close')}</Button>
    </div>}>
    {summary && <div className="dchat-mcp-meta">
      <span className="dchat-mcp-chip">
        {summary.configName ? t('composer.mcpConfigNamed', { name: summary.configName }) : t('composer.mcpConfigDefault')}
      </span>
      <span className="dchat-mcp-chip">{t('composer.mcpSource.' + summary.sourceKind)}</span>
    </div>}
    {actionError && <p className="dchat-error" role="alert">{actionError}</p>}
    {actionNotice && <p className="dchat-status" role="status">{actionNotice}</p>}
    {summary?.engineId === 'codex' && summary.configId !== 'default' && (
      <p className="dchat-profile-field-hint">{t('composer.mcpCodexSkillsNote')}</p>
    )}
    {summary?.engineId === 'claude' && summary.configId !== 'default' && (summary.sourceKind === 'default' || summary.sourceKind === 'isolated') && (
      <p className="dchat-profile-field-hint">{t('composer.mcpClaudeOauthSkillsNote')}</p>
    )}
    {showReadOnlyLeaseNote && (
      <p className="dchat-profile-field-hint">{t('composer.mcpReadOnlyLeaseNote')}</p>
    )}
    {summary?.missingServers && summary.missingServers.length > 0 && <section className="dchat-mcp-missing-list">
      <p className="dchat-profile-field-hint">{t('composer.mcpMissingSkipped', { names: summary.missingServers.join(', ') })}</p>
      {isMcpEngine(summary.engineId) && summary.copySources && Object.keys(summary.copySources).length > 0 && (
        <div className="dchat-mcp-missing-actions">
          {summary.missingServers.map(name => {
            const from = summary.copySources?.[name]
            if (!from || !isMcpEngine(from)) return null
            const toLabel = engineShortLabel[summary.engineId as McpEngine]
            return <Button key={name} size="sm" variant="outline" className="dchat-config-install-btn" disabled={actionBusy}
              title={t('composer.mcpInstallMissingTitle', { name, from: engineShortLabel[from], to: toLabel })}
              onClick={() => installMissing(name, from)}>
              {t('composer.mcpInstallMissingBtn', { name, to: toLabel })}
            </Button>
          })}
        </div>
      )}
    </section>}
    {!state.loading && state.isolatedMcpError && <p className="dchat-error" role="alert">{t('isolatedMcp.error')}</p>}
    {!state.loading && state.isolatedMcp && <IsolatedMcpPanel initial={state.isolatedMcp} t={t}
      engineId={state.isolatedMcp.engineId} profileId={state.isolatedMcp.profileId} onChanged={() => {
        setNeedsReconnect(true)
        setReloadKey(k => k + 1)
        onChanged()
      }} />}
    {hasHostList && summary?.hostServers && <section className="dchat-mcp-host-list">
      <strong>{t('composer.mcpHostTitle')}</strong>
      {summary.hostServers.length ? summary.hostServers.map(item => {
        const included = summary.selectedServers?.includes(item.name)
        return <div className="dchat-mcp-host-row" key={item.name}>
          <span>{item.name}</span>
          <span className="dchat-profile-field-hint">{item.transport}</span>
          {summary.selectedServers && <span className="dchat-mcp-chip" data-included={included || undefined}>
            {t(included ? 'composer.mcpIncluded' : 'composer.mcpExcluded')}
          </span>}
          {summary.canAddToConfig && !included && (
            <Button size="sm" variant="outline" className="dchat-config-install-btn" disabled={actionBusy || !summary.canReconnect}
              onClick={() => addHostServerToConfig(item.name)}>
              {t('composer.mcpAddToConfigBtn')}
            </Button>
          )}
        </div>
      }) : <p className="dchat-profile-field-hint">{t('composer.mcpHostEmpty')}</p>}
    </section>}
    {state.loading ? <p className="dchat-status" role="status"><StateDot state="ongoing" />{t('composer.mcpLoading')}</p>
      : state.error ? <p className="dchat-error" role="alert">{state.error}</p>
      : hasRuntime ? <div className="dchat-mcp-body">
          {(hasIsolated || hasHostList) && <strong className="dchat-mcp-section-title">{t('composer.mcpRuntimeTitle')}</strong>}
          <MarkdownText text={state.text ?? ''} labels={labels} />
        </div>
      : (!hasIsolated && !hasHostList) ? <p className="dchat-status">{t('composer.mcpUnavailable')}</p>
      : null}
    {summary?.hostConfigPath && <footer className="dchat-mcp-path-footer">
      <span className="dchat-profile-field-hint">{t('composer.mcpConfigFileHint')}</span>
      <div className="dchat-mcp-path-row">
        <code>{summary.hostConfigPath}</code>
        <Button size="sm" variant="outline" onClick={copyHostPath}>{t(copiedPath ? 'copied' : 'copy')}</Button>
      </div>
    </footer>}
  </Modal>
}

type ParallelProps = DialogProps & { ready: boolean; launched(): void }

export function ParallelTasks({ id, ready, launched, close, t }: ParallelProps) {
  const formId = useId()
  const form = useRef<HTMLFormElement>(null)
  const submitting = useRef(false)
  const nextId = useRef(2)
  const focusTask = useRef<number | null>(null)
  const lastRequest = useRef<{ key: string; requestId: string } | null>(null)
  const [items, setItems] = useState([{ id: 0, text: '' }, { id: 1, text: '' }])
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const tasks = items.map(item => item.text.trim()).filter(Boolean)
  const disabled = pending || !ready || tasks.length === 0

  useLayoutEffect(() => {
    if (focusTask.current === null) return
    form.current?.querySelector<HTMLTextAreaElement>(`[data-task-id="${focusTask.current}"]`)?.focus()
    focusTask.current = null
  }, [items.length])
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!id || disabled || submitting.current) return
    const key = JSON.stringify(tasks)
    if (lastRequest.current?.key !== key) {
      if (!canCreateRequestId()) {
        setError(t('request.randomUnavailable'))
        return
      }
      lastRequest.current = { key, requestId: createRequestId() }
    }
    submitting.current = true
    setPending(true)
    setError('')
    try {
      await sessionAction(id, 'parallel', { tasks, requestId: lastRequest.current.requestId })
      launched()
      close()
    } catch (error) {
      setError(errorMessage(error) || t('request.failed'))
    } finally {
      submitting.current = false
      setPending(false)
    }
  }
  const dismiss = () => { if (!pending) close() }

  return <Modal open onClose={dismiss} title={t('parallel.title')} closeLabel={t('close')}
    description={t('parallel.description')} className="dchat-parallel-dialog"
    contentClassName="dchat-parallel-content"
    footer={<>
      <Button size="sm" onClick={dismiss} disabled={pending}>{t('cancel')}</Button>
      <Button size="sm" variant="primary" type="submit" form={formId} disabled={disabled}>
        {t(pending ? 'parallel.starting' : 'parallel.start')}
      </Button>
    </>}>
    <form id={formId} ref={form} className="dchat-parallel-form" onSubmit={submit}>
      {items.map((item, index) => <div className="dchat-parallel-task" key={item.id}>
        <div className="dchat-parallel-task-header">
          <label htmlFor={`${formId}-task-${item.id}`} className="dchat-parallel-badge">{index + 1}</label>
          <span className="dchat-parallel-task-title">{t('parallel.task', { index: index + 1 })}</span>
          {items.length > 1 && <Button size="sm" className="dchat-parallel-remove" disabled={pending}
            aria-label={t('parallel.remove', { index: index + 1 })}
            onClick={() => {
              focusTask.current = items[index + 1]?.id ?? items[index - 1]?.id
              setItems(items.filter(task => task.id !== item.id))
            }}>
            <IconCloseOutlineRegular size={12} />
          </Button>}
        </div>
        <textarea id={`${formId}-task-${item.id}`} data-task-id={item.id} rows={2} maxLength={16000}
          data-modal-autofocus={index === 0 ? '' : undefined} value={item.text} readOnly={pending}
          onKeyDown={event => {
            if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey)) return
            if (event.nativeEvent.isComposing || event.keyCode === 229) return
            event.preventDefault()
            if (!event.repeat && !disabled && !submitting.current) form.current?.requestSubmit()
          }}
          onChange={event => setItems(items.map(task => task.id === item.id ? { ...task, text: event.target.value } : task))} />
      </div>)}
      {items.length < 4 && <Button size="sm" className="dchat-parallel-add" icon={<IconPlusOutlineRegular size={14} />}
        disabled={pending} onClick={() => {
          const task = { id: nextId.current++, text: '' }
          focusTask.current = task.id
          setItems([...items, task])
        }}>{t('parallel.add')}</Button>}
      {error && <p role="alert" className="dchat-error">{error}</p>}
      {!ready && !error && <p role="status" className="dchat-status">{t('disconnected')}</p>}
    </form>
  </Modal>
}
