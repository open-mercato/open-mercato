import { createHash } from 'node:crypto'
import { NextResponse } from 'next/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { isEncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { enforceIpRateLimit, RATE_LIMIT_ERROR_FALLBACK } from '@open-mercato/shared/lib/ratelimit/helpers'
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  isCredentialsEncryptionUnavailableError,
  type CredentialsService,
} from '../../../../integrations/lib/credentials-service'
import {
  acquireUntrustedAdmission,
  buildWebhookReferenceKey,
  buildWebhookVerificationFingerprint,
  chargeUnverifiedFailure,
  markEstablishedWebhookReference,
  rewardUntrustedAdmission,
  type UntrustedAdmissionScope,
} from '../../../../integrations/lib/untrusted-webhook-admission'
import { markShippingWebhookReferenceEstablished } from '../../../lib/webhook-reference'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { CarrierShipment } from '../../../data/entities'
import { getShippingAdapter } from '../../../lib/adapter-registry'
import { getShippingCarrierQueue } from '../../../lib/queue'
import { shippingCarriersTag } from '../../openapi'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { readBoundedRequestBody, WebhookBodyTooLargeError } from '@open-mercato/shared/lib/webhooks'

const logger = createLogger('shipping_carriers').child({ component: 'webhook' })

export const metadata = {
  path: '/shipping-carriers/webhook/[provider]',
  POST: { requireAuth: false },
}

const WEBHOOK_VERIFICATION_FAILED = 'Webhook verification failed'
const WEBHOOK_CREDENTIALS_UNAVAILABLE = 'Webhook credentials temporarily unavailable'
const WEBHOOK_KEY_OUTAGE_RETRY_AFTER_SECONDS = '30'
const MAX_WEBHOOK_CANDIDATES = 10

const shippingCarrierWebhookRateLimitConfig = {
  points: 60,
  duration: 60,
  keyPrefix: 'shipping_carriers:webhook',
}

const shippingCarrierUnverifiedWebhookRateLimitConfig = {
  points: 60,
  duration: 60,
  keyPrefix: 'shipping_carriers:webhook:unverified',
}

const shippingCarrierUntrustedAdmissionRateLimitConfig = {
  points: 10,
  duration: 10,
  keyPrefix: 'shipping_carriers:webhook:admission',
}

const shippingCarrierVerifiedWebhookRateLimitConfig = {
  points: 60,
  duration: 60,
  keyPrefix: 'shipping_carriers:webhook:verified',
}

function buildProviderUnverifiedScope(providerKey: string): UntrustedAdmissionScope {
  return {
    namespace: 'shipping_carriers',
    scopeKey: `${providerKey}:provider`,
    concurrencyKey: providerKey,
    unverifiedConfig: shippingCarrierUnverifiedWebhookRateLimitConfig,
    admissionConfig: shippingCarrierUntrustedAdmissionRateLimitConfig,
    telemetryModule: 'shipping_carriers',
    telemetryCode: 'shipping_carriers.webhook_rate_limit_failed',
  }
}

function buildWebhookReferenceAdmissionScope(
  providerKey: string,
  carrierShipmentId: string,
  providerUnverifiedScope: UntrustedAdmissionScope,
): UntrustedAdmissionScope {
  return {
    namespace: 'shipping_carriers',
    scopeKey: buildWebhookReferenceKey(providerKey, [carrierShipmentId]),
    concurrencyKey: providerKey,
    unverifiedConfig: shippingCarrierUnverifiedWebhookRateLimitConfig,
    admissionConfig: shippingCarrierUntrustedAdmissionRateLimitConfig,
    telemetryModule: 'shipping_carriers',
    telemetryCode: 'shipping_carriers.webhook_rate_limit_failed',
    maxConcurrentPerScope: 2,
    maxConcurrentPerGroup: 8,
    maxConcurrentUnderPressure: 1,
    maxConcurrentUnderPressurePerGroup: 2,
    maxConcurrentUnrecognizedPerGroup: 2,
    promoteAfterFailures: 3,
    sharedNegativeScope: providerUnverifiedScope,
  }
}

function readCarrierShipmentId(payload: Record<string, unknown> | null): string | null {
  if (!payload) return null
  const shipmentId = payload.shipmentId
  if (typeof shipmentId === 'string' && shipmentId.trim().length > 0) return shipmentId.trim()
  const data = payload.data
  if (data && typeof data === 'object') {
    const nested = (data as Record<string, unknown>).shipmentId
    if (typeof nested === 'string' && nested.trim().length > 0) return nested.trim()
  }
  return null
}

