import type { sanitizeBalance } from '../server/deepseek-balance.mjs'
import type { AccountLimit } from './session-status.mts'

export const ACCOUNT_REFRESH_MS = 60_000
const INITIAL_LOAD_DELAY = 1_000
const priority = { cached: 0, background: 1, revalidate: 2, refresh: 2 }
const empty = Object.freeze({ report: null, refreshing: false, failed: false })

type UsageMode = keyof typeof priority
type AccountKey = string | null | undefined
type Balance = NonNullable<ReturnType<typeof sanitizeBalance>>
export type ResetCredit = { title?: string; description?: string; expiresAt?: number; actionId?: string }
type ResetCredits = { availableCount: number; accountLabel: string; credits?: readonly ResetCredit[]; actionId?: string }
type ResetOutcome = 'reset' | 'nothingToReset' | 'noCredit' | 'alreadyRedeemed'
export type ResetResult = ResetOutcome | 'changed' | 'uncertain'
type UsageReport = {
  status: string; limits?: readonly AccountLimit[]; observedAt?: number | null; stale?: boolean; refreshFailed?: boolean
  kind?: string; balance?: Balance; reason?: string; resetUrl?: string; resetCredits?: ResetCredits
}
type UsageLoader = (endpoint: string, mode: UsageMode, profileId?: string | null) => UsageReport | Promise<UsageReport>
type Snapshot = { report: UsageReport | null; refreshing: boolean; failed: boolean; resetting?: true }
type Pending = { mode: UsageMode; work: Promise<void> }
type Entry = { snapshot: Snapshot; listeners: Set<() => void>; lastQueryAt: number; pending?: Pending | null }
type Visibility = Pick<Document, 'hidden' | 'addEventListener' | 'removeEventListener'>

function isRecord(value: unknown): value is Record<string, unknown> {
  return (typeof value === 'object' && value !== null) || typeof value === 'function'
}

function fields(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined
}

function isIterable(value: unknown): value is Iterable<unknown> {
  return typeof value === 'string' || (isRecord(value) && Symbol.iterator in value && typeof value[Symbol.iterator] === 'function')
}

export function accountReportKey(engine?: AccountKey, profileId?: AccountKey) {
  return engine && profileId ? JSON.stringify([engine, profileId]) : undefined
}

export function usageEndpoint(target: { sessionId: string } | { engineId: string }) {
  const path = 'sessionId' in target ? `sessions/${encodeURIComponent(target.sessionId)}` : `engines/${encodeURIComponent(target.engineId)}`
  return `/api/direct-chat/${path}/usage`
}

async function fetchUsage(endpoint: string, mode: UsageMode, profileId?: string | null): Promise<UsageReport> {
  const params = new URLSearchParams()
  if (priority[mode] >= priority.refresh) params.set('refresh', '1')
  else if (mode === 'cached') params.set('cached', '1')
  if (profileId) params.set('profileId', profileId)
  const query = params.size ? '?' + params.toString() : ''
  const response = await fetch(endpoint + query, { cache: 'no-store' })
  if (!response.ok) throw new Error('Usage request failed')
  return response.json()
}

async function fetchUsageReset(endpoint: string, profileId: string, actionId: string): Promise<ResetResult> {
  const response = await fetch(endpoint + '-reset', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ profileId, actionId }),
  })
  if (response.status === 409) return 'changed'
  if (!response.ok) return 'uncertain'
  const outcome = fields(await response.json())?.outcome
  switch (outcome) {
    case 'reset': case 'nothingToReset': case 'noCredit': case 'alreadyRedeemed': return outcome
    default: return 'uncertain'
  }
}

export function accountResetUrl(report: unknown) {
  const value = fields(report)?.resetUrl
  if (typeof value !== 'string' || !value.startsWith('https://')) return
  try {
    const url = new URL(value)
    if (url.protocol === 'https:' && !url.username && !url.password) return url.href
  } catch { /* Ignore invalid capability data. */ }
}

const nonblank = (value: unknown) => typeof value === 'string' && value.trim() ? value : undefined
const timestamp = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 8.64e15 ? value : undefined

export function accountResetCredits(report: unknown) {
  const summary = fields(fields(report)?.resetCredits)
  const accountLabel = nonblank(summary?.accountLabel)
  const availableCount = summary?.availableCount
  if (!accountLabel || typeof availableCount !== 'number' || !Number.isSafeInteger(availableCount) || availableCount < 0) return
  const details: unknown = summary?.credits
  const credits: ResetCredit[] = []
  let automatic = false
  if (Array.isArray(details) && details.length > 0) {
    for (const value of details) {
      const detail = fields(value)
      if (!detail) continue
      const title = nonblank(detail.title), description = nonblank(detail.description)
      const expiresAt = timestamp(detail.expiresAt), actionId = nonblank(detail.actionId)
      credits.push({ ...(title && { title }), ...(description && { description }),
        ...(expiresAt !== undefined && { expiresAt }), ...(actionId && { actionId }) })
    }
  } else if (details === undefined) {
    const actionId = nonblank(summary?.actionId)
    if (actionId) {
      automatic = true
      credits.push({ actionId })
    }
  }
  return { accountLabel, availableCount, credits, automatic }
}

