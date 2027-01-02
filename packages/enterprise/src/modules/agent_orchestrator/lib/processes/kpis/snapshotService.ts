import type { EntityManager } from '@mikro-orm/postgresql'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveTenantEncryptionService } from '@open-mercato/shared/lib/encryption/customFieldValues'
import { isEncryptedReadEnabled } from '@open-mercato/shared/lib/encryption/readGate'
import { AgentCorrection } from '../../../data/entities'
import { readSubjectFacets } from '../subjectFacets'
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
  /** True when a window held more cases than `caseCap`; the figures then cover the most recent `caseCap` cases. */
  truncated: boolean
  caseCap: number
}

const DAY = 24 * 60 * 60 * 1000

const AUTO_APPROVED = `(ap.disposition = 'auto_approved' or (ap.disposition = 'approved' and ap.disposition_rule is not null))`
const HUMAN_APPROVED = `(ap.disposition = 'approved' and ap.disposition_rule is null)`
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
  subject_facets: unknown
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

const PROCESS_INSTANCE_ENTITY_ID = 'agent_orchestrator:process_instance'

/**
 * `subject_facets` and `subject_title` are encrypted at rest (see `encryption.ts`),
 * and a raw-SQL read bypasses the ORM decrypt hook, so each row is opened here
 * with the caller's tenant key before the KPI engine sees it.
 */
export async function decryptCaseRows<Row extends Pick<CaseRow, 'subject_facets' | 'subject_title'>>(
  em: EntityManager,
  scope: ProcessScope,
  rows: Row[],
): Promise<Row[]> {
  if (rows.length === 0) return rows
  const service = resolveTenantEncryptionService(em)
  if (!isEncryptedReadEnabled(service)) return rows
  const decryptedRows: Row[] = []
  for (const row of rows) {
    const decrypted = await service.decryptEntityPayload(
      PROCESS_INSTANCE_ENTITY_ID,
      { subject_facets: row.subject_facets, subject_title: row.subject_title },
      scope.tenantId,
      scope.organizationId,
      { em },
    )
    decryptedRows.push({
      ...row,
      subject_facets: decrypted.subject_facets ?? null,
      subject_title: typeof decrypted.subject_title === 'string' ? decrypted.subject_title : null,
    })
  }
  return decryptedRows
}

