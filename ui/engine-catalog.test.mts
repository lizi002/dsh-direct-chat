import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  createEngineCatalog, dismissExternalEngineNotice, engineFeatureItems, EXTERNAL_ENGINE_NOTICE_KEY,
  externalEngineNoticeBody, getExternalNoticeDismissalsSnapshot, isExternalEngine,
  resetExternalNoticeDismissalsForTest, subscribeExternalNoticeDismissals, type EngineFeatures,
} from './engine-catalog.mts'

const t = (key: string, params?: Record<string, string | number | undefined>) => `${key}:${JSON.stringify(params ?? {})}`

function makeFeatures(overrides: Partial<EngineFeatures> = {}): EngineFeatures {
  return {
    builtin: false,
    history: true,
    fork: true,
    steer: false,
    accountUsage: false,
    sessionConfig: false,
    dshProvider: false,
    dshGranted: false,
    isolation: false,
    summarize: false,
    terminalResume: false,
    cliManage: false,
    sideQuestion: false,
    ...overrides,
  }
}

test('isExternalEngine and engineFeatureItems reflect actual adapter capabilities', () => {
  assert.equal(isExternalEngine({ features: makeFeatures({ builtin: true }) }), false)
  assert.equal(isExternalEngine({ features: makeFeatures({ builtin: false }) }), true)
  assert.equal(isExternalEngine({}), false)

  const pendingDsh = {
    features: makeFeatures({ dshProvider: true, dshGranted: false }),
    dshGrantable: true,
    dshGranted: false,
  }
  const pendingItems = engineFeatureItems(pendingDsh)
  const dshItem = pendingItems.find(item => item.id === 'dshProvider')
  assert.deepEqual(dshItem, {
    id: 'dshProvider',
    labelKey: 'engineSettings.capability.dshProviderPending',
    supported: false,
    pending: true,
  })
  const noticeText = externalEngineNoticeBody(pendingDsh, t)
  assert.match(noticeText, /engineSettings\.externalNoticeBody/)
  assert.match(noticeText, /engineSettings\.capability\.steer/)
  assert.match(noticeText, /engineSettings\.externalNoticeDshHint/)

  const allSupported = {
    features: makeFeatures({
      builtin: false,
      history: true,
      sessionConfig: true,
      dshProvider: true,
      dshGranted: true,
      accountUsage: true,
      fork: true,
      steer: true,
      isolation: true,
      terminalResume: true,
      summarize: true,
      cliManage: true,
      sideQuestion: true,
    }),
    dshGrantable: true,
    dshGranted: true,
  }
  assert.equal(engineFeatureItems(allSupported).every(item => item.supported), true)
  assert.match(externalEngineNoticeBody(allSupported, t), /^engineSettings\.externalNoticeAllAdapted:/)
})

test('dismissExternalEngineNotice notifies subscribers and persists in localStorage', tContext => {
  const storage = new Map<string, string>()
  const prevStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value) },
    },
  })
  resetExternalNoticeDismissalsForTest()
  tContext.after(() => {
    resetExternalNoticeDismissalsForTest()
    if (prevStorage) Object.defineProperty(globalThis, 'localStorage', prevStorage)
    else delete (globalThis as { localStorage?: unknown }).localStorage
  })

  let notifications = 0
  const unsubscribe = subscribeExternalNoticeDismissals(() => { notifications++ })
  tContext.after(unsubscribe)

  assert.equal(getExternalNoticeDismissalsSnapshot().has('opencode'), false)
  dismissExternalEngineNotice('opencode')
  assert.equal(notifications, 1)
  assert.equal(getExternalNoticeDismissalsSnapshot().has('opencode'), true)
  assert.deepEqual(JSON.parse(storage.get(EXTERNAL_ENGINE_NOTICE_KEY) ?? '[]'), ['opencode'])

  resetExternalNoticeDismissalsForTest()
  assert.equal(getExternalNoticeDismissalsSnapshot().has('opencode'), true)
})

test('createEngineCatalog.runOperation refreshes catalog even when the operation rejects', async () => {
  let loads = 0
  const catalog = createEngineCatalog(async () => [{ id: 'codex', label: 'Codex', status: { version: loads++ === 0 ? '0.179.0' : '0.180.0' } }])
  await catalog.refresh()
  assert.equal(catalog.getSnapshot().engines[0]?.status?.version, '0.179.0')
  await assert.rejects(
    catalog.runOperation('codex', 'update', async () => { throw new Error('daemon timed out') }),
    /daemon timed out/,
  )
  assert.equal(loads, 2)
  assert.equal(catalog.getSnapshot().engines[0]?.status?.version, '0.180.0')
  assert.equal(catalog.getSnapshot().operations?.size, 0)
})
