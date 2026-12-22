import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { compileFunction } from 'node:vm'
import { transform } from 'esbuild'
import * as api from './chat-api.mts'
import * as engineCatalog from './engine-catalog.mts'
import type { CatalogEngine, EngineFeatures } from './engine-catalog.mts'
import * as loadTracker from './engine-load-tracker.mts'

const source = await readFile(new URL('./EngineCapabilities.tsx', import.meta.url), 'utf8')
const { code } = await transform(source, { loader: 'tsx', jsx: 'automatic', format: 'cjs' })
const evaluate = compileFunction(code, ['module', 'exports', 'require', 'window'])

type Node = { tag: unknown; props: Record<string, unknown> }
type Effect = { deps: readonly unknown[]; setup: () => (() => void) | undefined; cleanup?: () => void }
function isNode(value: unknown): value is Node {
  return typeof value === 'object' && value !== null && 'tag' in value && 'props' in value &&
    typeof value.props === 'object' && value.props !== null
}
function nodes(value: unknown): Node[] {
  if (Array.isArray(value)) return value.flatMap(nodes)
  return isNode(value) ? [value, ...nodes(value.props.children)] : []
}
function invoke(node: Node, name: string, ...args: unknown[]) {
  const cb = node.props[name]
  assert.ok(typeof cb === 'function', `Missing handler ${name}`)
  return cb(...args)
}

function makeFeatures(overrides: Partial<EngineFeatures> = {}): EngineFeatures {
  return {
    builtin: false,
    history: true,
    fork: true,
    steer: false,
    accountUsage: false,
    sessionConfig: false,
    dshProvider: true,
    dshGranted: false,
    isolation: false,
    summarize: false,
    terminalResume: false,
    cliManage: false,
    sideQuestion: false,
    ...overrides,
  }
}

function loadComponents(apiOverrides: Partial<typeof api> = {}) {
  const window = { matchMedia: () => ({ matches: true }) }
  const state: unknown[] = []
  const refs: { current: unknown }[] = []
  const effects: Effect[] = []
  const pendingEffects: (() => void)[] = []
  let stateIndex = 0, refIndex = 0, effectIndex = 0
  const react = {
    useState(initial: unknown) {
      const index = stateIndex++
      if (!(index in state)) state[index] = initial
      return [state[index], (update: unknown) => { state[index] = typeof update === 'function' ? update(state[index]) : update }]
    },
    useRef(initial: unknown) {
      const index = refIndex++
      return refs[index] ?? (refs[index] = { current: initial })
    },
    useEffect(effect: () => (() => void) | undefined, deps: readonly unknown[]) {
      const index = effectIndex++
      const previous = effects[index]
      if (previous?.deps.length === deps.length && deps.every((dep, i) => Object.is(dep, previous.deps[i]))) return
      pendingEffects.push(() => {
        previous?.cleanup?.()
        effects[index] = { deps, setup: effect, cleanup: effect() }
      })
    },
    useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
  }
  const jsx = (tag: unknown, props: Node['props']): Node => ({ tag, props })
  const modules = new Map<string, unknown>([
    ['react', react], ['react/jsx-runtime', { jsx, jsxs: jsx, Fragment: 'Fragment' }],
    ['@deepseek-ai/dsh-client-ui-primitives', new Proxy({}, { get: (_, tag) => tag })],
    ['./EngineHero.tsx', { EngineLogo: 'EngineLogo' }],
    ['./chat-api.mts', { ...api, ...apiOverrides }],
    ['./engine-catalog.mts', engineCatalog],
    ['./engine-load-tracker.mts', loadTracker],
  ])
  const module: { exports: unknown } = { exports: {} }
  evaluate(module, module.exports, (name: string) => {
    assert.ok(modules.has(name), `Unexpected module: ${name}`)
    return modules.get(name)
  }, window)
  const exports = module.exports as typeof import('./EngineCapabilities.tsx')
  const render = (fn: () => unknown) => {
    stateIndex = refIndex = effectIndex = 0
    const rendered = fn()
    for (const effect of pendingEffects.splice(0)) effect()
    return nodes(rendered)
  }
  return {
    ...exports,
    render,
    unmount: () => { for (const effect of effects) effect.cleanup?.() },
  }
}

