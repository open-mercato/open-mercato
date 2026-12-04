import type { StatusBadgeVariant } from '@open-mercato/ui/primitives/status-badge'

export function pickTaskStatusVariant(status: string | null | undefined): StatusBadgeVariant {
  switch (status) {
    case 'short':
      return 'warning'
    case 'done':
      return 'success'
    case 'cancelled':
      return 'neutral'
    case 'in_progress':
      return 'info'
    case 'open':
    default:
      return 'info'
  }
}

export function packingTaskStatusVariant(status: string | null | undefined): StatusBadgeVariant {
  switch (status) {
    case 'done':
    case 'shipped':
      return 'success'
    case 'in_progress':
      return 'info'
    case 'open':
    default:
      return 'info'
  }
}

export function packingLabelStatusVariant(status: string | null | undefined): StatusBadgeVariant {
  switch (status) {
    case 'printed':
      return 'success'
    case 'failed':
      return 'error'
    case 'requested':
      return 'info'
    case 'none':
    default:
      return 'neutral'
  }
}

export function fulfillmentWaveStatusVariant(status: string | null | undefined): StatusBadgeVariant {
  switch (status) {
    case 'completed':
      return 'success'
    case 'in_progress':
    case 'released':
      return 'info'
    case 'draft':
    default:
      return 'neutral'
  }
}
