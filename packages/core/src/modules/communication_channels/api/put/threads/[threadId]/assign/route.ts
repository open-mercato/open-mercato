import { NextResponse } from 'next/server'
import { z } from 'zod'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { ChannelThreadMapping } from '../../../../../data/entities'
import {
  buildChannelCommandOrgContext,
  resolveChannelRequestOrgScope,
  withScopedAuthOrg,
} from '../../../../../lib/request-org-scope'
import {
  COMMUNICATION_CHANNELS_REASSIGN_CONVERSATION_COMMAND_ID,
  type ReassignConversationInput,
  type ReassignConversationResult,
  resolveThreadNotFoundMessage,
} from '../../../../../commands/reassign-conversation'
import { validateRouteMutationGuard } from '../../../../../lib/route-mutation-guard'

export const metadata = {
  path: '/communication_channels/threads/[threadId]/assign',
  PUT: {
    requireAuth: true,
    requireFeatures: ['communication_channels.assign'],
  },
}

const bodySchema = z.object({
  assignedUserId: z.string().uuid().nullable(),
})

type RouteContext = {
  params: Promise<{ threadId: string }> | { threadId: string }
}

export async function PUT(req: Request, context: RouteContext): Promise<Response> {
  const { threadId } = await context.params
  if (!z.string().uuid().safeParse(threadId).success) {
    return NextResponse.json({ error: 'Invalid threadId' }, { status: 400 })
  }

  const auth = await getAuthFromRequest(req)
  if (!auth?.tenantId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  let body: z.infer<typeof bodySchema>
  try {
    const json = await readJsonSafe(req, null)
    body = bodySchema.parse(json)
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Invalid request body' },
      { status: 422 },
    )
  }

  const container = await createRequestContainer()
  const orgScope = await resolveChannelRequestOrgScope({ container, auth, request: req })
  if (!orgScope.ok) return orgScope.response
  if (orgScope.isEmpty) {
    return NextResponse.json({ error: await resolveThreadNotFoundMessage() }, { status: 404 })
  }
  const { orgFilter, organizationId } = orgScope

  const em = (container.resolve('em') as EntityManager).fork()
  const mapping = await findOneWithDecryption(
    em,
    ChannelThreadMapping,
    {
      messageThreadId: threadId,
      tenantId: auth.tenantId,
      ...orgFilter.where,
    },
    { orderBy: { createdAt: 'asc', id: 'asc' } },
    { tenantId: auth.tenantId, organizationId },
  )
  if (!mapping) {
    return NextResponse.json({ error: await resolveThreadNotFoundMessage() }, { status: 404 })
  }
  const targetOrganizationId = (mapping as { organizationId?: string | null }).organizationId ?? null

  const guard = await validateRouteMutationGuard({
    container,
    req,
    auth: withScopedAuthOrg(auth, targetOrganizationId),
    input: {
      resourceKind: 'communication_channels.thread',
      resourceId: threadId,
      operation: 'custom',
      mutationPayload: body,
    },
  })
  if ('response' in guard) return guard.response

  const commandBus = container.resolve('commandBus') as CommandBus

  const input: ReassignConversationInput = {
    threadId,
    assignedUserId: body.assignedUserId,
    scope: {
      tenantId: auth.tenantId,
      organizationId: targetOrganizationId,
    },
  }
  const { result } = await commandBus.execute<
    ReassignConversationInput,
    ReassignConversationResult
  >(COMMUNICATION_CHANNELS_REASSIGN_CONVERSATION_COMMAND_ID, {
    input,
    ctx: {
      container,
      auth: auth as never,
      ...buildChannelCommandOrgContext(orgScope, targetOrganizationId),
    },
  })

  if (result.status === 'access_denied' || result.status === 'no_channel_link') {
    return NextResponse.json({ error: await resolveThreadNotFoundMessage() }, { status: 404 })
  }
  if (result.status === 'invalid_assignee') {
    return NextResponse.json({ error: result.reason }, { status: 422 })
  }
  if (result.status === 'noop') {
    return NextResponse.json(
      { threadId, assignedUserId: body.assignedUserId, unchanged: true },
      { status: 200 },
    )
  }
  await guard.afterSuccess()
  return NextResponse.json(
    {
      threadId: result.threadId,
      conversationId: result.conversationId,
      previousAssignedUserId: result.previousAssignedUserId,
      assignedUserId: result.nextAssignedUserId,
    },
    { status: 200 },
  )
}

export const openApi = {
  tags: ['CommunicationChannels'],
  methods: {
    PUT: {
      summary: 'Reassign a channel-linked conversation to a different owner',
      tags: ['CommunicationChannels'],
      responses: [
        { status: 200, description: 'Conversation reassigned (or unchanged)' },
        { status: 400, description: 'Invalid threadId or organization scope' },
        { status: 401, description: 'Unauthorized' },
        { status: 404, description: 'Conversation not channel-linked, or its channel is a personal mailbox owned by another user' },
        { status: 422, description: 'Invalid request body' },
      ],
    },
  },
}
export default PUT
