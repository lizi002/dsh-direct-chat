import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { compileFunction } from 'node:vm'
import { transformSync } from 'esbuild'
import { connectSidebarChildren, sidebarActionsSlot, sidebarDirectorySlot, sidebarHoverSlot, sidebarLeadingSlot, sidebarTrailingSlot, type DirectorySlots } from './sidebar-directory-flow.mts'
import { replaceExact } from './workspace-browser-build.mts'

test('merged sidebar tracks the native directory picker and its injected services', () => {
  let winner: ReturnType<DirectorySlots['entriesOfSlot']>[number] | undefined
  let notify: (()=>void) | undefined
  let mounted: { options:Parameters<DirectorySlots['register']>[0]; component:unknown } | undefined
  const current = () => mounted
  const slots:DirectorySlots = {
    entriesOfSlot(name) {
      assert.equal(name, 'sidebar.workspaces.directoryFlow')
      return winner ? [winner] : []
    },
    subscribe(name, fn) { notify = fn; return () => { notify = undefined } },
    register(options, component) {
      assert.equal(options.name, sidebarDirectorySlot)
      assert.equal(mounted, undefined)
      mounted = { options, component }
      return () => { mounted = undefined }
    },
  }
  const dispose = connectSidebarChildren(slots, sidebarDirectorySlot)
  assert.equal(mounted, undefined)
  for (const kind of ['web', 'desktop']) {
    winner = { component: () => kind, inject: () => ({ kind }) }
    assert.ok(notify)
    notify()
    const entry = current()
    assert.ok(entry)
    assert.equal(entry.component, winner.component)
    assert.equal(entry.options.inject, winner.inject)
  }
  winner = undefined
  assert.ok(notify)
  notify()
  assert.equal(mounted, undefined)
  dispose()
  assert.equal(notify, undefined)
})

for (const [target, native] of [
  [sidebarActionsSlot, 'sidebar.workspaces.session.row.action'],
  [sidebarLeadingSlot, 'sidebar.session.row.leading'],
  [sidebarTrailingSlot, 'sidebar.session.row.trailing'],
  [sidebarHoverSlot, 'sidebar.session.row.hover'],
] as const) test(`${native} keeps order, injection and one live registration per elected id`, () => {
  const archive = { component: 'archive', options: { id: 'archive', order: 100 }, inject: () => ({}), locale: 'workspace' }
  const pin = { component: 'pin', options: { id: 'pin', order: 200 }, inject: () => ({}), locale: 'other' }
  let entries = [archive, pin]
  let refresh: () => void = () => assert.fail('not subscribed')
  const mounted = new Map<string, unknown>()
  const dispose = connectSidebarChildren({
    entriesOfSlot(name) {
      assert.equal(name, native)
      return entries
    },
    subscribe(name, fn) {
      assert.equal(name, native)
      refresh = fn
      return () => {}
    },
    register({ name, id, order, inject, locale }, component) {
      assert.equal(name, target)
      assert.ok(id && !mounted.has(id))
      assert.equal(order, id === 'pin' ? 200 : 100)
      assert.equal(inject, id === 'pin' ? pin.inject : archive.inject)
      assert.equal(locale, id === 'pin' ? pin.locale : archive.locale)
      mounted.set(id, component)
      return () => mounted.delete(id)
    },
  }, target)
  refresh()
  assert.deepEqual([...mounted.values()], ['archive', 'pin'])
  entries = [{ ...pin, component: 'new pin' }]
  refresh()
  assert.deepEqual([...mounted.values()], ['new pin'])
  dispose()
  assert.equal(mounted.size, 0)
})

test('rc.3 row mounts the mirrored leading seat only for its own idle session', () => {
  const require = createRequire(import.meta.url)
  const rows = readFileSync(require.resolve('@deepseek-ai/dsh-client-ui-workspace/src/client/rows/Rows.tsx'), 'utf8')
  const build = readFileSync(new URL('./build.mts', import.meta.url), 'utf8')
  const merged = readFileSync(new URL('./MergedWorkspaceBrowser.tsx', import.meta.url), 'utf8')
  const statementEnd = build.indexOf("'Keep native session logo visible while running')")
  assert.ok(statementEnd > 0)
  const statement = build.slice(build.lastIndexOf('source = ', statementEnd), build.indexOf('\n', statementEnd))
  const patched: string = compileFunction(`${statement}\nreturn source`, ['source', 'replaceExact'])(rows, replaceExact)

  const slotStart = patched.indexOf('<span className={css.slot}>', patched.indexOf('export function SessionNodeItem'))
  const slotEnd = patched.indexOf('\n      </span>', slotStart)
  assert.ok(slotStart >= 0 && slotEnd > slotStart)
  const statusFn = patched.slice(patched.indexOf('function sessionStatuses('), patched.indexOf('/** Primary status dot'))
  const ownerGuard = merged.slice(merged.indexOf('function hasSessionId('), merged.indexOf('function isRowOwner('))
  const bridge = merged.slice(merged.indexOf('const renderChild:'), merged.indexOf('  const props = {'))
  const { code } = transformSync(`
    ${statusFn}
    ${ownerGuard}
    ${bridge}
    function renderLeading(node) {
      const row = node, renderSlot = renderChild
      const statuses = sessionStatuses(node, key => key)
      const primaryStatus = statuses[0], showStatus = primaryStatus.state !== 'idle'
      return (${patched.slice(slotStart, slotEnd)}\n</span>)
    }
  `, { loader: 'tsx', jsxFactory: 'element', jsxFragment: 'Fragment' })
  const slotCalls: unknown[] = []
  const Fragment = Symbol('Fragment')
  const bindings = {
    nativeDirectorySlot: 'sidebar.workspaces.directoryFlow', sidebarLeadingSlot,
    css: { slot: 'slot', visuallyHidden: 'visuallyHidden' },
    DirectChatFishLogo: 'fish', SessionStatusDots: 'dots', Fragment,
    element: (type: unknown, props: { className?: string; statuses?: { state: string }[] }, ...children: unknown[]) => (
      type === 'dots' ? props.statuses?.[0]?.state
        : type === 'fish' ? 'fish' : children
    ),
    renderSlot: (name: string, owner: object) => {
      slotCalls.push([name, owner])
      return 'contributions'
    },
  }
  const { renderLeading, renderChild } = compileFunction(`${code}\nreturn { renderLeading, renderChild }`, Object.keys(bindings))(...Object.values(bindings))
  const check = (id: string, flags: object, expected: string[], calls: unknown[] = []) => {
    assert.deepEqual(renderLeading({ id, runningSubagentCount: 0, ...flags }).flat(Infinity).filter(Boolean), expected)
    assert.deepEqual(slotCalls.splice(0), calls)
  }
  check('first', {}, ['contributions'], [[sidebarLeadingSlot, { sessionId: 'first' }]])
  check('second', {}, ['contributions'], [[sidebarLeadingSlot, { sessionId: 'second' }]])
  check('first', { running: true }, ['fish', 'status.running'])
  check('second', { runningSubagentCount: 1 }, ['fish', 'status.subagentsRunning.one'])
  check('first', { pendingInteraction: 'approval', running: true }, ['warning'])
  check('first', { completed: true }, ['done'])
  check('first', { completed: true, failed: true }, ['error'])
  check('first', { archived: true, running: true }, [])
  check('second', { blank: true }, [])
  assert.equal(renderChild('sidebar.session.row.leading', {}), null)
  assert.equal(renderChild('sidebar.session.row.leading', { sessionId: 123 }), null)
  assert.deepEqual(slotCalls, [])
})
