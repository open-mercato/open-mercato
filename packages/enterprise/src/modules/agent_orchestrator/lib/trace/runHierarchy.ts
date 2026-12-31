import type { EntityManager } from '@mikro-orm/postgresql'
import { AgentRun } from '../../data/entities'

/** Maximum related hierarchy runs returned in a single run-detail payload. */
export const MAX_HIERARCHY_RUNS = 200

/**
 * Compact, non-PII summary of a related run (`parentRun`, `childRuns`, `workflowRuns`)
 * returned on `GET /api/agent_orchestrator/runs/:id`.
 * Never carries encrypted payload columns (`input`, `output`, `errorMessage`, `inputAttachments`).
 */
export type RunHierarchySummary = {
  id: string
  agentId: string
  status: string
  startedAt: string | null
  completedAt: string | null
  durationMs: number | null
  parentRunId: string | null
  workflowInstanceId: string | null
  stepId: string | null
  externalRunId: string | null
  source: string | null
  evalPassed: boolean | null
  costMinor: number | null
  costAmount: string | null
  costCurrencyCode: string | null
  currency: string | null
}

export type RunHierarchyResult = {
  parentRun: RunHierarchySummary | null
  childRuns: RunHierarchySummary[]
  workflowRuns: RunHierarchySummary[]
}

const RUN_HIERARCHY_SUMMARY_FIELDS = [
  'id',
  'agentId',
  'status',
  'createdAt',
  'completedAt',
  'latencyMs',
  'parentRunId',
  'workflowInstanceId',
  'stepId',
  'externalRunId',
  'source',
  'evalPassed',
  'costMinor',
  'cost',
  'currency',
] as const

type RunHierarchyDb = {
  agent_runs: {
    id: string
    tenant_id: string
    organization_id: string
    parent_run_id: string | null
    deleted_at: Date | null
  }
}

function toIsoString(value: unknown): string | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString()
  if (typeof value === 'string' && value.length > 0) return value
  return null
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

export function toRunHierarchySummary(row: Partial<AgentRun> & { id: string; agentId: string }): RunHierarchySummary {
  const costAmount = typeof row.cost?.amount === 'string' ? row.cost.amount : null
  const costCurrencyCode = typeof row.cost?.currencyCode === 'string' ? row.cost.currencyCode : null
  const currency = costCurrencyCode ?? (typeof row.currency === 'string' ? row.currency : null)
  return {
    id: row.id,
    agentId: row.agentId,
    status: typeof row.status === 'string' ? row.status : 'ok',
    startedAt: toIsoString(row.createdAt),
    completedAt: toIsoString(row.completedAt),
    durationMs: toFiniteNumber(row.latencyMs),
    parentRunId: typeof row.parentRunId === 'string' ? row.parentRunId : null,
    workflowInstanceId: typeof row.workflowInstanceId === 'string' ? row.workflowInstanceId : null,
    stepId: typeof row.stepId === 'string' ? row.stepId : null,
    externalRunId: typeof row.externalRunId === 'string' ? row.externalRunId : null,
    source: typeof row.source === 'string' ? row.source : null,
    evalPassed: typeof row.evalPassed === 'boolean' ? row.evalPassed : null,
    costMinor: toFiniteNumber(row.costMinor),
    costAmount,
    costCurrencyCode,
    currency,
  }
}

/**
 * Batched tenant+organization-scoped lookup of direct child run counts for a page
 * of parent run IDs (`GET /runs` list enrichment). Zero N+1 — hits `agent_runs_parent_run_idx`.
 */
export async function loadChildRunCountMap(
  em: EntityManager,
  scope: { tenantId: string | null | undefined; organizationIds: string[] | null },
  runIds: readonly string[],
): Promise<Map<string, number>> {
  const result = new Map<string, number>()
  const tenantId = scope.tenantId
  if (!tenantId || runIds.length === 0) return result
  const organizationIds = scope.organizationIds
  if (Array.isArray(organizationIds) && organizationIds.length === 0) return result

  let query = em
    .getKysely<RunHierarchyDb>()
    .selectFrom('agent_runs')
    .select((eb) => [
      'parent_run_id',
      eb.fn.countAll<string>().as('child_count'),
    ])
    .where('tenant_id', '=', tenantId)
    .where('deleted_at', 'is', null)
    .where('parent_run_id', 'in', [...runIds])
    .groupBy('parent_run_id')

  if (Array.isArray(organizationIds)) {
    query = query.where('organization_id', 'in', organizationIds)
  }

  const rows = await query.execute()
  for (const row of rows) {
    if (!row.parent_run_id) continue
    const count = toFiniteNumber(row.child_count)
    if (count !== null && count > 0) {
      result.set(row.parent_run_id, Math.floor(count))
    }
  }
  return result
}

function isSummaryCandidate(row: unknown): row is Partial<AgentRun> & { id: string; agentId: string } {
  return (
    Boolean(row) &&
    typeof row === 'object' &&
    typeof (row as { id?: unknown }).id === 'string' &&
    typeof (row as { agentId?: unknown }).agentId === 'string'
  )
}

/**
 * Loads `parentRun`, `childRuns` (ordered by start time asc), and `workflowRuns`
 * (ordered by start time asc when `workflowInstanceId` is set) for one run detail view.
 * Strictly scoped to the run's own `tenantId` + `organizationId` and `deletedAt: null`.
 */
export async function loadRunHierarchy(
  em: EntityManager,
  run: Pick<AgentRun, 'id' | 'tenantId' | 'organizationId' | 'parentRunId' | 'workflowInstanceId'>,
): Promise<RunHierarchyResult> {
  if (!run.tenantId || !run.organizationId) {
    return { parentRun: null, childRuns: [], workflowRuns: [] }
  }

  const scope = {
    tenantId: run.tenantId,
    organizationId: run.organizationId,
    deletedAt: null,
  }

  const [parentRows, childRows, workflowRows] = await Promise.all([
    run.parentRunId
      ? em.find(
          AgentRun,
          { id: run.parentRunId, ...scope },
          { fields: [...RUN_HIERARCHY_SUMMARY_FIELDS], limit: 1 },
        )
      : Promise.resolve([]),
    em.find(
      AgentRun,
      { parentRunId: run.id, ...scope },
      { fields: [...RUN_HIERARCHY_SUMMARY_FIELDS], orderBy: { createdAt: 'asc', id: 'asc' }, limit: MAX_HIERARCHY_RUNS },
    ),
    run.workflowInstanceId
      ? em.find(
          AgentRun,
          { workflowInstanceId: run.workflowInstanceId, ...scope },
          { fields: [...RUN_HIERARCHY_SUMMARY_FIELDS], orderBy: { createdAt: 'asc', id: 'asc' }, limit: MAX_HIERARCHY_RUNS },
        )
      : Promise.resolve([]),
  ])

  const parentCandidate = Array.isArray(parentRows) ? parentRows.find(isSummaryCandidate) : undefined
  const childRuns = Array.isArray(childRows) ? childRows.filter(isSummaryCandidate).map(toRunHierarchySummary) : []
  const workflowRuns = Array.isArray(workflowRows) ? workflowRows.filter(isSummaryCandidate).map(toRunHierarchySummary) : []

  return {
    parentRun: parentCandidate ? toRunHierarchySummary(parentCandidate) : null,
    childRuns,
    workflowRuns,
  }
}
