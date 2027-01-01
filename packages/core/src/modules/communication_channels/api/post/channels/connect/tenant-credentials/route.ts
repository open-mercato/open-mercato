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
  hasTenantWideChannelWriteAccess,
  organizationAccessDeniedResponse,
  resolveChannelRequestOrgScope,
  withScopedAuthOrg,
} from '../../../../../lib/request-org-scope'
import { validateRouteMutationGuard } from '../../../../../lib/route-mutation-guard'

export const metadata = {
  path: '/communication_channels/channels/connect/tenant-credentials',
  POST: {
    requireAuth: true,
    requireFeatures: ['communication_channels.connect_tenant_channel'],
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
  if (
    !(await hasTenantWideChannelWriteAccess({
      container,
      auth,
      orgScope,
      requiredFeatures: ['communication_channels.connect_tenant_channel'],
    }))
  ) {
    return organizationAccessDeniedResponse()
  }

  // Reject providers that are NOT tenant-scoped so an admin can't force a
  // per-user provider (Gmail/IMAP) into a shared tenant-wide channel. Push
  // providers (FCM/APNs/Expo) declare `channelScope: 'tenant'` on their adapter.
  const adapterRegistry = container.resolve('channelAdapterRegistry') as ChannelAdapterRegistry
  const adapter = adapterRegistry.get(body.providerKey)
  if (!adapter) {
    return NextResponse.json(
      { error: `No adapter registered for provider '${body.providerKey}'` },
      { status: 404 },
    )
  }
  if (adapter.channelScope !== 'tenant') {
    return NextResponse.json(
      {
        error: 'This provider connects per-user channels; use the personal channel connect flow instead.',
        code: 'provider_not_tenant_scoped',
      },
      { status: 400 },
    )
  }

  const guard = await validateRouteMutationGuard({
    container,
    req,
    auth: withScopedAuthOrg(auth, orgScope.organizationId),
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
  const orgId = orgScope.organizationId

  const input: ConnectCredentialChannelInput = {
    providerKey: body.providerKey,
    displayName: body.displayName,
    credentials: body.credentials,
    pollIntervalSeconds: body.pollIntervalSeconds,
    // Tenant-wide: no owning user. The command re-derives the effective scope
    // from the adapter, so the channel + credentials are stored with user_id NULL.
    userId: null,
    scope: {
      tenantId: auth.tenantId as string,
      organizationId: orgId,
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
      ...buildChannelCommandOrgContext(orgScope, orgId),
    },
  })

  if (result.status === 'no_adapter') {
    return NextResponse.json({ error: result.reason }, { status: 404 })
  }
  if (result.status === 'wrong_scope_for_route') {
    // Unreachable in practice — this route always dispatches with userId: null —
    // but handle it so the result union narrows and the invariant is explicit.
    return NextResponse.json(
      { error: 'Unexpected per-user scope on the tenant connect route.', code: 'wrong_scope_for_route' },
      { status: 500 },
    )
  }
  if (result.status === 'validation_failed') {
    // `fieldErrors` stays English for API consumers and logs; `fieldErrorCodes`
    // lets the connect widget render a localized message per field.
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
      summary: 'Connect a tenant-wide credential-based channel (push: FCM/APNs/Expo)',
      tags: ['CommunicationChannels'],
      responses: [
        { status: 201, description: 'Channel connected' },
        { status: 400, description: 'Invalid organization scope or provider is not tenant-scoped' },
        { status: 401, description: 'Unauthorized' },
        { status: 403, description: 'Organization access is denied' },
        { status: 404, description: 'Unknown provider' },
        { status: 409, description: 'Mailbox already connected or credential revocation is in progress' },
        { status: 422, description: 'Invalid body or credential validation failed' },
      ],
    },
  },
}
export default POST
