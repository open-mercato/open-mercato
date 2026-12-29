'use client'

import type { NotificationTypeDefinition } from '@open-mercato/shared/modules/notifications/types'
import { notificationTypes } from './notifications'
import { WmsLowStockRenderer } from './widgets/notifications/WmsLowStockRenderer'

const rendererMap: Record<string, NotificationTypeDefinition['Renderer']> = {
  'wms.inventory.low_stock': WmsLowStockRenderer,
}

export const wmsNotificationTypes: NotificationTypeDefinition[] = notificationTypes.map((type) => ({
  ...type,
  Renderer: rendererMap[type.type],
}))

export default wmsNotificationTypes
