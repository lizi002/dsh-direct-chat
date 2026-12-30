import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { compileFunction } from 'node:vm'
import { transform } from 'esbuild'

const source = await readFile(new URL('./NativeSyncAction.tsx', import.meta.url), 'utf8')
const { code } = await transform(source, { loader: 'tsx', jsx: 'automatic', format: 'cjs' })
const evaluate = compileFunction(code, ['module', 'exports', 'require'])

type Node = { tag: unknown; props: Record<string, unknown> }
type Effect = { deps: readonly unknown[]; cleanup?: () => void }
type Instance = { state: unknown[]; refs: { current: unknown }[]; effects: Effect[] }

function isNode(value: unknown): value is Node {
  return typeof value === 'object' && value !== null && 'tag' in value && 'props' in value &&
    typeof value.props === 'object' && value.props !== null
}

function collectNodes(value: unknown): Node[] {
  if (Array.isArray(value)) return value.flatMap(collectNodes)
  if (!isNode(value)) return []
  return [value, ...collectNodes(value.props.children), ...collectNodes(value.props.footer)]
}

function mount(sessionAction: (id: string, action: string, body: unknown) => Promise<unknown>) {
  const instances = new Map<unknown, Instance>()
  let current: Instance | undefined
  let stateIndex = 0, refIndex = 0, effectIndex = 0
  const pendingEffects: (() => void)[] = []

  const react = {
    useState(initial: unknown) {
      const inst = current!
      const index = stateIndex++
      if (!(index in inst.state)) inst.state[index] = initial
      return [inst.state[index], (update: unknown) => {
        inst.state[index] = typeof update === 'function' ? (update as (v: unknown) => unknown)(inst.state[index]) : update
      }]
    },
    useRef(initial: unknown) {
      const inst = current!
      const index = refIndex++
      return inst.refs[index] ?? (inst.refs[index] = { current: initial })
    },
    useEffect(effect: () => (() => void) | undefined, deps: readonly unknown[]) {
      const inst = current!
      const index = effectIndex++
      const previous = inst.effects[index]
      if (previous?.deps.length === deps.length && deps.every((dep, i) => Object.is(dep, previous.deps[i]))) return
      pendingEffects.push(() => {
        previous?.cleanup?.()
        inst.effects[index] = { deps, cleanup: effect() }
      })
    },
  }

  const jsx = (tag: unknown, props: Node['props']): Node => ({ tag, props })
  const modules = new Map<string, unknown>([
    ['react', react],
    ['react/jsx-runtime', { jsx, jsxs: jsx, Fragment: 'Fragment' }],
    ['@deepseek-ai/dsh-client-ui-primitives', {
      Button: 'Button', IconBranchOutlineRegular: 'IconBranch', IconRefreshOutlineRegular: 'IconRefresh',
      Modal: 'Modal', StateDot: 'StateDot', Toast: 'Toast', Tooltip: 'Tooltip',
    }],
    ['./chat-api.mts', { sessionAction }],
    ['./TranscriptActivity.tsx', { toolIcons: {} }],
  ])

  const mod = { exports: {} as {
    NativeSyncAction: (props: Record<string, unknown>) => unknown
    NativeConflictBanner: (props: Record<string, unknown>) => unknown
  } }
  evaluate(mod, mod.exports, (id: string) => {
    if (!modules.has(id)) throw new Error(`Unexpected import: ${id}`)
    return modules.get(id)
  })

  function expand(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(expand)
    if (!isNode(value)) return value
    if (typeof value.tag === 'function') {
      let inst = instances.get(value.tag)
      if (!inst) {
        inst = { state: [], refs: [], effects: [] }
        instances.set(value.tag, inst)
      }
      const prev = current, ps = stateIndex, pr = refIndex, pe = effectIndex
      current = inst; stateIndex = 0; refIndex = 0; effectIndex = 0
      try {
        return expand((value.tag as (p: Record<string, unknown>) => unknown)(value.props))
      } finally {
        current = prev; stateIndex = ps; refIndex = pr; effectIndex = pe
      }
    }
    return {
      ...value,
      props: {
        ...value.props,
        ...(value.props.children !== undefined ? { children: expand(value.props.children) } : {}),
        ...(value.props.footer !== undefined ? { footer: expand(value.props.footer) } : {}),
      },
    }
  }

  let refreshes = 0
  let resolved = 0
  const render = (summary = { nativeConflict: true, busy: false, pending: null, ready: true }) => {
    const tree = expand(jsx(mod.exports.NativeSyncAction, {
      id: 'sess-1',
      summary,
      refreshHistory: () => { refreshes++ },
      t: (key: string) => key,
    }))
    while (pendingEffects.length) pendingEffects.shift()!()
    return collectNodes(tree)
  }
  const renderBanner = (props: Record<string, unknown> = {}) => {
    const tree = expand(jsx(mod.exports.NativeConflictBanner, {
      id: 'sess-1',
      active: true,
      busy: false,
      readOnly: false,
      refreshHistory: () => { refreshes++ },
      onResolved: () => { resolved++ },
      t: (key: string) => key,
      ...props,
    }))
    while (pendingEffects.length) pendingEffects.shift()!()
    return collectNodes(tree)
  }

  return { render, renderBanner, refreshes: () => refreshes, resolved: () => resolved }
}

