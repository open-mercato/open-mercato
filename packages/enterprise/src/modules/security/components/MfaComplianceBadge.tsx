'use client'

import { useT } from '@open-mercato/shared/lib/i18n/context'

type MfaComplianceBadgeProps = {
  enrolled: boolean
  compliant: boolean
  deadline?: string | Date | null
}

function isFutureDeadline(deadline?: string | Date | null, now: number = Date.now()): boolean {
  if (!deadline) return false
  const timestamp = deadline instanceof Date ? deadline.getTime() : new Date(deadline).getTime()
  return Number.isFinite(timestamp) && timestamp > now
}

export default function MfaComplianceBadge({ enrolled, compliant, deadline }: MfaComplianceBadgeProps) {
  const t = useT()

  if (compliant && enrolled) {
    return (
      <span className="inline-flex items-center rounded-full bg-green-100 px-2 py-0.5 text-xs font-medium text-green-800">
        {t('security.admin.users.compliance.enrolled', 'Enrolled')}
      </span>
    )
  }
  if (!compliant && isFutureDeadline(deadline)) {
    return (
      <span className="inline-flex items-center rounded-full bg-status-warning-bg px-2 py-0.5 text-xs font-medium text-status-warning-text">
        {t('security.admin.users.compliance.pending', 'Pending')}
      </span>
    )
  }
  if (enrolled && !compliant && !deadline) {
    return (
      <span className="inline-flex items-center rounded-full bg-status-warning-bg px-2 py-0.5 text-xs font-medium text-status-warning-text">
        {t('security.admin.users.compliance.pending', 'Pending')}
      </span>
    )
  }
  return (
    <span className="inline-flex items-center rounded-full bg-red-100 px-2 py-0.5 text-xs font-medium text-red-800">
      {t('security.admin.users.compliance.overdue', 'Overdue')}
    </span>
  )
}
