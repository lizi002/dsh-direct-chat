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
})
