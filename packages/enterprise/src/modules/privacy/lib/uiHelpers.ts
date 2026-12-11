import type { StatusBadgeVariant } from '@open-mercato/ui/primitives/status-badge'
import type { DataExitSubjectAction } from '../../../lib/data-exit-subject-contract'
import type { PrivacyPortalStatus, PrivacyRequestState } from './constants'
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
    (a) => a.confirmationState === 'confirmed' || a.confirmationState === 'dispatching' || a.confirmationState === 'admitted',
  )
  const isFrozen =
    detail.state === 'dispatching' || detail.state === 'processing' || detail.state === 'pending_approval' || hasLiveAction
  const canCloseNonRun = !isFrozen && detail.linkedRunStatus !== 'incomplete' && !detail.appliedDestructiveEffect
  const canMarkDeliveryExpired =
    detail.linkedRunAction === 'export' &&
    !detail.responseRecordedAt &&
    Boolean(detail.linkedRun?.archiveExpired || detail.linkedRunStatus === 'expired')
  return { allowedActions, isClosed, isFrozen, canCloseNonRun, canMarkDeliveryExpired }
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
