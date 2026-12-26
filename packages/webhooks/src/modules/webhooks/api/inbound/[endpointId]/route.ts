import { z } from 'zod'
import { createHash } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { parseNumberWithDefault } from '@open-mercato/shared/lib/number'
import { readEndpointRateLimitConfig } from '@open-mercato/shared/lib/ratelimit/config'
import { enforceIpRateLimit, getClientIp, RATE_LIMIT_ERROR_FALLBACK, RATE_LIMIT_ERROR_KEY } from '@open-mercato/shared/lib/ratelimit/helpers'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { isGuidShape } from '@open-mercato/shared/lib/crud/ids'
import {
  isWebhookTimestampWithinTolerance,
  readBoundedRequestBody,
  WEBHOOK_SIGNATURE_TOLERANCE_SECONDS,
  WebhookBodyTooLargeError,
  type InboundWebhookRequest,
} from '@open-mercato/shared/lib/webhooks'
import { getWebhookEndpointAdapter } from '../../../lib/adapter-registry'
import { getWebhookSource } from '../../../lib/inbound-registry'
import { receiveInboundWebhook } from '../../../lib/inbound-receipt'
import {
  isIntegrationIdEnabled,
  isWebhookIntegrationEnabled,
  WEBHOOK_INTEGRATION_DISABLED_MESSAGE,
} from '../../../lib/integration-state'
import { webhookCustomIntegrationId } from '../../../integration'
import { json } from '../../helpers'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { InboundEndpointConfigEntity } from '../../../data/entities'

type IntegrationCredentialsService = {
  resolve: (
    integrationId: string,
    scope: { organizationId: string; tenantId: string },
  ) => Promise<Record<string, unknown> | null>
}

const CONFIG_PAGE_SIZE = 50

async function* inboundCandidates(em: EntityManager, where: Record<string, unknown>) {
  let cursor: Pick<InboundEndpointConfigEntity, 'id' | 'createdAt'> | null = null
  for (;;) {
    const page: InboundEndpointConfigEntity[] = await findWithDecryption(
      em,
      InboundEndpointConfigEntity,
      cursor ? { ...where, $or: [
        { createdAt: { $gt: cursor.createdAt } },
        { createdAt: cursor.createdAt, id: { $gt: cursor.id } },
      ] } : where,
      { orderBy: { createdAt: 'ASC', id: 'ASC' }, limit: CONFIG_PAGE_SIZE, disableIdentityMap: true },
    )
    yield* page
    if (page.length < CONFIG_PAGE_SIZE) return
    cursor = page[page.length - 1]
  }
}

const logger = createLogger('webhooks').child({ component: 'inbound-webhook' })
let loggedMissingRateLimiter = false

function logMissingRateLimiterOnce(endpointId: string): void {
  if (loggedMissingRateLimiter) return
  loggedMissingRateLimiter = true
  logger.error('Rate limiter service is not registered — check RATE_LIMIT_* configuration; skipping inbound webhook rate limit check', {
    endpointId,
  })
}

/** @internal Reset the one-time absent rate-limiter diagnostic flag in unit tests. */
export function resetMissingRateLimiterDiagnostic(): void {
  loggedMissingRateLimiter = false
}

const CREDENTIALS_ENCRYPTION_UNAVAILABLE_CODE = 'CREDENTIALS_ENCRYPTION_UNAVAILABLE'

function isCredentialsEncryptionUnavailable(error: unknown): error is Error & { reason?: string } {
  return error instanceof Error
    && (error as Error & { code?: unknown }).code === CREDENTIALS_ENCRYPTION_UNAVAILABLE_CODE
}

function toStringCredentials(credentials: Record<string, unknown> | null): Record<string, string> {
  const result: Record<string, string> = {}
  if (!credentials) return result
  for (const [key, value] of Object.entries(credentials)) {
    if (typeof value === 'string' && value.trim().length > 0) result[key] = value
  }
  return result
}

export const metadata = {
  POST: { requireAuth: false },
}

interface RouteContext {
  params: Promise<{ endpointId: string }>
}

const inboundResponseSchema = z.object({
  ok: z.boolean(),
  duplicate: z.boolean().optional(),
})

