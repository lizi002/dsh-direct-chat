import assert from 'node:assert/strict'
import test from 'node:test'
import { createHtmlDocument, encodeBase64, htmlAssetKind, htmlAssetLimits, relativeHtmlReference } from './html-preview.mts'

test('relativeHtmlReference accepts only local relative references', () => {
  for (const reference of ['./app.js', 'assets/main.css?v=1', '../shared/app.js#fragment', '中文 文件.js']) {
    assert.equal(relativeHtmlReference(reference), true, reference)
  }
  for (const reference of ['', 'https://example.invalid/a.js', '//example.invalid/a.js', 'file:///a.js',
    '/a.js', '\\a.js', '#a.js', '?a.js', 'a\\b.js', 'a\0b.js', 'a'.repeat(4097)]) {
    assert.equal(relativeHtmlReference(reference), false, reference)
  }
})

test('htmlAssetKind selects direct classic scripts and stylesheet links only', () => {
  assert.equal(htmlAssetKind('script', { type: null }, './app.js'), 'script')
  assert.equal(htmlAssetKind('script', { type: '' }, './app.js?v=1'), 'script')
  assert.equal(htmlAssetKind('script', { type: 'text/javascript' }, '../shared/app.js'), 'script')
  assert.equal(htmlAssetKind('script', { type: 'APPLICATION/JAVASCRIPT' }, './app.js'), 'script')
  assert.equal(htmlAssetKind('script', { type: 'module' }, './app.js'), undefined)
  assert.equal(htmlAssetKind('script', { type: 'application/ld+json' }, './data.js'), undefined)
  assert.equal(htmlAssetKind('script', {}, './app.ts'), undefined)
  assert.equal(htmlAssetKind('script', {}, 'https://example.invalid/a.js'), undefined)
  assert.equal(htmlAssetKind('script', {}, null), undefined)
  assert.equal(htmlAssetKind('link', { rel: 'stylesheet' }, './main.css'), 'stylesheet')
  assert.equal(htmlAssetKind('link', { rel: 'preload STYLESHEET' }, './main.css?v=1'), 'stylesheet')
  assert.equal(htmlAssetKind('link', { rel: 'icon' }, './icon.css'), undefined)
  assert.equal(htmlAssetKind('link', { rel: 'stylesheet' }, './main.js'), undefined)
  assert.equal(htmlAssetKind('link', { rel: 'stylesheet' }, '/main.css'), undefined)
  assert.equal(htmlAssetKind('img', { rel: 'stylesheet' }, './main.css'), undefined)
})

test('createHtmlDocument embeds HTML and assets as an inert base64 payload', () => {
  const bundle = {
    html: '<!doctype html><p>你好</p><script>window.ready = true</script></script><script>evil()</script>',
    assets: [{ kind: 'script' as const, reference: './app.js', text: 'window.asset = "</script>"' }],
  }
  const documentText = createHtmlDocument(bundle)
  assert.match(documentText, /^<!doctype html><meta charset="utf-8"><script>/)
  const payload = /const bundle=JSON\.parse\(text\("([A-Za-z0-9+/=]+)"\)\)/.exec(documentText)?.[1]
  assert.ok(payload)
  const decoded = JSON.parse(Buffer.from(payload, 'base64').toString('utf8')) as typeof bundle
  assert.deepEqual(decoded, bundle)
  assert.equal(documentText.includes('window.ready'), false)
  assert.equal(documentText.includes('evil()'), false)
  assert.equal(documentText.includes('window.asset'), false)
  assert.match(documentText, /document\.open\(\);document\.write\(html\);document\.close\(\)/)
  assert.equal(encodeBase64('hello 你好'), Buffer.from('hello 你好').toString('base64'))
})

test('asset limits keep the host preview bounds', () => {
  assert.deepEqual(htmlAssetLimits, { assetBytes: 4 * 1024 * 1024, totalBytes: 32 * 1024 * 1024, assets: 64 })
})
