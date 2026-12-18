export function unwrapAgyUserText(text: unknown) {
  if (typeof text !== 'string') return ''
  // A literal closing tag in a pasted example need not end the outer request.
  const match = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>(?=\s*(?:<ADDITIONAL_METADATA>|$))/i.exec(text)
  if (match) return match[1].trim()
  return text.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '').trim()
}
