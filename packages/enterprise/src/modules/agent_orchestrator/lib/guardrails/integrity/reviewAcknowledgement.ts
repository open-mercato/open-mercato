import type { EntityManager } from '@mikro-orm/postgresql'
import { sql } from 'kysely'
import type { AgentRunReviewDisposition } from '../../../data/entities'
import { LOW_CONFIDENCE_REVIEW_THRESHOLD, isRunReviewEligible } from '../../../data/validators'
export { LOW_CONFIDENCE_REVIEW_THRESHOLD, isRunReviewEligible }

export type RunReviewSummary = {
  disposition: AgentRunReviewDisposition
  reviewedByUserId: string
  reviewedAt: string
}

type ReviewLookupDb = {
  agent_run_reviews: {
    id: string
    tenant_id: string
    organization_id: string
    agent_run_id: string
    disposition: string
    reviewed_by: string
    reviewed_at: Date
  }
  agent_runs: {
    id: string
    tenant_id: string
    organization_id: string
    agent_id: string
    source: string
    status: string
    result_kind: string | null
    agent_type: string | null
    proposal_id: string | null
    eval_passed: boolean | null
    confidence: number | null
    flagged_at: Date | null
    created_at: Date
    deleted_at: Date | null
  }
  agent_guardrail_checks: {
    agent_run_id: string
    tenant_id: string
    organization_id: string
    kind: string
    result: string
    evidence: unknown
  }
}

/**
 * Batch lookup of non-PII review summaries for a page of runs (`GET /runs`
 * list enrichment). Selects only disposition, reviewer id, and timestamp —
 * encrypted `note` never leaves the detail endpoint.
 */
export async function loadRunReviewStatusMap(
  em: EntityManager,
  scope: { tenantId: string | null | undefined; organizationIds: string[] | null },
  runIds: readonly string[],
): Promise<Map<string, RunReviewSummary>> {
  const result = new Map<string, RunReviewSummary>()
  const tenantId = scope.tenantId
  if (!tenantId || runIds.length === 0) return result
  const organizationIds = scope.organizationIds
  if (Array.isArray(organizationIds) && organizationIds.length === 0) return result

  let query = em
    .getKysely<ReviewLookupDb>()
    .selectFrom('agent_run_reviews')
    .select(['agent_run_id', 'disposition', 'reviewed_by', 'reviewed_at'])
    .where('tenant_id', '=', tenantId)
    .where('agent_run_id', 'in', [...runIds])

  if (Array.isArray(organizationIds)) {
    query = query.where('organization_id', 'in', organizationIds)
  }

  const rows = await query.execute()
  for (const row of rows) {
    const disposition = row.disposition as AgentRunReviewDisposition
    result.set(row.agent_run_id, {
      disposition,
      reviewedByUserId: row.reviewed_by,
      reviewedAt: row.reviewed_at instanceof Date ? row.reviewed_at.toISOString() : String(row.reviewed_at),
    })
  }
  return result
}

/**
 * Whether any unreviewed non-proposal runtime run remains for `agentId` in one
 * organization for the given queue facet (`needs-review` or `not-applicable`).
 * Used to decide when grouped run-review notifications can be cleared.
 */
export async function hasUnreviewedRunsForAgent(
  em: EntityManager,
  scope: { tenantId: string; organizationId: string },
  agentId: string,
  facet: 'needs-review' | 'not-applicable',
): Promise<boolean> {
  if (!scope.tenantId || !scope.organizationId || !agentId) return false

  if (facet === 'not-applicable') {
    const rows = await em
      .getKysely<ReviewLookupDb>()
      .selectFrom('agent_runs')
      .leftJoin('agent_run_reviews', (join) =>
        join
          .onRef('agent_run_reviews.agent_run_id', '=', 'agent_runs.id')
          .onRef('agent_run_reviews.tenant_id', '=', 'agent_runs.tenant_id')
          .onRef('agent_run_reviews.organization_id', '=', 'agent_runs.organization_id'),
      )
      .select(['agent_runs.id as runId'])
      .where('agent_runs.tenant_id', '=', scope.tenantId)
      .where('agent_runs.organization_id', '=', scope.organizationId)
      .where('agent_runs.agent_id', '=', agentId)
      .where('agent_runs.source', '=', 'runtime')
      .where('agent_runs.deleted_at', 'is', null)
      .where('agent_runs.proposal_id', 'is', null)
      .where('agent_run_reviews.id', 'is', null)
      .where((eb) => eb.or([eb('agent_runs.result_kind', 'is', null), eb('agent_runs.result_kind', '!=', 'proposal')]))
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('agent_guardrail_checks')
            .select(sql.lit(1).as('one'))
            .whereRef('agent_guardrail_checks.agent_run_id', '=', 'agent_runs.id')
            .where('agent_guardrail_checks.tenant_id', '=', scope.tenantId)
            .where('agent_guardrail_checks.organization_id', '=', scope.organizationId)
            .where('agent_guardrail_checks.kind', '=', 'abstain_or_review')
            .where('agent_guardrail_checks.result', '=', 'pass')
            .where(sql<string>`agent_guardrail_checks.evidence->>'outcome'`, '=', 'not_applicable'),
        ),
      )
      .limit(1)
      .execute()
    return rows.length > 0
  }

  // needs-review: non-proposal runtime run without a review row matching
  // eval_passed = false OR confidence < 0.5 OR abstain_or_review warn check.
  const rows = await em
    .getKysely<ReviewLookupDb>()
    .selectFrom('agent_runs')
    .leftJoin('agent_run_reviews', (join) =>
      join
        .onRef('agent_run_reviews.agent_run_id', '=', 'agent_runs.id')
        .onRef('agent_run_reviews.tenant_id', '=', 'agent_runs.tenant_id')
        .onRef('agent_run_reviews.organization_id', '=', 'agent_runs.organization_id'),
    )
    .select(['agent_runs.id as runId'])
    .where('agent_runs.tenant_id', '=', scope.tenantId)
    .where('agent_runs.organization_id', '=', scope.organizationId)
    .where('agent_runs.agent_id', '=', agentId)
    .where('agent_runs.source', '=', 'runtime')
    .where('agent_runs.deleted_at', 'is', null)
    .where('agent_runs.proposal_id', 'is', null)
    .where('agent_run_reviews.id', 'is', null)
    .where((eb) => eb.or([eb('agent_runs.result_kind', 'is', null), eb('agent_runs.result_kind', '!=', 'proposal')]))
    .where((eb) =>
      eb.or([
        eb('agent_runs.eval_passed', '=', false),
        eb('agent_runs.confidence', '<', LOW_CONFIDENCE_REVIEW_THRESHOLD),
        eb.exists(
          eb
            .selectFrom('agent_guardrail_checks')
            .select(sql.lit(1).as('one'))
            .whereRef('agent_guardrail_checks.agent_run_id', '=', 'agent_runs.id')
            .where('agent_guardrail_checks.tenant_id', '=', scope.tenantId)
            .where('agent_guardrail_checks.organization_id', '=', scope.organizationId)
            .where('agent_guardrail_checks.kind', '=', 'abstain_or_review')
            .where('agent_guardrail_checks.result', '=', 'warn'),
        ),
      ]),
    )
    .limit(1)
    .execute()
  return rows.length > 0
}
