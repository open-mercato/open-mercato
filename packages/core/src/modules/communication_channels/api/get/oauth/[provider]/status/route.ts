import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { getChannelAdapter } from '../../../../../lib/adapter-registry-singleton'
import { resolveOAuthClientCredentials } from '../../../../../lib/oauth-client-config'
import { resolveProviderRequiredConnectFeatures } from '../../../../../lib/provider-policy'
import {
  hasUnrestrictedOAuthFeatureAccess,
  resolveOAuthActiveOrganizationId,
  resolveValidatedOrganizationScopeForOAuth,
  type OAuthFeatureAccessRbacLike,
} from '../../../../../lib/oauth-org-scope'

export const metadata = {
  path: '/communication_channels/oauth/[provider]/status',
  GET: {
    requireAuth: true,
    requireFeatures: ['communication_channels.connect_user_channel'],
  },
}

const providerKeySchema = z.string().regex(/^[a-z0-9_-]+$/i)
const statusHeaders = { 'Cache-Control': 'no-store' }

type RouteContext = {
  params: Promise<{ provider: string }> | { provider: string }
  auth: AuthContext
}

export async function GET(req: Request, context: RouteContext): Promise<Response> {
  const { auth } = context
  if (!auth?.sub || !auth.tenantId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const provider = providerKeySchema.safeParse((await context.params).provider)
  if (!provider.success) {
    return NextResponse.json({ error: 'Invalid provider' }, { status: 400 })
  }

  const adapter = getChannelAdapter(provider.data)
  if (typeof adapter?.buildOAuthAuthorizeUrl !== 'function') {
    return NextResponse.json({ error: 'OAuth provider unavailable' }, { status: 404 })
  }

  const container = await createRequestContainer()
  const validatedOrgScope = await resolveValidatedOrganizationScopeForOAuth({
    container,
    auth,
    request: req,
  })
  if (validatedOrgScope.rejected || validatedOrgScope.empty) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403, headers: statusHeaders })
  }
  const activeOrganizationId = resolveOAuthActiveOrganizationId(
    validatedOrgScope,
    adapter.channelType,
  )
  if (activeOrganizationId === null && !validatedOrgScope.isUnrestrictedAllOrganizations) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403, headers: statusHeaders })
  }
  const scope = {
    tenantId: auth.tenantId,
    organizationId: activeOrganizationId,
  }
  const rbac = container.resolve<
    Pick<RbacService, 'userHasAllFeatures'> & OAuthFeatureAccessRbacLike
  >('rbacService')
  const extraRequiredFeatures = resolveProviderRequiredConnectFeatures(adapter)
  const requiredFeatures = Array.from(
    new Set([...metadata.GET.requireFeatures, ...extraRequiredFeatures]),
  )
  const canConnect = await rbac.userHasAllFeatures(auth.sub, requiredFeatures, scope)
  if (!canConnect) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403, headers: statusHeaders })
  }
  if (
    activeOrganizationId === null &&
    extraRequiredFeatures.length > 0 &&
    !(await hasUnrestrictedOAuthFeatureAccess({
      rbac,
      userId: auth.sub,
      features: extraRequiredFeatures,
      tenantId: auth.tenantId,
    }))
  ) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403, headers: statusHeaders })
  }

  const service = container.resolve<Parameters<typeof resolveOAuthClientCredentials>[0]>(
    'integrationCredentialsService',
    { allowUnregistered: true },
  )
  let credentials: Awaited<ReturnType<typeof resolveOAuthClientCredentials>>
  try {
    credentials = await resolveOAuthClientCredentials(
      service,
      provider.data,
      scope,
      {
        failOnReadError: true,
        requireComplete: true,
        ...(adapter.oauthClientFallbackProviderKeys?.length
          ? { fallbackProviderKeys: adapter.oauthClientFallbackProviderKeys }
          : {}),
      },
    )
  } catch (error) {
    getTelemetryRuntime()?.reportError(error, {
      module: 'communication_channels',
      code: 'communication_channels.oauth_client_status_unavailable',
    })
    return NextResponse.json({ error: 'OAuth client status unavailable' }, { status: 503, headers: statusHeaders })
  }
  return NextResponse.json({ configured: credentials !== null }, { headers: statusHeaders })
}

export const openApi = {
  tags: ['CommunicationChannels'],
  methods: {
    GET: {
      summary: 'Read the current workspace OAuth client setup status',
      responses: [
        { status: 200, description: 'Whether the workspace has saved OAuth client credentials' },
        { status: 400, description: 'Invalid provider' },
        { status: 401, description: 'Unauthorized' },
        { status: 403, description: 'Mailbox connection forbidden' },
        { status: 404, description: 'OAuth provider unavailable' },
        { status: 503, description: 'OAuth client status temporarily unavailable' },
      ],
    },
  },
}
export default GET
