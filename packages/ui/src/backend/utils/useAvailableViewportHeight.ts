"use client"

import * as React from 'react'

export const DEFAULT_AVAILABLE_VIEWPORT_MIN_HEIGHT = 240

const SCROLLABLE_OVERFLOW = new Set(['auto', 'scroll', 'overlay'])
const OUT_OF_FLOW_POSITIONS = new Set(['absolute', 'fixed'])

export function resolveAvailableViewportHeight({
  viewportHeight,
  elementTop,
  trailingSpace,
  minHeight = DEFAULT_AVAILABLE_VIEWPORT_MIN_HEIGHT,
}: {
  viewportHeight: number
  elementTop: number
  trailingSpace: number
  minHeight?: number
}): number {
  return Math.max(minHeight, Math.floor(viewportHeight - elementTop - trailingSpace))
}

function readPixels(value: string): number {
  const parsed = Number.parseFloat(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function isInFlow(node: Element): boolean {
  const style = window.getComputedStyle(node)
  return style.display !== 'none' && !OUT_OF_FLOW_POSITIONS.has(style.position)
}

function outerBottom(node: Element): number {
  return node.getBoundingClientRect().bottom + readPixels(window.getComputedStyle(node).marginBottom)
}

function contentEndBelow(node: Element): number {
  const nodeBottom = node.getBoundingClientRect().bottom
  let end = outerBottom(node)
  for (let sibling = node.nextElementSibling; sibling; sibling = sibling.nextElementSibling) {
    if (!isInFlow(sibling)) continue
    if (sibling.getBoundingClientRect().top < nodeBottom - 1) continue
    end = Math.max(end, outerBottom(sibling))
  }
  return end
}

export function measureTrailingSpace(element: HTMLElement): number | null {
  let trailing = 0
  let node: Element = element
  while (node.parentElement) {
    const parent: HTMLElement = node.parentElement
    const nodeBottom = node.getBoundingClientRect().bottom
    const endBottom = contentEndBelow(node)
    const parentStyle = window.getComputedStyle(parent)
    trailing += Math.max(0, endBottom - nodeBottom)
    trailing += readPixels(parentStyle.paddingBottom) + readPixels(parentStyle.borderBottomWidth)
    if (parent === document.documentElement) break
    if (parent !== document.body && SCROLLABLE_OVERFLOW.has(parentStyle.overflowY)) return null
    node = parent
  }
  return trailing
}

export function useAvailableViewportHeight(
  element: HTMLElement | null,
  { enabled = true, minHeight = DEFAULT_AVAILABLE_VIEWPORT_MIN_HEIGHT }: { enabled?: boolean; minHeight?: number } = {},
): number | null {
  const [height, setHeight] = React.useState<number | null>(null)

  React.useEffect(() => {
    if (!enabled || !element || typeof window === 'undefined') {
      setHeight(null)
      return
    }
    let frame = 0
    const measure = () => {
      frame = 0
      const trailingSpace = measureTrailingSpace(element)
      if (trailingSpace === null) {
        setHeight(null)
        return
      }
      const elementTop = element.getBoundingClientRect().top + window.scrollY
      setHeight(resolveAvailableViewportHeight({
        viewportHeight: window.innerHeight,
        elementTop,
        trailingSpace,
        minHeight,
      }))
    }
    const schedule = () => {
      if (frame) return
      frame = window.requestAnimationFrame(measure)
    }
    measure()
    window.addEventListener('resize', schedule)
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule)
    observer?.observe(document.body)
    return () => {
      if (frame) window.cancelAnimationFrame(frame)
      window.removeEventListener('resize', schedule)
      observer?.disconnect()
    }
  }, [element, enabled, minHeight])

  return height
}
