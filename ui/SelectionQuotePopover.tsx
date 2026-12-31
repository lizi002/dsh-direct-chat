import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import quoteBarCss from '@deepseek-ai/dsh-message-quotes/src/client/QuoteSelection.module.css'
import type { Translate } from '@deepseek-ai/dsh-client-ui-slots'

type PopoverPlacement = {
  left: number
  top: number
  text: string
  backward: boolean
  anchorTop: number
  anchorBottom: number
  anchorLeft: number
  anchorRight: number
}

const IGNORED_SELECTOR = 'input, textarea, button, select, [contenteditable="true"], [data-no-quote]'
const GAP = 8

function elementFor(node: Node | null): Element | null {
  if (!node) return null
  return node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement
}

function measureSelection(container: HTMLElement): Omit<PopoverPlacement, 'left' | 'top'> | null {
  const selection = window.getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null
  const text = selection.toString().trim()
  if (!text) return null
  const range = selection.getRangeAt(0)
  const anchorEl = elementFor(selection.anchorNode)
  const focusEl = elementFor(selection.focusNode)
  const ancestorEl = elementFor(range.commonAncestorContainer)
  if (!anchorEl || !focusEl || !ancestorEl) return null
  if (!container.contains(anchorEl) || !container.contains(focusEl)) return null
  if (anchorEl.closest(IGNORED_SELECTOR) || focusEl.closest(IGNORED_SELECTOR) || ancestorEl.closest(IGNORED_SELECTOR)) {
    return null
  }
  const backward = selection.focusNode === range.startContainer && selection.focusOffset === range.startOffset
  const rects = Array.from(range.getClientRects()).filter(rect => rect.width > 0 && rect.height > 0)
  const rect = (backward ? rects.at(0) : rects.at(-1)) ?? range.getBoundingClientRect()
  if (!rect || (rect.width === 0 && rect.height === 0)) return null
  return {
    text,
    backward,
    anchorTop: rect.top,
    anchorBottom: rect.bottom,
    anchorLeft: rect.left,
    anchorRight: rect.right,
  }
}

function computePosition(
  raw: Omit<PopoverPlacement, 'left' | 'top'>,
  container: HTMLElement,
  pillSize: { width: number; height: number },
): { left: number; top: number } {
  const rootRect = container.getBoundingClientRect()
  const composer = container.closest('[data-conversation-scroll]')?.querySelector<HTMLElement>('[data-composer-seat]')?.getBoundingClientRect()
  const minLeft = Math.max(8, rootRect.left)
  const maxRight = Math.min(window.innerWidth - 8, rootRect.right)
  const minTop = 8
  const maxBottom = composer && composer.height > 0 ? Math.min(window.innerHeight - 8, composer.top) : window.innerHeight - 8
  const endpointX = raw.backward ? raw.anchorLeft : raw.anchorRight
  const left = Math.max(minLeft, Math.min(endpointX - pillSize.width / 2, maxRight - pillSize.width))
  const above = raw.anchorTop - GAP - pillSize.height
  const below = raw.anchorBottom + GAP
  const placeAbove = above >= minTop && (raw.backward || below + pillSize.height > maxBottom)
  const preferredTop = placeAbove ? above : below
  const top = Math.max(minTop, Math.min(preferredTop, Math.max(minTop, maxBottom - pillSize.height)))
  return { left: Math.round(left), top: Math.round(top) }
}

export function SelectionQuotePopover({ containerRef, disabled, onQuote, t }: {
  containerRef: RefObject<HTMLElement | null>
  disabled?: boolean
  onQuote(text: string): void
  t: Translate
}) {
  const [popover, setPopover] = useState<PopoverPlacement | null>(null)
  const pillRef = useRef<HTMLDivElement>(null)
  const rawRef = useRef<Omit<PopoverPlacement, 'left' | 'top'> | null>(null)

  useEffect(() => {
    if (disabled) {
      rawRef.current = null
      setPopover(null)
      return
    }
    let pointerSelecting = false
    let keyboardSelecting = false
    let frame = 0
    const hide = () => {
      cancelAnimationFrame(frame)
      rawRef.current = null
      setPopover(null)
    }
    const refresh = () => {
      if (pointerSelecting || keyboardSelecting) return
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        const container = containerRef.current
        if (!container) { hide(); return }
        const measured = measureSelection(container)
        if (!measured) { hide(); return }
        rawRef.current = measured
        const pos = computePosition(measured, container, { width: 76, height: 30 })
        setPopover({ ...measured, ...pos })
      })
    }
    const onPointerDown = (event: PointerEvent) => {
      if (pillRef.current && event.target instanceof Node && pillRef.current.contains(event.target)) return
      const container = containerRef.current
      if (event.button === 0 && container && event.target instanceof Node && container.contains(event.target)) {
        pointerSelecting = true
        hide()
      } else {
        hide()
      }
    }
    const onPointerUp = () => {
      if (!pointerSelecting) return
      pointerSelecting = false
      refresh()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        pointerSelecting = false
        keyboardSelecting = false
        hide()
        return
      }
      if (event.key === 'Shift' || event.shiftKey) {
        const container = containerRef.current
        if (container && event.target instanceof Node && container.contains(event.target)) {
          keyboardSelecting = true
          hide()
        }
      }
    }
    const onKeyUp = (event: KeyboardEvent) => {
      if (!keyboardSelecting || (event.key !== 'Shift' && event.shiftKey)) return
      keyboardSelecting = false
      refresh()
    }
    document.addEventListener('selectionchange', refresh)
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('pointerup', onPointerUp)
    document.addEventListener('pointercancel', hide)
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('keyup', onKeyUp)
    window.addEventListener('scroll', hide, true)
    window.addEventListener('resize', hide)
    window.addEventListener('blur', hide)
    return () => {
      cancelAnimationFrame(frame)
      document.removeEventListener('selectionchange', refresh)
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('pointerup', onPointerUp)
      document.removeEventListener('pointercancel', hide)
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('scroll', hide, true)
      window.removeEventListener('resize', hide)
      window.removeEventListener('blur', hide)
    }
  }, [containerRef, disabled])

  useLayoutEffect(() => {
    const raw = rawRef.current
    const container = containerRef.current
    const pill = pillRef.current
    if (!popover || !raw || !container || !pill) return
    const rect = pill.getBoundingClientRect()
    if (!rect.width || !rect.height) return
    const next = computePosition(raw, container, { width: rect.width, height: rect.height })
    if (next.left !== popover.left || next.top !== popover.top) {
      setPopover(current => current ? { ...current, ...next } : current)
    }
  }, [popover, containerRef])

  if (disabled || !popover || typeof document === 'undefined') return null
  return createPortal(
    <div ref={pillRef} className={quoteBarCss.bar + ' dchat-quote-pill'} data-selection-action-bar="" data-no-quote=""
      style={{ left: `${popover.left}px`, top: `${popover.top}px` }}>
      <button type="button" className={quoteBarCss.action}
        aria-label={t('quote.add')}
        onPointerDown={event => event.preventDefault()}
        onClick={() => {
          onQuote(popover.text)
          window.getSelection()?.removeAllRanges()
          rawRef.current = null
          setPopover(null)
        }}>
        {t('quote.add')}
      </button>
    </div>,
    document.body,
  )
}
