'use client'

import * as React from 'react'
import { cn } from '@open-mercato/shared/lib/utils'

type MfaConfiguredBadgeProps = {
  label: React.ReactNode
  configured?: boolean
}

export default function MfaConfiguredBadge({ label, configured = true }: MfaConfiguredBadgeProps) {
  return (
    <span className={cn('text-sm leading-5', configured ? 'text-status-success-text' : 'text-muted-foreground')}>
      {label}
    </span>
  )
}
