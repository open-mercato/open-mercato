import type { AwilixContainer } from 'awilix'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isSuperAdminAuth } from '@open-mercato/shared/lib/auth/superAdmin'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import type { OrganizationReadScope, ReadScope } from '@open-mercato/shared/lib/auth/readScope'
import { unsafeCreateReadScope } from '@open-mercato/shared/lib/auth/readScopeUnsafe'
import { resolveFeatureCheckContext, type FeatureCheckContext } from './organizationScope'

export type ResolvedReadScope = {
  scope: ReadScope
  organizationId: string | null
  featureContext: FeatureCheckContext
}

export type DeriveReadScopeInput = {
  auth: AuthContext | null | undefined
  featureContext: FeatureCheckContext
  requestedOrganizationId?: string | null
}

export type ResolveReadScopeInput = {
  container: AwilixContainer
  auth: AuthContext | null | undefined
  request: Request
  requestedOrganizationId?: string | null
}

function resolveEffectiveOrganizationId(
  visibleOrganizationIds: readonly string[] | null,
  defaultOrganizationId: string | null,
  requestedOrganizationId: string | null | undefined,
): string | null {
  if (
    requestedOrganizationId
    && (visibleOrganizationIds === null || visibleOrganizationIds.includes(requestedOrganizationId))
  ) {
    return requestedOrganizationId
  }
  return defaultOrganizationId
}

function someOrganizations(ids: readonly string[]): OrganizationReadScope {
  return { kind: 'some', ids: ids as readonly [string, ...string[]] }
}

/**
 * Pure decision behind `resolveReadScope`: maps an auth context and its feature-check
 * context to the rows a read may return. Rules follow the spec
 * `2026-11-23-fail-closed-service-read-scope.md` (Step 1 and rules R1–R8); a restricted
 * caller (`allowedIds` is an array) never receives every organization.
 */
export function deriveReadScope(input: DeriveReadScopeInput): ResolvedReadScope {
  const { auth, featureContext } = input
  const visibleOrganizationIds = featureContext.scope.allowedIds ?? null
  const organizationId = resolveEffectiveOrganizationId(
    visibleOrganizationIds,
    featureContext.organizationId ?? null,
    input.requestedOrganizationId,
  )
  const resolve = (scope: ReadScope): ResolvedReadScope => ({ scope, organizationId, featureContext })
  const none = () => resolve(unsafeCreateReadScope({ kind: 'none' }))

  if (!auth) return none()
  const tenantId = auth.tenantId || null
  const superAdmin = isSuperAdminAuth(auth)
  if (!tenantId && !superAdmin) return none()
  if (isExplicitlyEmptyOrganizationScope(featureContext.scope)) return none()

  if (Array.isArray(visibleOrganizationIds)) {
    if (organizationId === null) {
      const organizations = someOrganizations(visibleOrganizationIds)
      return resolve(unsafeCreateReadScope(
        tenantId
          ? { kind: 'tenant', tenantId, organizations }
          : { kind: 'allTenants', organizations },
      ))
    }
    if (!visibleOrganizationIds.includes(organizationId)) return none()
  }

  const organizations: OrganizationReadScope = organizationId === null
    ? { kind: 'all' }
    : someOrganizations([organizationId])
  return resolve(unsafeCreateReadScope(
    tenantId
      ? { kind: 'tenant', tenantId, organizations }
      : { kind: 'allTenants', organizations },
  ))
}

/**
 * Resolves the `ReadScope` for a request handler. Reuses the request-bound feature-check
 * context (no extra query when the API dispatcher already resolved it).
 */
export async function resolveReadScope(input: ResolveReadScopeInput): Promise<ResolvedReadScope> {
  const { container, auth, request } = input
  const featureContext = await resolveFeatureCheckContext({ container, auth, request })
  return deriveReadScope({ auth, featureContext, requestedOrganizationId: input.requestedOrganizationId })
}
