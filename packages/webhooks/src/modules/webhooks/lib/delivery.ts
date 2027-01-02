import type { EntityManager } from '@mikro-orm/postgresql'
import { buildWebhookHeaders, generateMessageId } from '@open-mercato/shared/lib/webhooks'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { WebhookDeliveryEntity, WebhookEntity } from '../data/entities'
import { emitWebhooksEvent } from '../events'
import { enqueueWebhookDeliveryFromJob } from './queue'
import { isWebhookIntegrationEnabled, WEBHOOK_INTEGRATION_DISABLED_MESSAGE } from './integration-state'
import { sanitizeWebhookCustomHeaders } from './custom-headers'
import {
  safeWebhookFetch,
  UnsafeWebhookUrlError,
} from './url-safety'
import {
  isWebhookPreviousSecretWithinGraceWindow,
  resolveWebhookSecretRotationGraceMs,
} from './secret-rotation'
import { readWebhookResponseBody, WEBHOOK_RESPONSE_BODY_LIMIT_BYTES } from './response-body'
import {
  invalidateWebhookSubscriptionCacheFor,
  type WebhookCacheDependencyResolver,
} from './subscription-cache'

export interface WebhookDeliveryJob {
  deliveryId: string
  tenantId: string
  organizationId: string
}

export interface CreateWebhookDeliveryInput {
  em: EntityManager
  webhook: WebhookEntity
  eventId: string
  payload: Record<string, unknown>
  messageId?: string
  emitEvent?: boolean
}

const logger = createLogger('webhooks')

const CLAIMABLE_DELIVERY_STATUSES: ReadonlySet<string> = new Set(['pending', 'sending'])
const SENDING_LEASE_GRACE_MS = 15_000
const CLAIM_RECHECK_MARGIN_MS = 1_000
const RETRY_DUE_TOLERANCE_MS = 1_000
const MAX_INT4 = 2_147_483_647
const INTERNAL_ROUTING_FIELDS: ReadonlySet<string> = new Set(['portalRecipientUserIds'])
export const MAX_WEBHOOK_RETRY_DELAY_MS = 60 * 60 * 1000 // 1 hour

type ProcessWebhookDeliveryOptions = {
  scheduleRetries?: boolean
  resolver?: WebhookCacheDependencyResolver
  timeoutMs?: number
}

type WebhookBody = {
  type: string
  timestamp: string
  data: Record<string, unknown>
}

export async function emitWebhookDeliveryEnqueued(
  delivery: Pick<WebhookDeliveryEntity, 'id' | 'webhookId' | 'eventType' | 'organizationId' | 'tenantId'>,
): Promise<void> {
  await emitWebhooksEvent('webhooks.delivery.enqueued', {
    deliveryId: delivery.id,
    webhookId: delivery.webhookId,
    eventType: delivery.eventType,
    organizationId: delivery.organizationId,
    tenantId: delivery.tenantId,
  })
}

function withoutInternalRouting(payload: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(payload).filter(([field]) => !INTERNAL_ROUTING_FIELDS.has(field)))
}

export async function createWebhookDelivery(input: CreateWebhookDeliveryInput): Promise<WebhookDeliveryEntity> {
  const bodyPayload: WebhookBody = {
    type: input.eventId,
    timestamp: new Date().toISOString(),
    data: withoutInternalRouting(input.payload),
  }
  const now = new Date()

  const delivery = input.em.create(WebhookDeliveryEntity, {
    webhookId: input.webhook.id,
    eventType: input.eventId,
    messageId: input.messageId ?? generateMessageId(),
    payload: bodyPayload,
    status: 'pending',
    attemptNumber: 0,
    maxAttempts: input.webhook.maxRetries,
    targetUrl: input.webhook.url,
    organizationId: input.webhook.organizationId,
    tenantId: input.webhook.tenantId,
    enqueuedAt: now,
    createdAt: now,
    updatedAt: now,
  })

  await input.em.flush()
  if (input.emitEvent !== false) {
    await emitWebhookDeliveryEnqueued(delivery)
  }
  return delivery
}

