import { NextResponse } from 'next/server'
import { getAuthFromRequest, type AuthContext } from '@open-mercato/shared/lib/auth/server'
import { resolveSessionReadUserId } from '@open-mercato/shared/lib/ai/session-user'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/shared/lib/scope/cookies'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { FilterQuery } from '@mikro-orm/core'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  isSelectionRejectedByFeatureScope,
  resolveOrganizationScopeForRequest,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { CommunicationChannel } from '../../../../data/entities'
import { isAutomaticSyncEnabledForOrganization } from '../../../../lib/automatic-sync'
import { isHubPolledChannel } from '../../../../lib/polling-eligibility'
import type { ChannelAdapterRegistry } from '../../../../lib/registry'
import { inboundSourcesVersion, readStoredInboundSources } from '../../../../lib/inbound-sources'

const CLEAR_SELECTED_ORG_COOKIE = `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`

function normalizeNonEmptyId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function normalizeIdList(values: readonly string[] | null | undefined): string[] | null {
  if (!Array.isArray(values)) return null
  return Array.from(
    new Set(
      values
        .map((value) => normalizeNonEmptyId(value))
        .filter((value): value is string => value !== null),
    ),
  )
}

export const metadata = {
  path: '/communication_channels/me/channels',
  GET: {
    requireAuth: true,
    requireFeatures: ['communication_channels.connect_user_channel'],
  },
}

type RouteContext = {
  auth?: AuthContext
}

/**
 * List the current user's owned channels. Used by the profile page.
 *
 * Returns the user-scoped subset only (NOT tenant-wide channels). Admin views
 * of all channels live under `/api/communication_channels/channels` (slice 2e).
 */
export async function GET(req: Request, context?: RouteContext): Promise<Response> {
  const auth = context?.auth ?? (await getAuthFromRequest(req))
  if (!auth?.sub || !auth?.tenantId) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const container = await createRequestContainer()
  const organizationScope = await resolveOrganizationScopeForRequest({
    container,
    auth,
    request: req,
  })
  const allowedIds = normalizeIdList(organizationScope.allowedIds)
  if (
    !organizationScope.tenantId
    || organizationScope.tenantId !== auth.tenantId
    || (allowedIds !== null && allowedIds.length === 0)
  ) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  if (organizationScope.selectionRejected === true) {
    if (typeof isSelectionRejectedByFeatureScope === 'function' && isSelectionRejectedByFeatureScope(organizationScope)) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    }
    const { translate } = await resolveTranslations()
    return NextResponse.json(
      {
        error: translate(
          'directory.errors.organizationSelectionInvalid',
          'Your selected organization is no longer available. Please re-select an organization and try again.',
        ),
        code: 'organization_selection_invalid',
      },
      {
        status: 422,
        headers: { 'set-cookie': CLEAR_SELECTED_ORG_COOKIE },
      },
    )
  }

  if (isExplicitlyEmptyOrganizationScope(organizationScope)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  const filterIds = normalizeIdList(organizationScope.filterIds)
  const selectedOrganizationId = normalizeNonEmptyId(organizationScope.selectedId)
  if (
    selectedOrganizationId !== null
    && (
      (allowedIds !== null && !allowedIds.includes(selectedOrganizationId))
      || (filterIds !== null && !filterIds.includes(selectedOrganizationId))
    )
  ) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  const allowedOrganizationSet = allowedIds !== null ? new Set(allowedIds) : null
  const rawScopedOrganizationIds = filterIds !== null
    ? filterIds
    : selectedOrganizationId !== null
      ? [selectedOrganizationId]
      : allowedIds
  const scopedOrganizationIds = rawScopedOrganizationIds !== null
    ? (allowedOrganizationSet
        ? rawScopedOrganizationIds.filter((id) => allowedOrganizationSet.has(id))
        : rawScopedOrganizationIds)
    : null
  if (scopedOrganizationIds !== null && scopedOrganizationIds.length === 0) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  const tenantId = organizationScope.tenantId
  const effectiveOrganizationId = selectedOrganizationId
    ?? (scopedOrganizationIds && scopedOrganizationIds.length === 1 ? scopedOrganizationIds[0] : null)

  const userId = resolveSessionReadUserId(auth)
  if (!userId) {
    return NextResponse.json({ items: [], total: 0, automaticSyncEnabled: false })
  }

  const em = (container.resolve('em') as EntityManager).fork()

  const where: FilterQuery<CommunicationChannel> = {
    tenantId,
    userId,
    deletedAt: null,
    ...(scopedOrganizationIds !== null
      ? {
          organizationId:
            scopedOrganizationIds.length === 1
              ? scopedOrganizationIds[0]
              : { $in: scopedOrganizationIds },
        }
      : {}),
  }

  const channels = await findWithDecryption(
    em,
    CommunicationChannel,
    where,
    { orderBy: { createdAt: 'desc' } },
    { tenantId, organizationId: effectiveOrganizationId },
  )

  // The profile grid renders "is this channel polled or push-driven?" and
  // "can push be registered here?" — both are adapter facts, not provider names,
  // so they are resolved server-side (#4980).
  let adapterRegistry: ChannelAdapterRegistry | null = null
  try {
    adapterRegistry = container.resolve('channelAdapterRegistry') as ChannelAdapterRegistry
  } catch {
    adapterRegistry = null
  }

  return NextResponse.json({
    items: (channels as CommunicationChannel[]).map((channel) =>
      serialize(channel, adapterRegistry),
    ),
    total: channels.length,
    /** `false` when no scheduler polls this organization's channels, so mail arrives only on "Poll now" (#8804). */
    automaticSyncEnabled: await isAutomaticSyncEnabledForOrganization(
      container,
      effectiveOrganizationId,
    ),
  })
}