test('NativeSyncAction lets users adopt the CLI branch from the conflict preview modal', async () => {
  const calls: Array<{ id: string; action: string }> = []
  let adoptStatus: 'adopted' | 'busy' = 'busy'
  const ui = mount(async (id, action) => {
    calls.push({ id, action })
    if (action === 'native-preview') {
      return { messages: [{ role: 'user', text: 'cli prompt' }, { role: 'assistant', text: 'cli reply' }] }
    }
    if (action === 'adopt-native') return { status: adoptStatus }
    return { status: 'current' }
  })

  // Open conflict preview modal.
  const trigger = ui.render().find(n => n.tag === 'Button')
  assert.ok(trigger)
  assert.equal(trigger.props['data-conflict'], 'true')
  await (trigger.props.onClick as () => Promise<void>)()
  ui.render()
  await setImmediate()

  // Preview loaded: Close + Adopt CLI history buttons are shown.
  let nodes = ui.render()
  const adoptBtn = nodes.find(n => n.tag === 'Button' && n.props.children === 'nativeSync.adopt')
  assert.ok(adoptBtn, 'Expected adopt button in conflict preview footer')

  // Busy response keeps modal open and surfaces alert without refreshing.
  await (adoptBtn.props.onClick as () => void)()
  await setImmediate()
  nodes = ui.render()
  assert.ok(nodes.some(n => n.tag === 'Modal'), 'Modal should stay open when adopt-native returns busy')
  assert.ok(nodes.some(n => n.tag === 'p' && n.props.role === 'alert' && n.props.children === 'nativeSync.adoptBusy'))
  assert.equal(ui.refreshes(), 0)

  // Successful adopt closes modal, shows adopted toast, and refreshes history.
  adoptStatus = 'adopted'
  const retryAdoptBtn = nodes.find(n => n.tag === 'Button' && n.props.children === 'nativeSync.adopt')
  assert.ok(retryAdoptBtn)
  await (retryAdoptBtn.props.onClick as () => void)()
  await setImmediate()
  nodes = ui.render({ nativeConflict: false, busy: false, pending: null, ready: true })
  assert.equal(nodes.some(n => n.tag === 'Modal'), false, 'Modal should close after adopting CLI history')
  assert.ok(nodes.some(n => n.tag === 'Toast' && n.props.text === 'nativeSync.adopted' && n.props.tone === 'success'))
  assert.equal(ui.refreshes(), 1)
  assert.deepEqual(calls.map(c => c.action), ['native-preview', 'adopt-native', 'adopt-native'])
})

