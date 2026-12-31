import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { readBoundedRequestBody } from '@open-mercato/shared/lib/webhooks'
import { RATE_LIMIT_ERROR_FALLBACK, type RateLimiterContainer } from '@open-mercato/shared/lib/ratelimit/helpers'
import {
  acquireUntrustedAdmission,
  buildPublicRequestFingerprint,
  chargeUnverifiedFailure,
  rewardUntrustedAdmission,
} from '@open-mercato/core/modules/integrations/lib/untrusted-webhook-admission'
import { ELEVENLABS_TOOL_SECRET_HEADER } from '../../../../../lib/constants'
import { isElevenLabsEnterpriseEnabled } from '../../../../../lib/enterprise'
import type { ServiceResolver } from '../../../../../lib/conversation-service'
import { handleToolCall, isValidToolRouteKey } from '../../../../../lib/tool-route'
import {
  buildElevenLabsScopedBucketKey,
  ELEVENLABS_RATE_LIMITS,
  ELEVENLABS_TOOL_ADMISSION_SCOPE,
  enforceElevenLabsExplicitRateLimit,
  enforceElevenLabsTrustedIpRateLimit,
  enforceElevenLabsVerifiedRateLimit,
  hasTrustedElevenLabsClientIp,
} from '../../../../../lib/rate-limit'
import { readRouteParam, type RouteParams } from '../../../../../lib/route-context'
import { ELEVENLABS_OPENAPI_TAG, toolRouteResponseSchema } from '../../../../openapi'

const logger = createLogger('elevenlabs').child({ component: 'tool-route' })
const MAX_TOOL_BODY_BYTES = 64 * 1024

/**
 * Server-tool endpoint called by ElevenLabs during a live conversation. Public by design: there is
 * no OM session. Authentication is the unguessable binding route key plus the tool secret header,
 * verified before the body is read; the conversation must be in progress. Per-IP and per-route-key
 * ceilings apply before the binding lookup when a trusted client IP is available; at
 * `trustProxyDepth=0`, failed attempts charge the unverified bucket behind untrusted admission and
 * verified calls charge a hashed per-binding bucket only after secret verification succeeds.
 */
export const metadata = {
  POST: { requireAuth: false },
}

export async function POST(req: Request, routeCtx: RouteParams) {
  if (!isElevenLabsEnterpriseEnabled()) {
    return NextResponse.json({ ok: false, error: 'unavailable' }, { status: 404 })
  }
  try {
    const container = (await createRequestContainer()) as unknown as ServiceResolver
    const rateLimitContainer = container as unknown as RateLimiterContainer
    const routeKey = await readRouteParam(routeCtx, 'routeKey')
    const presentedSecret = req.headers.get(ELEVENLABS_TOOL_SECRET_HEADER)

    if (hasTrustedElevenLabsClientIp(container, req)) {
      const ipLimited = await enforceElevenLabsTrustedIpRateLimit(
        container,
        req,
        ELEVENLABS_RATE_LIMITS.toolPerIp,
        RATE_LIMIT_ERROR_FALLBACK,
        'elevenlabs.tool_rate_limit_failed',
      )
      if (ipLimited) return ipLimited
      if (routeKey) {
        const routeLimited = await enforceElevenLabsExplicitRateLimit(
          container,
          req,
          ELEVENLABS_RATE_LIMITS.toolPerRouteKey,
          routeKey.slice(0, 64),
          RATE_LIMIT_ERROR_FALLBACK,
          'elevenlabs.tool_rate_limit_failed',
        )
        if (routeLimited) return routeLimited
      }
      const outcome = await handleToolCall({
        container,
        routeKey,
        toolName: await readRouteParam(routeCtx, 'toolName'),
        presentedSecret,
        readBody: async () => JSON.parse(await readBoundedRequestBody(req, { maxBytes: MAX_TOOL_BODY_BYTES })) as unknown,
      })
      return outcome.status === 429
        ? outcome.response
        : NextResponse.json(outcome.body, { status: outcome.status })
    }

    if (!isValidToolRouteKey(routeKey) || !presentedSecret) {
      const unverifiedLimited = await chargeUnverifiedFailure(
        rateLimitContainer,
        req,
        ELEVENLABS_TOOL_ADMISSION_SCOPE,
        null,
      )
      if (unverifiedLimited) return unverifiedLimited
      return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
    }

    const requestFingerprint = buildPublicRequestFingerprint('elevenlabs:tool', [routeKey!, presentedSecret])
    const admission = await acquireUntrustedAdmission(
      rateLimitContainer,
      req,
      ELEVENLABS_TOOL_ADMISSION_SCOPE,
      requestFingerprint,
    )
    if (!admission.allowed) return admission.response

    let outcome: Awaited<ReturnType<typeof handleToolCall>>
    try {
      outcome = await handleToolCall({
        container,
        routeKey,
        toolName: await readRouteParam(routeCtx, 'toolName'),
        presentedSecret,
        readBody: async () => JSON.parse(await readBoundedRequestBody(req, { maxBytes: MAX_TOOL_BODY_BYTES })) as unknown,
        onAuthenticated: async (binding) => {
          admission.release()
          await rewardUntrustedAdmission(rateLimitContainer, ELEVENLABS_TOOL_ADMISSION_SCOPE, admission)
          return enforceElevenLabsVerifiedRateLimit(
            container,
            req,
            ELEVENLABS_RATE_LIMITS.toolPerRouteKey,
            buildElevenLabsScopedBucketKey([binding.tenantId, binding.organizationId, binding.id]),
            RATE_LIMIT_ERROR_FALLBACK,
            'elevenlabs.tool_rate_limit_failed',
          )
        },
      })
    } finally {
      admission.release()
    }

    if (outcome.status === 429) return outcome.response
    if (outcome.status === 401) {
      const unverifiedLimited = await chargeUnverifiedFailure(
        rateLimitContainer,
        req,
        ELEVENLABS_TOOL_ADMISSION_SCOPE,
        requestFingerprint,
      )
      if (unverifiedLimited) return unverifiedLimited
    }
    return NextResponse.json(outcome.body, { status: outcome.status })
  } catch (error) {
    logger.error('server-tool route failed', { err: error })
    getTelemetryRuntime()?.reportError(error, { module: 'elevenlabs', code: 'elevenlabs.tool_route_failed' })
    return NextResponse.json({ ok: false, error: 'unavailable' }, { status: 200 })
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: ELEVENLABS_OPENAPI_TAG,
  summary: 'ElevenLabs server-tool execution',
  methods: {
    POST: {
      summary: 'Execute an allow-listed Open Mercato tool for a live ElevenLabs conversation',
      description:
        'Called by ElevenLabs, not by users. Requires the `X-OM-Tool-Secret` header (current tool secret, or the previous one during its rotation grace window). The body carries the server-set `conversation_id` plus the LLM-filled arguments. Always HTTP 200 with `{ ok, result }` or a safe error code, except 401 for a missing or wrong secret.',
      requestBody: {
        contentType: 'application/json',
        schema: z.object({ conversation_id: z.string() }).catchall(z.unknown()),
      },
      responses: [{ status: 200, description: 'Tool result or a safe refusal code', schema: toolRouteResponseSchema }],
      errors: [
        { status: 401, description: 'Unknown route key or wrong tool secret', schema: z.object({ ok: z.literal(false), error: z.literal('unauthorized') }) },
        { status: 429, description: 'Too many calls from this client IP or for this route key', schema: z.object({ error: z.string() }) },
      ],
    },
  },
}
