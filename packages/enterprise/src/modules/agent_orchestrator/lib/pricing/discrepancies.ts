import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  enforceCommandOptimisticLock,
  optimisticLockConflictFromUniqueViolation,
  readOptimisticLockExpected,
} from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { AgentPricingDiscrepancy, AgentPricingDiscrepancyReview } from '../../data/entities'
import type { PricingDiscrepancyReviewStatus, PricingDiscrepancyStatus } from '../../data/validators'

/**
 * Discrepancy rows are global and system-managed by the price sync (`open` /
 * `outdated`). Each organization records its own accept/dismiss decision in
 * `agent_pricing_discrepancy_reviews`; the status a tenant sees is its review
 * status when one exists, else the global status.
 */

export const pricingDiscrepancySchema = z.object({
  id: z.string(),
  provider: z.string(),
  model: z.string(),
  meter: z.string(),
  primarySource: z.string(),
  primaryValue: z.string(),
  checkSource: z.string(),
  checkValue: z.string(),
  diffPct: z.number(),
  status: z.string(),
  globalStatus: z.string(),
  detectedAt: z.string(),
  resolvedBy: z.string().nullable(),
  resolvedAt: z.string().nullable(),
  updatedAt: z.string(),
})

export type PricingDiscrepancyView = z.infer<typeof pricingDiscrepancySchema>

export type DiscrepancyReviewScope = { tenantId: string; organizationId: string }

export const PRICING_DISCREPANCY_RESOURCE_KIND = 'agent_orchestrator.pricing_discrepancy'
const REVIEW_UNIQUE_CONSTRAINT = 'agent_pricing_discrepancy_reviews_key_uq'

type DiscrepancyRecord = Pick<
  AgentPricingDiscrepancy,
  | 'id'
  | 'provider'
  | 'model'
  | 'meter'
  | 'primarySource'
  | 'primaryValue'
  | 'checkSource'
  | 'checkValue'
  | 'diffPct'
  | 'status'
  | 'detectedAt'
  | 'resolvedBy'
  | 'resolvedAt'
  | 'updatedAt'
>

type ReviewRecord = Pick<AgentPricingDiscrepancyReview, 'status' | 'resolvedBy' | 'resolvedAt' | 'updatedAt'>

