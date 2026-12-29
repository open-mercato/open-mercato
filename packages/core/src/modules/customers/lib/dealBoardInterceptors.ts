import type { AwilixContainer } from 'awilix'
import type { EntityManager as CoreEntityManager } from '@mikro-orm/core'
import type { EntityManager as PgEntityManager } from '@mikro-orm/postgresql'
import { getApiInterceptorsForRoute } from '@open-mercato/shared/lib/crud/interceptor-registry'
import { runApiInterceptorsBefore } from '@open-mercato/shared/lib/crud/interceptor-runner'
import type { RowAccessTerm } from '@open-mercato/shared/lib/access/types'
import { compileRowAccessTermsSql } from '@open-mercato/shared/lib/access/terms'
import { compileRowAccessPredicatePositional, type PositionalSqlFragment } from '@open-mercato/shared/lib/access/route'
import { parseExtensionHeaders } from '@open-mercato/shared/lib/umes/extension-headers'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { AuthContext } from '@open-mercato/shared/lib/auth/server'
import type { OrganizationScope } from '@open-mercato/core/modules/directory/utils/organizationScope'

const DEAL_LIST_ROUTE_PATH = 'customers/deals'
const DEAL_LIST_API_PATHNAME = '/api/customers/deals'
const UNASSIGNED_STAGE_ID = '__unassigned'
const NON_AGGREGATE_QUERY_KEYS = new Set(['page', 'pageSize', 'sortField', 'sortDir'])
const CALLER_IGNORED_LIST_ONLY_KEYS = new Set([
  'valueCurrency',
  'hasExpectedCloseAt',
  'pipelineStage',
  'id',
  'ids',
  'personEntityId',
  'companyEntityId',
  'exactOrganizationId',
  'exactTenantId',
])

type RbacServiceLike = {
  getGrantedFeatures?: (
    userId: string,
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<string[]>
}

export type DealBoardStageEvaluation = {
  stageId: string | null
  query: Record<string, unknown>
  accessTerms: RowAccessTerm[]
  queryChanged: boolean
}

export type DealBoardInterceptorResolution =
  | { kind: 'none' }
  | { kind: 'unchanged' }
  | { kind: 'blocked'; statusCode: number; body: Record<string, unknown> }
  | { kind: 'uniform'; query: Record<string, unknown>; accessTerms: RowAccessTerm[] }
  | { kind: 'perStage'; stages: DealBoardStageEvaluation[] }

export function hasDealListBeforeInterceptors(): boolean {
  return getApiInterceptorsForRoute(DEAL_LIST_ROUTE_PATH, 'GET')
    .some((entry) => typeof entry.interceptor.before === 'function')
}

function toInterceptorHeaders(headers: Headers): Record<string, string> {
  const output: Record<string, string> = {}
  headers.forEach((value, key) => {
    output[key] = value
  })
  return output
}

function cleanObject(value: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!value || typeof value !== 'object') return {}
  return Object.fromEntries(Object.entries(value).filter(([, current]) => current !== undefined))
}

function cloneQuery(value: Record<string, unknown>): Record<string, unknown> {
  try {
    return structuredClone(value)
  } catch (error) {
    reportTelemetryError(error, { module: 'customers', code: 'customers.deal_board_query_clone_failed' })
    throw error
  }
}

function normalizeForComparison(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeForComparison)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([, current]) => current !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, current]) => [key, normalizeForComparison(current)]),
  )
}

function canonicalize(value: unknown): string {
  return JSON.stringify(normalizeForComparison(value))
}

function stripNonAggregateKeys(
  query: Record<string, unknown>,
  unchangedStageId?: string,
  baseQuery?: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue
    if (NON_AGGREGATE_QUERY_KEYS.has(key)) continue
    if (key === 'pipelineStageId' && unchangedStageId !== undefined && value === unchangedStageId) continue
    if (
      CALLER_IGNORED_LIST_ONLY_KEYS.has(key)
      && baseQuery
      && canonicalize(value) === canonicalize(baseQuery[key])
    ) continue
    result[key] = value
  }
  return result
}

