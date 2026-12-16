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
import type { ChannelAdapter } from './adapter'

const CALENDAR_CONNECT_FEATURE = 'calendar_sync.connect'

/**
 * Returns additional RBAC features (beyond `communication_channels.connect_user_channel`)
 * required to connect, reconnect, or manage a per-user channel for this adapter.
 *
 * Calendar providers declare `requiredConnectFeatures` on their adapter; as defense in
 * depth, any `channelType === 'calendar'` adapter always requires `calendar_sync.connect`.
 */
export function resolveProviderRequiredConnectFeatures(
  adapter: Pick<ChannelAdapter, 'channelType' | 'requiredConnectFeatures'> | null | undefined,
): string[] {
  const features = new Set<string>()
  if (Array.isArray(adapter?.requiredConnectFeatures)) {
    for (const feature of adapter.requiredConnectFeatures) {
      if (typeof feature === 'string' && feature.trim().length > 0) {
        features.add(feature.trim())
      }
    }
  }
  if (adapter?.channelType === 'calendar') {
    features.add(CALENDAR_CONNECT_FEATURE)
  }
  return Array.from(features)
}

/**
 * Presentation-boundary classifier: calendar-only channels live in Calendar Hub
 * rather than the generic Communication Channels table.
 */
export function isCalendarOnlyChannelType(channelType: string | null | undefined): boolean {
  return channelType === 'calendar'
}

export type ValidatedOAuthOrganizationScope = {
  organizationId: string | null
  rejected: boolean
  empty: boolean
  scope: OrganizationScope
  filter: OrganizationScopeFilter
}

/**
 * Resolves and validates the caller's active organization scope for OAuth
 * initiate, callback, and status routes through the directory scope resolver
 * (never trusting raw `om_selected_org` cookies).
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
  const filter = resolveOrganizationScopeFilter(scope, auth)

  if (scope.selectionRejected || (scope.tenantId && auth?.tenantId && scope.tenantId !== auth.tenantId)) {
    return {
      organizationId: null,
      rejected: true,
      empty: false,
      scope,
      filter,
    }
  }

  if (isExplicitlyEmptyOrganizationScope(scope)) {
    return {
      organizationId: null,
      rejected: false,
      empty: true,
      scope,
      filter,
    }
  }

  const candidate =
    scope.selectedId ??
    resolveActiveOrganizationId(auth as { orgId?: string | null; actorOrgId?: unknown; tenantId?: string | null; actorTenantId?: unknown }) ??
    null

  if (candidate && scope.filterIds && !scope.filterIds.includes(candidate)) {
    return {
      organizationId: null,
      rejected: true,
      empty: false,
      scope,
      filter,
    }
  }
  if (candidate && scope.allowedIds && !scope.allowedIds.includes(candidate)) {
    return {
      organizationId: null,
      rejected: true,
      empty: false,
      scope,
      filter,
    }
  }

  return {
    organizationId: candidate,
    rejected: false,
    empty: false,
    scope,
    filter,
  }
}
