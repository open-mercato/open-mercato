import type { EntityManager } from '@mikro-orm/postgresql'
import { raw } from '@mikro-orm/core'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { calculateBackoffDelayMs } from '@open-mercato/shared/lib/delivery/retry'
import { createLogger } from '@open-mercato/shared/lib/logger'
import type { IntegrationScope } from '@open-mercato/shared/modules/integrations/types'
import { Notification } from '@open-mercato/core/modules/notifications/data/entities'
import { resolveNotificationCopy } from '@open-mercato/core/modules/notifications/lib/notificationCopy'
import { TeamsNotificationDelivery, TeamsUserLink, type TeamsDeliveryStatus } from '../data/entities'
import { loadActiveTeamsCredentials } from './activity-handler'
import { buildAdaptiveCard, sanitizeCardHref } from './adaptive-card'
import { ConnectorError, sendActivity } from './connector-client'
import { enqueueTeamsDelivery, type TeamsDeliveryJob } from './queue'

const logger = createLogger('channel_teams')

export const TEAMS_INTEGRATION_ID = 'channel_teams'
export const MAX_ATTEMPTS = 3
const MAX_LAST_ERROR_CHARS = 500

type Resolve = <T = unknown>(name: string) => T

export type TeamsResolvedCredentials = {
  appId: string
  clientSecret: string
  entraTenantId: string
  publicBaseUrl?: string
}

export type TeamsNotificationCopy = { title: string; body: string | null; linkHref: string | null }

export type TeamsDeliveryDeps = {
  send?: typeof sendActivity
  enqueue?: (job: TeamsDeliveryJob, delayMs?: number) => Promise<unknown>
  loadCredentials?: (resolve: Resolve, scope: IntegrationScope) => Promise<TeamsResolvedCredentials | null>
  loadNotification?: (em: EntityManager, delivery: TeamsNotificationDelivery) => Promise<TeamsNotificationCopy | null>
}

/** Null when the Teams integration is disabled or its credentials are missing/invalid for the scope. */
export async function loadTeamsCredentials(
  resolve: Resolve,
  scope: IntegrationScope,
): Promise<TeamsResolvedCredentials | null> {
  try {
    return await loadActiveTeamsCredentials({ resolve }, { tenantId: scope.tenantId, organizationId: scope.organizationId })
  } catch {
    return null
  }
}

export function resolveCredentialScope(tenantId: string, organizationId: string | null | undefined): IntegrationScope {
  return { tenantId, organizationId: organizationId ?? tenantId }
}

function trimError(message: string): string {
  return message.slice(0, MAX_LAST_ERROR_CHARS)
}

function resolveAbsoluteHref(linkHref: string | null, baseUrl: string | null | undefined): string | null {
  if (!linkHref) return null
  const absolute = sanitizeCardHref(linkHref)
  if (absolute) return absolute
  const base = baseUrl?.trim() || process.env.APP_URL?.trim() || process.env.NEXT_PUBLIC_APP_URL?.trim()
  if (!base || !linkHref.startsWith('/') || linkHref.startsWith('//')) return null
  try {
    return sanitizeCardHref(new URL(linkHref, base).toString())
  } catch {
    return null
  }
}

async function defaultLoadNotification(
  em: EntityManager,
  delivery: TeamsNotificationDelivery,
): Promise<TeamsNotificationCopy | null> {
  const notification = await findOneWithDecryption(
    em,
    Notification,
    { id: delivery.notificationId, tenantId: delivery.tenantId },
    undefined,
    { tenantId: delivery.tenantId, organizationId: delivery.organizationId },
  )
  if (!notification) return null
  const { title, body } = await resolveNotificationCopy(notification)
  return { title, body, linkHref: notification.linkHref ?? null }
}

type DeliveryResult = { status: TeamsDeliveryStatus; deliveryId: string } | null

type Lease = { deliveryId: string; tenantId: string; attempts: number }

async function transition(
  em: EntityManager,
  lease: Lease,
  patch: Record<string, unknown>,
): Promise<boolean> {
  const affected = await em.nativeUpdate(
    TeamsNotificationDelivery,
    { id: lease.deliveryId, tenantId: lease.tenantId, status: 'sending', attempts: lease.attempts },
    { ...patch, updatedAt: new Date() },
  )
  return affected > 0
}

async function finalize(
  em: EntityManager,
  lease: Lease,
  status: TeamsDeliveryStatus,
  patch: Record<string, unknown> = {},
): Promise<DeliveryResult> {
  const held = await transition(em, lease, { status, nextRetryAt: null, ...patch })
  if (!held) logger.warn('Teams delivery lease lost before finalize; abandoning', { deliveryId: lease.deliveryId })
  return { status, deliveryId: lease.deliveryId }
}

