import { NextResponse } from 'next/server'
import { z } from 'zod'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { CommandBus } from '@open-mercato/shared/lib/commands'
import { readJsonSafe } from '@open-mercato/shared/lib/http/readJsonSafe'
import {
  COMMUNICATION_CHANNELS_CONNECT_CREDENTIAL_CHANNEL_COMMAND_ID,
  type ConnectCredentialChannelInput,
  type ConnectCredentialChannelResult,
} from '../../../../../commands/connect-credential-channel'
import type { ChannelAdapterRegistry } from '../../../../../lib/registry'
import {
  buildChannelCommandOrgContext,
  organizationAccessDeniedResponse,
  resolveChannelRequestOrgScope,
  selectOrganizationToConnectResponse,
  withScopedAuthOrg,
} from '../../../../../lib/request-org-scope'
import { validateRouteMutationGuard } from '../../../../../lib/route-mutation-guard'

export const metadata = {
  path: '/communication_channels/channels/connect/credentials',
  POST: {
    requireAuth: true,
    requireFeatures: ['communication_channels.connect_user_channel'],
  },
}

const bodySchema = z.object({
  providerKey: z.string().min(1).max(64),
  displayName: z.string().min(1).max(255),
  credentials: z.record(z.string(), z.unknown()),
  pollIntervalSeconds: z.number().int().positive().max(86_400).optional(),
})

export async function POST(req: Request): Promise<Response> {
  const auth = await getAuthFromRequest(req)
  if (!auth?.sub || !auth?.tenantId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const parsed = bodySchema.safeParse(await readJsonSafe(req, null))
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid request body', details: parsed.error.issues },
      { status: 422 },
    )
  }
  const body = parsed.data

  const container = await createRequestContainer()
  const orgScope = await resolveChannelRequestOrgScope({ container, auth, request: req })
  if (!orgScope.ok) return orgScope.response
  if (orgScope.isEmpty) {
    return organizationAccessDeniedResponse()
  }
  const { organizationId } = orgScope
  if (organizationId === null && Array.isArray(orgScope.scope.allowedIds)) {
    return selectOrganizationToConnectResponse()
  }

  // Tenant-scoped providers (push: FCM/APNs/Expo) must go through the admin-gated
  // tenant route, not this per-user one (granted to manager/employee via
  // `connect_user_channel`). Reject them here so a non-admin can't mint a
  // privileged tenant-wide channel. The command enforces the same invariant
  // (`wrong_scope_for_route`) as defense-in-depth.
  const adapterRegistry = container.resolve('channelAdapterRegistry') as ChannelAdapterRegistry
  const earlyAdapter = adapterRegistry.get(body.providerKey)
  if (earlyAdapter && earlyAdapter.channelScope === 'tenant') {
    return NextResponse.json(
      {
        error: 'This provider is connected tenant-wide by an administrator, not per-user.',
        code: 'provider_is_tenant_scoped',
      },
      { status: 403 },
    )
  }

  const guard = await validateRouteMutationGuard({
    container,
    req,
    auth: withScopedAuthOrg(auth, organizationId),
    input: {
      resourceKind: 'communication_channels.channel',
      resourceId: `new:${body.providerKey}`,
      operation: 'create',
      mutationPayload: {
        providerKey: body.providerKey,
        displayName: body.displayName,
        pollIntervalSeconds: body.pollIntervalSeconds,
      },
    },
  })
  if ('response' in guard) return guard.response

  const commandBus = container.resolve('commandBus') as CommandBus

  const input: ConnectCredentialChannelInput = {
    providerKey: body.providerKey,
    displayName: body.displayName,
    credentials: body.credentials,
    pollIntervalSeconds: body.pollIntervalSeconds,
    userId: auth.sub as string,
    scope: {
      tenantId: auth.tenantId as string,
      organizationId,
    },
  }
  const { result } = await commandBus.execute<
    ConnectCredentialChannelInput,
    ConnectCredentialChannelResult
  >(COMMUNICATION_CHANNELS_CONNECT_CREDENTIAL_CHANNEL_COMMAND_ID, {
    input,
    ctx: {
      container,
      auth: auth as never,
      ...buildChannelCommandOrgContext(orgScope, organizationId),
    },
  })

  if (result.status === 'no_adapter') {
    return NextResponse.json({ error: result.reason }, { status: 404 })
  }
  if (result.status === 'wrong_scope_for_route') {
    return NextResponse.json(
      {
        error: 'This provider is connected tenant-wide by an administrator, not per-user.',
        code: 'provider_is_tenant_scoped',
      },
      { status: 403 },
    )
  }
  if (result.status === 'validation_failed') {
    return NextResponse.json(
      {
        error: 'Credential validation failed',
        fieldErrors: result.errors,
        ...(result.errorCodes ? { fieldErrorCodes: result.errorCodes } : {}),
      },
      { status: 422 },
    )
  }
  if (result.status === 'duplicate_mailbox') {
    return NextResponse.json(
      {
        error: `This mailbox is already connected via "${result.existingProviderKey}". Disconnect it there before connecting it again with a different provider.`,
        code: 'mailbox_already_connected',
      },
      { status: 409 },
    )
  }
  if (result.status === 'revocation_in_progress') {
    return NextResponse.json(
      {
        error: result.reason,
        code: 'channel_revocation_in_progress',
      },
      { status: 409 },
    )
  }
  await guard.afterSuccess()
  return NextResponse.json(
    {
      channelId: result.channelId,
      externalIdentifier: result.externalIdentifier,
    },
    { status: 201 },
  )
}

export const openApi = {
  tags: ['CommunicationChannels'],
  methods: {
    POST: {
      summary: 'Connect a credential-based per-user channel (IMAP/SMTP)',
      tags: ['CommunicationChannels'],
      responses: [
        { status: 201, description: 'Channel connected' },
        { status: 400, description: 'Invalid or missing organization scope' },
        { status: 401, description: 'Unauthorized' },
        { status: 403, description: 'Organization access denied or provider is tenant-scoped' },
        { status: 404, description: 'Unknown provider' },
        { status: 409, description: 'Mailbox already connected via another provider or credential revocation is in progress' },
        { status: 422, description: 'Invalid body or credential validation failed' },
      ],
    },
  },
}
export default POST
