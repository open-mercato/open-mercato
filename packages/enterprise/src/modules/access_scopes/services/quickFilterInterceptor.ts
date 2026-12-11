import type { AwilixContainer } from 'awilix'
import type { Kysely } from 'kysely'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CacheStrategy } from '@open-mercato/cache'
import {
  ACCESS_SCOPE_QUERY_HOOK_DI_KEY,
  compileRowAccessDecisionSql,
  compileRowAccessTermSql,
  type AccessScopeQueryHook,
  type PrincipalAccessSubject,
  type RowAccessDecision,
  type RowAccessTerm,
} from '@open-mercato/shared/lib/access'
import type {
  InterceptorBeforeResult,
  InterceptorContext,
  InterceptorRequest,
} from '@open-mercato/shared/lib/crud/api-interceptor'
import { MAX_IDS_PER_REQUEST } from '@open-mercato/shared/lib/crud/ids'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { resolveRegisteredEntityTableName } from '@open-mercato/shared/lib/query/engine'
import { getAccessScopeEntityBindings, type AccessScopeEntityBindings } from '../lib/registry'
import {
  ACCESS_SCOPE_QUICK_FILTER_PARAM,
  buildQuickFilterTerm,
  intersectQuickFilterIds,
  parseQuickFilterView,
  QUICK_FILTER_NO_MATCH_ID,
  type AccessScopeQuickFilterTarget,
} from '../lib/quickFilters'
import { resolveManifestRouteFeatures, type RouteFeatureResolver } from '../lib/recordInterceptors'
import type { RelationshipHierarchyReach } from '../lib/rowAccess'
import { createReportingReachLoader, type ReportingCapsConfigService } from './reportingLines'
import { tableHasColumn } from '../lib/tableColumns'

export type QuickFilterIdQuery = {
  table: string
  tenantId: string
  term: RowAccessTerm
  decision: RowAccessDecision
  limit: number
}

export type QuickFilterDeps = {
  bindingsOf: (entityId: string) => AccessScopeEntityBindings | null
  resolveRouteFeatures: RouteFeatureResolver
  tableOf: (container: AwilixContainer, entityId: string) => string | null
  decide: (container: AwilixContainer, entityId: string, subject: PrincipalAccessSubject) => Promise<RowAccessDecision>
  resolveSubjectUserId: (container: AwilixContainer, principalId: string, tenantId: string) => Promise<string | null>
  resolveReach: (container: AwilixContainer, tenantId: string, userId: string) => Promise<RelationshipHierarchyReach>
  runIdQuery: (container: AwilixContainer, query: QuickFilterIdQuery) => Promise<string[]>
}

type RelationshipSubjectRbac = {
  resolveRelationshipBroadScope?: (
    principalId: string,
    feature: string | null,
    input: { tenantId: string | null },
  ) => Promise<{ subjectId: string | null }>
}

const QUICK_FILTER_ALIAS = 'qf'

function resolveEm(container: AwilixContainer): EntityManager | null {
  return tryResolve<EntityManager>(container, 'em') ?? null
}

const defaultTableOf: QuickFilterDeps['tableOf'] = (container, entityId) => {
  const em = resolveEm(container)
  return em ? resolveRegisteredEntityTableName(em, entityId) : null
}

const defaultDecide: QuickFilterDeps['decide'] = async (container, entityId, subject) => {
  const hook = tryResolve<AccessScopeQueryHook>(container, ACCESS_SCOPE_QUERY_HOOK_DI_KEY)
  if (!hook || typeof hook.decide !== 'function') return { kind: 'deny', reason: 'access_scopes.hook_unavailable' }
  if (!hook.governs(entityId)) return { kind: 'unrestricted' }
  return hook.decide(entityId, subject)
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

const defaultRunIdQuery: QuickFilterDeps['runIdQuery'] = async (container, query) => {
  const em = resolveEm(container)
  if (!em || typeof em.getKysely !== 'function') {
    throw new Error('[internal] access_scopes quick filters require an EntityManager exposing getKysely()')
  }
  const database = em.getKysely() as unknown as Kysely<Record<string, Record<string, unknown>>>
  const options = { alias: QUICK_FILTER_ALIAS }
  const access = compileRowAccessDecisionSql(query.decision, options)
  let builder = database
    .selectFrom(`${query.table} as ${QUICK_FILTER_ALIAS}`)
    .select(`${QUICK_FILTER_ALIAS}.id as id`)
    .where(`${QUICK_FILTER_ALIAS}.tenant_id`, '=', query.tenantId)
    .where(compileRowAccessTermSql(query.term, options))
  if (access) builder = builder.where(access)
  if (tableHasColumn(em, query.table, 'deleted_at')) builder = builder.where(`${QUICK_FILTER_ALIAS}.deleted_at`, 'is', null)
  const rows = await builder.orderBy(`${QUICK_FILTER_ALIAS}.id`).limit(query.limit).execute()
  return rows.map((row) => String(row.id))
}

export const defaultQuickFilterDeps: QuickFilterDeps = {
  bindingsOf: getAccessScopeEntityBindings,
  resolveRouteFeatures: resolveManifestRouteFeatures,
  tableOf: defaultTableOf,
  decide: defaultDecide,
  resolveSubjectUserId: defaultResolveSubjectUserId,
  resolveReach: defaultResolveReach,
  runIdQuery: defaultRunIdQuery,
}

function withIds(query: Record<string, unknown>, ids: readonly string[]): Record<string, unknown> {
  return {
    ...query,
    [ACCESS_SCOPE_QUICK_FILTER_PARAM]: undefined,
    ids: ids.length > 0 ? ids.join(',') : QUICK_FILTER_NO_MATCH_ID,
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
    if (!binding || !tenantId || !principalId) return { ok: true, query: withIds(query, []) }
    const table = deps.tableOf(context.container, target.entityId)
    const userId = await deps.resolveSubjectUserId(context.container, principalId, tenantId)
    if (!table || !userId) return { ok: true, query: withIds(query, []) }
    const subject: PrincipalAccessSubject = {
      kind: 'principal',
      userId: principalId,
      tenantId,
      apiKeyId: context.auth?.isApiKey === true ? context.auth.keyId ?? null : null,
      requiredFeatures: context.requireFeatures !== undefined
        ? [...context.requireFeatures]
        : await deps.resolveRouteFeatures(target.routePath, 'GET'),
      effectiveOrganizationId: context.effectiveOrganizationId ?? (context.organizationId || null),
    }
    const decision = await deps.decide(context.container, target.entityId, subject)
    if (decision.kind === 'deny') return { ok: true, query: withIds(query, []) }
    const hierarchy = view === 'reports' && binding.hierarchy
      ? await deps.resolveReach(context.container, tenantId, userId)
      : undefined
    const term = buildQuickFilterTerm(target.entityId, binding, view, { userId, tenantId, ...(hierarchy ? { hierarchy } : {}) }, {
      tableOf: (entityId) => deps.tableOf(context.container, entityId),
    })
    const matched = await deps.runIdQuery(context.container, { table, tenantId, term, decision, limit: MAX_IDS_PER_REQUEST })
    return { ok: true, query: withIds(query, intersectQuickFilterIds(matched, query.ids)) }
  }
}