export async function POST(req: Request, { params }: { params: Promise<{ provider: string }> | { provider: string } }) {
  const resolvedParams = await params
  const providerKey = resolvedParams.provider
  const adapter = getShippingAdapter(providerKey)
  if (!adapter) {
    return NextResponse.json({ error: `No shipping adapter for provider: ${providerKey}` }, { status: 404 })
  }

  const container = await createRequestContainer()
  const rateLimitResponse = await checkProviderWebhookRateLimit(container, req, providerKey)
  if (rateLimitResponse) return rateLimitResponse

  let rawBody: string
  try {
    rawBody = await readBoundedRequestBody(req)
  } catch (error) {
    if (error instanceof WebhookBodyTooLargeError) {
      return NextResponse.json({ error: 'Webhook payload too large' }, { status: 413 })
    }
    throw error
  }
  const headers: Record<string, string> = {}
  req.headers.forEach((value, key) => {
    headers[key] = value
  })
  const requestFingerprint = buildWebhookVerificationFingerprint(providerKey, rawBody, headers)
  const providerUnverifiedScope = buildProviderUnverifiedScope(providerKey)

  const em = container.resolve('em') as EntityManager
  const integrationCredentialsService = container.resolve('integrationCredentialsService') as CredentialsService
  const queue = getShippingCarrierQueue('shipping-carriers-webhook')
  const payload = await readJsonSafe<Record<string, unknown>>(rawBody)
  const carrierShipmentId = (payload ? adapter.extractWebhookShipmentId?.(payload) : null) || readCarrierShipmentId(payload)

  if (!carrierShipmentId) {
    logger.warn('Webhook verification failed', { providerKey, reason: 'missing_shipment_id' })
    const unverifiedRateLimitResponse = await chargeUnverifiedFailure(
      container,
      req,
      providerUnverifiedScope,
      requestFingerprint,
    )
    if (unverifiedRateLimitResponse) return unverifiedRateLimitResponse
    return NextResponse.json({ error: WEBHOOK_VERIFICATION_FAILED }, { status: 401 })
  }

  const referenceAdmissionScope = buildWebhookReferenceAdmissionScope(
    providerKey,
    carrierShipmentId,
    providerUnverifiedScope,
  )
  const admission = await acquireUntrustedAdmission(
    container,
    req,
    referenceAdmissionScope,
    requestFingerprint,
  )
  if (!admission.allowed) return admission.response

  let match: {
    shipment: CarrierShipment
    scope: { organizationId: string; tenantId: string }
    event: Awaited<ReturnType<typeof adapter.verifyWebhook>>
  }
  let shouldChargeUnverified = false
  try {
    // The webhook endpoint is unauthenticated. Tenant/organization scope MUST come from a
    // CarrierShipment whose per-tenant credentials successfully verify the inbound
    // signature — NEVER from attacker-controlled payload metadata or an unsigned retry.
    // If no candidate shipment can be located by the provider-reported carrierShipmentId,
    // or no candidate's credentials can verify the signature, we fail closed with 401.
    // This mirrors the fix landed for payment_gateways in PR #1311.
    const candidates = await findWithDecryption(
      em,
      CarrierShipment,
      {
        providerKey,
        carrierShipmentId,
        deletedAt: null,
      },
      { limit: MAX_WEBHOOK_CANDIDATES + 1, orderBy: { createdAt: 'desc' } },
    )

    if (candidates.length > MAX_WEBHOOK_CANDIDATES) {
      shouldChargeUnverified = true
      throw new Error('[internal] Webhook verification failed: candidate limit exceeded')
    }

    const verifiedMatches: Array<{
      shipment: CarrierShipment
      scope: { organizationId: string; tenantId: string }
      event: Awaited<ReturnType<typeof adapter.verifyWebhook>>
    }> = []
    let lastVerificationError: unknown = null
    let skippedForMissingKey = false

    for (const candidate of candidates) {
      const candidateScope = { organizationId: candidate.organizationId, tenantId: candidate.tenantId }
      let credentials: Record<string, unknown>
      try {
        credentials = await integrationCredentialsService.resolve(`carrier_${providerKey}`, candidateScope) ?? {}
      } catch (error: unknown) {
        const credentialsError = isCredentialsEncryptionUnavailableError(error)
        if (!credentialsError && !isEncryptionUnavailableError(error)) throw error
        const reason = credentialsError ? error.reason : 'no-dek'
        logger.warn('Webhook candidate skipped: its carrier credentials cannot be opened', {
          providerKey,
          tenantId: candidate.tenantId,
          organizationId: candidate.organizationId,
          reason,
        })
        getTelemetryRuntime()?.reportError(error, {
          module: 'shipping_carriers',
          code: 'shipping_carriers.webhook_credentials_unavailable',
          attributes: { providerKey, tenantId: candidate.tenantId, reason },
        })
        lastVerificationError = error
        if (reason === 'no-dek') skippedForMissingKey = true
        continue
      }
      try {
        const event = await adapter.verifyWebhook({ rawBody, headers, credentials })
        verifiedMatches.push({ shipment: candidate, scope: candidateScope, event })
      } catch (error: unknown) {
        lastVerificationError = error
      }
    }

    if (verifiedMatches.length > 1) {
      shouldChargeUnverified = true
      throw new Error('[internal] Webhook verification failed: multiple matching shipments')
    }

    const [verified] = verifiedMatches
    if (!verified && skippedForMissingKey) {
      return NextResponse.json(
        { error: WEBHOOK_CREDENTIALS_UNAVAILABLE },
        { status: 503, headers: { 'Retry-After': WEBHOOK_KEY_OUTAGE_RETRY_AFTER_SECONDS } },
      )
    }
    if (!verified) {
      shouldChargeUnverified = true
      throw lastVerificationError ?? new Error('Webhook verification failed: no matching shipment')
    }
    match = verified
  } catch (error: unknown) {
    logger.warn('Webhook verification failed', { providerKey, err: error })
    if (shouldChargeUnverified) {
      const refRateLimitResponse = await chargeUnverifiedFailure(
        container,
        req,
        referenceAdmissionScope,
        requestFingerprint,
      )
      const providerRateLimitResponse = await chargeUnverifiedFailure(
        container,
        req,
        providerUnverifiedScope,
        requestFingerprint,
      )
      const unverifiedRateLimitResponse = refRateLimitResponse ?? providerRateLimitResponse
      if (unverifiedRateLimitResponse) return unverifiedRateLimitResponse
    }
    return NextResponse.json({ error: WEBHOOK_VERIFICATION_FAILED }, { status: 401 })
  } finally {
    admission.release()
  }

  await markEstablishedWebhookReference('shipping_carriers', referenceAdmissionScope.scopeKey, {
    container,
    telemetryModule: 'shipping_carriers',
    telemetryCode: 'shipping_carriers.webhook_rate_limit_failed',
  })
  await markShippingWebhookReferenceEstablished(
    providerKey,
    match.shipment.carrierShipmentId ?? carrierShipmentId,
    { container },
  )
  await rewardUntrustedAdmission(container, referenceAdmissionScope, admission)

  try {
    const verifiedRateLimitResponse = await checkVerifiedWebhookRateLimit(
      container,
      req,
      providerKey,
      match.scope,
      match.shipment.id,
    )
    if (verifiedRateLimitResponse) return verifiedRateLimitResponse

    await queue.enqueue({
      providerKey,
      event: match.event,
      shipmentId: match.shipment.id,
      scope: match.scope,
    })

    return NextResponse.json({ received: true, queued: true }, { status: 202 })
  } catch (error: unknown) {
    logger.warn('Webhook verification failed', { providerKey, err: error })
    return NextResponse.json({ error: WEBHOOK_VERIFICATION_FAILED }, { status: 401 })
  }
}

