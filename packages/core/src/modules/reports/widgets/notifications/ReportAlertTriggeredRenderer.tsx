'use client'

import * as React from 'react'
import { BellRing } from 'lucide-react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import type { NotificationRendererProps } from '@open-mercato/shared/modules/notifications/types'
import { ReportNotificationCard } from './ReportNotificationCard'
import { useLocalizedReportNotification } from './useLocalizedReportNotification'

export function ReportAlertTriggeredRenderer(props: NotificationRendererProps) {
  const t = useT()
  const notification = useLocalizedReportNotification(props.notification)
  return (
    <ReportNotificationCard
      {...props}
      notification={notification}
      icon={BellRing}
      primaryActionLabel={t('reports.notifications.actions.viewReport', 'View report')}
    />
  )
}

export default ReportAlertTriggeredRenderer
