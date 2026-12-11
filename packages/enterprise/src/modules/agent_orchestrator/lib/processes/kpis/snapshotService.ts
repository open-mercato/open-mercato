import type { EntityManager } from '@mikro-orm/postgresql'
import { KPI_WINDOW_DAYS, type KpiWindow, type ProcessValueModel } from './indicators'
import { parseKpis, parseValueModel } from './parse'
import { parseProcessMilestones } from '../../tasks/milestones'
import { computeKpis, computeValueVsCost, type CaseFact, type KpiResult, type ValueVsCost } from './engine'
import { buildInsights, type AgentFact, type CorrectionReason, type KpiInsight } from './insights'

/**
 * Loads the per-case facts of one process definition for a window (and the
 * window before it) and turns them into the KPI snapshot, value-vs-cost card
 * and automatic insights. Every query is parameterized and scoped to the
 * caller's tenant and organization.
 */

export type ProcessScope = { tenantId: string; organizationId: string }

export type ProcessKpiSnapshot = {
  window: KpiWindow
  from: string
  to: string
  computedAt: string
  goal: string | null
  valueModel: ProcessValueModel | null
  kpis: KpiResult[]
  valueVsCost: ValueVsCost
  insights: KpiInsight[]
  caseLabels: Record<string, string>
  agents: AgentFact[]
}

const DAY = 24 * 60 * 60 * 1000

const AUTO_APPROVED = `(ap.disposition = 'auto_approved' or (ap.disposition = 'approved' and ap.disposition_by like 'rule:%'))`
const HUMAN_APPROVED = `(ap.disposition = 'approved' and coalesce(ap.disposition_by, '') not like 'rule:%')`
const PENDING = `(ap.disposition is null or ap.disposition = 'pending')`

type CaseRow = {
  id: string
  workflow_instance_id: string | null
  status: string
  subject_label: string | null
  subject_title: string | null
  outcome_type: string | null
  current_stage: string | null
  created_at: Date | string
  opened_at: Date | string | null
  completed_at: Date | string | null
  cost_micros: string | number | null
  cost_minor: string | number | null
  run_count: number | null
  tokens: string | number | null
  subject_value_minor: string | number | null
  currency: string | null
  subject_facets: Record<string, unknown> | null
  agent_ids: unknown
  proposals: number
  approved_human: number
  auto_approved: number
  edited: number
  rejected: number
  pending: number
  corrections: number
  milestones: unknown
}

function toDate(value: Date | string | null): Date | null {
  if (value == null) return null
  const parsed = value instanceof Date ? value : new Date(value)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

function toNumber(value: string | number | null | undefined): number | null {
  if (value == null) return null
  const numeric = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(numeric) ? numeric : null
}

function readMilestones(raw: unknown): Array<{ key: string; at: Date }> {
  if (!Array.isArray(raw)) return []
  const milestones: Array<{ key: string; at: Date }> = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const { key, at } = entry as { key?: unknown; at?: unknown }
    const reachedAt = typeof at === 'string' ? toDate(at) : null
    if (typeof key === 'string' && reachedAt) milestones.push({ key, at: reachedAt })
  }
  return milestones
}

export function mapCaseRow(row: CaseRow): CaseFact {
  const costMicros = toNumber(row.cost_micros) ?? (toNumber(row.cost_minor) != null ? (toNumber(row.cost_minor) as number) * 10_000 : null)
  return {
    id: row.id,
    workflowInstanceId: row.workflow_instance_id,
    status: row.status,
    subjectLabel: row.subject_label,
    subjectTitle: row.subject_title,
    outcomeType: row.outcome_type,
    currentStage: row.current_stage,
    createdAt: toDate(row.created_at) ?? new Date(0),
    openedAt: toDate(row.opened_at),
    completedAt: toDate(row.completed_at),
    costMicros,
    runCount: row.run_count ?? 0,
    tokens: toNumber(row.tokens) ?? 0,
    subjectValueMinor: toNumber(row.subject_value_minor),
    currency: row.currency,
    facets: row.subject_facets && typeof row.subject_facets === 'object' ? row.subject_facets : null,
    proposals: row.proposals ?? 0,
    approvedByHuman: row.approved_human ?? 0,
    autoApproved: row.auto_approved ?? 0,
    edited: row.edited ?? 0,
    rejected: row.rejected ?? 0,
    pending: row.pending ?? 0,
    corrections: row.corrections ?? 0,
    agentIds: Array.isArray(row.agent_ids) ? row.agent_ids.filter((value): value is string => typeof value === 'string') : [],
    milestones: readMilestones(row.milestones),
  }
}

