import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { RATE_LIMIT_ERROR_FALLBACK, RATE_LIMIT_ERROR_KEY, type RateLimiterContainer } from '@open-mercato/shared/lib/ratelimit/helpers'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { readBoundedRequestBody, WebhookBodyTooLargeError } from '@open-mercato/shared/lib/webhooks'
import type { IntegrationScope } from '@open-mercato/shared/modules/integrations/types'
import {
  acquireUntrustedAdmission,
  buildPublicRequestFingerprint,
  chargeUnverifiedFailure,
  rewardUntrustedAdmission,
} from '@open-mercato/core/modules/integrations/lib/untrusted-webhook-admission'
import { ELEVENLABS_INTEGRATION_ID } from '../../../../lib/constants'
import type { ElevenLabsCredentialsStore } from '../../../../lib/credentials'
import { isElevenLabsEnterpriseEnabled } from '../../../../lib/enterprise'
import { jsonError, readRouteParam, type RouteParams } from '../../../../lib/route-context'
import { POST_CALL_MAX_BODY_BYTES } from '../../../../lib/postCall/constants'
import { receivePostCallWebhook } from '../../../../lib/postCall/intake'
import { findPostCallRouteKey, POST_CALL_ROUTE_KEY_PATTERN } from '../../../../lib/postCall/route-key-registry'
import {
  buildElevenLabsScopedBucketKey,
  ELEVENLABS_POST_CALL_ADMISSION_SCOPE,
  ELEVENLABS_RATE_LIMITS,
  enforceElevenLabsExplicitRateLimit,
  enforceElevenLabsTrustedIpRateLimit,
  enforceElevenLabsVerifiedRateLimit,
} from '../../../../lib/rate-limit'
import type { ServiceResolver } from '../../../../lib/conversation-service'
import { enqueuePostCallJob } from '../../../../lib/postCall/queue'
import { ELEVENLABS_SIGNATURE_HEADER, isPostCallSignatureHeaderPlausible } from '../../../../lib/postCall/signature'
import { ELEVENLABS_OPENAPI_TAG, errorResponseSchema } from '../../../openapi'

const logger = createLogger('elevenlabs').child({ component: 'post-call-webhook' })

/** Public: ElevenLabs calls it. Authenticity comes from the HMAC signature, never from a session. */
export const metadata = {
  POST: { requireAuth: false },
}

type IntegrationStateServiceLike = { isEnabled: (integrationId: string, scope: IntegrationScope) => Promise<boolean> }

