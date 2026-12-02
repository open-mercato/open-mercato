'use client'

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { statusVariant } from './format'

const STATUS_FALLBACKS: Record<string, string> = {
  scheduled: 'Scheduled',
  queued: 'Queued',
  running: 'Running',
  completed: 'Completed',
  incomplete: 'Incomplete',
  failed: 'Failed',
  cancelled: 'Cancelled',
  expired: 'Expired',
  abandoned: 'Stalled',
  cancelling: 'Cancelling',
}

export function DataExitStatusBadge({ status, abandoned, cancelRequested }: { status: string; abandoned?: boolean; cancelRequested?: boolean }) {
  const t = useT()
  const key = abandoned ? 'abandoned' : cancelRequested && status === 'running' ? 'cancelling' : status
  return (
    <StatusBadge variant={abandoned ? 'warning' : statusVariant(status)} dot>
      {t(`data_exit.status.${key}`, STATUS_FALLBACKS[key] ?? status)}
    </StatusBadge>
  )
}
