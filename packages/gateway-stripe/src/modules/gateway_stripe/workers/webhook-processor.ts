import type { EntityManager } from '@mikro-orm/postgresql'
import type { JobContext, QueuedJob, WorkerMeta } from '@open-mercato/queue'
import type { WebhookEvent } from '@open-mercato/shared/modules/payment_gateways/types'
import { isTrustedWebhookDispatch } from '@open-mercato/shared/lib/queue/dispatchOrigin'
import type { IntegrationLogService } from '@open-mercato/core/modules/integrations/lib/log-service'
import type { PaymentGatewayService } from '@open-mercato/core/modules/payment_gateways/lib/gateway-service'
import { claimWebhookProcessing, releaseWebhookClaim } from '@open-mercato/core/modules/payment_gateways/lib/webhook-utils'
<<<<<<< HEAD
import { mapWebhookEventToStatus, mapStripeStatus } from '../lib/status-map'
=======
import { resolveStripeWebhookStatus } from '../lib/status-map'
import { sanitizeStripeWebhookData } from '../lib/webhook-handler'
>>>>>>> 4b96a55b92 (fix(payment_gateways): redact buyer PII and secrets from transaction metadata (#13911) (#14181))
import { createLogger } from '@open-mercato/shared/lib/logger'

const logger = createLogger('gateway_stripe').child({ component: 'webhook-processor' })

type WebhookJobPayload = {
  providerKey: string
  event: WebhookEvent
  transactionId?: string | null
  scope?: {
    organizationId: string
    tenantId: string
  } | null
}

type HandlerContext = JobContext & {
  resolve: <T = unknown>(name: string) => T
}

export const metadata: WorkerMeta = {
  queue: 'stripe-webhook',
  id: 'gateway-stripe:webhook-processor',
  concurrency: 5,
}

function readSessionIdFromEvent(event: WebhookEvent): string | null {
  const id = event.data.id
  if (typeof id === 'string' && id.trim().length > 0) return id.trim()
  const paymentIntent = event.data.payment_intent
  if (typeof paymentIntent === 'string' && paymentIntent.trim().length > 0) return paymentIntent.trim()
  return null
}

export default async function handle(job: QueuedJob<WebhookJobPayload>, ctx: HandlerContext): Promise<void> {
  // Fail closed on untrusted dispatch origins (#5213): only jobs enqueued by the
  // inbound webhook route (signature verified against per-tenant credentials) may
  // drive Stripe payment state. Scheduler-dispatched or unmarked jobs are dropped.
  if (!isTrustedWebhookDispatch(job.payload)) {
    logger.error('Dropping webhook job with missing or untrusted dispatch origin', {
      eventType: job.payload?.event?.eventType,
      transactionId: job.payload?.transactionId ?? null,
    })
    return
  }

  const em = ctx.resolve<EntityManager>('em')
  const paymentGatewayService = ctx.resolve<PaymentGatewayService>('paymentGatewayService')
  const integrationLogService = ctx.resolve<IntegrationLogService>('integrationLogService')
  const event = job.payload.event
  // Scope MUST come from the trusted enqueuer (a signature-verified transaction), never from
  // attacker-controlled `event.data.metadata` — that fallback was the cross-tenant-write vector.
  const scope = job.payload.scope ?? null

  try {
    let transaction = job.payload.transactionId && scope
      ? await paymentGatewayService.findTransaction(job.payload.transactionId, scope)
      : null
    if (!transaction) {
      const sessionId = readSessionIdFromEvent(event)
      if (!sessionId || !scope) return
      transaction = await paymentGatewayService.findTransactionBySessionId(sessionId, scope, 'stripe')
    }
    if (!transaction) return

    const transactionScope = { organizationId: transaction.organizationId, tenantId: transaction.tenantId }
    const log = integrationLogService.scoped('gateway_stripe', transactionScope)
    const claimed = await claimWebhookProcessing(em, event.idempotencyKey, 'stripe', transactionScope, event.eventType)
    if (!claimed) {
      await log.info('Duplicate Stripe webhook skipped', {
        eventType: event.eventType,
        idempotencyKey: event.idempotencyKey,
        transactionId: transaction.id,
      })
      return
    }

    const eventStatus = mapWebhookEventToStatus(event.eventType)
    const providerStatus = typeof event.data.status === 'string' ? event.data.status : ''
    const unifiedStatus = eventStatus ?? mapStripeStatus(providerStatus)

    if (unifiedStatus !== 'unknown') {
      await paymentGatewayService.syncTransactionStatus(transaction.id, {
        unifiedStatus,
        providerStatus: event.eventType,
<<<<<<< HEAD
        providerData: event.data,
=======
        providerData: sanitizeStripeWebhookData(event.data),
        webhookEvent: {
          eventType: event.eventType,
          idempotencyKey: event.idempotencyKey,
          processed: true,
        },
>>>>>>> 4b96a55b92 (fix(payment_gateways): redact buyer PII and secrets from transaction metadata (#13911) (#14181))
      }, transactionScope)
    }

    await log.info('Stripe webhook processed', {
      eventType: event.eventType,
      transactionId: transaction.id,
      unifiedStatus,
    })
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Unknown webhook processing error'
    if (scope) {
      await releaseWebhookClaim(em, event.idempotencyKey, 'stripe', scope)
      await integrationLogService.write({
        integrationId: 'gateway_stripe',
        level: 'error',
        // The cause belongs in the message, not only in `payload`: the payload is
        // the durable record and never leaves the database, so an operator paged by
        // the reported error would otherwise learn only that a webhook failed.
        message: `Stripe webhook processing failed: ${message}`,
        code: 'gateway_stripe.webhook_processing_failed',
        payload: {
          error: message,
          eventType: event.eventType,
          transactionId: job.payload.transactionId ?? null,
        },
      }, scope)
    } else {
      logger.error('Stripe webhook processing failed', {
        eventType: event.eventType,
        transactionId: job.payload.transactionId ?? null,
        err: error,
      })
    }
    throw error
  }
}
