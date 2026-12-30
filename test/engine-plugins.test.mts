import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type RequestListener } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import * as claudePlugin from 'dsh-direct-chat/claude'
import * as codexPlugin from 'dsh-direct-chat/codex'
import * as agyPlugin from 'dsh-direct-chat/agy'
import { createAcpEngine } from 'dsh-direct-chat/acp'
import type { EngineDefinition, EngineStartContext } from 'dsh-direct-chat/engine-types'
import { createEngineRegistry, type DirectChatService, type EngineRegistryConfig } from 'dsh-direct-chat/registry'
import { createProfileDirectories } from '../server/profile-directories.mjs'
import * as relativeRegistry from '../registry.mjs'

async function mountDirectChat(t: TestContext, config: EngineRegistryConfig = { engines: [] }) {
  const root = await mkdtemp(join(tmpdir(), 'direct-chat-plugins-'))
  const home = join(root, 'home')
  const dshHome = join(home, '.dsh')
  await mkdir(dshHome, { recursive: true, mode: 0o700 })
  const prevHome = process.env.HOME
  const prevDsh = process.env.DSH_HOME
  process.env.HOME = home
  process.env.DSH_HOME = dshHome

  let dispose: (() => Promise<unknown>) | undefined
  let handler: RequestListener | undefined
  let provided: DirectChatService | undefined
  let withdrawn = false
  const server = createServer((req, res) => {
    assert.ok(handler, 'Direct Chat registered HTTP handler')
    handler(req, res)
  })
  const requests = new AbortController()
  const pluginDisposers: (() => void)[] = []

  t.after(async () => {
    requests.abort()
    for (const stop of pluginDisposers.reverse()) stop()
    try {
      await dispose?.()
    } finally {
      try {
        if (server.listening) {
          const closed = new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()))
          server.closeAllConnections()
          await closed
        }
      } finally {
        if (prevHome === undefined) delete process.env.HOME
        else process.env.HOME = prevHome
        if (prevDsh === undefined) delete process.env.DSH_HOME
        else process.env.DSH_HOME = prevDsh
        await rm(root, { recursive: true, force: true })
      }
    }
  })

  const entry = new URL('../index.mjs', import.meta.url)
  entry.searchParams.set('plugin-fixture', root)
  const { apply } = await import(entry.href)
  apply({
    provide(name: string, service: DirectChatService) {
      assert.equal(name, 'directChat')
      provided = service
      return () => { withdrawn = true }
    },
    effect(fn: () => () => Promise<unknown>) { dispose = fn() },
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    webServer: { register(route: { handler: RequestListener }) { handler = route.handler; return () => {} } },
  }, config)

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const addr = server.address()
  assert.ok(addr && typeof addr !== 'string')
  assert.ok(provided, 'Direct Chat exposed Cordis directChat service')

  const mountSibling = (plugin: { apply(ctx: { directChat: DirectChatService; effect(fn: () => () => void): void }): void }) => {
    const cleanups: (() => void)[] = []
    plugin.apply({
      directChat: provided!,
      effect(fn) {
        const stop = fn()
        cleanups.push(stop)
        pluginDisposers.push(stop)
      },
    })
    return () => {
      for (const stop of cleanups.reverse()) stop()
    }
  }

  const request = (path: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${addr.port}/api/direct-chat${path}`, {
    ...init,
    signal: AbortSignal.any([requests.signal, AbortSignal.timeout(5_000)]),
  })

  async function json(status: number, path: string, data?: object, method = 'POST') {
    const res = await request(path, data === undefined ? undefined : {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(data),
    })
    const payload = await res.json() as Record<string, unknown>
    assert.equal(res.status, status, `${path}: ${JSON.stringify(payload)}`)
    return payload
  }

  return { root, service: provided, mountSibling, request, json, isWithdrawn: () => withdrawn }
}

test('built-in sibling plugins register with trusted DSH access and can be toggled independently', async t => {
  const { root, service, mountSibling, json } = await mountDirectChat(t, { engines: [] })
  assert.deepEqual(service.listEngines(), [])

  const unmountClaude = mountSibling(claudePlugin)
  const unmountCodex = mountSibling(codexPlugin)
  const unmountAgy = mountSibling(agyPlugin)
  assert.deepEqual(service.listEngines().map(e => e.id), ['claude', 'codex', 'agy'])

  // Mounting an already-active built-in sibling is idempotent and does not throw.
  const duplicateStop = mountSibling(claudePlugin)
  duplicateStop()
  assert.equal(service.hasEngine('claude'), true)

  const initial = await json(200, '/engines')
  const listed = initial.engines as { id: string; dshProtocol?: string }[]
  assert.deepEqual(listed.map(e => [e.id, e.dshProtocol]), [
    ['claude', 'anthropic-messages'],
    ['codex', 'openai-responses'],
    ['agy', 'google-generative-ai'],
  ])

  // Unmounting Codex removes it from active engines without affecting Claude/AGY.
  unmountCodex()
  assert.equal(service.hasEngine('codex'), false)
  const afterToggle = await json(200, '/engines')
  assert.deepEqual((afterToggle.engines as { id: string }[]).map(e => e.id), ['claude', 'agy'])

  // Re-mounting restores Codex cleanly.
  const unmountCodexAgain = mountSibling(codexPlugin)
  assert.equal(service.hasEngine('codex'), true)
  unmountCodexAgain()
  unmountAgy()
  unmountClaude()
  assert.ok(root)
})

test('dynamic unregister closes live adapters, marks sessions read-only without deleting data, and re-register restores writability', async t => {
  const { root, service, json } = await mountDirectChat(t, { engines: [] })
  let closed = 0
  const events: { kind: string; id: string }[] = []
  const stopSub = service.onEnginesChanged(ev => events.push(ev))

  const createDynamicEngine = () => ({
    id: 'custom-dyn',
    label: 'Custom Dynamic',
    async start({ resumeId, emit }: Parameters<Parameters<DirectChatService['registerEngine']>[0]['start']>[0]) {
      return {
        id: resumeId ?? 'dyn-remote-1',
        options: [],
        async prompt(text: string) {
          emit('update', { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `echo:${text}` } } })
          return { stopReason: 'end_turn' }
        },
        async configure() { return [] },
        async cancel() {},
        async close() { closed++ },
      }
    },
  })

  const unregister = service.registerEngine(createDynamicEngine())
  const created = await json(201, '/sessions', { engine: 'custom-dyn', cwd: root })
  const sessionId = String(created.id)
  await json(202, `/sessions/${sessionId}/prompt`, { text: 'hello' })

  // Unregistering closes the live adapter and turns the session read-only while preserving messages.
  unregister()
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.ok(closed >= 1, 'live adapter should be closed on engine unregister')

  const blocked = await json(409, `/sessions/${sessionId}/prompt`, { text: 'while disabled' })
  assert.match(String(blocked.error), /not enabled/i)

  const snap = await json(200, `/sessions/${sessionId}`)
  assert.equal(snap.engineDisabled, true)
  assert.ok(Array.isArray(snap.messages) && snap.messages.length >= 1)

  // Re-registering restores writability on the same session.
  const unregisterAgain = service.registerEngine(createDynamicEngine())
  await json(202, `/sessions/${sessionId}/prompt`, { text: 'back online' })
  unregisterAgain()
  stopSub()

  assert.deepEqual(events.map(e => `${e.kind}:${e.id}`), [
    'registered:custom-dyn',
    'unregistered:custom-dyn',
    'registered:custom-dyn',
    'unregistered:custom-dyn',
  ])
})

test('dynamic Cordis registration respects explicit dshGrants and never allows self-granting', () => {
  const inheritedGrant = Object.create({ engineId: 'spoofed', protocol: 'anthropic-messages' })
  const reg = relativeRegistry.createEngineRegistry({
    engines: [],
    dshGrants: [
      inheritedGrant,
      { engineId: 'approved', protocol: 'anthropic-messages' },
    ],
  })
  const base = (id: string, dshProtocol: 'anthropic-messages' | 'openai-responses') => ({
    id, label: id, dshProtocol, start() { throw new Error('must not start') },
  })
  reg.register(base('unapproved', 'anthropic-messages'))
  reg.register(base('spoofed', 'anthropic-messages'))
  reg.register(base('approved', 'anthropic-messages'))

  assert.equal(reg.dshClient('unapproved'), undefined)
  assert.equal(reg.dshClient('spoofed'), undefined)
  assert.deepEqual(reg.dshClient('approved'), { id: 'approved', wire: 'claude', external: true })

  // Mismatched protocol is not granted even if engineId matches.
  const regMismatch = relativeRegistry.createEngineRegistry({
    engines: [],
    dshGrants: [{ engineId: 'approved', protocol: 'openai-responses' }],
  })
  regMismatch.register(base('approved', 'anthropic-messages'))
  assert.equal(regMismatch.dshClient('approved'), undefined)
})

test('engine meta.icon rejects remote URLs and oversized data URIs while accepting inline base64 images', () => {
  const reg = createEngineRegistry({ engines: [] })
  const stub = (icon: string) => ({
    id: 'icon-test', label: 'Icon Test', meta: { icon }, start() { throw new Error('must not start') },
  })

  assert.throws(() => reg.register(stub('https://evil.example/track.png')), /meta\.icon/)
  assert.throws(() => reg.register(stub('http://localhost/logo.png')), /meta\.icon/)
  assert.throws(() => reg.register(stub('data:image/png;base64,' + 'A'.repeat(70_000))), /meta\.icon/)

  const validPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  const unregister = reg.register(stub(validPng))
  assert.equal((reg.get('icon-test') as { meta?: { icon?: string } })?.meta?.icon, validPng)
  unregister()
})

test('external engine isolation and summarize hooks work without modifying core server code', async t => {
  const { root, service, json } = await mountDirectChat(t, { engines: [] })
  let summarizedPrompt = ''
  const isolation = {
    env: (dir: string) => ({ CUSTOM_AGENT_HOME: dir }),
  }
  const extEngine: EngineDefinition = {
    id: 'custom-ext',
    label: 'Custom Ext',
    isolation,
    async summarize({ prompt }) {
      summarizedPrompt = prompt
      return { summary: '## Goal & Scope\nCustom summary', model: 'custom-model-v1' }
    },
    async start({ resumeId, emit }: EngineStartContext) {
      return {
        id: resumeId ?? 'ext-1',
        options: [],
        async prompt(text: string) {
          emit('update', { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `reply:${text}` } } })
          return { stopReason: 'end_turn' }
        },
        async configure() { return [] },
        async cancel() {},
        async close() {},
      }
    },
  }
  const unregister = service.registerEngine(extEngine)

  // Verify isolation hook resolves isolated profile env dynamically.
  const dirs = createProfileDirectories(join(root, 'store'), id => ({
    list: id === 'custom-ext' ? [{ id: 'work', name: 'Work', kind: 'isolated' as const }] : [],
  }), {
    getEngine: id => id === 'custom-ext' ? { isolation } : undefined,
    engineIds: () => ['custom-ext'],
  })
  assert.deepEqual(dirs.resolveProfileEnv('custom-ext', 'work'), {
    CUSTOM_AGENT_HOME: join(root, 'store', 'profiles', 'custom-ext', 'work'),
  })

  // Verify external summarize hook advertises canSummarize and executes on handoff/create.
  const created = await json(201, '/sessions', { engine: 'custom-ext', cwd: root })
  const sourceId = String(created.id)
  await json(202, `/sessions/${sourceId}/prompt`, { text: 'Please check architecture' })
  await new Promise(resolve => setTimeout(resolve, 40))

  const targetEngine: EngineDefinition = {
    id: 'custom-target',
    label: 'Custom Target',
    async start({ resumeId }: EngineStartContext) {
      return {
        id: resumeId ?? 'target-1',
        options: [],
        async prompt() { return { stopReason: 'end_turn' } },
        async configure() { return [] },
        async cancel() {},
        async close() {},
      }
    },
  }
  const targetUnreg = service.registerEngine(targetEngine)

  const preview = await json(200, '/handoff/preview', {
    sourceEngine: 'custom-ext', sourceSessionId: sourceId, targetEngine: 'custom-target',
  })
  assert.equal(preview.canSummarize, true)

  const handoff = await json(201, '/handoff/create', {
    sourceEngine: 'custom-ext', sourceSessionId: sourceId, targetEngine: 'custom-target', summarize: true,
  })
  const targetSession = handoff.session as { id?: string; handoffContext?: { summaryModel?: string } } | undefined
  assert.ok(typeof targetSession?.id === 'string')
  assert.equal(targetSession?.handoffContext?.summaryModel, 'custom-model-v1')
  assert.match(summarizedPrompt, /Please check architecture/)

  targetUnreg()
  unregister()
})

test('external engine sessionConfigAdapter is validated and runs prepareLaunch and cleanup', async t => {
  const reg = createEngineRegistry({ engines: [] })
  assert.throws(() => reg.register({
    id: 'bad-cfg',
    label: 'Bad Config',
    // @ts-expect-error testing invalid runtime shape
    sessionConfigAdapter: { supportsSource: () => true },
    start() { throw new Error('must not start') },
  }), /sessionConfigAdapter/)

  const { root, service, json } = await mountDirectChat(t, { engines: [] })
  let seenEnv: Record<string, string | undefined> | undefined
  let cleaned = 0

  const cfgEngine: EngineDefinition = {
    id: 'custom-cfg',
    label: 'Custom Cfg',
    sessionConfigAdapter: {
      supportsSource: ({ kind }) => kind === 'default',
      async prepareLaunch({ configId }) {
        return {
          env: { CUSTOM_CONFIG_ID: configId },
          cleanup() { cleaned++ },
        }
      },
    },
    async start({ resumeId, env, emit }: EngineStartContext) {
      seenEnv = env ? { ...env } : undefined
      return {
        id: resumeId ?? 'cfg-1',
        options: [],
        async prompt(text: string) {
          emit('update', { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } })
          return { stopReason: 'end_turn' }
        },
        async configure() { return [] },
        async cancel() {},
        async close() {},
      }
    },
  }

  const unregister = service.registerEngine(cfgEngine)
  const createdCfg = await json(200, '/session-configs', {
    action: 'save', name: 'Focused', skills: [], mcpServers: [],
  })
  const configs = createdCfg.configs as { id: string; name: string }[]
  const configId = configs.find(item => item.name === 'Focused')?.id
  assert.ok(configId)

  const engineList = await json(200, '/engines')
  const customEntry = (engineList.engines as { id: string; profiles: { id: string; sessionConfigs?: { id: string }[] }[] }[])
    .find(e => e.id === 'custom-cfg')
  assert.ok(customEntry?.profiles[0]?.sessionConfigs?.some(item => item.id === configId))

  const session = await json(201, '/sessions', { engine: 'custom-cfg', cwd: root, configId })
  await json(202, `/sessions/${String(session.id)}/prompt`, { text: 'configured run' })
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(seenEnv?.CUSTOM_CONFIG_ID, configId)

  unregister()
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.ok(cleaned >= 1, 'sessionConfigAdapter cleanup should run when adapter closes')
})

test('external ACP DSH plugin template manifest and Cordis registration contract stay aligned', async t => {
  const pkg = JSON.parse(await readFile(new URL('../examples/acp-dsh-plugin/package.json', import.meta.url), 'utf8'))
  const patch = await readFile(new URL('../examples/acp-dsh-plugin/cordis.patch.yml', import.meta.url), 'utf8')
  const source = await readFile(new URL('../examples/acp-dsh-plugin/index.mts', import.meta.url), 'utf8')
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml')
  assert.match(patch, /dsh-direct-chat-acp-template/)
  assert.match(source, /from 'dsh-direct-chat\/acp'/)
  assert.match(source, /inject = \['directChat'\]/)

  const { service } = await mountDirectChat(t, { engines: [] })
  const disposers: (() => void)[] = []
  const plugin = {
    inject: ['directChat'] as const,
    apply(ctx: { directChat: DirectChatService; effect(fn: () => () => void): void }) {
      ctx.effect(() => ctx.directChat.registerEngine(createAcpEngine({
        id: 'template-acp',
        label: 'Template ACP',
        command: process.execPath,
        args: ['-v'],
        localArchive: true,
        forkCapability: 'negotiated',
      })))
    },
  }
  plugin.apply({ directChat: service, effect: fn => { disposers.push(fn()) } })
  assert.equal(service.hasEngine('template-acp'), true)
  for (const stop of disposers.reverse()) stop()
  assert.equal(service.hasEngine('template-acp'), false)
})

test('external engines declaring dshProtocol can be granted and revoked via Settings setDshAccess', async t => {
  const { service, json } = await mountDirectChat(t, { engines: [] })
  const stop = service.registerEngine({
    id: 'ext-dsh-acp',
    label: 'External DSH ACP',
    dshProtocol: 'openai-responses',
    async start({ resumeId }: { resumeId?: string }) {
      return {
        id: resumeId ?? 'ext-1',
        options: [],
        async prompt() { return { stopReason: 'end_turn' } },
        async configure() { return [] },
        async cancel() {},
        async close() {},
      }
    },
  })
  t.after(stop)

  const before = (await json(200, '/engines')).engines as { id: string; dshProtocol?: string; dshGrantable?: boolean; dshGranted?: boolean }[]
  const initialRow = before.find(e => e.id === 'ext-dsh-acp')
  assert.equal(initialRow?.dshProtocol, undefined)
  assert.equal(initialRow?.dshGrantable, true)
  assert.equal(initialRow?.dshGranted, false)

  await json(200, '/engines/ext-dsh-acp/profiles', { action: 'setDshAccess', enabled: true })
  const afterGrant = (await json(200, '/engines')).engines as { id: string; dshProtocol?: string; dshGrantable?: boolean; dshGranted?: boolean }[]
  const grantedRow = afterGrant.find(e => e.id === 'ext-dsh-acp')
  assert.equal(grantedRow?.dshProtocol, 'openai-responses')
  assert.equal(grantedRow?.dshGrantable, true)
  assert.equal(grantedRow?.dshGranted, true)

  await json(200, '/engines/ext-dsh-acp/profiles', { action: 'setDshAccess', enabled: false })
  const afterRevoke = (await json(200, '/engines')).engines as { id: string; dshProtocol?: string; dshGrantable?: boolean; dshGranted?: boolean }[]
  const revokedRow = afterRevoke.find(e => e.id === 'ext-dsh-acp')
  assert.equal(revokedRow?.dshProtocol, undefined)
  assert.equal(revokedRow?.dshGrantable, true)
  assert.equal(revokedRow?.dshGranted, false)
})

test('registry rejects unknown dshProtocol and dsh-direct-chat/ui-slots exposes runtime slot names', async () => {
  const reg = createEngineRegistry({ engines: [] })
  assert.throws(() => reg.register({
    id: 'bad-proto',
    label: 'Bad Proto',
    dshProtocol: 'unknown-wire' as never,
    start() { throw new Error('must not start') },
  }), /dshProtocol/)

  const slots = await import('dsh-direct-chat/ui-slots')
  assert.equal(slots.directChatMessageActionsSlot, 'direct-chat.message.actions')
  assert.equal(slots.directChatToolCardSlot, 'direct-chat.tool.card')
  assert.equal(slots.directChatComposerActionsSlot, 'direct-chat.composer.actions')
  assert.equal(slots.directChatSettingsEngineSlot, 'direct-chat.settings.engine')
})

test('GET /engines exposes accurate features for built-in engines and external ACP plugins', async t => {
  const { service, mountSibling, json } = await mountDirectChat(t, { engines: [] })
  mountSibling(claudePlugin)
  mountSibling(codexPlugin)
  const stopPlainAcp = service.registerEngine(createAcpEngine({
    id: 'plain-acp',
    label: 'Plain ACP',
    command: process.execPath,
    dshProtocol: 'openai-responses',
  }))
  const stopSkillsAcp = service.registerEngine(createAcpEngine({
    id: 'skills-acp',
    label: 'Skills ACP',
    command: process.execPath,
    skillsDir: { env: 'CUSTOM_CONFIG_DIR', subdir: 'skills' },
  }))
  t.after(() => {
    stopPlainAcp()
    stopSkillsAcp()
  })

  type EngineFeaturePayload = {
    id: string
    features?: {
      builtin: boolean
      history: boolean
      fork: boolean
      steer: boolean
      accountUsage: boolean
      sessionConfig: boolean
      dshProvider: boolean
      dshGranted: boolean
      isolation: boolean
      summarize: boolean
      terminalResume: boolean
      cliManage: boolean
      sideQuestion: boolean
    }
  }
  const enginesBefore = (await json(200, '/engines')).engines as EngineFeaturePayload[]
  const claude = enginesBefore.find(e => e.id === 'claude')?.features
  const codex = enginesBefore.find(e => e.id === 'codex')?.features
  const plain = enginesBefore.find(e => e.id === 'plain-acp')?.features
  const skills = enginesBefore.find(e => e.id === 'skills-acp')?.features

  assert.equal(claude?.builtin, true)
  assert.equal(claude?.accountUsage, true)
  assert.equal(claude?.isolation, true)
  assert.equal(claude?.sessionConfig, true)
  assert.equal(claude?.steer, true)
  assert.equal(claude?.sideQuestion, true)

  assert.equal(codex?.builtin, true)
  assert.equal(codex?.accountUsage, true)
  assert.equal(codex?.steer, true)

  assert.deepEqual(plain, {
    builtin: false,
    history: true,
    fork: true,
    steer: false,
    accountUsage: false,
    sessionConfig: false,
    dshProvider: true,
    dshGranted: false,
    isolation: false,
    summarize: false,
    terminalResume: false,
    cliManage: false,
    sideQuestion: false,
  })
  assert.equal(skills?.sessionConfig, true)
  assert.equal(skills?.dshProvider, false)

  await json(200, '/engines/plain-acp/profiles', { action: 'setDshAccess', enabled: true })
  const enginesAfter = (await json(200, '/engines')).engines as EngineFeaturePayload[]
  assert.equal(enginesAfter.find(e => e.id === 'plain-acp')?.features?.dshGranted, true)
})

test('registry validates assets and surfaces external ACP assets in scan, instructions, and session MCP summary', async t => {
  const reg = createEngineRegistry({ engines: [] })
  const dummyStart = () => { throw new Error('must not start') }
  for (const bad of [
    { skills: { mode: 'dir', dir: 'relative/skills' } },
    { skills: { mode: 'dir', dir: '~/../escape' } },
    { skills: { mode: 'unknown', dir: '~/skills' } },
    { instructions: { file: '~/AGENTS.md', overrideFile: '../evil.md' } },
    { mcpConfig: { file: '~/mcp.yaml', format: 'yaml' } },
  ]) {
    assert.throws(() => reg.register({ id: 'bad-assets', label: 'Bad Assets', assets: bad as never, start: dummyStart }), /assets/)
  }

  const { root, service, json } = await mountDirectChat(t, { engines: [] })
  const home = join(root, 'home')
  const extDir = join(home, '.ext-acp')
  await mkdir(extDir, { recursive: true, mode: 0o700 })
  await writeFile(join(extDir, 'mcp.json'), JSON.stringify({
    mcpServers: { extSrv: { command: 'ext-bin', env: { API_KEY: 'never-leak' } } },
  }), { mode: 0o600 })
  const stop = service.registerEngine({
    id: 'ext-assets',
    label: 'Ext Assets',
    assets: {
      skills: { mode: 'dir', dir: '~/.ext-acp/skills' },
      instructions: { file: '~/.ext-acp/AGENTS.md' },
      mcpConfig: { file: '~/.ext-acp/mcp.json', format: 'json' },
    },
    async start({ resumeId }: { resumeId?: string }) {
      return {
        id: resumeId ?? 'ext-assets-1',
        options: [],
        async prompt() { return { stopReason: 'end_turn' } },
        async configure() { return [] },
        async cancel() {},
        async close() {},
      }
    },
  })
  t.after(stop)

  const scan = await json(200, '/shared-assets/scan') as {
    engines: { id: string; label: string; hasSkills: boolean; canScopeSkills: boolean; hasInstructions: boolean }[]
    nativeMcp: Record<string, { name: string; hasAuthHints: boolean }[]>
  }
  assert.ok(scan.engines.some(e => e.id === 'ext-assets' && e.label === 'Ext Assets' && e.hasSkills && e.canScopeSkills && e.hasInstructions))
  assert.deepEqual(scan.nativeMcp['ext-assets'], [{ name: 'extSrv', hasAuthHints: true }])
  assert.doesNotMatch(JSON.stringify(scan), /never-leak/)

  const inst = await json(200, '/shared-assets/instructions') as {
    engines: { id: string; label: string }[]
    items: { engine: string; label: string }[]
  }
  assert.ok(inst.engines.some(e => e.id === 'ext-assets' && e.label === 'Ext Assets'))
  assert.ok(inst.items.some(i => i.engine === 'ext-assets' && i.label === 'Ext Assets'))

  const created = await json(201, '/sessions', { engine: 'ext-assets', cwd: home }) as { id: string }
  const mcp = await json(200, `/sessions/${created.id}/mcp`) as {
    summary: { hostConfigPath?: string; hostServers?: { name: string; transport: string }[] }
  }
  assert.equal(mcp.summary.hostConfigPath, '~/.ext-acp/mcp.json')
  assert.deepEqual(mcp.summary.hostServers, [{ name: 'extSrv', transport: 'stdio' }])
  assert.doesNotMatch(JSON.stringify(mcp), /never-leak/)
})
