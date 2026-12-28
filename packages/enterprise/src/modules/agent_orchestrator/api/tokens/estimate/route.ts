import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { countTokens, TOKEN_ENCODING } from '@open-mercato/shared/lib/ai/token-count'
import { readEndpointRateLimitConfig } from '@open-mercato/shared/lib/ratelimit/config'
import { enforceIpRateLimit, rateLimitErrorSchema } from '@open-mercato/shared/lib/ratelimit/helpers'
import { readBoundedRequestBody, WebhookBodyTooLargeError } from '@open-mercato/shared/lib/webhooks'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['agent_orchestrator.agents.view'] },
}

// Guard against pathological payloads. Keeps synchronous estimation fast even
// under repeated worst-case inputs while covering realistic prompts and agent files.
const MAX_TEXT_LENGTH = 20_000
// Cap raw JSON bytes before JSON.parse() so multi-megabyte bodies cannot exhaust memory/CPU.
// 256 KiB comfortably fits any 20,000-char string (even 100% \uXXXX-escaped = 120 KiB + wrapper).
const MAX_REQUEST_BODY_BYTES = 256 * 1024

const TOKEN_ESTIMATE_RATE_LIMIT_DEFAULTS = {
  points: 30,
  duration: 60,
  keyPrefix: 'agent_orchestrator:token_estimate',
} as const

type HandlerContext = { auth?: AuthContext | null }

const requestSchema = z.object({ text: z.string().max(MAX_TEXT_LENGTH) })
const responseSchema = z.object({ tokens: z.number(), encoding: z.string() })
const errorSchema = z.object({ error: z.string() })

export async function POST(req: Request, ctx: HandlerContext = {}) {
  const auth = 'auth' in ctx ? (ctx.auth ?? null) : await getAuthFromRequest(req)
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const rawHomeTenantId = auth.actorTenantId !== undefined ? auth.actorTenantId : auth.tenantId
  const actorTenantId =
    typeof rawHomeTenantId === 'string' && rawHomeTenantId.trim().length > 0
      ? rawHomeTenantId.trim()
      : 'no-tenant'
  const actorKey = auth.sub?.trim() || auth.userId?.trim() || 'unknown'
  const rateLimited = await enforceIpRateLimit(
    req,
    readEndpointRateLimitConfig('AGENT_ORCH_TOKEN_ESTIMATE', TOKEN_ESTIMATE_RATE_LIMIT_DEFAULTS),
    {
      key: `${actorTenantId}:${actorKey}`,
      telemetryModule: 'agent_orchestrator',
      telemetryCode: 'agent_orchestrator.token_estimate_rate_limit_unavailable',
    },
  )
  if (rateLimited) return rateLimited

  let rawBody: string
  try {
    rawBody = await readBoundedRequestBody(req, { maxBytes: MAX_REQUEST_BODY_BYTES })
  } catch (error) {
    if (error instanceof WebhookBodyTooLargeError) {
      return NextResponse.json(
        { error: 'Text is too long to estimate' },
        { status: 413, headers: { connection: 'close' } },
      )
    }
    throw error
  }

  let body: unknown
  try {
    body = JSON.parse(rawBody)
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }
  const parsed = requestSchema.safeParse(body)
  if (!parsed.success) {
    const tooLong = parsed.error.issues.some((issue) => issue.code === 'too_big')
    return NextResponse.json(
      { error: tooLong ? 'Text is too long to estimate' : 'Expected { text: string }' },
      { status: tooLong ? 413 : 400 },
    )
  }

  return NextResponse.json({ tokens: countTokens(parsed.data.text), encoding: TOKEN_ENCODING })
}

export const openApi: OpenApiRouteDoc = {
  tag: 'Agent Orchestrator',
  summary: 'Estimate token count for text',
  methods: {
    POST: {
      summary: 'Count the o200k_base tokens of arbitrary text',
      description:
        'Returns the o200k_base token count of the supplied text (up to 20,000 characters / 256 KiB raw JSON body, rate-limited per user) using the same shared tokenizer that powers the per-file estimates on the Files tab. Gated by agent_orchestrator.agents.view.',
      requestBody: { schema: requestSchema },
      responses: [
        { status: 200, description: 'Token estimate', schema: responseSchema },
      ],
      errors: [
        { status: 400, description: 'Invalid body', schema: errorSchema },
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Missing agent_orchestrator.agents.view', schema: errorSchema },
        { status: 413, description: 'Payload or text too long', schema: errorSchema },
        { status: 429, description: 'Too many token estimate requests', schema: rateLimitErrorSchema },
      ],
    },
  },
}
