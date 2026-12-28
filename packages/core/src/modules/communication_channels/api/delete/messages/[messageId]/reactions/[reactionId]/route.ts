import { NextResponse } from 'next/server'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { z } from 'zod'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  COMMUNICATION_CHANNELS_TOGGLE_OUTBOUND_REACTION_COMMAND_ID,
  type ToggleOutboundReactionInput,
  type ToggleOutboundReactionResult,
} from '../../../../../../commands/toggle-outbound-reaction'
import { MessageReaction } from '../../../../../../data/entities'
import { validateRouteMutationGuard } from '../../../../../../lib/route-mutation-guard'

export const metadata = {
  path: '/communication_channels/messages/[messageId]/reactions/[reactionId]',
  DELETE: {
    requireAuth: true,
    requireFeatures: ['communication_channels.react'],
  },
}

type RouteContext = {
  params: Promise<{ messageId: string; reactionId: string }> | { messageId: string; reactionId: string }
  auth?: AuthContext
}

async function reactionNotFoundResponse(): Promise<Response> {
  const { translate } = await resolveTranslations()
  return NextResponse.json(
    { error: translate('communication_channels.errors.reactionNotFound', 'Reaction not found') },
    { status: 404 },
  )
}

export async function DELETE(req: Request, context: RouteContext): Promise<Response> {
  const { messageId, reactionId } = await context.params
  if (
    !messageId ||
    !reactionId ||
    !z.string().uuid().safeParse(messageId).success ||
    !z.string().uuid().safeParse(reactionId).success
  ) {
    return NextResponse.json({ error: 'Invalid params' }, { status: 400 })
  }

  const auth = context.auth
  if (!auth?.sub || !auth?.tenantId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const container = await createRequestContainer()
  const organizationId = await resolveAuthorizedOrganizationIdForRequest({
    container, auth, request: req, allowAllOrganizations: true,
  })
  const scopedAuth = { ...auth, orgId: organizationId }

  const guard = await validateRouteMutationGuard({
    container,
    req,
    auth: scopedAuth,
    input: {
      resourceKind: 'communication_channels.message',
      resourceId: messageId,
      operation: 'custom',
      mutationPayload: { reactionId, action: 'remove' },
    },
  })
  if ('response' in guard) return guard.response

  const em = (container.resolve('em') as EntityManager).fork()
  const reaction = await findOneWithDecryption(
    em,
    MessageReaction,
    {
      id: reactionId,
      messageId,
      tenantId: auth.tenantId,
      organizationId,
    },
    undefined,
    { tenantId: auth.tenantId, organizationId },
  )
  if (!reaction) {
    return reactionNotFoundResponse()
  }

  const commandBus = container.resolve('commandBus') as CommandBus
  const input: ToggleOutboundReactionInput = {
    messageId,
    emoji: reaction.emoji,
    action: 'remove',
    reactionId,
    reactedByUserId: auth.sub,
    scope: {
      tenantId: auth.tenantId,
      organizationId,
    },
  }

  const { result } = await commandBus.execute<
    ToggleOutboundReactionInput,
    ToggleOutboundReactionResult
  >(COMMUNICATION_CHANNELS_TOGGLE_OUTBOUND_REACTION_COMMAND_ID, {
    input,
    ctx: {
      container,
      auth: scopedAuth,
      organizationScope: null,
      selectedOrganizationId: organizationId,
      organizationIds: organizationId ? [organizationId] : null,
    },
  })

  if (result.status === 'noop' || result.status === 'not_owner' || result.status === 'not_found') {
    return reactionNotFoundResponse()
  }
  if (result.status === 'no_channel_link') {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('communication_channels.errors.reactionUnavailable') }, { status: 409 })
  }
  // 'removed'
  await guard.afterSuccess()
  return new NextResponse(null, { status: 204 })
}

export const openApi = {
  tags: ['CommunicationChannels'],
  methods: {
    DELETE: {
      summary: 'Remove a reaction from a channel-linked message',
      tags: ['CommunicationChannels'],
      responses: [
        { status: 204, description: 'Reaction removed' },
        { status: 400, description: 'Invalid params' },
        { status: 401, description: 'Unauthorized' },
        { status: 403, description: 'Organization access is denied' },
        { status: 404, description: 'Reaction not found or not accessible' },
        { status: 409, description: 'Message not channel-linked' },
        { status: 422, description: 'Selected organization is no longer available' },
      ],
    },
  },
}
export default DELETE