export async function POST(req: Request, routeCtx: RouteParams) {
  const { translate } = await resolveTranslations()
  if (!isElevenLabsEnterpriseEnabled()) {
    return jsonError(404, 'enterprise_disabled', translate('elevenlabs.errors.enterpriseDisabled', 'ElevenLabs voice agents are not available.'))
  }
  const routeKey = await readRouteParam(routeCtx, 'credentialRouteKey')
  const unverified = () => jsonError(401, 'verification_failed', translate('elevenlabs.errors.webhookVerificationFailed', 'Webhook verification failed.'))
  if (!routeKey || !POST_CALL_ROUTE_KEY_PATTERN.test(routeKey)) return unverified()

  const container = (await createRequestContainer()) as AwilixContainer
  const serviceResolver = container as unknown as ServiceResolver
  const rateLimitContainer = container as unknown as RateLimiterContainer
  const rateLimitMessage = translate(RATE_LIMIT_ERROR_KEY, RATE_LIMIT_ERROR_FALLBACK)
  const limited = await enforceElevenLabsTrustedIpRateLimit(
    serviceResolver,
    req,
    ELEVENLABS_RATE_LIMITS.postCallPerIp,
    rateLimitMessage,
    'elevenlabs.post_call_rate_limit_failed',
  )
  if (limited) return limited

  const signatureHeader = req.headers.get(ELEVENLABS_SIGNATURE_HEADER)
  if (!isPostCallSignatureHeaderPlausible(signatureHeader)) {
    logger.warn('post-call webhook rejected', { reason: 'invalid_signature_header' })
    const unverifiedLimited = await chargeUnverifiedFailure(
      rateLimitContainer,
      req,
      ELEVENLABS_POST_CALL_ADMISSION_SCOPE,
      null,
    )
    if (unverifiedLimited) return unverifiedLimited
    return unverified()
  }

  const requestFingerprint = buildPublicRequestFingerprint('elevenlabs:post-call', [
    routeKey,
    signatureHeader!.trim(),
  ])
  const admission = await acquireUntrustedAdmission(
    rateLimitContainer,
    req,
    ELEVENLABS_POST_CALL_ADMISSION_SCOPE,
    requestFingerprint,
  )
  if (!admission.allowed) return admission.response

  const failed = (error: unknown) => {
    logger.error('post-call webhook failed', { err: error })
    getTelemetryRuntime()?.reportError(error, { module: 'elevenlabs', code: 'elevenlabs.post_call_webhook_failed' })
    return jsonError(500, 'internal_error', translate('elevenlabs.errors.internal', 'Something went wrong. Try again.'))
  }

  let shouldChargeUnverified = false
  let response: Response | null = null
  try {
    let em: EntityManager
    let registration: Awaited<ReturnType<typeof findPostCallRouteKey>>
    try {
      // Forked EntityManager isolates unauthenticated webhook lookup and receipt writes.
      em = (container.resolve('em') as EntityManager).fork()
      registration = await findPostCallRouteKey(em, routeKey)
    } catch (error) {
      response = failed(error)
      return response
    }
    if (!registration) {
      logger.warn('post-call webhook rejected', { reason: 'unknown_route_key' })
      shouldChargeUnverified = true
    } else {
      let rawBody: string
      try {
        rawBody = await readBoundedRequestBody(req, { maxBytes: POST_CALL_MAX_BODY_BYTES })
      } catch (error) {
        if (error instanceof WebhookBodyTooLargeError) {
          response = jsonError(413, 'payload_too_large', translate('elevenlabs.errors.webhookTooLarge', 'Webhook payload too large.'))
          return response
        }
        response = failed(error)
        return response
      }

      try {
        const stateService = container.resolve('integrationStateService') as IntegrationStateServiceLike
        const outcome = await receivePostCallWebhook(
          {
            em,
            credentialsService: container.resolve('integrationCredentialsService') as ElevenLabsCredentialsStore,
            isIntegrationEnabled: (scope) => stateService.isEnabled(ELEVENLABS_INTEGRATION_ID, scope),
            enqueue: enqueuePostCallJob,
            onVerified: async (verifiedScope) => {
              admission.release()
              await rewardUntrustedAdmission(rateLimitContainer, ELEVENLABS_POST_CALL_ADMISSION_SCOPE, admission)
              const verifiedLimited = await enforceElevenLabsVerifiedRateLimit(
                serviceResolver,
                req,
                ELEVENLABS_RATE_LIMITS.postCallVerified,
                buildElevenLabsScopedBucketKey([verifiedScope.tenantId, verifiedScope.organizationId, routeKey]),
                rateLimitMessage,
                'elevenlabs.post_call_rate_limit_failed',
              )
              if (verifiedLimited) return verifiedLimited
              return enforceElevenLabsExplicitRateLimit(
                serviceResolver,
                req,
                ELEVENLABS_RATE_LIMITS.postCallGlobal,
                'all',
                rateLimitMessage,
                'elevenlabs.post_call_rate_limit_failed',
              )
            },
          },
          {
            routeKey,
            routeScope: { tenantId: registration.tenantId, organizationId: registration.organizationId },
            rawBody,
            signatureHeader,
          },
        )
        switch (outcome.kind) {
          case 'accepted':
            response = NextResponse.json({ ok: true, status: 'accepted' })
            break
          case 'duplicate':
            response = NextResponse.json({ ok: true, status: 'duplicate' })
            break
          case 'ignored':
            logger.info('post-call webhook ignored', { reason: outcome.reason })
            response = NextResponse.json({ ok: true, status: 'ignored' })
            break
          case 'invalid_payload':
            response = jsonError(400, 'invalid_payload', translate('elevenlabs.errors.webhookInvalidPayload', 'Invalid webhook payload.'))
            break
          case 'rate_limited':
            response = outcome.response
            break
          case 'unverified':
            logger.warn('post-call webhook rejected', { reason: outcome.reason })
            shouldChargeUnverified = true
            break
        }
      } catch (error) {
        response = failed(error)
      }
    }
  } finally {
    admission.release()
  }

  if (shouldChargeUnverified) {
    const unverifiedLimited = await chargeUnverifiedFailure(
      rateLimitContainer,
      req,
      ELEVENLABS_POST_CALL_ADMISSION_SCOPE,
      requestFingerprint,
    )
    if (unverifiedLimited) return unverifiedLimited
    return unverified()
  }

  return response ?? unverified()
}

const okSchema = z.object({ ok: z.literal(true), status: z.enum(['accepted', 'duplicate', 'ignored']) })

export const openApi: OpenApiRouteDoc = {
  tag: ELEVENLABS_OPENAPI_TAG,
  summary: 'ElevenLabs post-call webhook',
  methods: {
    POST: {
      summary: 'Receive an ElevenLabs post-call webhook',
      description:
        'Rejects an unknown route key (not in `elevenlabs_webhook_route_keys`) before reading the body. Verifies `ElevenLabs-Signature` (HMAC-SHA256 of `<t>.<raw body>`, 30 min window, current or previous secret) for the credential set registered for the route key and, when the stored conversation belongs to another credential set, for that one too; records a receipt (dedupe on conversation + event type) and enqueues `elevenlabs-post-call`. Handles `post_call_transcription` and `call_initiation_failure`; other events and unknown conversations are acknowledged and ignored only after the signature verified, otherwise they answer 401 like any verification failure.',
      responses: [{ status: 200, description: 'Accepted, duplicate or ignored', schema: okSchema }],
      errors: [
        { status: 400, description: 'Body is not a post-call event', schema: errorResponseSchema },
        { status: 401, description: 'Unknown route key, or signature, timestamp or route key did not verify', schema: errorResponseSchema },
        { status: 404, description: 'Enterprise modules disabled', schema: errorResponseSchema },
        { status: 413, description: 'Body larger than 4 MB', schema: errorResponseSchema },
        { status: 429, description: 'Too many requests', schema: errorResponseSchema },
      ],
    },
  },
}
