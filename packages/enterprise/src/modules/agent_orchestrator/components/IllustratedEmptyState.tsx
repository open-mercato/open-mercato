"use client"

import * as React from 'react'
import { EmptyState, type EmptyStateProps } from '@open-mercato/ui/primitives/empty-state'
import {
  EmptyStateIllustration,
  type EmptyStateIllustrationKind,
} from '@open-mercato/ui/primitives/empty-state-illustration'

type IllustratedEmptyStateProps = Omit<EmptyStateProps, 'illustration' | 'icon'> & {
  kind?: EmptyStateIllustrationKind
  /** Smaller artwork and padding for empty panels inside cards. */
  compact?: boolean
}

/** The design-system empty state with an illustration, so an empty list never reads as a blank box. */
export function IllustratedEmptyState({ kind = 'mercato-records', compact = false, size, ...props }: IllustratedEmptyStateProps) {
  return (
    <EmptyState
      size={size ?? (compact ? 'sm' : 'default')}
      {...props}
      illustration={<EmptyStateIllustration kind={kind} className={compact ? 'size-20' : 'size-28'} />}
    />
  )
}
