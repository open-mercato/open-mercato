import type { EntityManager } from '@mikro-orm/postgresql'
import { Notification } from '@open-mercato/core/modules/notifications/data/entities'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'

const logger = createLogger('security').child({ component: 'in-app-notifications' })

export function inAppNotificationsAvailable(ctx: { resolve: <T = unknown>(name: string) => T }): boolean {
  const available = hasEnabledModulesRegistry()
    ? isModuleEnabled('notifications')
    : Boolean(ctx.resolve<EntityManager>('em').getMetadata().find(Notification))
  if (available) return true

  logger.warn('Skipping in-app security notification because the notifications module is unavailable')
  return false
}
