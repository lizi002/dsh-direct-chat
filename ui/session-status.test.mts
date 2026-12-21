import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { compileFunction } from 'node:vm'
import { transform } from 'esbuild'
import { usageEndpoint } from './account-report.mts'
import { accountRemainingPercent, contextPercent, modelAccountWindow, modelAccountWindows, accountLimitGroups, sessionStatus, summaryAccountWindows, transcriptCounts, turnTokenUsage } from './session-status.mts'

test('derives turn and context readings from available CLI measurements', () => {
  const status = sessionStatus({ inputTokens: 75, outputTokens: 5, cacheReadTokens: 15, cacheWriteTokens: 10,
    turnMs: 500, tps: 10 }, { used: 120, size: 1000 }, 'claude')
  assert.equal(status.total, 80)
  assert.equal(status.uncachedInput, 50)
  assert.equal(status.cacheHit, 0.2)
  assert.equal(status.turnMs, 500)
  assert.equal(status.tps, 10)
  assert.equal(status.reasoning, undefined)
  assert.deepEqual(status.context, { used: 120, size: 1000, percent: 12, estimated: false })
})

test('keeps partial usage and rejects unsupported ratios or invalid values', () => {
  const legacy = sessionStatus({ outputTokens: 0, cacheReadTokens: 0, tps: 0 }, { used: 0, size: 512 })
  assert.equal(legacy.output, 0)
  assert.equal(legacy.tps, 0)
  assert.equal(legacy.total, undefined)
  assert.equal(legacy.cacheHit, undefined)
  assert.deepEqual(legacy.context, { used: 0, size: 512, percent: 0, estimated: false })
  const malformed = sessionStatus({ inputTokens: 10, cacheReadTokens: 11, outputTokens: -1, tps: Infinity }, { used: 0, size: 0 })
  assert.equal(malformed.cacheHit, undefined)
  assert.equal(malformed.output, undefined)
  assert.equal(malformed.tps, undefined)
  assert.equal(malformed.uncachedInput, undefined)
  assert.deepEqual(malformed.context, { used: 0, size: undefined, percent: undefined, estimated: false })
})

test('nonzero usage in a large context is not rounded down to an empty window', () => {
  assert.equal(sessionStatus({}, { used: 120, size: 1000000 }, 'claude').context?.percent, 0.012)
  assert.equal(sessionStatus({ contextUsed: 1, contextSize: 100000 }).context?.percent, 0.001)
})

test('historical context keeps either metric, prefers independently reported live values, and clamps the ring', () => {
  assert.deepEqual(sessionStatus({ contextUsed: 123 }).context,
    { used: 123, size: undefined, percent: undefined, estimated: false })
  assert.deepEqual(sessionStatus({ contextSize: 512 }).context,
    { used: undefined, size: 512, percent: undefined, estimated: false })
  assert.deepEqual(sessionStatus({ contextUsed: 120, contextSize: 100, contextEstimated: true }, { size: 100 }).context,
    { used: 120, size: 100, percent: 100, estimated: true })
  assert.deepEqual(sessionStatus({ contextUsed: 120, contextSize: 100, contextEstimated: true }, { used: 81 }).context,
    { used: 81, size: 100, percent: 81, estimated: false })
  assert.equal(sessionStatus({ contextUsed: -1, contextSize: 0 }).context, undefined)
})

test('reasoning is an output subset and Codex cache reads can resolve uncached input', () => {
  const metrics = { inputTokens: 100, cacheReadTokens: 80, outputTokens: 30, reasoningTokens: 19 }
  assert.equal(sessionStatus(metrics, undefined, 'codex').uncachedInput, 20)
  assert.equal(sessionStatus(metrics, undefined, 'codex').reasoning, 19)
  assert.equal(sessionStatus(metrics, undefined, 'codex').total, 130)
  assert.equal(sessionStatus(metrics, undefined, 'agy').reasoning, 19)
  assert.equal(sessionStatus(metrics, undefined, 'agy').uncachedInput, undefined)
  assert.equal(sessionStatus({ ...metrics, reasoningTokens: 31 }).reasoning, undefined)
})

