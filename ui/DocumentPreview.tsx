import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ComponentType, CSSProperties, PointerEvent as ReactPointerEvent, ReactNode } from 'react'
import { CodeBlock, DOCUMENT_ZOOM, StateDot, ZoomControls, type ZoomControlsHandle } from '@deepseek-ai/dsh-client-ui-primitives'
import { createHtmlDocument, packHtml, type ReadHtmlAsset } from './html-preview.mts'

type Translate = (key: string, params?: Record<string, unknown>) => string
type DocumentProps = { url: string; t: Translate }
type DocumentResult = { url: string } & (
  { data: Uint8Array<ArrayBuffer>; error?: never } | { error: string; data?: never }
)
type GetModules = () => { importChunk(plugin: string, chunk: string): Promise<unknown> } | null | undefined
type Zoom = { kind: 'fit-width' } | { kind: 'fixed'; scale: number }
type PdfPosition = { readonly page: number; readonly top?: number; readonly left?: number }
type PdfView = { readonly position: PdfPosition; readonly zoom?: Zoom; readonly failedPages?: readonly number[] }
type ZoomApplyOptions = { readonly origin?: { readonly clientX: number; readonly clientY: number }; readonly autoFit?: boolean }
type ViewportProps = {
  preference: Zoom; intrinsicWidth?: number; horizontalInset?: number
  labels: { controls: string; menu?: string; out: string; into: string; fitWidth: string; value(percent: number): string }
  signal?: AbortSignal
  onPreference(zoom: Zoom): void
  applyZoom?(zoom: number, options?: ZoomApplyOptions): void
  children: ReactNode
}
type PdfBodyProps = {
  content: { kind: 'bytes'; data: Uint8Array<ArrayBuffer> }
  useTabInfo(): { tab: { id: string; signal: AbortSignal } }
  useStore<T>(selector: (state: { byTab: Record<string, PdfView> }) => T): T
  actions: {
    position(id: string, position: PdfPosition): void
    zoom(id: string, zoom: Zoom): void
    failPage(id: string, page: number): void
    clearFailedPages(id: string): void
  }
  retainTab(id: string, signal: AbortSignal): void
  ZoomViewport: ComponentType<ViewportProps>
  loading: ReactNode; t: Translate
}
type PdfRenderer = { Body: ComponentType<PdfBodyProps>; error?: never } | { error: string; Body?: never }

export const DocumentModulesContext = createContext<GetModules | null>(null)
const previewModule = '@deepseek-ai/dsh-client-ui-sidebar-documentpreview'
const noRetain = () => {}
const defaultView: PdfView = { position: { page: 1 } }
const documentByteLimit = 64 * 1024 * 1024
const documentErrors: Readonly<Record<number, string | undefined>> = { 403: 'file.denied', 404: 'file.missing', 409: 'document.changed', 413: 'document.tooLarge', 415: 'file.unsupported', 503: 'document.converterUnavailable' }

function useDocumentBytes(url: string) {
  const [result, setResult] = useState<DocumentResult | null>(null)
  useEffect(() => {
    const request = new AbortController()
    fetch(url, { signal: request.signal })
      .then(response => {
        if (!response.ok) throw Object.assign(new Error('Document request failed'), { status: response.status })
        if (Number(response.headers.get('Content-Length')) > documentByteLimit) {
          throw Object.assign(new Error('Document exceeds preview size'), { status: 413 })
        }
        return response.arrayBuffer()
      })
      .then(bytes => {
        if (!request.signal.aborted) setResult(bytes.byteLength > documentByteLimit
          ? { url, error: 'document.tooLarge' } : { url, data: new Uint8Array(bytes) })
      }, (error: unknown) => {
        if (request.signal.aborted) return
        const message = error && typeof error === 'object' && 'status' in error && typeof error.status === 'number'
          ? documentErrors[error.status] : undefined
        setResult({ url, error: message ?? 'file.failed' })
      })
    return () => request.abort()
  }, [url])
  return result?.url === url ? result : null
}

function PreviewStatus({ error, t }: { error?: string; t: Translate }) {
  return error ? <p className="dchat-preview-status" role="alert">{t(error)}</p>
    : <p className="dchat-preview-status" role="status"><StateDot state="ongoing" />{t('file.loading')}</p>
}

