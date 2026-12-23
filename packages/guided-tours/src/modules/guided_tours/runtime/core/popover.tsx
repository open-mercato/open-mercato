"use client"

import * as React from 'react'
import { X } from 'lucide-react'
import { Popover, PopoverAnchor, PopoverContent } from '@open-mercato/ui/primitives/popover'
import { IconButton } from '@open-mercato/ui/primitives/icon-button'
import type { TrackedRect } from './tracker'
import { RestrictedMarkdown } from './restricted-markdown'
import { GUIDED_TOUR_UI_ATTRIBUTE } from './overlay'

export type TourPopoverPlacement = 'auto' | 'top' | 'right' | 'bottom' | 'left'

export type TourPopoverLabels = {
  close: string
}

export type TourPopoverProps = {
  rect: TrackedRect
  placement: TourPopoverPlacement
  title?: string
  body?: string
  footer?: React.ReactNode
  onDismiss: () => void
  labels: TourPopoverLabels
}

export function TourPopover({ rect, placement, title, body, footer, onDismiss, labels }: TourPopoverProps) {
  const titleId = React.useId()
  const bodyId = React.useId()
  const virtualRef = React.useMemo(
    () => ({
      current: {
        getBoundingClientRect: () =>
          new DOMRect(rect.left, rect.top, rect.width, rect.height),
      },
    }),
    [rect.left, rect.top, rect.width, rect.height],
  )

  return (
    <>
      <span aria-live="polite" className="sr-only">
        {title ?? ''}
      </span>
      <Popover
        open
        onOpenChange={(open) => {
          if (!open) onDismiss()
        }}
      >
        <PopoverAnchor virtualRef={virtualRef} />
        <PopoverContent
          {...{ [GUIDED_TOUR_UI_ATTRIBUTE]: '' }}
          role="dialog"
          aria-modal="false"
          aria-labelledby={title ? titleId : undefined}
          aria-describedby={body ? bodyId : undefined}
          side={placement === 'auto' ? undefined : placement}
          sideOffset={12}
          collisionPadding={8}
          className="w-80 max-w-full p-4"
          onOpenAutoFocus={(event) => event.preventDefault()}
          onCloseAutoFocus={(event) => event.preventDefault()}
          onInteractOutside={(event) => event.preventDefault()}
        >
          <div className="flex items-start justify-between gap-2">
            {title ? (
              <h2 id={titleId} className="text-sm font-semibold">
                {title}
              </h2>
            ) : (
              <span />
            )}
            <IconButton variant="ghost" size="xs" aria-label={labels.close} onClick={onDismiss}>
              <X className="size-4" />
            </IconButton>
          </div>
          {body ? (
            <p id={bodyId} className="mt-2 text-sm text-muted-foreground">
              <RestrictedMarkdown source={body} />
            </p>
          ) : null}
          {footer ? <div className="mt-4 flex items-center justify-end gap-2">{footer}</div> : null}
        </PopoverContent>
      </Popover>
    </>
  )
}
