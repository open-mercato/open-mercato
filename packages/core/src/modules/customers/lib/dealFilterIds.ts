import type { EntityManager } from '@mikro-orm/postgresql'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { queryExportContinuation } from '@open-mercato/shared/lib/query/export-continuation'
import type { ScopedIdRead } from '@open-mercato/shared/lib/query/scoped-id-read-batch'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import { SortDir } from '@open-mercato/shared/lib/query/types'
import { E } from '#generated/entities.ids.generated'
import { getRecordAccess } from '@open-mercato/shared/lib/access/facade'
import { resolveRouteAccessSubject } from '@open-mercato/shared/lib/access/route'
import { sql } from 'kysely'

/** Executes a module-owned positional ID select with bound request values. */
export function readDealFilterIds(
  em: EntityManager,
  statement: string,
  values: string[],
  readScopedIds?: ScopedIdRead,
): Promise<string[]> {
  const readDirectly = async () => (await em.getConnection().execute<Array<{ id: string }>>(statement, values))
    .map((row) => row.id)
  if (!readScopedIds) return readDirectly()

  const fragments = statement.split('?')
  if (fragments.length !== values.length + 1) throw new Error('[internal] Deal ID query binding count mismatch')
  const bound = sql.join(fragments.flatMap((fragment, index) =>
    index < values.length ? [sql.raw(fragment), sql.val(values[index])] : [sql.raw(fragment)],
  ), sql``)
  return readScopedIds(em.getKysely(), bound, 'id', readDirectly)
}

function buildDealIdScope(organizationIds: string[] | null, tenantId: string) {
  const where = ['tenant_id = ?', 'deleted_at IS NULL']
  const values = [tenantId]
  if (organizationIds) {
    where.unshift(`organization_id IN (${organizationIds.map(() => '?').join(',')})`)
    values.unshift(...organizationIds)
  }
  return { where, values }
}

/**
 * Pre-pagination ID narrowing for person/company filters.
 *
 * Mirrors the SQL the aggregate route uses (`EXISTS ... IN (...)`) so the list endpoint
 * and the lane-header aggregate return a consistent set of deals for the same filters.
 * Semantics: OR within a category (any selected person/company matches), AND across
 * categories (deal must match at least one person AND at least one company when both
 * filter lists are provided).
 *
 * Returns the matched deal IDs (UUIDs). An empty array means "no deals match" — callers
 * must intersect with `restrictedIds` (which will collapse the list to zero).
 */
export async function fetchDealIdsMatchingAssociations(
  em: EntityManager,
  organizationIds: string[] | null,
  tenantId: string,
  personIds: string[],
  companyIds: string[],
  readScopedIds?: ScopedIdRead,
): Promise<string[]> {
  if (!personIds.length && !companyIds.length) return []
  const { where, values } = buildDealIdScope(organizationIds, tenantId)
  if (personIds.length) {
    const placeholders = personIds.map(() => '?').join(',')
    where.push(
      `EXISTS (SELECT 1 FROM customer_deal_people dp WHERE dp.deal_id = customer_deals.id AND dp.person_entity_id IN (${placeholders}))`,
    )
    values.push(...personIds)
  }
  if (companyIds.length) {
    const placeholders = companyIds.map(() => '?').join(',')
    where.push(
      `EXISTS (SELECT 1 FROM customer_deal_companies dc WHERE dc.deal_id = customer_deals.id AND dc.company_entity_id IN (${placeholders}))`,
    )
    values.push(...companyIds)
  }
  return readDealFilterIds(
    em,
    `SELECT id FROM customer_deals WHERE ${where.join(' AND ')}`,
    values,
    readScopedIds,
  )
}

export const DEAL_ID_PAGE_SIZE = 1000
export const DEAL_ID_MAX_TOTAL = 20_000

export async function fetchDealIdsMatchingListFilters(
  ctx: CrudCtx,
  filters: Record<string, unknown>,
  readIds?: ScopedIdRead,
): Promise<string[]> {
  const queryEngine = ctx.container.resolve('queryEngine') as QueryEngine
  const accessSubject = getRecordAccess(ctx.container).isActive
    ? resolveRouteAccessSubject({ request: ctx.request, auth: ctx.auth, effectiveOrganizationId: ctx.selectedOrganizationId ?? null })
    : null
  const hasBaseFilters = Object.keys(filters).length > 0
  const ids: string[] = []
  const seen = new Set<string>()
  let lastId: string | null = null

  for (;;) {
    const pageFilters: Record<string, unknown> = lastId === null
      ? filters
      : hasBaseFilters
        ? { $and: [filters, { id: { $gt: lastId } }] }
        : { id: { $gt: lastId } }
    const result = await queryExportContinuation<Record<string, unknown>>(queryEngine, E.customers.customer_deal, {
      fields: ['id'],
      filters: pageFilters,
      page: { page: 1, pageSize: DEAL_ID_PAGE_SIZE },
      sort: [{ field: 'id', dir: SortDir.Asc }],
      tenantId: ctx.auth?.tenantId ?? undefined,
      organizationId: ctx.selectedOrganizationId ?? undefined,
      organizationIds: ctx.organizationIds ?? undefined,
      authorizedCustomFields: ctx.listFieldPolicy?.registeredCustomFields,
      ...(readIds ? { decryptEncryptedFields: false } : {}),
      ...(accessSubject ? { accessSubject } : {}),
    }, { allowPageOne: true, readIds })
    const items = result.items ?? []
    let pageLastId: string | null = null
    for (const item of items) {
      const id = item && typeof item === 'object' ? (item as Record<string, unknown>).id : null
      if (typeof id === 'string' && id.length > 0) {
        pageLastId = id
        if (!seen.has(id)) {
          seen.add(id)
          ids.push(id)
          if (ids.length > DEAL_ID_MAX_TOTAL) {
            const { translate } = await resolveTranslations()
            throw new CrudHttpError(422, {
              code: 'deal_aggregate_filter_too_broad',
              error: translate('customers.errors.deal_aggregate_filter_too_broad', undefined, { max: DEAL_ID_MAX_TOTAL }),
            })
          }
        }
      }
    }
    if (items.length < DEAL_ID_PAGE_SIZE || !pageLastId || pageLastId === lastId) break
    lastId = pageLastId
  }
  return ids
}
