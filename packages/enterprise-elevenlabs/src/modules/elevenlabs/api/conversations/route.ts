import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { conversationItemSchema, conversationListQuerySchema, listConversations } from '../../lib/conversations/read'
import { handleElevenLabsRouteError, jsonError, resolveElevenLabsRouteContext } from '../../lib/route-context'
import { createPagedListResponseSchema, ELEVENLABS_OPENAPI_TAG, elevenLabsErrors } from '../openapi'

/**
 * Conversation list (newest first) for the binding detail panel and the customer card widget. Scoped to
 * the caller's organization; filters by binding, subject, AO run (`agentRunId`, used by the workflow
 * call-status widget) or status.
 */
export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['elevenlabs.conversations.view'] },
}

export async function GET(req: Request) {
  const gate = await resolveElevenLabsRouteContext(req)
  if (!gate.ok) return gate.response
  const { ctx } = gate
  const url = new URL(req.url)
  const parsed = conversationListQuerySchema.safeParse({
    bindingId: url.searchParams.get('bindingId') ?? undefined,
    subjectId: url.searchParams.get('subjectId') ?? undefined,
    agentRunId: url.searchParams.get('agentRunId') ?? undefined,
    status: url.searchParams.get('status') ?? undefined,
    page: url.searchParams.get('page') ?? undefined,
    pageSize: url.searchParams.get('pageSize') ?? undefined,
  })
  if (!parsed.success) {
    return jsonError(400, 'invalid_query', ctx.translate('elevenlabs.errors.invalidQuery', 'Invalid filter.'))
  }
  try {
    return NextResponse.json(await listConversations(ctx.em.fork(), ctx.scope, parsed.data))
  } catch (error) {
    return handleElevenLabsRouteError(error, ctx.translate, 'conversations_list')
  }
}

export const openApi: OpenApiRouteDoc = {
  tag: ELEVENLABS_OPENAPI_TAG,
  summary: 'ElevenLabs conversations',
  methods: {
    GET: {
      summary: 'List voice conversations',
      query: conversationListQuerySchema,
      responses: [
        {
          status: 200,
          description: 'Conversations, newest first',
          schema: createPagedListResponseSchema(conversationItemSchema),
        },
      ],
      errors: [{ status: 400, description: 'Invalid filter', schema: z.object({ error: z.string() }) }, ...elevenLabsErrors],
    },
  },
}
