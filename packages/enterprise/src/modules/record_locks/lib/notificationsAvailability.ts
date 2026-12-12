import type { EntityManager } from '@mikro-orm/core'
import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'

type Resolver = { resolve: <T = unknown>(name: string) => T }

/**
 * `notifications` is an optional peer of record_locks: its entity metadata exists only when the
 * module is enabled in `src/modules.ts` (#9205). Subscribers skip delivery when it is absent and
 * otherwise let delivery failures propagate so the persistent event handler can retry. The
 * enabled-modules registry decides once bootstrapped; before that the entity metadata does.
 */
export async function isNotificationsModuleAvailable(ctx: Resolver): Promise<boolean> {
  if (hasEnabledModulesRegistry()) return isModuleEnabled('notifications')
  const em = ctx.resolve<EntityManager>('em')
  const { Notification } = await import('@open-mercato/core/modules/notifications/data/entities')
  return Boolean(em.getMetadata().find(Notification))
}
