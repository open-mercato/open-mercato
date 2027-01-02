import { z } from 'zod'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { WebhookDeliveryEntity, WebhookEntity } from '../../../../data/entities'
import { resetWebhookDeliveryForRetry } from '../../../../lib/delivery'
import { enqueueWebhookDelivery } from '../../../../lib/queue'
import { isWebhookIntegrationEnabled } from '../../../../lib/integration-state'
import { canRevealWebhookCredentialHeaders, findScopedDelivery, json, resolveWebhookRequestScope, serializeDeliveryDetail } from '../../../helpers'

const logger = createLogger('webhooks').child({ component: 'delivery-retry' })

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['webhooks.manage'] },
}

interface RouteContext {
  params: Promise<{ id: string }>
  auth?: AuthContext | null
}

const retryResponseSchema = z.object({
  success: z.literal(true),
  delivery: z.object({
    id: z.string(),
    webhookId: z.string(),
    eventType: z.string(),
    messageId: z.string(),
    status: z.string(),
    responseStatus: z.number().nullable(),
    errorMessage: z.string().nullable(),
    attemptNumber: z.number(),
    maxAttempts: z.number(),
    targetUrl: z.string(),
    durationMs: z.number().nullable(),
    enqueuedAt: z.string(),
    lastAttemptAt: z.string().nullable(),
    deliveredAt: z.string().nullable(),
    createdAt: z.string(),
    payload: z.record(z.string(), z.unknown()),
    responseBody: z.string().nullable(),
    responseHeaders: z.record(z.string(), z.string()).nullable(),
    nextRetryAt: z.string().nullable(),
    updatedAt: z.string(),
  }),
})

const errorSchema = z.object({ error: z.string() })

const MAX_WEBHOOK_TIMEOUT_MS = 60_000

export async function POST(request: Request, context: RouteContext): Promise<Response> {
  const scope = await resolveWebhookRequestScope(request, context.auth)
  if (scope instanceof Response) return scope

  const params = await context.params
  const em = scope.em.fork()
  const delivery = await findScopedDelivery(em, scope, params.id)

  if (!delivery) {
    return json({ error: 'Delivery not found' }, { status: 404 })
  }

  const integrationEnabled = await isWebhookIntegrationEnabled(em, {
    tenantId: delivery.tenantId,
    organizationId: delivery.organizationId,
  })
  if (!integrationEnabled) {
    return json({ error: 'Custom Webhooks integration is disabled' }, { status: 409 })
  }

  const webhook = await findOneWithDecryption(
    em,
    WebhookEntity,
    {
      id: delivery.webhookId,
      tenantId: delivery.tenantId,
      organizationId: delivery.organizationId,
      deletedAt: null,
    },
    {},
    { tenantId: delivery.tenantId, organizationId: delivery.organizationId },
  )
  if (!webhook) {
    const { translate } = await resolveTranslations()
    return json(
      { error: translate('webhooks.errors.notFound', 'Webhook not found') },
      { status: 404 },
    )
  }
  if (webhook.isActive === false) {
    const { translate } = await resolveTranslations()
    return json(
      { error: translate('webhooks.errors.webhookInactive', 'Webhook is inactive and cannot retry deliveries') },
      { status: 409 },
    )
  }

  const revealSecrets = await canRevealWebhookCredentialHeaders(scope.container, scope.auth, delivery)
  const reset = await resetWebhookDeliveryForRetry(em, delivery, webhook.timeoutMs ?? MAX_WEBHOOK_TIMEOUT_MS)
  if (!reset) {
    const { translate } = await resolveTranslations()
    return json(
      { error: translate('webhooks.errors.deliveryInFlight', 'This delivery is currently being sent. Try again once the attempt finishes.') },
      { status: 409 },
    )
  }

  try {
    await enqueueWebhookDelivery({
      deliveryId: delivery.id,
      tenantId: delivery.tenantId,
      organizationId: delivery.organizationId,
    })
  } catch (error) {
    const errorMessage = error instanceof Error
      ? `Queue enqueue failed: ${error.message}`
      : 'Queue enqueue failed'
    try {
      const revertedAt = new Date()
      await em.nativeUpdate(
        WebhookDeliveryEntity,
        {
          id: delivery.id,
          tenantId: delivery.tenantId,
          organizationId: delivery.organizationId,
          status: 'pending',
        },
        {
          status: 'failed',
          nextRetryAt: null,
          errorMessage,
          updatedAt: revertedAt,
        },
      )
      delivery.status = 'failed'
      delivery.nextRetryAt = null
      delivery.errorMessage = errorMessage
      delivery.updatedAt = revertedAt
    } catch (revertError) {
      logger.error('Failed to revert delivery status after manual retry enqueue error', {
        deliveryId: delivery.id,
        webhookId: delivery.webhookId,
        err: revertError,
      })
    }
    logger.error('Failed to enqueue manual webhook delivery retry', {
      deliveryId: delivery.id,
      webhookId: delivery.webhookId,
      tenantId: delivery.tenantId,
      organizationId: delivery.organizationId,
      err: error,
    })
    try {
      getTelemetryRuntime()?.reportError(error, {
        module: 'webhooks',
        code: 'webhooks.manual_retry_enqueue_failed',
        attributes: { deliveryId: delivery.id, webhookId: delivery.webhookId },
      })
    } catch {
      // best-effort telemetry
    }
    const { translate } = await resolveTranslations()
    return json(
      { error: translate('webhooks.errors.retryQueueUnavailable', 'Unable to schedule delivery retry. Please try again later.') },
      { status: 503 },
    )
  }

  return json({
    success: true,
    delivery: serializeDeliveryDetail(delivery, revealSecrets),
  })
}

export const openApi: OpenApiRouteDoc = {
  summary: 'Retry failed webhook delivery',
  description: 'Re-enqueues a webhook delivery for immediate retry.',
  methods: {
    POST: {
      summary: 'Retry delivery',
      description: 'Resets retry scheduling fields and enqueues the delivery again.',
      pathParams: z.object({ id: z.string().uuid() }),
      responses: [{ status: 200, description: 'Delivery re-enqueued', schema: retryResponseSchema }],
      errors: [
        { status: 409, description: 'Webhook integration disabled, webhook inactive, or the delivery is currently being sent', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Forbidden', schema: errorSchema },
        { status: 404, description: 'Delivery or webhook not found', schema: errorSchema },
        { status: 422, description: 'Selected organization is unavailable', schema: errorSchema },
        { status: 503, description: 'Delivery queue unavailable', schema: errorSchema },
      ],
    },
  },
}
