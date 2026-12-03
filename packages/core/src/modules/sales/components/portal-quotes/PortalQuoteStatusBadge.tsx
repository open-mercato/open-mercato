"use client"

import * as React from 'react'
import { StatusBadge, type StatusBadgeVariant } from '@open-mercato/ui/primitives/status-badge'
import { useT } from '@open-mercato/shared/lib/i18n/context'

type PortalQuoteStatusKey = 'open' | 'expired' | 'accepted' | 'declined' | 'canceled' | 'closed'

const STATUS_VARIANTS: Record<PortalQuoteStatusKey, StatusBadgeVariant> = {
  open: 'info',
  expired: 'warning',
  accepted: 'success',
  declined: 'error',
  canceled: 'neutral',
  closed: 'neutral',
}

const STATUS_FALLBACKS: Record<PortalQuoteStatusKey, string> = {
  open: 'Awaiting your decision',
  expired: 'Expired',
  accepted: 'Accepted',
  declined: 'Declined',
  canceled: 'Canceled',
  closed: 'Closed',
}

export function resolvePortalQuoteStatusKey(status: string | null, isExpired: boolean): PortalQuoteStatusKey {
  if (isExpired) return 'expired'
  switch (status) {
    case 'sent':
      return 'open'
    case 'confirmed':
    case 'accepted':
      return 'accepted'
    case 'declined':
    case 'rejected':
      return 'declined'
    case 'canceled':
    case 'cancelled':
      return 'canceled'
    default:
      return 'closed'
  }
}

export function PortalQuoteStatusBadge({ status, isExpired }: { status: string | null; isExpired: boolean }) {
  const t = useT()
  const key = resolvePortalQuoteStatusKey(status, isExpired)
  return (
    <StatusBadge variant={STATUS_VARIANTS[key]} dot>
      {t(`sales.portal.quotes.status.${key}`, STATUS_FALLBACKS[key])}
    </StatusBadge>
  )
}

export default PortalQuoteStatusBadge