function htmlText(data: Uint8Array<ArrayBuffer>) {
  const encoding = data[0] === 0xff && data[1] === 0xfe ? 'utf-16le'
    : data[0] === 0xfe && data[1] === 0xff ? 'utf-16be' : 'utf-8'
  return new TextDecoder(encoding).decode(data)
}

type HtmlFrame = { data: Uint8Array<ArrayBuffer>; readAsset?: ReadHtmlAsset; url?: string; failed?: boolean }

function InteractiveHtmlPreview({ data, path, readAsset, t }: {
  data: Uint8Array<ArrayBuffer>; path: string; readAsset?: ReadHtmlAsset; t: Translate
}) {
  const [frame, setFrame] = useState<HtmlFrame | null>(null)
  useEffect(() => {
    const request = new AbortController()
    let url: string | undefined
    void packHtml(htmlText(data), readAsset, request.signal).then(bundle => {
      request.signal.throwIfAborted()
      url = URL.createObjectURL(new Blob([createHtmlDocument(bundle)], { type: 'text/html' }))
      if (!request.signal.aborted) setFrame({ data, readAsset, url })
    }).catch(() => {
      if (!request.signal.aborted) setFrame({ data, readAsset, failed: true })
    })
    return () => {
      request.abort()
      if (url !== undefined) URL.revokeObjectURL(url)
    }
  }, [data, readAsset])
  if (frame?.data !== data || frame.readAsset !== readAsset) return <PreviewStatus t={t} />
  if (frame.failed || !frame.url) return <PreviewStatus error="file.htmlFailed" t={t} />
  return <iframe key={frame.url} className="dchat-document-html" title={path} src={frame.url}
    sandbox="allow-scripts" referrerPolicy="no-referrer" data-html-preview />
}

export function TextDocumentPreview({ url, path, mode, t, readAsset, renderCode }: DocumentProps & {
  path: string; mode: 'preview' | 'code'; readAsset?: ReadHtmlAsset; renderCode?(code: string): ReactNode
}) {
  const result = useDocumentBytes(url)
  const data = result?.data
  const text = useMemo(() => data && htmlText(data), [data])
  if (text === undefined || !data) return <PreviewStatus error={result?.error} t={t} />
  if (mode === 'code') return renderCode ? <>{renderCode(text)}</> : <div className="dchat-preview-scroll">
    <CodeBlock lang={/\.html?$/i.test(path) ? 'html' : 'text'} code={text} lineNumbers copyLabel={t('copy')} copiedLabel={t('copied')} />
  </div>
  return <InteractiveHtmlPreview data={data} path={path} readAsset={readAsset} t={t} />
}

const ZOOM_REVEAL_HEIGHT_PX = 96
const ZOOM_HIDE_DELAY_MS = 1600
const PINCH_SETTLE_DELAY_MS = 120

function wheelDeltaUnit(mode: number, viewportHeight: number) {
  return mode === 1 ? 16 : mode === 2 ? Math.max(1, viewportHeight) : 1
}

