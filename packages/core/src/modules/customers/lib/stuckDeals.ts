import type { EntityManager } from '@mikro-orm/postgresql'
import type { CustomerKysely } from './kysely'
import type { ScopedIdRead } from '@open-mercato/shared/lib/query/scoped-id-read-batch'
import { readDealFilterIds } from './dealFilterIds'

/**
 * Default number of days a deal can sit in a stage before it counts as "stuck".
 * Tenants can override by writing a row into `customer_settings.stuck_threshold_days`.
 */
export const STUCK_DEFAULT_THRESHOLD_DAYS = 14

/**
 * Resolves the configured stuck-threshold for the tenant scope. Falls back to
 * `STUCK_DEFAULT_THRESHOLD_DAYS` when no setting row is present or the value is invalid.
 */
export async function fetchStuckThresholdDays(
  db: CustomerKysely,
  organizationId: string,
  tenantId: string,
): Promise<number> {
  const row = await db
    .selectFrom('customer_settings')
    .select(['stuck_threshold_days'])
    .where('organization_id', '=', organizationId)
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst()
  const raw = row?.stuck_threshold_days
  const value = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : null
  if (value !== null && Number.isFinite(value) && value > 0) return value
  return STUCK_DEFAULT_THRESHOLD_DAYS
}

type DealTimingScope = {
  tenantId: string
  organizationIds: string[] | null
}

/** Builds a timing filter for a scoped query whose FROM table is customer_deals. */
export function buildDealTimingSql(input: {
  mode: 'stuck' | 'attention'
  groupedHistoryScope?: DealTimingScope
  now?: Date
}) {
  const joins = [
    `LEFT JOIN customer_settings AS timing_settings
      ON timing_settings.tenant_id = customer_deals.tenant_id
      AND timing_settings.organization_id = customer_deals.organization_id`,
  ]
  const joinValues: string[] = []
  const groupedScope = input.groupedHistoryScope
  // For a broad scan, read scoped stage history once. For bounded deal sets,
  // the correlated MAX can use the existing stage transitions deal_id index.
  if (groupedScope) {
    const { tenantId, organizationIds } = groupedScope
    const organizations = organizationIds
      ? `AND organization_id IN (${organizationIds.map(() => '?').join(',')})`
      : ''
    joins.push(
      `LEFT JOIN (
        SELECT deal_id, organization_id, MAX(transitioned_at) AS last_transition
        FROM customer_deal_stage_transitions
        WHERE tenant_id = ? AND deleted_at IS NULL ${organizations}
        GROUP BY deal_id, organization_id
      ) AS timing_history ON timing_history.deal_id = customer_deals.id
        AND timing_history.organization_id = customer_deals.organization_id`,
    )
    joinValues.push(tenantId, ...(organizationIds ?? []))
  }

  const lastTransition = groupedScope ? 'timing_history.last_transition' : `(
    SELECT MAX(transitioned_at)
    FROM customer_deal_stage_transitions AS timing_transition
    WHERE timing_transition.deal_id = customer_deals.id
      AND timing_transition.tenant_id = customer_deals.tenant_id
      AND timing_transition.organization_id = customer_deals.organization_id
      AND timing_transition.deleted_at IS NULL
  )`
  const stuck = `COALESCE(${lastTransition}, customer_deals.created_at) <
    ?::timestamptz - INTERVAL '24 hours' * CASE
      WHEN timing_settings.stuck_threshold_days > 0 THEN timing_settings.stuck_threshold_days
      ELSE ${STUCK_DEFAULT_THRESHOLD_DAYS}
    END`
  const predicate = input.mode === 'attention'
    ? `customer_deals.status IN ('open', 'in_progress') AND (
      (customer_deals.status = 'open' AND customer_deals.expected_close_at < CURRENT_DATE)
      OR ${stuck}
    )`
    : stuck

  return { joins: joins.join('\n'), joinValues, predicate, predicateValues: [(input.now ?? new Date()).toISOString()] }
}

type DealTimingCandidates = {
  id?: string
  pipelineIds: string[]
  pipelineStageId?: string
  ownerUserIds: string[]
}

/** Narrows list and map timing IDs before their normal filtering and pagination. */
export async function fetchScopedTimingDealIds(
  em: EntityManager,
  scope: DealTimingScope,
  mode: 'stuck' | 'attention',
  candidates: DealTimingCandidates,
  readScopedIds?: ScopedIdRead,
): Promise<string[]> {
  const { tenantId, organizationIds } = scope
  if (organizationIds?.length === 0) return []

  const where = ['customer_deals.tenant_id = ?', 'customer_deals.deleted_at IS NULL']
  const values = [tenantId]
  if (organizationIds) {
    where.push(`customer_deals.organization_id IN (${organizationIds.map(() => '?').join(',')})`)
    values.push(...organizationIds)
  }

  const scopeConditions = where.length
  if (candidates.id) {
    where.push('customer_deals.id = ?')
    values.push(candidates.id)
  }
  if (candidates.pipelineIds.length) {
    where.push(`customer_deals.pipeline_id IN (${candidates.pipelineIds.map(() => '?').join(',')})`)
    values.push(...candidates.pipelineIds)
  }
  if (candidates.pipelineStageId === '__unassigned') {
    where.push('customer_deals.pipeline_stage_id IS NULL')
  } else if (candidates.pipelineStageId) {
    where.push('customer_deals.pipeline_stage_id = ?')
    values.push(candidates.pipelineStageId)
  }
  if (candidates.ownerUserIds.length) {
    where.push(`customer_deals.owner_user_id IN (${candidates.ownerUserIds.map(() => '?').join(',')})`)
    values.push(...candidates.ownerUserIds)
  }

  const timing = buildDealTimingSql({
    mode,
    groupedHistoryScope: mode === 'stuck' && where.length === scopeConditions ? scope : undefined,
  })
  return readDealFilterIds(
    em,
    `SELECT customer_deals.id FROM customer_deals
      ${timing.joins}
      WHERE ${where.join(' AND ')} AND (${timing.predicate})`,
    [...timing.joinValues, ...values, ...timing.predicateValues],
    readScopedIds,
  )
}
