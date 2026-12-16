import type { Readable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'

export async function* jsonLines(input: Readable) {
  const decoder = new StringDecoder('utf8')
  let parts: string[] = []
  for await (const chunk of input) {
    const text = typeof chunk === 'string' ? chunk : decoder.write(chunk)
    let start = 0
    for (let end = text.indexOf('\n'); end !== -1; end = text.indexOf('\n', start)) {
      parts.push(text.slice(start, end))
      yield parts.join('').replace(/\r$/, '')
      parts = []
      start = end + 1
    }
    if (start < text.length) parts.push(text.slice(start))
  }
  const final = parts.join('') + decoder.end()
  if (final) yield final
}

export function jsonFrame(message: unknown) {
  return JSON.stringify(message).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029') + '\n'
}