test('NativeConflictBanner surfaces an inline sync prompt and keeps success toast after conflict clears', async () => {
  const calls: Array<{ id: string; action: string }> = []
  const ui = mount(async (id, action) => {
    calls.push({ id, action })
    if (action === 'native-preview') {
      return { messages: [{ role: 'user', text: 'cli prompt' }, { role: 'assistant', text: 'cli reply' }] }
    }
    if (action === 'adopt-native') return { status: 'adopted' }
    return { status: 'current' }
  })

  // Inactive banner renders nothing.
  assert.equal(ui.renderBanner({ active: false }).length, 0)

  // Active banner renders alert + review diff + 1-click sync buttons.
  let nodes = ui.renderBanner({ active: true })
  const banner = nodes.find(n => n.tag === 'div' && n.props.className === 'dchat-native-conflict' && n.props.role === 'alert')
  assert.ok(banner, 'Expected inline native conflict banner')
  const openBtn = nodes.find(n => n.tag === 'Button' && n.props.children === 'nativeSync.viewDiff')
  assert.ok(openBtn, 'Expected review diff button in banner')
  const syncNowBtn = nodes.find(n => n.tag === 'Button' && n.props.children === 'nativeSync.syncNow')
  assert.ok(syncNowBtn, 'Expected 1-click sync button in banner')

  // Open preview modal and adopt CLI history.
  ;(openBtn.props.onClick as () => void)()
  ui.renderBanner({ active: true })
  await setImmediate()
  nodes = ui.renderBanner({ active: true })
  const adoptBtn = nodes.find(n => n.tag === 'Button' && n.props.children === 'nativeSync.adopt')
  assert.ok(adoptBtn, 'Expected adopt button in banner preview modal')
  await (adoptBtn.props.onClick as () => void)()
  await setImmediate()

  // Once conflict clears (active: false), banner disappears while success toast stays visible.
  nodes = ui.renderBanner({ active: false })
  assert.equal(nodes.some(n => n.props.className === 'dchat-native-conflict'), false)
  assert.ok(nodes.some(n => n.tag === 'Toast' && n.props.text === 'nativeSync.adopted' && n.props.tone === 'success'))
  assert.equal(ui.resolved(), 1)
  assert.equal(ui.refreshes(), 1)
  assert.deepEqual(calls.map(c => c.action), ['native-preview', 'adopt-native'])

  // Read-only sessions can view CLI branch without showing adopt button.
  const ro = mount(async (_id, action) => action === 'native-preview'
    ? { messages: [{ role: 'user', text: 'u' }, { role: 'assistant', text: 'a' }] }
    : { status: 'unavailable' })
  let roNodes = ro.renderBanner({ active: true, readOnly: true })
  const viewBtn = roNodes.find(n => n.tag === 'Button' && n.props.children === 'nativeSync.view')
  assert.ok(viewBtn)
  ;(viewBtn.props.onClick as () => void)()
  ro.renderBanner({ active: true, readOnly: true })
  await setImmediate()
  roNodes = ro.renderBanner({ active: true, readOnly: true })
  assert.equal(roNodes.some(n => n.tag === 'Button' && n.props.children === 'nativeSync.adopt'), false)
})

test('NativeConflictBanner supports 1-click sync without opening modal and surfaces busy errors inline', async () => {
  const calls: string[] = []
  let status: 'busy' | 'adopted' = 'busy'
  const ui = mount(async (_id, action) => {
    calls.push(action)
    return action === 'adopt-native' ? { status } : { status: 'current' }
  })
  const conflictInfo = { kind: 'cli_shorter' as const, webTurns: 5, cliTurns: 3, divergedAtTurn: 4, divergedNativeIndex: 6 }
  let nodes = ui.renderBanner({ active: true, conflictInfo })
  assert.ok(nodes.some(n => n.tag === 'span' && n.props.children === 'nativeSync.conflictShorter'))
  const syncNowBtn = nodes.find(n => n.tag === 'Button' && n.props.children === 'nativeSync.syncNow')
  assert.ok(syncNowBtn)
  await (syncNowBtn.props.onClick as () => void)()
  await setImmediate()
  nodes = ui.renderBanner({ active: true, conflictInfo })
  assert.ok(nodes.some(n => n.props.className === 'dchat-native-conflict-error' && n.props.children === 'nativeSync.adoptBusy'))
  assert.equal(nodes.some(n => n.tag === 'Modal'), false)
  assert.equal(ui.resolved(), 0)

  status = 'adopted'
  const retryBtn = nodes.find(n => n.tag === 'Button' && n.props.children === 'nativeSync.syncNow')
  assert.ok(retryBtn)
  await (retryBtn.props.onClick as () => void)()
  await setImmediate()
  nodes = ui.renderBanner({ active: false, conflictInfo })
  assert.ok(nodes.some(n => n.tag === 'Toast' && n.props.text === 'nativeSync.adopted' && n.props.tone === 'success'))
  assert.equal(ui.resolved(), 1)
  assert.equal(ui.refreshes(), 1)
  assert.deepEqual(calls, ['adopt-native', 'adopt-native'])
})

