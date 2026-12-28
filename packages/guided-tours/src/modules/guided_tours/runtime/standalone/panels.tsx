"use client"

import * as React from 'react'
import { createPortal } from 'react-dom'
import { Clock, X } from 'lucide-react'
import { Button } from '@open-mercato/ui/primitives/button'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import { GUIDED_TOUR_UI_ATTRIBUTE } from '../core/overlay'

export type StepProgressProps = {
  current: number
  total: number
  label: string
}

export function StepProgress({ current, total, label }: StepProgressProps) {
  return (
    <div className="flex items-center gap-2">
      <div className="flex items-center gap-1" aria-hidden="true">
        {Array.from({ length: total }, (_, index) => (
          <span
            key={index}
            data-slot="guided-tour-dot"
            className={`size-1.5 rounded-full ${index < current ? 'bg-primary' : 'bg-muted'}`}
          />
        ))}
      </div>
      <span data-slot="guided-tour-step-counter" className="text-xs text-muted-foreground">
        {label}
      </span>
    </div>
  )
}

export type StepFooterProps = {
  progress: StepProgressProps
  waitingHint: string | null
  backLabel: string
  nextLabel: string
  canGoBack: boolean
  onBack: () => void
  onNext: () => void
}

export function StepFooter({ progress, waitingHint, backLabel, nextLabel, canGoBack, onBack, onNext }: StepFooterProps) {
  return (
    <div className="flex w-full items-center justify-between gap-2">
      <StepProgress {...progress} />
      {waitingHint ? (
        <span data-slot="guided-tour-waiting" className="flex items-center gap-1 text-xs text-muted-foreground">
          <Clock className="size-3.5" aria-hidden="true" />
          {waitingHint}
        </span>
      ) : (
        <div className="flex items-center gap-2">
          {canGoBack ? (
            <Button type="button" variant="ghost" size="sm" onClick={onBack}>
              {backLabel}
            </Button>
          ) : null}
          <Button type="button" size="sm" onClick={onNext}>
            {nextLabel}
          </Button>
        </div>
      )}
    </div>
  )
}

export type CenteredTourPanelProps = {
  slot: string
  title: string
  closeLabel: string
  onClose: () => void
  container: Element
  children?: React.ReactNode
  footer: React.ReactNode
}

export function CenteredTourPanel({ slot, title, closeLabel, onClose, container, children, footer }: CenteredTourPanelProps) {
  const titleId = React.useId()
  const onCloseRef = React.useRef(onClose)
  onCloseRef.current = onClose

  React.useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      onCloseRef.current()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  return createPortal(
    <div
      {...{ [GUIDED_TOUR_UI_ATTRIBUTE]: '' }}
      data-slot={slot}
      className="fixed inset-0 z-overlay flex items-center justify-center bg-black/50 p-4"
    >
      <div
        role="dialog"
        aria-modal="false"
        aria-labelledby={titleId}
        className="w-80 max-w-full rounded-md border bg-popover p-4 text-popover-foreground shadow-md"
      >
        <div className="flex items-start justify-between gap-2">
          <h2 id={titleId} className="text-sm font-semibold">
            {title}
          </h2>
          <IconButton variant="ghost" size="xs" aria-label={closeLabel} onClick={onClose}>
            <X className="size-4" />
          </IconButton>
        </div>
        {children ? <div className="mt-2 text-sm text-muted-foreground">{children}</div> : null}
        <div className="mt-4 flex items-center justify-between gap-2">{footer}</div>
      </div>
    </div>,
    container,
  )
}