const errorSchema = z.object({ error: z.string() })
const INBOUND_TIMESTAMP_TOLERANCE_ENV = 'OM_WEBHOOKS_INBOUND_TIMESTAMP_TOLERANCE_SECONDS'
const STALE_TIMESTAMP_ERROR = 'Webhook timestamp is outside the allowed replay window'
const sourceTimestampSchema = z.iso.datetime({ offset: true })

export async function POST(request: Request, context: RouteContext): Promise<Response> {
  const params = await context.params
  const source = getWebhookSource(params.endpointId)
  const adapter = source ? undefined : getWebhookEndpointAdapter(params.endpointId)
  const { translate } = await resolveTranslations()

  if (!source && !adapter) {
    return json({ error: 'Webhook endpoint not found' }, { status: 404 })
  }

  const container = await createRequestContainer()
  const em = (container.resolve('em') as EntityManager).fork()
  const rateLimitResponse = await enforceIpRateLimit(
    request,
    readEndpointRateLimitConfig('WEBHOOKS_INBOUND', {
      points: 60,
      duration: 60,
      keyPrefix: `webhooks:inbound:${params.endpointId}`,
    }),
    {
      container,
      errorMessage: translate(RATE_LIMIT_ERROR_KEY, RATE_LIMIT_ERROR_FALLBACK),
      key: (clientIp) => (clientIp ? `${params.endpointId}:ip:${clientIp}` : `${params.endpointId}:global`),
      telemetryModule: 'webhooks',
      telemetryCode: 'webhooks.inbound_rate_limit_failed',
      telemetryAttributes: { endpointId: params.endpointId },
      onMissingRateLimiter: () => logMissingRateLimiterOnce(params.endpointId),
      onError: (error) => {
        // Fail-open: signature verification, bounded bodies, and replay checks
        // remain enforced; letting a limiter failure return 5xx risks dropped
        // deliveries or disabled provider webhooks.
        logger.warn('Inbound webhook rate limit check failed; allowing request (fail-open)', {
          endpointId: params.endpointId,
          err: error,
        })
      },
      onTelemetryError: () => {
        logger.warn('Inbound webhook rate limit failure could not be reported', {
          endpointId: params.endpointId,
        })
      },
    },
  )
  if (rateLimitResponse) return rateLimitResponse

  let body: string
  try {
    body = await readBoundedRequestBody(request)
  } catch (error) {
    if (error instanceof WebhookBodyTooLargeError) {
      return json({ error: 'Webhook payload too large' }, { status: 413 })
    }
    throw error
  }
  const headers = Object.fromEntries(request.headers.entries())
  if (!source?.timestampExtractor && !isInboundWebhookTimestampFresh(headers)) {
    return json({ error: STALE_TIMESTAMP_ERROR }, { status: 400 })
  }

  if (source) {
    let parsedBody: Record<string, unknown> = {}
    try {
      const parsed = JSON.parse(body)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        parsedBody = parsed as Record<string, unknown>
      }
    } catch {
      parsedBody = {}
    }
    const inboundRequest: InboundWebhookRequest = { body, headers, parsedBody }

    const configWhere: Record<string, unknown> = { sourceKey: params.endpointId, isActive: true }
    if (source.scopeExtractor) {
      let extractedScope: { tenantId?: string; organizationId?: string } | undefined
      try {
        extractedScope = source.scopeExtractor(parsedBody, headers)
      } catch {
        return json({ error: translate('webhooks.errors.invalidPayload', 'Invalid webhook payload') }, { status: 400 })
      }
      if (extractedScope && typeof extractedScope === 'object') {
        const extractedTenantId = typeof extractedScope.tenantId === 'string' ? extractedScope.tenantId.trim() : ''
        const extractedOrganizationId = typeof extractedScope.organizationId === 'string' ? extractedScope.organizationId.trim() : ''
        if (extractedTenantId) {
          if (!isGuidShape(extractedTenantId)) {
            return json({ error: translate('webhooks.errors.signatureVerificationFailed', 'Signature verification failed') }, { status: 401 })
          }
          configWhere.tenantId = extractedTenantId
        }
        if (extractedOrganizationId) {
          if (!isGuidShape(extractedOrganizationId)) {
            return json({ error: translate('webhooks.errors.signatureVerificationFailed', 'Signature verification failed') }, { status: 401 })
          }
          configWhere.organizationId = extractedOrganizationId
        }
      }
    }

    const credentialsService = tryResolve<IntegrationCredentialsService>(container, 'integrationCredentialsService')
    if (!credentialsService) return json({ error: translate('webhooks.errors.signatureVerificationFailed', 'Signature verification failed') }, { status: 401 })

    const requiredCredentialKeys = (source.credentialFields ?? [])
      .filter((field) => field.required !== false)
      .map((field) => field.key)

    let verifiedScope: { organizationId: string; tenantId: string } | null = null
    let verifiedConfig: InboundEndpointConfigEntity | null = null
    let skippedForMissingKey = false
    for await (const config of inboundCandidates(em, configWhere)) {
      const scope = { organizationId: config.organizationId, tenantId: config.tenantId }
      let credentials: Record<string, unknown> | null = null
      try {
        credentials = await credentialsService.resolve(`webhook_source_${params.endpointId}`, scope)
      } catch (error) {
        if (!isCredentialsEncryptionUnavailable(error)) throw error
        logger.warn('Inbound webhook config skipped: its source credentials cannot be opened', {
          endpointId: params.endpointId,
          tenantId: config.tenantId,
          organizationId: config.organizationId,
          reason: error.reason,
        })
        getTelemetryRuntime()?.reportError(error, {
          module: 'webhooks',
          code: 'webhooks.inbound_credentials_unavailable',
          attributes: { endpointId: params.endpointId, tenantId: config.tenantId, reason: error.reason },
        })
        if (error.reason === 'no-dek') skippedForMissingKey = true
        continue
      }

      const stringCredentials = toStringCredentials(credentials)
      const hasRequiredCredentials = requiredCredentialKeys.length > 0
        ? requiredCredentialKeys.every((key) => typeof stringCredentials[key] === 'string' && stringCredentials[key].trim().length > 0)
        : Object.keys(stringCredentials).length > 0
      if (!hasRequiredCredentials) {
        continue
      }

      let valid = false
      try {
        valid = await source.verifier(inboundRequest, stringCredentials)
      } catch {
        valid = false
      }
      if (valid) {
        verifiedScope = scope
        verifiedConfig = config
        break
      }
    }

    if (!verifiedScope && skippedForMissingKey) {
      return json({ error: 'Webhook credentials temporarily unavailable' }, { status: 503, headers: { 'Retry-After': '30' } })
    }
    if (!verifiedScope) {
      return json({ error: translate('webhooks.errors.signatureVerificationFailed', 'Signature verification failed') }, { status: 401 })
    }

    const webhooksIntegrationEnabled = await isWebhookIntegrationEnabled(em, verifiedScope)
    if (!webhooksIntegrationEnabled) {
      return json({ error: WEBHOOK_INTEGRATION_DISABLED_MESSAGE }, { status: 503 })
    }

    const sourceIntegrationId = typeof verifiedConfig?.integrationId === 'string'
      ? verifiedConfig.integrationId.trim()
      : ''
    if (sourceIntegrationId && sourceIntegrationId !== webhookCustomIntegrationId) {
      const sourceIntegrationEnabled = await isIntegrationIdEnabled(em, sourceIntegrationId, verifiedScope)
      if (!sourceIntegrationEnabled) {
        return json({ error: WEBHOOK_INTEGRATION_DISABLED_MESSAGE }, { status: 503 })
      }
    }

    if (source.timestampExtractor) {
      let timestamp: unknown
      try {
        timestamp = source.timestampExtractor(parsedBody, headers)
      } catch {
        getTelemetryRuntime()?.reportError(new Error('[internal] Inbound webhook timestamp extractor failed'), {
          module: 'webhooks',
          code: 'webhooks.inbound_timestamp_extraction_failed',
          attributes: { endpointId: params.endpointId },
        })
        return json({ error: STALE_TIMESTAMP_ERROR }, { status: 400 })
      }
      const toleranceSeconds = source.toleranceSeconds ?? resolveInboundTimestampTolerance()
      if (!isSourceTimestampFresh(timestamp, toleranceSeconds)) {
        return json({ error: STALE_TIMESTAMP_ERROR }, { status: 400 })
      }
    }

    let eventType: string
    try {
      eventType = source.eventTypeExtractor(parsedBody, headers)
    } catch {
      return json({ error: translate('webhooks.errors.invalidPayload', 'Invalid webhook payload') }, { status: 400 })
    }
    if (typeof eventType !== 'string' || eventType.trim().length === 0) {
      return json({ error: translate('webhooks.errors.invalidPayload', 'Invalid webhook payload') }, { status: 400 })
    }

    let extractedMessageId: string | undefined
    if (source.messageIdExtractor) {
      try {
        extractedMessageId = source.messageIdExtractor(parsedBody, headers)
      } catch {
        return json({ error: translate('webhooks.errors.invalidPayload', 'Invalid webhook payload') }, { status: 400 })
      }
    }
    const messageId = extractedMessageId
      ?? resolveInboundReceiptMessageId({
        endpointId: params.endpointId,
        providerKey: params.endpointId,
        headers: source.timestampExtractor ? {} : headers,
        body,
      })

    const duplicate = await receiveInboundWebhook(em, {
      endpointId: params.endpointId,
      messageId,
      providerKey: params.endpointId,
      eventType,
      payload: parsedBody,
      headers,
      sourceKey: params.endpointId,
      tenantId: verifiedScope.tenantId,
      organizationId: verifiedScope.organizationId,
    })

    return json(duplicate ? { ok: true, duplicate: true } : { ok: true })
  }

  if (!adapter) {
    return json({ error: 'Webhook endpoint not found' }, { status: 404 })
  }
  let verified: Awaited<ReturnType<typeof adapter.verifyWebhook>>
  try {
    verified = await adapter.verifyWebhook({
      headers,
      body,
      method: request.method,
    })
  } catch {
    return json({ error: 'Verification failed' }, { status: 400 })
  }

  const hasTenantId = Boolean(verified.tenantId)
  const hasOrganizationId = Boolean(verified.organizationId)
  if (hasTenantId !== hasOrganizationId) {
    return json({ error: WEBHOOK_INTEGRATION_DISABLED_MESSAGE }, { status: 503 })
  }

  const integrationScope = hasTenantId && hasOrganizationId
    ? { tenantId: verified.tenantId as string, organizationId: verified.organizationId as string }
    : null

  if (integrationScope) {
    const integrationEnabled = await isWebhookIntegrationEnabled(em, integrationScope)
    if (!integrationEnabled) {
      return json({ error: WEBHOOK_INTEGRATION_DISABLED_MESSAGE }, { status: 503 })
    }
  } else if (!adapter.allowUnscopedInbound) {
    return json({ error: WEBHOOK_INTEGRATION_DISABLED_MESSAGE }, { status: 503 })
  }

  const messageId = resolveInboundReceiptMessageId({
    endpointId: params.endpointId,
    providerKey: adapter.providerKey,
    headers,
    body,
  })
  const duplicate = await receiveInboundWebhook(em, {
    endpointId: params.endpointId,
    messageId,
    providerKey: adapter.providerKey,
    eventType: verified.eventType,
    payload: verified.payload,
    headers,
    tenantId: verified.tenantId ?? null,
    organizationId: verified.organizationId ?? null,
  })

  return json(duplicate ? { ok: true, duplicate: true } : { ok: true })
}

