import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { compileFunction } from 'node:vm'
import { build } from 'esbuild'

const bundled = await build({
  entryPoints: [fileURLToPath(new URL('./selection-quote.mts', import.meta.url))],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'es2022',
  write: false,
})
const mod: { exports: typeof import('./selection-quote.mts') } = { exports: {} as typeof import('./selection-quote.mts') }
compileFunction(bundled.outputFiles[0].text, ['module', 'exports'])(mod, mod.exports)
const { composePromptWithQuotes, formatSelectionQuote, insertQuotedText, splitUserMessageQuotes } = mod.exports

test('formatSelectionQuote trims blanks, normalizes newlines, and prefixes blockquote lines', () => {
  assert.equal(formatSelectionQuote('   \n\t  '), '')
  assert.equal(formatSelectionQuote('line 1\r\n\r\nline 2'), '> line 1\n>\n> line 2')
})

test('formatSelectionQuote truncates oversized selections cleanly', () => {
  const long = 'a'.repeat(2500)
  const quoted = formatSelectionQuote(long)
  assert.ok(quoted.startsWith('> '))
  assert.ok(quoted.endsWith('…'))
  assert.ok(quoted.length < 2010)
})

test('insertQuotedText preserves existing draft text and skips empty quotes', () => {
  assert.equal(insertQuotedText('existing', '   '), 'existing')
  assert.equal(insertQuotedText('', 'hello'), '> hello\n\n')
  assert.equal(insertQuotedText('Please check:', 'a\nb'), 'Please check:\n\n> a\n> b\n\n')
})

test('composePromptWithQuotes formats multiple quotes separately from body', () => {
  assert.equal(composePromptWithQuotes([], '   '), '')
  assert.equal(composePromptWithQuotes(['  '], 'hello'), 'hello')
  assert.equal(composePromptWithQuotes(['first', 'second'], ''), '> first\n\n> second')
  assert.equal(composePromptWithQuotes(['first\nline 2'], 'Explain this'), '> first\n> line 2\n\nExplain this')
})

test('splitUserMessageQuotes parses blockquotes, ignores inline >, and collapses separators', () => {
  assert.deepEqual(splitUserMessageQuotes('a > b'), [{ kind: 'text', text: 'a > b' }])
  assert.deepEqual(splitUserMessageQuotes('> quoted line\n\nReply here'), [
    { kind: 'quote', text: 'quoted line' },
    { kind: 'text', text: 'Reply here' },
  ])
  assert.deepEqual(splitUserMessageQuotes('Intro\n\n> q1\n> q1b\n\n> q2\n\nOutro'), [
    { kind: 'text', text: 'Intro' },
    { kind: 'quote', text: 'q1\nq1b' },
    { kind: 'quote', text: 'q2' },
    { kind: 'text', text: 'Outro' },
  ])
})