test('maps reported CLI buckets to the native turn panel without adding reasoning to the total', () => {
  const metrics = { inputTokens: 100, outputTokens: 30, cacheReadTokens: 60, cacheWriteTokens: 10, reasoningTokens: 5 }
  assert.deepEqual(turnTokenUsage(sessionStatus(metrics, undefined, 'claude')), {
    uncachedInputTokens: 30,
    outputTokens: 30,
    totalTokens: 130,
    cacheReadTokens: 60,
    cacheWriteTokens: 10,
    reasoningTokens: 5,
  })
  const { cacheWriteTokens, ...noCacheWrite } = metrics
  assert.deepEqual(turnTokenUsage(sessionStatus(noCacheWrite, undefined, 'codex')), {
    uncachedInputTokens: 40,
    outputTokens: 30,
    totalTokens: 130,
    cacheReadTokens: 60,
    cacheWriteTokens: undefined,
    reasoningTokens: 5,
  })
  assert.equal(turnTokenUsage(sessionStatus(noCacheWrite, undefined, 'agy')), undefined)
  assert.equal(turnTokenUsage(sessionStatus({ inputTokens: 100, outputTokens: 30 }, undefined, 'claude')), undefined)
  assert.equal(turnTokenUsage(sessionStatus({ outputTokens: 30 }, undefined, 'codex')), undefined)
})

test('account quota keeps all time windows together by pool ID and separates same-name pools', () => {
  const pool = { poolId: 'main', poolLabel: 'Provider' }
  const limits = [
    { ...pool, label: 'Provider 5h', windowLabel: '5h', usedPercent: 0 },
    { ...pool, label: 'Provider 7d', windowLabel: '7d', usedPercent: 85 },
    { ...pool, label: 'Provider 30d', windowLabel: '30d', usedPercent: 95 },
    { poolId: 'separate', poolLabel: 'Provider', label: 'Provider 7d', windowLabel: '7d', usedPercent: 70 },
    { poolId: 'model', poolLabel: 'Model quota', label: 'Model quota 7d', windowLabel: '7d', usedPercent: 25 },
    { label: 'Legacy quota', usedPercent: 40 },
  ]
  assert.deepEqual(accountLimitGroups(limits), [
    { key: 'pool:main', name: 'Provider', windows: limits.slice(0, 3) },
    { key: 'pool:separate', name: 'Provider', windows: [limits[3]] },
    { key: 'pool:model', name: 'Model quota', windows: [limits[4]] },
    { key: 'row:5', name: 'Legacy quota', windows: [limits[5]] },
  ])
})

test('counts transcript activity separately from replies without counting tool-only messages as answers', () => {
  assert.deepEqual(transcriptCounts([
    {role:'user',text:'Question'}, {role:'assistant',text:'Checking',phase:'commentary',tools:[{}]},
    {role:'assistant',text:'',tools:[{},{}]}, {role:'assistant',text:'Answer'},
  ]), {turns:1,replies:1,commentary:1,tools:3})
})

test('status bar selects quota for the chosen model and leaves unrelated pools in the panel', () => {
  const row=(id: string,name: string,used: number,windowLabel='weekly')=>({poolId:id,poolLabel:name,usedPercent:used,windowLabel})
  const limits=[row('0','Gemini Models',8.4),row('0','Gemini Models',0,'5h'),
    row('1','Claude and GPT models',0),row('2','Gemini 4 Argon',49.1)]
  const remaining=(model: string | undefined)=>modelAccountWindow('agy',model,undefined,limits)?.remaining
  assert.equal(remaining('gemini-4-hydrogen'),91.6)
  assert.equal(remaining('gemini-4-argon'),50.9)
  assert.equal(remaining('claude-opus-5-5'),100)
  assert.equal(remaining('gemini-pro-orchestrator-g1-pro'),undefined)
  assert.equal(remaining('auto'),undefined)
  assert.equal(remaining(undefined),undefined)
  const cc=[row('subscription','Claude',13),row('model:Opus','Opus',95),row('model:Sonnet','Sonnet',21)]
  assert.equal(modelAccountWindow('claude','claude-sonnet-5-5',undefined,cc)?.remaining,79)
  assert.equal(modelAccountWindow('claude','haiku',undefined,cc)?.remaining,87)
  assert.equal(modelAccountWindow('codex','gpt-x',undefined,[row('codex','Codex',80)]),undefined)
  assert.equal(modelAccountWindow('codex','gpt-x',undefined,[row('gpt-x','Model quota',5)])?.remaining,95)
})