export const openApi: OpenApiRouteDoc = {
  summary: 'Receive inbound webhook',
  description: 'Verifies, rate limits, deduplicates, and processes an inbound webhook using the registered endpoint adapter.',
  methods: {
    POST: {
      summary: 'Receive inbound webhook',
      description: 'The endpoint id resolves to a registered webhook source first (module-level handler dispatch), otherwise to a legacy adapter provider key.',
      pathParams: z.object({ endpointId: z.string().min(1) }),
      responses: [
        { status: 200, description: 'Inbound webhook accepted', schema: inboundResponseSchema },
        { status: 413, description: 'Webhook payload too large', schema: errorSchema },
      ],
      errors: [
        { status: 400, description: 'Verification failed or stale webhook timestamp', schema: errorSchema },
        { status: 401, description: 'Signature verification failed (source flow)', schema: errorSchema },
        { status: 404, description: 'Endpoint not found', schema: errorSchema },
        { status: 429, description: 'Rate limit exceeded', schema: errorSchema },
        {
          status: 503,
          description:
            'Webhook integration disabled (adapter or source flow), or the encryption key for the source credentials is temporarily unavailable and no other configuration verified the request (source flow); the key outage answer carries a Retry-After header and the same delivery should be retried',
          schema: errorSchema,
        },
      ],
    },
  },
}

