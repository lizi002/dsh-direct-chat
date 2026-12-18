import assert from 'node:assert/strict'
import { test } from 'node:test'
import { accountReportKey, accountResetCredits, accountResetUrl, ACCOUNT_REFRESH_MS, accountUsageStale, createAccountReportStore, hasAccountBalance, hasAccountLimits, observeAccountUsage, observeUsagePageReturn, usageEndpoint } from './account-report.mts'

type RequestMode = Parameters<ReturnType<typeof createAccountReportStore>['request']>[2]
type LoadCall = [session: string, mode: RequestMode]

const reading = (usedPercent: number, observedAt: number, state: { stale?: boolean; refreshFailed?: boolean } = {}) => ({
  status: 'available', limits: [{ label: '5h', usedPercent }], observedAt, ...state,
})

function firstLimitPercentage(report: unknown) {
  assert.ok(hasAccountLimits(report))
  const limit = report.limits[0]
  assert.ok(typeof limit === 'object' && limit !== null && 'usedPercent' in limit)
  return limit.usedPercent
}

test('engine cache serves another session immediately and deduplicates concurrent refreshes', async () => {
  const fresh = Promise.withResolvers<ReturnType<typeof reading>>()
  const cached = reading(31, 100)
  const updated = reading(58, 200)
  const calls: LoadCall[] = []
  const store = createAccountReportStore((session, mode) => {
    calls.push([session, mode])
    return mode === 'cached' ? cached : fresh.promise
  })
  await store.request('agy', 'session-a', 'cached')
  assert.equal(store.getSnapshot('agy').report, cached)
  assert.equal(store.getSnapshot('codex').report, null)
  const update = store.request('agy', 'session-b', 'refresh')
  assert.equal(update, store.request('agy', 'session-c', 'refresh'))
  assert.deepEqual(store.getSnapshot('agy'), { report: cached, refreshing: true, failed: false })
  fresh.resolve(updated)
  await update
  assert.deepEqual(calls, [['session-a', 'cached'], ['session-b', 'refresh']])
  assert.deepEqual(store.getSnapshot('agy'), { report: updated, refreshing: false, failed: false })
})

test('switching a session account isolates pending usage and passes the expected profile', async () => {
  const previous = Promise.withResolvers<ReturnType<typeof reading>>()
  const store = createAccountReportStore((session, mode, profile) => profile === 'work' ? reading(12, 20) : previous.promise)
  const personal = accountReportKey('agy', 'default')
  const work = accountReportKey('agy', 'work')
  const pending = store.request(personal, 'session', 'refresh', 'default')
  await store.request(work, 'session', 'refresh', 'work')
  previous.resolve(reading(75, 30))
  await pending
  assert.equal(firstLimitPercentage(store.getSnapshot(work).report), 12)
  assert.equal(firstLimitPercentage(store.getSnapshot(personal).report), 75)
  assert.equal(accountReportKey('agy', undefined), undefined)
})

test('official balance preserves zero and clears the old credential reading on a cache miss', async () => {
  const observedAt = Date.now()
  const oldBalance = { kind: 'balance', status: 'available', observedAt, limits: [],
    balance: { available: true, currencies: [{ currency: 'CNY', total: '12.00' }] } }
  const empty = { kind: 'balance', status: 'unavailable', observedAt: null, limits: [] }
  const zero = { ...oldBalance, observedAt: observedAt + 1,
    balance: { available: false, currencies: [{ currency: 'CNY', total: '0.00' }] } }
  const responses = [oldBalance, empty, zero]
  const store = createAccountReportStore(() => responses.shift() ?? assert.fail('unexpected usage request'))
  const key = accountReportKey('agy', 'dsh:deepseek-official')
  await store.request(key, 'first-session', 'refresh')
  assert.equal(hasAccountBalance(store.getSnapshot(key).report), true)
  await store.request(key, 'second-session', 'cached')
  assert.deepEqual(store.getSnapshot(key).report, empty)
  await store.request(key, 'second-session', 'refresh')
  const report = store.getSnapshot(key).report
  assert.deepEqual(report, zero)
  assert.equal(hasAccountBalance(report), true)
  assert.ok(typeof report === 'object' && report !== null && 'observedAt' in report && typeof report.observedAt === 'number')
  assert.equal(accountUsageStale(report, report.observedAt + ACCOUNT_REFRESH_MS), true)
})

