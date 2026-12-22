"use client"

import * as React from 'react'

export type ElementSize = { width: number; height: number }

const ZERO_SIZE: ElementSize = { width: 0, height: 0 }

/** Next measured size: whole pixels, and sub-pixel jitter (< 1 px) ignored. */
export function nextElementSize(previous: ElementSize, measured: { width: number; height: number }): ElementSize {
  const width = Number.isFinite(measured.width) ? Math.round(measured.width) : 0
  const height = Number.isFinite(measured.height) ? Math.round(measured.height) : 0
  if (Math.abs(width - previous.width) < 1 && Math.abs(height - previous.height) < 1) return previous
  return { width, height }
}

/**
 * Size of an element, tracked with `ResizeObserver` (0 until measured). A
 * callback ref, so the observer attaches whenever the element mounts, also
 * when it appears after the first render (e.g. behind a loading state).
 * Sizes are rounded to whole pixels, changes under 1 px are ignored and
 * updates are batched into one per animation frame, so a scrollbar or
 * sub-pixel layout jitter cannot start a re-layout loop.
 */
export function useElementSize<T extends HTMLElement>(): [(node: T | null) => void, ElementSize] {
  const [size, setSize] = React.useState<ElementSize>(ZERO_SIZE)
  const observerRef = React.useRef<ResizeObserver | null>(null)
  const frameRef = React.useRef<number | null>(null)
  const pendingRef = React.useRef<{ width: number; height: number } | null>(null)
  const cancelFrame = React.useCallback(() => {
    if (frameRef.current !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frameRef.current)
    frameRef.current = null
  }, [])
  const ref = React.useCallback((node: T | null) => {
    observerRef.current?.disconnect()
    observerRef.current = null
    cancelFrame()
    if (!node || typeof ResizeObserver === 'undefined') return
    const flush = () => {
      frameRef.current = null
      const measured = pendingRef.current
      pendingRef.current = null
      if (measured) setSize((previous) => nextElementSize(previous, measured))
    }
    const observer = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1]
      if (!entry) return
      pendingRef.current = { width: entry.contentRect.width, height: entry.contentRect.height }
      if (typeof requestAnimationFrame !== 'function') {
        flush()
        return
      }
      if (frameRef.current === null) frameRef.current = requestAnimationFrame(flush)
    })
    observer.observe(node)
    observerRef.current = observer
  }, [cancelFrame])
  React.useEffect(() => () => {
    observerRef.current?.disconnect()
    cancelFrame()
  }, [cancelFrame])
  return [ref, size]
}

/** Width of an element (see `useElementSize`). */
export function useElementWidth<T extends HTMLElement>(): [(node: T | null) => void, number] {
  const [ref, size] = useElementSize<T>()
  return [ref, size.width]
}