export async function processWebhookDeliveryJob(
  em: EntityManager,
  job: WebhookDeliveryJob,
  options: ProcessWebhookDeliveryOptions = {},
): Promise<{ status: string; deliveryId: string } | null> {
  const delivery = await findOneWithDecryption(
    em,
    WebhookDeliveryEntity,
    {
      id: job.deliveryId,
      tenantId: job.tenantId,
      organizationId: job.organizationId,
    },
    {},
    { tenantId: job.tenantId, organizationId: job.organizationId },
  )

  if (!delivery) return null
  if (!CLAIMABLE_DELIVERY_STATUSES.has(delivery.status)) return null

  const webhook = await findOneWithDecryption(
    em,
    WebhookEntity,
    {
      id: delivery.webhookId,
      tenantId: job.tenantId,
      organizationId: job.organizationId,
      deletedAt: null,
    },
    {},
    { tenantId: job.tenantId, organizationId: job.organizationId },
  )

  const claimedAt = new Date()
  const leaseMs = (webhook?.timeoutMs ?? 0) + SENDING_LEASE_GRACE_MS
  const claimed = await claimWebhookDelivery(em, delivery, claimedAt, leaseMs)
  if (!claimed) {
    if (options.scheduleRetries !== false) {
      const retryDueInMs = (delivery.nextRetryAt?.getTime() ?? 0) - claimedAt.getTime()
      await scheduleWebhookDeliveryClaimRecheck(job, Math.max(leaseMs, retryDueInMs))
    }
    return null
  }

  try {
    return await processClaimedWebhookDelivery(em, delivery, webhook, options, claimedAt)
  } catch (error) {
    await releaseWebhookDeliveryClaim(em, delivery, claimedAt)
    throw error
  }
}

