import { resolve } from 'node:path'
import { jsonFrame, jsonLines } from '../../server/json-lines.mjs'
import { asMillis } from '../../server/native-history.mjs'
import { pluginVersion } from '../../server/plugin-version.mjs'
import { spawnSessionCli } from '../common/cli-process.mjs'
import type { EngineHistoryEntry, PermissionEngineDefinition } from '../types.mjs'
import { createReplayAccumulator } from './client.mjs'

type History = NonNullable<PermissionEngineDefinition['history']>
type RawSession = { sessionId?: unknown; cwd?: unknown; title?: unknown; updatedAt?: unknown; createdAt?: unknown }
type InitReply = {
  protocolVersion?: number
  agentCapabilities?: {
    loadSession?: boolean
    sessionCapabilities?: { list?: unknown; load?: unknown }
    session_capabilities?: { list?: unknown; load?: unknown }
  }
}

export interface AcpHistoryOptions {
  readonly label: string
  readonly command: string
  readonly args: readonly string[]
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly timeoutMs?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

async function withAcpProbe<T>(
  { label, command, args, env, cwd, timeoutMs }: AcpHistoryOptions & { cwd: string },
  run: (client: {
    init: InitReply
    request<R>(method: string, params: Record<string, unknown>): Promise<R>
    onUpdate(handler: ((update: Record<string, unknown>) => void) | undefined): void
  }) => Promise<T>,
): Promise<T> {
  const timeout = timeoutMs ?? 10_000
  const pending = new Map<number, { resolve(value: unknown): void; reject(err: unknown): void; timer: NodeJS.Timeout }>()
  let requestId = 0
  let transportError: unknown
  let updateHandler: ((update: Record<string, unknown>) => void) | undefined

  function fail(error: unknown) {
    if (transportError) return
    transportError = error
    for (const entry of pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    pending.clear()
  }

  const spawnEnv = env ? { ...process.env, ...env } : undefined
  const child = spawnSessionCli(label, command, [...args], {
    cwd: resolve(cwd),
    ...(spawnEnv ? { env: spawnEnv } : {}),
    stdio: ['pipe', 'pipe', 'ignore'],
  }, fail)

  child.stdin.on('error', fail)

  const reading = (async () => {
    for await (const line of jsonLines(child.stdout)) {
      if (!line.trim() || transportError) continue
      let frame: { id?: number; method?: string; params?: unknown; result?: unknown; error?: { message?: string } }
      try { frame = JSON.parse(line) } catch { continue }
      if (frame.method === 'session/update' && updateHandler && isRecord(frame.params) && isRecord(frame.params.update)) {
        updateHandler(frame.params.update)
        continue
      }
      if (frame.method && frame.id != null) {
        try { child.stdin.write(jsonFrame({ jsonrpc: '2.0', id: frame.id, error: { code: -32601, message: 'Method not found' } })) } catch {}
        continue
      }
      if (frame.id == null) continue
      const entry = pending.get(frame.id)
      if (!entry) continue
      pending.delete(frame.id)
      clearTimeout(entry.timer)
      if (frame.error) entry.reject(new Error(typeof frame.error.message === 'string' ? frame.error.message : `${label} ACP error`))
      else entry.resolve(frame.result)
    }
  })().catch(fail)

  const exited = new Promise<void>(done => child.once('close', async () => {
    await reading
    fail(new Error(`${label} ACP probe exited`))
    done()
  }))

  function request<R>(method: string, params: Record<string, unknown>): Promise<R> {
    if (transportError) return Promise.reject(transportError)
    const id = ++requestId
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        rejectPromise(new Error(`${label} ACP probe timed out during ${method}`))
      }, timeout).unref()
      pending.set(id, { resolve: v => resolvePromise(v as R), reject: rejectPromise, timer })
      try {
        child.stdin.write(jsonFrame({ jsonrpc: '2.0', id, method, params }))
      } catch (error) {
        pending.delete(id)
        clearTimeout(timer)
        rejectPromise(error)
      }
    })
  }

  try {
    const init = await request<InitReply>('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'dsh-direct-chat', version: pluginVersion },
    })
    if (init?.protocolVersion !== 1) throw new Error(`Unsupported ${label} ACP protocol version`)
    return await run({ init, request, onUpdate: fn => { updateHandler = fn } })
  } finally {
    try { child.stdin.end() } catch {}
    const done = await Promise.race([exited.then(() => true), new Promise<false>(r => setTimeout(() => r(false), 500).unref())])
    if (!done) {
      try { child.kill('SIGTERM') } catch {}
      const killed = await Promise.race([exited.then(() => true), new Promise<false>(r => setTimeout(() => r(false), 500).unref())])
      if (!killed) try { child.kill('SIGKILL') } catch {}
    }
    await reading.catch(() => {})
  }
}

