import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import { Button, IconLinkOutlineRegular, IconRefreshOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import { accountReportKey, accountObservedAt, accountResetCredits, accountResetUrl, accountUsageStale, createAccountReportStore,
  hasAccountBalance, hasAccountLimits, isResetCreditUsable, observeAccountUsage, observeUsagePageReturn, usageEndpoint, type ResetResult } from './account-report.mts'
import type { EngineManagementProfile } from './engine-catalog.mts'
import { accountLimitGroups, accountRemainingPercent, type AccountLimit } from './session-status.mts'
import type { ContextReport } from '../server/session-context.mjs'
import type { sanitizeBalance } from '../server/deepseek-balance.mjs'

const accountReports = createAccountReportStore()
export const invalidateUsage = accountReports.invalidate

type Translate = (key: string, params?: Record<string, string | number>) => string
type Mode = Parameters<typeof accountReports.request>[2]
function useReportSnapshot(key: string | undefined) {
  const subscribe = useCallback((listener: () => void) => accountReports.subscribe(key, listener), [key])
  const getSnapshot = useCallback(() => accountReports.getSnapshot(key), [key])
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  return { snapshot, getSnapshot }
}

export function useAccountReport(endpoint: string | undefined, engine: string, profileId: string | undefined, mode: Parameters<typeof observeAccountUsage>[1]) {
  const key = accountReportKey(engine, profileId)
  const { snapshot, getSnapshot } = useReportSnapshot(key)
  const request = useCallback((mode: Mode) => endpoint && key ? accountReports.request(key, endpoint, mode, profileId)
    : Promise.resolve(), [key, endpoint, profileId])
  const observedAt = accountObservedAt(snapshot.report)
  const usagePage = useRef<{ key: string; endpoint: string; opened: () => void }>(null)

  useEffect(() => {
    if (!key || !endpoint || !profileId) return
    const { opened, stop } = observeUsagePageReturn(document, window, () => {
      void accountReports.refreshAfterUsagePage(key, endpoint, profileId)
    })
    usagePage.current = { key, endpoint, opened }
    return () => { stop(); usagePage.current = null }
  }, [key, endpoint, profileId])

  useEffect(() => {
    if (!key || !endpoint) return
    return observeAccountUsage(document, mode, request, () => getSnapshot().report)
  }, [key, getSnapshot, mode, request, endpoint])

  return { ...snapshot, observedAt, canRefresh: Boolean(key && endpoint), scope: JSON.stringify([key, endpoint]),
    resetCredits: accountResetCredits(snapshot.report), resetUrl: accountResetUrl(snapshot.report),
    refresh: () => { if (key && endpoint && !document.hidden) void request('refresh') },
    usagePageOpened: () => {
      const page = usagePage.current
      if (page && page.key === key && page.endpoint === endpoint) page.opened()
    },
    reset: (report: NonNullable<typeof snapshot.report>, actionId: string) => endpoint && profileId
      ? accountReports.reset(engine, endpoint, profileId, report, actionId) : Promise.resolve(undefined),
  }
}

type ProfileProps = { engine: string; profile: EngineManagementProfile; t: Translate }

export function ProfileUsageSummary({ engine, profile, t }: ProfileProps) {
  const { snapshot } = useReportSnapshot(accountReportKey(engine, profile.id))
  const { report, failed, resetting } = snapshot
  const cached = profile.usage
  if (failed || resetting || !cached || (!report && snapshot.refreshing)) return null
  const latest = report && (accountObservedAt(report) ?? 0) >= (cached.observedAt ?? 0) ? report : null
  const readings = (latest?.limits ?? cached.limits).flatMap(limit => {
    const value = accountRemainingPercent(limit.usedPercent)
    return value === undefined ? [] : [[limit.label ?? limit.poolLabel, t('status.accountRemaining', { value })].join(' ')]
  }).slice(0, 2)
  const count = latest ? latest.resetCredits?.availableCount : cached.availableCount
  if (count) readings.push(t('status.resetAvailable', { count }))
  if (latest?.balance) readings.push(...latest.balance.currencies.map(item => `${item.total} ${item.currency}`))
  const time = latest?.observedAt ?? cached.observedAt
  if (!readings.length || !time) return null
  const checked = t('status.accountObserved', { time: new Date(time).toLocaleString() })
  const stale = latest ? accountUsageStale(latest) : accountUsageStale({ ...cached, status:'available' })
  if (stale) readings.push(checked)
  return <span className="dchat-quota-meta dchat-profile-readings" title={checked}>
    {readings.map((reading, index) => <span key={index}>{reading}</span>)}
  </span>
}

export function ProfileUsagePanel({ engine, profile, t }: ProfileProps) {
  const account = useAccountReport(usageEndpoint({engineId: engine}), engine, profile.id, 'open')
  return <div className="dchat-profile-usage" role="region" aria-label={t(profile.usage?.kind === 'balance' ? 'status.accountBalance' : 'status.account')}>
    <AccountReport account={account} t={t} />
  </div>
}

export function useContextReport(sessionId: string | undefined, open: boolean) {
  const [report, setReport] = useState<{ key: string; data: ContextReport } | null>(null)
  const key = open && sessionId ? sessionId : null
  useEffect(() => {
    setReport(null)
    if (!key) return
    const controller = new AbortController()
    fetch('/api/direct-chat/sessions/' + encodeURIComponent(key) + '/context', { signal: controller.signal })
      .then((response): Promise<ContextReport> => {
        if (!response.ok) throw new Error()
        return response.json()
      })
      .then(data => { if (!controller.signal.aborted) setReport({ key, data }) })
      .catch(() => { if (!controller.signal.aborted) setReport({ key, data: { categories: [] } }) })
    return () => controller.abort()
  }, [key])
  return key && report?.key === key ? report.data : null
}

function formatResetTime(resetsAt: number | undefined, t: Translate) {
  if (resetsAt === undefined || !Number.isFinite(resetsAt)) return null
  const date = new Date(resetsAt)
  const diffMs = resetsAt - Date.now()
  const timeStr = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  if (diffMs > 0) {
    const totalMinutes = Math.max(1, Math.round(diffMs / 60_000))
    if (totalMinutes < 60) {
      return { text: t('status.accountResetInMinutes', { minutes: totalMinutes, time: timeStr }), full: date.toLocaleString() }
    }
    const hours = Math.floor(totalMinutes / 60)
    const minutes = totalMinutes % 60
    if (hours < 24) {
      return {
        text: t('status.accountResetInHours', { hours, minutes, time: timeStr }),
        full: date.toLocaleString(),
      }
    }
    const days = Math.floor(hours / 24)
    const remHours = hours % 24
    const dateStr = date.toLocaleDateString([], { month: 'short', day: 'numeric' })
    return {
      text: t('status.accountResetInDays', { days, hours: remHours, time: `${dateStr} ${timeStr}` }),
      full: date.toLocaleString(),
    }
  }
  return { text: t('status.accountReset', { time: date.toLocaleString() }), full: date.toLocaleString() }
}

export function AccountReport({ account, t }: { account: ReturnType<typeof useAccountReport>; t: Translate }) {
  const { report, refreshing, resetting, failed, observedAt, canRefresh, refresh, resetCredits, resetUrl, usagePageOpened } = account
  const date = observedAt === undefined ? undefined : new Date(observedAt)
  const hasLimits = hasAccountLimits(report)
  const hasBalance = hasAccountBalance(report)
  const isBalance = report?.kind === 'balance'
  const hasReading = hasLimits || hasBalance || Boolean(resetCredits)
  let status
  if (refreshing) status = 'status.accountRefreshing'
  else if (failed) status = hasReading ? 'status.accountShowingOld' : isBalance ? 'status.balanceFailed' : 'status.accountFailed'
  else if (report?.reason === 'noSubscriptionQuota') status = 'status.noSubscriptionQuota'
  else if (!hasReading) status = !report ? 'status.accountLoading' : isBalance ? 'status.balanceUnavailable' : 'status.accountUnavailable'
  return <>
    <div className="dchat-quota-observation">
      {date && <time className="dchat-quota-meta" dateTime={date.toISOString()}>
        {t('status.accountObserved', { time: date.toLocaleString() })}
      </time>}
      <Tooltip label={t(refreshing ? 'status.accountRefreshing' : 'status.accountRefresh')} side="bottom">
        <Button size="sm" className="dchat-quota-refresh" aria-label={t('status.accountRefresh')}
          aria-disabled={!canRefresh || refreshing || Boolean(resetting)} onClick={() => { if (canRefresh && !refreshing && !resetting) refresh() }}>
          <IconRefreshOutlineRegular size={15} aria-hidden="true" />
        </Button>
      </Tooltip>
    </div>
    {status && <p className="dchat-quota-status" role="status">{t(status)}</p>}
    {hasBalance && <AccountBalance balance={report.balance} t={t} />}
    {hasLimits && <AccountLimits limits={report.limits} t={t} />}
    <ResetCreditControls key={account.scope} account={account} t={t} />
    {resetUrl && <a className="dchat-quota-usage-link" href={resetUrl} target="_blank" rel="noopener noreferrer"
      onClick={usagePageOpened} onAuxClick={event => { if (event.button === 1) usagePageOpened() }}>
      <IconLinkOutlineRegular size={15} aria-hidden="true" />{t('status.accountOfficialUsage')}
    </a>}
  </>
}

function ResetCreditControls({ account, t }: { account: ReturnType<typeof useAccountReport>; t: Translate }) {
  const { report, resetCredits: summary, resetting, refreshing, failed, canRefresh, reset } = account
  const entry = useRef<HTMLButtonElement>(null)
  const id = useId()
  const [draft, setDraft] = useState<{ report: NonNullable<typeof report>; actionId?: string } | null>(null)
  const [result, setResult] = useState<ResetResult>()
  useEffect(() => {
    setDraft(current => current?.report === report ? current : null)
  }, [report])
  const current = draft?.report === report ? draft : null
  const stale = accountUsageStale(report)
  const blocked = !canRefresh || resetting || refreshing || failed || stale
  const options = summary?.availableCount ? summary.credits.filter(credit => isResetCreditUsable(credit)) : []
  const selected = current?.actionId && options.some(credit => credit.actionId === current.actionId)
  const cancel = () => {
    setDraft(null)
    entry.current?.focus({ preventScroll: true })
  }
  if (!summary && !resetting && !result) return null

  return <div className="dchat-quota-reset">
    {summary && <>
      <div className="dchat-quota-reset-heading">
        <div className="dchat-quota-reset-account">
          <strong className="dchat-quota-name">{t('status.resetAccount', { account: summary.accountLabel })}</strong>
          <span className="dchat-quota-meta">{t('status.resetAvailable', { count: summary.availableCount })}</span>
        </div>
        {options.length > 0 && <Button ref={entry} variant="outline" size="sm" type="button"
          aria-expanded={Boolean(current)} aria-controls={current ? id : undefined} disabled={Boolean(blocked)}
          onClick={() => {
            if (current) return cancel()
            if (!report) return
            setResult(undefined)
            setDraft({ report, actionId: options.length === 1 ? options[0]?.actionId : undefined })
          }}>{t('status.resetUse')}</Button>}
      </div>
      {(current || options.length === 0) && summary.credits.length > 0 && <div id={id} className="dchat-quota-reset-detail">
        <fieldset disabled={Boolean(blocked)}>
          {summary.credits.length > 1 && <legend className="dchat-quota-meta">{t('status.resetCards')}</legend>}
          {summary.credits.map((credit, index) => {
            const expiresAt = credit.expiresAt === undefined ? undefined : new Date(credit.expiresAt)
            const Row = current ? 'label' : 'div'
            return <Row key={index} className="dchat-quota-reset-option">
              {current && summary.credits.length > 1 && <input type="radio" name={id} disabled={!summary.availableCount || !isResetCreditUsable(credit)}
                checked={Boolean(current.actionId && current.actionId === credit.actionId)}
                onChange={() => setDraft({ ...current, actionId: credit.actionId })} />}
              <span>
                <strong className="dchat-quota-name">{credit.title ?? (summary.automatic ? t('status.resetAutomatic') : t('status.resetCard', { number: index + 1 }))}</strong>
                {credit.description && <span>{credit.description}</span>}
                {expiresAt && <time className="dchat-quota-meta" dateTime={expiresAt.toISOString()}>
                  {t('status.resetExpires', { time: expiresAt.toLocaleString() })}
                </time>}
              </span>
            </Row>
          })}
        </fieldset>
        {current && <>
          <p className="dchat-quota-meta">{t('status.resetConfirmHint')}</p>
          <div className="dchat-quota-reset-actions">
            <Button type="button" size="sm" variant="outline" onClick={cancel}>{t('cancel')}</Button>
            <Button type="button" size="sm" variant="primary" disabled={Boolean(blocked) || !selected} onClick={() => {
              if (blocked || !selected || !current.actionId) return
              setDraft(null)
              void reset(current.report, current.actionId).then(setResult)
            }}>{t('status.resetConfirm')}</Button>
          </div>
        </>}
      </div>}
    </>}
    {(resetting || result) && <p className="dchat-quota-status" role="status">
      {t(resetting ? 'status.resetSubmitting' : `status.resetResult.${result}`)}
    </p>}
  </div>
}

function AccountBalance({ balance, t }: { balance: NonNullable<ReturnType<typeof sanitizeBalance>>; t: Translate }) {
  return <>
    {!balance.available && <p className="dchat-quota-status" role="status">{t('status.balanceApiUnavailable')}</p>}
    <div className="dchat-quota-list">
      {balance.currencies.map(({ currency, total, granted, toppedUp }) => <div className="dchat-quota-item" key={currency}>
        <div className="dchat-quota-header">
          <span className="dchat-quota-name">{t('status.balanceTotal')}</span>
          <strong className="dchat-balance-amount">{total} {currency}</strong>
        </div>
        {granted !== undefined && <div className="dchat-quota-header">
          <span>{t('status.balanceGranted')}</span><span className="dchat-balance-amount">{granted} {currency}</span>
        </div>}
        {toppedUp !== undefined && <div className="dchat-quota-header">
          <span>{t('status.balanceToppedUp')}</span><span className="dchat-balance-amount">{toppedUp} {currency}</span>
        </div>}
      </div>)}
    </div>
  </>
}

function AccountLimits({ limits, t }: { limits: readonly AccountLimit[]; t: Translate }) {
  const groups = accountLimitGroups(limits)
  return <div className="dchat-quota-list">
    {groups.map(group => <div className="dchat-quota-item" key={group.key}>
      <div className="dchat-quota-title">
        <span className="dchat-quota-name">{group.name}</span>
      </div>
      <div className="dchat-quota-windows">
        {group.windows.map((limit, index) => {
          const remaining = accountRemainingPercent(limit.usedPercent)
          const tone = remaining === undefined ? 'normal' : remaining <= 10 ? 'critical' : remaining <= 25 ? 'warning' : 'normal'
          const reset = formatResetTime(limit.resetsAt, t)
          return <div className="dchat-quota-window" key={index} data-tone={tone}>
            <div className="dchat-quota-header">
              <span className="dchat-quota-window-label">
                {limit.windowLabel && <span className="dchat-quota-badge">{limit.windowLabel}</span>}
                {reset && <span className="dchat-quota-meta" title={reset.full}>{reset.text}</span>}
              </span>
              {remaining !== undefined && <span className="dchat-quota-percent">
                {t('status.accountRemaining', { value: remaining })}
              </span>}
            </div>
            {remaining !== undefined && <meter className="dchat-quota-bar" min={0} max={100} value={remaining}
              aria-label={[group.name, limit.windowLabel].filter(Boolean).join(' · ')}
              aria-valuetext={t('status.accountRemaining', { value: remaining })} />}
          </div>
        })}
      </div>
    </div>)}
  </div>
}
