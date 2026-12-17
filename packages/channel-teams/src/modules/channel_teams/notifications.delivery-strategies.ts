import type { NotificationDeliveryStrategy } from '@open-mercato/core/modules/notifications/lib/deliveryStrategies'
import { teamsDeliveryStrategy } from './lib/delivery-strategy'

export const deliveryStrategies: NotificationDeliveryStrategy[] = [teamsDeliveryStrategy]

export default deliveryStrategies
