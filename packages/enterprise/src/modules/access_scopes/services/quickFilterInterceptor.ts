import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CacheStrategy } from '@open-mercato/cache'
import type { RowAccessTerm } from '@open-mercato/shared/lib/access'
import type {
  InterceptorBeforeResult,
  InterceptorContext,
  InterceptorRequest,
} from '@open-mercato/shared/lib/crud/api-interceptor'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveRegisteredEntityTableName } from '@open-mercato/shared/lib/query/engine'
import { getAccessScopeEntityBindings, type AccessScopeEntityBindings } from '../lib/registry'
import {
  ACCESS_SCOPE_QUICK_FILTER_PARAM,
  buildQuickFilterTerm,
  parseQuickFilterView,
  QUICK_FILTER_MATCH_NONE,
  type AccessScopeQuickFilterTarget,
} from '../lib/quickFilters'
import type { RelationshipHierarchyReach } from '../lib/rowAccess'
import { createReportingReachLoader, type ReportingCapsConfigService } from './reportingLines'

export type QuickFilterDeps = {
  bindingsOf: (entityId: string) => AccessScopeEntityBindings | null
  tableOf: (container: AwilixContainer, entityId: string) => string | null
  resolveSubjectUserId: (container: AwilixContainer, principalId: string, tenantId: string) => Promise<string | null>
  resolveReach: (container: AwilixContainer, tenantId: string, userId: string) => Promise<RelationshipHierarchyReach>
}

type RelationshipSubjectRbac = {
  resolveRelationshipBroadScope?: (
    principalId: string,
    feature: string | null,
    input: { tenantId: string | null },
  ) => Promise<{ subjectId: string | null }>
}

function resolveEm(container: AwilixContainer): EntityManager | null {
  return tryResolve<EntityManager>(container, 'em') ?? null
}

const defaultTableOf: QuickFilterDeps['tableOf'] = (container, entityId) => {
  const em = resolveEm(container)
  return em ? resolveRegisteredEntityTableName(em, entityId) : null
}

const defaultResolveSubjectUserId: QuickFilterDeps['resolveSubjectUserId'] = async (container, principalId, tenantId) => {
  const rbac = tryResolve<RelationshipSubjectRbac>(container, 'rbacService')
  if (typeof rbac?.resolveRelationshipBroadScope !== 'function') return principalId
  const broad = await rbac.resolveRelationshipBroadScope(principalId, null, { tenantId })
  return broad.subjectId
}

const defaultResolveReach: QuickFilterDeps['resolveReach'] = (container, tenantId, userId) => createReportingReachLoader({
  resolveEm: () => resolveEm(container),
  resolveConfig: () => tryResolve<ReportingCapsConfigService>(container, 'moduleConfigService'),
  resolveCache: () => tryResolve<CacheStrategy>(container, 'cache'),
})(tenantId, userId)

export const defaultQuickFilterDeps: QuickFilterDeps = {
  bindingsOf: getAccessScopeEntityBindings,
  tableOf: defaultTableOf,
  resolveSubjectUserId: defaultResolveSubjectUserId,
  resolveReach: defaultResolveReach,
}

function narrowTo(query: Record<string, unknown>, term: RowAccessTerm): InterceptorBeforeResult {
  return {
    ok: true,
    query: { ...query, [ACCESS_SCOPE_QUICK_FILTER_PARAM]: undefined },
    accessTerms: [term],
  }
}

export function createQuickFilterBefore(target: AccessScopeQuickFilterTarget, deps: QuickFilterDeps = defaultQuickFilterDeps) {
  return async (request: InterceptorRequest, context: InterceptorContext): Promise<InterceptorBeforeResult> => {
    const query = request.query ?? {}
    const view = parseQuickFilterView(query[ACCESS_SCOPE_QUICK_FILTER_PARAM])
    if (view === undefined) return { ok: true }
    if (view === null) {
      const { translate } = await resolveTranslations()
      return { ok: false, statusCode: 400, message: translate('access_scopes.errors.invalidQuickFilter', 'Unknown quick filter.') }
    }
    const binding = deps.bindingsOf(target.entityId)?.relationship ?? null
    const tenantId = context.tenantId || null
    const principalId = context.auth?.sub ?? context.userId
    if (!binding || !tenantId || !principalId) return narrowTo(query, QUICK_FILTER_MATCH_NONE)
    const userId = await deps.resolveSubjectUserId(context.container, principalId, tenantId)
    if (!userId) return narrowTo(query, QUICK_FILTER_MATCH_NONE)
    const hierarchy = view === 'reports' && binding.hierarchy
      ? await deps.resolveReach(context.container, tenantId, userId)
      : undefined
    const term = buildQuickFilterTerm(target.entityId, binding, view, { userId, tenantId, ...(hierarchy ? { hierarchy } : {}) }, {
      tableOf: (entityId) => deps.tableOf(context.container, entityId),
    })
    return narrowTo(query, term)
  }
}
