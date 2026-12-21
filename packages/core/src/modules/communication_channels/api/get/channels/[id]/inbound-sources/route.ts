import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CommunicationChannel } from '../../../../../data/entities'
import { channelOrgScopeWhereFromFilter } from '../../../../../lib/access-control'
import {
  isOutOfScopeOrglessPersonalChannel,
  resolveChannelRequestOrgScope,
} from '../../../../../lib/request-org-scope'
import { getInboundSources } from '../../../../../commands/set-inbound-sources'
import { checkInboundSourcesRateLimit, loadInboundSourcesUserFeatures } from '../../../../../lib/inbound-sources-route'
import { rateLimitErrorSchema } from '@open-mercato/shared/lib/ratelimit/helpers'

/**
 * Inbound sources of a channel: the stored setting, its version and the
 * provider's selectable mailboxes / labels. Owner-only for a personal channel;
 * a shared channel needs `communication_channels.channel.inbound_sources.manage`.
 * See .ai/specs/2026-11-29-channel-inbound-sources.md.
 */
export const metadata = {
  path: '/communication_channels/channels/[id]/inbound-sources',
  GET: {
    requireAuth: true,
  },
}

type RouteContext = {
  params: Promise<{ id: string }> | { id: string }
  auth?: AuthContext
}

export async function GET(req: Request, context: RouteContext): Promise<Response> {
  const { id } = await context.params
  if (!z.string().uuid().safeParse(id).success) {
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      { error: translate('communication_channels.inboundSources.errors.invalidChannelId', 'Invalid channel id') },
      { status: 400 },
    )
  }
  const auth = context.auth ?? null
  if (!auth?.sub || !auth?.tenantId) {
    const { translate } = await resolveTranslations()
    return NextResponse.json({ error: translate('api.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  }
  const limited = await checkInboundSourcesRateLimit({ tenantId: auth.tenantId as string, userId: auth.sub as string, channelId: id })
  if (limited) return limited
  const container = await createRequestContainer()
  const orgScope = await resolveChannelRequestOrgScope({ container, auth, request: req })
  if (!orgScope.ok) return orgScope.response
  if (orgScope.isEmpty) {
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      { error: translate('communication_channels.inboundSources.errors.notFound', 'Channel not found') },
      { status: 404 },
    )
  }
  const { orgFilter, organizationId } = orgScope
  const em = (container.resolve('em') as EntityManager).fork()
  const channel = await findOneWithDecryption(
    em,
    CommunicationChannel,
    {
      id,
      tenantId: auth.tenantId as string,
      ...channelOrgScopeWhereFromFilter(orgFilter),
      deletedAt: null,
    },
    undefined,
    { tenantId: auth.tenantId as string, organizationId },
  )
  if (!channel || isOutOfScopeOrglessPersonalChannel(channel, orgScope)) {
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      { error: translate('communication_channels.inboundSources.errors.notFound', 'Channel not found') },
      { status: 404 },
    )
  }
  const channelOrgId = (channel as { organizationId?: string | null }).organizationId ?? null
  const targetOrganizationId = channelOrgId ?? organizationId
  const userFeatures = await loadInboundSourcesUserFeatures(container, auth.sub as string, auth.tenantId as string, targetOrganizationId)
  try {
    const view = await getInboundSources({
      container,
      scope: { tenantId: auth.tenantId as string, organizationId: targetOrganizationId, userId: auth.sub as string, userFeatures },
      channelId: id,
    })
    return NextResponse.json(view, { status: 200 })
  } catch (err) {
    if (isCrudHttpError(err)) return NextResponse.json(err.body, { status: err.status })
    throw err
  }
}

const sourceOptionSchema = z.object({
  id: z.string(),
  name: z.string(),
  selectable: z.boolean(),
  unselectableReason: z.enum(['not_inbound', 'not_selectable', 'unsupported']).optional(),
})

const responseSchema = z.object({
  channelId: z.string().uuid(),
  supported: z.boolean(),
  inboundSources: z.array(z.string()).nullable(),
  effectiveSources: z.array(z.string()),
  version: z.string().nullable(),
  available: z.array(sourceOptionSchema),
  missing: z.array(z.string()),
  providerError: z.object({ code: z.string() }).nullable(),
})

export const openApi = {
  tags: ['CommunicationChannels'],
  methods: {
    GET: {
      summary: 'Read the inbound sources (IMAP folders, Gmail labels) of a channel',
      tags: ['CommunicationChannels'],
      responses: [
        { status: 200, description: 'Stored setting, version and selectable sources', schema: responseSchema },
        { status: 400, description: 'Invalid channel id or organization scope' },
        { status: 401, description: 'Unauthorized' },
        { status: 404, description: 'Channel not found or not manageable by the caller' },
        { status: 429, description: 'Too many requests', schema: rateLimitErrorSchema },
      ],
    },
  },
}

export default GET