test('a slow cache read cannot replace a new report and a failed refresh keeps the last observation', async () => {
  const cacheRead = Promise.withResolvers<ReturnType<typeof reading>>()
  const initial = reading(41, 200)
  let result = initial
  const store = createAccountReportStore((_, mode) => mode === 'cached' ? cacheRead.promise : result)
  const old = store.request('claude', 'a', 'cached')
  await store.request('claude', 'b', 'refresh')
  cacheRead.resolve(reading(30, 100))
  await old
  assert.equal(store.getSnapshot('claude').report, initial)

  const failure = reading(41, 200, { stale: true, refreshFailed: true })
  result = failure
  await store.request('claude', 'b', 'refresh')
  assert.deepEqual(store.getSnapshot('claude'), { report: failure, refreshing: false, failed: true })

  const disconnected = createAccountReportStore((_, mode) => {
    if (mode === 'refresh') throw new Error('offline')
    return initial
  })
  await disconnected.request('claude', 'a', 'cached')
  await disconnected.request('claude', 'b', 'refresh')
  assert.deepEqual(disconnected.getSnapshot('claude'), { report: initial, refreshing: false, failed: true })
})

test('opening an account uses the correct cached, background and forced usage requests', async ({ mock }) => {
  const fetchStub = mock.method(globalThis, 'fetch', async (..._args: Parameters<typeof fetch>) => new Response('{}'))
  const store = createAccountReportStore()
  const path = usageEndpoint({sessionId:'session/a'})
  await store.request('agy', path, 'cached')
  await store.request('agy', path, 'background')
  await store.request('agy', usageEndpoint({sessionId:'session/b'}), 'background')
  await store.request('agy', path, 'refresh')
  await store.request('agy', usageEndpoint({engineId:'agy'}), 'refresh', 'work:one')
  assert.deepEqual(fetchStub.mock.calls.map(call => call.arguments[0]), [
    '/api/direct-chat/sessions/session%2Fa/usage?cached=1',
    '/api/direct-chat/sessions/session%2Fa/usage',
    '/api/direct-chat/sessions/session%2Fa/usage?refresh=1',
    '/api/direct-chat/engines/agy/usage?refresh=1&profileId=work%3Aone',
  ])
})

test('cold transcripts never start a quota probe on a cache miss or stale reading', async ({mock}) => {
  mock.timers.enable({apis:['setTimeout','setInterval']})
  const visibility = Object.assign(new EventTarget(), {hidden:false})
  const calls: RequestMode[] = []
  const stop = observeAccountUsage(visibility, 'cached', async mode => { calls.push(mode) }, () => calls.length === 1 ? null : reading(42,1))
  for (let i=0;i<2;i++) {
    await Promise.resolve()
    mock.timers.tick(ACCOUNT_REFRESH_MS*2)
    if (!i) visibility.dispatchEvent(new Event('visibilitychange'))
  }
  stop()
  assert.deepEqual(calls,['cached','cached'])
})

test('visibility pauses both deferred cache misses and periodic refreshes', async ({ mock }) => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const visibility = Object.assign(new EventTarget(), { hidden: false })
  const toggleVisibility = (hidden: boolean) => {
    visibility.hidden = hidden
    visibility.dispatchEvent(new Event('visibilitychange'))
  }
  const calls: RequestMode[] = []
  const request = async (mode: RequestMode) => { calls.push(mode) }
  let report: ReturnType<typeof reading> | null = null
  const stopClosed = observeAccountUsage(visibility, 'live', request, () => report)
  await Promise.resolve()
  mock.timers.tick(999)
  assert.deepEqual(calls, ['cached'])
  toggleVisibility(true)
  mock.timers.tick(ACCOUNT_REFRESH_MS)
  assert.deepEqual(calls, ['cached'])
  toggleVisibility(false)
  await Promise.resolve()
  mock.timers.tick(1000)
  assert.deepEqual(calls, ['cached', 'cached', 'background'])
  report = reading(41, Date.now())
  mock.timers.tick(ACCOUNT_REFRESH_MS)
  assert.deepEqual(calls, ['cached', 'cached', 'background', 'refresh'])
  stopClosed()

  const stopOpen = observeAccountUsage(visibility, 'open', request, () => report)
  assert.equal(calls.at(-1), 'refresh')
  assert.equal(calls.length, 5)
  mock.timers.tick(ACCOUNT_REFRESH_MS)
  assert.equal(calls.length, 6)
  toggleVisibility(true)
  mock.timers.tick(ACCOUNT_REFRESH_MS * 2)
  assert.equal(calls.length, 6)
  toggleVisibility(false)
  assert.equal(calls.length, 7)
  stopOpen()
  mock.timers.tick(ACCOUNT_REFRESH_MS)
  assert.equal(calls.length, 7)
})