function serialize(channel: CommunicationChannel, adapterRegistry: ChannelAdapterRegistry | null) {
  // Spec C — expose push status + last push error to the operator UI so
  // the `PushStatusSection` can render the "Re-register push" affordance.
  const channelState =
    (channel.channelState as
      | {
          pushStatus?: string
          watchExpirationMs?: number
          lastPushError?: { code?: string; message?: string; at?: string } | null
        }
      | null) ?? null
  const pushStatus =
    typeof channelState?.pushStatus === 'string'
      ? (channelState.pushStatus as 'active' | 'inactive' | 'failed')
      : null
  // `pushStatus` is only rewritten by a register/renew call, so a watch whose
  // renewal never ran keeps reading 'active' after the provider dropped it (#8943).
  const watchExpirationMs =
    typeof channelState?.watchExpirationMs === 'number' && Number.isFinite(channelState.watchExpirationMs)
      ? channelState.watchExpirationMs
      : null
  const pushExpiresAt = watchExpirationMs !== null ? new Date(watchExpirationMs).toISOString() : null
  const pushExpired = pushStatus === 'active' && watchExpirationMs !== null && watchExpirationMs <= Date.now()
  const lastPushError =
    channelState?.lastPushError && typeof channelState.lastPushError === 'object'
      ? {
          code: channelState.lastPushError.code ?? null,
          message: channelState.lastPushError.message ?? null,
          at: channelState.lastPushError.at ?? null,
        }
      : null
  // `true` when the hub's poll worker skips this channel because the adapter
  // declares real-time push — the inverse of `isHubPolledChannel`, which the
  // worker itself uses, so the label cannot contradict the behaviour.
  const supportsRealtimePush = !isHubPolledChannel(channel.capabilities)
  const adapter = adapterRegistry?.get(channel.providerKey)
  const supportsPushRegistration = typeof adapter?.registerPush === 'function'
  const supportsInboundSources =
    adapter?.capabilities?.inboundSources === true && typeof adapter?.listInboundSources === 'function'
  return {
    id: channel.id,
    providerKey: channel.providerKey,
    channelType: channel.channelType,
    displayName: channel.displayName,
    externalIdentifier: channel.externalIdentifier ?? null,
    isPrimary: channel.isPrimary,
    /** Shared team mailbox flag; drives the profile-page share toggle. */
    visibility: channel.visibility === 'shared' ? 'shared' : 'private',
    /** Required so the share toggle can send the optimistic-lock header. */
    updatedAt: channel.updatedAt?.toISOString?.() ?? null,
    isActive: channel.isActive,
    status: channel.status,
    lastError: channel.lastError ?? null,
    pollIntervalSeconds: channel.pollIntervalSeconds ?? null,
    lastPolledAt: channel.lastPolledAt?.toISOString?.() ?? null,
    pushStatus,
    pushExpiresAt,
    pushExpired,
    lastPushError,
    supportsRealtimePush,
    supportsPushRegistration,
    /** The adapter can send files with an outbound message. */
    supportsAttachments: adapter?.capabilities?.fileSharing === true,
    inboundSources: readStoredInboundSources(channel.inboundSources),
    inboundSourcesVersion: inboundSourcesVersion(channel),
    supportsInboundSources,
    createdAt: channel.createdAt?.toISOString?.() ?? null,
  }
}

export const openApi = {
  tags: ['CommunicationChannels'],
  methods: {
    GET: {
      summary: 'List the current user\'s connected channels',
      tags: ['CommunicationChannels'],
      responses: [
        { status: 200, description: 'List of user-owned channels' },
        { status: 401, description: 'Unauthorized' },
        { status: 403, description: 'Forbidden or empty organization scope' },
        { status: 422, description: 'Selected organization is no longer available' },
      ],
    },
  },
}
export default GET
