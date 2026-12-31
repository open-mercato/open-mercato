import { NextResponse } from 'next/server'
import type { AwilixContainer } from 'awilix'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isUnrestrictedOrganizationScope } from '@open-mercato/shared/lib/auth/organizationAccess'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { isAllOrganizationsSelection } from '@open-mercato/core/modules/directory/constants'
import { parseSelectedOrganizationCookie } from '@open-mercato/core/modules/directory/utils/scopeCookies'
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
   * - `null` when an unrestricted principal explicitly selected `__all__`
   * - `auth.orgId` only when it falls inside `allowedIds` / `filterIds`
   * - the sole entry of `allowedIds` when home org is out of scope
   * - `null` otherwise (e.g. super-admin viewing "All organizations")
   */
  organizationId: string | null
  isEmpty: boolean
  /**
   * True when the caller is scoped to a concrete organization OR to a finite
   * allowed organization set — org-less non-calendar personal channels stay
   * hidden for all such callers.
   */
  restrictOrglessPersonal: boolean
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

async function localizedErrorResponse(key: string, fallback: string, status: number): Promise<Response> {
  const { translate } = await resolveTranslations()
  return NextResponse.json({ error: translate(key, fallback) }, { status })
}

export function channelNotFoundResponse(): Promise<Response> {
  return localizedErrorResponse('communication_channels.detail.notFound', 'Channel not found', 404)
}

export function invalidOrganizationScopeResponse(): Promise<Response> {
  return localizedErrorResponse(
    'communication_channels.errors.invalidOrganizationScope',
    'Invalid organization scope',
    400,
  )
}

export function noOrganizationScopeResponse(): Promise<Response> {
  return localizedErrorResponse(
    'communication_channels.errors.noOrganizationScope',
    'No organization scope',
    400,
  )
}

export function organizationAccessDeniedResponse(): Promise<Response> {
  return localizedErrorResponse(
    'communication_channels.errors.organizationAccessDenied',
    'Organization access is denied',
    403,
  )
}

export function selectOrganizationToConnectResponse(): Promise<Response> {
  return localizedErrorResponse(
    'communication_channels.errors.selectOrganizationToConnect',
    'Select an organization to connect a channel',
    400,
  )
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
      response: await invalidOrganizationScopeResponse(),
    }
  }

  const orgFilter = resolveOrganizationScopeFilter(scope, auth)
  const isEmpty = isExplicitlyEmptyOrganizationScope(scope)
  const explicitAllOrgs =
    isAllOrganizationsSelection(parseSelectedOrganizationCookie(request.headers.get('cookie'))) &&
    scope.allowedIds === null

  let organizationId: string | null = null
  if (!isEmpty) {
    if (scope.selectedId) {
      organizationId = scope.selectedId
    } else if (explicitAllOrgs) {
      organizationId = null
    } else if (auth.orgId && isIdAllowedByScope(scope, auth.orgId)) {
      organizationId = auth.orgId
    } else if (Array.isArray(scope.allowedIds) && scope.allowedIds.length === 1) {
      organizationId = scope.allowedIds[0]
    }
  }

  const restrictOrglessPersonal =
    organizationId !== null || Array.isArray(scope.allowedIds)

  return {
    ok: true,
    scope,
    orgFilter,
    organizationId,
    isEmpty,
    restrictOrglessPersonal,
  }
}

/**
 * Non-calendar personal channels stay strictly within the caller's org scope
 * when a specific organization is selected OR the caller is restricted to a
 * finite set of organizations; tenant-wide (`userId == null`) and calendar
 * channels are allowed across their permitted organization filter (including
 * org-less calendar channels).
 */
export function isOutOfScopeOrglessPersonalChannel(
  channel: { organizationId?: string | null; channelType?: string; userId?: string | null },
  scopeOrOrgId: ResolvedChannelRequestOrgScope | string | null,
): boolean {
  const restricted =
    typeof scopeOrOrgId === 'object' && scopeOrOrgId !== null
      ? scopeOrOrgId.restrictOrglessPersonal
      : scopeOrOrgId !== null
  return (
    (channel.organizationId ?? null) === null &&
    channel.channelType !== 'calendar' &&
    channel.userId != null &&
    restricted
  )
}

