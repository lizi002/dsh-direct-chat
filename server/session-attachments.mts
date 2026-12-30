import { randomUUID } from 'node:crypto'
import { closeSync, constants, createWriteStream, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { basename, join } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { EngineMedia, EngineSession } from '../engines/types.mjs'
import { bodyLimit, reject } from './http.mjs'
import { nativeUuid } from './native-history.mjs'
import { imageType } from './workspace-file.mjs'
import type { QueueItem as PendingItem } from './session-storage.mjs'

export type StagedFileAttachment = {
  type: 'file'
  uploadId: string
  stagedPath: string
  bytes: number
  mimeType: string
  name: string
}
export type InlineFileAttachment = Omit<EngineMedia, 'type'> & { type: 'file' }
export type Attachment = EngineMedia | InlineFileAttachment | StagedFileAttachment
export function isStagedFile(file: Attachment): file is StagedFileAttachment {
  return file.type === 'file' && 'uploadId' in file
}
type Metadata = { type?: string; name?: string; mimeType?: string; previewId?: string }
type MessageRecord = { id: string; messages?: readonly { attachments?: readonly Metadata[] }[] }
type QueueItem = { id: string; attachments?: readonly Metadata[] }
type QueueSession = { record: { id: string; queue: readonly QueueItem[] } }
type ImageResponse = {
  writeHead(status: number, headers: Record<string, string | number>): void
  end(bytes: Buffer): void
}

const attachmentLimit = 8 * 1024 * 1024
const attachmentMime = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i
const attachmentExtension = (name = '') => /\.[a-z0-9]{1,20}$/i.exec(name)?.[0] ?? ''

function attachmentName(name: unknown) {
  const filename = typeof name === 'string'
    ? basename(name.replaceAll('\\', '/')).replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, '_').trim() : ''
  if (!filename || filename === '.' || filename === '..') return 'file'
  const ext = attachmentExtension(filename)
  return filename.slice(0, filename.length - ext.length).slice(0, 255 - ext.length).toWellFormed() + ext
}

export function attachmentFilename({ type, name, previewId }: Metadata) {
  if (typeof previewId !== 'string' || !nativeUuid.test(previewId)) return
  return type === 'file' ? previewId + attachmentExtension(name) : previewId
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object'
}

export function attachmentsFor(input: unknown, capabilities?: EngineSession['capabilities']): Attachment[] {
  if (input === undefined) return []
  if (!Array.isArray(input) || input.length > 16) throw reject(400, 'Invalid attachment list')
  let bytes = 0
  return input.map((file: unknown) => {
    if (!isRecord(file)) throw reject(400, 'Unsupported attachment type')
    const { type, data } = file
    const generic = type === 'file'
    if (!generic && ((type !== 'image' && type !== 'audio') || !capabilities?.[type])) {
      throw reject(400, 'Unsupported attachment type')
    }
    const mimeType = generic && (file.mimeType === undefined || file.mimeType === '') ? 'application/octet-stream' : file.mimeType
    if (typeof mimeType !== 'string' || mimeType !== mimeType.trim() || !attachmentMime.test(mimeType) ||
        (!generic && !mimeType.startsWith(type + '/'))) throw reject(400, 'Invalid attachment media type')
    if (type === 'image' && capabilities?.imageMimeTypes && !capabilities.imageMimeTypes.includes(mimeType)) {
      throw reject(400, 'Unsupported image format')
    }
    if (typeof data !== 'string' || (!generic && !data.length) || data.length % 4 || /[^a-z0-9+/=]|=[^=]|={3}/i.test(data)) {
      throw reject(400, 'Invalid attachment encoding')
    }
    bytes += Buffer.byteLength(data, 'base64')
    if (bytes > attachmentLimit) throw reject(413, 'Attachments exceed 8 MiB')
    if (type === 'file') return { type, mimeType, data, name: attachmentName(file.name) }
    return { type, mimeType, data, name: String(file.name || type).slice(0, 255) }
  })
}

