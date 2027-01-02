import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { NextResponse } from 'next/server'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import type { OrganizationScope } from '@open-mercato/shared/lib/auth/principal-service'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { SELECTED_ORGANIZATION_COOKIE } from '@open-mercato/shared/lib/scope/cookies'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  isSelectionRejectedByFeatureScope,
  resolveOrganizationScopeForRequest,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { CommunicationChannel } from '@open-mercato/core/modules/communication_channels/data/entities'
import {
  assertCanAccessChannel,
  assertCanManageChannel,
  channelOrgScopeWhereFromFilter,
  ChannelAccessDeniedError,
} from '@open-mercato/core/modules/communication_channels/lib/access-control'

const CLEAR_SELECTED_ORG_COOKIE = `${SELECTED_ORGANIZATION_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`

type RouteAuth = {
  sub?: string | null
  tenantId?: string | null
  orgId?: string | null
}

type RbacServiceLike = {
  loadAcl: (
    userId: string,
    scope: { tenantId: string | null; organizationId: string | null; tenantWide?: boolean },
  ) => Promise<{ isSuperAdmin: boolean; features: string[]; organizations: string[] | null }>
}

export type DiscordChannelAccess = {
  channel: CommunicationChannel
  /** Resolved authorized organization scope for downstream command and guard contexts. */
  organizationScope?: OrganizationScope | null
  /** Organizations the caller may see, for the command's own scoped re-lookup. */
  organizationIds: string[] | null
  /** Authorized organization the RBAC, guard, and decryption scope is anchored to. */
  rbacOrganizationId: string | null
}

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

async function localizedError(key: string, fallback: string, status: number): Promise<{ response: Response }> {
  const { translate } = await resolveTranslations()
  return { response: NextResponse.json({ error: translate(key, fallback) }, { status }) }
}

function channelNotFound(): Promise<{ response: Response }> {
  return localizedError('communication_channels.detail.notFound', 'Channel not found', 404)
}

/**
 * Load a Discord channel for a provider-owned route, scoped and authorized the
 * same way the hub's own channel-scoped routes do.
 *
 * Reusing the hub's helpers rather than filtering on `auth.orgId` matters twice
 * over. A Discord bot channel is usually tenant-scoped (`organization_id IS
 * NULL`), so an equality filter on the caller's selected organization would hide
 * exactly the channels this feature configures (#5012). And a per-user channel
 * belongs to its owner: the shared access guards are what stop one operator
 * from arming an AI on another's mailbox, which no feature grant should be able
 * to override.
 *
 * Fails closed on invalid/unavailable organization selections (422, clearing
 * `om_selected_org` on GET), empty/mismatched/feature-rejected scopes (403),
 * and returns a masked 404 when the channel is absent or the caller may not
 * touch it — existence masking, consistent with the hub.
 */