export function isResetCreditUsable(credit: ResetCredit, now = Date.now()) {
  return Boolean(credit.actionId) && (credit.expiresAt === undefined || now < credit.expiresAt)
}

export function hasAccountLimits(report: unknown): report is { status: 'available'; limits: readonly unknown[] } {
  const usage = fields(report)
  return usage?.status === 'available' && Array.isArray(usage.limits) && usage.limits.length > 0
}

export function hasAccountBalance(report: unknown): report is { kind: 'balance'; status: 'available'; balance: { available: boolean } } {
  const usage = fields(report)
  return usage?.kind === 'balance' && usage.status === 'available' && typeof fields(usage.balance)?.available === 'boolean'
}

const hasAccountReading = (report: unknown) => hasAccountLimits(report) || hasAccountBalance(report) || Boolean(accountResetCredits(report))

export function accountObservedAt(report: unknown) {
  return timestamp(fields(report)?.observedAt)
}

export function accountExpiresAt(report: unknown) {
  const observedAt = accountObservedAt(report)
  if (observedAt === undefined) return
  let expiresAt = observedAt + ACCOUNT_REFRESH_MS
  const limits = fields(report)?.limits ?? []
  if (!isIterable(limits)) throw new TypeError('Account usage limits are not iterable')
  for (const limit of limits) {
    const resetsAt = fields(limit)?.resetsAt
    if (typeof resetsAt === 'number' && Number.isSafeInteger(resetsAt) && resetsAt > observedAt) expiresAt = Math.min(expiresAt, resetsAt)
  }
  return expiresAt
}

export function accountUsageStale(report: unknown, now = Date.now()) {
  if (!hasAccountReading(report)) return false
  if (fields(report)?.stale === true) return true
  const expiresAt = accountExpiresAt(report)
  return expiresAt !== undefined && now >= expiresAt
}

