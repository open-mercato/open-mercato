'use client'

import * as React from 'react'
import { AlertTriangle } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import type { NotificationRendererProps } from '@open-mercato/shared/modules/notifications/types'
import { ReportNotificationCard } from './ReportNotificationCard'
import { useLocalizedReportNotification } from './useLocalizedReportNotification'

export function ReportScheduleFailedRenderer(props: NotificationRendererProps) {
  const t = useT()
  const notification = useLocalizedReportNotification(props.notification)
  return (
    <ReportNotificationCard
      {...props}
      notification={notification}
      icon={AlertTriangle}
      primaryActionLabel={t('reports.notifications.actions.viewSchedule', 'View schedule')}
    />
  )
}

export default ReportScheduleFailedRenderer