const t = (key: string) => key

test('EngineCapabilityChecklist renders 2-column checkmark rows without duplicated status labels', () => {
  const { EngineCapabilityChecklist, render, unmount } = loadComponents()
  const engine: Pick<CatalogEngine, 'features' | 'dshGrantable' | 'dshGranted'> = {
    dshGrantable: true,
    dshGranted: false,
    features: makeFeatures(),
  }
  const tree = render(() => EngineCapabilityChecklist({ engine, t }))
  const list = tree.find(node => node.tag === 'ul' && node.props.className === 'dchat-cap-grid')
  assert.ok(list)
  const rows = tree.filter(node => node.tag === 'li' && node.props.className === 'dchat-cap-row')
  assert.equal(rows.length, 11)
  assert.equal(rows.some(node => node.props['data-supported'] === 'true'), true)
  assert.equal(rows.some(node => node.props['data-supported'] === 'pending'), true)
  assert.equal(rows.some(node => node.props['data-supported'] === 'false'), true)
  assert.equal(tree.some(node => node.props.children === 'engineSettings.capabilitiesAdapted'), false)
  assert.equal(tree.some(node => node.props.children === 'engineSettings.capabilitiesNotAdapted'), false)
  unmount()
})

test('EngineCapabilitiesModal grants DSH access via mutateEngineProfile and refreshes catalog', async () => {
  const calls: { engineId: string; payload: unknown }[] = []
  let refreshed = 0
  const { EngineCapabilitiesModal, render, unmount } = loadComponents({
    mutateEngineProfile: async (engineId, payload) => {
      calls.push({ engineId, payload })
      return []
    },
  })
  const engine: CatalogEngine = {
    id: 'opencode',
    label: 'OpenCode',
    dshGrantable: true,
    dshGranted: false,
    features: makeFeatures(),
  }
  const tree = render(() => EngineCapabilitiesModal({
    engine,
    engineSource: { refreshAfterChange: async () => { refreshed++ } },
    onClose: () => {},
    t,
  }))
  const grantBtn = tree.find(node => node.tag === 'Button' && node.props.children === 'engineSettings.dshAccessGrant')
  assert.ok(grantBtn, 'Expected inline DSH grant button')
  invoke(grantBtn, 'onClick')
  await setImmediate()
  assert.deepEqual(calls, [{ engineId: 'opencode', payload: { action: 'setDshAccess', enabled: true } }])
  assert.equal(refreshed, 1)
  unmount()
})

