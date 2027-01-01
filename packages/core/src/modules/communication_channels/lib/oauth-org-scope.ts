import type { AwilixContainer } from 'awilix'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import {
  isExplicitlyEmptyOrganizationScope,
  resolveActiveOrganizationId,
} from '@open-mercato/shared/lib/auth/organizationScope'
import {
  resolveOrganizationScopeForRequest,
  type OrganizationScope,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import {
  resolveOrganizationScopeFilter,
  type OrganizationScopeFilter,
} from '@open-mercato/core/modules/directory/utils/organizationScopeFilter'
import { isCalendarOnlyChannelType } from './provider-policy'

export type ValidatedOAuthOrganizationScope = {
  organizationId: string | null
  /** True when no single organization is explicitly selected (e.g. "All organizations"). */
  isAllOrganizations: boolean
  /** True when no single organization is selected and the caller has unrestricted tenant-wide org access. */
  isUnrestrictedAllOrganizations: boolean
  /** Checks whether a concrete organization id is allowed within the resolved scope. */
  isOrganizationPermitted: (orgId: string) => boolean
  rejected: boolean
  empty: boolean
  scope: OrganizationScope
  filter: OrganizationScopeFilter
}

/**
 * Derives the active organization id for OAuth status/initiate/callback routes
 * solely from the validated organization scope — never reading raw `auth.orgId`.
 * Non-calendar (messaging) channels stay in profile/tenant-wide (`null`) scope
 * when an unrestricted caller operates under "All organizations".
 */
export function resolveOAuthActiveOrganizationId(
  validatedOrgScope: ValidatedOAuthOrganizationScope,
  channelType: string | undefined,
): string | null {
  if (!isCalendarOnlyChannelType(channelType) && validatedOrgScope.isUnrestrictedAllOrganizations) {
    return null
  }
  return validatedOrgScope.organizationId
}

/**
 * Server-only helper: resolves and validates the caller's active organization
 * scope for OAuth initiate, callback, and status routes through the directory
 * scope resolver (never trusting raw `om_selected_org` cookies).
 */
export async function resolveValidatedOrganizationScopeForOAuth(params: {
  container: AwilixContainer
  auth: AuthContext
  request: Request
}): Promise<ValidatedOAuthOrganizationScope> {
  const { container, auth, request } = params
  // Guard partial DI stubs in isolated unit tests that register a mock `rbacService`
  // without `loadAcl`: delegate with `rbacService -> null` so `resolveOrganizationScopeForRequest`
  // uses its built-in fallback while still rejecting malformed `om_selected_org` values.
  let scopeContainer = container
  try {
    const rbac = container.resolve<{ loadAcl?: unknown }>('rbacService')
    if (rbac && typeof rbac.loadAcl !== 'function') {
      scopeContainer = {
        ...container,
        resolve: ((token: string, opts?: unknown) =>
          token === 'rbacService' ? null : container.resolve(token, opts as never)) as AwilixContainer['resolve'],
      } as AwilixContainer
    }
  } catch {
    // Missing rbacService is already handled by resolveOrganizationScopeForRequest.
  }
  const scope = await resolveOrganizationScopeForRequest({ container: scopeContainer, auth, request })
  const filter = resolveOrganizationScopeFilter(scope, null)

  const isOrganizationPermitted = (orgId: string): boolean => {
    if (scope.filterIds && !scope.filterIds.includes(orgId)) return false
    if (scope.allowedIds && !scope.allowedIds.includes(orgId)) return false
    return true
  }

  if (scope.selectionRejected || (auth?.tenantId && scope.tenantId !== auth.tenantId)) {
    return {
      organizationId: null,
      isAllOrganizations: false,
      isUnrestrictedAllOrganizations: false,
      isOrganizationPermitted: () => false,
      rejected: true,
      empty: false,
      scope,
      filter,
    }
  }

  if (isExplicitlyEmptyOrganizationScope(scope)) {
    return {
      organizationId: null,
      isAllOrganizations: false,
      isUnrestrictedAllOrganizations: false,
      isOrganizationPermitted: () => false,
      rejected: false,
      empty: true,
      scope,
      filter,
    }
  }

  const normalizedSelectedId =
    typeof scope.selectedId === 'string' && scope.selectedId.trim().length > 0
      ? scope.selectedId.trim()
      : null
  const isAllOrganizations = normalizedSelectedId === null
  if (normalizedSelectedId !== null) {
    if (!isOrganizationPermitted(normalizedSelectedId)) {
      return {
        organizationId: null,
        isAllOrganizations: false,
        isUnrestrictedAllOrganizations: false,
        isOrganizationPermitted: () => false,
        rejected: true,
        empty: false,
        scope,
        filter,
      }
    }
    return {
      organizationId: normalizedSelectedId,
      isAllOrganizations: false,
      isUnrestrictedAllOrganizations: false,
      isOrganizationPermitted,
      rejected: false,
      empty: false,
      scope,
      filter,
    }
  }

  const isUnrestrictedAllOrganizations = scope.allowedIds === null && scope.filterIds === null
  if (!isUnrestrictedAllOrganizations) {
    return {
      organizationId: null,
      isAllOrganizations,
      isUnrestrictedAllOrganizations: false,
      isOrganizationPermitted,
      rejected: false,
      empty: false,
      scope,
      filter,
    }
  }

  const fallback =
    resolveActiveOrganizationId(
      auth as { orgId?: string | null; actorOrgId?: unknown; tenantId?: string | null; actorTenantId?: unknown },
    ) ?? null
  const organizationId = fallback && isOrganizationPermitted(fallback) ? fallback : null

  return {
    organizationId,
    isAllOrganizations,
    isUnrestrictedAllOrganizations: true,
    isOrganizationPermitted,
    rejected: false,
    empty: false,
    scope,
    filter,
  }
}
