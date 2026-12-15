import type { StatusBadgeVariant } from '@open-mercato/ui/primitives/status-badge'
import type { DataExitSubjectAction } from '../../../lib/data-exit-subject-contract'
import { PRIVACY_FROZEN_STATES, PRIVACY_LIVE_ACTION_STATES, type PrivacyPortalStatus, type PrivacyRequestState } from './constants'
import type { PrivacyRequestDetailView } from './serialize'

export const PRIVACY_ACTION_LABEL_KEY: Record<DataExitSubjectAction, string> = {
  export: 'privacy.detail.actionExport',
  anonymize: 'privacy.detail.actionAnonymize',
  hard_delete: 'privacy.detail.actionHardDelete',
}

export function derivePrivacyDetailFlags(detail: PrivacyRequestDetailView) {
  const allowedActions: DataExitSubjectAction[] =
    detail.requestedRight === 'access_export' ? ['export'] : ['anonymize', 'hard_delete']
  const isClosed = detail.state === 'closed'
  const hasLiveAction = detail.actions.some(
    (a) => PRIVACY_LIVE_ACTION_STATES.includes(a.confirmationState),
  )
  const isFrozen = PRIVACY_FROZEN_STATES.includes(detail.state) || hasLiveAction
  const linkedAction = detail.linkedRunId
    ? (detail.actions.find((a) => a.linkedRunId === detail.linkedRunId) ?? null)
    : null
  const deliveryAlreadyExpired = Boolean(linkedAction?.deliveryExpiredAt)
  const canCloseNonRun = !isFrozen && detail.linkedRunStatus !== 'incomplete' && !detail.appliedDestructiveEffect
  const canMarkDeliveryExpired =
    detail.linkedRunAction === 'export' &&
    !detail.responseRecordedAt &&
    !deliveryAlreadyExpired &&
    Boolean(detail.linkedRun?.archiveExpired || detail.linkedRunStatus === 'expired')
  const canRecordResponse =
    detail.linkedRunStatus === 'completed' && !deliveryAlreadyExpired && !canMarkDeliveryExpired
  return { allowedActions, isClosed, isFrozen, canCloseNonRun, canMarkDeliveryExpired, canRecordResponse }
}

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

export function sanitizePrivacyContactUrl(
  raw: string | null | undefined,
  fallback: string | null = '/privacy',
): string | null {
  if (typeof raw !== 'string') return fallback
  const trimmed = raw.trim()
  if (!trimmed) return fallback
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    return trimmed
  }
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString()
    }
  } catch {
    // Reject malformed or unsupported schemes (e.g., javascript:, data:)
  }
  return fallback
}
