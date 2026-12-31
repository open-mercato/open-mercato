import {
  PublicRequestBodyTooLargeError,
  publicRequestBodyTooLargeErrorSchema,
  readPublicRequestText,
} from '@open-mercato/shared/lib/http/publicRequestBody'
import { NextResponse } from 'next/server'
import { API_KEY_VERIFICATION_THROTTLE_HEADER, ApiKeyVerificationRateLimitError } from '@open-mercato/shared/lib/auth/apiKeyVerificationRateLimit'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import { readEndpointRateLimitConfig } from '@open-mercato/shared/lib/ratelimit/config'
import { rateLimitErrorSchema } from '@open-mercato/shared/lib/ratelimit/helpers'
import {
  oauthTokenRequestSchema,
  oauthTokenResponseSchema,
} from '../../../data/validators'
import { enforcePublicEndpointRateLimit } from '../../../lib/guardrails/publicEndpointRateLimit'
import { issueAgentToken, type IssueAgentTokenResult } from '../../../lib/identity/agentTokenService'

/**
 * OAuth 2.0 client-credentials token endpoint (RFC 6749 §4.4) for EXTERNAL agents
 * (Wave 4 Phase 3). It is authenticated by the client credentials themselves — no
 * staff session — so it deliberately declares no `requireAuth`. The client_id is
 * an external agent principal id; org/tenant/scope are derived server-side from
 * the resolved principal + its active AgentDelegationGrant and are never read from
 * client input (a client cannot widen tenant or capability). On success it mints a
 * short-lived, revocable, audience-bound JWT. Invalid credentials / inactive grant
 * → a single minimal 401 (`invalid_client`), never revealing whether the client id
 * exists. No secret is ever echoed; credentials are never logged.
 *
 * Rate-limited per client IP BEFORE any credential work: each admitted request costs at most one bcrypt compare, so an unmetered
 * caller gets both a credential-guessing oracle and a CPU-amplification lever.
 */
export const metadata = {
  POST: { requireAuth: false, skipPlatformAuth: true },
}

const oauthErrorSchema = z.object({ error: z.string() })

const identityTokenRateLimitConfig = readEndpointRateLimitConfig('AGENT_ORCH_IDENTITY_TOKEN', {
  points: 10,
  duration: 60,
  blockDuration: 300,
  keyPrefix: 'agent_orchestrator:identity_token',
})

export async function POST(req: Request) {
  const container = await createRequestContainer()
  const rateLimited = await enforcePublicEndpointRateLimit(container, req, identityTokenRateLimitConfig)
  if (rateLimited) return rateLimited

  let body: unknown
  try {
    body = await readJsonSafe(await readPublicRequestText(req), {})
  } catch (error) {
    if (error instanceof PublicRequestBodyTooLargeError) return NextResponse.json({ error: 'payload_too_large' }, { status: 413 })
    throw error
  }
  const parsed = oauthTokenRequestSchema.safeParse(body)
  if (!parsed.success) {
    // RFC 6749 §5.2: malformed request → invalid_request (still no info leak).
    const isBadGrant = parsed.error.issues.some((issue) => issue.path[0] === 'grant_type')
    return NextResponse.json(
      { error: isBadGrant ? 'unsupported_grant_type' : 'invalid_request' },
      { status: 400 },
    )
  }

  let result: IssueAgentTokenResult | null
  try {
    result = await issueAgentToken(container, {
      clientId: parsed.data.client_id,
      clientSecret: parsed.data.client_secret,
      requestedScope: parsed.data.scope,
    })
  } catch (error) {
    if (!(error instanceof ApiKeyVerificationRateLimitError)) throw error
    return NextResponse.json(
      { error: 'temporarily_unavailable' },
      { status: 429, headers: { 'Retry-After': String(Math.ceil(error.retryAfterMs / 1000)), [API_KEY_VERIFICATION_THROTTLE_HEADER]: '1' } },
    )
  }

  if (!result) {
    // Minimal error — never reveal whether the client id exists.
    return NextResponse.json({ error: 'invalid_client' }, { status: 401 })
  }

  return NextResponse.json({
    access_token: result.accessToken,
    token_type: 'Bearer',
    expires_in: result.expiresInSeconds,
    scope: result.scope,
  })
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Agent Orchestrator',
  summary: 'External-agent OAuth client-credentials token',
  methods: {
    POST: {
      summary: 'Mint a scoped, revocable agent access token',
      description:
        'OAuth 2.0 client-credentials grant for external agents. Validates the client_id/client_secret against an external (oauth_client) AgentPrincipal with an active (non-revoked, non-expired) AgentDelegationGrant, then mints a short-lived audience-bound JWT scoped to the grant capability + the principal tenant/org (both server-derived, never widenable by the client). Invalid credentials or an inactive grant return a single minimal 401 with no info leak.',
      requestBody: {
        contentType: 'application/json',
        schema: oauthTokenRequestSchema,
        description: 'The client-credentials grant request (grant_type, client_id, client_secret, optional scope).',
      },
      responses: [
        { status: 200, description: 'The minted access token', schema: oauthTokenResponseSchema },
      ],
      errors: [
        { status: 400, description: 'Malformed request or unsupported grant_type', schema: oauthErrorSchema },
        { status: 401, description: 'Invalid client credentials or inactive grant', schema: oauthErrorSchema },
        { status: 413, description: 'Request body exceeds 1 MiB', schema: publicRequestBodyTooLargeErrorSchema },
        { status: 429, description: 'Client IP quota or bcrypt verification capacity exhausted', schema: rateLimitErrorSchema },
        { status: 503, description: 'Rate limiter unavailable — the request is refused rather than left uncounted', schema: rateLimitErrorSchema },
      ],
    },
  },
}
