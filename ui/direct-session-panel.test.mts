import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { compileFunction } from 'node:vm'
import { build } from 'esbuild'
import type { Translate } from '@deepseek-ai/dsh-client-ui-slots'
import type { DescribeToolFn } from './direct-session-panel.mts'

function createMemoryStore<T>(initial: T) {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    set(next: T) {
      if (Object.is(value, next)) return
      value = next
      for (const listener of [...listeners]) listener()
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

function shallowEqual(left: Record<string, unknown> | undefined, right: Record<string, unknown> | undefined) {
  if (Object.is(left, right)) return true
  if (!left || !right) return false
  const leftKeys = Object.keys(left)
  const rightKeys = Object.keys(right)
  if (leftKeys.length !== rightKeys.length) return false
  return leftKeys.every(key => Object.hasOwn(right, key) && Object.is(left[key], right[key]))
}

const bundled = await build({
  entryPoints: [fileURLToPath(new URL('./direct-session-panel.mts', import.meta.url))],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'es2022',
  external: ['react', '@deepseek-ai/dsh-client-store'],
  write: false,
})
const modules = new Map<string, unknown>([
  ['react', { useEffect() {}, useState: (init: unknown) => [typeof init === 'function' ? init() : init, () => {}] }],
  ['@deepseek-ai/dsh-client-store', { createSnapshotStore: createMemoryStore, shallowEqual }],
])
const mod: { exports: typeof import('./direct-session-panel.mts') } = { exports: {} as typeof import('./direct-session-panel.mts') }
compileFunction(bundled.outputFiles[0].text, ['module', 'exports', 'require'])(
  mod,
  mod.exports,
  (name: string) => {
    if (!modules.has(name)) throw new Error(`Unexpected external require: ${name}`)
    return modules.get(name)
  },
)
const {
  agentActivityItems,
  createDirectSessionPanelController,
  createSessionPanelTranslator,
  jobActivityItems,
} = mod.exports

const zhT: Translate = (key: string, params?: Record<string, unknown>) => {
  const map: Record<string, string> = {
    panel: '直连会话',
    'sessionPanel.environment': '环境',
    'sessionPanel.subagents': '子智能体',
    'sessionPanel.jobs': '后台任务',
    'sessionPanel.collaboration': '协作',
    'agents.parallel': '并行任务',
    'activity.exitCode': '退出码 {code}',
    'permission.tool': '工具请求',
  }
  return (map[key] ?? key).replace(/\{(\w+)\}/g, (_, k: string) => String(params?.[k] ?? `{${k}}`))
}

const enT: Translate = (key: string, params?: Record<string, unknown>) => {
  const map: Record<string, string> = {
    panel: 'Direct conversations',
    'sessionPanel.environment': 'Environment',
    'sessionPanel.subagents': 'Subagents',
    'sessionPanel.jobs': 'Background jobs',
    'sessionPanel.collaboration': 'Collaboration',
    'agents.parallel': 'Parallel task',
    'activity.exitCode': 'Exit code {code}',
    'permission.tool': 'Tool request',
  }
  return (map[key] ?? key).replace(/\{(\w+)\}/g, (_, k: string) => String(params?.[k] ?? `{${k}}`))
}

const fakeDescribe: DescribeToolFn = tool => ({
  execution: tool.execution,
  locations: tool.locations ?? [],
  title: tool.title ?? undefined,
  command: tool.execution?.command,
  detailedCommand: Boolean(tool.execution?.stdout),
  summary: undefined,
})

test('agentActivityItems maps statuses, timed running agents, and goto actions', () => {
  const opened: string[] = []
  const items = agentActivityItems([
    { id: 'a1', name: 'Worker', status: 'running', startedAt: 12345, sessionId: 'child-1', detail: 'step 1' },
    { id: 'a2', name: 'Done', status: 'completed', detail: 'finished' },
    { id: 'a3', name: 'Wait', status: 'waiting' },
    { id: 'a4', name: 'Stop', status: 'cancelled' },
    { id: 'a5', name: 'Boom', status: 'failed' },
  ], id => opened.push(id), zhT)

  assert.equal(items[0].status, 'running')
  assert.equal(items[0].time, 12345)
  assert.equal(items[0].weight, undefined)
  assert.equal(items[0].action?.kind, 'goto')
  if (items[0].action?.kind === 'goto') items[0].action.onClick()
  assert.deepEqual(opened, ['child-1'])
  assert.equal(items[1].status, 'done')
  assert.equal(items[1].weight, 0)
  assert.equal(items[1].time, null)
  assert.equal(items[2].status, 'waiting')
  assert.equal(items[2].weight, undefined)
  assert.equal(items[3].status, 'canceled')
  assert.equal(items[3].weight, 0)
  assert.equal(items[4].status, 'failed')
  assert.equal(items[4].weight, 0)
})

test('jobActivityItems maps background jobs with expand action, weights, and exit code', () => {
  const items = jobActivityItems({
    id: 's1',
    ready: true,
    busy: false,
    pending: null,
    nativeConflict: false,
    stop: null,
    tools: [
      { toolCallId: 'j1', status: 'in_progress', execution: { command: 'npm test', background: true, stdout: 'ok' } },
      { toolCallId: 'j2', status: 'completed', execution: { command: 'ls', exitCode: 0 } },
      { toolCallId: 'j3', status: 'failed', execution: { command: 'exit 2', exitCode: 2 } },
    ],
  }, fakeDescribe, zhT)

  assert.equal(items.length, 3)
  assert.equal(items[0].id, 'job:j1')
  assert.equal(items[0].status, 'running')
  assert.equal(items[0].weight, undefined)
  assert.equal(items[0].text, 'npm test')
  assert.equal(items[0].action?.kind, 'expand')
  assert.equal(items[0].details?.statusText, undefined)
  assert.equal(items[1].status, 'done')
  assert.equal(items[1].weight, 0)
  assert.equal(items[1].time, '退出码 0')
  assert.equal(items[1].details?.statusText, undefined)
  assert.equal(items[2].status, 'failed')
  assert.equal(items[2].weight, 0)
  assert.equal(items[2].details?.statusText, '退出码 2')
})

test('createDirectSessionPanelController updates island counts and keeps environment first when reordering', () => {
  const controller = createDirectSessionPanelController()
  const release = controller.hub.hold('s1' as never)
  const unsubIsland = controller.island.subscribe(() => {})
  controller.syncSessionData('s1', {
    agents: [
      { id: 'a1', name: 'A1', status: 'running', startedAt: 1000 },
      { id: 'a2', name: 'A2', status: 'completed' },
    ],
    runtimeSummary: {
      id: 's1',
      ready: true,
      busy: true,
      pending: null,
      nativeConflict: false,
      stop: null,
      tools: [
        { toolCallId: 'j1', status: 'in_progress', execution: { command: 'watch', background: true } },
      ],
    },
    openChild: () => {},
    describeTool: fakeDescribe,
    t: zhT,
  })
  const parts = controller.island.getSnapshot().get('s1' as never)
  assert.ok(parts)
  assert.deepEqual(parts.map(p => [p.id, p.count]), [['subagents', 1], ['jobs', 1]])

  controller.moveSection('jobs', 'environment', 'before')
  assert.deepEqual(controller.sections.getSnapshot().map(s => s.id), ['environment', 'jobs', 'subagents', 'collaboration'])
  controller.moveSection('environment', 'jobs', 'after')
  assert.equal(controller.sections.getSnapshot()[0].id, 'environment')

  unsubIsland()
  release()
  controller.dispose()
})

test('createSessionPanelTranslator resolves zh and en native sessionPanel strings', () => {
  assert.equal(createSessionPanelTranslator(zhT)('panel.name'), '会话面板')
  assert.equal(createSessionPanelTranslator(zhT)('activity.badge.total', { count: 3 }), '共 3 项')
  assert.equal(createSessionPanelTranslator(enT)('panel.name'), 'Session panel')
  assert.equal(createSessionPanelTranslator(enT)('activity.badge.total', { count: 3 }), '3 total')
})

test('session-panel.css pins transcript scrollbar and aligns composer/chrome/aside with end inset', () => {
  const css = readFileSync(fileURLToPath(new URL('./session-panel.css', import.meta.url)), 'utf8')
  assert.match(css, /\.dchat:not\(\[data-blank\]\)\s+\.dchat-scroll-body\s*\{[^}]*padding-inline-end:\s*0\s*;/s)
  assert.match(css, /\.dchat:not\(\[data-blank\]\)\s+\.dchat-transcript\s*\{[^}]*padding-inline-end:\s*var\(--dsh-chat-end-inset,\s*0px\)/s)
  assert.match(css, /\.dchat:not\(\[data-blank\]\)\s+\.dchat-input-region\[data-composer-seat\]\s*\{[^}]*--dsh-chat-end-inset:\s*inherit;[^}]*padding-inline-end:\s*calc\(var\(--dsh-chat-end-inset,\s*0px\)\s*\+\s*var\(--dchat-scrollbar-gutter,\s*0px\)\)/s)
  assert.match(css, /\.dchat-panel-frame\s*>\s*\[data-chat-aside\]\s*\{[^}]*right:\s*var\(--dchat-scrollbar-gutter,\s*0px\);[^}]*inset-inline-end:\s*var\(--dchat-scrollbar-gutter,\s*0px\);[^}]*margin-inline-end:\s*0;/s)
  assert.match(css, /\.dchat-transcript-chrome\s*\{[^}]*inset-inline-end:\s*calc\(var\(--dsh-chat-end-inset,\s*0px\)\s*\+\s*var\(--dchat-scrollbar-gutter,\s*0px\)\)/s)
})

test('DirectSessionPanel and PanelView are keyed by sessionId so dock probes rebind on session switch', () => {
  const directChat = readFileSync(fileURLToPath(new URL('./DirectChat.tsx', import.meta.url)), 'utf8')
  const sessionPanel = readFileSync(fileURLToPath(new URL('./SessionPanel.tsx', import.meta.url)), 'utf8')
  assert.match(directChat, /<DirectSessionPanel\s+key=\{target\.id\}\s+sessionId=\{target\.id\}/)
  assert.match(sessionPanel, /<PanelView\s+key=\{sessionId\}\s+sessionId=\{brandedId\}/)
})
