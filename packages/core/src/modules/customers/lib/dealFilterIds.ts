import type { EntityManager } from '@mikro-orm/postgresql'
import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import type { QueryEngine } from '@open-mercato/shared/lib/query/types'
import { SortDir } from '@open-mercato/shared/lib/query/types'
import { E } from '#generated/entities.ids.generated'
import { getRecordAccess } from '@open-mercato/shared/lib/access/facade'
import { resolveRouteAccessSubject } from '@open-mercato/shared/lib/access/route'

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
  const rows = await em.getConnection().execute<Array<{ id: string }>>(
    `SELECT id FROM customer_deals WHERE ${where.join(' AND ')}`,
    values,
  )
  return rows.map((row) => row.id)
}

const DEAL_ID_PAGE_SIZE = 100
const DEAL_ID_MAX_PAGES = 1000

export async function fetchDealIdsMatchingListFilters(
  ctx: CrudCtx,
  filters: Record<string, unknown>,
): Promise<string[]> {
  const queryEngine = ctx.container.resolve('queryEngine') as QueryEngine
  const accessSubject = getRecordAccess(ctx.container).isActive
    ? resolveRouteAccessSubject({ request: ctx.request, auth: ctx.auth, effectiveOrganizationId: ctx.selectedOrganizationId ?? null })
    : null
  const ids = new Set<string>()
  for (let page = 1; ; page += 1) {
    const result = await queryEngine.query(E.customers.customer_deal, {
      fields: ['id'],
      filters,
      page: { page, pageSize: DEAL_ID_PAGE_SIZE },
      sort: [{ field: 'id', dir: SortDir.Asc }],
      tenantId: ctx.auth?.tenantId ?? undefined,
      organizationId: ctx.selectedOrganizationId ?? undefined,
      organizationIds: ctx.organizationIds ?? undefined,
      authorizedCustomFields: ctx.listFieldPolicy?.registeredCustomFields,
      ...(accessSubject ? { accessSubject } : {}),
    })
    const items = result.items ?? []
    for (const item of items) {
      const id = item && typeof item === 'object' ? (item as Record<string, unknown>).id : null
      if (typeof id === 'string' && id.length > 0) ids.add(id)
    }
    if (items.length < DEAL_ID_PAGE_SIZE) break
    if (page >= DEAL_ID_MAX_PAGES) {
      throw new Error(`[internal] deal id resolution exceeded ${DEAL_ID_MAX_PAGES} pages; refusing to return a partial id set`)
    }
  }
  return Array.from(ids)
}