export async function loadCaseFacts(em: EntityManager, scope: ProcessScope, definitionId: string, from: Date, to: Date): Promise<CaseFact[]> {
  const rows = (await em.getConnection().execute(
    `select pi.id, pi.workflow_instance_id, pi.status, pi.subject_label, pi.subject_title, pi.outcome_type, pi.current_stage,
            pi.created_at, pi.opened_at, pi.completed_at, pi.cost_micros, pi.cost_minor, pi.run_count, pi.subject_value_minor,
            coalesce(pi.subject_currency, pi.currency) as currency, pi.subject_facets, pi.agent_ids,
            coalesce(p.total, 0)::int as proposals,
            coalesce(p.approved_human, 0)::int as approved_human,
            coalesce(p.auto_approved, 0)::int as auto_approved,
            coalesce(p.edited, 0)::int as edited,
            coalesce(p.rejected, 0)::int as rejected,
            coalesce(p.pending, 0)::int as pending,
            coalesce(c.corrections, 0)::int as corrections,
            coalesce(r.tokens, 0)::bigint as tokens,
            (select jsonb_agg(jsonb_build_object('key', m->>'key', 'at', m->>'at'))
               from jsonb_array_elements(case when jsonb_typeof(pi.milestones_reached) = 'array' then pi.milestones_reached else '[]'::jsonb end) m) as milestones
       from process_instances pi
       left join lateral (
         select count(*) as total,
                count(*) filter (where ${HUMAN_APPROVED}) as approved_human,
                count(*) filter (where ${AUTO_APPROVED}) as auto_approved,
                count(*) filter (where ap.disposition = 'edited') as edited,
                count(*) filter (where ap.disposition = 'rejected') as rejected,
                count(*) filter (where ${PENDING}) as pending
           from agent_proposals ap
          where ap.workflow_instance_id = pi.workflow_instance_id and ap.tenant_id = pi.tenant_id and ap.deleted_at is null
            and coalesce(ap.disposition, '') <> 'none_proposed'
       ) p on true
       left join lateral (
         select count(*) as corrections
           from agent_corrections ac
          where ac.workflow_instance_id = pi.workflow_instance_id and ac.tenant_id = pi.tenant_id
       ) c on true
       left join lateral (
         select sum(coalesce(ar.input_tokens, 0) + coalesce(ar.output_tokens, 0)) as tokens
           from agent_runs ar
          where ar.workflow_instance_id = pi.workflow_instance_id and ar.tenant_id = pi.tenant_id and ar.deleted_at is null
       ) r on true
      where pi.tenant_id = ? and pi.organization_id = ? and pi.process_definition_id = ?
        and pi.deleted_at is null and pi.created_at >= ? and pi.created_at < ?
      order by pi.created_at asc
      limit 5000`,
    [scope.tenantId, scope.organizationId, definitionId, from, to],
  )) as CaseRow[]
  return rows.map(mapCaseRow)
}

export async function loadAgentFacts(em: EntityManager, scope: ProcessScope, definitionId: string, from: Date, to: Date): Promise<AgentFact[]> {
  const rows = (await em.getConnection().execute(
    `with cases as (
       select workflow_instance_id from process_instances
        where tenant_id = ? and organization_id = ? and process_definition_id = ?
          and deleted_at is null and created_at >= ? and created_at < ? and workflow_instance_id is not null
     ),
     runs as (
       select ar.agent_id, count(*)::int as runs, coalesce(sum(ar.cost_micros), 0)::bigint as cost_micros
         from agent_runs ar join cases on cases.workflow_instance_id = ar.workflow_instance_id
        where ar.tenant_id = ? and ar.deleted_at is null
        group by ar.agent_id
     ),
     props as (
       select ap.agent_id,
              count(*)::int as proposals,
              (count(*) filter (where ${HUMAN_APPROVED}))::int as approved_human,
              (count(*) filter (where ${AUTO_APPROVED}))::int as auto_approved,
              (count(*) filter (where ap.disposition = 'edited'))::int as edited,
              (count(*) filter (where ap.disposition = 'rejected'))::int as rejected
         from agent_proposals ap join cases on cases.workflow_instance_id = ap.workflow_instance_id
        where ap.tenant_id = ? and ap.deleted_at is null and coalesce(ap.disposition, '') <> 'none_proposed'
        group by ap.agent_id
     ),
     corr as (
       select ar.agent_id, count(*)::int as corrections
         from agent_corrections ac
         join cases on cases.workflow_instance_id = ac.workflow_instance_id
         join agent_runs ar on ar.id = ac.agent_run_id
        where ac.tenant_id = ?
        group by ar.agent_id
     )
     select coalesce(runs.agent_id, props.agent_id) as agent_id,
            coalesce(runs.runs, 0) as runs, coalesce(runs.cost_micros, 0) as cost_micros,
            coalesce(props.proposals, 0) as proposals, coalesce(props.approved_human, 0) as approved_human,
            coalesce(props.auto_approved, 0) as auto_approved, coalesce(props.edited, 0) as edited,
            coalesce(props.rejected, 0) as rejected, coalesce(corr.corrections, 0) as corrections
       from runs
       full outer join props on props.agent_id = runs.agent_id
       left join corr on corr.agent_id = coalesce(runs.agent_id, props.agent_id)`,
    [scope.tenantId, scope.organizationId, definitionId, from, to, scope.tenantId, scope.tenantId, scope.tenantId],
  )) as Array<Record<string, string | number | null>>
  return rows
    .filter((row) => typeof row.agent_id === 'string')
    .map((row) => ({
      agentId: row.agent_id as string,
      runs: toNumber(row.runs) ?? 0,
      costMicros: toNumber(row.cost_micros) ?? 0,
      proposals: toNumber(row.proposals) ?? 0,
      approvedByHuman: toNumber(row.approved_human) ?? 0,
      autoApproved: toNumber(row.auto_approved) ?? 0,
      edited: toNumber(row.edited) ?? 0,
      rejected: toNumber(row.rejected) ?? 0,
      corrections: toNumber(row.corrections) ?? 0,
    }))
}

