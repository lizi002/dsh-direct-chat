import { copyFixtureRuntime, fixturePlugin } from './fixture-runtime.mts'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { unzipSync } from 'fflate'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { Readable } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { sendDirectoryDownload } from '../server/workspace-archive.mjs'

type Request = Readable & {url: string; method: string; headers: {cookie: string}}
type Handler = (req: Request, res: ReturnType<typeof makeResponse>) => Promise<void>
type Dispose = () => void | Promise<void>

function makeResponse() {
  const chunks: Buffer[] = []
  const headers: Record<string, string> = {}
  return Object.assign(new EventEmitter(), {
    status: 0,
    headers,
    data: Buffer.alloc(0),
    destroyed: false,
    writableEnded: false,
    headersSent: false,
    writeHead(status: number, headers: Record<string, string>) {
      this.status = status
      this.headers = headers
      this.headersSent = true
    },
    write(chunk: Uint8Array) {
      chunks.push(Buffer.from(chunk))
      return true
    },
    end(this: EventEmitter & {writableEnded: boolean; data: Buffer}, chunk?: string | Uint8Array) {
      if (chunk) chunks.push(Buffer.from(chunk))
      this.writableEnded = true
      this.data = Buffer.concat(chunks)
      this.emit('finish')
    },
    destroy(this: EventEmitter & {destroyed: boolean}, err?: unknown) {
      this.destroyed = true
      if (err) this.emit('error', err)
      this.emit('close')
    },
  })
}

test('a prebuilt plugin can download a ZIP without node_modules, a DSH binary or a sibling checkout', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dchat-prebuilt-zip-'))
  const previous = process.env.PATH
  t.after(async () => {
    if (previous === undefined) delete process.env.PATH
    else process.env.PATH = previous
    await rm(root, { recursive: true, force: true })
  })
  process.env.PATH = ''
  await copyFixtureRuntime(root)
  const workspace = join(root, 'repo')
  await mkdir(workspace)
  await writeFile(join(workspace, 'readme.txt'), 'portable')
  const archive: typeof import('../server/workspace-archive.mjs') = await import(pathToFileURL(join(root, 'server', 'workspace-archive.mjs')).href)
  const head = makeResponse(), get = makeResponse()
  await archive.sendDirectoryDownload(head, workspace, '', { headersOnly: true })
  assert.equal(head.status, 200)
  await archive.sendDirectoryDownload(get, workspace)
  assert.equal(get.status, 200)
  assert.equal(Buffer.from(unzipSync(get.data)['readme.txt']).toString(), 'portable')
})

