import assert from 'node:assert/strict'
import test from 'node:test'
import { createAuxiliaryModelResolver, resolveSummaryRoute } from '../server/auxiliary-model.mts'

test('resolveSummaryRoute returns primary when no slot is bound', async () => {
  assert.deepEqual(
    await resolveSummaryRoute(undefined, { provider: 'deepseek-official', model: 'deepseek-chat' }),
    { provider: 'deepseek-official', model: 'deepseek-chat' },
  )
  assert.equal(await resolveSummaryRoute(undefined, { provider: 'deepseek-official' }), undefined)
})

test('resolveSummaryRoute forwards explicit auxiliary route and requestedEffort', async () => {
  const result = await resolveSummaryRoute({
    async resolve(primary) {
      assert.deepEqual(primary, { provider: 'anthropic', model: 'claude-sonnet' })
      return {
        route: { provider: 'deepseek-account', model: 'deepseek-flash' },
        requestedEffort: 'low',
        configure: config => config,
      }
    },
  }, { provider: 'anthropic', model: 'claude-sonnet' })
  assert.deepEqual(result, {
    provider: 'deepseek-account',
    model: 'deepseek-flash',
    reasoningEffort: 'low',
  })
})

test('resolveSummaryRoute falls back to primary on AUXILIARY_MODEL_UNAVAILABLE and rethrows aborts', async () => {
  const fallback = await resolveSummaryRoute({
    async resolve() {
      throw Object.assign(new Error('unavailable'), { code: 'AUXILIARY_MODEL_UNAVAILABLE' })
    },
  }, { provider: 'openai', model: 'gpt-5' })
  assert.deepEqual(fallback, { provider: 'openai', model: 'gpt-5' })

  const controller = new AbortController()
  const reason = new Error('aborted by caller')
  controller.abort(reason)
  await assert.rejects(
    resolveSummaryRoute({
      async resolve() { throw reason },
    }, { provider: 'openai', model: 'gpt-5' }, controller.signal),
    error => error === reason,
  )
})

test('createAuxiliaryModelResolver registers an empty preference before binding builtin slot and cleans up on dispose', async () => {
  const events: string[] = []
  const disposers: (() => void | Promise<void>)[] = []
  class FakeAuxiliaryModel {
    registerPreference(id: string, read: () => object) {
      events.push(`pref:${id}:${Object.keys(read()).length}`)
      return () => { events.push(`unpref:${id}`) }
    }
    static bindSlot(_ctx: unknown, task: { id: string }, page: string) {
      events.push(`bind:${task.id}:${page}`)
      return {
        async resolve() {
          return {
            route: { provider: 'deepseek-official', model: 'deepseek-flash' },
            requestedEffort: 'minimal',
            configure: (config: unknown) => config,
          }
        },
      }
    }
  }
  const fakeService = new FakeAuxiliaryModel()
  const resolver = createAuxiliaryModelResolver({
    inject(deps, cb) {
      events.push(`inject:${deps.join(',')}`)
      cb({
        auxiliaryModel: fakeService as never,
        effect(fn) { disposers.push(fn()) },
      })
    },
  }, {
    id: 'direct-chat-handoff',
    label: { en: 'Handoff', zh: '交接' },
    defaultModel: 'auxiliary',
    defaultEffort: 'inherit',
  })

  assert.deepEqual(events, ['inject:auxiliaryModel', 'pref:direct-chat-handoff:0', 'bind:direct-chat-handoff:builtin'])
  assert.deepEqual(await resolver.resolve({ provider: 'other', model: 'primary' }), {
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    reasoningEffort: 'minimal',
  })
  for (const dispose of disposers) await dispose()
  assert.equal(events.at(-1), 'unpref:direct-chat-handoff')
  assert.deepEqual(await resolver.resolve({ provider: 'other', model: 'primary' }), {
    provider: 'other',
    model: 'primary',
  })
})
