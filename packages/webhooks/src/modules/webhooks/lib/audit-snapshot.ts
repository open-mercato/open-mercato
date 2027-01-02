import type { WebhookEntity } from '../data/entities'

/**
 * What the action log may hold about a webhook. Signing secrets, custom header values, the
 * destination and strategy settings need `webhooks.secrets`, so the log only says that they changed.
 */
export type WebhookAuditSnapshot = {
  id: string
  name: string
  description: string | null
  tenantId: string
  organizationId: string
  subscribedEvents: string[]
  httpMethod: string
  customHeaderNames: string[]
  deliveryStrategy: string
  isActive: boolean
  maxRetries: number
  timeoutMs: number
  rateLimitPerMinute: number
  autoDisableThreshold: number
  integrationId: string | null
}

const PROTECTED_FIELDS = ['url', 'customHeaders', 'strategyConfig'] as const

export type WebhookProtectedField = typeof PROTECTED_FIELDS[number]
export type WebhookProtectedState = Record<WebhookProtectedField, string>

export function buildWebhookAuditSnapshot(webhook: WebhookEntity): WebhookAuditSnapshot {
  return {
    id: webhook.id,
    name: webhook.name,
    description: webhook.description ?? null,
    tenantId: webhook.tenantId,
    organizationId: webhook.organizationId,
    subscribedEvents: webhook.subscribedEvents,
    httpMethod: webhook.httpMethod,
    customHeaderNames: Object.keys(webhook.customHeaders ?? {}).sort((left, right) => left.localeCompare(right)),
    deliveryStrategy: webhook.deliveryStrategy,
    isActive: webhook.isActive,
    maxRetries: webhook.maxRetries,
    timeoutMs: webhook.timeoutMs,
    rateLimitPerMinute: webhook.rateLimitPerMinute,
    autoDisableThreshold: webhook.autoDisableThreshold,
    integrationId: webhook.integrationId ?? null,
  }
}

export function readWebhookProtectedState(
  webhook: Pick<WebhookEntity, WebhookProtectedField>,
): WebhookProtectedState {
  return {
    url: webhook.url,
    customHeaders: JSON.stringify(webhook.customHeaders ?? null),
    strategyConfig: JSON.stringify(webhook.strategyConfig ?? null),
  }
}

export function listChangedProtectedFields(
  before: WebhookProtectedState,
  after: WebhookProtectedState,
): WebhookProtectedField[] {
  return PROTECTED_FIELDS.filter((field) => before[field] !== after[field])
}