export function createAccountReportStore(load: UsageLoader = fetchUsage) {
  const entries = new Map<AccountKey, Entry>()
  const getEntry = (key: AccountKey) => {
    let entry = entries.get(key)
    if (!entry) {
      entry = { snapshot: empty, listeners: new Set(), lastQueryAt: -Infinity }
      entries.set(key, entry)
    }
    return entry
  }
  const publish = (entry: Entry, snapshot: Snapshot) => {
    entry.snapshot = snapshot
    for (const listener of entry.listeners) listener()
  }
  function request(key: AccountKey, endpoint: string, mode: UsageMode, profileId?: string | null, supersede?: 'keep-reading' | 'drop-reading') {
    const entry = getEntry(key)
    if (!supersede && entry.pending && priority[entry.pending.mode] >= priority[mode]) return entry.pending.work
    const now = Date.now()
    if ((mode === 'background' || mode === 'revalidate') && now - entry.lastQueryAt < ACCOUNT_REFRESH_MS) {
      const expiresAt = mode === 'revalidate' ? accountExpiresAt(entry.snapshot.report) : undefined
      if (expiresAt === undefined || !(expiresAt > entry.lastQueryAt && expiresAt <= now)) return Promise.resolve()
    }
    if (mode !== 'cached') entry.lastQueryAt = now
    const work = Promise.resolve().then(() => load(endpoint, mode, profileId)).then(response => {
      if (entry.pending !== pending) return
      const { report: previous, failed } = entry.snapshot
      const newer = (accountObservedAt(response) ?? 0) >= (accountObservedAt(previous) ?? 0)
      const usage = fields(response)
      const refreshFailed = usage?.refreshFailed === true
      // Keep last good limits, but never carry forward one-time actions from an older report.
      const keepPrevious = usage?.kind !== 'balance' && usage?.reason !== 'noSubscriptionQuota' &&
        hasAccountLimits(previous) && (hasAccountLimits(response) ? !newer : !accountResetCredits(response))
      const resetUrl = accountResetUrl(response)
      const retained = keepPrevious && (previous.resetCredits !== undefined || previous.resetUrl !== resetUrl)
        ? { ...previous, resetCredits: undefined, resetUrl } : previous
      entry.pending = null
      publish(entry, {
        ...entry.snapshot,
        report: keepPrevious ? retained : response,
        refreshing: false,
        failed: refreshFailed || (mode !== 'cached' && keepPrevious && !hasAccountLimits(response)) ||
          (failed && (keepPrevious || (mode === 'cached' && usage?.stale === true))),
      })
    }, () => {
      if (entry.pending !== pending) return
      entry.pending = null
      publish(entry, { ...entry.snapshot, refreshing: false, failed: mode !== 'cached' || entry.snapshot.failed })
    })
    const pending: Pending = { mode, work }
    entry.pending = pending
    if (supersede === 'drop-reading') {
      // Only the new read may publish after an account action, even if an older refresh was still running.
      publish(entry, { ...empty, refreshing: true })
    } else if (mode !== 'cached') publish(entry, { ...entry.snapshot, refreshing: true })
    return work
  }

  return {
    getSnapshot: (key: AccountKey): Snapshot => entries.get(key)?.snapshot ?? empty,
    invalidate(engine: string, profileId: string) {
      const entry = entries.get(accountReportKey(engine, profileId))
      if (!entry) return
      entry.pending = null
      entry.lastQueryAt = -Infinity
      publish(entry, entry.snapshot.resetting ? { ...empty, resetting: true } : empty)
    },
    subscribe(key: AccountKey, listener: () => void) {
      if (!key) return () => {}
      const { listeners } = getEntry(key)
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    request: (key: AccountKey, endpoint: string, mode: UsageMode, profileId?: string | null) => request(key, endpoint, mode, profileId),
    refreshAfterUsagePage(key: string, endpoint: string, profileId: string) {
      if (!getEntry(key).snapshot.resetting) return request(key, endpoint, 'refresh', profileId, 'keep-reading')
    },
    async reset(engine: string, endpoint: string, profileId: string, report: UsageReport, actionId: string): Promise<ResetResult | undefined> {
      const key = accountReportKey(engine, profileId)
      if (!key) return 'changed'
      const entry = getEntry(key)
      const { snapshot } = entry
      if (snapshot.resetting) return
      if (snapshot.report !== report || snapshot.refreshing || snapshot.failed || accountUsageStale(report)) return 'changed'
      const summary = accountResetCredits(report)
      if (!summary?.availableCount || !summary.credits.some(credit => credit.actionId === actionId && isResetCreditUsable(credit))) return 'changed'
      publish(entry, { ...snapshot, resetting: true })
      try {
        return await fetchUsageReset(endpoint, profileId, actionId)
      } catch {
        return 'uncertain'
      } finally {
        void request(key, endpoint, 'refresh', profileId, 'drop-reading')
      }
    },
  }
}

export function observeUsagePageReturn(visibility: Visibility, window: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>, refresh: () => void) {
  let pending = false
  const returned = () => {
    if (!pending || visibility.hidden) return
    pending = false
    refresh()
  }
  window.addEventListener('focus', returned)
  visibility.addEventListener('visibilitychange', returned)
  return {
    opened: () => { pending = true },
    stop: () => {
      window.removeEventListener('focus', returned)
      visibility.removeEventListener('visibilitychange', returned)
    },
  }
}

export function observeAccountUsage(visibility: Visibility, mode: 'cached' | 'idle' | 'live' | 'open', request: (mode: UsageMode) => Promise<unknown>, getReport: () => unknown) {
  const open = mode === 'open'
  const poll = mode === 'live' || open
  let generation = 0
  let interval: ReturnType<typeof setInterval> | undefined
  let initialLoad: ReturnType<typeof setTimeout> | undefined
  const pause = () => {
    generation++
    clearInterval(interval)
    clearTimeout(initialLoad)
  }
  const sync = () => {
    pause()
    if (visibility.hidden) return
    if (mode === 'cached') return void request('cached')
    const current = generation
    if (open) void request('refresh')
    else void request('cached').then(() => {
      if (current !== generation || visibility.hidden) return
      const report = getReport()
      if (accountUsageStale(report)) void request('revalidate')
      else if (fields(report)?.reason !== 'noSubscriptionQuota' && !hasAccountReading(report)) initialLoad = setTimeout(() => {
        if (!visibility.hidden && !hasAccountReading(getReport())) void request('background')
      }, INITIAL_LOAD_DELAY)
    })
    if (poll) {
      interval = setInterval(() => {
        if (!visibility.hidden && fields(getReport())?.reason !== 'noSubscriptionQuota' && (open || hasAccountReading(getReport()))) void request('refresh')
      }, ACCOUNT_REFRESH_MS)
    }
  }
  visibility.addEventListener('visibilitychange', sync)
  sync()
  return () => {
    pause()
    visibility.removeEventListener('visibilitychange', sync)
  }
}