async function resolveUserFeatures(params: {
  container: AwilixContainer
  auth: NonNullable<AuthContext>
  tenantId: string
  organizationId: string | null
}): Promise<string[] | undefined> {
  try {
    const rbac = params.container.resolve<RbacServiceLike | undefined>('rbacService', { allowUnregistered: true })
    if (typeof rbac?.getGrantedFeatures !== 'function') return undefined
    return await rbac.getGrantedFeatures(params.auth.sub, {
      tenantId: params.tenantId,
      organizationId: params.organizationId,
    })
  } catch (error) {
    reportTelemetryError(error, { module: 'customers', code: 'customers.deal_board_feature_lookup_failed' })
    throw error
  }
}

async function fetchPipelineStageIds(params: {
  em: CoreEntityManager
  tenantId: string
  organizationIds: string[]
  pipelineId: string
  accessFragment: PositionalSqlFragment | null
}): Promise<Array<string | null>> {
  const orgPlaceholders = params.organizationIds.map(() => '?').join(',')
  const where: string[] = [
    'customer_deals.tenant_id = ?',
    `customer_deals.organization_id IN (${orgPlaceholders})`,
    'customer_deals.deleted_at IS NULL',
    'customer_deals.pipeline_id = ?',
  ]
  const values: Array<string | number | boolean> = [
    params.tenantId,
    ...params.organizationIds,
    params.pipelineId,
  ]
  if (params.accessFragment) {
    where.push(`(${params.accessFragment.sql})`)
    values.push(...params.accessFragment.parameters)
  }
  const rows = await params.em.getConnection().execute<Array<{ pipeline_stage_id: string | null }>>(
    `SELECT DISTINCT pipeline_stage_id
      FROM customer_deals
      WHERE ${where.join(' AND ')}
      ORDER BY pipeline_stage_id ASC NULLS LAST`,
    values,
  )
  const seen = new Set<string | null>()
  const stageIds: Array<string | null> = []
  for (const row of rows) {
    const stageId = typeof row.pipeline_stage_id === 'string' && row.pipeline_stage_id.trim().length > 0
      ? row.pipeline_stage_id
      : null
    if (seen.has(stageId)) continue
    seen.add(stageId)
    stageIds.push(stageId)
  }
  return stageIds
}

export function compileAccessTermsPositional(
  em: CoreEntityManager,
  accessTerms: RowAccessTerm[],
): PositionalSqlFragment | null {
  if (accessTerms.length === 0) return null
  const predicate = compileRowAccessTermsSql(accessTerms, { alias: 'customer_deals' })
  return compileRowAccessPredicatePositional(predicate, (em as unknown as PgEntityManager).getKysely())
}

export function buildEffectiveDealListRequest(
  originalRequest: Request,
  query: Record<string, unknown>,
): Request {
  const url = new URL(originalRequest.url)
  url.pathname = DEAL_LIST_API_PATHNAME
  url.search = ''
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue
    if (Array.isArray(value)) {
      for (const entry of value) {
        if (entry === undefined || entry === null) continue
        url.searchParams.append(key, String(entry))
      }
    } else {
      url.searchParams.append(key, String(value))
    }
  }
  return new Request(url.toString(), { headers: originalRequest.headers })
}

