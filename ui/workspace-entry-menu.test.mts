import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { nativeDirectoryDownloadMenu, nativeWorkspaceDownloadMenu, workspaceEntryMenu } from './workspace-entry-menu.mts'

type Source = Parameters<Parameters<typeof workspaceEntryMenu>[0]['fileActions']['save']>[0]
function mockDocument(t: TestContext) {
  const anchors: { clicked: boolean; removed: boolean; download: string }[] = []
  const original = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const doc = {
    baseURI: 'https://dsh.test/',
    documentElement: { dataset: { platform: 'linux' } },
    body: { append() {} },
    createElement(tag: string) {
      assert.equal(tag, 'a')
      const el = { href: '', download: '', clicked: false, removed: false, click() { this.clicked = true }, remove() { this.removed = true } }
      anchors.push(el)
      return el
    },
  }
  Object.defineProperty(globalThis, 'document', { configurable: true, value: doc })
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'document', original)
    else Reflect.deleteProperty(globalThis, 'document')
  })
  return anchors
}

function action<T extends { id: string }>(actions: T[], id: string) {
  const match = actions.find(item => item.id === id)
  assert.ok(match, `Missing action: ${id}`)
  return match
}

function fixture(t: TestContext, { desktop = false, saveAs = false, available = true, file = 'dir/a #&.bin', directory = false, workspaceId }: {
  desktop?: boolean; saveAs?: boolean; available?: boolean; file?: string; directory?: boolean; workspaceId?: string
} = {}) {
  const calls: unknown[] = []
  const requests: { pathname: string; params: Record<string, string>; method: string }[] = []
  const anchors = mockDocument(t)
  const bytes = Uint8Array.of(0, 240, 159, 255)
  const useNativeWorkspace = directory && Boolean(workspaceId)
  const expectedPath = useNativeWorkspace ? '/api/direct-chat/native/download-dir'
    : directory ? '/api/direct-chat/sessions/test%2Fid/download-dir'
    : '/api/direct-chat/sessions/test%2Fid/download'
  const absolutePath = file ? '/work/' + file : '/work'
  t.mock.method(globalThis, 'fetch', async (url: URL, options: RequestInit) => {
    assert.equal(url.pathname, expectedPath)
    if (useNativeWorkspace) {
      assert.equal(url.searchParams.get('workspaceId'), workspaceId)
      assert.equal(url.searchParams.get('path'), absolutePath)
    } else {
      assert.equal(url.searchParams.get('path'), file)
    }
    assert.equal(options.credentials, 'same-origin')
    const method = options.method ?? 'GET'
    calls.push(method)
    requests.push({ pathname: url.pathname, params: Object.fromEntries(url.searchParams), method })
    return new Response(method === 'HEAD' ? null : bytes, { status: available ? 200 : 404 })
  })
  const saved: { mode: string; source: Source }[] = []
  const notifications: unknown[][] = []
  const menu = workspaceEntryMenu({
    desktopFiles: {
      async canOpen() { return { ok: true, value: desktop } },
      async applications() { return { ok: true, value: [{ default: true, name: 'Viewer', id: 'viewer', icon: null }] } },
      async open(request) { calls.push(request); return { ok: true } },
    },
    fileActions: {
      canSaveAs: saveAs,
      async save(source, mode) { saved.push({ mode, source }); return { status: 'requested' } },
      async copyImage(source) { saved.push({ mode: 'copy', source }) },
    },
    pathLabel: (key, params) => params?.app ?? key, fileLabel: key => key,
    writeClipboard: async path => { calls.push(path); return true }, notify: (...args) => notifications.push(args),
  })
  const items = menu.resolve({
    sessionId: 'test/id', ...(workspaceId ? { workspaceId } : {}), absolutePath, entry: { path: file, name: file.split('/').at(-1) ?? '', directory },
    openIn: (path, destination) => calls.push([path, destination]),
  }, new AbortController().signal)
  return { items, calls, requests, notifications, saved, absolutePath, bytes, anchors }
}

