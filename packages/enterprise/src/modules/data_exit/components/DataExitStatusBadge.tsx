'use client'

import * as React from 'react'
import { useT, type TranslateFn } from '@open-mercato/shared/lib/i18n/context'
import { StatusBadge } from '@open-mercato/ui/primitives/status-badge'
import { statusVariant } from './format'

const STATUS_FALLBACKS: Record<string, string> = {
  scheduled: 'Scheduled',
  pending_approval: 'Pending approval',
  queued: 'Queued',
  running: 'Running',
  completed: 'Completed',
  incomplete: 'Incomplete',
  refused: 'Refused',
  failed: 'Failed',
  cancelled: 'Cancelled',
  expired: 'Expired',
  abandoned: 'Stalled',
  cancelling: 'Cancelling',
}

type DataExitStatus = { status: string; abandoned?: boolean; cancelRequested?: boolean }

export function describeDataExitStatus({ status, abandoned, cancelRequested }: DataExitStatus, t: TranslateFn) {
  const key = abandoned ? 'abandoned' : cancelRequested && status === 'running' ? 'cancelling' : status
  return {
    variant: statusVariant(abandoned ? 'abandoned' : status),
    label: t(`data_exit.status.${key}`, STATUS_FALLBACKS[key] ?? status),
  }
}

export function DataExitStatusBadge(status: DataExitStatus) {
  const t = useT()
  const { variant, label } = describeDataExitStatus(status, t)
  return <StatusBadge variant={variant} dot>{label}</StatusBadge>
}
