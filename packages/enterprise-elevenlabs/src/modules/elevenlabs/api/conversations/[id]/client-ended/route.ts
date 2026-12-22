import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { resolveInviteeRoute } from '../../../../lib/invitee-route'
import { reportClientEnded } from '../../../../lib/conversation-service'
import { handleElevenLabsRouteError, jsonError, type RouteParams } from '../../../../lib/route-context'
import { conversationInviteeErrors, conversationInviteeRequestSchema, ELEVENLABS_OPENAPI_TAG } from '../../../openapi'

export const metadata = {
  POST: { requireAuth: false },
}

/**
 * Fast path from the browser when the call ends. Moves the conversation to `ending` and schedules
 * the post-call fallback fetch; it never settles the outcome (the post-call webhook does).
 */
export async function POST(req: Request, routeCtx: RouteParams) {
  const gate = await resolveInviteeRoute(req, routeCtx)
  if (!gate.ok) return gate.response
  const { container, conversation, translate } = gate.ctx
  try {
    if (['completed', 'failed', 'expired'].includes(conversation.status)) {
      return NextResponse.json({ ok: true, conversationId: conversation.id, status: conversation.status })
    }
    const outcome = await reportClientEnded(container, conversation)
    if (!outcome.ok) {
      return jsonError(409, 'not_in_progress', translate('elevenlabs.errors.notInProgress', 'This conversation is not in progress.'))
    }
    return NextResponse.json({ ok: true, conversationId: conversation.id, status: outcome.status })
  } catch (error) {
    return handleElevenLabsRouteError(error, translate, 'conversation_client_ended')
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: ELEVENLABS_OPENAPI_TAG,
  summary: 'Report that the browser call ended',
  methods: {
    POST: {
      summary: 'Move an answered conversation to `ending` and schedule the post-call fallback fetch',
      requestBody: { contentType: 'application/json', schema: conversationInviteeRequestSchema },
      responses: [
        {
          status: 200,
          description: 'Conversation is ending (or already settled)',
          schema: z.object({
            ok: z.literal(true),
            conversationId: z.string().uuid(),
            status: z.enum(['ending', 'completed', 'failed', 'expired']),
          }),
        },
      ],
      errors: conversationInviteeErrors,
    },
  },
}