export function createSessionAttachments(store: string) {
  const mediaRoot = join(realpathSync(store), 'media')

  function mediaDirectory(id: string, create = false) {
    if (typeof id !== 'string' || basename(id) !== id || !id || id === '.' || id === '..') throw reject(404, 'Attachment not found')
    const directory = join(mediaRoot, id)
    for (const path of [mediaRoot, directory]) {
      if (create) {
        try { mkdirSync(path, { mode: 0o700 }) }
        catch (error) { if (!isRecord(error) || error.code !== 'EEXIST') throw error }
      }
      const stat = lstatSync(path, { throwIfNoEntry: false })
      if (!stat) return
      if (!stat.isDirectory()) throw reject(403, 'Attachment storage is not accessible')
    }
    return directory
  }

  function storedAttachment(record: MessageRecord | undefined, key: string | null) {
    if (!record || typeof key !== 'string' || !nativeUuid.test(key)) throw reject(404, 'Attachment not found')
    const attachment = record.messages?.flatMap(message => message.attachments || []).find(item => item.previewId === key)
    if (!attachment) throw reject(404, 'Attachment not found')
    const directory = mediaDirectory(record.id)
    const filename = attachmentFilename(attachment)
    if (!directory || !filename || !lstatSync(join(directory, filename), { throwIfNoEntry: false })?.isFile()) {
      throw reject(404, 'Attachment not found')
    }
    return { attachment, directory, filename }
  }

  function stagedFilename(uploadId: string, name: string) {
    if (!nativeUuid.test(uploadId)) return
    return 'staged-' + uploadId + attachmentExtension(name)
  }

  function inspectStagedFile(id: string, uploadId: string, name: string) {
    const directory = mediaDirectory(id)
    const filename = stagedFilename(uploadId, name)
    if (!directory || !filename) throw reject(404, 'Uploaded attachment not found')
    const path = join(directory, filename)
    const entry = process.platform === 'win32' ? lstatSync(path, { bigint: true, throwIfNoEntry: false }) : undefined
    if (entry && !entry.isFile()) throw reject(404, 'Uploaded attachment not found')
    let fd: number
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    } catch {
      throw reject(404, 'Uploaded attachment not found')
    }
    try {
      const stat = fstatSync(fd, { bigint: true })
      const uid = process.geteuid?.()
      if (!stat.isFile() || stat.nlink !== 1n || (uid !== undefined && stat.uid !== BigInt(uid)) ||
          (entry && (entry.dev !== stat.dev || entry.ino !== stat.ino))) {
        throw reject(404, 'Uploaded attachment not found')
      }
      return { path, bytes: Number(stat.size) }
    } finally { closeSync(fd) }
  }

  async function receiveFileUpload(id: string, req: IncomingMessage | NodeJS.ReadableStream & { headers?: Record<string, string | string[] | undefined>; aborted?: boolean },
    meta: { name?: string | null; mimeType?: string | null }) {
    const contentType = Array.isArray(req.headers?.['content-type']) ? req.headers['content-type'][0] : req.headers?.['content-type']
    if (!/^application\/octet-stream\b/i.test(contentType || '')) throw reject(415, 'Expected application/octet-stream')
    const name = attachmentName(meta.name)
    const rawMime = typeof meta.mimeType === 'string' ? meta.mimeType.trim() : ''
    const mimeType = rawMime && attachmentMime.test(rawMime) ? rawMime : 'application/octet-stream'
    const directory = mediaDirectory(id, true)
    if (!directory) throw reject(409, 'Attachment storage is unavailable')
    const uploadId = randomUUID()
    const filename = stagedFilename(uploadId, name)
    if (!filename) throw reject(409, 'Attachment storage is unavailable')
    const stagedPath = join(directory, filename)
    const tmpPath = join(directory, '.upload-' + uploadId + '.tmp')
    let bytes = 0
    const out = createWriteStream(tmpPath, { flags: 'wx', mode: 0o600 })
    const count = new Transform({
      transform(chunk: Buffer | string, _encoding, callback) {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
        bytes += buf.length
        callback(null, buf)
      },
    })
    try {
      await pipeline(req, count, out)
      if (req.aborted) throw reject(499, 'Upload aborted')
      renameSync(tmpPath, stagedPath)
    } catch (error) {
      try { rmSync(tmpPath, { force: true }) } catch {}
      try { rmSync(stagedPath, { force: true }) } catch {}
      throw error
    }
    return { uploadId, name, mimeType, bytes }
  }

  function resolveAttachments(id: string, input: unknown, capabilities?: EngineSession['capabilities']): Attachment[] {
    if (input === undefined) return []
    if (!Array.isArray(input) || input.length > 16) throw reject(400, 'Invalid attachment list')
    const inlineIndices: number[] = []
    const inlineInputs: unknown[] = []
    const results: (Attachment | undefined)[] = new Array(input.length)
    const seenUploads = new Set<string>()
    for (let i = 0; i < input.length; i++) {
      const file = input[i]
      if (isRecord(file) && file.type === 'file' && typeof file.uploadId === 'string') {
        if ('data' in file && file.data !== undefined) throw reject(400, 'Invalid attachment payload')
        if (!nativeUuid.test(file.uploadId)) throw reject(400, 'Invalid attachment upload reference')
        if (seenUploads.has(file.uploadId)) throw reject(400, 'Duplicate attachment upload reference')
        seenUploads.add(file.uploadId)
        const name = attachmentName(file.name)
        const mimeType = file.mimeType === undefined || file.mimeType === '' ? 'application/octet-stream' : file.mimeType
        if (typeof mimeType !== 'string' || mimeType !== mimeType.trim() || !attachmentMime.test(mimeType)) {
          throw reject(400, 'Invalid attachment media type')
        }
        const { path, bytes } = inspectStagedFile(id, file.uploadId, name)
        results[i] = { type: 'file', uploadId: file.uploadId, stagedPath: path, bytes, mimeType, name }
      } else {
        inlineIndices.push(i)
        inlineInputs.push(file)
      }
    }
    if (inlineInputs.length) {
      const validated = attachmentsFor(inlineInputs, capabilities)
      for (let j = 0; j < inlineIndices.length; j++) results[inlineIndices[j]] = validated[j]
    }
    return results as Attachment[]
  }

  function queueFile(s: QueueSession, item: QueueItem, create = false) {
    const directory = mediaDirectory(s.record.id, create)
    if (!directory || !nativeUuid.test(item.id)) throw reject(409, 'Queued attachments are unavailable')
    return join(directory, 'queued-' + item.id + '.json')
  }

  function discardQueueFiles(s: QueueSession, item: QueueItem) {
    if (!item.attachments?.length) return
    try {
      const directory = mediaDirectory(s.record.id)
      const files = queuedFiles(s, item)
      if (directory) {
        for (const file of files) {
          if (isRecord(file) && file.type === 'file' && typeof file.uploadId === 'string') {
            const filename = stagedFilename(file.uploadId, attachmentName(file.name))
            if (filename) try { rmSync(join(directory, filename), { force: true }) } catch {}
          }
        }
      }
    } catch {}
    try { rmSync(queueFile(s, item), { force: true }) } catch {}
  }

  function queuedFiles(s: QueueSession, item: QueueItem): unknown[] {
    if (!item.attachments?.length) return []
    const path = queueFile(s, item)
    // Windows has no O_NOFOLLOW. Check the directory entry and verify the opened file before reading.
    const entry = process.platform === 'win32' ? lstatSync(path, { bigint: true }) : undefined
    if (entry && !entry.isFile()) throw reject(409, 'Queued attachments are unavailable')
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = fstatSync(fd, { bigint: true })
      if (!stat.isFile() || stat.size > bodyLimit || (entry && (entry.dev !== stat.dev || entry.ino !== stat.ino))) {
        throw reject(409, 'Queued attachments are unavailable')
      }
      const files: unknown = JSON.parse(readFileSync(fd, 'utf8'))
      if (!Array.isArray(files)) throw reject(409, 'Queued attachments are unavailable')
      return files
    } finally { closeSync(fd) }
  }

  function queuedAttachments(s: QueueSession, item: PendingItem, capabilities?: EngineSession['capabilities']) {
    const files = resolveAttachments(s.record.id, queuedFiles(s, item), capabilities)
    const expected = item.attachments ?? []
    if (files.length !== expected.length || files.some((file, i) => {
      const entry = expected[i]
      const fileBytes = isStagedFile(file) ? file.bytes : Buffer.byteLength(file.data, 'base64')
      return entry.type !== file.type || entry.name !== file.name || entry.mimeType !== file.mimeType ||
        (entry.bytes !== undefined && entry.bytes !== fileBytes)
    })) throw reject(409, 'Queued attachments do not match the pending message')
    return files
  }

  function restoreQueueSizes(s: QueueSession, item: PendingItem) {
    if (!item.attachments?.some(file => file.bytes === undefined)) return
    try {
      const files = queuedAttachments(s, item, { image: true, audio: true })
      item.attachments.forEach((file, index) => {
        const resolved = files[index]
        file.bytes ??= isStagedFile(resolved) ? resolved.bytes : Buffer.byteLength(resolved.data, 'base64')
      })
    } catch { /* Missing payloads can still be removed from a restored queue. */ }
  }

  function stageQueueItem(s: QueueSession, text: string, files: readonly Attachment[], clientRequestId?: string) {
    const item: PendingItem = { id: randomUUID(), text, ...(clientRequestId ? { clientRequestId } : {}) }
    if (!files.length) return item
    item.attachments = files.map(file => ({
      name: file.name, type: file.type, mimeType: file.mimeType,
      bytes: isStagedFile(file) ? file.bytes : Buffer.byteLength(file.data, 'base64'),
    }))
    const serialized = files.map(file => isStagedFile(file)
      ? { type: 'file', uploadId: file.uploadId, name: file.name, mimeType: file.mimeType }
      : file)
    const fd = openSync(queueFile(s, item, true), 'wx', 0o600)
    try {
      try { writeFileSync(fd, JSON.stringify(serialized)) } finally { closeSync(fd) }
    } catch (error) {
      discardQueueFiles(s, item)
      throw error
    }
    return item
  }

  function stageAttachments(id: string, files: readonly Attachment[]) {
    const created: string[] = []
    const moved: { from: string; to: string }[] = []
    const references: { name: string; mimeType: string; path: string }[] = []
    const discard = () => {
      for (const path of created) rmSync(path, { force: true })
      for (const { from, to } of moved) {
        try { renameSync(to, from) } catch { try { rmSync(to, { force: true }) } catch {} }
      }
    }
    try {
      let directory: string | undefined
      const attachments = files.map(file => {
        const { name, type, mimeType } = file
        const metadata = { name, type, mimeType }
        if (isStagedFile(file)) {
          directory ??= mediaDirectory(id, true)
          const stored = { ...metadata, previewId: randomUUID() }
          const filename = attachmentFilename(stored)
          if (!directory || !filename) throw reject(409, 'Attachment storage is unavailable')
          const path = join(directory, filename)
          renameSync(file.stagedPath, path)
          moved.push({ from: file.stagedPath, to: path })
          references.push({ name, mimeType, path })
          return stored
        }
        if (type === 'audio') return metadata
        const bytes = Buffer.from(file.data, 'base64')
        if (type === 'image' && !imageType(bytes)) return metadata
        directory ??= mediaDirectory(id, true)
        const stored = { ...metadata, previewId: randomUUID() }
        const filename = attachmentFilename(stored)
        if (!directory || !filename) throw reject(409, 'Attachment storage is unavailable')
        const path = join(directory, filename)
        const fd = openSync(path, 'wx', 0o600)
        created.push(path)
        try { writeFileSync(fd, bytes) } finally { closeSync(fd) }
        if (type === 'file') references.push({ name, mimeType, path })
        return stored
      })
      const media = files.filter((file): file is EngineMedia => file.type !== 'file')
      return { attachments, references, media, discard }
    } catch (error) {
      discard()
      throw error
    }
  }

  function sendQueuedImage(res: ImageResponse, s: QueueSession | undefined, itemId: string | null, indexParam: string | null) {
    const index = Number(indexParam)
    const item = s?.record.queue.find(row => row.id === itemId)
    const attachment = Number.isSafeInteger(index) && index >= 0 && String(index) === indexParam
      ? item?.attachments?.[index] : undefined
    if (!s || !item || attachment?.type !== 'image') throw reject(404, 'Queued image not found')
    let file: unknown
    try { file = queuedFiles(s, item)[index] }
    catch (error) {
      if (!isRecord(error) || error.code !== 'ENOENT') throw error
      throw reject(404, 'Queued image not found')
    }
    if (!isRecord(file) || file.type !== attachment.type || file.mimeType !== attachment.mimeType || typeof file.data !== 'string') {
      throw reject(404, 'Queued image not found')
    }
    const bytes = Buffer.from(file.data, 'base64')
    if (bytes.length > attachmentLimit) throw reject(413, 'Attachments exceed 8 MiB')
    const mimeType = imageType(bytes)
    if (!mimeType || mimeType !== attachment.mimeType) throw reject(415, 'Unsupported queued image format')
    res.writeHead(200, {
      'Content-Type': mimeType, 'Content-Length': bytes.length,
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    })
    res.end(bytes)
  }

  return { mediaRoot, mediaDirectory, storedAttachment, receiveFileUpload, resolveAttachments, stageAttachments, queueFile, discardQueueFiles, queuedFiles,
    queuedAttachments, restoreQueueSizes, stageQueueItem, sendQueuedImage }
}