export function mapCaseRow(row: CaseRow): CaseFact {
  const costMicros = toNumber(row.cost_micros) ?? (toNumber(row.cost_minor) != null ? (toNumber(row.cost_minor) as number) * 10_000 : null)
  return {
    id: row.id,
    workflowInstanceId: row.workflow_instance_id,
    status: row.status,
    subjectLabel: row.subject_label,
    subjectTitle: typeof row.subject_title === 'string' ? row.subject_title : null,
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
    facets: readSubjectFacets(row.subject_facets),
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

/**
 * Memory ceiling per definition and window. Rows are read newest first, so a
 * window busier than this keeps its most recent cases and reports `truncated`.
 */
export const KPI_CASE_ROW_CAP = 5000

export type CaseFactSlice = { facts: CaseFact[]; truncated: boolean }

export type DefinitionCaseFacts = { current: CaseFactSlice; previous: CaseFactSlice }

export type CaseFactBounds = { previousFrom: Date; from: Date; to: Date }

type BucketedCaseRow = CaseRow & { process_definition_id: string; bucket: 'current' | 'previous'; rn: string | number }

function emptyDefinitionFacts(): DefinitionCaseFacts {
  return { current: { facts: [], truncated: false }, previous: { facts: [], truncated: false } }
}

/**
 * Loads the per-case facts of every given definition for the current window
 * and the window before it in ONE grouped query, so the cost is constant in
 * the number of definitions. Each (definition, window) partition is ranked
 * newest first and capped at `cap` rows; one extra row is read to detect that
 * the cap was hit. The facts are returned oldest first.
 */
export async function loadCaseFactsByDefinition(
  em: EntityManager,
  scope: ProcessScope,
  definitionIds: string[],
  bounds: CaseFactBounds,
  cap = KPI_CASE_ROW_CAP,
): Promise<Map<string, DefinitionCaseFacts>> {
  const result = new Map<string, DefinitionCaseFacts>()
  const ids = Array.from(new Set(definitionIds))
  if (ids.length === 0) return result
  for (const id of ids) result.set(id, emptyDefinitionFacts())
  // Scalar placeholders only: an array binding through the raw-execute layer is
  // expanded per element, so `= any(?)` would reach Postgres as a bare uuid.
  const idPlaceholders = ids.map(() => '?').join(', ')
  const rawRows = (await em.getConnection().execute(
    `with ranked as (
       select pi.id, pi.process_definition_id,
              case when pi.created_at >= ? then 'current' else 'previous' end as bucket,
              row_number() over (
                partition by pi.process_definition_id, (pi.created_at >= ?)
                order by pi.created_at desc, pi.id desc
              ) as rn
         from process_instances pi
        where pi.tenant_id = ? and pi.organization_id = ? and pi.process_definition_id in (${idPlaceholders})
          and pi.deleted_at is null and pi.created_at >= ? and pi.created_at < ?
     )
     select ranked.process_definition_id, ranked.bucket, ranked.rn,
            pi.id, pi.workflow_instance_id, pi.status, pi.subject_label, pi.subject_title, pi.outcome_type, pi.current_stage,
            pi.created_at, pi.opened_at, pi.completed_at,
            round(pi.cost_amount * 1000000)::bigint as cost_micros, pi.cost_minor, pi.run_count, pi.subject_value_minor,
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
       from ranked
       join process_instances pi on pi.id = ranked.id and pi.tenant_id = ? and pi.organization_id = ?
       left join lateral (
         select count(*) as total,
                count(*) filter (where ${HUMAN_APPROVED}) as approved_human,
                count(*) filter (where ${AUTO_APPROVED}) as auto_approved,
                count(*) filter (where ap.disposition = 'edited') as edited,
                count(*) filter (where ap.disposition = 'rejected') as rejected,
                count(*) filter (where ${PENDING}) as pending
           from agent_proposals ap
          where ap.workflow_instance_id = pi.workflow_instance_id and ap.tenant_id = pi.tenant_id
            and ap.organization_id = pi.organization_id and ap.deleted_at is null
            and coalesce(ap.disposition, '') <> 'none_proposed'
       ) p on true
       left join lateral (
         select count(*) as corrections
           from agent_corrections ac
          where ac.workflow_instance_id = pi.workflow_instance_id and ac.tenant_id = pi.tenant_id
            and ac.organization_id = pi.organization_id
       ) c on true
       left join lateral (
         select sum(coalesce(ar.input_tokens, 0) + coalesce(ar.output_tokens, 0)) as tokens
           from agent_runs ar
          where ar.workflow_instance_id = pi.workflow_instance_id and ar.tenant_id = pi.tenant_id
            and ar.organization_id = pi.organization_id and ar.deleted_at is null
       ) r on true
      where ranked.rn <= ?
      order by ranked.process_definition_id, ranked.bucket, ranked.rn`,
    [
      bounds.from,
      bounds.from,
      scope.tenantId,
      scope.organizationId,
      ...ids,
      bounds.previousFrom,
      bounds.to,
      scope.tenantId,
      scope.organizationId,
      cap + 1,
    ],
  )) as BucketedCaseRow[]
  const withinCap: BucketedCaseRow[] = []
  for (const row of rawRows) {
    const entry = result.get(row.process_definition_id)
    if (!entry) continue
    if ((toNumber(row.rn) ?? 0) > cap) entry[row.bucket === 'current' ? 'current' : 'previous'].truncated = true
    else withinCap.push(row)
  }
  const rows = await decryptCaseRows(em, scope, withinCap)

  const ranked = new Map<string, { current: Array<{ rank: number; fact: CaseFact }>; previous: Array<{ rank: number; fact: CaseFact }> }>()
  for (const row of rows) {
    const bucket = row.bucket === 'current' ? 'current' : 'previous'
    const rank = toNumber(row.rn) ?? 0
    const group = ranked.get(row.process_definition_id) ?? { current: [], previous: [] }
    group[bucket].push({ rank, fact: mapCaseRow(row) })
    ranked.set(row.process_definition_id, group)
  }
  for (const [definitionId, group] of ranked) {
    const entry = result.get(definitionId)
    if (!entry) continue
    entry.current.facts = group.current.sort((left, right) => right.rank - left.rank).map(({ fact }) => fact)
    entry.previous.facts = group.previous.sort((left, right) => right.rank - left.rank).map(({ fact }) => fact)
  }
  return result
}

/** Single-definition convenience over `loadCaseFactsByDefinition`. */
export async function loadCaseFacts(
  em: EntityManager,
  scope: ProcessScope,
  definitionId: string,
  bounds: CaseFactBounds,
  cap = KPI_CASE_ROW_CAP,
): Promise<DefinitionCaseFacts> {
  const byDefinition = await loadCaseFactsByDefinition(em, scope, [definitionId], bounds, cap)
  return byDefinition.get(definitionId) ?? emptyDefinitionFacts()
}

export async function loadAgentFacts(em: EntityManager, scope: ProcessScope, definitionId: string, from: Date, to: Date): Promise<AgentFact[]> {
  const rows = (await em.getConnection().execute(
    `with cases as (
       select workflow_instance_id from process_instances
        where tenant_id = ? and organization_id = ? and process_definition_id = ?
          and deleted_at is null and created_at >= ? and created_at < ? and workflow_instance_id is not null
     ),
     runs as (
       select ar.agent_id, count(*)::int as runs, coalesce(sum(round(ar.cost_amount * 1000000)), 0)::bigint as cost_micros
         from agent_runs ar join cases on cases.workflow_instance_id = ar.workflow_instance_id
        where ar.tenant_id = ? and ar.organization_id = ? and ar.deleted_at is null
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
        where ap.tenant_id = ? and ap.organization_id = ? and ap.deleted_at is null and coalesce(ap.disposition, '') <> 'none_proposed'
        group by ap.agent_id
     ),
     corr as (
       select ar.agent_id, count(*)::int as corrections
         from agent_corrections ac
         join cases on cases.workflow_instance_id = ac.workflow_instance_id
         join agent_runs ar on ar.id = ac.agent_run_id and ar.tenant_id = ac.tenant_id and ar.organization_id = ac.organization_id
        where ac.tenant_id = ? and ac.organization_id = ?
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
    [
      scope.tenantId,
      scope.organizationId,
      definitionId,
      from,
      to,
      scope.tenantId,
      scope.organizationId,
      scope.tenantId,
      scope.organizationId,
      scope.tenantId,
      scope.organizationId,
    ],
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

/**
 * Memory ceiling for the "top correction reasons" insight: the reasons are
 * encrypted, so they are grouped after decryption over the most recent
 * corrections of the window, never over the whole history.
 */
export const CORRECTION_REASON_SAMPLE_CAP = 500
const CORRECTION_REASON_MAX_LENGTH = 140
const CORRECTION_REASON_TOP = 5

export async function loadCorrectionReasons(
  em: EntityManager,
  scope: ProcessScope,
  definitionId: string,
  from: Date,
  to: Date,
  cap = CORRECTION_REASON_SAMPLE_CAP,
): Promise<CorrectionReason[]> {
  const rows = (await em.getConnection().execute(
    `select ac.id
       from agent_corrections ac
       join process_instances pi on pi.workflow_instance_id = ac.workflow_instance_id and pi.tenant_id = ac.tenant_id
                               and pi.organization_id = ac.organization_id
      where pi.tenant_id = ? and pi.organization_id = ? and pi.process_definition_id = ?
        and pi.deleted_at is null and pi.created_at >= ? and pi.created_at < ?
        and ac.reason is not null
      order by ac.created_at desc, ac.id desc
      limit ?`,
    [scope.tenantId, scope.organizationId, definitionId, from, to, cap],
  )) as Array<{ id: string }>
  const ids = rows.map((row) => row.id)
  if (ids.length === 0) return []
  const corrections = await findWithDecryption(
    em,
    AgentCorrection,
    { id: { $in: ids }, tenantId: scope.tenantId, organizationId: scope.organizationId },
    { fields: ['id', 'tenantId', 'organizationId', 'reason'] },
    scope,
  )
  const reasonById = new Map(corrections.map((correction) => [correction.id, correction.reason]))
  const counts = new Map<string, number>()
  for (const id of ids) {
    const raw = reasonById.get(id)
    const reason = typeof raw === 'string' ? raw.trim().slice(0, CORRECTION_REASON_MAX_LENGTH) : ''
    if (!reason) continue
    counts.set(reason, (counts.get(reason) ?? 0) + 1)
  }
  return Array.from(counts, ([reason, count]) => ({ reason, count }))
    .sort((left, right) => right.count - left.count)
    .slice(0, CORRECTION_REASON_TOP)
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

function windowBounds(window: KpiWindow, now: Date): CaseFactBounds {
  const span = KPI_WINDOW_DAYS[window] * DAY
  const from = new Date(now.getTime() - span)
  return { previousFrom: new Date(from.getTime() - span), from, to: now }
}

export async function computeProcessKpiSnapshot(
  em: EntityManager,
  scope: ProcessScope,
  definition: { id: string; goal?: string | null; kpis?: unknown; valueModel?: unknown; milestones?: unknown },
  window: KpiWindow,
  access: { correctionReasons: boolean },
  now = new Date(),
): Promise<ProcessKpiSnapshot> {
  const bounds = windowBounds(window, now)
  const { from, to } = bounds
  const kpis = parseKpis(definition.kpis)
  const valueModel = parseValueModel(definition.valueModel)
  const [caseFacts, agents, correctionReasons] = await Promise.all([
    loadCaseFacts(em, scope, definition.id, bounds),
    loadAgentFacts(em, scope, definition.id, from, to),
    access.correctionReasons ? loadCorrectionReasons(em, scope, definition.id, from, to) : [],
  ])
  const current = caseFacts.current.facts
  const previous = caseFacts.previous.facts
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
    truncated: caseFacts.current.truncated || caseFacts.previous.truncated,
    caseCap: KPI_CASE_ROW_CAP,
  }
}

export type ProcessKpiSummaryItem = Pick<KpiResult, 'id' | 'indicator' | 'label' | 'unit' | 'value' | 'status'>

export type ProcessKpiSummary = {
  window: KpiWindow
  goal: string | null
  kpis: ProcessKpiSummaryItem[]
  /** True when a window held more cases than `caseCap`; the figures then cover the most recent `caseCap` cases. */
  truncated: boolean
  caseCap: number
}

export type ProcessKpiSummaryDefinition = { id: string; goal?: string | null; kpis?: unknown; valueModel?: unknown }

/**
 * KPI summaries (value and status per KPI, no insights) for many definitions
 * with a constant number of queries: one grouped case-facts query for every
 * definition that declares KPIs. Definitions without KPIs are absent from the map.
 */
export async function computeProcessKpiSummaries(
  em: EntityManager,
  scope: ProcessScope,
  definitions: ProcessKpiSummaryDefinition[],
  window: KpiWindow,
  now = new Date(),
): Promise<Map<string, ProcessKpiSummary>> {
  const summaries = new Map<string, ProcessKpiSummary>()
  const withKpis = definitions
    .map((definition) => ({ definition, kpis: parseKpis(definition.kpis) }))
    .filter((entry) => entry.kpis.length > 0)
  if (withKpis.length === 0) return summaries
  const bounds = windowBounds(window, now)
  const facts = await loadCaseFactsByDefinition(em, scope, withKpis.map((entry) => entry.definition.id), bounds)
  for (const { definition, kpis } of withKpis) {
    const caseFacts = facts.get(definition.id)
    if (!caseFacts) continue
    const results = computeKpis({
      kpis,
      current: caseFacts.current.facts,
      previous: caseFacts.previous.facts,
      valueModel: parseValueModel(definition.valueModel),
      from: bounds.from,
      to: now,
      now,
    })
    summaries.set(definition.id, {
      window,
      goal: definition.goal ?? null,
      kpis: results.map(({ id, indicator, label, unit, value, status }) => ({ id, indicator, label, unit, value, status })),
      truncated: caseFacts.current.truncated || caseFacts.previous.truncated,
      caseCap: KPI_CASE_ROW_CAP,
    })
  }
  return summaries
}