test('web file actions open each destination and download the original', async t => {
  const { items, calls, saved, bytes } = fixture(t)
  const actions = await items
  assert.deepEqual(actions.map(a => a.id), ['sidebar', 'float', 'reveal', 'open', 'copyPath', 'download'])
  assert.ok(action(actions, 'reveal').disabled)
  assert.ok(action(actions, 'open').disabled)
  for (const id of ['sidebar', 'float', 'copyPath', 'download']) await action(actions, id).run()
  assert.deepEqual(calls, ['HEAD', ['dir/a #&.bin', 'sidebar'], ['dir/a #&.bin', 'float'], '/work/dir/a #&.bin'])
  assert.equal(saved[0].source.name, 'a #&.bin')
  assert.ok(saved[0].source.read)
  const blob = await saved[0].source.read(new AbortController().signal)
  assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), bytes)
})

test('desktop image has copy, download and save-as plus associated application and reveal', async t => {
  const { items, calls, saved, absolutePath } = fixture(t, { desktop: true, saveAs: true, file: '目录/A.PNG' })
  const actions = await items
  assert.deepEqual(actions.map(a => a.id), ['sidebar', 'float', 'reveal', 'open', 'copyPath', 'copyImage', 'download', 'saveAs'])
  assert.equal(action(actions, 'open').label, 'Viewer')
  for (const id of ['open', 'reveal', 'copyImage', 'download', 'saveAs']) await action(actions, id).run()
  assert.deepEqual(calls, ['HEAD', { path: absolutePath, application: 'viewer' }, { path: absolutePath, action: 'reveal' }])
  assert.deepEqual(saved.map(s => s.mode), ['copy', 'download', 'saveAs'])
  assert.ok(saved[0].source.read)
  assert.equal((await saved[0].source.read(new AbortController().signal)).type, 'image/png')
})

test('unavailable desktop file keeps copy path, offers save-as and disables reads', async t => {
  const { items } = fixture(t, { desktop: true, saveAs: true, available: false })
  const actions = await items
  assert.deepEqual(actions.map(a => a.id), ['sidebar', 'float', 'reveal', 'open', 'copyPath', 'saveAs'])
  assert.deepEqual(actions.filter(a => !a.disabled).map(a => a.id), ['copyPath'])
})

for (const file of ['', 'dir/subdir']) {
  test('directory menu for ' + (file || 'root') + ' reveals, copies, and streams ZIP download on web', async t => {
    const { items, calls, requests, absolutePath, anchors, notifications } = fixture(t, { desktop: true, directory: true, file })
    const actions = await items
    assert.deepEqual(actions.map(a => a.id), ['reveal', 'copyPath', 'download'])
    assert.equal(requests[0].method, 'HEAD')
    assert.equal(requests[0].params.probe, 'exists')
    for (const action of actions) await action.run()
    assert.deepEqual(calls, ['HEAD', { path: absolutePath, action: 'reveal' }, absolutePath, 'HEAD'])
    assert.equal(requests[1].method, 'HEAD')
    assert.equal(requests[1].params.probe, undefined)
    assert.equal(anchors.length, 1)
    assert.equal(anchors[0].clicked, true)
    assert.equal(anchors[0].removed, true)
    assert.equal(anchors[0].download, (file ? 'subdir' : 'work') + '.zip')
    assert.ok(notifications.some(([msg, ok]) => msg === 'menu.downloadStarted' && ok === true))
  })
}

test('desktop directory menu streams via fileActions.save without buffering read()', async t => {
  const { items, requests, saved } = fixture(t, { desktop: true, saveAs: true, directory: true, file: 'dir/subdir' })
  const actions = await items
  assert.deepEqual(actions.map(a => a.id), ['reveal', 'copyPath', 'saveAs'])
  assert.equal(requests[0].params.probe, 'exists')
  await action(actions, 'saveAs').run()
  assert.equal(saved.length, 1)
  assert.equal(saved[0].mode, 'saveAs')
  assert.equal(saved[0].source.name, 'subdir.zip')
  assert.equal(saved[0].source.mediaType, 'application/zip')
  assert.equal(saved[0].source.read, undefined)
  assert.equal(new URL(saved[0].source.url).searchParams.get('probe'), null)
})