function tryResolve<T>(container: { resolve: (name: string) => unknown }, name: string): T | null {
  try {
    return container.resolve(name) as T
  } catch {
    return null
  }
}

function isInboundWebhookTimestampFresh(headers: Record<string, string>): boolean {
  const timestamps = [
    headers['webhook-timestamp'],
    headers['svix-timestamp'],
  ].filter((timestamp): timestamp is string => typeof timestamp === 'string')

  if (timestamps.length === 0) {
    return true
  }

  const toleranceSeconds = resolveInboundTimestampTolerance()
  return timestamps.every((timestamp) => isWebhookTimestampWithinTolerance(timestamp.trim(), toleranceSeconds))
}

function resolveInboundTimestampTolerance(): number {
  return parseNumberWithDefault(
    process.env[INBOUND_TIMESTAMP_TOLERANCE_ENV],
    WEBHOOK_SIGNATURE_TOLERANCE_SECONDS,
    { integer: true, min: 0 },
  )
}

function isSourceTimestampFresh(timestamp: unknown, toleranceSeconds: number): boolean {
  if (!Number.isSafeInteger(toleranceSeconds) || toleranceSeconds < 0) return false

  let seconds: number
  if (typeof timestamp === 'number') {
    seconds = timestamp
  } else if (timestamp instanceof Date) {
    seconds = Math.floor(timestamp.getTime() / 1000)
  } else if (typeof timestamp === 'string') {
    const value = timestamp.trim()
    if (/^\d+$/.test(value)) {
      seconds = Number(value)
    } else {
      if (!sourceTimestampSchema.safeParse(value).success) return false
      seconds = Math.floor(Date.parse(value) / 1000)
    }
  } else {
    return false
  }

  return Number.isSafeInteger(seconds) && seconds >= 0
    && isWebhookTimestampWithinTolerance(String(seconds), toleranceSeconds)
}

