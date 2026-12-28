import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { conversationItemSchema, conversationReceiptSchema, loadConversationDetail } from '../../../lib/conversations/read'
import { handleElevenLabsRouteError, jsonError, readRouteParam, resolveElevenLabsRouteContext, type RouteParams } from '../../../lib/route-context'
import { ELEVENLABS_OPENAPI_TAG, elevenLabsErrors } from '../../openapi'

/**
 * Conversation detail: status, outcome, timestamps, post-call receipts and the ids of the AO run and the
 * phone call. The transcript (`phone_calls.transcript.view`) and the tool calls
 * (`agent_orchestrator.trace.view`) are read from their owning modules.
 */
export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['elevenlabs.conversations.view'] },
}

export async function GET(req: Request, routeCtx: RouteParams) {
  const gate = await resolveElevenLabsRouteContext(req)
  if (!gate.ok) return gate.response
  const { ctx } = gate
  const id = await readRouteParam(routeCtx, 'id')
  const notFound = () => jsonError(404, 'not_found', ctx.translate('elevenlabs.errors.conversationNotFound', 'Conversation not found'))
  if (!id || !z.uuid().safeParse(id).success) return notFound()
  try {
    const detail = await loadConversationDetail(ctx.em.fork(), ctx.scope, id)
    if (!detail) return notFound()
    return NextResponse.json(detail)
  } catch (error) {
    return handleElevenLabsRouteError(error, ctx.translate, 'conversation_detail')
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: ELEVENLABS_OPENAPI_TAG,
  summary: 'ElevenLabs conversation',
  methods: {
    GET: {
      summary: 'Get a voice conversation',
      responses: [
        {
          status: 200,
          description: 'Conversation with its post-call receipts',
          schema: z.object({ conversation: conversationItemSchema, receipts: z.array(conversationReceiptSchema) }),
        },
      ],
      errors: elevenLabsErrors,
    },
  },
}
