import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { checkRateLimit, getClientIp, RATE_LIMIT_ERROR_FALLBACK } from '@open-mercato/shared/lib/ratelimit/helpers'
import type { RateLimiterService } from '@open-mercato/shared/lib/ratelimit/service'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { readBoundedRequestBody, WebhookBodyTooLargeError } from '@open-mercato/shared/lib/webhooks'
import type { IntegrationScope } from '@open-mercato/shared/modules/integrations/types'
import { ELEVENLABS_INTEGRATION_ID } from '../../../../lib/constants'
import type { ElevenLabsCredentialsStore } from '../../../../lib/credentials'
import { isElevenLabsEnterpriseEnabled } from '../../../../lib/enterprise'
import { jsonError, readRouteParam, type RouteParams } from '../../../../lib/route-context'
import { POST_CALL_MAX_BODY_BYTES } from '../../../../lib/postCall/constants'
import { receivePostCallWebhook } from '../../../../lib/postCall/intake'
import { enqueuePostCallJob } from '../../../../lib/postCall/queue'
import { ELEVENLABS_SIGNATURE_HEADER } from '../../../../lib/postCall/signature'
import { ELEVENLABS_OPENAPI_TAG, errorResponseSchema } from '../../../openapi'

const logger = createLogger('elevenlabs').child({ component: 'post-call-webhook' })

/** Public: ElevenLabs calls it. Authenticity comes from the HMAC signature, never from a session. */
export const metadata = {
  POST: { requireAuth: false },
}

const ROUTE_KEY_PATTERN = /^[A-Za-z0-9_-]{16,64}$/

const rateLimitConfig = { points: 120, duration: 60, keyPrefix: 'elevenlabs:post-call' }

type IntegrationStateServiceLike = { isEnabled: (integrationId: string, scope: IntegrationScope) => Promise<boolean> }

export async function POST(req: Request, routeCtx: RouteParams) {
  const { translate } = await resolveTranslations()
  if (!isElevenLabsEnterpriseEnabled()) {
    return jsonError(404, 'enterprise_disabled', translate('elevenlabs.errors.enterpriseDisabled', 'ElevenLabs voice agents are not available.'))
  }
  const routeKey = await readRouteParam(routeCtx, 'credentialRouteKey')
  const unverified = () => jsonError(401, 'verification_failed', translate('elevenlabs.errors.webhookVerificationFailed', 'Webhook verification failed.'))
  if (!routeKey || !ROUTE_KEY_PATTERN.test(routeKey)) return unverified()

  const container = (await createRequestContainer()) as AwilixContainer
  const rateLimiter = tryResolve<RateLimiterService>(container, 'rateLimiterService')
  if (rateLimiter) {
    const limited = await checkRateLimit(
      rateLimiter,
      rateLimitConfig,
      `${routeKey}:${getClientIp(req, rateLimiter.trustProxyDepth) ?? 'unknown'}`,
      RATE_LIMIT_ERROR_FALLBACK,
    )
    if (limited) return limited
  }

  let rawBody: string
  try {
    rawBody = await readBoundedRequestBody(req, { maxBytes: POST_CALL_MAX_BODY_BYTES })
  } catch (error) {
    if (error instanceof WebhookBodyTooLargeError) {
      return jsonError(413, 'payload_too_large', translate('elevenlabs.errors.webhookTooLarge', 'Webhook payload too large.'))
    }
    throw error
  }

  try {
    const stateService = container.resolve('integrationStateService') as IntegrationStateServiceLike
    const outcome = await receivePostCallWebhook(
      {
        em: (container.resolve('em') as EntityManager).fork(),
        credentialsService: container.resolve('integrationCredentialsService') as ElevenLabsCredentialsStore,
        isIntegrationEnabled: (scope) => stateService.isEnabled(ELEVENLABS_INTEGRATION_ID, scope),
        enqueue: enqueuePostCallJob,
      },
      { routeKey, rawBody, signatureHeader: req.headers.get(ELEVENLABS_SIGNATURE_HEADER) },
    )
    switch (outcome.kind) {
      case 'accepted':
        return NextResponse.json({ ok: true, status: 'accepted' })
      case 'duplicate':
        return NextResponse.json({ ok: true, status: 'duplicate' })
      case 'ignored':
        logger.info('post-call webhook ignored', { reason: outcome.reason })
        return NextResponse.json({ ok: true, status: 'ignored' })
      case 'invalid_payload':
        return jsonError(400, 'invalid_payload', translate('elevenlabs.errors.webhookInvalidPayload', 'Invalid webhook payload.'))
      case 'unverified':
        logger.warn('post-call webhook rejected', { reason: outcome.reason })
        return unverified()
    }
  } catch (error) {
    logger.error('post-call webhook failed', { err: error })
    getTelemetryRuntime()?.reportError(error, { module: 'elevenlabs', code: 'elevenlabs.post_call_webhook_failed' })
    return jsonError(500, 'internal_error', translate('elevenlabs.errors.internal', 'Something went wrong. Try again.'))
  }
}

const okSchema = z.object({ ok: z.literal(true), status: z.enum(['accepted', 'duplicate', 'ignored']) })

export const openApi: OpenApiRouteDoc = {
  tag: ELEVENLABS_OPENAPI_TAG,
  summary: 'ElevenLabs post-call webhook',
  methods: {
    POST: {
      summary: 'Receive an ElevenLabs post-call webhook',
      description:
        'Verifies `ElevenLabs-Signature` (HMAC-SHA256 of `<t>.<raw body>`, 30 min window, current or previous secret) for the credential set of the stored conversation, records a receipt (dedupe on conversation + event type) and enqueues `elevenlabs-post-call`. Handles `post_call_transcription` and `call_initiation_failure`; other events and unknown conversations are acknowledged and ignored.',
      responses: [{ status: 200, description: 'Accepted, duplicate or ignored', schema: okSchema }],
      errors: [
        { status: 400, description: 'Body is not a post-call event', schema: errorResponseSchema },
        { status: 401, description: 'Signature, timestamp or route key did not verify', schema: errorResponseSchema },
        { status: 404, description: 'Enterprise modules disabled', schema: errorResponseSchema },
        { status: 413, description: 'Body larger than 10 MB', schema: errorResponseSchema },
        { status: 429, description: 'Too many requests', schema: errorResponseSchema },
      ],
    },
  },
}