export async function loadCorrectionReasons(em: EntityManager, scope: ProcessScope, definitionId: string, from: Date, to: Date): Promise<CorrectionReason[]> {
  const rows = (await em.getConnection().execute(
    `select left(trim(ac.reason), 140) as reason, count(*)::int as count
       from agent_corrections ac
       join process_instances pi on pi.workflow_instance_id = ac.workflow_instance_id and pi.tenant_id = ac.tenant_id
      where pi.tenant_id = ? and pi.organization_id = ? and pi.process_definition_id = ?
        and pi.deleted_at is null and pi.created_at >= ? and pi.created_at < ?
        and ac.reason is not null and length(trim(ac.reason)) > 0
      group by left(trim(ac.reason), 140)
      order by count(*) desc
      limit 5`,
    [scope.tenantId, scope.organizationId, definitionId, from, to],
  )) as Array<{ reason: string; count: number }>
  return rows.map((row) => ({ reason: row.reason, count: row.count }))
}

function labelStages(insights: KpiInsight[], milestones: unknown): KpiInsight[] {
  const labels = new Map(parseProcessMilestones(milestones).map((milestone) => [milestone.key, milestone.label]))
  return insights.map((insight) => {
    const stage = insight.params.stage
    if (typeof stage !== 'string') return insight
    const label = labels.get(stage)
    return label ? { ...insight, params: { ...insight.params, stage: label } } : insight
  })
}

export async function computeProcessKpiSnapshot(
  em: EntityManager,
  scope: ProcessScope,
  definition: { id: string; goal?: string | null; kpis?: unknown; valueModel?: unknown; milestones?: unknown },
  window: KpiWindow,
  now = new Date(),
): Promise<ProcessKpiSnapshot> {
  const span = KPI_WINDOW_DAYS[window] * DAY
  const to = now
  const from = new Date(now.getTime() - span)
  const previousFrom = new Date(from.getTime() - span)
  const kpis = parseKpis(definition.kpis)
  const valueModel = parseValueModel(definition.valueModel)
  const [current, previous, agents, correctionReasons] = await Promise.all([
    loadCaseFacts(em, scope, definition.id, from, to),
    loadCaseFacts(em, scope, definition.id, previousFrom, from),
    loadAgentFacts(em, scope, definition.id, from, to),
    loadCorrectionReasons(em, scope, definition.id, from, to),
  ])
  const results = computeKpis({ kpis, current, previous, valueModel, from, to, now })
  const insights = labelStages(buildInsights({ kpis, results, current, agents, correctionReasons, valueModel, now }), definition.milestones)
  const referenced = new Set(insights.flatMap((insight) => insight.caseIds ?? []))
  const caseLabels: Record<string, string> = {}
  for (const fact of current) {
    const ref = fact.workflowInstanceId ?? fact.id
    if (referenced.has(ref) && fact.subjectLabel) caseLabels[ref] = fact.subjectLabel
  }
  return {
    window,
    from: from.toISOString(),
    to: to.toISOString(),
    computedAt: now.toISOString(),
    goal: definition.goal ?? null,
    valueModel,
    kpis: results,
    valueVsCost: computeValueVsCost(current, valueModel),
    insights,
    caseLabels,
    agents,
  }
}

export type ProcessKpiSummaryItem = Pick<KpiResult, 'id' | 'indicator' | 'label' | 'unit' | 'value' | 'status'>

export type ProcessKpiSummary = { window: KpiWindow; goal: string | null; kpis: ProcessKpiSummaryItem[] }

export async function computeProcessKpiSummary(
  em: EntityManager,
  scope: ProcessScope,
  definition: { id: string; goal?: string | null; kpis?: unknown; valueModel?: unknown },
  window: KpiWindow,
  now = new Date(),
): Promise<ProcessKpiSummary | null> {
  const kpis = parseKpis(definition.kpis)
  if (kpis.length === 0) return null
  const span = KPI_WINDOW_DAYS[window] * DAY
  const from = new Date(now.getTime() - span)
  const previousFrom = new Date(from.getTime() - span)
  const valueModel = parseValueModel(definition.valueModel)
  const [current, previous] = await Promise.all([
    loadCaseFacts(em, scope, definition.id, from, now),
    loadCaseFacts(em, scope, definition.id, previousFrom, from),
  ])
  const results = computeKpis({ kpis, current, previous, valueModel, from, to: now, now })
  return {
    window,
    goal: definition.goal ?? null,
    kpis: results.map(({ id, indicator, label, unit, value, status }) => ({ id, indicator, label, unit, value, status })),
  }
}