type ResolveInboundReceiptMessageIdInput = {
  endpointId: string
  providerKey: string
  headers: Record<string, string>
  body: string
}

export function buildInboundRateLimitKey(endpointId: string, request: Request, trustProxyDepth: number): string {
  const clientIp = getClientIp(request, trustProxyDepth)
  return clientIp ? `${endpointId}:ip:${clientIp}` : `${endpointId}:global`
}

export function resolveInboundReceiptMessageId(
  input: ResolveInboundReceiptMessageIdInput
): string {
  const explicitMessageId = input.headers['webhook-id'] ?? input.headers['svix-id'] ?? null
  if (typeof explicitMessageId === 'string' && explicitMessageId.trim().length > 0) {
    return explicitMessageId.trim()
  }

  const timestamp =
    input.headers['webhook-timestamp'] ??
    input.headers['svix-timestamp'] ??
    null

  if (typeof timestamp === 'string' && timestamp.trim().length > 0) {
    const digest = createHash('sha256')
      .update(input.providerKey)
      .update(':')
      .update(input.endpointId)
      .update(':')
      .update(timestamp.trim())
      .update(':')
      .update(input.body)
      .digest('hex')

    return `derived:${timestamp.trim()}:${digest}`
  }

  const digest = createHash('sha256')
    .update(input.providerKey)
    .update(':')
    .update(input.endpointId)
    .update(':')
    .update(input.body)
    .digest('hex')

  return `derived:no-timestamp:${digest}`
}