test('visible cache revalidation checks both observation age and window rollover', async () => {
  const observedAt = Date.now() - 10_000
  const fresh = reading(50, observedAt)
  const expired = { ...fresh, limits: [{ label: '5h', usedPercent: 50, resetsAt: observedAt + 1 }] }
  assert.equal(accountUsageStale(fresh, observedAt + ACCOUNT_REFRESH_MS - 1), false)
  assert.equal(accountUsageStale(fresh, observedAt + ACCOUNT_REFRESH_MS), true)
  assert.equal(accountUsageStale(expired), true)
  const calls: RequestMode[] = []
  const visibility = Object.assign(new EventTarget(), { hidden: false })
  const stop = observeAccountUsage(visibility, 'live', async mode => { calls.push(mode) }, () => expired)
  try {
    await Promise.resolve()
    assert.deepEqual(calls, ['cached', 'revalidate'])
  } finally { stop() }
})

test('the first request after a window rollover can refresh within the per-engine cooldown', async ({ mock }) => {
  mock.timers.enable({ apis: ['Date'], now: 100_000 })
  const initial = { ...reading(80, 100_000), limits: [{ label: '5h', usedPercent: 80, resetsAt: 105_000 }] }
  const calls: LoadCall[] = []
  const store = createAccountReportStore((session, mode) => { calls.push([session, mode]); return initial })
  await store.request('codex', 'a', 'refresh')
  mock.timers.tick(5_001)
  await store.request('codex', 'b', 'revalidate')
  await store.request('codex', 'c', 'revalidate')
  assert.deepEqual(calls, [['a', 'refresh'], ['b', 'revalidate']])
})

test('an explicitly unsupported configuration clears a previous subscription reading', async () => {
  let response: ReturnType<typeof reading> | { status: 'unavailable'; reason: 'noSubscriptionQuota'; refreshFailed: boolean; limits: [] } = reading(41, 100)
  const store = createAccountReportStore(() => response)
  await store.request('profile', 's', 'cached')
  response = {status:'unavailable', reason:'noSubscriptionQuota', refreshFailed:false, limits:[]}
  await store.request('profile', 's', 'refresh')
  assert.deepEqual(store.getSnapshot('profile'), {report:response, refreshing:false, failed:false})
})

const creditReport = (actionId = 'card-a') => ({
  status: 'available', resetCredits: { availableCount: 1, accountLabel: 'Account A', credits: [{ title: 'Card A', actionId }] },
})

test('signing in to the same profile retires its summary and pending credit reads', async () => {
  const pending = Promise.withResolvers<ReturnType<typeof creditReport>>()
  const store = createAccountReportStore((_,mode) => mode === 'cached' ? creditReport() : pending.promise)
  const key = accountReportKey('engine','one')
  const path = usageEndpoint({engineId:'engine'})
  await store.request(key,path,'cached','one')
  const old = store.getSnapshot(key).report!
  const refresh = store.request(key,path,'refresh','one')
  store.invalidate('engine','one')
  pending.resolve(creditReport('late'))
  await refresh
  assert.equal(store.getSnapshot(key).report,null)
  assert.equal(await store.reset('engine',path,'one',old,'card-a'),'changed')
})

test('reset capabilities work without limits and detailed selections never fall back to the summary action', () => {
  const report = { resetUrl: 'https://example.test/settings/usage', resetCredits: {
    availableCount: 2, accountLabel: 'Account A', actionId: 'summary', credits: [
      { title: 'First card', description: '5-hour window', expiresAt: 2000, actionId: 'first' },
      { title: 'Second card', actionId: 'second' }, { title: 'Unavailable card' },
    ],
  } }
  assert.equal(hasAccountLimits(report), false)
  assert.equal(accountResetUrl(report), report.resetUrl)
  for (const resetUrl of ['http://example.test', 'javascript:alert(1)', '//example.test', 'https://user@example.test']) {
    assert.equal(accountResetUrl({ resetUrl }), undefined)
  }
  assert.deepEqual(accountResetCredits(report), {
    availableCount: 2, accountLabel: 'Account A', credits: report.resetCredits.credits, automatic: false,
  })
  const { credits: _, ...summary } = report.resetCredits
  assert.deepEqual(accountResetCredits({ resetCredits: summary })?.credits, [{ actionId: 'summary' }])
  assert.deepEqual(accountResetCredits({ resetCredits: { ...summary, credits: [] } })?.credits, [])
  assert.equal(accountResetCredits({ status: 'available', limits: [] }), undefined)
})

