import type { StatusBadgeVariant } from '@open-mercato/ui/primitives/status-badge'
import type { PrivacyPortalStatus, PrivacyRequestState } from './constants'

export function privacyStateBadgeVariant(state: PrivacyRequestState | PrivacyPortalStatus): StatusBadgeVariant {
  switch (state) {
    case 'closed':
    case 'ready_for_response':
      return 'success'
    case 'processing':
    case 'dispatching':
    case 'in_review':
      return 'info'
    case 'pending_approval':
    case 'attention_required':
      return 'warning'
    case 'received':
    default:
      return 'neutral'
  }
}

export function formatIsoDate(iso: string | null | undefined): string {
  if (!iso) return '—'
  const parsed = new Date(iso)
  if (Number.isNaN(parsed.getTime())) return iso
  return parsed.toISOString().replace('T', ' ').slice(0, 16) + ' UTC'
}
