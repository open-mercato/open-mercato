import { NextResponse } from 'next/server'
import { z } from 'zod'
import type { EntityManager } from '@mikro-orm/postgresql'
import type { OpenApiRouteDoc } from '@open-mercato/shared/lib/openapi'
import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveRequestOrganizationId } from '../../../lib/requestOrganization'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { AgentEvalCase, AgentEvalCaseRun, AgentEvalSuiteRun } from '../../../data/entities'
import { evalCaseRunListQuerySchema } from '../../../data/validators'
import {
  loadEvalSetSnapshotCaseLabels,
  loadEvalSetSnapshotRef,
  type EvalSetSnapshotCaseLabel,
} from '../../../lib/eval/manifest'
import { createRunContentViewer, resolveEvalCaseRunContentAccess } from '../../../lib/access/runContentAccess'
import { contentRedactedSchema, redactRunContent } from '../../../lib/access/runContentRedaction'
import { agentOrchestratorTag } from '../../openapi'

/**
 * Suite run detail. Case runs are PAGED and assertion results are deliberately
 * NOT inlined: a 500-case suite at repeatCount 3 would otherwise return ~1,500
 * case runs and their results in one payload — which the live-progress UI
 * re-fetches during the very run that produces it. Results load per expanded case
 * run from the sibling route.
 */
export const metadata = {
  GET: { requireAuth: true, requireFeatures: ['agent_orchestrator.eval.manage'] },
}

const errorSchema = z.object({ error: z.string() })

type RouteContext = { params: Promise<{ id: string }> }

function publicSummary(summary: unknown): unknown {
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) return summary ?? null
  const metrics = { ...summary } as Record<string, unknown>
  delete metrics.__evalSet
  return metrics
}

export async function GET(req: Request, ctx: RouteContext) {
  const auth = await getAuthFromRequest(req)
  if (!auth) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  if (!auth.tenantId) return NextResponse.json({ error: 'Tenant context required' }, { status: 400 })

  const { id } = await ctx.params
  if (!z.string().uuid().safeParse(id).success) {
    return NextResponse.json({ error: 'Invalid eval run id' }, { status: 400 })
  }

  const url = new URL(req.url)
  const parsed = evalCaseRunListQuerySchema.safeParse(Object.fromEntries(url.searchParams))
  if (!parsed.success) return NextResponse.json({ error: 'Invalid query' }, { status: 400 })
  const query = parsed.data

  const container = await createRequestContainer()
  const organizationId = await resolveRequestOrganizationId({ req, auth, container })
  if (!organizationId) return NextResponse.json({ error: 'Tenant context required' }, { status: 400 })
  const em = (container.resolve('em') as EntityManager).fork()
  const scope = { tenantId: auth.tenantId, organizationId }

  // `summary` and `mock_summary` are encrypted (they can quote agent output and tool calls).
  const suiteRun = await findOneWithDecryption(
    em,
    AgentEvalSuiteRun,
    { id, ...scope },
    undefined,
    scope,
  )
  // Org-scoped 404 rather than 403: a cross-tenant id must not be distinguishable
  // from a nonexistent one.
  if (!suiteRun) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  // Keyset on (suite_run_id, created_at) — served by agent_eval_case_runs_suite_idx.
  const where: Record<string, unknown> = { suiteRunId: suiteRun.id, ...scope }
  if (query.after) {
    const cursor = new Date(query.after)
    if (!Number.isNaN(cursor.getTime())) where.createdAt = { $gt: cursor }
  }

  const caseRuns = await findWithDecryption(
    em,
    AgentEvalCaseRun,
    where,
    { orderBy: { createdAt: 'ASC' }, limit: query.pageSize },
    scope,
  )

  const last = caseRuns.at(-1)
  const evalSet = suiteRun.evalSetSnapshotId
    ? await loadEvalSetSnapshotRef(em, scope, suiteRun.evalSetSnapshotId)
    : null

  const uniqueCaseIds = [...new Set(caseRuns.map((caseRun) => caseRun.evalCaseId).filter(Boolean))]
  // The label frozen with the run wins, matching the compare view and the reports. Live rows only
  // cover cases without a frozen manifest entry; a case found in neither no longer exists.
  const caseLabelById = new Map<string, EvalSetSnapshotCaseLabel>()
  if (uniqueCaseIds.length > 0 && evalSet && suiteRun.evalSetSnapshotId) {
    const frozenLabels = await loadEvalSetSnapshotCaseLabels(em, scope, suiteRun.evalSetSnapshotId)
    for (const caseId of uniqueCaseIds) {
      const label = frozenLabels.get(caseId)
      if (label) caseLabelById.set(caseId, label)
    }
  }
  const isFileSet = evalSet?.source === 'file'
  const unlabeledCaseIds = uniqueCaseIds.filter((caseId) => !caseLabelById.has(caseId))
  if (unlabeledCaseIds.length > 0 && !isFileSet) {
    const evalCases = await findWithDecryption(
      em,
      AgentEvalCase,
      { id: { $in: unlabeledCaseIds }, ...scope },
      { fields: ['id', 'name'] },
      scope,
    )
    for (const evalCase of evalCases) {
      caseLabelById.set(evalCase.id, { key: evalCase.id, name: evalCase.name ?? null })
    }
  }

  const visibleCaseRuns = await resolveEvalCaseRunContentAccess(
    em,
    createRunContentViewer(container, auth, auth.tenantId),
    caseRuns,
    suiteRun.triggeredBy ?? null,
  )

  return NextResponse.json({
    run: {
      id: suiteRun.id,
      agent_definition_id: suiteRun.agentDefinitionId,
      release_id: suiteRun.releaseId ?? null,
      trigger: suiteRun.trigger,
      status: suiteRun.status,
      outcome: suiteRun.outcome ?? null,
      judge_may_gate: suiteRun.judgeMayGate,
      repeat_count: suiteRun.repeatCount,
      case_count: suiteRun.caseCount,
      error_count: suiteRun.errorCount,
      eval_set_version: suiteRun.evalSetVersion ?? null,
      pass_score: suiteRun.passScore ?? null,
      min_pass_score: suiteRun.minPassScore ?? null,
      score_variance: suiteRun.scoreVariance ?? null,
      safety_regressions: suiteRun.safetyRegressions ?? null,
      // The run this one was compared against. Without it the UI can show THAT a
      // regression happened but not what it regressed from.
      baseline_suite_run_id: suiteRun.baselineSuiteRunId ?? null,
      summary: publicSummary(suiteRun.summary),
      eval_set_snapshot_id: suiteRun.evalSetSnapshotId ?? null,
      manifest_hash: suiteRun.manifestHash ?? null,
      eval_set: evalSet
        ? {
            id: evalSet.id,
            version: evalSet.version,
            label: evalSet.label,
            source: evalSet.source,
            case_count: evalSet.caseCount,
            assertion_count: evalSet.assertionCount,
          }
        : null,
      agent_version: suiteRun.agentVersion ?? null,
      call_settings: suiteRun.callSettings ?? null,
      tool_summary: suiteRun.toolSummary ?? null,
      mock_summary: suiteRun.mockSummary ?? null,
      model_mode: suiteRun.modelMode ?? null,
      triggered_by: suiteRun.triggeredBy ?? null,
      started_at: suiteRun.startedAt?.toISOString() ?? null,
      finished_at: suiteRun.finishedAt?.toISOString() ?? null,
      created_at: suiteRun.createdAt.toISOString(),
      updated_at: suiteRun.updatedAt?.toISOString() ?? null,
    },
    caseRuns: caseRuns.map((caseRun) => redactRunContent('evalCaseRun', {
      id: caseRun.id,
      eval_case_id: caseRun.evalCaseId,
      eval_case_name: caseLabelById.get(caseRun.evalCaseId)?.name ?? null,
      eval_case_key: isFileSet ? caseLabelById.get(caseRun.evalCaseId)?.key ?? null : null,
      eval_case_deleted: !isFileSet && !caseLabelById.has(caseRun.evalCaseId),
      agent_run_id: caseRun.agentRunId ?? null,
      trial_index: caseRun.trialIndex,
      status: caseRun.status,
      passed: caseRun.passed ?? null,
      score: caseRun.score ?? null,
      latency_ms: caseRun.latencyMs ?? null,
      cost_minor: caseRun.costMinor ?? null,
      currency: caseRun.currency ?? null,
      error_message: caseRun.errorMessage ?? null,
      created_at: caseRun.createdAt.toISOString(),
    }, visibleCaseRuns.has(caseRun.id))),
    nextCursor: caseRuns.length === query.pageSize && last ? last.createdAt.toISOString() : null,
  })
}