test('NativeHistoryPreview anchors at divergedNativeIndex, shows summary badge, and expands earlier matching messages', async () => {
  const many = Array.from({ length: 12 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    text: `msg-${i}`,
  }))
  const conflict = { kind: 'user_diverged' as const, webTurns: 6, cliTurns: 6, divergedAtTurn: 5, divergedNativeIndex: 8 }
  const ui = mount(async (_id, action) => action === 'native-preview' ? { messages: many, conflict } : { status: 'current' })
  const openBtn = ui.renderBanner({ active: true }).find(n => n.tag === 'Button' && n.props.children === 'nativeSync.viewDiff')
  assert.ok(openBtn)
  ;(openBtn.props.onClick as () => void)()
  ui.renderBanner({ active: true })
  await setImmediate()

  let nodes = ui.renderBanner({ active: true })
  assert.ok(nodes.some(n => n.props.className === 'dchat-native-preview-summary' && n.props.children === 'nativeSync.diffSummaryDiverged'))
  const articles = nodes.filter(n => n.tag === 'article')
  assert.equal(articles.length, 5) // indices 7..11 (starts one message before divergedNativeIndex=8)
  assert.equal(articles[1].props['data-diverged'], 'true')
  const expandBtn = nodes.find(n => n.tag === 'Button' && n.props.children === 'nativeSync.previewLoadEarlierSame')
  assert.ok(expandBtn)
  ;(expandBtn.props.onClick as () => void)()
  nodes = ui.renderBanner({ active: true })
  assert.equal(nodes.filter(n => n.tag === 'article').length, 12)
})

test('NativeHistoryPreview paginates ultra-long CLI transcripts and loads earlier messages on demand', async () => {
  const many = Array.from({ length: 150 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    text: `msg-${i}`,
  }))
  const ui = mount(async (_id, action) => action === 'native-preview' ? { messages: many } : { status: 'current' })
  const openBtn = ui.renderBanner({ active: true }).find(n => n.tag === 'Button' && n.props.children === 'nativeSync.viewDiff')
  assert.ok(openBtn)
  ;(openBtn.props.onClick as () => void)()
  ui.renderBanner({ active: true })
  await setImmediate()

  let nodes = ui.renderBanner({ active: true })
  const articlesInitial = nodes.filter(n => n.tag === 'article')
  assert.equal(articlesInitial.length, 60)
  const loadEarlier = nodes.find(n => n.tag === 'Button' && n.props.children === 'nativeSync.previewLoadEarlier')
  assert.ok(loadEarlier, 'Expected load-earlier button for >60 messages')
  ;(loadEarlier.props.onClick as () => void)()
  nodes = ui.renderBanner({ active: true })
  assert.equal(nodes.filter(n => n.tag === 'article').length, 150)
  assert.equal(nodes.some(n => n.tag === 'Button' && n.props.children === 'nativeSync.previewLoadEarlier'), false)
})

test('NativeSyncAction hides adopt button when summary marks session readOnly', async () => {
  const ui = mount(async (_id, action) => action === 'native-preview'
    ? { messages: [{ role: 'user', text: 'u' }, { role: 'assistant', text: 'a' }] }
    : { status: 'unavailable' })
  const roSummary = { nativeConflict: true, busy: false, pending: null, ready: true, readOnly: true }
  const trigger = ui.render(roSummary).find(n => n.tag === 'Button')
  assert.ok(trigger)
  await (trigger.props.onClick as () => Promise<void>)()
  ui.render(roSummary)
  await setImmediate()
  const nodes = ui.render(roSummary)
  assert.ok(nodes.some(n => n.tag === 'Modal'))
  assert.equal(nodes.some(n => n.tag === 'Button' && n.props.children === 'nativeSync.adopt'), false)
})