export async function resolveDealBoardBeforeInterceptors(params: {
  request: Request
  container: AwilixContainer
  em: CoreEntityManager
  auth: NonNullable<AuthContext>
  scope: OrganizationScope
  tenantId: string
  organizationIds: string[]
  pipelineId?: string
  baseListQuery: Record<string, unknown>
  accessFragment: PositionalSqlFragment | null
}): Promise<DealBoardInterceptorResolution> {
  if (!hasDealListBeforeInterceptors()) return { kind: 'none' }

  const headers = toInterceptorHeaders(params.request.headers)
  const effectiveOrgId = params.scope.selectedId ?? params.auth.orgId ?? null
  const userFeatures = await resolveUserFeatures({
    container: params.container,
    auth: params.auth,
    tenantId: params.tenantId,
    organizationId: effectiveOrgId,
  })
  const context = {
    userId: params.auth.sub,
    organizationId: effectiveOrgId ?? '',
    tenantId: params.tenantId,
    em: params.em as PgEntityManager,
    container: params.container,
    userFeatures,
    extensionHeaders: parseExtensionHeaders(headers),
  }

  const cleanBaseQuery = cleanObject(params.baseListQuery)
  const baseComparable = canonicalize(stripNonAggregateKeys(cleanBaseQuery, undefined, cleanBaseQuery))

  const evaluateOnce = async (stageId: string | null | undefined): Promise<
    | { ok: true; evaluation: DealBoardStageEvaluation }
    | { ok: false; statusCode: number; body: Record<string, unknown> }
  > => {
    const query = cloneQuery(cleanBaseQuery)
    const url = new URL(params.request.url)
    url.pathname = DEAL_LIST_API_PATHNAME
    let stageToken: string | undefined
    if (stageId !== undefined) {
      stageToken = stageId ?? UNASSIGNED_STAGE_ID
      query.pipelineStageId = stageToken
      url.searchParams.set('pipelineStageId', stageToken)
    } else {
      delete query.pipelineStageId
      url.searchParams.delete('pipelineStageId')
    }

    const result = await runApiInterceptorsBefore({
      routePath: DEAL_LIST_ROUTE_PATH,
      method: 'GET',
      request: {
        method: 'GET',
        url: url.toString(),
        query,
        headers,
      },
      context,
    })
    if (!result.ok) {
      return { ok: false, statusCode: result.statusCode, body: result.body }
    }

    const rewritten = stripNonAggregateKeys(cleanObject(result.request.query ?? query), stageToken, cleanBaseQuery)
    const accessTerms = result.accessTerms ?? []
    const queryChanged = canonicalize(rewritten) !== baseComparable
    return {
      ok: true,
      evaluation: {
        stageId: stageId ?? null,
        query: rewritten,
        accessTerms,
        queryChanged,
      },
    }
  }

  if (!params.pipelineId) {
    const single = await evaluateOnce(undefined)
    if (!single.ok) return { kind: 'blocked', statusCode: single.statusCode, body: single.body }
    if (!single.evaluation.queryChanged && single.evaluation.accessTerms.length === 0) {
      return { kind: 'unchanged' }
    }
    return {
      kind: 'uniform',
      query: single.evaluation.query,
      accessTerms: single.evaluation.accessTerms,
    }
  }

  const stageIds = await fetchPipelineStageIds({
    em: params.em,
    tenantId: params.tenantId,
    organizationIds: params.organizationIds,
    pipelineId: params.pipelineId,
    accessFragment: params.accessFragment,
  })
  if (stageIds.length === 0) {
    const probe = await evaluateOnce(undefined)
    if (!probe.ok) return { kind: 'blocked', statusCode: probe.statusCode, body: probe.body }
    return { kind: 'unchanged' }
  }

  const evaluations: DealBoardStageEvaluation[] = []
  for (const stageId of stageIds) {
    const stageResult = await evaluateOnce(stageId)
    if (!stageResult.ok) return { kind: 'blocked', statusCode: stageResult.statusCode, body: stageResult.body }
    evaluations.push(stageResult.evaluation)
  }

  const anyChanged = evaluations.some((entry) => entry.queryChanged || entry.accessTerms.length > 0)
  if (!anyChanged) return { kind: 'unchanged' }

  const firstSignature = canonicalize({
    query: evaluations[0].query,
    accessTerms: evaluations[0].accessTerms,
  })
  const allMatch = evaluations.every(
    (entry) => canonicalize({ query: entry.query, accessTerms: entry.accessTerms }) === firstSignature,
  )
  if (allMatch) {
    return {
      kind: 'uniform',
      query: evaluations[0].query,
      accessTerms: evaluations[0].accessTerms,
    }
  }

  return { kind: 'perStage', stages: evaluations }
}
