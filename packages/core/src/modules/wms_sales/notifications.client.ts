'use client'

import type { NotificationTypeDefinition } from '@open-mercato/shared/modules/notifications/types'
import { notificationTypes } from './notifications'
import { WmsReservationShortfallRenderer } from '@open-mercato/core/modules/wms/widgets/notifications/WmsReservationShortfallRenderer'

const rendererMap: Record<string, NotificationTypeDefinition['Renderer']> = {
  'wms.inventory.reservation_shortfall': WmsReservationShortfallRenderer,
}

export const wmsNotificationTypes: NotificationTypeDefinition[] = notificationTypes.map((type) => ({
  ...type,
  Renderer: rendererMap[type.type],
}))

export default wmsNotificationTypes
