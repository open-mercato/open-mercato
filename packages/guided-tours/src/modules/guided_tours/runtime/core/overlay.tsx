"use client"

import * as React from 'react'
import type { TrackedRect } from './tracker'
import { prefersReducedMotion } from './reduced-motion'

export type OverlayVariant = 'spotlight' | 'pulse'
export type OverlayBlock = 'none' | 'outside' | 'all'

export const GUIDED_TOUR_UI_ATTRIBUTE = 'data-guided-tour-ui'

export type TourOverlayProps = {
  rect: TrackedRect
  variant: OverlayVariant
  block: OverlayBlock
  padding?: number
}

const CORNER_RADIUS = 6
const BLOCKED_EVENTS = ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'dblclick', 'contextmenu', 'touchstart'] as const

function roundedRectPath(left: number, top: number, width: number, height: number, radius: number): string {
  const r = Math.max(0, Math.min(radius, width / 2, height / 2))
  return [
    `M${left + r} ${top}`,
    `H${left + width - r}`,
    `A${r} ${r} 0 0 1 ${left + width} ${top + r}`,
    `V${top + height - r}`,
    `A${r} ${r} 0 0 1 ${left + width - r} ${top + height}`,
    `H${left + r}`,
    `A${r} ${r} 0 0 1 ${left} ${top + height - r}`,
    `V${top + r}`,
    `A${r} ${r} 0 0 1 ${left + r} ${top}`,
    'Z',
  ].join(' ')
}

export function TourOverlay({ rect, variant, block, padding = 8 }: TourOverlayProps) {
  const [viewport, setViewport] = React.useState({ width: window.innerWidth, height: window.innerHeight })
  const cutout = {
    left: rect.left - padding,
    top: rect.top - padding,
    width: rect.width + padding * 2,
    height: rect.height + padding * 2,
  }
  const cutoutRef = React.useRef(cutout)
  cutoutRef.current = cutout

  React.useEffect(() => {
    const onResize = () => setViewport({ width: window.innerWidth, height: window.innerHeight })
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  React.useEffect(() => {
    if (block === 'none') return undefined
    const handler = (event: Event) => {
      const target = event.target
      if (target instanceof Element && target.closest(`[${GUIDED_TOUR_UI_ATTRIBUTE}]`)) return
      if (block === 'outside') {
        const pointer = event as Partial<MouseEvent>
        if (typeof pointer.clientX === 'number' && typeof pointer.clientY === 'number') {
          const box = cutoutRef.current
          const inside =
            pointer.clientX >= box.left &&
            pointer.clientX <= box.left + box.width &&
            pointer.clientY >= box.top &&
            pointer.clientY <= box.top + box.height
          if (inside) return
        }
      }
      event.preventDefault()
      event.stopPropagation()
    }
    for (const name of BLOCKED_EVENTS) document.addEventListener(name, handler, true)
    return () => {
      for (const name of BLOCKED_EVENTS) document.removeEventListener(name, handler, true)
    }
  }, [block])

  const reducedMotion = prefersReducedMotion()
  const outerPath = `M0 0H${viewport.width}V${viewport.height}H0Z`
  const cutoutPath = roundedRectPath(cutout.left, cutout.top, cutout.width, cutout.height, CORNER_RADIUS)
  const catchesPointer = block !== 'none'

  return (
    <svg
      data-slot="guided-tour-overlay"
      data-variant={variant}
      data-block={block}
      aria-hidden="true"
      width={viewport.width}
      height={viewport.height}
      className="pointer-events-none fixed inset-0 z-overlay"
    >
      {variant === 'spotlight' ? (
        <path
          data-slot="guided-tour-scrim"
          fillRule="evenodd"
          d={`${outerPath} ${cutoutPath}`}
          className={`fill-black/50 ${catchesPointer ? 'pointer-events-auto' : 'pointer-events-none'}`}
        />
      ) : null}
      {block === 'all' ? (
        <rect
          data-slot="guided-tour-catcher"
          x={0}
          y={0}
          width={viewport.width}
          height={viewport.height}
          fill="transparent"
          className="pointer-events-auto"
        />
      ) : null}
      <path
        data-slot="guided-tour-ring"
        d={cutoutPath}
        fill="none"
        strokeWidth={2}
        style={{ stroke: 'var(--accent-indigo)' }}
        className={`pointer-events-none ${variant === 'pulse' && !reducedMotion ? 'animate-pulse motion-reduce:animate-none' : ''}`}
      />
    </svg>
  )
}
