import type { EntityManager } from '@mikro-orm/postgresql'
import type { SubscriberContext } from '@open-mercato/events/types'
import { WebhookDeliveryEntity, WebhookEntity } from '../data/entities'
import { findWithDecryption, findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { matchAnyWebhookEventPattern } from '@open-mercato/shared/lib/events/patterns'
import { getDeclaredEvents } from '@open-mercato/shared/modules/events'
import { createLogger } from '@open-mercato/shared/lib/logger'
<<<<<<< HEAD
import { createWebhookDelivery } from '../lib/delivery'
=======
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { createWebhookDelivery, emitWebhookDeliveryEnqueued } from '../lib/delivery'
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
import { enqueueWebhookDelivery } from '../lib/queue'
import { isWebhookIntegrationEnabled } from '../lib/integration-state'
import {
  getCachedActiveWebhooks,
  getWebhookSubscriptionCacheTtlMs,
  invalidateWebhookSubscriptionCacheFor,
  resolveWebhookSubscriptionCache,
  setCachedActiveWebhooks,
  type CachedActiveWebhook,
} from '../lib/subscription-cache'

const logger = createLogger('webhooks')

export const metadata = {
  event: '*',
  persistent: true,
  id: 'webhooks:outbound-dispatch',
}

function shouldSkipOutboundDispatch(eventId: string): boolean {
  if (eventId.startsWith('webhooks.') || eventId.startsWith('application.')) return true

  const declaredEvent = getDeclaredEvents().find((event) => event.id === eventId)
  return declaredEvent?.excludeFromTriggers === true
}

function forkOutboundEntityManager(em: EntityManager): EntityManager {
  const fork = (em as unknown as { fork?: (options?: Record<string, unknown>) => EntityManager }).fork
  if (typeof fork !== 'function') return em
  return fork.call(em, { clear: true, useContext: false })
}

function integrationScopeKey(tenantId: string, organizationId: string): string {
  return `${tenantId}:${organizationId}`
}

export default async function handler(
  payload: Record<string, unknown>,
  ctx: (SubscriberContext & { eventId?: string }) | { container?: { resolve: <T = unknown>(name: string) => T }; eventId?: string; eventName?: string; resolve?: <T = unknown>(name: string) => T },
) {
  const eventId = ctx.eventId ?? ctx.eventName ?? (payload.eventId as string) ?? (payload.type as string)
  if (!eventId) return

  const resolve = ('resolve' in ctx && typeof ctx.resolve === 'function')
    ? ctx.resolve
    : ('container' in ctx && ctx.container && typeof ctx.container.resolve === 'function')
      ? ctx.container.resolve.bind(ctx.container)
      : null

  if (eventId.startsWith('webhooks.webhook.')) {
    const changedTenantId = payload.tenantId as string | undefined
    if (resolve && changedTenantId) {
      await invalidateWebhookSubscriptionCacheFor(resolve, changedTenantId)
    }
    return
  }

  if (shouldSkipOutboundDispatch(eventId)) return

  const tenantId = payload.tenantId as string | undefined
  const organizationId = payload.organizationId as string | undefined
  if (!tenantId) return

  if (eventId.startsWith('webhooks.')) return
  if (eventId.startsWith('query_index.')) return

  if (!resolve) return

  const cacheTtlMs = getWebhookSubscriptionCacheTtlMs()
  const subscriptionCache = cacheTtlMs > 0 ? resolveWebhookSubscriptionCache(resolve) : null
  const cachedActiveWebhooks = subscriptionCache
    ? await getCachedActiveWebhooks(subscriptionCache, tenantId, organizationId ?? null)
    : null

  let matchingIds: string[] | null = null

  if (cachedActiveWebhooks) {
    matchingIds = cachedActiveWebhooks
      .filter((entry) => matchAnyWebhookEventPattern(eventId, entry.subscribedEvents))
      .map((entry) => entry.id)

    if (!matchingIds.length) return
  }

  const em = (resolve('em') as EntityManager).fork()

  const webhooks = await findWithDecryption(
    em,
    WebhookEntity,
    {
      isActive: true,
      deletedAt: null,
      tenantId,
      ...(organizationId ? { organizationId } : {}),
      ...(matchingIds ? { id: { $in: matchingIds } } : {}),
    },
    {},
    { tenantId, organizationId: organizationId ?? null },
  )

  if (!matchingIds && subscriptionCache) {
    const cacheable: CachedActiveWebhook[] = webhooks.map((webhook) => ({
      id: webhook.id,
      tenantId: webhook.tenantId,
      organizationId: webhook.organizationId ?? null,
      subscribedEvents: webhook.subscribedEvents,
    }))
    await setCachedActiveWebhooks(subscriptionCache, tenantId, organizationId ?? null, cacheable, cacheTtlMs)
  }

  if (!webhooks.length) return

  const matchingWebhooks = webhooks.filter((webhook) =>
    matchAnyWebhookEventPattern(eventId, webhook.subscribedEvents),
  )

  if (!matchingWebhooks.length) return

  const integrationEnabledByScope = new Map<string, boolean>()
  for (const webhook of matchingWebhooks) {
    const key = integrationScopeKey(webhook.tenantId, webhook.organizationId)
    if (integrationEnabledByScope.has(key)) continue
    const enabled = await isWebhookIntegrationEnabled(em, {
      tenantId: webhook.tenantId,
      organizationId: webhook.organizationId,
    })
    integrationEnabledByScope.set(key, enabled)
  }

  await Promise.all(
    matchingWebhooks.map(async (webhook) => {
      const key = integrationScopeKey(webhook.tenantId, webhook.organizationId)
      if (!integrationEnabledByScope.get(key)) return

      const webhookEm = forkOutboundEntityManager(em)
      let createdDeliveryId: string | null = null
      try {
<<<<<<< HEAD
        const delivery = await createWebhookDelivery({
          em: webhookEm,
          webhook,
          eventId,
          payload,
        })
=======
        const deliveryInput = { em: webhookEm, webhook, eventId, payload }
        let createdNewSignInDelivery = false
        const delivery = signInAttemptId
          ? await webhookEm.transactional(async (transaction) => {
            const messageId = `msg_sign_in_${signInAttemptId}`
            const scope = { tenantId: webhook.tenantId, organizationId: webhook.organizationId }
            await transaction.execute('select pg_advisory_xact_lock(hashtextextended(?::text, 0))', [
              `webhooks:sign-in:${scope.tenantId}:${scope.organizationId}:${webhook.id}:${eventId}:${messageId}`,
            ])
            const existing = await findOneWithDecryption(transaction, WebhookDeliveryEntity, {
              ...scope, webhookId: webhook.id, eventType: eventId, messageId,
            }, undefined, scope)
            if (existing) return existing
            createdNewSignInDelivery = true
            return createWebhookDelivery({ ...deliveryInput, em: transaction, messageId, emitEvent: false })
          })
          : await createWebhookDelivery(deliveryInput)
        if (createdNewSignInDelivery) {
          await emitWebhookDeliveryEnqueued(delivery)
        }
        if (signInAttemptId && delivery.status !== 'pending') return
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
        createdDeliveryId = delivery.id

        await enqueueWebhookDelivery({
          deliveryId: delivery.id,
          tenantId: delivery.tenantId,
          organizationId: delivery.organizationId,
        })
      } catch (error) {
<<<<<<< HEAD
        if (createdDeliveryId) {
          const failedDelivery = await findOneWithDecryption(
            webhookEm,
            WebhookDeliveryEntity,
            { id: createdDeliveryId, tenantId: webhook.tenantId, organizationId: webhook.organizationId },
            undefined,
            { tenantId: webhook.tenantId, organizationId: webhook.organizationId },
          )
          if (failedDelivery) {
            failedDelivery.status = 'failed'
            failedDelivery.errorMessage = error instanceof Error ? `Queue enqueue failed: ${error.message}` : 'Queue enqueue failed'
            failedDelivery.nextRetryAt = null
            await webhookEm.flush()
=======
        if (signInAttemptId) {
          const failure = new Error('[internal] Failed to queue a sign-in webhook delivery')
          try {
            getTelemetryRuntime()?.reportError(failure, { module: 'webhooks', code: 'webhooks.sign_in_enqueue_failed' })
          } catch {
            // best-effort telemetry
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
          }
          throw failure
        }
        logger.error('Failed to enqueue outbound delivery', {
          webhookId: webhook.id,
          deliveryId: createdDeliveryId,
          eventId,
          tenantId,
          organizationId: organizationId ?? webhook.organizationId,
          err: error,
        })
        try {
          getTelemetryRuntime()?.reportError(error, {
            module: 'webhooks',
            code: 'webhooks.outbound_enqueue_failed',
            attributes: {
              webhookId: webhook.id,
              ...(createdDeliveryId ? { deliveryId: createdDeliveryId } : {}),
            },
          })
        } catch {
          logger.warn('Failed to report outbound delivery enqueue error', {
            webhookId: webhook.id,
            deliveryId: createdDeliveryId,
          })
        }
        if (createdDeliveryId) {
          try {
            const failedDelivery = await findOneWithDecryption(
              webhookEm,
              WebhookDeliveryEntity,
              { id: createdDeliveryId, tenantId: webhook.tenantId, organizationId: webhook.organizationId },
              undefined,
              { tenantId: webhook.tenantId, organizationId: webhook.organizationId },
            )
            if (failedDelivery) {
              failedDelivery.status = 'failed'
              failedDelivery.errorMessage = error instanceof Error ? `Queue enqueue failed: ${error.message}` : 'Queue enqueue failed'
              failedDelivery.nextRetryAt = null
              await webhookEm.flush()
            }
          } catch (cleanupError) {
            logger.error('Failed to mark outbound delivery as failed after enqueue error', {
              webhookId: webhook.id,
              deliveryId: createdDeliveryId,
              eventId,
              tenantId,
              organizationId: organizationId ?? webhook.organizationId,
              err: cleanupError,
            })
            try {
              getTelemetryRuntime()?.reportError(cleanupError, {
                module: 'webhooks',
                code: 'webhooks.outbound_enqueue_cleanup_failed',
                attributes: { webhookId: webhook.id, deliveryId: createdDeliveryId },
              })
            } catch {
              // best-effort telemetry
            }
          }
        }
      }
    }),
  )
}