function buildVerifiedWebhookBucketKey(
  providerKey: string,
  scope: { organizationId: string; tenantId: string },
  shipmentId: string,
): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([scope.tenantId, scope.organizationId, shipmentId]))
    .digest('hex')
  return `${providerKey}:${digest}`
}

async function checkProviderWebhookRateLimit(
  container: { resolve: (name: string) => unknown },
  req: Request,
  providerKey: string,
): Promise<NextResponse | null> {
  return enforceIpRateLimit(req, shippingCarrierWebhookRateLimitConfig, {
    container,
    key: (clientIp) => (clientIp ? `${providerKey}:${clientIp}` : null),
    errorMessage: RATE_LIMIT_ERROR_FALLBACK,
    telemetryModule: 'shipping_carriers',
    telemetryCode: 'shipping_carriers.webhook_rate_limit_failed',
  })
}

async function checkVerifiedWebhookRateLimit(
  container: { resolve: (name: string) => unknown },
  req: Request,
  providerKey: string,
  scope: { organizationId: string; tenantId: string },
  shipmentId: string,
): Promise<NextResponse | null> {
  return enforceIpRateLimit(req, shippingCarrierVerifiedWebhookRateLimitConfig, {
    container,
    key: (clientIp) => (clientIp ? null : buildVerifiedWebhookBucketKey(providerKey, scope, shipmentId)),
    errorMessage: RATE_LIMIT_ERROR_FALLBACK,
    telemetryModule: 'shipping_carriers',
    telemetryCode: 'shipping_carriers.webhook_rate_limit_failed',
  })
}

export const openApi = {
  tags: [shippingCarriersTag],
  summary: 'Receive shipping carrier webhook',
  methods: {
    POST: {
      summary: 'Process inbound carrier webhook',
      tags: [shippingCarriersTag],
      responses: [
        { status: 202, description: 'Webhook accepted for async processing' },
        { status: 401, description: 'Signature verification failed' },
        { status: 413, description: 'Webhook payload too large' },
        { status: 404, description: 'Unknown provider' },
        { status: 429, description: 'Too many webhook requests' },
        { status: 503, description: 'Carrier credentials temporarily unavailable; retry after the Retry-After delay' },
      ],
    },
  },
}
