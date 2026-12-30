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