const responseSchema = z.object({
  run: z.object({ id: z.string().uuid() }).passthrough(),
  caseRuns: z.array(
    z
      .object({ id: z.string().uuid(), error_message: z.string().nullable(), contentRedacted: contentRedactedSchema })
      .passthrough(),
  ),
  nextCursor: z.string().nullable(),
})

export const openApi: OpenApiRouteDoc = {
  tag: agentOrchestratorTag,
  summary: 'Get an evaluation run with its case runs',
  methods: {
    GET: {
      summary: 'Suite run detail plus a keyset page of its case runs',
      description:
        'Returns the suite run and up to `pageSize` (max 100) case runs ordered by created_at, with `nextCursor` for the next page. `summary` holds only per-assertion metrics and judge deltas. `eval_set` is the frozen eval-set snapshot the run replayed (id, version, label, source, case_count, assertion_count; the manifest body is never returned), next to `manifest_hash`, `agent_version`, `call_settings`, `tool_summary`, `mock_summary` and `model_mode`. `eval_case_name` is the case name frozen when the run started, `eval_case_key` is the case key of an eval-set file run (null otherwise), and `eval_case_deleted` is true when neither the frozen set nor a case record remains. Assertion results are NOT inlined — fetch them per case run from /eval-runs/:id/case-runs/:caseRunId/results. `error_message` is null and `contentRedacted` is true for replays whose content the caller may not view. Cross-tenant ids return 404. Gated by agent_orchestrator.eval.manage.',
      responses: [{ status: 200, description: 'Suite run + paged case runs', schema: responseSchema }],
      errors: [
        { status: 401, description: 'Unauthorized', schema: errorSchema },
        { status: 403, description: 'Missing agent_orchestrator.eval.manage', schema: errorSchema },
        { status: 404, description: 'Suite run not found (or cross-tenant)', schema: errorSchema },
      ],
    },
  },
}