test('oversized directory menu stays open with reveal enabled and checks archive limit on download', async t => {
  const anchors = mockDocument(t)
  const seen: { method: string; probe: string | null }[] = []
  t.mock.method(globalThis, 'fetch', async (url: URL, options: RequestInit) => {
    const probe = url.searchParams.get('probe')
    seen.push({ method: options.method ?? 'GET', probe })
    return new Response(null, { status: probe === 'exists' ? 200 : 413 })
  })
  const menu = workspaceEntryMenu({
    desktopFiles: {
      async canOpen() { return { ok: true, value: true } },
      async applications() { return { ok: true, value: [] } },
      async open() { return { ok: true } },
    },
    fileActions: {
      canSaveAs: false,
      async save() { return { status: 'requested' } },
      async copyImage() {},
    },
    pathLabel: key => key, fileLabel: key => key,
    writeClipboard: async () => true, notify: () => {},
  })
  const actions = await menu.resolve({
    sessionId: 'big-1', absolutePath: '/work/huge', entry: { path: '', name: 'huge', directory: true },
    openIn: () => {},
  }, new AbortController().signal)
  assert.deepEqual(actions.filter(item => !item.disabled).map(item => item.id), ['reveal', 'copyPath', 'download'])
  assert.deepEqual(seen, [{ method: 'HEAD', probe: 'exists' }])
  await assert.rejects(async () => { await action(actions, 'download').run() }, /Directory archive unavailable/)
  assert.deepEqual(seen, [{ method: 'HEAD', probe: 'exists' }, { method: 'HEAD', probe: null }])
  assert.equal(anchors.length, 0)
})

test('workspaceEntryMenu with workspaceId targets native download-dir', async t => {
  const { items, requests, anchors } = fixture(t, { desktop: true, directory: true, file: 'extra', workspaceId: 'ws-extra' })
  const actions = await items
  assert.deepEqual(actions.map(item => item.id), ['reveal', 'copyPath', 'download'])
  assert.deepEqual(requests[0], {
    pathname: '/api/direct-chat/native/download-dir',
    params: { workspaceId: 'ws-extra', path: '/work/extra', probe: 'exists' },
    method: 'HEAD',
  })
  await action(actions, 'download').run()
  assert.deepEqual(requests[1], {
    pathname: '/api/direct-chat/native/download-dir',
    params: { workspaceId: 'ws-extra', path: '/work/extra' },
    method: 'HEAD',
  })
  assert.equal(anchors[0].download, 'extra.zip')
})

test('native directory and workspace menus resolve against /api/direct-chat/native/download-dir', async t => {
  const anchors = mockDocument(t)
  const seen: { pathname: string; params: Record<string, string>; method?: string }[] = []
  t.mock.method(globalThis, 'fetch', async (url: URL, options: RequestInit) => {
    seen.push({ pathname: url.pathname, params: Object.fromEntries(url.searchParams), method: options.method })
    return new Response(null, { status: 200 })
  })
  const notifications: unknown[][] = []
  const deps: Parameters<typeof nativeDirectoryDownloadMenu>[0] = {
    desktopFiles: { async open() { return { ok: true } } },
    fileActions: { canSaveAs: false },
    fileLabel: key => key,
    notify: (...args) => notifications.push(args),
  }

  const dirMenu = nativeDirectoryDownloadMenu(deps)
  const dirItems = await dirMenu.resolve({ sessionId: 'native-1', path: '/repo/packages/web' }, new AbortController().signal)
  assert.deepEqual(dirItems.map(a => a.id), ['download'])
  assert.equal(seen[0].pathname, '/api/direct-chat/native/download-dir')
  assert.deepEqual(seen[0].params, { sessionId: 'native-1', path: '/repo/packages/web', probe: 'exists' })
  await dirItems[0].run()
  assert.equal(anchors[0].download, 'web.zip')
  assert.deepEqual(seen[1].params, { sessionId: 'native-1', path: '/repo/packages/web' })

  const wsMenu = nativeWorkspaceDownloadMenu(deps)
  const wsItems = await wsMenu.resolve({ workspaceId: 'ws-1', path: '/repo', displayTitle: 'My Repo' }, new AbortController().signal)
  assert.deepEqual(wsItems.map(a => a.id), ['download'])
  assert.deepEqual(seen[2].params, { workspaceId: 'ws-1', path: '/repo', probe: 'exists' })
  await wsItems[0].run()
  assert.equal(anchors[1].download, 'My Repo.zip')
  assert.deepEqual(seen[3].params, { workspaceId: 'ws-1', path: '/repo' })
})