/**
 * Overlay the resolved target organization onto `auth` so mutation guards
 * (`validateRouteMutationGuard` → `runRouteMutationGuards`) evaluate against
 * the selected/target organization instead of stale `auth.orgId`.
 */
export function withScopedAuthOrg<T extends NonNullable<AuthContext>>(
  auth: T,
  targetOrganizationId: string | null,
): T {
  return { ...auth, orgId: targetOrganizationId }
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

type FeatureOrgAccessRbacServiceLike = {
  resolveFeatureOrganizationAccess?: (
    userId: string,
    features: readonly string[],
    input: { tenantId: string | null },
  ) => Promise<{ unrestricted: boolean }>
}

/**
 * Returns true when the resolved channel request scope has a non-empty tenant
 * and unrestricted access to all organizations (`allowedIds === null`).
 *
 * Relies on the freshly resolved ACL (`scope.allowedIds === null`), never a
 * stale JWT `isSuperAdmin` claim.
 */
export function hasUnrestrictedChannelOrganizationScope(
  resolved: ResolvedChannelRequestOrgScope,
): boolean {
  if (resolved.isEmpty) return false
  if (typeof resolved.scope.tenantId !== 'string' || resolved.scope.tenantId.trim().length === 0) {
    return false
  }
  return isUnrestrictedOrganizationScope({
    isSuperAdmin: false,
    allowedOrganizationIds: resolved.scope.allowedIds,
  })
}

/**
 * Verifies that the caller may mutate or delete a tenant-wide org-less channel
 * (`organization_id IS NULL`): requires unrestricted organization scope in the
 * resolved tenant, plus defense-in-depth verification via
 * `rbacService.resolveFeatureOrganizationAccess` (required; fails closed if
 * unavailable) so a caller with an unrelated all-org role plus an org-limited
 * admin role cannot bypass organization boundaries.
 *
 * An all-org tenant admin who selected one organization in the top switcher
 * still has `scope.allowedIds === null`, so key rotation and other tenant-wide
 * writes keep working from any selected organization.
 */
export async function hasTenantWideChannelWriteAccess(params: {
  container: AwilixContainer
  auth: NonNullable<AuthContext>
  orgScope: ResolvedChannelRequestOrgScope
  requiredFeatures: readonly string[]
}): Promise<boolean> {
  const { container, auth, orgScope, requiredFeatures } = params
  if (!hasUnrestrictedChannelOrganizationScope(orgScope)) {
    return false
  }
  const tenantId = orgScope.scope.tenantId
  const userId = typeof auth.sub === 'string' && auth.sub.trim().length > 0 ? auth.sub.trim() : null
  if (!tenantId || !userId) return false

  let rbacService: FeatureOrgAccessRbacServiceLike | null = null
  const hasRegistration = (container as { hasRegistration?: (key: string) => boolean }).hasRegistration
  try {
    rbacService = typeof hasRegistration === 'function'
      ? (tryResolve<FeatureOrgAccessRbacServiceLike>(container, 'rbacService') ?? null)
      : ((container.resolve('rbacService', { allowUnregistered: true }) as FeatureOrgAccessRbacServiceLike | null | undefined) ?? null)
  } catch (err) {
    reportTelemetryError(err, {
      module: 'communication_channels',
      code: 'communication_channels.tenant_wide_write_rbac_resolve_failed',
    })
    return false
  }

  if (!rbacService || typeof rbacService.resolveFeatureOrganizationAccess !== 'function') {
    return false
  }
  try {
    const access = await rbacService.resolveFeatureOrganizationAccess(userId, requiredFeatures, {
      tenantId,
    })
    return access.unrestricted === true
  } catch (err) {
    reportTelemetryError(err, {
      module: 'communication_channels',
      code: 'communication_channels.tenant_wide_write_access_check_failed',
    })
    return false
  }
}
