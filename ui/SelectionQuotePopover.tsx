import { useEffect, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { IconQuoteOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { Translate } from '@deepseek-ai/dsh-client-ui-slots'

type PopoverPosition = { left: number; top: number; text: string }

const IGNORED_SELECTOR = 'input, textarea, button, select, [contenteditable="true"], [data-no-quote]'

function elementFor(node: Node | null): Element | null {
  if (!node) return null
  return node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement
}

function measureSelection(container: HTMLElement): PopoverPosition | null {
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
  const rects = Array.from(range.getClientRects()).filter(rect => rect.width > 0 && rect.height > 0)
  const rect = rects.at(-1) ?? range.getBoundingClientRect()
  if (!rect || (rect.width === 0 && rect.height === 0)) return null
  const maxLeft = Math.max(12, window.innerWidth - 120)
  const left = Math.min(maxLeft, Math.max(12, rect.left + rect.width / 2 - 44))
  const top = rect.top < 52 ? Math.min(window.innerHeight - 40, rect.bottom + 8) : rect.top - 40
  return { left: Math.round(left), top: Math.round(top), text }
}

export function SelectionQuotePopover({ containerRef, disabled, onQuote, t }: {
  containerRef: RefObject<HTMLElement | null>
  disabled?: boolean
  onQuote(text: string): void
  t: Translate
}) {
  const [popover, setPopover] = useState<PopoverPosition | null>(null)

  useEffect(() => {
    if (disabled) {
      setPopover(null)
      return
    }
    let frame = 0
    const refresh = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        const container = containerRef.current
        setPopover(container ? measureSelection(container) : null)
      })
    }
    const hide = () => {
      cancelAnimationFrame(frame)
      setPopover(null)
    }
    document.addEventListener('selectionchange', refresh)
    document.addEventListener('mouseup', refresh)
    document.addEventListener('keyup', refresh)
    window.addEventListener('scroll', hide, true)
    window.addEventListener('resize', hide)
    return () => {
      cancelAnimationFrame(frame)
      document.removeEventListener('selectionchange', refresh)
      document.removeEventListener('mouseup', refresh)
      document.removeEventListener('keyup', refresh)
      window.removeEventListener('scroll', hide, true)
      window.removeEventListener('resize', hide)
    }
  }, [containerRef, disabled])

  if (disabled || !popover || typeof document === 'undefined') return null
  return createPortal(
    <div className="dchat-quote-pill" data-no-quote="" style={{ left: `${popover.left}px`, top: `${popover.top}px` }}>
      <button type="button" className="dchat-quote-pill-btn"
        aria-label={t('quote.action')}
        onMouseDown={event => event.preventDefault()}
        onClick={() => {
          onQuote(popover.text)
          window.getSelection()?.removeAllRanges()
          setPopover(null)
        }}>
        <IconQuoteOutlineRegular size={13} />
        <span>{t('quote.action')}</span>
      </button>
    </div>,
    document.body,
  )
}