export async function loadDiscordChannelForRequest(params: {
  container: AwilixContainer
  req: Request
  auth: RouteAuth
  channelId: string
  mode: 'read' | 'manage'
}): Promise<DiscordChannelAccess | { response: Response }> {
  const { container, req, auth, channelId, mode } = params
  const userId = normalizeNonEmptyId(auth.sub)
  const tenantId = normalizeNonEmptyId(auth.tenantId)
  if (!userId || !tenantId) {
    return localizedError('api.errors.unauthorized', 'Unauthorized', 401)
  }

  const scope = await resolveOrganizationScopeForRequest({ container, auth: auth as never, request: req })
  const allowedIds = normalizeIdList(scope.allowedIds)
  if (
    normalizeNonEmptyId(scope.tenantId) !== tenantId
    || (allowedIds !== null && allowedIds.length === 0)
  ) {
    return localizedError('api.errors.forbidden', 'Forbidden', 403)
  }

  if (scope.selectionRejected === true) {
    if (typeof isSelectionRejectedByFeatureScope === 'function' && isSelectionRejectedByFeatureScope(scope)) {
      return localizedError('api.errors.forbidden', 'Forbidden', 403)
    }
    const { translate } = await resolveTranslations()
    const headers = (req.method ?? '').toUpperCase() === 'GET'
      ? { 'set-cookie': CLEAR_SELECTED_ORG_COOKIE }
      : undefined
    return {
      response: NextResponse.json(
        {
          error: translate(
            'directory.errors.organizationSelectionInvalid',
            'Your selected organization is no longer available. Please re-select an organization and try again.',
          ),
          code: 'organization_selection_invalid',
        },
        { status: 422, ...(headers ? { headers } : {}) },
      ),
    }
  }

  if (isExplicitlyEmptyOrganizationScope(scope)) {
    return localizedError('api.errors.forbidden', 'Forbidden', 403)
  }

  const filterIds = normalizeIdList(scope.filterIds)
  const selectedOrganizationId = normalizeNonEmptyId(scope.selectedId)
  if (
    selectedOrganizationId !== null
    && (
      (allowedIds !== null && !allowedIds.includes(selectedOrganizationId))
      || (filterIds !== null && !filterIds.includes(selectedOrganizationId))
    )
  ) {
    return localizedError('api.errors.forbidden', 'Forbidden', 403)
  }

  const allowedSet = allowedIds !== null ? new Set(allowedIds) : null
  const rawScopedOrganizationIds = filterIds !== null
    ? filterIds
    : selectedOrganizationId !== null
      ? [selectedOrganizationId]
      : allowedIds
  const scopedOrganizationIds = rawScopedOrganizationIds !== null
    ? (allowedSet
        ? rawScopedOrganizationIds.filter((id) => allowedSet.has(id))
        : rawScopedOrganizationIds)
    : null
  if (scopedOrganizationIds !== null && scopedOrganizationIds.length === 0) {
    return localizedError('api.errors.forbidden', 'Forbidden', 403)
  }

  const effectiveOrganizationId = selectedOrganizationId
    ?? (scopedOrganizationIds && scopedOrganizationIds.length === 1 ? scopedOrganizationIds[0] : null)

  // Isolate decrypted channel reads from any ambient unit of work.
  const em = (container.resolve('em') as EntityManager).fork()
  const channel = await findOneWithDecryption(
    em,
    CommunicationChannel,
    {
      id: channelId,
      tenantId,
      providerKey: 'discord',
      ...channelOrgScopeWhereFromFilter({ organizationIds: scopedOrganizationIds ?? undefined }),
      deletedAt: null,
    },
    undefined,
    { tenantId, organizationId: effectiveOrganizationId },
  )
  if (!channel) return channelNotFound()

  const targetOrganizationId = normalizeNonEmptyId(channel.organizationId) ?? effectiveOrganizationId
  if (
    targetOrganizationId !== null
    && scopedOrganizationIds !== null
    && !scopedOrganizationIds.includes(targetOrganizationId)
  ) {
    return channelNotFound()
  }

  let userFeatures: string[] = []
  if (mode === 'manage' && channel.userId == null) {
    try {
      const rbac = container.resolve('rbacService') as RbacServiceLike
      const acl = await rbac.loadAcl(userId, {
        tenantId,
        organizationId: targetOrganizationId,
        ...(targetOrganizationId === null ? { tenantWide: true } : {}),
      })
      userFeatures = acl?.isSuperAdmin
        ? ['*']
        : (Array.isArray(acl?.features) ? acl.features : [])
    } catch (err) {
      // A failed ACL load leaves `userFeatures` empty, which only makes the guard
      // below stricter — it can deny, never grant.
      reportTelemetryError(err, {
        module: 'channel_discord',
        code: 'channel_discord.channel_access_acl_failed',
      })
      userFeatures = []
    }
  }

  try {
    if (mode === 'manage') {
      assertCanManageChannel(channel, userId, userFeatures, 'communication_channels.manage')
    } else {
      assertCanAccessChannel(channel, userId, userFeatures)
    }
  } catch (err) {
    if (err instanceof ChannelAccessDeniedError) return channelNotFound()
    throw err
  }

  return {
    channel,
    organizationScope: scope,
    organizationIds: scopedOrganizationIds,
    rbacOrganizationId: targetOrganizationId,
  }
}
