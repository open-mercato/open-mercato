import type { NotificationTypeDefinition } from '@open-mercato/shared/modules/notifications/types'

/**
 * SPEC-055 §Order Lifecycle Usage Subscribers. Raised by the reinstate handler after the refusal
 * outcome is known. The declared body is the "cancelled" one; `lib/usageAccountingNotifications.ts`
 * swaps in `bodyNotCancelled` when the order stays live. The type id is frozen once shipped.
 */
export const notificationTypes: NotificationTypeDefinition[] = [
  {
    type: 'promotions.usage.reinstate_blocked',
    module: 'promotions',
    channels: ['in_app'],
    titleKey: 'promotions.notifications.usageReinstateBlocked.title',
    bodyKey: 'promotions.notifications.usageReinstateBlocked.bodyCancelled',
    icon: 'alert-triangle',
    severity: 'warning',
    actions: [],
    expiresAfterHours: 168,
  },
]

export default notificationTypes
