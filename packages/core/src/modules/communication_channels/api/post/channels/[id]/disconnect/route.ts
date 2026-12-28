import type { EntityManager } from '@mikro-orm/postgresql'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { getCommandInterceptorHttpRejection } from '@open-mercato/shared/lib/commands/errors'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import {
  COMMUNICATION_CHANNELS_DISCONNECT_CHANNEL_COMMAND_ID,
  type DisconnectChannelInput,
  type DisconnectChannelResult,
} from '../../../../../commands/disconnect-channel'
import { CommunicationChannel } from '../../../../../data/entities'
import { channelOrgScopeWhereFromFilter } from '../../../../../lib/access-control'
import {
  buildChannelCommandOrgContext,
  isOutOfScopeOrglessPersonalChannel,
  resolveChannelRequestOrgScope,
  withScopedAuthOrg,
} from '../../../../../lib/request-org-scope'
import { validateRouteMutationGuard } from '../../../../../lib/route-mutation-guard'

export const metadata = {
  path: '/communication_channels/channels/[id]/disconnect',
  POST: {
    requireAuth: true,
    requireFeatures: ['communication_channels.connect_user_channel'],
  },
}

type RouteContext = {
  params: Promise<{ id: string }> | { id: string }
}

export async function POST(req: Request, context: RouteContext): Promise<Response> {
  const { id } = await context.params
  if (!z.string().uuid().safeParse(id).success) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('api.errors.badRequest', 'Bad Request') }, { status: 400 })
  }

  const auth = await getAuthFromRequest(req)
  if (!auth?.sub || !auth.tenantId || auth.isApiKey) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('api.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  }

  const container = await createRequestContainer()
  const orgScope = await resolveChannelRequestOrgScope({ container, auth, request: req })
  if (!orgScope.ok) return orgScope.response
  if (orgScope.isEmpty) return channelNotFound()
  const { orgFilter, organizationId } = orgScope
  const channel = await findOneWithDecryption(
    container.resolve<EntityManager>('em').fork(),
    CommunicationChannel,
    { id, tenantId: auth.tenantId, ...channelOrgScopeWhereFromFilter(orgFilter), userId: auth.sub, deletedAt: null },
    { fields: ['id', 'organizationId', 'channelType', 'userId'] },
    { tenantId: auth.tenantId, organizationId },
  )
  if (!channel || isOutOfScopeOrglessPersonalChannel(channel, orgScope)) return channelNotFound()
  const channelOrgId = (channel as { organizationId?: string | null }).organizationId ?? null
  const scope = { tenantId: auth.tenantId, organizationId: channelOrgId }

  const guard = await validateRouteMutationGuard({
    container,
    req,
    auth: withScopedAuthOrg(auth, channelOrgId),
    input: {
      resourceKind: 'communication_channels.channel',
      resourceId: id,
      operation: 'update',
      mutationPayload: { action: 'disconnect' },
    },
  })
  if ('response' in guard) return guard.response

  const commandBus = container.resolve<CommandBus>('commandBus')
  let result: DisconnectChannelResult
  try {
    const executed = await commandBus.execute<DisconnectChannelInput, DisconnectChannelResult>(
      COMMUNICATION_CHANNELS_DISCONNECT_CHANNEL_COMMAND_ID,
      {
        input: { channelId: id, userId: auth.sub, scope },
        ctx: {
          container,
          auth,
          ...buildChannelCommandOrgContext(orgScope, channelOrgId ?? organizationId),
        },
      },
    )
    result = executed.result
  } catch (err) {
    if (isCrudHttpError(err)) {
      return NextResponse.json(err.body, { status: err.status })
    }
    const interceptorRejection = getCommandInterceptorHttpRejection(err)
    if (interceptorRejection) {
      return NextResponse.json(interceptorRejection.body, { status: interceptorRejection.status })
    }
    throw err
  }

  if (result.status === 'disconnected') {
    await guard.afterSuccess()
    return new NextResponse(null, { status: 204 })
  }
  if (result.status === 'noop' && result.reason === 'channel is already disconnected') {
    return new NextResponse(null, { status: 204 })
  }
  return channelNotFound()
}

async function channelNotFound() {
  const { translate } = await resolveTranslations()
  return NextResponse.json({ error: translate('communication_channels.detail.notFound', 'Channel not found') }, { status: 404 })
}

export const openApi = {
  tags: ['CommunicationChannels'],
  methods: {
    POST: {
      summary: 'Disconnect the signed-in user’s channel and retain imported mail',
      responses: [
        { status: 204, description: 'Channel disconnected or already disconnected' },
        { status: 400, description: 'Invalid channel ID or organization scope' },
        { status: 401, description: 'Unauthorized' },
        { status: 404, description: 'Channel not found or not owned by the caller' },
      ],
    },
  },
}

export default POST
