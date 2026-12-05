import type { EntityManager } from '@mikro-orm/postgresql'
import { fetchScopedStuckDealIds } from './stuckDeals'

const OPEN_DEAL_STATUSES = ['open', 'in_progress'] as const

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

export async function fetchNeedAttentionDealIds(
  em: EntityManager,
  organizationIds: string[] | null,
  tenantId: string,
): Promise<string[]> {
  const stuckIds = await fetchScopedStuckDealIds(em, organizationIds, tenantId)
  const { where, values } = buildDealIdScope(organizationIds, tenantId)
  const statusPlaceholders = OPEN_DEAL_STATUSES.map(() => '?').join(',')
  const rows = await em.getConnection().execute<Array<{ id: string }>>(
    `SELECT id FROM customer_deals
      WHERE ${where.join(' AND ')}
        AND ((status = 'open' AND expected_close_at < CURRENT_DATE)
          OR (status IN (${statusPlaceholders}) AND id = ANY(?::uuid[])))`,
    [...values, ...OPEN_DEAL_STATUSES, `{${stuckIds.join(',')}}`],
  )

  return rows.map(({ id }) => id)
}
