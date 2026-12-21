import { NextResponse } from 'next/server'
import type { AwilixContainer } from 'awilix'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import {
  resolveOrganizationScopeForRequest,
  type OrganizationScope,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import {
  resolveOrganizationScopeFilter,
  type OrganizationScopeFilter,
} from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'

export type ResolvedChannelRequestOrgScope = {
  ok: true
  scope: OrganizationScope
  orgFilter: OrganizationScopeFilter
  /**
   * Fail-closed single organization id for the request:
   * - `null` when the resolved scope is explicitly empty
   * - `scope.selectedId` when an organization is selected
   * - `auth.orgId` only when it falls inside `allowedIds` / `filterIds`
   * - the sole entry of `allowedIds` when home org is out of scope
   * - `null` otherwise (e.g. super-admin viewing "All organizations")
   */
  organizationId: string | null
  isEmpty: boolean
}

export type RejectedChannelRequestOrgScope = {
  ok: false
  response: Response
}

export type ChannelRequestOrgScopeResult =
  | ResolvedChannelRequestOrgScope
  | RejectedChannelRequestOrgScope

function isIdAllowedByScope(scope: OrganizationScope, orgId: string): boolean {
  if (Array.isArray(scope.allowedIds) && !scope.allowedIds.includes(orgId)) return false
  if (Array.isArray(scope.filterIds) && !scope.filterIds.includes(orgId)) return false
  return true
}

/**
 * Resolve the caller's selected organization scope for communication_channels
 * mutating/action routes (#5077). Fails closed on rejected selections, tenant
 * mismatches, and home orgs outside the caller's allowed scope.
 */
export async function resolveChannelRequestOrgScope(params: {
  container: AwilixContainer
  auth: NonNullable<AuthContext>
  request: Request
}): Promise<ChannelRequestOrgScopeResult> {
  const { container, auth, request } = params
  const scope = await resolveOrganizationScopeForRequest({ container, auth, request })
  if (scope.selectionRejected || (scope.tenantId && auth.tenantId && scope.tenantId !== auth.tenantId)) {
    return {
      ok: false,
      response: NextResponse.json({ error: 'Invalid organization scope' }, { status: 400 }),
    }
  }

  const orgFilter = resolveOrganizationScopeFilter(scope, auth)
  const isEmpty = isExplicitlyEmptyOrganizationScope(scope)

  let organizationId: string | null = null
  if (!isEmpty) {
    if (scope.selectedId) {
      organizationId = scope.selectedId
    } else if (auth.orgId && isIdAllowedByScope(scope, auth.orgId)) {
      organizationId = auth.orgId
    } else if (Array.isArray(scope.allowedIds) && scope.allowedIds.length === 1) {
      organizationId = scope.allowedIds[0]
    }
  }

  return {
    ok: true,
    scope,
    orgFilter,
    organizationId,
    isEmpty,
  }
}

/**
 * Non-calendar personal channels stay strictly within the caller's selected org
 * scope when a specific organization is selected; tenant-wide (`userId == null`)
 * and calendar channels are allowed across their permitted organization filter
 * (including org-less calendar channels).
 */
export function isOutOfScopeOrglessPersonalChannel(
  channel: { organizationId?: string | null; channelType?: string; userId?: string | null },
  selectedOrganizationId: string | null,
): boolean {
  return (
    (channel.organizationId ?? null) === null &&
    channel.channelType !== 'calendar' &&
    channel.userId != null &&
    selectedOrganizationId !== null
  )
}

/**
 * Build command execution organization context fields from a resolved request
 * org scope and the effective target organization id (usually the loaded
 * record's own `organizationId`, falling back to `resolved.organizationId`).
 */
export function buildChannelCommandOrgContext(
  resolved: ResolvedChannelRequestOrgScope,
  targetOrganizationId: string | null,
) {
  return {
    organizationScope: resolved.scope,
    selectedOrganizationId: targetOrganizationId,
    organizationIds:
      resolved.orgFilter.organizationIds ?? (targetOrganizationId ? [targetOrganizationId] : null),
  }
}
