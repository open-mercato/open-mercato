import type { AwilixContainer } from 'awilix'
import {
  canReadSearchEntity,
  resolveReadableEntityTypes,
  type SearchEntityAccessSubject,
  type SearchEntityConfigLookup,
} from '@open-mercato/shared/lib/search/entityAccess'
import type { SearchResult, SearchViewer } from '@open-mercato/shared/modules/search'
import type { RbacService } from '../../auth/services/rbacService'
import { resolveOrganizationScopeForRequest } from './organizationScope'

type ScopedAcl = Awaited<ReturnType<RbacService['loadAcl']>>
type SearchRbac = Pick<RbacService, 'loadAcl' | 'loadOrganizationAcls'>

export async function resolveSearchReadScope(
  viewer: SearchViewer,
  options: { request?: Request; selectedId?: string | null } = {},
) {
  const { auth } = viewer
  const container = viewer.container as AwilixContainer
  if (!auth.sub || !auth.tenantId) return null

  const rbac = container.resolve<SearchRbac>('rbacService')
  const scope = await resolveOrganizationScopeForRequest({ container, auth, ...options })
  if (scope.tenantId !== auth.tenantId || scope.filterIds?.length === 0) return null

  const selectedId = scope.selectedId ?? null
  const organizationIds = scope.filterIds ?? (selectedId ? [selectedId] : null)
  if (organizationIds === null && scope.allowedIds !== null) return null

  const scopedAcls = organizationIds?.length === 1
    ? new Map([[organizationIds[0], await rbac.loadAcl(auth.sub, { tenantId: auth.tenantId, organizationId: organizationIds[0] })]])
    : await rbac.loadOrganizationAcls(auth.sub, auth.tenantId, organizationIds)
  const subjects = new Map<string | null, SearchEntityAccessSubject>()
  const candidates = organizationIds ? new Set(organizationIds) : null
  for (const [organizationId, acl] of scopedAcls) {
    if (candidates && (organizationId === null || !candidates.has(organizationId))) continue
    if (!isScopedAcl(acl, organizationId)) continue
    subjects.set(organizationId, { grantedFeatures: acl.features, isSuperAdmin: acl.isSuperAdmin })
  }
  if (!subjects.size) return null
  return { selectedId, subjects }
}

function isScopedAcl(acl: ScopedAcl, organizationId: string | null): boolean {
  if (!acl || typeof acl.isSuperAdmin !== 'boolean' || !Array.isArray(acl.features)) return false
  return acl.isSuperAdmin || acl.organizations === null || (
    Array.isArray(acl.organizations)
    && (acl.organizations.includes('__all__') || (organizationId !== null && acl.organizations.includes(organizationId)))
  )
}

type SearchReadScope = NonNullable<Awaited<ReturnType<typeof resolveSearchReadScope>>>

export function planScopedSearch(
  scope: SearchReadScope | null,
  lookup: SearchEntityConfigLookup,
  requestedEntityTypes?: string[],
  contextSubject?: SearchEntityAccessSubject,
) {
  if (!scope) return null

  const entityTypes = new Set<string>()
  const organizationIds: string[] = []
  let hasUnrestrictedEntityTypes = false
  let includeTenantWide = false
  for (const [organizationId, subject] of scope.subjects) {
    const readableTypes = resolveReadableEntityTypes(lookup, subject, requestedEntityTypes)
      ?.filter((entityType) => !contextSubject || canReadSearchEntity(entityType, lookup, contextSubject))
    if (readableTypes?.length === 0) continue
    if (readableTypes) {
      for (const entityType of readableTypes) entityTypes.add(entityType)
    } else {
      hasUnrestrictedEntityTypes = true
    }
    if (organizationId === null) includeTenantWide = true
    else organizationIds.push(organizationId)
  }
  if (!includeTenantWide && organizationIds.length === 0) return null

  const requested = requestedEntityTypes ? new Set(requestedEntityTypes) : null
  return {
    organizationIds: includeTenantWide ? undefined : organizationIds,
    entityTypes: hasUnrestrictedEntityTypes ? undefined : [...entityTypes],
    /**
     * Apply per-organization ACLs to SearchService results. With this plan's finite organization
     * filter, the service only returns results without an organization for verified global types.
     */
    filterResults(results: SearchResult[]): SearchResult[] {
      return results.filter((result) => {
        if (requested && !requested.has(result.entityId)) return false
        const organizationId = result.organizationId ?? null
        const subject = scope.subjects.get(organizationId)
          ?? (result.organizationId === null && !includeTenantWide
            ? scope.subjects.get(scope.selectedId)
            : undefined)
        return subject !== undefined
          && canReadSearchEntity(result.entityId, lookup, subject)
          && (!contextSubject || canReadSearchEntity(result.entityId, lookup, contextSubject))
      })
    },
  }
}

export function resolveSearchEntityOrganizationIds(
  scope: SearchReadScope | null,
  lookup: SearchEntityConfigLookup,
  entityType: string,
): string[] | undefined {
  const tenantSubject = scope?.subjects.get(null)
  if (tenantSubject?.isSuperAdmin && canReadSearchEntity(entityType, lookup, tenantSubject)) return undefined
  return [...(scope?.subjects ?? [])].flatMap(([organizationId, subject]) =>
    canReadSearchEntity(entityType, lookup, subject) ? [organizationId ?? ''] : [],
  )
}