test('EnginePluginOverlay transitions from live loading card to compact ready card with modal inspection and DSH grant', async tContext => {
  const storage = new Map<string, string>()
  const prevStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value) },
    },
  })
  engineCatalog.resetExternalNoticeDismissalsForTest()
  tContext.after(() => {
    engineCatalog.resetExternalNoticeDismissalsForTest()
    if (prevStorage) Object.defineProperty(globalThis, 'localStorage', prevStorage)
    else delete (globalThis as { localStorage?: unknown }).localStorage
  })

  const calls: { engineId: string; payload: unknown }[] = []
  let refreshed = 0
  let statusEngines: readonly string[] = ['agy']
  let catalogSnapshot: { engines: CatalogEngine[]; status: 'idle' | 'loading' | 'ready' | 'error' } = {
    status: 'ready',
    engines: [{ id: 'agy', label: 'AGY', features: makeFeatures({ builtin: true }) }],
  }
  const engineSource = {
    subscribe: () => () => false,
    getSnapshot: () => catalogSnapshot,
    refreshAfterChange: async () => { refreshed++ },
  }
  const statusStore = {
    subscribe: () => () => false,
    getSnapshot: () => ({ list: [], byId: new Map(), lastCompleted: null, nativeHandoffs: { pending: {}, links: {} }, engines: statusEngines }),
  }

  const { EngineCapabilitiesModal, EngineCapabilityChecklist, EnginePluginOverlay, render, unmount } = loadComponents({
    mutateEngineProfile: async (engineId, payload) => {
      calls.push({ engineId, payload })
      return []
    },
  })
  const draw = () => {
    // First render flushes effects; second render reflects tracker snapshot published from effects.
    render(() => EnginePluginOverlay({ engineSource, statusStore, t }))
    return render(() => EnginePluginOverlay({ engineSource, statusStore, t }))
  }

  assert.equal(draw().length, 0)

  // Live hot-load appears on status SSE before catalog returns it
  statusEngines = ['agy', 'opencode']
  const loadingTree = draw()
  assert.ok(loadingTree.some(node => node.props.className === 'dchat-plugin-card' && node.props['data-phase'] === 'loading'))
  assert.ok(loadingTree.some(node => node.tag === 'IconLoadingOutlineRegular' && node.props.className === 'dchat-plugin-spinner'))
  assert.ok(loadingTree.some(node => node.tag === 'strong' && node.props.children === 'engineSettings.loadingPluginTitle'))
  assert.equal(loadingTree.some(node => node.props.className === 'dchat-plugin-skeleton-grid'), false)

  // Catalog returns full engine metadata -> transitions to compact ready card without inline checklist
  catalogSnapshot = {
    status: 'ready',
    engines: [
      { id: 'agy', label: 'AGY', features: makeFeatures({ builtin: true }) },
      { id: 'opencode', label: 'OpenCode', dshGrantable: true, dshGranted: false, features: makeFeatures() },
    ],
  }
  const readyTree = draw()
  assert.ok(readyTree.some(node => node.props.className === 'dchat-plugin-card' && node.props['data-phase'] === 'ready'))
  assert.ok(readyTree.some(node => node.tag === 'strong' && node.props.children === 'engineSettings.loadedPluginTitle'))
  assert.ok(readyTree.some(node => node.props.className === 'dchat-cap-note' && node.props.children === 'engineSettings.dshAccessInlineHint'))
  assert.equal(readyTree.some(node => node.tag === EngineCapabilityChecklist), false)
  assert.equal(readyTree.some(node => node.props.className === 'dchat-cap-count'), false)

  const grantBtn = readyTree.find(node => node.tag === 'Button' && node.props.children === 'engineSettings.dshAccessGrant')
  assert.ok(grantBtn)
  invoke(grantBtn, 'onClick')
  await setImmediate()
  assert.deepEqual(calls, [{ engineId: 'opencode', payload: { action: 'setDshAccess', enabled: true } }])
  assert.equal(refreshed, 1)

  const inspectBtn = readyTree.find(node => node.tag === 'Button' && node.props.children === 'engineSettings.externalNoticeInspect')
  assert.ok(inspectBtn)
  invoke(inspectBtn, 'onClick')
  const modalTree = draw()
  const modal = modalTree.find(node => node.tag === EngineCapabilitiesModal)
  assert.ok(modal)
  invoke(modal, 'onClose')
  assert.equal(draw().some(node => node.tag === EngineCapabilitiesModal), false)

  const dismissBtn = readyTree.find(node => node.tag === 'Button' && node.props.children === 'engineSettings.externalNoticeDismiss')
  assert.ok(dismissBtn)
  invoke(dismissBtn, 'onClick')
  assert.equal(draw().length, 0)
  assert.deepEqual(JSON.parse(storage.get(engineCatalog.EXTERNAL_ENGINE_NOTICE_KEY) ?? '[]'), ['opencode'])
  unmount()
})
