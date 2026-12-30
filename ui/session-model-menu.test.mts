import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { compileFunction } from 'node:vm'
import { transform } from 'esbuild'
import { configGroups } from './composer-state.mts'
import { connectionOrder, orderedChoices } from './connection-menu.mts'

type Node = { tag: unknown; props: Record<string, unknown> }
function isNode(value: unknown): value is Node {
  return typeof value === 'object' && value !== null && 'tag' in value && 'props' in value &&
    typeof value.props === 'object' && value.props !== null
}
function nodes(value: unknown): Node[] {
  if (Array.isArray(value)) return value.flatMap(nodes)
  if (!isNode(value)) return []
  return [value, ...nodes(value.props.children)]
}

test('ModelConfigMenu integrates Speed into the root menu, subpane, and trigger badge', async () => {
  const source = await readFile(new URL('./session-model-menu.tsx', import.meta.url), 'utf8')
  const { code } = await transform(source, { loader: 'tsx', jsx: 'automatic', format: 'cjs' })
  const evaluate = compileFunction(code, ['module', 'exports', 'require', 'document'])

  const state: unknown[] = []
  const refs: { current: unknown }[] = []
  let sIdx = 0, rIdx = 0
  const react = {
    useEffect() {},
    useLayoutEffect() {},
    useMemo: <T,>(fn: () => T) => fn(),
    useId: () => 'menu-id',
    useState(initial: unknown) {
      const index = sIdx++
      if (!(index in state)) state[index] = initial
      return [state[index], (update: unknown) => {
        state[index] = typeof update === 'function' ? (update as (v: unknown) => unknown)(state[index]) : update
      }]
    },
    useRef(initial: unknown) {
      const index = rIdx++
      return refs[index] ?? (refs[index] = { current: initial })
    },
  }
  const jsx = (tag: unknown, props: Node['props']): Node => ({ tag, props })
  const primitives = new Proxy({}, {
    get: (_, name) => name === 'focusWithoutRing' || name === 'observeStickyMenuGroups' || name === 'isMobileDevice'
      ? () => false : name,
  })
  const modules = new Map<string, unknown>([
    ['react', react],
    ['react/jsx-runtime', { jsx, jsxs: jsx, Fragment: 'Fragment' }],
    ['react-dom', { createPortal: (child: unknown) => child }],
    ['@deepseek-ai/dsh-client-ui-primitives', primitives],
    ['@deepseek-ai/dsh-util-text-search', { TextSearchIndex: class { search() { return [] } } }],
    ['./composer-state.mts', { configGroups }],
    ['./composer-controls.ts', { useModelControl: () => ({ host: { current: null }, mounted: false }) }],
    ['./connection-menu.mts', { connectionOrder, orderedChoices }],
  ])
  const mod: { exports: Record<string, unknown> } = { exports: {} }
  evaluate(mod, mod.exports, (name: string) => {
    assert.ok(modules.has(name), `Unexpected module: ${name}`)
    return modules.get(name)
  }, { body: {} })
  const ModelConfigMenu = mod.exports.ModelConfigMenu as (props: Record<string, unknown>) => unknown

  const changes: [string, string][] = []
  const model = {
    id: 'model',
    currentValue: 'gpt-6.2-sol',
    options: [{ value: 'gpt-6.2-sol', name: 'GPT-6.2 Sol' }],
  }
  const effort = {
    id: 'reasoning_effort',
    currentValue: 'high',
    options: [{ value: 'high', name: 'High' }],
  }
  const speed = {
    id: 'service_tier',
    currentValue: 'default',
    options: [
      { value: 'default', name: 'Standard' },
      { value: 'fast', name: 'Fast' },
      { value: 'ultra_fast', name: 'Ultra Fast' },
    ],
  }

  const render = (overrideSpeed = speed) => {
    sIdx = rIdx = 0
    return nodes(ModelConfigMenu({
      controls: { nativeComposerHooks: true },
      model,
      effort,
      speed: overrideSpeed,
      commands: [],
      chooseCommand() {},
      async change(id: string, value: string) {
        changes.push([id, value])
        return true
      },
      disabled: false,
      t: (key: string) => key,
    }))
  }

  // Standard speed omits trigger badge; clicking opens root pane containing Speed cell.
  const closedDefault = render()
  assert.equal(closedDefault.some(n => n.props.className === 'dchat-model-speed'), false)
  const trigger = closedDefault.find(n => n.props.className === 'dchat-model-trigger')
  assert.ok(trigger && typeof trigger.props.onClick === 'function')
  ;(trigger.props.onClick as () => void)()

  const rootMenu = render()
  const speedCell = rootMenu.find(n => n.props['data-pane'] === 'speed')
  assert.ok(speedCell && typeof speedCell.props.onClick === 'function')
  ;(speedCell.props.onClick as () => void)()

  const speedPane = render()
  const fastChoice = speedPane.find(n => n.tag === 'button' && n.props.role === 'menuitemradio' &&
    nodes(n).some(c => c.tag === 'span' && c.props.children === 'Fast'))
  assert.ok(fastChoice && typeof fastChoice.props.onClick === 'function')
  await (fastChoice.props.onClick as () => Promise<void>)()
  assert.deepEqual(changes, [['service_tier', 'fast']])

  // Non-default speed renders compact trigger badge.
  const withFast = render({ ...speed, currentValue: 'fast' })
  const badge = withFast.find(n => n.props.className === 'dchat-model-speed')
  assert.equal(badge?.props.children, 'Fast')

  // Subpane back button has no role (keeps menu arrow navigation intact) and returns to root.
  const openTrigger = withFast.find(n => n.props.className === 'dchat-model-trigger')
  assert.ok(openTrigger && typeof openTrigger.props.onClick === 'function')
  ;(openTrigger.props.onClick as () => void)()
  const reopenedRoot = render({ ...speed, currentValue: 'fast' })
  const reopenSpeed = reopenedRoot.find(n => n.props['data-pane'] === 'speed')
  assert.ok(reopenSpeed && typeof reopenSpeed.props.onClick === 'function')
  ;(reopenSpeed.props.onClick as () => void)()
  const reopenedSpeed = render({ ...speed, currentValue: 'fast' })
  const backButton = reopenedSpeed.find(n => n.tag === 'button' && n.props.className === 'dchat-model-back')
  assert.ok(backButton && backButton.props.role === undefined && typeof backButton.props.onClick === 'function')
  ;(backButton.props.onClick as () => void)()
  const returnedRoot = render({ ...speed, currentValue: 'fast' })
  assert.ok(returnedRoot.some(n => n.props['data-pane'] === 'speed'))

  // Sheet backdrop dismisses the open menu.
  const backdrop = returnedRoot.find(n => n.props.className === 'dchat-sheet-backdrop')
  assert.ok(backdrop && typeof backdrop.props.onClick === 'function')
  ;(backdrop.props.onClick as () => void)()
  const closedAgain = render({ ...speed, currentValue: 'fast' })
  assert.equal(closedAgain.some(n => n.props.className === 'dchat-model-menu'), false)
})

