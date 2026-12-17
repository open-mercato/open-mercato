import type { EntityManager } from '@mikro-orm/postgresql'
import type {
  NotificationDeliveryContext,
  NotificationDeliveryStrategy,
} from '@open-mercato/core/modules/notifications/lib/deliveryStrategies'
import { getNotificationType } from '@open-mercato/core/modules/notifications/lib/notification-type-registry'
import { getNotificationTypeOverrides } from '@open-mercato/core/modules/notifications/lib/typeOverrides'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { TeamsNotificationDelivery, TeamsUserLink } from '../data/entities'
import { loadTeamsCredentials, resolveCredentialScope } from './delivery'
import { enqueueTeamsDelivery, type TeamsDeliveryJob } from './queue'

const logger = createLogger('channel_teams')

export const TEAMS_CHANNEL = 'teams'

type Resolve = NotificationDeliveryContext['resolve']

export type TeamsStrategyDeps = {
  enqueue?: (job: TeamsDeliveryJob) => Promise<unknown>
  loadCredentials?: typeof loadTeamsCredentials
}

/**
 * Teams is opt-in per type. The core gate already enforced the type's effective `channels` (operator
 * override ?? code declaration) when either is set. A type with NO restriction falls back to every
 * channel; Teams accepts that fallback only for registered types listed in settings. Internal/admin
 * types (`hiddenFromSettings`, e.g. the push `admin.custom_message`) and unregistered ids need an
 * operator override that lists `teams`.
 */
export async function isTeamsEligibleType(em: EntityManager, tenantId: string, typeId: string): Promise<boolean> {
  const type = getNotificationType(typeId)
  if (type?.channels) return true
  if (type && type.hiddenFromSettings !== true) return true
  const override = (await getNotificationTypeOverrides(em, tenantId, [typeId])).get(typeId)
  return override?.channels?.includes(TEAMS_CHANNEL) === true
}

async function findActiveLink(em: EntityManager, tenantId: string, userId: string): Promise<TeamsUserLink | null> {
  return em.findOne(TeamsUserLink, { tenantId, userId, status: 'active', deletedAt: null })
}

export function createTeamsDeliveryStrategy(deps: TeamsStrategyDeps = {}): NotificationDeliveryStrategy {
  const enqueue = deps.enqueue ?? enqueueTeamsDelivery
  const loadCredentials = deps.loadCredentials ?? loadTeamsCredentials

  return {
    id: TEAMS_CHANNEL,
    label: 'Microsoft Teams',
    defaultEnabled: true,
    async isConfigured(ctx) {
      const { tenantId, recipientUserId } = ctx.notification
      const em = (ctx.resolve('em') as EntityManager).fork()
      if (!(await isTeamsEligibleType(em, tenantId, ctx.notification.type))) return false
      const link = await findActiveLink(em, tenantId, recipientUserId)
      if (!link) return false
      const credentials = await loadCredentials(
        ctx.resolve as Resolve,
        resolveCredentialScope(tenantId, link.organizationId),
      )
      return credentials !== null
    },
    // Enqueue-only: never sends inline and never throws for "no link".
    async deliver(ctx) {
      const { notification } = ctx
      const tenantId = notification.tenantId
      const em = (ctx.resolve('em') as EntityManager).fork()
      const link = await findActiveLink(em, tenantId, notification.recipientUserId)
      if (!link) return

      const existing = await em.findOne(TeamsNotificationDelivery, {
        tenantId,
        notificationId: notification.id,
        linkId: link.id,
      })
      if (existing) return

      const delivery = em.create(TeamsNotificationDelivery, {
        tenantId,
        organizationId: link.organizationId,
        notificationId: notification.id,
        notificationTypeId: notification.type,
        userId: notification.recipientUserId,
        linkId: link.id,
      })
      await em.flush()

      try {
        await enqueue({ deliveryId: delivery.id, tenantId, organizationId: link.organizationId })
      } catch (error) {
        logger.error('Failed to enqueue Teams delivery', {
          deliveryId: delivery.id,
          tenantId,
          error: error instanceof Error ? error.message : String(error),
        })
        await em.nativeUpdate(
          TeamsNotificationDelivery,
          { id: delivery.id, tenantId, status: 'pending' },
          { status: 'failed', lastError: 'enqueue_failed', updatedAt: new Date() },
        )
      }
    },
  }
}

export const teamsDeliveryStrategy = createTeamsDeliveryStrategy()

export default teamsDeliveryStrategy