/** The tenant's view of a discrepancy: its own review wins over the global status. */
export function toDiscrepancyView(row: DiscrepancyRecord, review?: ReviewRecord | null): PricingDiscrepancyView {
  const resolvedAt = review ? review.resolvedAt : row.resolvedAt
  return {
    id: row.id,
    provider: row.provider,
    model: row.model,
    meter: row.meter,
    primarySource: row.primarySource,
    primaryValue: row.primaryValue,
    checkSource: row.checkSource,
    checkValue: row.checkValue,
    diffPct: row.diffPct,
    status: review ? review.status : row.status,
    globalStatus: row.status,
    detectedAt: row.detectedAt.toISOString(),
    resolvedBy: (review ? review.resolvedBy : row.resolvedBy) ?? null,
    resolvedAt: resolvedAt ? resolvedAt.toISOString() : null,
    updatedAt: (review ? review.updatedAt : row.updatedAt).toISOString(),
  }
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`)
}

type JoinedRow = {
  id: string
  provider: string
  model: string
  meter: string
  primary_source: string
  primary_value: string
  check_source: string
  check_value: string
  diff_pct: number | string
  status: string
  detected_at: Date | string
  resolved_by: string | null
  resolved_at: Date | string | null
  updated_at: Date | string
  review_status: string | null
  review_resolved_by: string | null
  review_resolved_at: Date | string | null
  review_updated_at: Date | string | null
}

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value)
}

function joinedRowToView(row: JoinedRow): PricingDiscrepancyView {
  const discrepancy: DiscrepancyRecord = {
    id: row.id,
    provider: row.provider,
    model: row.model,
    meter: row.meter,
    primarySource: row.primary_source,
    primaryValue: row.primary_value,
    checkSource: row.check_source,
    checkValue: row.check_value,
    diffPct: Number(row.diff_pct),
    status: row.status,
    detectedAt: toDate(row.detected_at),
    resolvedBy: row.resolved_by,
    resolvedAt: row.resolved_at ? toDate(row.resolved_at) : null,
    updatedAt: toDate(row.updated_at),
  }
  const review: ReviewRecord | null =
    row.review_status && row.review_updated_at
      ? {
          status: row.review_status,
          resolvedBy: row.review_resolved_by,
          resolvedAt: row.review_resolved_at ? toDate(row.review_resolved_at) : null,
          updatedAt: toDate(row.review_updated_at),
        }
      : null
  return toDiscrepancyView(discrepancy, review)
}

const EFFECTIVE_STATUS_SQL = 'coalesce(r.status, d.status)'

const JOIN_SQL = `from agent_pricing_discrepancies d
  left join agent_pricing_discrepancy_reviews r
    on r.discrepancy_id = d.id and r.tenant_id = ? and r.organization_id = ?`

/**
 * Builds the parameterized list and counts queries. The status filter applies
 * to the effective (review-or-global) status, so it is evaluated in SQL against
 * the caller-scoped left join.
 */
export function buildDiscrepancyListQueries(
  scope: DiscrepancyReviewScope,
  query: { status: PricingDiscrepancyStatus | 'all'; q?: string; limit: number },
): { items: { sql: string; params: unknown[] }; counts: { sql: string; params: unknown[] } } {
  const conditions: string[] = []
  const filterParams: unknown[] = []
  if (query.status !== 'all') {
    conditions.push(`${EFFECTIVE_STATUS_SQL} = ?`)
    filterParams.push(query.status)
  }
  if (query.q) {
    const needle = `%${escapeLike(query.q)}%`
    conditions.push('(d.model ilike ? or d.provider ilike ?)')
    filterParams.push(needle, needle)
  }
  const where = conditions.length > 0 ? conditions.join(' and ') : 'true'
  const scopeParams = [scope.tenantId, scope.organizationId]
  return {
    items: {
      sql: `select d.id, d.provider, d.model, d.meter, d.primary_source, d.primary_value, d.check_source, d.check_value,
          d.diff_pct, d.status, d.detected_at, d.resolved_by, d.resolved_at, d.updated_at,
          r.status as review_status, r.resolved_by as review_resolved_by, r.resolved_at as review_resolved_at, r.updated_at as review_updated_at
        ${JOIN_SQL}
        where ${where}
        order by d.detected_at desc, d.diff_pct desc
        limit ?`,
      params: [...scopeParams, ...filterParams, query.limit],
    },
    counts: {
      sql: `select count(*) filter (where ${where}) as total,
          count(*) filter (where ${EFFECTIVE_STATUS_SQL} = 'open') as open_count
        ${JOIN_SQL}`,
      params: [...filterParams, ...scopeParams],
    },
  }
}

export async function listPricingDiscrepancies(
  em: EntityManager,
  scope: DiscrepancyReviewScope,
  query: { status: PricingDiscrepancyStatus | 'all'; q?: string; limit: number },
): Promise<{ items: PricingDiscrepancyView[]; total: number; openCount: number }> {
  const queries = buildDiscrepancyListQueries(scope, query)
  const connection = em.getConnection()
  const [rows, counts] = await Promise.all([
    connection.execute(queries.items.sql, queries.items.params) as Promise<JoinedRow[]>,
    connection.execute(queries.counts.sql, queries.counts.params) as Promise<Array<{ total: number | string; open_count: number | string }>>,
  ])
  const summary = counts[0]
  return {
    items: rows.map(joinedRowToView),
    total: Number(summary?.total ?? 0),
    openCount: Number(summary?.open_count ?? 0),
  }
}

/**
 * Records the caller organization's review of one discrepancy. `open` removes
 * the review (the global status shows again); `accepted` / `dismissed` upsert
 * it. The global discrepancy row is never written. Optimistic lock: the
 * version is the review's `updatedAt`, or the discrepancy's when there is no
 * review yet. The review row is locked `FOR UPDATE` and the version check and
 * the write commit in one transaction, so two concurrent reviews cannot both
 * pass the check. Throws `CrudHttpError(409)` on a stale version.
 */
export async function reviewPricingDiscrepancy(
  em: EntityManager,
  input: {
    scope: DiscrepancyReviewScope
    discrepancyId: string
    status: PricingDiscrepancyReviewStatus | 'open'
    userId: string | null
    expectedUpdatedAt?: string | null
    request?: Request | null
    now?: Date
  },
): Promise<PricingDiscrepancyView | null> {
  const { scope } = input
  const discrepancy = await findOneWithDecryption(
    em,
    AgentPricingDiscrepancy,
    { id: input.discrepancyId },
    undefined,
    { tenantId: null, organizationId: null },
  )
  if (!discrepancy) return null
  return em.transactional(async (tx) => {
    const review = await findOneWithDecryption(
      tx,
      AgentPricingDiscrepancyReview,
      { tenantId: scope.tenantId, organizationId: scope.organizationId, discrepancyId: discrepancy.id },
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      scope,
    )
    const expected = input.expectedUpdatedAt ?? readOptimisticLockExpected(input.request ?? null)
    enforceCommandOptimisticLock({
      resourceKind: PRICING_DISCREPANCY_RESOURCE_KIND,
      resourceId: discrepancy.id,
      current: review ? review.updatedAt : discrepancy.updatedAt,
      expected: expected ?? undefined,
    })
    if (input.status === 'open') {
      if (review) await tx.nativeDelete(AgentPricingDiscrepancyReview, { id: review.id, tenantId: scope.tenantId, organizationId: scope.organizationId })
      return toDiscrepancyView(discrepancy, null)
    }
    const now = input.now ?? new Date()
    if (review) {
      review.status = input.status
      review.resolvedBy = input.userId
      review.resolvedAt = now
      await tx.flush()
      return toDiscrepancyView(discrepancy, review)
    }
    const created = tx.create(AgentPricingDiscrepancyReview, {
      tenantId: scope.tenantId,
      organizationId: scope.organizationId,
      discrepancyId: discrepancy.id,
      status: input.status,
      resolvedBy: input.userId,
      resolvedAt: now,
      createdAt: now,
      updatedAt: now,
    })
    tx.persist(created)
    try {
      await tx.flush()
    } catch (error) {
      const conflict = optimisticLockConflictFromUniqueViolation(error, {
        expected: expected ?? discrepancy.updatedAt,
        constraintName: REVIEW_UNIQUE_CONSTRAINT,
      })
      if (conflict) throw conflict
      throw error
    }
    return toDiscrepancyView(discrepancy, created)
  })
}
