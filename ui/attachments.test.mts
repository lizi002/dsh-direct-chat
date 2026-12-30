import assert from 'node:assert/strict'
import { test } from 'node:test'
import { attachmentKind, attachmentIssue, hasDraggedFiles } from './attachments.mts'

test('generic attachments stream without 8 MiB cap while inline media keeps size and count checks', () => {
  const png = { type: 'image/png', size: 1024 }
  const wav = { type: 'audio/wav', size: 8 * 1024 * 1024 }
  const markdown = { type: 'text/markdown', size: 0 }
  const hugeArchive = { type: 'application/zip', size: 200 * 1024 * 1024 }
  const hugeUnsupportedImage = { type: 'image/png', size: 20 * 1024 * 1024 }
  assert.equal(attachmentKind(png, { image: true }), 'image')
  assert.equal(attachmentKind(png, { image: true, imageMimeTypes: ['image/jpeg'] }), 'file')
  assert.equal(attachmentKind(wav, { audio: true }), 'audio')
  assert.equal(attachmentKind(markdown, { image: true }), 'file')
  assert.equal(attachmentIssue([markdown]), '')
  assert.equal(attachmentIssue([hugeArchive]), '')
  assert.equal(attachmentIssue([hugeArchive, png], { image: true }), '')
  assert.equal(attachmentIssue([hugeUnsupportedImage], { image: false }), '')
  assert.equal(attachmentIssue([hugeUnsupportedImage], { image: true }), 'attachment.size')
  assert.equal(attachmentIssue([wav, png]), 'attachment.size')
  assert.equal(attachmentIssue(Array(17).fill(png)), 'attachment.count')
  assert.equal(attachmentIssue(Array(17).fill(hugeArchive)), 'attachment.count')
  assert.equal(hasDraggedFiles({ types: ['text/uri-list'] }), false)
  assert.equal(hasDraggedFiles({ types: ['Files'] }), true)
})
