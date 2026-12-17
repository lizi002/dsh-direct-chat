import { homedir } from 'node:os'
import { isDeepStrictEqual } from 'node:util'
import type { RuntimeEngine } from '../registry.mjs'
import type { createAccountUsageCache } from './account-usage-cache.mjs'
import { deepSeekBalanceCacheKey, queryDeepSeekBalance } from './deepseek-balance.mjs'
import { reject, textField } from './http.mjs'
import type { LiveSession } from './live-session.mjs'
import type { createProfileStore } from './profile-store.mjs'
import { isDshSource, type AccountLaunch, type createSessionProfiles } from './session-profiles.mjs'
import { excludesSubscriptionQuota } from './subscription-quota.mjs'

type Services = Pick<ReturnType<typeof createSessionProfiles>, 'sessionProfiles' | 'profileLaunch' | 'profileModelProvider'> &
  Pick<ReturnType<typeof createProfileStore>, 'engineProfiles'> & {
    signal: AbortSignal
    cache(): ReturnType<typeof createAccountUsageCache>
    canConsume(engine: RuntimeEngine, profileId: string): boolean
    balanceKey(): Promise<string | undefined>
  }
type Binding = {
  cwd: string
  session?: LiveSession
  launch(): AccountLaunch
  check(mutating: boolean): void
}
const key = (engine: RuntimeEngine, profileId: string) => JSON.stringify([engine.id, profileId])
const subscription = (engine: RuntimeEngine, launch: AccountLaunch) =>
  !launch.dshProfile && !excludesSubscriptionQuota(engine, launch.modelProvider, launch.env)
const official = 'dsh:deepseek-official'
const changed = () => reject(409, 'The account changed or is unavailable')

export function createAccountUsage(services: Services) {
  function sources(engine: RuntimeEngine) {
    const settings = services.engineProfiles(engine.id)
    const available = new Map(services.sessionProfiles(engine, settings).map(item => [item.id, item]))
    return (profileId: string) => {
      const profile = available.get(profileId)
      if (!profile || profile.disabled) return
      if (isDshSource(profile)) return profileId === official ? { dshProfile: profileId } : undefined
      if (!engine.accountUsage && !engine.cachedAccountUsage && !engine.resetUrl) return
      const provider = services.profileModelProvider(engine, profile, settings.overrides)
      const launch = services.profileLaunch(engine.id, profile, settings.overrides, provider)
      return subscription(engine, launch) ? launch : undefined
    }
  }

  function summaries(engine: RuntimeEngine) {
    const resolve = sources(engine)
    return (profileId: string) => {
      const launch = resolve(profileId)
      if (!launch) return
      return launch.dshProfile ? { limits: [], kind: 'balance' } : services.cache().summary(key(engine, profileId))
    }
  }

  async function request(engine: RuntimeEngine, url: URL, reset?: Record<string, unknown>, binding?: Binding & { profileId: string }) {
    const requested = reset ? textField(reset.profileId, 'profileId') : url.searchParams.get('profileId')
    const profileId = binding?.profileId ?? textField(requested, 'profileId')
    if (requested !== null && requested !== profileId) throw changed()
    const cache = services.cache()
    const check = (mutating = false) => {
      binding?.check(mutating)
      if (services.signal.aborted || services.cache() !== cache || (mutating && !services.canConsume(engine, profileId))) throw changed()
    }
    const resolve = () => {
      const launch = binding ? binding.launch() : sources(engine)(profileId)
      if (!launch) throw changed()
      return launch
    }
    check()
    const launch = resolve()
    const options = { cwd: binding?.cwd ?? homedir(), signal: services.signal, ...launch }
    const usageKey = key(engine, profileId)
    const cachedOnly = url.searchParams.get('cached') === '1'
    const force = url.searchParams.get('refresh') === '1'
    if (reset) {
      const consume = engine.consumeResetCredit?.bind(engine)
      if (!subscription(engine, launch) || !consume) throw reject(409, 'Reset credits are unavailable')
      const assertCurrent = () => {
        check(true)
        if (!isDeepStrictEqual(resolve(), launch)) throw changed()
      }
      return cache.consume(usageKey, textField(reset.actionId, 'actionId'), assertCurrent,
        action => consume({ ...options, ...action }))
    }
    if (launch.dshProfile === official) {
      const apiKey = await services.balanceKey()
      check()
      if (apiKey) {
        const balance = deepSeekBalanceCacheKey(apiKey)
        const report = await cache(balance, { kind:'balance', cachedOnly, force,
          query: () => queryDeepSeekBalance(apiKey, services.signal) })
        const current = await services.balanceKey()
        check()
        if (!current || deepSeekBalanceCacheKey(current) !== balance) throw changed()
        return report
      }
    }
    if (!subscription(engine, launch)) {
      return {status:'unavailable',reason:'noSubscriptionQuota',limits:[],observedAt:null,stale:false,refreshing:false,refreshFailed:false}
    }
    const report = await cache(usageKey, {
      engineId: engine.id, canConsume: !!engine.consumeResetCredit, cachedOnly, force,
      profileLabel: () => {
        const name = profileId !== 'default' && services.engineProfiles(engine.id).list.find(item => item.id === profileId)?.name
        return `${engine.label} · ${name || profileId}`
      },
      readLocal: engine.cachedAccountUsage?.bind(engine, options),
      query: async () => {
        const session = binding?.session
        if (session?.adapter?.accountUsage && isDeepStrictEqual(session.adapterLaunch?.env, launch.env) &&
            isDeepStrictEqual(session.adapterLaunch?.extraArgs, launch.extraArgs)) {
          try { return await session.adapter.accountUsage(options) }
          catch { check() /* A closed wire can be retried through the engine. */ }
        }
        return engine.accountUsage?.(options)
      },
    })
    check()
    return { ...report, resetUrl: engine.resetUrl }
  }
  return { request, summaries }
}
