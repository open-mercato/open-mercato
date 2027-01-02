import type { EntityManager } from '@mikro-orm/postgresql'
import type { CacheStrategy } from '@open-mercato/cache'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import type { OrganizationScope } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { resolveRouteRecordReadGuard } from '@open-mercato/shared/lib/access/route'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { InterceptorContext } from '@open-mercato/shared/lib/crud/api-interceptor'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import type { AnalyticsRegistry } from '../services/analyticsRegistry'
import { buildWidgetDataCachePartitionKey, createWidgetDataService, type WidgetDataRequest } from '../services/widgetDataService'
import { isUnresolvedScopeSentinel, resolveAuthorizedMultiOrgScope } from './authorizedOrgScope'
import { resolveOptionalBaseCurrencyResolver } from './optionalBaseCurrency'
import { resolveWeekStartsOnScope } from './weekStartsOnScope'
import { resolveEntityApprovedOrganizationScope } from './widgetDataBatch'
import { runWidgetDataBeforeInterceptors } from './widgetDataInterceptors'

/** One request may aggregate several entities with different allowed organizations. */
export async function createDashboardDataReader(
  request: Request,
  container: AppContainer,
  em: EntityManager,
  auth: NonNullable<AuthContext>,
  tenantId: string,
  scope: OrganizationScope | null,
) {
  const registry = container.resolve<AnalyticsRegistry>('analyticsRegistry')
  const rbacService = container.resolve<RbacService>('rbacService')
  let organizationIds: string[] | undefined = []
  let rbacOrganizationId: string | null = null
  let effectiveScope: OrganizationScope | null = scope
  let scopedAuth: NonNullable<AuthContext> = auth
  if (scope && !scope.selectionRejected && !isUnresolvedScopeSentinel(scope)) {
    try {
      const resolved = resolveAuthorizedMultiOrgScope({
        scope,
        auth,
        request,
        emptyScopeBehavior: 'empty',
      })
      organizationIds = resolved.organizationIds ?? undefined
      rbacOrganizationId = resolved.selectedOrganizationId
      effectiveScope = resolved.organizationScope
      scopedAuth = resolved.scopedAuth
    } catch (err) {
      if (!isCrudHttpError(err)) throw err
      organizationIds = []
      rbacOrganizationId = null
    }
  }
  const recordAccess = resolveRouteRecordReadGuard(container, { request, auth: scopedAuth })
  const cache = recordAccess.isActive ? undefined : container.resolve<CacheStrategy>('cache')
  const calendar = await resolveWeekStartsOnScope(container, tenantId)
  const currency = resolveOptionalBaseCurrencyResolver(container)
  const grants = new Map<string | null, Promise<string[]>>()

  async function resolveReader(entityType: string, extraFeatures: readonly string[]) {
    const required = registry.getRequiredFeatures(entityType)
    if (required === null || organizationIds?.length === 0 || effectiveScope?.selectionRejected) return null
    const approved = await resolveEntityApprovedOrganizationScope({
      em, rbacService, subject: auth.sub, tenantId, organizationIds, rbacOrganizationId,
      requiredFeatures: [...required, ...extraFeatures],
      legacyFeatureSets: registry.getLegacyRequiredFeatures?.(entityType)?.map((set) => [...set, ...extraFeatures]),
    })
    if (!approved.allowed) return null
    const ids = approved.organizationIds
    const selected = ids?.length === 1 ? ids[0] : null
    const organizationId = selected ?? rbacOrganizationId
    let features = grants.get(organizationId)
    if (!features) {
      features = rbacService.getGrantedFeatures(auth.sub, { tenantId, organizationId })
      grants.set(organizationId, features)
    }
    const userFeatures = await features
    const cachePartitionKey = buildWidgetDataCachePartitionKey({
      actorUserId: auth.sub,
      userFeatures,
      isSuperAdmin: typeof auth.isSuperAdmin === 'boolean' ? auth.isSuperAdmin : null,
    })
    const service = createWidgetDataService(
      em,
      { tenantId, organizationIds: ids, actorUserId: auth.sub, cachePartitionKey, ...calendar },
      registry, cache, currency, recordAccess,
    )
    return {
      partition: { entityType, organizationIds: ids, cachePartitionKey },
      service,
      authorize(input: WidgetDataRequest) {
        const context: InterceptorContext = {
          em, container, userId: auth.sub, tenantId, auth: scopedAuth, userFeatures,
          organizationId: organizationId ?? '',
          organizationIds: ids ?? null,
          metadata: {
            authenticatedScope: {
              auth: scopedAuth,
              organizationScope: { ...effectiveScope, filterIds: ids ?? null },
              selectedOrganizationId: selected,
              organizationIds: ids,
            },
          },
        }
        return runWidgetDataBeforeInterceptors(request, structuredClone(input), context)
      },
    }
  }

  const readers = new Map<string, ReturnType<typeof resolveReader>>()
  function forEntity(entityType: string, extraFeatures: readonly string[] = []) {
    const key = JSON.stringify([entityType, extraFeatures])
    const pending = readers.get(key)
    if (pending) return pending
    const reader = resolveReader(entityType, extraFeatures)
    readers.set(key, reader)
    return reader
  }

  return { forEntity, cache, calendar }
}