async function processClaimedWebhookDelivery(
  em: EntityManager,
  delivery: WebhookDeliveryEntity,
  webhook: WebhookEntity | null,
  options: ProcessWebhookDeliveryOptions,
  claimedAt: Date,
): Promise<{ status: string; deliveryId: string }> {
  if (!webhook) {
    delivery.status = 'failed'
    delivery.errorMessage = 'Webhook not found'
    delivery.nextRetryAt = null
    await em.flush()
    return { status: delivery.status, deliveryId: delivery.id }
  }

  if (!webhook.isActive) {
    delivery.status = 'expired'
    delivery.errorMessage = 'Webhook is inactive'
    delivery.nextRetryAt = null
    await em.flush()
    return { status: delivery.status, deliveryId: delivery.id }
  }

  const integrationEnabled = await isWebhookIntegrationEnabled(em, {
    tenantId: webhook.tenantId,
    organizationId: webhook.organizationId,
  })

  if (!integrationEnabled) {
    delivery.status = 'expired'
    delivery.errorMessage = WEBHOOK_INTEGRATION_DISABLED_MESSAGE
    delivery.nextRetryAt = null
    await em.flush()
    return { status: delivery.status, deliveryId: delivery.id }
  }

  const bodyPayload = normalizeWebhookBody(delivery.eventType, delivery.payload)
  const nowMs = Date.now()
  const rotationGraceMs = resolveWebhookSecretRotationGraceMs()
  let activePreviousSecret: string | null = null
  if (webhook.previousSecret) {
    if (isWebhookPreviousSecretWithinGraceWindow(webhook.previousSecretSetAt, nowMs, rotationGraceMs)) {
      activePreviousSecret = webhook.previousSecret
    } else {
      webhook.previousSecret = null
      webhook.previousSecretSetAt = null
    }
  }

  delivery.payload = bodyPayload
  delivery.status = 'sending'
  delivery.lastAttemptAt = claimedAt
  delivery.errorMessage = null
  delivery.responseStatus = null
  delivery.responseHeaders = null
  delivery.responseBody = null
  await em.flush()

  const body = JSON.stringify(bodyPayload)
  const timestamp = Math.floor(Date.now() / 1000)
  const headers = buildWebhookHeaders(
    delivery.messageId,
    timestamp,
    body,
    webhook.secret,
    activePreviousSecret,
  )

  const effectiveTimeoutMs = options.timeoutMs !== undefined
    ? Math.min(webhook.timeoutMs, options.timeoutMs)
    : webhook.timeoutMs
  const attemptStartedAt = Date.now()
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), effectiveTimeoutMs)

  let response: Response
  let responseBody: string
  try {
    response = await safeWebhookFetch(webhook.url, {
      method: webhook.httpMethod,
      redirect: 'manual',
      headers: {
        'content-type': 'application/json',
        ...sanitizeWebhookCustomHeaders(webhook.customHeaders),
        ...headers,
      },
      body,
      signal: controller.signal,
    }, { dnsTimeoutMs: effectiveTimeoutMs })
    delivery.responseStatus = response.status
    delivery.responseHeaders = Object.fromEntries(response.headers.entries())
    responseBody = await readWebhookResponseBody(response, {
      maxBytes: WEBHOOK_RESPONSE_BODY_LIMIT_BYTES,
      signal: controller.signal,
    })
  } catch (error) {
    const durationMs = computeAttemptDurationMs(attemptStartedAt)
    if (error instanceof UnsafeWebhookUrlError) {
      delivery.durationMs = durationMs
      return await recordWebhookSafetyFailure({
        em,
        delivery,
        webhook,
        error,
        durationMs,
        resolver: options.resolver,
      })
    }

    delivery.attemptNumber += 1
    delivery.durationMs = durationMs
    delivery.lastAttemptAt = new Date()
    delivery.errorMessage = error instanceof Error ? error.message : 'Unknown delivery error'

    webhook.consecutiveFailures += 1
    webhook.lastFailureAt = new Date()

    await handleFailedDelivery({
      em,
      webhook,
      delivery,
      canRetry: true,
      scheduleRetries: options.scheduleRetries !== false,
      resolver: options.resolver,
      fallbackMessage: delivery.errorMessage,
    })

    await emitWebhooksEvent('webhooks.delivery.failed', {
      deliveryId: delivery.id,
      webhookId: webhook.id,
      eventType: delivery.eventType,
      errorMessage: delivery.errorMessage,
      durationMs,
      organizationId: delivery.organizationId,
      tenantId: delivery.tenantId,
      willRetry: delivery.status === 'pending',
    })

    return { status: delivery.status, deliveryId: delivery.id }
  } finally {
    clearTimeout(timeoutId)
  }

  const durationMs = computeAttemptDurationMs(attemptStartedAt)
  delivery.attemptNumber += 1
  delivery.responseBody = responseBody
  delivery.durationMs = durationMs
  delivery.lastAttemptAt = new Date()

  if (response.ok) {
    delivery.status = 'delivered'
    delivery.deliveredAt = new Date()
    delivery.nextRetryAt = null
    webhook.consecutiveFailures = 0
    webhook.lastSuccessAt = new Date()

    await em.flush()

    await emitWebhooksEvent('webhooks.delivery.succeeded', {
      deliveryId: delivery.id,
      webhookId: webhook.id,
      eventType: delivery.eventType,
      organizationId: delivery.organizationId,
      tenantId: delivery.tenantId,
    })

    return { status: delivery.status, deliveryId: delivery.id }
  }

  webhook.consecutiveFailures += 1
  webhook.lastFailureAt = new Date()

  await handleFailedDelivery({
    em,
    webhook,
    delivery,
    canRetry: shouldRetryStatus(response.status),
    scheduleRetries: options.scheduleRetries !== false,
    resolver: options.resolver,
    fallbackMessage: `HTTP ${response.status}`,
  })

  await emitWebhooksEvent('webhooks.delivery.failed', {
    deliveryId: delivery.id,
    webhookId: webhook.id,
    eventType: delivery.eventType,
    responseStatus: response.status,
    organizationId: delivery.organizationId,
    tenantId: delivery.tenantId,
    willRetry: delivery.status === 'pending',
  })

  return { status: delivery.status, deliveryId: delivery.id }
}

async function claimWebhookDelivery(
  em: EntityManager,
  delivery: WebhookDeliveryEntity,
  claimedAt: Date,
  leaseMs: number,
): Promise<boolean> {
  const staleSendingBefore = new Date(claimedAt.getTime() - leaseMs)
  const retryDueBy = new Date(claimedAt.getTime() + RETRY_DUE_TOLERANCE_MS)
  const affected = await em.nativeUpdate(
    WebhookDeliveryEntity,
    {
      id: delivery.id,
      tenantId: delivery.tenantId,
      organizationId: delivery.organizationId,
      $or: [
        { status: 'pending', nextRetryAt: null },
        { status: 'pending', nextRetryAt: { $lte: retryDueBy } },
        { status: 'sending', lastAttemptAt: { $lt: staleSendingBefore } },
      ],
    },
    { status: 'sending', lastAttemptAt: claimedAt, errorMessage: null, updatedAt: claimedAt },
  )
  return affected > 0
}

