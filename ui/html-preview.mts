/** Builds the isolated document for interactive HTML previews with local classic scripts and stylesheets. */

export type HtmlAssetKind = 'script' | 'stylesheet'
export type HtmlAsset = { kind: HtmlAssetKind; reference: string; text: string }
export type HtmlBundle = { html: string; assets: readonly HtmlAsset[] }
export type ReadHtmlAsset = (reference: string, signal: AbortSignal) => Promise<Uint8Array<ArrayBuffer>>

export const htmlAssetLimits = { assetBytes: 4 * 1024 * 1024, totalBytes: 32 * 1024 * 1024, assets: 64 } as const

const base64ChunkBytes = 0x8000
const utf8 = new TextDecoder('utf-8', { fatal: true })

/** Validate one attribute reference that may name a local HTML dependency. */
export function relativeHtmlReference(reference: string) {
  return reference.length > 0 && reference.length <= 4096 && !reference.includes('\0') &&
    !reference.includes('\\') && !/^(?:[a-z][a-z\d+.-]*:|[/\\#?])/iu.test(reference)
}

/** Classify one parsed element reference as a packable local script or stylesheet. */
export function htmlAssetKind(localName: string, attributes: { type?: string | null; rel?: string | null },
  reference: string | null): HtmlAssetKind | undefined {
  if (!reference) return undefined
  let kind: HtmlAssetKind
  if (localName === 'script') {
    const type = attributes.type?.trim().toLowerCase() ?? ''
    if (type && type !== 'text/javascript' && type !== 'application/javascript') return undefined
    kind = 'script'
  } else if (localName === 'link') {
    if (!(attributes.rel ?? '').toLowerCase().split(/\s+/u).includes('stylesheet')) return undefined
    kind = 'stylesheet'
  } else return undefined
  if (!relativeHtmlReference(reference)) return undefined
  const suffix = reference.search(/[?#]/u)
  const path = suffix === -1 ? reference : reference.slice(0, suffix)
  return (kind === 'script' ? /\.js$/iu : /\.css$/iu).test(path) ? kind : undefined
}

/** UTF-8 encode Unicode text as base64 for the iframe bootstrap payload. */
export function encodeBase64(text: string) {
  const bytes = new TextEncoder().encode(text)
  const chunks: string[] = []
  for (let offset = 0; offset < bytes.length; offset += base64ChunkBytes) {
    chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + base64ChunkBytes)))
  }
  return btoa(chunks.join(''))
}

/**
 * Build the outer iframe document. Its resource URLs are created inside the sandbox,
 * because that opaque origin cannot load resource URLs created by the parent.
 */
export function createHtmlDocument(bundle: HtmlBundle) {
  const payload = encodeBase64(JSON.stringify({
    html: bundle.html,
    assets: bundle.assets.map(({ kind, reference, text }) => ({ kind, reference, text })),
  }))
  return `<!doctype html><meta charset="utf-8"><script>(()=>{
const bytes=data=>Uint8Array.from(atob(data),character=>character.charCodeAt(0));
const text=data=>new TextDecoder('utf-8',{fatal:true}).decode(bytes(data));
const bundle=JSON.parse(text("${payload}"));
let html=bundle.html;
if(bundle.assets.length){
  const parsed=new DOMParser().parseFromString(html,'text/html');
  for(const asset of bundle.assets){
    const script=asset.kind==='script';
    const url=URL.createObjectURL(new Blob([asset.text],{type:script?'application/javascript':'text/css'}));
    const attribute=script?'src':'href';
    for(const element of parsed.querySelectorAll(script?'script[src]':'link[rel~="stylesheet" i][href]')){
      if(element.getAttribute(attribute)===asset.reference)element.setAttribute(attribute,url);
    }
  }
  html='<!doctype html>'+parsed.documentElement.outerHTML;
}
document.open();document.write(html);document.close();
})()</script>`
}

/** Collect finite direct classic script and stylesheet references without mounting them in the parent page. */
export async function packHtml(html: string, read: ReadHtmlAsset | undefined, signal: AbortSignal): Promise<HtmlBundle> {
  signal.throwIfAborted()
  let total = new TextEncoder().encode(html).byteLength
  if (total > htmlAssetLimits.totalBytes) throw new Error('HTML package exceeds its total byte limit')
  if (typeof document === 'undefined') throw new Error('HTML preview requires a browser')
  const template = document.createElement('template')
  template.innerHTML = html
  const root = template.content
  // A base element leaves URL resolution to the browser.
  if (root.querySelector('base[href]') !== null) return { html, assets: [] }
  const assets: HtmlAsset[] = []
  const seen = new Set<string>()
  for (const element of root.querySelectorAll('script[src],link[href]')) {
    const script = element.localName === 'script'
    const reference = element.getAttribute(script ? 'src' : 'href')
    const kind = htmlAssetKind(element.localName, {
      type: element.getAttribute('type'),
      rel: element.getAttribute('rel'),
    }, reference)
    if (!kind || reference === null) continue
    const key = `${kind}:${reference}`
    if (seen.has(key)) continue
    if (assets.length >= htmlAssetLimits.assets) throw new Error('HTML package exceeds its asset count limit')
    signal.throwIfAborted()
    if (!read) throw new Error('HTML asset reader is unavailable')
    const bytes = await read(reference, signal)
    signal.throwIfAborted()
    const size = bytes.byteLength
    if (size > htmlAssetLimits.assetBytes) throw new Error('HTML asset exceeds its byte limit')
    total += size
    if (total > htmlAssetLimits.totalBytes) throw new Error('HTML package exceeds its total byte limit')
    const text = utf8.decode(bytes)
    assets.push({ kind, reference, text })
    seen.add(key)
  }
  return { html, assets }
}