test('ModelConfigMenu renders in-place DSH route actions per route state', async () => {
  const source = await readFile(new URL('./session-model-menu.tsx', import.meta.url), 'utf8')
  const { code } = await transform(source, { loader: 'tsx', jsx: 'automatic', format: 'cjs' })
  const evaluate = compileFunction(code, ['module', 'exports', 'require', 'document'])

  const state: unknown[] = []
  const refs: { current: unknown }[] = []
  let sIdx = 0, rIdx = 0
  const react = {
    useEffect() {},
    useLayoutEffect() {},
    useMemo: <T,>(fn: () => T) => fn(),
    useId: () => 'route-menu-id',
    useState(initial: unknown) {
      const index = sIdx++
      if (!(index in state)) state[index] = initial
      return [state[index], (update: unknown) => {
        state[index] = typeof update === 'function' ? (update as (v: unknown) => unknown)(state[index]) : update
      }]
    },
    useRef(initial: unknown) {
      const index = rIdx++
      return refs[index] ?? (refs[index] = { current: initial })
    },
  }
  const jsx = (tag: unknown, props: Node['props']): Node => ({ tag, props })
  const primitives = new Proxy({}, {
    get: (_, name) => name === 'focusWithoutRing' || name === 'observeStickyMenuGroups' || name === 'isMobileDevice'
      ? () => false : name,
  })
  const modules = new Map<string, unknown>([
    ['react', react],
    ['react/jsx-runtime', { jsx, jsxs: jsx, Fragment: 'Fragment' }],
    ['react-dom', { createPortal: (child: unknown) => child }],
    ['@deepseek-ai/dsh-client-ui-primitives', primitives],
    ['@deepseek-ai/dsh-util-text-search', { TextSearchIndex: class { search() { return [] } } }],
    ['./composer-state.mts', { configGroups }],
    ['./composer-controls.ts', { useModelControl: () => ({ host: { current: null }, mounted: false }) }],
    ['./connection-menu.mts', { connectionOrder, orderedChoices }],
  ])
  const mod: { exports: Record<string, unknown> } = { exports: {} }
  evaluate(mod, mod.exports, (name: string) => {
    assert.ok(modules.has(name), `Unexpected module: ${name}`)
    return modules.get(name)
  }, { body: {} })
  const ModelConfigMenu = mod.exports.ModelConfigMenu as (props: Record<string, unknown>) => unknown

  const routeChanges: string[] = []
  const mount = (opts: { routeMode: string; dshRoutePolicy?: 'direct' | 'converted'; dshRouteBlocked?: boolean }) => {
    sIdx = rIdx = 0
    return nodes(ModelConfigMenu({
      engine: 'codex',
      dshProvider: true,
      dshRoutePolicy: opts.dshRoutePolicy,
      dshRouteBlocked: opts.dshRouteBlocked,
      async changeDshRoute(policy: string) { routeChanges.push(policy); return true },
      controls: { nativeComposerHooks: true },
      model: { id: 'model', currentValue: 'gpt-astra', options: [{ value: 'gpt-astra', name: 'GPT Astra', routeMode: opts.routeMode }] },
      commands: [],
      chooseCommand() {},
      async change() { return true },
      disabled: false,
      t: (key: string) => key,
    }))
  }

  // Open root menu once
  const initial = mount({ routeMode: 'converted' })
  const trigger = initial.find(n => n.props.className === 'dchat-model-trigger')
  assert.ok(trigger && typeof trigger.props.onClick === 'function')
  ;(trigger.props.onClick as () => void)()

  // Auto-converted offers tryDirect
  const autoConverted = mount({ routeMode: 'converted' })
  const tryDirect = autoConverted.find(n => n.props.className === 'dchat-route-action-btn' && n.props.children === 'model.route.action.tryDirect')
  assert.ok(tryDirect && typeof tryDirect.props.onClick === 'function')
  ;(tryDirect.props.onClick as () => void)()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(routeChanges, ['direct'])

  // Pinned direct offers resetAuto + useConverted
  const pinnedDirect = mount({ routeMode: 'direct', dshRoutePolicy: 'direct' })
  assert.ok(pinnedDirect.some(n => n.props.children === 'model.route.note.pinnedDirect'))
  const resetAuto = pinnedDirect.find(n => n.props.className === 'dchat-route-action-btn' && n.props.children === 'model.route.action.resetAuto')
  const useConverted = pinnedDirect.find(n => n.props.className === 'dchat-route-action-btn' && n.props.children === 'model.route.action.useConverted')
  assert.ok(resetAuto && useConverted)
  ;(useConverted.props.onClick as () => void)()
  await new Promise(resolve => setImmediate(resolve))
  ;(resetAuto.props.onClick as () => void)()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(routeChanges, ['direct', 'converted', 'auto'])

  // Blocked route shows blocked note and resetAuto only
  const blocked = mount({ routeMode: 'converted', dshRoutePolicy: 'direct', dshRouteBlocked: true })
  assert.ok(blocked.some(n => n.props.children === 'model.route.note.blocked'))
  assert.deepEqual(
    blocked.filter(n => n.props.className === 'dchat-route-action-btn').map(n => n.props.children),
    ['model.route.action.resetAuto'],
  )

  // Auto direct shows no route note card
  const autoDirect = mount({ routeMode: 'direct' })
  assert.equal(autoDirect.some(n => n.props.className === 'dchat-route-note'), false)
})
