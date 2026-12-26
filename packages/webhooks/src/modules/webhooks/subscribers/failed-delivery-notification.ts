import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import type { NotificationService } from '@open-mercato/core/modules/notifications/lib/notificationService'
import { buildFeatureNotificationFromType } from '@open-mercato/core/modules/notifications/lib/notificationBuilder'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { WebhookEntity } from '../data/entities'
import { resolveWebhookIntegrationSettings } from '../lib/integration-settings'
import { tryResolve } from '../lib/tryResolve'
import { notificationTypes } from '../notifications'

const logger = createLogger('webhooks').child({ component: 'failed-delivery-notification' })

export const metadata = {
  event: 'webhooks.delivery.exhausted',
  persistent: true,
  id: 'webhooks:failed-delivery-notification',
}

type WebhookDeliveryExhaustedPayload = {
  deliveryId: string
  webhookId: string
  eventType: string
  errorMessage?: string | null
  tenantId: string
  organizationId?: string | null
}

type ResolverContext = {
  resolve: <T = unknown>(name: string) => T
}

function summarizeNotificationErrorMessage(rawMessage: string | null | undefined): string {
  const trimmed = rawMessage?.trim() ?? ''
  if (!trimmed) return 'Delivery retries exhausted'

  const httpStatusMatch = /^HTTP\s+([1-5]\d{2})$/i.exec(trimmed)
  if (httpStatusMatch) {
    return `HTTP ${httpStatusMatch[1]}`
  }

  if (/\b(?:abort|aborted|timeout|timed out)\b/i.test(trimmed)) {
    return 'Delivery timed out'
  }

  if (/\b(?:safety check|not allowed|private|reserved|dns|forbidden_protocol|credentials)\b/i.test(trimmed)) {
    return 'Delivery blocked by URL safety check'
  }

  return 'Delivery failed after retries were exhausted'
}

export default async function handle(payload: WebhookDeliveryExhaustedPayload, ctx: ResolverContext) {
  try {
    const notificationService = tryResolve<NotificationService>(ctx, 'notificationService')
    if (!notificationService) return

    const trimmedOrgId = typeof payload.organizationId === 'string' ? payload.organizationId.trim() : ''
    const organizationId = trimmedOrgId.length > 0 ? trimmedOrgId : null
    const settings = await resolveWebhookIntegrationSettings(ctx, {
      tenantId: payload.tenantId,
      organizationId: organizationId ?? '',
    })
    if (!settings.notifyOnFailedDelivery) return

    const typeDef = notificationTypes.find((type) => type.type === 'webhooks.delivery.failed')
    if (!typeDef) return

    let webhook: WebhookEntity | null = null
    if (organizationId) {
      // Read the current webhook for this notification without reusing the publisher's cached entity.
      const em = ctx.resolve<EntityManager>('em').fork()
      webhook = await findOneWithDecryption(
        em,
        WebhookEntity,
        {
          id: payload.webhookId,
          tenantId: payload.tenantId,
          organizationId,
          deletedAt: null,
        },
        {},
        { tenantId: payload.tenantId, organizationId },
      )
    }

    const webhookName = webhook?.name?.trim() || payload.webhookId
    const errorMessage = summarizeNotificationErrorMessage(payload.errorMessage)

    const notificationInput = buildFeatureNotificationFromType(typeDef, {
      requiredFeature: 'webhooks.manage',
      titleVariables: {
        webhookName,
      },
      bodyVariables: {
        webhookName,
        eventType: payload.eventType,
        errorMessage,
      },
      sourceEntityType: 'webhooks:webhook',
      sourceEntityId: payload.webhookId,
      linkHref: `/backend/webhooks/${payload.webhookId}`,
      groupKey: `delivery-failed:${payload.deliveryId}`,
    })

    await notificationService.createForFeature(notificationInput, {
      tenantId: payload.tenantId,
      organizationId,
    })
  } catch (err) {
    logger.error('Failed to create notification', { err })
    try {
      getTelemetryRuntime()?.reportError(err, { module: 'webhooks', code: 'webhooks.failed_delivery_notification_failed' })
    } catch (telemetryError) {
      logger.warn('Failed to report webhook notification error', { err: telemetryError })
    }
  }
}
