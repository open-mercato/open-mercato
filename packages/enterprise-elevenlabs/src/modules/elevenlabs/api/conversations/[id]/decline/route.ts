import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { resolveInviteeRoute } from '../../../../lib/invitee-route'
import { declineConversation, markMissed } from '../../../../lib/conversation-service'
import { handleElevenLabsRouteError, jsonError, type RouteParams } from '../../../../lib/route-context'
import { conversationInviteeErrors, conversationInviteeRequestSchema, ELEVENLABS_OPENAPI_TAG } from '../../../openapi'

export const metadata = {
  POST: { requireAuth: false },
}

/**
 * The invitee declines: the conversation becomes `declined` and the AO run completes with outcome
 * `declined`. The decline itself is what the user asked for, so it answers 200 once the conversation is
 * `declined` even when the AO settlement failed transiently: that settlement is retried by the
 * `elevenlabs-run-settlement` queue (and by a repeated decline), never left parked.
 */
export async function POST(req: Request, routeCtx: RouteParams) {
  const gate = await resolveInviteeRoute(req, routeCtx)
  if (!gate.ok) return gate.response
  const { container, conversation, translate } = gate.ctx
  try {
    if (conversation.status === 'requested' && conversation.deadlineAt.getTime() <= Date.now()) {
      await markMissed(container, conversation)
      return jsonError(409, 'conversation_missed', translate('elevenlabs.errors.conversationMissed', 'The call was not answered in time.'))
    }
    const outcome = await declineConversation(container, conversation)
    if (!outcome.ok) {
      return jsonError(409, 'already_answered', translate('elevenlabs.errors.alreadyAnswered', 'This conversation was already answered or has ended.'))
    }
    return NextResponse.json({ ok: true, conversationId: conversation.id, status: 'declined' })
  } catch (error) {
    return handleElevenLabsRouteError(error, translate, 'conversation_decline')
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: ELEVENLABS_OPENAPI_TAG,
  summary: 'Decline an ElevenLabs voice conversation',
  methods: {
    POST: {
      summary: 'Decline a ringing conversation; the agent run completes with outcome `declined`',
      requestBody: { contentType: 'application/json', schema: conversationInviteeRequestSchema },
      responses: [
        {
          status: 200,
          description: 'Conversation declined (repeated calls are idempotent)',
          schema: z.object({ ok: z.literal(true), conversationId: z.string().uuid(), status: z.literal('declined') }),
        },
      ],
      errors: conversationInviteeErrors,
    },
  },
}
