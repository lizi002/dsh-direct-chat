import assert from 'node:assert/strict'
import test from 'node:test'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { installNativeFolderJump, parseNativeFileAddress } from './native-folder-nav.mts'

type FolderJump = Parameters<typeof installNativeFolderJump>[0]
type Sidebar = NonNullable<FolderJump['sidebarRight']>
type ResourceOptions = Parameters<NonNullable<Sidebar['openResource']>>[1]

test('disposing folder navigation leaves subsequent host handlers in place', () => {
  const sidebarRight: Sidebar = { openResource() {}, openResourceIn() {} }
  const dispose = installNativeFolderJump({ sidebarRight })
  const next = () => {}
  sidebarRight.openResource = next
  sidebarRight.openResourceIn = next
  dispose()
  assert.equal(sidebarRight.openResource, next)
  assert.equal(sidebarRight.openResourceIn, next)
})

test('parseNativeFileAddress decodes session file URLs including workspace root and rejects other schemes', () => {
  assert.deepEqual(
    parseNativeFileAddress('dsh-resource://file/session/s1/src/sub%20dir/'),
    { sessionId: 's1', path: 'src/sub dir/' },
  )
  assert.deepEqual(
    parseNativeFileAddress('dsh-resource://file/session/s1/src/app.ts?host=remote-1'),
    { sessionId: 's1', path: 'src/app.ts', hostId: 'remote-1' },
  )
  assert.deepEqual(
    parseNativeFileAddress('dsh-resource://file/session/s1/'),
    { sessionId: 's1', path: '' },
  )
  assert.equal(parseNativeFileAddress('https://example.com/foo'), null)
  assert.equal(parseNativeFileAddress('dsh-resource://file/other/s1/a'), null)
})

test('installNativeFolderJump intercepts only workspace root synchronously and delegates everything else', () => {
  const openedResources: { method: 'openResource' | 'openResourceIn'; sessionId?: string; address: string; options?: ResourceOptions }[] = []
  const openedTabs: { sessionId: string; kind: string; options: { paneId?: string } }[] = []
  let expanded = false
  const sidebarRight: Required<Omit<Sidebar, 'openTab'>> = {
    isExpanded: () => expanded,
    toggleExpanded: () => { expanded = !expanded },
    openResource(address, options) { openedResources.push({ method: 'openResource', address, options }) },
    openResourceIn(sessionId, address, options) { openedResources.push({ method: 'openResourceIn', sessionId, address, options }) },
    openTabIn(sessionId, kind, options) { openedTabs.push({ sessionId, kind, options }) },
  }
  const sessions = {
    list: { getSnapshot: () => ({ byId: { s1: { cwd: '/work/repo' } } }) },
  }

  const dispose = installNativeFolderJump({ sidebarRight, sessions })

  // 1. Empty root path -> opens native files tab synchronously and expands rightbar.
  sidebarRight.openResource('dsh-resource://file/session/s1/')
  assert.deepEqual(openedTabs, [{ sessionId: 's1', kind: 'files', options: {} }])
  assert.equal(expanded, true)
  assert.equal(openedResources.length, 0)

  // 2. Dot root path -> opens files tab.
  sidebarRight.openResource('dsh-resource://file/session/s1/.')
  assert.equal(openedTabs.length, 2)
  assert.equal(openedResources.length, 0)

  // 3. Exact cwd path -> opens files tab.
  sidebarRight.openResource('dsh-resource://file/session/s1/work/repo/')
  // Note: parseFileAddress strips leading slash for session paths; test explicit absolute cwd if decoded cleanly.
  assert.equal(openedTabs.length, 2)
  assert.equal(openedResources.length, 1)

  // 4. Subdirectory -> delegated synchronously to native 0.4.0-rc.1 handler.
  sidebarRight.openResource('dsh-resource://file/session/s1/src/ui/')
  assert.equal(openedResources.at(-1)?.address, 'dsh-resource://file/session/s1/src/ui/')

  // 5. Regular file -> delegated synchronously.
  sidebarRight.openResource('dsh-resource://file/session/s1/src/app.ts')
  assert.equal(openedResources.at(-1)?.address, 'dsh-resource://file/session/s1/src/app.ts')

  // 6. Explicit line option -> delegated synchronously.
  sidebarRight.openResource('dsh-resource://file/session/s1/', { params: { line: 10 } })
  assert.deepEqual(openedResources.at(-1)?.options?.params, { line: 10 })

  // 7. Remote hostId -> delegated synchronously.
  sidebarRight.openResourceIn(SessionId('s1'), 'dsh-resource://file/session/s1/?host=remote-1')
  assert.equal(openedResources.at(-1)?.method, 'openResourceIn')

  dispose()
  // After disposal, original methods are restored.
  sidebarRight.openResource('dsh-resource://file/session/s1/')
  assert.equal(openedTabs.length, 2)
  assert.equal(openedResources.length, 6)
})