function PdfZoomViewport({ preference, intrinsicWidth, horizontalInset = 0, labels, signal, onPreference, applyZoom, children }: ViewportProps) {
  const scroll = useRef<HTMLDivElement>(null)
  const controls = useRef<ZoomControlsHandle>(null)
  const [width, setWidth] = useState(0)
  const [coarse] = useState(() => typeof window !== 'undefined' && Boolean(window.matchMedia?.('(pointer: coarse)').matches))
  const [controlsVisible, setControlsVisible] = useState(coarse)
  const [pinching, setPinching] = useState(false)
  const pinchZoomRef = useRef<number | undefined>(undefined)
  const pinchTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const hideTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const pointerInRevealZone = useRef(false)
  const controlsActive = useRef(false)

  const clearHide = useCallback(() => {
    clearTimeout(hideTimer.current)
    hideTimer.current = undefined
  }, [])
  const showControls = useCallback(() => {
    clearHide()
    setControlsVisible(true)
  }, [clearHide])
  const scheduleHide = useCallback(() => {
    clearHide()
    if (coarse || pointerInRevealZone.current || controlsActive.current || pinchTimer.current !== undefined) return
    hideTimer.current = setTimeout(() => {
      hideTimer.current = undefined
      setControlsVisible(false)
    }, ZOOM_HIDE_DELAY_MS)
  }, [clearHide, coarse])
  const handleActiveChange = useCallback((active: boolean) => {
    controlsActive.current = active
    if (active) showControls()
    else scheduleHide()
  }, [scheduleHide, showControls])
  const handlePointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== 'mouse') { showControls(); return }
    const inZone = event.clientY >= event.currentTarget.getBoundingClientRect().bottom - ZOOM_REVEAL_HEIGHT_PX
    pointerInRevealZone.current = inZone
    if (inZone) showControls()
    else scheduleHide()
  }, [scheduleHide, showControls])
  const handlePointerLeave = useCallback(() => {
    pointerInRevealZone.current = false
    scheduleHide()
  }, [scheduleHide])

  useLayoutEffect(() => {
    const node = scroll.current
    if (!node) return
    const measure = () => setWidth(node.clientWidth)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])
  const zoom = preference.kind === 'fit-width'
    ? (intrinsicWidth && width ? Math.min(1, Math.max(1, width - horizontalInset) / intrinsicWidth) : 1)
    : preference.scale
  const zoomRef = useRef(zoom)
  zoomRef.current = zoom
  useEffect(() => {
    if (!applyZoom || width <= 0 || pinchTimer.current !== undefined) return
    applyZoom(zoom, { autoFit: preference.kind === 'fit-width' })
  }, [applyZoom, preference.kind, width, zoom])

  const setZoom = useCallback((value: number) => {
    const clamped = Math.min(DOCUMENT_ZOOM.maximum, Math.max(DOCUMENT_ZOOM.minimum, value))
    onPreference({ kind: 'fixed', scale: clamped })
  }, [onPreference])
  const fitWidth = useCallback(() => {
    if (pinchTimer.current !== undefined) {
      clearTimeout(pinchTimer.current)
      pinchTimer.current = undefined
      pinchZoomRef.current = undefined
      setPinching(false)
    }
    onPreference({ kind: 'fit-width' })
  }, [onPreference])

  useEffect(() => {
    const node = scroll.current
    if (!node) return
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey || signal?.aborted) return
      event.preventDefault()
      showControls()
      const delta = Math.max(-40, Math.min(40, event.deltaY * wheelDeltaUnit(event.deltaMode, node.clientHeight)))
      const base = pinchZoomRef.current ?? zoomRef.current
      const minScale = Math.min(zoomRef.current, DOCUMENT_ZOOM.minimum)
      const target = Math.min(DOCUMENT_ZOOM.maximum, Math.max(minScale, base * Math.exp(-delta * 0.01)))
      pinchZoomRef.current = target
      zoomRef.current = target
      controls.current?.showZoom(target)
      applyZoom?.(target, { origin: { clientX: event.clientX, clientY: event.clientY } })
      setPinching(true)
      clearTimeout(pinchTimer.current)
      pinchTimer.current = setTimeout(() => {
        pinchTimer.current = undefined
        pinchZoomRef.current = undefined
        setPinching(false)
        onPreference({ kind: 'fixed', scale: zoomRef.current })
        scheduleHide()
      }, PINCH_SETTLE_DELAY_MS)
    }
    node.addEventListener('wheel', wheel, { passive: false })
    return () => {
      node.removeEventListener('wheel', wheel)
      clearTimeout(pinchTimer.current)
      clearHide()
    }
  }, [applyZoom, clearHide, onPreference, scheduleHide, showControls, signal])

  const style: CSSProperties & { '--dchat-document-zoom': number } = { '--dchat-document-zoom': zoom }
  return <div className="dchat-document-pdf" onPointerMove={handlePointerMove} onPointerLeave={handlePointerLeave}>
    <div className="dchat-document-pdf-stage">
      <div className="dchat-document-pdf-scroll" ref={scroll} data-document-zoom-mode={preference.kind} style={style}>{children}</div>
      <ZoomControls ref={controls} zoom={zoom}
        fit={{ label: labels.fitWidth, selected: !pinching && preference.kind === 'fit-width', onSelect: fitWidth }}
        labels={{ ...labels, menu: labels.menu ?? labels.controls }}
        visible={controlsVisible} onZoom={setZoom} onActiveChange={handleActiveChange} />
    </div>
  </div>
}

function isPdfBody(value: unknown): value is ComponentType<PdfBodyProps> {
  return typeof value === 'function'
}

