import { z } from 'zod'
import type { ApiInterceptor } from '@open-mercato/shared/lib/crud/api-interceptor'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { isClosedDealStatus, type DealStatusVocabulary } from '../lib/dealStatus'
import { NORMALIZED_DEAL_STATUS_SQL } from '../lib/dealStatusSql'
import { ANALYTICS_WIDGET_SCOPE_FILTER } from '@open-mercato/shared/modules/analytics'
import { resolveDealStatusVocabulary } from '../lib/dealStatusVocabulary'

const statusFilterSchema = z.union([
  z.object({
    field: z.literal('status'),
    operator: z.enum(['eq', 'neq']),
    value: z.string(),
  }).passthrough(),
  z.object({
    field: z.literal('status'),
    operator: z.enum(['in', 'not_in']),
    value: z.array(z.string()).max(200),
  }).passthrough(),
])

function buildStatusLiteralPredicate(values: string[], vocabulary: DealStatusVocabulary, excluded: boolean) {
  const terminal = Array.from(new Set(values.filter((value) => isClosedDealStatus(value, vocabulary)).map((value) => value.trim().toLowerCase())))
  const arbitrary = values.filter((value) => !isClosedDealStatus(value, vocabulary))
  const clauses = [`${NORMALIZED_DEAL_STATUS_SQL} IN (${terminal.map(() => '?').join(',')})`]
  if (arbitrary.length) clauses.push(`status IN (${arbitrary.map(() => '?').join(',')})`)
  const comparison = `(${clauses.join(' OR ')})`
  return { sql: excluded ? `NOT ${comparison}` : comparison, params: [...terminal, ...arbitrary] }
}

const before: NonNullable<ApiInterceptor['before']> = async (request, context) => {
  const body = request.body
  if (body?.entityType !== 'customers:deals' || !Array.isArray(body.filters)) return { ok: true }
  const filters = body.filters.map((filter) => statusFilterSchema.safeParse(filter))
  if (!filters.some((filter) => filter.success)) return { ok: true }
  const { vocabulary } = await resolveDealStatusVocabulary(context.container, context.tenantId)
  if (!filters.some((filter) => filter.success && [filter.data.value].flat().some((value) => isClosedDealStatus(value, vocabulary)))) return { ok: true }
  const trustedScope = context.metadata?.authenticatedScope as Pick<CrudCtx, 'auth' | 'organizationScope' | 'selectedOrganizationId' | 'organizationIds'> | undefined
  if (!trustedScope || trustedScope.auth?.sub !== context.userId || trustedScope.auth?.tenantId !== context.tenantId || (trustedScope.organizationScope?.tenantId ?? trustedScope.auth.tenantId) !== context.tenantId) {
    const { translate } = await resolveTranslations()
    return { ok: false, statusCode: 403, message: translate('customers.errors.access_denied', 'Access denied') }
  }
  const predicates: Array<{ sql: string; params: string[] }> = []
  const rewrittenFilters = body.filters.map((filter, index) => {
    const parsed = filters[index]
    if (!parsed.success) return filter
    const values = [parsed.data.value].flat()
    if (!values.some((value) => isClosedDealStatus(value, vocabulary))) return filter
    predicates.push(buildStatusLiteralPredicate(values, vocabulary, parsed.data.operator === 'neq' || parsed.data.operator === 'not_in'))
    return { field: 'status', operator: 'is_not_null' }
  })
  return {
    ok: true,
    body: { ...body, filters: rewrittenFilters },
    metadata: {
      [ANALYTICS_WIDGET_SCOPE_FILTER]: {
        sql: predicates.map((predicate) => `(${predicate.sql})`).join(' AND '),
        params: predicates.flatMap((predicate) => predicate.params),
      },
    },
  }
}

export const interceptors: ApiInterceptor[] = [
  { id: 'customers.deal-status-vocabulary.analytics-filters', targetRoute: 'dashboards/widgets/data', methods: ['POST'], before },
  { id: 'customers.deal-status-vocabulary.analytics-batch-filters', targetRoute: 'dashboards/widgets/data/batch', methods: ['POST'], before },
]
