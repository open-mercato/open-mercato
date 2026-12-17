'use client'

import * as React from 'react'
import { useT } from '@open-mercato/shared/lib/i18n/context'
import type { NotificationRendererProps } from '@open-mercato/shared/modules/notifications/types'
import { localizeReportNotificationBody } from '../../lib/notification-copy'

/**
 * The notification with its body rebuilt in the viewer's locale from the codes the
 * worker stored (failure `reasonCode`, alert measure aggregation + field label key).
 * The stored default-locale text stays the fallback.
 */
export function useLocalizedReportNotification(
  notification: NotificationRendererProps['notification'],
): NotificationRendererProps['notification'] {
  const t = useT()
  return React.useMemo(() => {
    const body = localizeReportNotificationBody(notification, (key, fallback, params) => t(key, fallback, params))
    return body === notification.body ? notification : { ...notification, body }
  }, [notification, t])
}
