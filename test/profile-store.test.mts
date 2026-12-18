import assert from 'node:assert/strict'
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createProfileStore } from '../server/profile-store.mjs'

function fixture(t: test.TestContext) {
  const store = mkdtempSync(join(tmpdir(), 'dc-profile-store-'))
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
    rmSync(store, { recursive: true, force: true })
  })
  return { store, file: join(store, 'profiles.json') }
}

test('writeProfiles writes through a unique temp file with fsync and owner-only permissions', t => {
  const { store, file } = fixture(t)
  let invalidated = 0
  const profiles = createProfileStore(store, () => { invalidated++ })
  const opens: { path: string; flags: string | number; mode: fs.Mode | undefined }[] = []
  const originalOpen = fs.openSync
  t.mock.method(fs, 'openSync', (path: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
    if (typeof path === 'string' && path.startsWith(store)) opens.push({ path, flags, mode })
    return originalOpen(path, flags, mode)
  })
  let syncs = 0
  const originalSync = fs.fsyncSync
  t.mock.method(fs, 'fsyncSync', (fd: number) => {
    syncs++
    return originalSync(fd)
  })
  syncBuiltinESMExports()

  const data = { codex: { list: [{ id: 'p1', kind: 'isolated', name: 'One' }] } }
  profiles.writeProfiles(data)
  assert.deepEqual(profiles.readProfiles(), data)
  assert.equal(invalidated, 1)
  assert.equal(syncs, 1)
  assert.equal(opens.length, 1)
  const expected = join(store, '.profiles.json.')
  assert.equal(opens[0].path.startsWith(expected), true)
  assert.equal(opens[0].path.endsWith('.tmp'), true)
  assert.equal(opens[0].flags, 'wx')
  assert.equal(opens[0].mode, 0o600)
  assert.equal(opens[0].path === file, false)
  assert.equal(readdirSync(store).filter(name => name.endsWith('.tmp')).length, 0)
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), data)

  profiles.writeProfiles(data, { invalidateAccountUsage: false })
  assert.equal(invalidated, 1)
  assert.equal(opens.length, 2)
  assert.notEqual(opens[0].path, opens[1].path)
})

for (const failAt of ['write', 'fsync', 'rename'] as const) {
  test(`writeProfiles preserves the previous file and cleans temp files when ${failAt} fails`, t => {
    const { store, file } = fixture(t)
    const profiles = createProfileStore(store, () => {})
    profiles.writeProfiles({ codex: { list: [{ id: 'old', kind: 'isolated' }] } })
    const original = readFileSync(file, 'utf8')
    const closedFds: number[] = []
    const originalClose = fs.closeSync
    t.mock.method(fs, 'closeSync', (fd: number) => {
      closedFds.push(fd)
      return originalClose(fd)
    })
    let openedFd: number | undefined
    const originalOpen = fs.openSync
    t.mock.method(fs, 'openSync', (...args: Parameters<typeof fs.openSync>) => {
      const fd = originalOpen(...args)
      if (typeof args[0] === 'string' && args[0].startsWith(store) && args[0] !== file) openedFd = fd
      return fd
    })
    if (failAt === 'write') {
      const originalWrite = fs.writeFileSync
      t.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof fs.writeFileSync>) => {
        if (typeof args[0] === 'number') throw new Error('write failed')
        return originalWrite(...args)
      })
    } else if (failAt === 'fsync') {
      t.mock.method(fs, 'fsyncSync', () => { throw new Error('fsync failed') })
    } else {
      t.mock.method(fs, 'renameSync', () => { throw new Error('rename failed') })
    }
    syncBuiltinESMExports()

    let invalidated = 0
    const failing = createProfileStore(store, () => { invalidated++ })
    assert.throws(() => failing.writeProfiles({ codex: { list: [{ id: 'new', kind: 'isolated' }] } }), /failed/)
    assert.equal(invalidated, 0)
    assert.equal(readFileSync(file, 'utf8'), original)
    assert.equal(readdirSync(store).filter(name => name.endsWith('.tmp')).length, 0)
    assert.ok(openedFd !== undefined)
    assert.equal(closedFds.includes(openedFd), true)
  })
}

test('writeProfiles removes the temp file when openSync fails', t => {
  const { store } = fixture(t)
  const profiles = createProfileStore(store, () => {})
  const originalOpen = fs.openSync
  t.mock.method(fs, 'openSync', (path: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
    if (typeof path === 'string' && path.startsWith(join(store, '.profiles.json.'))) {
      throw Object.assign(new Error('open failed'), { code: 'EACCES' })
    }
    return originalOpen(path, flags, mode)
  })
  syncBuiltinESMExports()
  assert.throws(() => profiles.writeProfiles({}), /open failed/)
  assert.equal(existsSync(join(store, 'profiles.json')), false)
  assert.equal(readdirSync(store).filter(name => name.endsWith('.tmp')).length, 0)
})