test('sendDirectoryDownload streams nested files, UTF-8 names, empty dirs, and skips symlinks/privateRoot', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dchat-zip-'))
  const outside = await mkdtemp(join(tmpdir(), 'dchat-zip-out-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  })

  const workspace = join(root, 'my-workspace')
  const privateDir = join(workspace, '.private-media')
  await mkdir(join(workspace, 'src', '中文目录'), { recursive: true })
  await mkdir(join(workspace, 'src', 'empty-dir'), { recursive: true })
  await mkdir(join(workspace, '..notes'))
  await writeFile(join(workspace, '..notes', 'entry.txt'), 'workspace notes')
  await mkdir(privateDir, { recursive: true })
  await mkdir(join(privateDir, '..notes'))
  await writeFile(join(privateDir, '..notes', 'entry.txt'), 'private fixture')
  await writeFile(join(workspace, 'src', 'index.js'), 'console.log("hello")\n')
  await writeFile(join(workspace, 'src', '中文目录', '说明.txt'), '你好世界')
  await writeFile(join(workspace, 'src', 'empty.txt'), '')
  await writeFile(join(privateDir, 'secret.txt'), 'top-secret')
  await writeFile(join(outside, 'leak.txt'), 'outside-secret')
  await symlink(join(outside, 'leak.txt'), join(workspace, 'src', 'leak-link.txt'))
  await symlink(outside, join(workspace, 'escape-dir'))

  // HEAD request succeeds without body.
  const headRes = makeResponse()
  await sendDirectoryDownload(headRes, workspace, 'src', { privateRoot: privateDir, headersOnly: true })
  assert.equal(headRes.status, 200)
  assert.equal(headRes.headers['Content-Type'], 'application/zip')
  assert.match(headRes.headers['Content-Disposition'], /filename="src\.zip"/)
  assert.equal(headRes.data.length, 0)

  // GET subdirectory produces valid ZIP with nested files, UTF-8 names, empty dirs, and no symlink leak.
  const subRes = makeResponse()
  await sendDirectoryDownload(subRes, workspace, 'src', { privateRoot: privateDir })
  assert.equal(subRes.status, 200)
  const subFiles = unzipSync(new Uint8Array(subRes.data))
  assert.equal(Buffer.from(subFiles['index.js']).toString('utf8'), 'console.log("hello")\n')
  assert.equal(Buffer.from(subFiles['中文目录/说明.txt']).toString('utf8'), '你好世界')
  assert.equal(subFiles['empty.txt'].length, 0)
  assert.ok('empty-dir/' in subFiles)
  assert.ok(!('leak-link.txt' in subFiles))

  // GET workspace root excludes privateRoot and symlinked escape-dir.
  const rootRes = makeResponse()
  await sendDirectoryDownload(rootRes, workspace, '', { privateRoot: privateDir })
  assert.equal(rootRes.status, 200)
  assert.match(rootRes.headers['Content-Disposition'], /filename="my-workspace\.zip"/)
  const rootFiles = unzipSync(new Uint8Array(rootRes.data))
  assert.ok('src/index.js' in rootFiles)
  assert.equal(Buffer.from(rootFiles['..notes/entry.txt']).toString(), 'workspace notes')
  assert.ok(!Object.keys(rootFiles).some(k => k.includes('.private-media') || k.includes('escape-dir') || k.includes('leak')))

  // Security & error cases.
  await assert.rejects(sendDirectoryDownload(makeResponse(), workspace, '/etc'), { status: 400 })
  await assert.rejects(sendDirectoryDownload(makeResponse(), workspace, '../' + basename(outside)), { status: 403 })
  await assert.rejects(sendDirectoryDownload(makeResponse(), workspace, 'escape-dir'), { status: 403 })
  await assert.rejects(sendDirectoryDownload(makeResponse(), workspace, '.private-media', { privateRoot: privateDir }), { status: 403 })
  const denied = makeResponse()
  await assert.rejects(sendDirectoryDownload(denied, workspace, '.private-media/..notes', { privateRoot: privateDir }), { status: 403 })
  assert.equal(denied.headersSent, false)
  assert.equal(denied.data.length, 0)
  await assert.rejects(sendDirectoryDownload(makeResponse(), workspace, 'src/index.js'), { status: 404 })
  await assert.rejects(sendDirectoryDownload(makeResponse(), workspace, 'missing-dir'), { status: 404 })
})

test('native /api/direct-chat/native/download-dir serves directories confined to registered DSH workspaces', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dchat-native-zip-'))
  let dispatch: Handler | undefined, dispose: Dispose | undefined
  const savedHome = process.env.DSH_HOME
  process.env.DSH_HOME = root
  t.after(async () => {
    await dispose?.()
    if (savedHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedHome
    await rm(root, { recursive: true, force: true })
  })

  const workspace = join(root, 'native-proj')
  const secondary = join(root, 'native-extra')
  await mkdir(join(workspace, 'docs'), { recursive: true })
  await mkdir(join(secondary, 'assets'), { recursive: true })
  await writeFile(join(workspace, 'docs', 'guide.md'), '# Guide\n')
  await writeFile(join(secondary, 'assets', 'note.txt'), 'secondary')

  const { apply } = await fixturePlugin<Handler>(new URL(`../index.mjs?native-zip=${Date.now()}`, import.meta.url).href)
  apply({
    effect(fn: () => Dispose) { dispose = fn() },
    connection: { admit(req: Request) { return req.headers.cookie ? { peer: { principal: { kind: 'owner' } } } : { rejection: 401 } } },
    webServer: { register(route: {handler: Handler}) { dispatch = route.handler; return () => {} } },
    workspaceRegistry: {
      environments: {
        mainDirectory: (id: string) => id === 'env-1' ? workspace : '',
        get: (id: string) => id === 'env-1' ? { resources: [{ path: workspace }, { path: secondary }] } : undefined,
      },
      list() { return [{ id: 'ws-native-1', defaultEnvironmentId: 'env-1', sessionIds: ['sess-native-1'] }] },
    },
    sessions: { get: (id: string) => id === 'live' ? { header: { cwd: workspace } } : undefined },
  })

  const call = async (method: string, url: string) => {
    const req = Object.assign(Readable.from([]), { url, method, headers: { cookie: 'auth' } })
    const res = makeResponse()
    assert.ok(dispatch)
    await dispatch(req, res)
    return res
  }

  // By sessionId with absolute path inside workspace.
  const bySession = await call('GET', `/api/direct-chat/native/download-dir?sessionId=sess-native-1&path=${encodeURIComponent(join(workspace, 'docs'))}`)
  assert.equal(bySession.status, 200)
  const files = unzipSync(new Uint8Array(bySession.data))
  assert.equal(Buffer.from(files['guide.md']).toString('utf8'), '# Guide\n')

  // By sessionId with absolute path inside a secondary environment directory.
  const bySecondary = await call('GET', `/api/direct-chat/native/download-dir?sessionId=sess-native-1&path=${encodeURIComponent(join(secondary, 'assets'))}`)
  assert.equal(bySecondary.status, 200)
  assert.equal(Buffer.from(unzipSync(new Uint8Array(bySecondary.data))['note.txt']).toString('utf8'), 'secondary')

  // By workspaceId for workspace root.
  const byWorkspace = await call('GET', '/api/direct-chat/native/download-dir?workspaceId=ws-native-1')
  assert.equal(byWorkspace.status, 200)
  assert.ok('docs/guide.md' in unzipSync(new Uint8Array(byWorkspace.data)))

  // Existence probe on HEAD returns 200 for valid workspace and 403 outside workspace; GET ignores probe=exists.
  const probeOk = await call('HEAD', '/api/direct-chat/native/download-dir?workspaceId=ws-native-1&probe=exists')
  assert.equal(probeOk.status, 200)
  assert.equal(probeOk.data.length, 0)
  const probeEscaped = await call('HEAD', `/api/direct-chat/native/download-dir?sessionId=sess-native-1&path=${encodeURIComponent('/tmp')}&probe=exists`)
  assert.equal(probeEscaped.status, 403)
  const getWithProbe = await call('GET', '/api/direct-chat/native/download-dir?workspaceId=ws-native-1&probe=exists')
  assert.equal(getWithProbe.status, 200)
  assert.ok('docs/guide.md' in unzipSync(new Uint8Array(getWithProbe.data)))

  const byLive = await call('GET', '/api/direct-chat/native/download-dir?sessionId=live')
  assert.equal(byLive.status, 200)
  assert.ok('docs/guide.md' in unzipSync(new Uint8Array(byLive.data)))

  // Outside workspace path is rejected with 403.
  const escaped = await call('GET', `/api/direct-chat/native/download-dir?sessionId=sess-native-1&path=${encodeURIComponent('/tmp')}`)
  assert.equal(escaped.status, 403)

  // Unknown session returns 404.
  const unknown = await call('GET', '/api/direct-chat/native/download-dir?sessionId=does-not-exist')
  assert.equal(unknown.status, 404)
})

test('sendDirectoryDownload rejects archive limit violations with 413 before sending headers', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dchat-zip-limits-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspace = join(root, 'workspace')
  await mkdir(join(workspace, 'a', 'b'), { recursive: true })
  await writeFile(join(workspace, 'a', 'b', 'one.txt'), '12345')
  await writeFile(join(workspace, 'a', 'two.txt'), '12')
  await writeFile(join(workspace, 'three.txt'), '123')

  const cases: { name: string; options: { maxFiles?: number; maxTotalBytes?: number; maxDepth?: number } }[] = [
    { name: 'maxFiles', options: { maxFiles: 2 } },
    { name: 'maxTotalBytes', options: { maxTotalBytes: 9 } },
    { name: 'maxDepth', options: { maxDepth: 1 } },
  ]
  for (const { name, options } of cases) {
    for (const headersOnly of [false, true]) {
      const response = makeResponse()
      await assert.rejects(sendDirectoryDownload(response, workspace, '', { ...options, headersOnly }), error => {
        assert.equal((error as { status?: number }).status, 413, `${name} headersOnly=${headersOnly}`)
        return true
      })
      assert.equal(response.status, 0, `${name} headersOnly=${headersOnly}`)
      assert.equal(response.headersSent, false, `${name} headersOnly=${headersOnly}`)
      assert.equal(response.data.length, 0, `${name} headersOnly=${headersOnly}`)
      assert.equal(response.destroyed, false, `${name} headersOnly=${headersOnly}`)
    }
  }

  for (const headersOnly of [false, true]) {
    const response = makeResponse()
    await sendDirectoryDownload(response, workspace, '', { maxFiles: 3, maxTotalBytes: 10, maxDepth: 2, headersOnly })
    assert.equal(response.status, 200)
    if (!headersOnly) assert.equal(Buffer.from(unzipSync(new Uint8Array(response.data))['three.txt']).toString(), '123')
  }
})