const placeholderDraftTitle = /^New session - \d{4}-\d{2}-\d{2}T/

export function createAcpHistory(options: AcpHistoryOptions): History {
  let listSupported: boolean | undefined
  let backoffUntil = 0
  const emptySessions = new Map<string, number>()

  return {
    async list({ home, directory, remoteId }) {
      if (listSupported === false || Date.now() < backoffUntil) return []
      try {
        return await withAcpProbe({ ...options, cwd: directory || home }, async ({ init, request }) => {
          const cap = init.agentCapabilities?.sessionCapabilities?.list ?? init.agentCapabilities?.session_capabilities?.list
          if (cap === undefined || cap === false) {
            listSupported = false
            return []
          }
          listSupported = true
          const entries: EngineHistoryEntry[] = []
          const seen = new Set<string>()
          let cursor: string | undefined
          for (let page = 0; page < 5 && entries.length < 200; page++) {
            const reply = await request<{ sessions?: readonly RawSession[]; nextCursor?: unknown }>('session/list', {
              ...(directory ? { cwd: directory } : {}),
              ...(cursor ? { cursor } : {}),
            })
            const rows = Array.isArray(reply?.sessions) ? reply.sessions : []
            for (const row of rows) {
              if (!isRecord(row) || typeof row.sessionId !== 'string' || !row.sessionId || typeof row.cwd !== 'string' || !row.cwd) continue
              if (seen.has(row.sessionId)) continue
              seen.add(row.sessionId)
              const title = typeof row.title === 'string' && row.title.trim() ? row.title.trim() : undefined
              const updatedAt = asMillis(row.updatedAt)
              const createdAt = asMillis(row.createdAt)
              if (remoteId !== row.sessionId) {
                if (title && placeholderDraftTitle.test(title)) continue
                const knownEmptyAt = emptySessions.get(row.sessionId)
                if (knownEmptyAt !== undefined && (updatedAt ?? 0) <= knownEmptyAt) continue
              }
              entries.push({
                remoteId: row.sessionId,
                cwd: row.cwd,
                ...(title ? { title } : {}),
                ...(createdAt !== undefined ? { createdAt } : {}),
                ...(updatedAt !== undefined ? { updatedAt } : {}),
                resumable: true,
              })
              if (entries.length >= 200) break
            }
            if (typeof reply?.nextCursor === 'string' && reply.nextCursor && reply.nextCursor !== cursor) {
              cursor = reply.nextCursor
            } else {
              break
            }
          }
          return entries
        })
      } catch {
        backoffUntil = Date.now() + 60_000
        return []
      }
    },

    async messages(entry) {
      try {
        const result = await withAcpProbe({ ...options, cwd: entry.cwd }, async ({ init, request, onUpdate }) => {
          const canLoad = init.agentCapabilities?.loadSession === true ||
            init.agentCapabilities?.sessionCapabilities?.load != null ||
            init.agentCapabilities?.session_capabilities?.load != null
          if (!canLoad) return []
          const replay = createReplayAccumulator()
          onUpdate(update => replay.receive(update))
          try {
            await request('session/load', { sessionId: entry.remoteId, cwd: entry.cwd, mcpServers: [] })
            return replay.finish()
          } finally {
            onUpdate(undefined)
          }
        })
        if (!result.length) emptySessions.set(entry.remoteId, entry.updatedAt ?? 0)
        else emptySessions.delete(entry.remoteId)
        return result
      } catch {
        return []
      }
    },
  }
}
