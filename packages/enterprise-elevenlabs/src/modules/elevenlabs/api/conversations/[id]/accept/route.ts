import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { resolveInviteeRoute } from '../../../../lib/invitee-route'
import { acceptConversation } from '../../../../lib/conversation-service'
import { handleElevenLabsRouteError, jsonError, type RouteParams } from '../../../../lib/route-context'
import { conversationInviteeErrors, conversationInviteeRequestSchema, ELEVENLABS_OPENAPI_TAG } from '../../../openapi'

export const metadata = {
  POST: { requireAuth: false },
}

/**
 * The invitee answers. Authorization is the bound invitee (user, API key or link token), checked in
 * `resolveInviteeRoute`; there is no session requirement because a link invitee has no OM account.
 */
export async function POST(req: Request, routeCtx: RouteParams) {
  const gate = await resolveInviteeRoute(req, routeCtx)
  if (!gate.ok) return gate.response
  const { container, em, conversation, translate } = gate.ctx
  try {
    const outcome = await acceptConversation({ container, em, conversation })
    if (!outcome.ok) {
      if (outcome.code === 'missed') {
        return jsonError(409, 'conversation_missed', translate('elevenlabs.errors.conversationMissed', 'The call was not answered in time.'))
      }
      if (outcome.code === 'binding_unavailable') {
        return jsonError(409, 'binding_unavailable', translate('elevenlabs.errors.bindingUnavailable', 'This voice agent binding is not active.'))
      }
      if (outcome.code === 'remote_conversation_missing') {
        return jsonError(502, 'remote_error', translate('elevenlabs.errors.remoteError', 'ElevenLabs request failed. Try again later.'))
      }
      return jsonError(409, 'already_answered', translate('elevenlabs.errors.alreadyAnswered', 'This conversation was already answered or has ended.'))
    }
    return NextResponse.json({
      ok: true,
      conversationId: conversation.id,
      conversationToken: outcome.conversationToken,
      remoteConversationId: outcome.remoteConversationId,
      dynamicVariables: outcome.dynamicVariables,
      expiresAt: outcome.expiresAt,
    })
  } catch (error) {
    return handleElevenLabsRouteError(error, translate, 'conversation_accept')
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: ELEVENLABS_OPENAPI_TAG,
  summary: 'Accept an ElevenLabs voice conversation',
  methods: {
    POST: {
      summary: 'Answer a ringing conversation and receive the ElevenLabs conversation token',
      description:
        'Only the invitee bound at start may call it: the bound user session, the bound API key, or the single-use link token (`X-OM-Conversation-Link` header or `token` in the body). The token is minted server-side; the response carries display variables only.',
      requestBody: { contentType: 'application/json', schema: conversationInviteeRequestSchema },
      responses: [
        {
          status: 200,
          description: 'Conversation answered',
          schema: z.object({
            ok: z.literal(true),
            conversationId: z.string().uuid(),
            conversationToken: z.string(),
            remoteConversationId: z.string(),
            dynamicVariables: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
            expiresAt: z.string(),
          }),
        },
      ],
      errors: conversationInviteeErrors,
    },
  },
}
