'use client'

import * as React from 'react'
import { Mail } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import type { NotificationRendererProps } from '@open-mercato/shared/modules/notifications/types'
import { ReportNotificationCard } from './ReportNotificationCard'

export function ReportScheduleDeliveredRenderer(props: NotificationRendererProps) {
  const t = useT()
  const recipientCount = props.notification.bodyVariables?.recipientCount
  const formats = props.notification.bodyVariables?.formats
  const skippedRaw = props.notification.bodyVariables?.skipped
  const skipped = Number(skippedRaw ?? 0)
  const skippedRecipients = props.notification.bodyVariables?.skippedRecipients
  const hasSkipped = Number.isFinite(skipped) && skipped > 0

  const secondary = (
    <span className="flex flex-wrap items-center gap-3">
      {recipientCount && (
        <span>{t('reports.notifications.renderer.recipientCount', '{count} recipients').replace('{count}', String(recipientCount))}</span>
      )}
      {formats && <span className="font-mono uppercase">{formats}</span>}
      {hasSkipped && (
        <span className="text-status-warning-text" data-testid="reports-schedule-skipped">
          {t('reports.notifications.renderer.skippedRecipients', '{skipped} skipped (no access): {recipients}', {
            skipped,
            recipients: skippedRecipients ? String(skippedRecipients) : '',
          })}
        </span>
      )}
    </span>
  )

  return (
    <ReportNotificationCard
      {...props}
      icon={Mail}
      primaryActionLabel={t('reports.notifications.actions.viewSchedule', 'View schedule')}
      secondaryBlock={recipientCount || formats || hasSkipped ? secondary : undefined}
    />
  )
}

export default ReportScheduleDeliveredRenderer