test('reset binds the confirmed snapshot and profile, suppresses duplicate posts and supersedes an in-flight usage read', async ({ mock }) => {
  const slowRead = Promise.withResolvers<ReturnType<typeof creditReport>>()
  const post = Promise.withResolvers<Response>()
  const synced = Promise.withResolvers<ReturnType<typeof creditReport>>()
  const fetchStub = mock.method(globalThis, 'fetch', (..._args: Parameters<typeof fetch>) => post.promise)
  const key = accountReportKey('engine', 'profile-a')!
  const otherKey = accountReportKey('engine', 'profile-b')!
  const initial = creditReport()
  const next = creditReport('card-b')
  const calls: [string, RequestMode, string | null | undefined][] = []
  const store = createAccountReportStore((session, mode, profile) => {
    calls.push([session, mode, profile])
    if (session === 'slow') return slowRead.promise
    if (mode === 'refresh') return synced.promise
    return profile === 'profile-b' ? creditReport() : initial
  })
  await store.request(key, 'session/a', 'cached', 'profile-a')
  await store.request(otherKey, 'other', 'cached', 'profile-b')
  assert.equal(await store.reset('engine', 'other', 'profile-b', initial, 'card-a'), 'changed')
  assert.equal(await store.reset('engine', 'session/a', 'profile-a', initial, 'wrong-card'), 'changed')
  assert.equal(fetchStub.mock.callCount(), 0)

  const path = usageEndpoint({sessionId:'session/a'})
  const reset = store.reset('engine', path, 'profile-a', initial, 'card-a')
  const old = store.request(key, 'slow', 'refresh', 'profile-a')
  assert.equal(store.getSnapshot(key).resetting, true)
  assert.equal(await store.reset('engine', 'another-session', 'profile-a', initial, 'card-a'), undefined)
  assert.equal(fetchStub.mock.callCount(), 1)
  assert.deepEqual(fetchStub.mock.calls[0]?.arguments, [
    '/api/direct-chat/sessions/session%2Fa/usage-reset',
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ profileId: 'profile-a', actionId: 'card-a' }) },
  ])
  post.resolve(Response.json({ outcome: 'reset' }))
  assert.equal(await reset, 'reset')
  assert.equal(store.getSnapshot(key).report, null)
  assert.equal(store.getSnapshot(otherKey).report?.resetCredits?.credits?.[0]?.actionId, 'card-a')
  const refresh = store.request(key, 'dedupe', 'refresh', 'profile-a')
  synced.resolve(next)
  await refresh
  slowRead.resolve(creditReport('old'))
  await old
  assert.equal(store.getSnapshot(key).report, next)
  assert.equal(await store.reset('engine', 'session/a', 'profile-a', initial, 'card-a'), 'changed')
  assert.deepEqual(calls, [
    ['session/a', 'cached', 'profile-a'], ['other', 'cached', 'profile-b'], ['slow', 'refresh', 'profile-a'],
    [path, 'refresh', 'profile-a'],
  ])
})

test('reset reports each server outcome and never retries a conflict or uncertain write', async ({ mock }) => {
  const resetOutcomes = ['reset', 'nothingToReset', 'noCredit', 'alreadyRedeemed'] as const
  const results = [
    ...resetOutcomes.map(outcome => [() => Response.json({ outcome }), outcome] as const),
    [() => new Response(null, { status: 409 }), 'changed'],
    [() => new Response(null, { status: 500 }), 'uncertain'],
    [() => Response.json({ outcome: 'unexpected' }), 'uncertain'],
    [() => new Response('{'), 'uncertain'],
    [() => { throw new Error('offline') }, 'uncertain'],
  ] as const
  let respond: () => Response = () => assert.fail('unexpected reset')
  const fetchStub = mock.method(globalThis, 'fetch', async () => respond())
  const key = accountReportKey('engine', 'profile')!
  for (const [response, expected] of results) {
    respond = response
    const calls: RequestMode[] = []
    const initial = creditReport()
    const store = createAccountReportStore((_, mode) => {
      calls.push(mode)
      if (mode === 'refresh') throw new Error('offline')
      return initial
    })
    await store.request(key, 'session', 'cached', 'profile')
    assert.equal(await store.reset('engine', 'session', 'profile', initial, 'card-a'), expected)
    await store.request(key, 'session', 'refresh', 'profile')
    assert.equal(store.getSnapshot(key).report, null)
    assert.equal(store.getSnapshot(key).failed, true)
    assert.deepEqual(calls, ['cached', 'refresh'])
  }
  assert.equal(fetchStub.mock.callCount(), results.length)
})