test('remaining quota preserves unknown values and handles full and exhausted windows', () => {
  assert.equal(accountRemainingPercent(8.4),91.6)
  assert.equal(accountRemainingPercent(0),100)
  assert.equal(accountRemainingPercent(100),0)
  assert.equal(accountRemainingPercent(105),0)
  assert.equal(accountRemainingPercent(undefined),undefined)
})

test('summaryAccountWindows shows fallback quota for AGY orchestrator, Codex default pool, and multi-pool engines', () => {
  const row = (poolId: string, poolLabel: string, usedPercent: number, windowLabel = 'weekly') =>
    ({ poolId, poolLabel, usedPercent, windowLabel })
  const agyLimits = [
    row('0:Gemini Models', 'Gemini Models', 18, '5h'),
    row('0:Gemini Models', 'Gemini Models', 42, 'weekly'),
    row('1:Claude and GPT', 'Claude and GPT', 5, '5h'),
  ]
  assert.deepEqual(
    summaryAccountWindows('agy', 'gemini-pro-orchestrator-neon', 'Gemini Orchestrator', agyLimits),
    [
      { remaining: 82, pool: 'Gemini Models', window: '5h' },
      { remaining: 58, pool: 'Gemini Models', window: 'weekly' },
    ],
  )
  assert.deepEqual(
    summaryAccountWindows('codex', 'gpt-6.2-sol', 'GPT-6.2 Sol', [
      row('other', 'Other', 10, '5h'),
      row('codex', 'Codex', 25, '5h'),
      row('codex', 'Codex', 40, '7d'),
    ]),
    [
      { remaining: 75, pool: 'Codex', window: '5h' },
      { remaining: 60, pool: 'Codex', window: '7d' },
    ],
  )
  assert.deepEqual(
    summaryAccountWindows('agy', 'auto', undefined, [
      row('a', 'Pool A', 15, '5h'),
      row('b', 'Pool B', 70, '5h'),
    ]),
    [{ remaining: 30, pool: 'Pool B', window: '5h' }],
  )
  assert.deepEqual(
    summaryAccountWindows('custom', 'm', undefined, [row('only', 'Only', 20, '5h')]),
    [{ remaining: 80, pool: 'Only', window: '5h' }],
  )
})

type Node = { tag: unknown; props: Record<string, unknown> }
type Effect = { deps: readonly unknown[]; cleanup?: () => void }
function isNode(value: unknown): value is Node {
  return typeof value === 'object' && value !== null && 'tag' in value && 'props' in value &&
    typeof value.props === 'object' && value.props !== null
}
function nodes(value: unknown): Node[] {
  if (Array.isArray(value)) return value.flatMap(nodes)
  if (!isNode(value)) return []
  return [value, ...nodes(value.props.children)]
}

