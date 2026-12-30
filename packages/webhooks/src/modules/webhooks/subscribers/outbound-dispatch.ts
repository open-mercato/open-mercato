import { hasDatabaseInferredTenant } from '@open-mercato/shared/lib/events/organization-scope'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { SubscriberContext } from '@open-mercato/events/types'
import { WebhookDeliveryEntity, WebhookEntity } from '../data/entities'
import { findWithDecryption, findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { matchAnyWebhookEventPattern } from '@open-mercato/shared/lib/events/patterns'
import { readStaffSignInAttemptId } from '@open-mercato/shared/lib/events/staff-sign-in'
import { getDeclaredEvents } from '@open-mercato/shared/modules/events'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { createWebhookDelivery, emitWebhookDeliveryEnqueued } from '../lib/delivery'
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

  if (shouldSkipOutboundDispatch(eventId) || hasDatabaseInferredTenant(ctx)) return

  // Trusted scope only (#2440). ctx.tenantId/organizationId come from the emitter's own
  // `options` (packages/events/AGENTS.md: "Never rely on payload-provided tenant or
  // organization scope when trusted scope is available") — the dominant emission path,
  // DataEngine.emitOrmEntityEvent, always sets them from the entity's own persisted
  // identifiers, not from caller-suppliable payload fields. A command that emitted an
  // event carrying a wrong or crafted payload.tenantId must not redirect webhook delivery
  // to that tenant's endpoints: this decides WHICH TENANT'S webhooks fire, so it never
  // falls back to the payload. An event with no trusted scope is skipped outright.
  //
  // Trusted organization scope is likewise mandatory (#13946): every webhook subscription
  // belongs to a single organization (`WebhookEntity.organizationId` is non-null). Dropping
  // the organization filter when an event lacks `ctx.organizationId` would broadcast the
  // event to webhooks of every organization in the tenant.
  const tenantId = 'tenantId' in ctx ? ctx.tenantId : undefined
  if (typeof tenantId !== 'string' || tenantId.trim().length === 0) {
    if (payload.tenantId) {
      logger.warn('Skipping outbound webhook dispatch: event carries a payload tenantId but no trusted scope', {
        eventId,
      })
    }
    return
  }
  const organizationId = 'organizationId' in ctx ? ctx.organizationId : undefined
  if (typeof organizationId !== 'string' || organizationId.trim().length === 0) return
  const signInAttemptId = readStaffSignInAttemptId(eventId, payload)
  if (signInAttemptId && (tenantId !== payload.tenantId || organizationId !== payload.organizationId)) return

  if (eventId.startsWith('webhooks.')) return
  if (eventId.startsWith('query_index.')) return

  if (!resolve) return

  const cacheTtlMs = getWebhookSubscriptionCacheTtlMs()
  const subscriptionCache = cacheTtlMs > 0 ? resolveWebhookSubscriptionCache(resolve) : null
  const cachedActiveWebhooks = subscriptionCache
    ? await getCachedActiveWebhooks(subscriptionCache, tenantId, organizationId)
    : null

  let matchingIds: string[] | null = null

  if (cachedActiveWebhooks) {
    matchingIds = cachedActiveWebhooks
      .filter((entry) =>
        entry.tenantId === tenantId
        && entry.organizationId === organizationId
        && matchAnyWebhookEventPattern(eventId, entry.subscribedEvents),
      )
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
      organizationId,
      ...(matchingIds ? { id: { $in: matchingIds } } : {}),
    },
    {},
    { tenantId, organizationId },
  )

  const scopedWebhooks = webhooks.filter((webhook) =>
    webhook.tenantId === tenantId && webhook.organizationId === organizationId,
  )

  if (!matchingIds && subscriptionCache) {
    const cacheable: CachedActiveWebhook[] = scopedWebhooks.map((webhook) => ({
      id: webhook.id,
      tenantId: webhook.tenantId,
      organizationId: webhook.organizationId,
      subscribedEvents: webhook.subscribedEvents,
    }))
    await setCachedActiveWebhooks(subscriptionCache, tenantId, organizationId, cacheable, cacheTtlMs)
  }

  if (!scopedWebhooks.length) return

  const matchingWebhooks = scopedWebhooks.filter((webhook) =>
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
        createdDeliveryId = delivery.id

        await enqueueWebhookDelivery({
          deliveryId: delivery.id,
          tenantId: delivery.tenantId,
          organizationId: delivery.organizationId,
        })
      } catch (error) {
        if (signInAttemptId) {
          const failure = new Error('[internal] Failed to queue a sign-in webhook delivery')
          try {
            getTelemetryRuntime()?.reportError(failure, { module: 'webhooks', code: 'webhooks.sign_in_enqueue_failed' })
          } catch {
            // best-effort telemetry
          }
          throw failure
        }
        logger.error('Failed to enqueue outbound delivery', {
          webhookId: webhook.id,
          deliveryId: createdDeliveryId,
          eventId,
          tenantId,
          organizationId,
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
