import { messageQuoteRanges, quoteTextOf } from '@deepseek-ai/dsh-message-quotes/src/client/quote-text.ts'

const MAX_QUOTE_CHARS = 2000

export function formatSelectionQuote(raw: string): string {
  const normalized = raw.replace(/\r\n?/g, '\n').trim()
  if (!normalized) return ''
  const clipped = normalized.length > MAX_QUOTE_CHARS
    ? `${normalized.slice(0, MAX_QUOTE_CHARS).trimEnd()}…`
    : normalized
  return clipped
    .split('\n')
    .map(line => (line ? `> ${line}` : '>'))
    .join('\n')
}

export function insertQuotedText(draft: string, rawQuote: string): string {
  const quoted = formatSelectionQuote(rawQuote)
  if (!quoted) return draft
  if (!draft.trim()) return `${quoted}\n\n`
  return `${draft.trimEnd()}\n\n${quoted}\n\n`
}

export function composePromptWithQuotes(quotes: readonly string[], body: string): string {
  const formattedQuotes = quotes.map(formatSelectionQuote).filter(Boolean)
  const trimmedBody = body.trim()
  if (!formattedQuotes.length) return trimmedBody ? body : ''
  const quoteBlock = formattedQuotes.join('\n\n')
  return trimmedBody ? `${quoteBlock}\n\n${trimmedBody}` : quoteBlock
}

export type UserMessageSegment =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'quote'; readonly text: string }

function collapseQuoteSeparator(text: string): string {
  return text.replace(/^\r?\n\r?\n/, '').replace(/\r?\n\r?\n$/, '')
}

export function splitUserMessageQuotes(text: string): readonly UserMessageSegment[] {
  const ranges = messageQuoteRanges(text)
  if (!ranges.length) return text ? [{ kind: 'text', text }] : []
  const segments: UserMessageSegment[] = []
  let cursor = 0
  for (const range of ranges) {
    if (range.start > cursor) {
      const raw = text.slice(cursor, range.start)
      const cleaned = cursor === 0 ? raw.replace(/\r?\n\r?\n$/, '') : collapseQuoteSeparator(raw)
      if (cleaned) segments.push({ kind: 'text', text: cleaned })
    }
    const quoted = quoteTextOf(text.slice(range.start, range.end)).trim()
    if (quoted) segments.push({ kind: 'quote', text: quoted })
    cursor = range.end
  }
  if (cursor < text.length) {
    const tail = text.slice(cursor).replace(/^\r?\n\r?\n/, '')
    if (tail) segments.push({ kind: 'text', text: tail })
  }
  return segments
}
