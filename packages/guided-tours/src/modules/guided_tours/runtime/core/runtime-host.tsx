"use client"

import * as React from 'react'
import { createPortal } from 'react-dom'
import type { TourAnchorId, TourAnchorParams } from '@open-mercato/shared/lib/guided-tours/anchor'
import type { TrackedRect } from './tracker'
import { TourOverlay, type OverlayBlock, type OverlayVariant } from './overlay'
import { TourPopover, type TourPopoverLabels, type TourPopoverPlacement } from './popover'

export type TourHighlightState = {
  anchor: TourAnchorId
  params?: TourAnchorParams
  rect: TrackedRect
  title?: string
  body?: string
  placement: TourPopoverPlacement
  block: OverlayBlock
  variant: OverlayVariant
  footer?: React.ReactNode
}

export type TourRuntimeHostProps = {
  highlight: TourHighlightState | null
  onDismiss: () => void
  labels: TourPopoverLabels
  container?: Element | null
}

export function TourRuntimeHost({ highlight, onDismiss, labels, container }: TourRuntimeHostProps) {
  const [mounted, setMounted] = React.useState(false)

  React.useEffect(() => {
    setMounted(true)
  }, [])

  if (!mounted || !highlight) return null
  const target = container ?? document.body
  if (!target) return null

  const hasPopoverContent = Boolean(highlight.title || highlight.body || highlight.footer)

  return createPortal(
    <div data-slot="guided-tour-host" data-anchor={highlight.anchor}>
      <TourOverlay rect={highlight.rect} variant={highlight.variant} block={highlight.block} />
      {hasPopoverContent ? (
        <TourPopover
          rect={highlight.rect}
          placement={highlight.placement}
          title={highlight.title}
          body={highlight.body}
          footer={highlight.footer}
          onDismiss={onDismiss}
          labels={labels}
        />
      ) : null}
    </div>,
    target,
  )
}