/**
 * Sends one Teams delivery row. Idempotent on the delivery id: the row is claimed atomically
 * (`pending` -> `sending`, attempts incremented) so a redelivered job loses the claim and no-ops.
 */
export async function processTeamsDeliveryJob(
  em: EntityManager,
  job: TeamsDeliveryJob,
  resolve: Resolve,
  deps: TeamsDeliveryDeps = {},
): Promise<DeliveryResult> {
  const send = deps.send ?? sendActivity
  const enqueue = deps.enqueue ?? enqueueTeamsDelivery
  const loadCredentials = deps.loadCredentials ?? loadTeamsCredentials
  const loadNotification = deps.loadNotification ?? defaultLoadNotification

  const claimed = await em.nativeUpdate(
    TeamsNotificationDelivery,
    { id: job.deliveryId, tenantId: job.tenantId, status: 'pending' },
    { status: 'sending', attempts: raw('"attempts" + 1'), updatedAt: new Date() },
  )
  const delivery = await em.findOne(
    TeamsNotificationDelivery,
    { id: job.deliveryId, tenantId: job.tenantId },
    { refresh: true },
  )
  if (!delivery) return null
  if (claimed === 0) return { status: delivery.status, deliveryId: delivery.id }

  const lease: Lease = { deliveryId: delivery.id, tenantId: delivery.tenantId, attempts: delivery.attempts }

  const link = await em.findOne(TeamsUserLink, { id: delivery.linkId, tenantId: delivery.tenantId, deletedAt: null })
  if (!link || link.status !== 'active') return finalize(em, lease, 'skipped', { lastError: 'link_not_active' })

  const credentials = await loadCredentials(resolve, resolveCredentialScope(delivery.tenantId, delivery.organizationId))
  if (!credentials) return finalize(em, lease, 'failed', { lastError: 'credentials_unavailable' })

  const notification = await loadNotification(em, delivery)
  if (!notification) return finalize(em, lease, 'skipped', { lastError: 'notification_not_found' })

  const card = buildAdaptiveCard({
    title: notification.title,
    body: notification.body,
    linkHref: resolveAbsoluteHref(notification.linkHref, credentials.publicBaseUrl),
  })
  const activity = {
    type: 'message',
    summary: notification.title.slice(0, 200),
    attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', content: card }],
  }

  try {
    const result = await send({
      credentials: {
        appId: credentials.appId,
        clientSecret: credentials.clientSecret,
        entraTenantId: credentials.entraTenantId,
      },
      scope: { tenantId: delivery.tenantId, organizationId: delivery.organizationId },
      serviceUrl: link.serviceUrl,
      conversationId: link.conversationId,
      activity,
    })
    return finalize(em, lease, 'sent', { sentAt: new Date(), activityId: result.activityId, lastError: null })
  } catch (error) {
    const connectorError = error instanceof ConnectorError ? error : null
    const reason = trimError(connectorError ? connectorError.message : '[internal] Teams send failed unexpectedly')
    const category = connectorError?.category ?? 'retryable'

    if (category === 'blocked') {
      await em.nativeUpdate(
        TeamsUserLink,
        { id: link.id, tenantId: delivery.tenantId, status: 'active' },
        { status: 'blocked', lastError: reason, updatedAt: new Date() },
      )
      return finalize(em, lease, 'failed', { lastError: reason })
    }
    if (category === 'permanent') return finalize(em, lease, 'failed', { lastError: reason })

    if (lease.attempts >= MAX_ATTEMPTS) return finalize(em, lease, 'expired', { lastError: reason })

    const delayMs = Math.max(connectorError?.retryAfterMs ?? 0, calculateBackoffDelayMs(lease.attempts))
    const held = await transition(em, lease, {
      status: 'pending',
      lastError: reason,
      nextRetryAt: new Date(Date.now() + delayMs),
    })
    if (!held) {
      logger.warn('Teams delivery lease lost before retry; abandoning', { deliveryId: lease.deliveryId })
      return { status: delivery.status, deliveryId: delivery.id }
    }
    try {
      await enqueue(job, delayMs)
    } catch {
      await em.nativeUpdate(
        TeamsNotificationDelivery,
        { id: lease.deliveryId, tenantId: lease.tenantId, status: 'pending', attempts: lease.attempts },
        { status: 'failed', lastError: 'retry_scheduling_failed', nextRetryAt: null, updatedAt: new Date() },
      )
      return { status: 'failed', deliveryId: delivery.id }
    }
    return { status: 'pending', deliveryId: delivery.id }
  }
}