test('sendDirectoryDownload skipPreflight checks directory validity without scanning children', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dchat-zip-probe-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspace = join(root, 'workspace')
  const privateDir = join(workspace, 'private')
  const outside = join(root, 'outside')
  await mkdir(join(workspace, 'a', 'b'), { recursive: true })
  await mkdir(privateDir, { recursive: true })
  await mkdir(outside, { recursive: true })
  await writeFile(join(workspace, 'a', 'b', 'one.txt'), '12345')
  await writeFile(join(workspace, 'a', 'two.txt'), '12')
  await writeFile(join(workspace, 'three.txt'), '123')

  const ok = makeResponse()
  await sendDirectoryDownload(ok, workspace, '', {
    privateRoot: privateDir, headersOnly: true, skipPreflight: true, maxFiles: 1, maxTotalBytes: 1, maxDepth: 0,
  })
  assert.equal(ok.status, 200)
  assert.equal(ok.data.length, 0)

  await assert.rejects(
    sendDirectoryDownload(makeResponse(), workspace, 'missing', { privateRoot: privateDir, headersOnly: true, skipPreflight: true }),
    { status: 404 },
  )
  await assert.rejects(
    sendDirectoryDownload(makeResponse(), workspace, 'three.txt', { privateRoot: privateDir, headersOnly: true, skipPreflight: true }),
    { status: 404 },
  )
  await assert.rejects(
    sendDirectoryDownload(makeResponse(), workspace, '../outside', { privateRoot: privateDir, headersOnly: true, skipPreflight: true }),
    { status: 403 },
  )
  await assert.rejects(
    sendDirectoryDownload(makeResponse(), workspace, 'private', { privateRoot: privateDir, headersOnly: true, skipPreflight: true }),
    { status: 403 },
  )
})
