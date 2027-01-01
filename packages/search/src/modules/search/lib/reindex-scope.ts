import type { EntityManager } from '@mikro-orm/postgresql'
import type { AwilixContainer } from 'awilix'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import {
  isSelectionRejectedByFeatureScope,
  resolveFeatureScopedOrganizationIds,
  resolveOrganizationScopeForRequest,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import { isExplicitlyEmptyOrganizationScope } from '@open-mercato/shared/lib/auth/organizationScope'
import { tryResolve } from './tryResolve'

export const FULLTEXT_REINDEX_FEATURES = ['search.reindex']

export async function resolveReindexOrganizationScope(
  container: AwilixContainer,
  em: EntityManager,
  request: Request,
  auth: NonNullable<AuthContext>,
  tenantId: string,
  requiredFeatures: readonly string[] = FULLTEXT_REINDEX_FEATURES,
) {
  const rbac = tryResolve<RbacService>(container, 'rbacService')
  if (!rbac) return { ok: false as const, status: 503 as const }

  const scope = await resolveOrganizationScopeForRequest({ container, auth, request, tenantId })
  if (scope.selectionRejected && !isExplicitlyEmptyOrganizationScope(scope) && !isSelectionRejectedByFeatureScope(scope)) {
    return { ok: false as const, status: 403 as const, selectionRejected: true as const }
  }
  if (scope.selectionRejected || scope.tenantId !== tenantId || scope.filterIds?.length === 0) {
    return { ok: false as const, status: 403 as const }
  }

  const featureOrganizationIds = await resolveFeatureScopedOrganizationIds({
    em,
    rbac,
    subject: auth.sub,
    tenantId,
    organizationIds: scope.filterIds,
    requiredFeatures,
  })
  const organizationIds = featureOrganizationIds ?? scope.filterIds
  if (organizationIds?.length === 0 || (scope.selectedId && organizationIds && !organizationIds.includes(scope.selectedId))) {
    return { ok: false as const, status: 403 as const }
  }

  const selectedOrganizationId = scope.selectedId ?? auth.orgId ?? null
  const organizationId = selectedOrganizationId && (organizationIds === null || organizationIds.includes(selectedOrganizationId))
    ? selectedOrganizationId
    : organizationIds?.length === 1 ? organizationIds[0] : null
  return { ok: true as const, organizationIds, organizationId, canRecreateTenantIndex: featureOrganizationIds === null && scope.allowedIds === null }
}

export function canReadReindexProgress(
  organizationIds: readonly string[] | null,
  jobOrganizationId: string | null | undefined,
): boolean {
  return organizationIds === null || (jobOrganizationId != null && organizationIds.includes(jobOrganizationId))
}
