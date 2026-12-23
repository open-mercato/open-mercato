'use client'

import * as React from 'react'
import { ChevronRight } from 'lucide-react'
import { Button } from '@open-mercato/ui/primitives/button'

type MfaProviderListRowProps = {
  title: string
  /** @deprecated The row no longer renders a description; the prop is accepted and ignored. earliest-removal=0.13.0 */
  description?: string
  icon: React.ReactNode
  badge?: React.ReactNode
  onClick: () => void
}

export default function MfaProviderListRow({
  title,
  icon,
  badge,
  onClick,
}: MfaProviderListRowProps) {
  return (
    <Button
      type="button"
      variant="ghost"
      className="h-auto min-h-10 w-full justify-start gap-2 px-2 py-2 text-left text-sm font-normal leading-5"
      onClick={onClick}
    >
      <span className="flex size-4 shrink-0 items-center justify-center self-start pt-0.5 text-muted-foreground sm:self-center sm:pt-0" aria-hidden>{icon}</span>
      <span className="flex min-w-0 flex-1 flex-col sm:flex-row sm:items-center sm:justify-between sm:gap-3">
        <span className="truncate text-foreground">{title}</span>
        {badge ? <span className="flex shrink-0 items-center">{badge}</span> : null}
      </span>
      <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
    </Button>
  )
}