test('a card-only report replaces old limits and expired or failed readings cannot submit', async ({ mock }) => {
  const expired = { ...creditReport(), resetCredits: { ...creditReport().resetCredits,
    credits: [{ title: 'Expired card', actionId: 'card-a', expiresAt: Date.now() - 1 }],
  } }
  const fetchStub = mock.method(globalThis, 'fetch', async () => assert.fail('unexpected reset'))
  const key = accountReportKey('engine', 'profile')!
  const responses = [reading(72, Date.now()), expired, { ...creditReport(), refreshFailed: true }]
  const store = createAccountReportStore(() => responses.shift() ?? assert.fail('unexpected usage refresh'))
  await store.request(key, 'session', 'cached', 'profile')
  await store.request(key, 'session', 'refresh', 'profile')
  assert.equal(store.getSnapshot(key).report, expired)
  assert.equal(await store.reset('engine', 'session', 'profile', expired, 'card-a'), 'changed')
  const failed = responses[0]
  await store.request(key, 'session', 'refresh', 'profile')
  assert.equal(await store.reset('engine', 'session', 'profile', failed, 'card-a'), 'changed')
  assert.equal(fetchStub.mock.callCount(), 0)
})

test('an official link alone neither satisfies initial live loading nor replaces good limits', async ({ mock }) => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const linkOnly = { status: 'unavailable', resetUrl: 'https://example.test/settings/usage' }
  const calls: RequestMode[] = []
  const stop = observeAccountUsage(Object.assign(new EventTarget(), { hidden: false }), 'live',
    async mode => { calls.push(mode) }, () => linkOnly)
  try {
    await Promise.resolve()
    mock.timers.tick(999)
    assert.deepEqual(calls, ['cached'])
    mock.timers.tick(1)
    assert.deepEqual(calls, ['cached', 'background'])
  } finally { stop() }
  const old = Promise.withResolvers<ReturnType<typeof reading>>()
  const store = createAccountReportStore((session, mode) => mode === 'cached' ? reading(53, Date.now()) : session === 'old' ? old.promise : linkOnly)
  await store.request('account', 'first', 'cached', 'profile')
  const pending = store.request('account', 'old', 'refresh', 'profile')
  await store.refreshAfterUsagePage('account', 'second', 'profile')
  old.resolve(reading(15, Date.now()))
  await pending
  const report = store.getSnapshot('account').report
  assert.equal(firstLimitPercentage(report), 53)
  assert.equal(accountResetUrl(report), linkOnly.resetUrl)
})

test('opening an official usage page refreshes once on visible return, with focus as a fallback', () => {
  const visibility = Object.assign(new EventTarget(), { hidden: false })
  const window = new EventTarget()
  let refreshes = 0
  const { opened, stop } = observeUsagePageReturn(visibility, window, () => refreshes++)
  window.dispatchEvent(new Event('focus'))
  assert.equal(refreshes, 0)
  opened()
  visibility.hidden = true
  visibility.dispatchEvent(new Event('visibilitychange'))
  window.dispatchEvent(new Event('focus'))
  assert.equal(refreshes, 0)
  visibility.hidden = false
  visibility.dispatchEvent(new Event('visibilitychange'))
  window.dispatchEvent(new Event('focus'))
  assert.equal(refreshes, 1)
  opened()
  window.dispatchEvent(new Event('focus'))
  assert.equal(refreshes, 2)
  opened()
  stop()
  window.dispatchEvent(new Event('focus'))
  assert.equal(refreshes, 2)
})

test('idle mode reads cache, revalidates once on stale/empty readings, and skips 60s background polling', async ({ mock }) => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const visibility = Object.assign(new EventTarget(), { hidden: false })
  const calls: RequestMode[] = []
  let report: ReturnType<typeof reading> | null = reading(42, Date.now())
  const stopFresh = observeAccountUsage(visibility, 'idle', async mode => { calls.push(mode) }, () => report)
  await Promise.resolve()
  mock.timers.tick(ACCOUNT_REFRESH_MS * 3)
  stopFresh()
  assert.deepEqual(calls, ['cached'])

  const staleCalls: RequestMode[] = []
  report = reading(42, 1)
  const stopStale = observeAccountUsage(visibility, 'idle', async mode => { staleCalls.push(mode) }, () => report)
  await Promise.resolve()
  mock.timers.tick(ACCOUNT_REFRESH_MS * 3)
  stopStale()
  assert.deepEqual(staleCalls, ['cached', 'revalidate'])

  const emptyCalls: RequestMode[] = []
  report = null
  const stopEmpty = observeAccountUsage(visibility, 'idle', async mode => { emptyCalls.push(mode) }, () => report)
  await Promise.resolve()
  mock.timers.tick(1000)
  mock.timers.tick(ACCOUNT_REFRESH_MS * 3)
  stopEmpty()
  assert.deepEqual(emptyCalls, ['cached', 'background'])
})
