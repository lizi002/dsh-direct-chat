import { useEffect } from 'react'

export type VisualViewportInput = {
  innerHeight: number
  visualHeight: number
  offsetTop: number
  isTouch: boolean
}

export type VisualViewportState = {
  visualHeight: number
  offsetTop: number
  keyboardHeight: number
  keyboardOpen: boolean
}

const KEYBOARD_THRESHOLD_PX = 120

function positivePx(value: number) {
  return Number.isFinite(value) && value > 0 ? Math.round(value) : 0
}

export function computeVisualViewportState({
  innerHeight,
  visualHeight,
  offsetTop,
  isTouch,
}: VisualViewportInput): VisualViewportState {
  const layoutHeight = positivePx(innerHeight)
  const height = positivePx(visualHeight)
  const top = positivePx(offsetTop)
  const rawKeyboardHeight = layoutHeight > 0 && height > 0
    ? Math.max(0, layoutHeight - height - top)
    : 0
  const keyboardOpen = Boolean(isTouch && rawKeyboardHeight >= KEYBOARD_THRESHOLD_PX)
  return {
    visualHeight: height,
    offsetTop: top,
    keyboardHeight: keyboardOpen ? rawKeyboardHeight : 0,
    keyboardOpen,
  }
}

export function useVisualViewportSync() {
  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return
    const root = document.documentElement
    const vv = window.visualViewport
    const coarseQuery = window.matchMedia?.('(pointer: coarse)')

    const update = () => {
      const { userAgent, platform, maxTouchPoints } = navigator
      const mobileUa = /Android|iPhone|iPad|iPod/i.test(userAgent) || (platform === 'MacIntel' && maxTouchPoints > 1)
      const isTouch = mobileUa || Boolean(coarseQuery?.matches)
      const state = computeVisualViewportState({
        innerHeight: window.innerHeight,
        visualHeight: vv?.height ?? window.innerHeight,
        offsetTop: vv?.offsetTop ?? 0,
        isTouch,
      })
      if (state.visualHeight > 0) root.style.setProperty('--dchat-vvh', `${state.visualHeight}px`)
      else root.style.removeProperty('--dchat-vvh')
      root.style.setProperty('--dchat-vv-offset-top', `${state.offsetTop}px`)
      root.style.setProperty('--dchat-keyboard-height', `${state.keyboardHeight}px`)
      if (state.keyboardOpen) root.setAttribute('data-dchat-keyboard-open', 'true')
      else root.removeAttribute('data-dchat-keyboard-open')
    }

    update()
    vv?.addEventListener('resize', update)
    vv?.addEventListener('scroll', update)
    window.addEventListener('resize', update)
    window.addEventListener('orientationchange', update)
    coarseQuery?.addEventListener?.('change', update)

    return () => {
      vv?.removeEventListener('resize', update)
      vv?.removeEventListener('scroll', update)
      window.removeEventListener('resize', update)
      window.removeEventListener('orientationchange', update)
      coarseQuery?.removeEventListener?.('change', update)
      root.style.removeProperty('--dchat-vvh')
      root.style.removeProperty('--dchat-vv-offset-top')
      root.style.removeProperty('--dchat-keyboard-height')
      root.removeAttribute('data-dchat-keyboard-open')
    }
  }, [])
}