export function PdfPreview({ url, t }: DocumentProps) {
  const getModules = useContext(DocumentModulesContext)
  const result = useDocumentBytes(url)
  const [renderer, setRenderer] = useState<PdfRenderer | null>(null)
  const [view, setView] = useState(defaultView)
  const { controller, tab } = useMemo(() => {
    const c = new AbortController()
    return { controller: c, tab: { id: url, signal: c.signal } }
  }, [url])
  useEffect(() => () => controller.abort(), [controller])
  const actions = useMemo<PdfBodyProps['actions']>(() => ({
    position: (_id, position) => setView(previous =>
      previous.position.page === position.page && previous.position.top === position.top && previous.position.left === position.left
        ? previous : { ...previous, position }),
    zoom: (_id, zoom) => setView(previous => ({ ...previous, zoom })),
    failPage: (_id, page) => setView(previous => {
      const pages = previous.failedPages ?? []
      if (pages.includes(page)) return previous
      return { ...previous, failedPages: [...pages, page].sort((a, b) => a - b) }
    }),
    clearFailedPages: () => setView(previous => {
      if (previous.failedPages === undefined) return previous
      const { failedPages: _, ...rest } = previous
      return rest
    }),
  }), [])
  const useTabInfo = useCallback(() => ({ tab }), [tab])
  const useStore: PdfBodyProps['useStore'] = selector => selector({ byTab: { [tab.id]: view } })
  useEffect(() => {
    let active = true
    Promise.resolve().then(() => getModules?.()?.importChunk(previewModule, 'client.pdf.js'))
      .then(module => {
        const Body = module && typeof module === 'object' && 'PdfBody' in module ? module.PdfBody : undefined
        if (!isPdfBody(Body)) throw new Error('PDF renderer unavailable')
        if (active) setRenderer({ Body })
      }).catch(() => { if (active) setRenderer({ error: 'document.rendererUnavailable' }) })
    return () => { active = false }
  }, [getModules])
  if (!result?.data || !renderer?.Body) return <PreviewStatus error={result?.error ?? renderer?.error} t={t} />
  return <renderer.Body content={{ kind: 'bytes', data: result.data }} useTabInfo={useTabInfo} useStore={useStore}
    actions={actions} retainTab={noRetain} ZoomViewport={PdfZoomViewport}
    loading={<PreviewStatus t={t} />} t={(key, values) => t(`document.pdf.${key}`, values)} />
}

export const documentCopy = {
  en: {
    'document.converterUnavailable': 'Office conversion is unavailable.',
    'document.rendererUnavailable': 'The document renderer could not be loaded.',
    'document.tooLarge': 'This document exceeds the preview limit.',
    'document.changed': 'The document changed. Refresh to see the latest version.',
    'document.pdf.zoomControls': 'PDF zoom', 'document.pdf.zoomMenu': 'Choose zoom',
    'document.pdf.zoomOut': 'Zoom out', 'document.pdf.zoomIn': 'Zoom in',
    'document.pdf.zoomFitWidth': 'Fit width', 'document.pdf.zoomValue': '{percent}%',
    'document.pdf.pageImage': 'PDF page {page}', 'document.pdf.pageFailed': 'PDF page {page} could not be displayed',
    'document.pdf.rendering': 'Rendering page…',
    'document.pdf.failed': 'Could not render the PDF.', 'document.pdf.password': 'This PDF requires a password.',
    'document.pdf.workerFailed': 'The PDF renderer stopped.', 'document.pdf.unsupported': 'PDF contents are unavailable.',
    'document.pdf.retry': 'Retry',
  },
  zh: {
    'document.converterUnavailable': 'Office 转换服务暂不可用。',
    'document.rendererUnavailable': '无法加载文档渲染器。',
    'document.tooLarge': '此文档超过预览大小限制。',
    'document.changed': '文档已更改，请刷新查看最新内容。',
    'document.pdf.zoomControls': 'PDF 缩放', 'document.pdf.zoomMenu': '选择缩放比例',
    'document.pdf.zoomOut': '缩小', 'document.pdf.zoomIn': '放大',
    'document.pdf.zoomFitWidth': '适应宽度', 'document.pdf.zoomValue': '{percent}%',
    'document.pdf.pageImage': 'PDF 第 {page} 页', 'document.pdf.pageFailed': 'PDF 第 {page} 页无法显示',
    'document.pdf.rendering': '正在渲染页面…',
    'document.pdf.failed': '无法渲染 PDF。', 'document.pdf.password': '此 PDF 需要密码。',
    'document.pdf.workerFailed': 'PDF 渲染进程已停止。', 'document.pdf.unsupported': '无法读取 PDF 内容。',
    'document.pdf.retry': '重试',
  },
}