export async function resetWebhookDeliveryForRetry(
  em: EntityManager,
  delivery: WebhookDeliveryEntity,
  webhookTimeoutMs: number,
): Promise<boolean> {
  const resetAt = new Date()
  const staleSendingBefore = new Date(resetAt.getTime() - (webhookTimeoutMs + SENDING_LEASE_GRACE_MS))
  const affected = await em.nativeUpdate(
    WebhookDeliveryEntity,
    {
      id: delivery.id,
      tenantId: delivery.tenantId,
      organizationId: delivery.organizationId,
      $or: [
        { status: { $ne: 'sending' } },
        { status: 'sending', lastAttemptAt: null },
        { status: 'sending', lastAttemptAt: { $lt: staleSendingBefore } },
      ],
    },
    { status: 'pending', nextRetryAt: null, errorMessage: null, updatedAt: resetAt },
  )
  if (affected === 0) return false
  delivery.status = 'pending'
  delivery.nextRetryAt = null
  delivery.errorMessage = null
  delivery.updatedAt = resetAt
  return true
}

async function releaseWebhookDeliveryClaim(
  em: EntityManager,
  delivery: WebhookDeliveryEntity,
  claimedAt: Date,
): Promise<void> {
  try {
    await em.nativeUpdate(
      WebhookDeliveryEntity,
      {
        id: delivery.id,
        tenantId: delivery.tenantId,
        organizationId: delivery.organizationId,
        status: 'sending',
        lastAttemptAt: claimedAt,
      },
      { status: 'pending', updatedAt: new Date() },
    )
  } catch (error) {
    logger.error('Failed to release webhook delivery claim', { deliveryId: delivery.id, err: error })
    getTelemetryRuntime()?.reportError(error, { module: 'webhooks', code: 'webhooks.delivery_claim_release_failed' })
  }
}

async function scheduleWebhookDeliveryClaimRecheck(job: WebhookDeliveryJob, waitMs: number): Promise<void> {
  await enqueueWebhookDeliveryFromJob(
    { deliveryId: job.deliveryId, tenantId: job.tenantId, organizationId: job.organizationId },
    waitMs + CLAIM_RECHECK_MARGIN_MS,
  )
}

type RecordWebhookSafetyFailureInput = {
  em: EntityManager
  delivery: WebhookDeliveryEntity
  webhook: WebhookEntity
  error: unknown
  durationMs?: number | null
  resolver?: WebhookCacheDependencyResolver
}

async function recordWebhookSafetyFailure(
  input: RecordWebhookSafetyFailureInput,
): Promise<{ status: string; deliveryId: string }> {
  const { em, delivery, webhook, error } = input
  const message = error instanceof UnsafeWebhookUrlError
    ? error.message
    : 'Webhook URL rejected by safety check'

  delivery.status = 'failed'
  delivery.errorMessage = message
  delivery.nextRetryAt = null
  delivery.lastAttemptAt = new Date()
  delivery.attemptNumber += 1
  webhook.consecutiveFailures += 1
  webhook.lastFailureAt = new Date()
  await em.flush()

  await maybeAutoDisableWebhook(em, webhook, input.resolver)

  await emitWebhooksEvent('webhooks.delivery.failed', {
    deliveryId: delivery.id,
    webhookId: webhook.id,
    eventType: delivery.eventType,
    errorMessage: message,
    durationMs: input.durationMs ?? 0,
    organizationId: delivery.organizationId,
    tenantId: delivery.tenantId,
    willRetry: false,
  })

  return { status: delivery.status, deliveryId: delivery.id }
}

async function maybeAutoDisableWebhook(
  em: EntityManager,
  webhook: WebhookEntity,
  resolver?: WebhookCacheDependencyResolver,
): Promise<void> {
  if (webhook.autoDisableThreshold > 0 && webhook.consecutiveFailures >= webhook.autoDisableThreshold) {
    webhook.isActive = false
    await em.flush()
    await emitWebhooksEvent('webhooks.webhook.disabled', {
      webhookId: webhook.id,
      organizationId: webhook.organizationId,
      tenantId: webhook.tenantId,
      consecutiveFailures: webhook.consecutiveFailures,
    })
    await invalidateWebhookSubscriptionCacheFor(resolver, webhook.tenantId)
  }
}