test('SessionStatus renders clickable buttons for all pills, uses idle mode, and refreshes quota on turn stop', async () => {
  const source = await readFile(new URL('./SessionStatus.tsx', import.meta.url), 'utf8')
  const { code } = await transform(source, { loader: 'tsx', jsx: 'automatic', format: 'cjs' })
  const evaluate = compileFunction(code, ['module', 'exports', 'require', 'document'])

  const instanceState = new Map<string, { state: unknown[]; refs: { current: unknown }[]; effects: Effect[] }>()
  let activePath = ''
  let sIdx = 0, rIdx = 0, eIdx = 0
  const pendingEffects: (() => void)[] = []
  const getInst = (key: string) => {
    let inst = instanceState.get(key)
    if (!inst) {
      inst = { state: [], refs: [], effects: [] }
      instanceState.set(key, inst)
    }
    return inst
  }
  const hookReact = {
    useCallback: <T,>(fn: T) => fn,
    useMemo: <T,>(fn: () => T) => fn(),
    useId: () => 'stat-id',
    useSyncExternalStore: (_sub: unknown, getSnap: () => unknown) => getSnap(),
    useState(initial: unknown) {
      const inst = getInst(activePath)
      const index = sIdx++
      if (!(index in inst.state)) inst.state[index] = initial
      return [inst.state[index], (update: unknown) => {
        inst.state[index] = typeof update === 'function' ? (update as (v: unknown) => unknown)(inst.state[index]) : update
      }]
    },
    useRef(initial: unknown) {
      const inst = getInst(activePath)
      const index = rIdx++
      return inst.refs[index] ?? (inst.refs[index] = { current: initial })
    },
    useEffect(effect: () => (() => void) | undefined, deps: readonly unknown[]) {
      const inst = getInst(activePath)
      const index = eIdx++
      const prev = inst.effects[index]
      if (prev?.deps.length === deps.length && deps.every((dep, i) => Object.is(dep, prev.deps[i]))) return
      pendingEffects.push(() => {
        prev?.cleanup?.()
        inst.effects[index] = { deps, cleanup: effect() }
      })
    },
    useLayoutEffect() {},
  }
  const jsx = (tag: unknown, props: Node['props']): Node => ({ tag, props })
  let observedMode: string | undefined
  let refreshCount = 0
  const primitives = new Proxy({}, {
    get: (_, name) => name === 'useDismissOnOutsidePointer' ? () => {} : name,
  })
  const modules = new Map<string, unknown>([
    ['react', hookReact],
    ['react/jsx-runtime', { jsx, jsxs: jsx, Fragment: 'Fragment' }],
    ['react-dom', { createPortal: (child: unknown) => child }],
    ['@deepseek-ai/dsh-client-ui-primitives', primitives],
    ['@deepseek-ai/dsh-client-ui-chat/src/client/chat/StatsPills.tsx', { formatDuration: (ms: number) => `${ms}ms` }],
    ['@deepseek-ai/dsh-client-ui-chat/src/client/chat/token-format.ts', {
      formatCacheHitPercent: (hit: number, total: number) => total ? String(Math.round(hit * 100 / total)) : null,
      formatExactTokens: (n: number) => String(n),
      formatTokens: (n: number) => String(n),
    }],
    ['@deepseek-ai/dsh-client-ui-chat/src/client/chat/StatsPills.module.css', { anchor: 'anchor', pill: 'pill', label: 'label', sep: 'sep' }],
    ['@deepseek-ai/dsh-client-ui-chat/src/client/chat/stat-dialog.module.css', {
      panel: 'panel', title: 'title', titleLabel: 'titleLabel', titleValue: 'titleValue', titleRule: 'titleRule', details: 'details', reasoning: 'reasoning',
    }],
    ['./status-report.tsx', {
      AccountReport: 'AccountReport',
      useContextReport: () => ({ categories: [], used: 200, size: 1000 }),
      useAccountReport: (_endpoint: unknown, _engine: unknown, _profile: unknown, mode: string) => {
        observedMode = mode
        return {
          report: { status: 'available', limits: [{ label: '5h', usedPercent: 25 }], observedAt: 1000 },
          refreshing: false, failed: false, canRefresh: true,
          refresh: () => { refreshCount++ },
        }
      },
    }],
    ['./account-report.mts', { usageEndpoint }],
    ['./session-status.mts', { contextPercent, modelAccountWindows, summaryAccountWindows, sessionStatus, transcriptCounts }],
  ])
  const mod: { exports: Record<string, unknown> } = { exports: {} }
  evaluate(mod, mod.exports, (name: string) => {
    assert.ok(modules.has(name), `Unexpected module: ${name}`)
    return modules.get(name)
  }, Object.assign(new EventTarget(), { body: {} }))
  const SessionStatus = mod.exports.SessionStatus as (props: Record<string, unknown>) => unknown

  const renderTree = (props: Record<string, unknown>) => {
    const expand = (node: unknown, path: string): unknown => {
      if (Array.isArray(node)) return node.map((child, i) => expand(child, `${path}[${i}]`))
      if (!isNode(node)) return node
      if (typeof node.tag === 'function') {
        activePath = path
        sIdx = rIdx = eIdx = 0
        const out = (node.tag as (p: Record<string, unknown>) => unknown)(node.props)
        return expand(out, path)
      }
      return { ...node, props: { ...node.props, children: expand(node.props.children, `${path}.c`) } }
    }
    const root = expand(jsx(SessionStatus, props), 'root')
    for (const run of pendingEffects.splice(0)) run()
    return nodes(root)
  }

  let perfMode = 'compact'
  const baseProps = {
    sessionId: 's1',
    engine: 'codex',
    profileId: 'default',
    engineReady: true,
    busy: true,
    model: 'gpt-6.2-sol',
    messages: [{ role: 'user', text: 'hi' }, { role: 'assistant', text: 'ok' }],
    usage: { used: 200, size: 1000 },
    metrics: { inputTokens: 100, outputTokens: 30, cacheReadTokens: 60, tps: 20, turnMs: 500 },
    settings: { subscribe: () => () => {}, getSnapshot: () => ({ value: { performanceUsage: perfMode } }) },
    t: (key: string, params?: Record<string, unknown>) => `${key}:${JSON.stringify(params ?? {})}`,
  }

  // Cold/reopened sessions (engineReady: false) still request 'idle' so quota displays without clicking.
  const coldTree = renderTree({ ...baseProps, engineReady: false })
  assert.equal(observedMode, 'idle')
  assert.equal(refreshCount, 0)
  for (const stat of ['activity', 'usage', 'context', 'account']) {
    const anchor = coldTree.find(n => n.props['data-dchat-stat'] === stat)
    assert.ok(anchor, `Missing stat anchor ${stat}`)
    const btn = nodes(anchor).find(n => n.tag === 'button')
    assert.ok(btn && btn.props['aria-haspopup'] === 'dialog', `Stat ${stat} should render a clickable dialog button in compact mode`)
  }
  // Context ring must be wrapped inside .dchat-context-ring so dsh-claude-style does not claim the button.
  const contextAnchor = coldTree.find(n => n.props['data-dchat-stat'] === 'context')
  const contextBtn = contextAnchor ? nodes(contextAnchor).find(n => n.tag === 'button') : undefined
  assert.ok(contextBtn)
  assert.equal(nodes(contextBtn).some(n => n.props.className === 'dchat-context-ring'), true)
  const directContextBtnKids = Array.isArray(contextBtn.props.children) ? contextBtn.props.children : [contextBtn.props.children]
  assert.equal(directContextBtnKids.some(c => isNode(c) && c.tag === 'svg'), false)

  // Finishing the busy turn on the same session refreshes quota once.
  renderTree({ ...baseProps, busy: false })
  assert.equal(refreshCount, 1)

  // Detailed mode without sessionTokens also uses StatusPill (never TurnUsagePanel).
  perfMode = 'detailed'
  const detailedTree = renderTree({ ...baseProps, busy: false })
  const usageAnchor = detailedTree.find(n => n.props['data-dchat-stat'] === 'usage')
  const usageBtn = usageAnchor ? nodes(usageAnchor).find(n => n.tag === 'button') : undefined
  assert.ok(usageBtn, 'Detailed usage pill should render via StatusPill')
  assert.equal(refreshCount, 1)

  // Clicking activity, usage, and context wraps <dl> inside .dchat-stat-panel-body and tags native data attrs.
  for (const [stat, attr] of [['activity', 'data-session-stats-details'], ['usage', 'data-session-stats-usage'], ['context', null]] as const) {
    const current = renderTree({ ...baseProps, busy: false })
    const anchor = current.find(n => n.props['data-dchat-stat'] === stat)
    const btn = anchor ? nodes(anchor).find(n => n.tag === 'button') : undefined
    assert.ok(btn && typeof btn.props.onClick === 'function')
    ;(btn.props.onClick as () => void)()
    const opened = renderTree({ ...baseProps, busy: false })
    const dialog = opened.find(n => n.props['data-stat-panel'] === stat)
    assert.ok(dialog, `Missing open dialog for ${stat}`)
    const directKids = Array.isArray(dialog.props.children) ? dialog.props.children : [dialog.props.children]
    assert.equal(directKids.some(c => isNode(c) && c.tag === 'dl'), false, `${stat} dialog must not have direct <dl> child`)
    assert.equal(directKids.some(c => isNode(c) && c.props.className === 'dchat-stat-panel-body'), true)
    if (attr) {
      const dlNodes = nodes(dialog).filter(n => n.tag === 'dl')
      assert.ok(dlNodes.length > 0 && dlNodes.every(dl => dl.props[attr] === ''), `${stat} <dl> should carry ${attr}`)
    }
  }

  // Clicking account pill switches hook mode to 'open'.
  const latestTree = renderTree({ ...baseProps, busy: false })
  const accountAnchor = latestTree.find(n => n.props['data-dchat-stat'] === 'account')
  const accountBtn = accountAnchor ? nodes(accountAnchor).find(n => n.tag === 'button') : undefined
  assert.ok(accountBtn && typeof accountBtn.props.onClick === 'function')
  ;(accountBtn.props.onClick as () => void)()
  renderTree({ ...baseProps, busy: false })
  assert.equal(observedMode, 'open')

  // Switching to another idle session must NOT spuriously refresh on session change.
  renderTree({ ...baseProps, sessionId: 's2', busy: false })
  assert.equal(refreshCount, 1)
})
