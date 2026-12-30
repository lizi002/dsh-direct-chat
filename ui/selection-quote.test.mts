import assert from 'node:assert/strict'
import test from 'node:test'
import { formatSelectionQuote, insertQuotedText } from './selection-quote.mts'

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