type HandleFailedDeliveryInput = {
  em: EntityManager
  webhook: WebhookEntity
  delivery: WebhookDeliveryEntity
  canRetry: boolean
  scheduleRetries: boolean
  fallbackMessage: string
  resolver?: WebhookCacheDependencyResolver
}

async function handleFailedDelivery(input: HandleFailedDeliveryInput): Promise<void> {
  const { delivery, webhook } = input
  const retriesRemaining = delivery.attemptNumber < Math.max(delivery.maxAttempts, 1)
  const shouldRetry = input.canRetry && retriesRemaining

  if (shouldRetry) {
    const nextRetryAt = calculateNextRetry(delivery.attemptNumber)
    delivery.status = 'pending'
    delivery.nextRetryAt = nextRetryAt

    await input.em.flush()

    if (input.scheduleRetries) {
      try {
        await enqueueWebhookDeliveryFromJob(
          {
            deliveryId: delivery.id,
            tenantId: delivery.tenantId,
            organizationId: delivery.organizationId,
          },
          Math.max(nextRetryAt.getTime() - Date.now(), 0),
        )
      } catch (error) {
        delivery.status = 'failed'
        delivery.nextRetryAt = null
        delivery.errorMessage = error instanceof Error
          ? `Retry scheduling failed: ${error.message}`
          : 'Retry scheduling failed'
        logger.error('Failed to schedule webhook delivery retry', {
          deliveryId: delivery.id,
          webhookId: webhook.id,
          tenantId: delivery.tenantId,
          organizationId: delivery.organizationId,
          err: error,
        })
        try {
          getTelemetryRuntime()?.reportError(error, {
            module: 'webhooks',
            code: 'webhooks.retry_schedule_failed',
            attributes: { webhookId: webhook.id, deliveryId: delivery.id },
          })
        } catch {
          logger.warn('Failed to report webhook retry scheduling error', {
            deliveryId: delivery.id,
            webhookId: webhook.id,
          })
        }
      }
    }
  } else {
    delivery.status = 'expired'
    delivery.nextRetryAt = null

    await emitWebhooksEvent('webhooks.delivery.exhausted', {
      deliveryId: delivery.id,
      webhookId: webhook.id,
      eventType: delivery.eventType,
      organizationId: delivery.organizationId,
      tenantId: delivery.tenantId,
      errorMessage: delivery.errorMessage ?? input.fallbackMessage,
    })
  }

  await input.em.flush()

  await maybeAutoDisableWebhook(input.em, webhook, input.resolver)
}

function normalizeWebhookBody(eventType: string, payload: Record<string, unknown>): WebhookBody {
  const candidateType = typeof payload.type === 'string' ? payload.type : null
  const candidateTimestamp = typeof payload.timestamp === 'string' ? payload.timestamp : null
  const candidateData = isRecord(payload.data) ? payload.data : null

  if (candidateType && candidateTimestamp && candidateData) {
    return {
      type: candidateType,
      timestamp: candidateTimestamp,
      data: candidateData,
    }
  }

  return {
    type: eventType,
    timestamp: new Date().toISOString(),
    data: payload,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function shouldRetryStatus(status: number): boolean {
  if (status >= 200 && status < 300) return false
  if (status === 408 || status === 429) return true
  return status >= 500
}

function computeAttemptDurationMs(attemptStartedAt: number): number {
  return Math.min(MAX_INT4, Math.max(0, Date.now() - attemptStartedAt))
}

export function calculateNextRetry(
  attemptNumber: number,
  nowMs: number = Date.now(),
  randomFn: () => number = Math.random,
): Date {
  const baseDelayMs = 1000
  const jitterMs = Math.floor(randomFn() * 1000)
  const exponent = Math.min(Math.max(attemptNumber - 1, 0), 20)
  const uncappedDelayMs = baseDelayMs * Math.pow(2, exponent)
  const delayMs = Math.min(uncappedDelayMs, MAX_WEBHOOK_RETRY_DELAY_MS) + jitterMs
  return new Date(nowMs + delayMs)
}
