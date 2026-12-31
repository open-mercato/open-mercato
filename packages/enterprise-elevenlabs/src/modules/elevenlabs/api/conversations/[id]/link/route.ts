import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { RATE_LIMIT_ERROR_FALLBACK, RATE_LIMIT_ERROR_KEY } from '@open-mercato/shared/lib/ratelimit/helpers'
import { ElevenLabsConversation } from '../../../../data/entities'
import { ELEVENLABS_RATE_LIMITS, enforceElevenLabsExplicitRateLimit } from '../../../../lib/rate-limit'
import { reissueLink, type ServiceResolver } from '../../../../lib/conversation-service'
import {
  handleElevenLabsRouteError,
  jsonError,
  readRouteParam,
  resolveElevenLabsRouteContext,
  type RouteParams,
} from '../../../../lib/route-context'
import { ELEVENLABS_OPENAPI_TAG, elevenLabsErrors } from '../../../openapi'

export const metadata = {
  POST: { requireAuth: true, requireFeatures: ['elevenlabs.conversations.start'] },
}

/**
 * Issues a fresh single-use accept link for a ringing `link` conversation (for example one a
 * workflow started) and invalidates the previous link. The token is returned once; only its hash is stored.
 */
export async function POST(req: Request, routeCtx: RouteParams) {
  const gate = await resolveElevenLabsRouteContext(req)
  if (!gate.ok) return gate.response
  const { ctx } = gate
  const limited = await enforceElevenLabsExplicitRateLimit(
    ctx.container as unknown as ServiceResolver,
    req,
    ELEVENLABS_RATE_LIMITS.conversationLinkPerUser,
    `${ctx.scope.tenantId}:${ctx.auth.sub}`,
    ctx.translate(RATE_LIMIT_ERROR_KEY, RATE_LIMIT_ERROR_FALLBACK),
    'elevenlabs.conversation_link_rate_limit_failed',
  )
  if (limited) return limited
  const id = await readRouteParam(routeCtx, 'id')
  if (!id || !z.uuid().safeParse(id).success) {
    return jsonError(400, 'invalid_id', ctx.translate('elevenlabs.errors.invalidConversationId', 'Invalid conversation id.'))
  }
  try {
    const conversation = await findOneWithDecryption(
      ctx.em.fork(),
      ElevenLabsConversation,
      { id, tenantId: ctx.scope.tenantId, organizationId: ctx.scope.organizationId },
      undefined,
      ctx.scope,
    )
    if (!conversation) {
      return jsonError(404, 'conversation_not_found', ctx.translate('elevenlabs.errors.conversationNotFound', 'Conversation not found.'))
    }
    const outcome = await reissueLink(ctx.container as unknown as ServiceResolver, conversation)
    if (!outcome.ok) {
      return outcome.code === 'not_link'
        ? jsonError(409, 'not_link_invitee', ctx.translate('elevenlabs.errors.notLinkInvitee', 'This conversation is not answered through a link.'))
        : jsonError(409, 'already_answered', ctx.translate('elevenlabs.errors.alreadyAnswered', 'This conversation was already answered or has ended.'))
    }
    return NextResponse.json({ ok: true, conversationId: conversation.id, linkToken: outcome.linkToken, expiresAt: outcome.expiresAt })
  } catch (error) {
    return handleElevenLabsRouteError(error, ctx.translate, 'conversation_link')
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: ELEVENLABS_OPENAPI_TAG,
  summary: 'Issue a new accept link for a voice conversation',
  methods: {
    POST: {
      summary: 'Rotate the single-use accept link of a ringing `link` conversation',
      responses: [
        {
          status: 200,
          description: 'New link token (valid until the ring deadline, single use)',
          schema: z.object({ ok: z.literal(true), conversationId: z.string().uuid(), linkToken: z.string(), expiresAt: z.string() }),
        },
      ],
      errors: elevenLabsErrors,
    },
  },
}
