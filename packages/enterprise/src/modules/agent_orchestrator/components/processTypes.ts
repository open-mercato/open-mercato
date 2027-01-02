/**
 * View model for the Process detail screen (`/backend/processes/[id]`).
 *
 * Field names mirror Patryk's planned backend so the sample→API swap is 1:1 once
 * the projection + routes land — spec
 * `.ai/specs/enterprise/agent-orchestrator/next/2026-06-25-agent-process-subject-and-caseload-projection.md`
 * (Owner: Patryk Lewczuk · Status: Not started):
 *   - `process` ← GET /api/agent_orchestrator/executions/:id  (the `ProcessInstance` row)
 *   - `steps`   ← GET /api/agent_orchestrator/proposals?workflowInstanceId=… (+ /runs/:id for detail)
 *   - `stages`  ← workflow definition steps; the current one is marked via `process.currentStage`
 *
 * The backend projection does not exist yet, so the page renders a clearly-badged
 * sample. No new entities — pure read projections.
 */

import { parseDecimal } from '@open-mercato/shared/lib/decimal'
import { readProcessOutcome, type ProcessOutcome } from '../lib/tasks/outcome'
import { shortCaseId } from './subjectRef'

/** Mirrors `ProcessInstanceStatus` (spec §Data Models → status derivation). */
export type ProcessInstanceStatus =
  | 'running'
  | 'waiting_on_you'
  | 'question_open'
  | 'docs_requested'
  | 'fraud_hold'
  | 'auto_completing'
  | 'auto_completed'
  | 'completed'
  | 'failed'
  | 'cancelled'

export type ProcessStateTone = 'neutral' | 'info' | 'success' | 'warning' | 'error'

/** Non-filterable display extras (spec: `ProcessInstance.subjectFacets` jsonb). */
export type ProcessSubjectFacets = {
  subjectParty?: string | null
  ownerLabel?: string | null
}

/** Mirrors the `ProcessInstance` projection row (GET /api/agent_orchestrator/executions/:id). */
export type ProcessProjection = {
  workflowInstanceId: string
  processDefinitionId?: string | null
  workflowId: string | null
  workflowVersion: string | null
  subjectType: string | null
  subjectId: string | null
  subjectLabel: string | null
  subjectTitle: string | null
  subjectValueMinor: number | null
  /** Currency of the subject value; `currency` below is the AI cost currency. */
  subjectCurrency?: string | null
  subjectFraud: boolean | null
  subjectFacets: ProcessSubjectFacets | null
  status: ProcessInstanceStatus
  currentStage: string | null
  agentIds: string[]
  costMinor: number | null
  /** Exact AI cost as a decimal string in `currency` (`cost_amount`); null on legacy rows. */
  costAmount?: string | null
  /** Sub-cent precise cost (micros), derived from `costAmount`; null on legacy rows — fall back to `costMinor`. */
  costMicros?: number | null
  currency: string | null
  runCount: number
  pendingProposalCount: number
  waitingSince: string | null
  openedAt: string | null
  lastActivityAt: string | null
  outcome?: ProcessOutcome | null
  outcomeHref?: string | null
}

/** Maps a process status → state-pill tone (shared by the list + detail). */
export const PROCESS_STATUS_TONE: Record<ProcessInstanceStatus, ProcessStateTone> = {
  running: 'info',
  waiting_on_you: 'warning',
  question_open: 'info',
  docs_requested: 'warning',
  fraud_hold: 'error',
  auto_completing: 'info',
  auto_completed: 'success',
  completed: 'success',
  failed: 'error',
  cancelled: 'neutral',
}

/** Maps a process status → its i18n label key (shared by the list + detail). */
export const PROCESS_STATUS_LABEL_KEY: Record<ProcessInstanceStatus, string> = {
  running: 'agent_orchestrator.process.status.running',
  waiting_on_you: 'agent_orchestrator.process.status.waitingOnYou',
  question_open: 'agent_orchestrator.process.status.questionOpen',
  docs_requested: 'agent_orchestrator.process.status.docsRequested',
  fraud_hold: 'agent_orchestrator.process.status.fraudHold',
  auto_completing: 'agent_orchestrator.process.status.autoCompleting',
  auto_completed: 'agent_orchestrator.process.status.autoCompleted',
  completed: 'agent_orchestrator.process.status.completed',
  failed: 'agent_orchestrator.process.status.failed',
  cancelled: 'agent_orchestrator.process.status.cancelled',
}

/** One row of the Processes list (a denormalized ProcessInstance projection row). */
export type ProcessListRow = {
  id: string
  subjectType: string
  subjectLabel: string
  subjectTitle: string
  currentStage: string
  status: ProcessInstanceStatus
  agentIds: string[]
  /** Nullable by honesty (data-honesty spec §3.7): unknown renders `—`, never a fake 0/epoch. */
  costMinor: number | null
  costMicros?: number | null
  currency: string | null
  openedAt: string | null
  subjectValueMinor: number | null
  subjectCurrency?: string | null
  subjectFraud: boolean
  outcome: ProcessOutcome | null
  outcomeHref: string | null
}

/** One stepper stage — labels come from the workflow definition. */
export type ProcessStage = {
  key: string
  label: string
}

/** `agent` proposes (brand-violet), `system` (Open Mercato) disposes (accent-indigo). */
export type ProcessActorKind = 'agent' | 'system'

export type ProcessDetailRow = { label: string; value: string }

export type ProcessDetailSectionKind = 'input' | 'tools' | 'output'

export type ProcessDetailSection = {
  kind: ProcessDetailSectionKind
  rows: ProcessDetailRow[]
}

export type ProcessStepDetail = {
  /** Pre-formatted metric strings (e.g. "0.95", "3.1s", "0.41 zł") or null. */
  confidence: string | null
  latency: string | null
  cost: string | null
  sections: ProcessDetailSection[]
  /** The server withheld the payload from the current viewer. */
  contentRedacted?: boolean
  payload: unknown
}

export type ProcessStepDay = 'today' | 'yesterday'

/** One timeline entry — a display projection of a proposal (+ its run). */
export type ProcessStep = {
  id: string
  /** FK id → agent run; drives "Open full trace" + GET /runs/:id. Null in sample mode. */
  runId: string | null
  /** FK id → the proposal this step projects; drives "Review in Caseload". Null in sample mode. */
  proposalId: string | null
  /** Proposal disposition at build time; `'pending'` enables the caseload CTA. Null in sample mode. */
  disposition: string | null
  /** Agent definition id (proposal.agent_id). */
  agentId: string | null
  /** Workflow step id (proposal.step_id). */
  stepId: string | null
  actor: string
  actorKind: ProcessActorKind
  summary: string
  time: string
  /** Day-divider key: `'today'`/`'yesterday'` (sample) or a `YYYY-MM-DD` date (real data). */
  day: string
  detail: ProcessStepDetail
}

export type ProcessView = {
  isSample: boolean
  process: ProcessProjection
  stages: ProcessStage[]
  steps: ProcessStep[]
}

const DAY_MS = 24 * 60 * 60 * 1000
const HOUR_MS = 60 * 60 * 1000

function isoAgo(ms: number): string {
  return new Date(Date.now() - ms).toISOString()
}

/**
 * A neutral sample case, shaped as a real `ProcessInstance` projection +
 * proposal/run timeline. Rendered when no live process data is available so the
 * screen is fully reviewable.
 */
export function buildSampleProcess(reference: string): ProcessView {
  return {
    isSample: true,
    process: {
      workflowInstanceId: reference,
      workflowId: 'case_adjudication_v1',
      workflowVersion: '1',
      subjectType: 'Case',
      subjectId: 'case-2026-04417',
      subjectLabel: reference,
      subjectTitle: 'High-value case — settlement adjudication',
      subjectValueMinor: 1840000,
      subjectFraud: false,
      subjectFacets: { subjectParty: 'Sample Party', ownerLabel: 'Adjudication Agent' },
      status: 'waiting_on_you',
      currentStage: 'Adjudication',
      agentIds: ['intake', 'coverage', 'damage', 'fraud'],
      costMinor: 157,
      currency: 'PLN',
      runCount: 5,
      pendingProposalCount: 1,
      waitingSince: isoAgo(4 * HOUR_MS),
      openedAt: isoAgo(2 * DAY_MS + 4 * HOUR_MS),
      lastActivityAt: isoAgo(4 * HOUR_MS),
    },
    stages: [
      { key: 'intake', label: 'Intake' },
      { key: 'coverage', label: 'Eligibility check' },
      { key: 'damage', label: 'Assessment' },
      { key: 'fraud', label: 'Fraud screen' },
      { key: 'adjudication', label: 'Adjudication' },
      { key: 'payout', label: 'Settlement & comms' },
    ],
    steps: [
      {
        id: 'intake',
        runId: null,
        proposalId: null,
        disposition: null,
        agentId: 'intake',
        stepId: 'intake',
        actor: 'Intake Agent',
        actorKind: 'agent',
        summary: 'Parsed intake form — created case record',
        time: '09:14',
        day: 'today',
        detail: {
          confidence: '0.95',
          latency: '3.1s',
          cost: '0.41 zł',
          sections: [
            {
              kind: 'input',
              rows: [
                { label: 'Source', value: 'Intake web form + 1 PDF' },
                { label: 'Raw fields', value: '14 extracted' },
                { label: 'Attachments', value: 'incident_report.pdf' },
              ],
            },
            {
              kind: 'tools',
              rows: [
                { label: 'ocr.extract', value: '14 fields' },
                { label: 'account.lookup', value: '1 match' },
              ],
            },
            {
              kind: 'output',
              rows: [
                { label: 'account_no', value: 'ACC-88241' },
                { label: 'incident_date', value: '2026-05-12' },
                { label: 'parties', value: '2' },
                { label: 'case_type', value: 'standard / damage' },
              ],
            },
          ],
          payload: { account_no: 'ACC-88241', incident_date: '2026-05-12', parties: 2 },
        },
      },
      {
        id: 'coverage',
        runId: null,
        proposalId: null,
        disposition: null,
        agentId: 'coverage',
        stepId: 'coverage',
        actor: 'Coverage Analyst',
        actorKind: 'agent',
        summary: 'Coverage confirmed',
        time: '09:15',
        day: 'today',
        detail: {
          confidence: '0.91',
          latency: '2.4s',
          cost: '0.33 zł',
          sections: [
            {
              kind: 'input',
              rows: [
                { label: 'Policy', value: 'ACC-88241' },
                { label: 'Case type', value: 'standard / damage' },
              ],
            },
            {
              kind: 'tools',
              rows: [{ label: 'coverage.evaluate', value: '1 policy' }],
            },
            {
              kind: 'output',
              rows: [
                { label: 'coverage', value: 'confirmed' },
                { label: 'deductible', value: '500 PLN' },
                { label: 'exclusions', value: 'none' },
              ],
            },
          ],
          payload: { coverage: 'active', deductible_pln: 500, exclusions: [] },
        },
      },
      {
        id: 'damage',
        runId: null,
        proposalId: null,
        disposition: null,
        agentId: 'damage',
        stepId: 'damage',
        actor: 'Damage Estimator',
        actorKind: 'agent',
        summary: 'Repair estimate 18,400 PLN',
        time: '14:02',
        day: 'yesterday',
        detail: {
          confidence: '0.88',
          latency: '5.7s',
          cost: '0.62 zł',
          sections: [
            {
              kind: 'input',
              rows: [
                { label: 'Photos', value: '6 attached' },
                { label: 'Repair shop', value: 'Auto-Serwis Nord' },
              ],
            },
            {
              kind: 'tools',
              rows: [
                { label: 'vision.assess', value: '6 images' },
                { label: 'parts.catalog', value: '12 lines' },
              ],
            },
            {
              kind: 'output',
              rows: [
                { label: 'repair_estimate', value: '18,400 PLN' },
                { label: 'severity', value: 'moderate' },
                { label: 'total_loss', value: 'no' },
              ],
            },
          ],
          payload: { repair_estimate_pln: 18400, severity: 'moderate', total_loss: false },
        },
      },
      {
        id: 'fraud',
        runId: null,
        proposalId: null,
        disposition: null,
        agentId: 'fraud',
        stepId: 'fraud',
        actor: 'Fraud Signal Agent',
        actorKind: 'agent',
        summary: 'Fraud score 0.12 — below threshold',
        time: '14:03',
        day: 'yesterday',
        detail: {
          confidence: '0.97',
          latency: '1.8s',
          cost: '0.21 zł',
          sections: [
            {
              kind: 'input',
              rows: [
                { label: 'Case', value: 'CASE-2026-04417' },
                { label: 'Party', value: 'Sample Party' },
                { label: 'History', value: '2 prior cases' },
              ],
            },
            {
              kind: 'tools',
              rows: [
                { label: 'fraud.score', value: '12 signals' },
                { label: 'sanctions.check', value: '0 hits' },
              ],
            },
            {
              kind: 'output',
              rows: [
                { label: 'fraud_score', value: '0.12' },
                { label: 'recommendation', value: 'below threshold' },
              ],
            },
          ],
          payload: { fraud_score: 0.12, threshold: 0.6, recommendation: 'pass' },
        },
      },
      {
        id: 'dispose',
        runId: null,
        proposalId: null,
        disposition: null,
        agentId: null,
        stepId: 'dispose',
        actor: 'Open Mercato',
        actorKind: 'system',
        summary: 'Disposed — auto-accepted',
        time: '14:03',
        day: 'yesterday',
        detail: {
          confidence: 'auto',
          latency: '0.4s',
          cost: '—',
          sections: [
            {
              kind: 'input',
              rows: [
                { label: 'Proposals', value: '4 agents' },
                { label: 'Gate', value: 'auto-accept ≥ 0.85' },
              ],
            },
            {
              kind: 'tools',
              rows: [{ label: 'proposal.dispose', value: '4 accepted' }],
            },
            {
              kind: 'output',
              rows: [
                { label: 'disposition', value: 'auto-accepted' },
                { label: 'next_stage', value: 'Adjudication' },
              ],
            },
          ],
          payload: { disposition: 'auto_accepted', proposals: 4, next_stage: 'adjudication' },
        },
      },
    ],
  }
}

/**
 * Sample Processes list — one row per case-anchored process.
 * The first row matches the detail sample (`CASE-2026-04417`). Until the
 * `ProcessInstance` projection + list route land (Patryk's spec #11), the list is
 * sample-driven; every row deep-links into the (sample) Process detail.
 */
export function buildSampleProcessList(): ProcessListRow[] {
  return [
    {
      id: 'CASE-2026-04417',
      subjectType: 'Case',
      subjectLabel: 'CASE-2026-04417',
      subjectTitle: 'High-value case — settlement adjudication',
      currentStage: 'Adjudication',
      status: 'waiting_on_you',
      agentIds: ['Intake', 'Coverage', 'Damage', 'Fraud'],
      costMinor: 157,
      currency: 'PLN',
      openedAt: isoAgo(2 * DAY_MS + 4 * HOUR_MS),
      subjectValueMinor: 1840000,
      subjectFraud: false,
      outcome: null,
      outcomeHref: null,
    },
    {
      id: 'CASE-2026-04211',
      subjectType: 'Case',
      subjectLabel: 'CASE-2026-04211',
      subjectTitle: 'Escalated case — third-party impact',
      currentStage: 'Fraud screen',
      status: 'fraud_hold',
      agentIds: ['Intake', 'Coverage', 'Fraud'],
      costMinor: 121,
      currency: 'PLN',
      openedAt: isoAgo(1 * DAY_MS + 9 * HOUR_MS),
      subjectValueMinor: 4200000,
      subjectFraud: true,
      outcome: null,
      outcomeHref: null,
    },
    {
      id: 'CASE-2026-04188',
      subjectType: 'Property',
      subjectLabel: 'CASE-2026-04188',
      subjectTitle: 'Water damage — kitchen appliance',
      currentStage: 'Payout & comms',
      status: 'auto_completing',
      agentIds: ['Intake', 'Coverage', 'Damage', 'Payout'],
      costMinor: 98,
      currency: 'PLN',
      openedAt: isoAgo(5 * HOUR_MS),
      subjectValueMinor: 890000,
      subjectFraud: false,
      outcome: null,
      outcomeHref: null,
    },
    {
      id: 'CASE-2026-04172',
      subjectType: 'Case',
      subjectLabel: 'CASE-2026-04172',
      subjectTitle: 'Windscreen replacement — glass cover',
      currentStage: 'Coverage check',
      status: 'question_open',
      agentIds: ['Intake', 'Coverage'],
      costMinor: 64,
      currency: 'PLN',
      openedAt: isoAgo(3 * HOUR_MS),
      subjectValueMinor: 123000,
      subjectFraud: false,
      outcome: null,
      outcomeHref: null,
    },
    {
      id: 'CASE-2026-04155',
      subjectType: 'Liability',
      subjectLabel: 'CASE-2026-04155',
      subjectTitle: 'Public liability — slip and fall',
      currentStage: 'Damage estimate',
      status: 'running',
      agentIds: ['Intake', 'Coverage', 'Damage'],
      costMinor: 143,
      currency: 'PLN',
      openedAt: isoAgo(1 * DAY_MS + 6 * HOUR_MS),
      subjectValueMinor: 6750000,
      subjectFraud: false,
      outcome: null,
      outcomeHref: null,
    },
    {
      id: 'CASE-2026-04140',
      subjectType: 'Property',
      subjectLabel: 'CASE-2026-04140',
      subjectTitle: 'Storm damage — roof tiles',
      currentStage: 'Intake',
      status: 'docs_requested',
      agentIds: ['Intake'],
      costMinor: 31,
      currency: 'PLN',
      openedAt: isoAgo(2 * HOUR_MS),
      subjectValueMinor: 520000,
      subjectFraud: false,
      outcome: null,
      outcomeHref: null,
    },
  ]
}

// ── Real-data mappers (projection API → view models) ─────────────────────────

function str(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function num(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function bool(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null
}

const PROCESS_STATUSES: ReadonlySet<string> = new Set([
  'running', 'waiting_on_you', 'question_open', 'docs_requested', 'fraud_hold',
  'auto_completing', 'auto_completed', 'completed', 'failed', 'cancelled',
])

function processStatus(value: unknown): ProcessInstanceStatus {
  return typeof value === 'string' && PROCESS_STATUSES.has(value)
    ? (value as ProcessInstanceStatus)
    : 'running'
}

/** Exact decimal cost amount → integer micros, the unit the cost formatters work in. */
export function amountToMicros(raw: unknown): number | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null
  try {
    const amount = parseDecimal(raw)
    return amount ? Number(amount.times(1_000_000).round(0).toFixed(0)) : null
  } catch {
    return null
  }
}

/**
 * The embedded `cost: { amount, currencyCode, … }` of a serialized entity
 * (detail routes); list routes return the flat `cost_amount` columns instead.
 */
function embeddedCostColumns(raw: unknown): { amount: string | null; currencyCode: string | null } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { amount: null, currencyCode: null }
  const columns = raw as { amount?: unknown; currencyCode?: unknown }
  return { amount: str(columns.amount), currencyCode: str(columns.currencyCode) }
}

/**
 * Maps one `GET /api/agent_orchestrator/executions` (or `/processes/:id`) row to
 * the `ProcessProjection` view. Snake_case/camelCase tolerant, null-safe: a
 * process without a subject still renders by workflowInstanceId/workflow name (spec's
 * honest degradation), never crashes.
 */
export function mapProcessProjection(item: Record<string, unknown>): ProcessProjection | null {
  const workflowInstanceId = str(item.workflow_instance_id) ?? str(item.workflowInstanceId)
  if (!workflowInstanceId) return null
  const agentIdsRaw = (item.agent_ids ?? item.agentIds) as unknown
  const embeddedCost = embeddedCostColumns(item.cost)
  const costAmount = str(item.cost_amount) ?? str(item.costAmount) ?? embeddedCost.amount
  return {
    workflowInstanceId,
    processDefinitionId: str(item.process_definition_id) ?? str(item.processDefinitionId),
    workflowId: str(item.workflow_id) ?? str(item.workflowId),
    workflowVersion: str(item.workflow_version) ?? str(item.workflowVersion),
    subjectType: str(item.subject_type) ?? str(item.subjectType),
    subjectId: str(item.subject_id) ?? str(item.subjectId),
    subjectLabel: str(item.subject_label) ?? str(item.subjectLabel),
    subjectTitle: str(item.subject_title) ?? str(item.subjectTitle),
    subjectValueMinor: num(item.subject_value_minor ?? item.subjectValueMinor),
    subjectCurrency: str(item.subject_currency) ?? str(item.subjectCurrency),
    subjectFraud: bool(item.subject_fraud ?? item.subjectFraud),
    subjectFacets: ((item.subject_facets ?? item.subjectFacets) as ProcessSubjectFacets | null) ?? null,
    status: processStatus(item.status),
    currentStage: str(item.current_stage) ?? str(item.currentStage),
    agentIds: Array.isArray(agentIdsRaw)
      ? agentIdsRaw.filter((id): id is string => typeof id === 'string')
      : [],
    costMinor: num(item.cost_minor ?? item.costMinor),
    costAmount,
    costMicros: amountToMicros(costAmount),
    currency: str(item.cost_currency_code) ?? str(item.costCurrencyCode) ?? embeddedCost.currencyCode ?? str(item.currency),
    runCount: num(item.run_count ?? item.runCount) ?? 0,
    pendingProposalCount: num(item.pending_proposal_count ?? item.pendingProposalCount) ?? 0,
    waitingSince: str(item.waiting_since) ?? str(item.waitingSince),
    openedAt: str(item.opened_at) ?? str(item.openedAt),
    lastActivityAt: str(item.last_activity_at) ?? str(item.lastActivityAt),
    outcome: readProcessOutcome(item),
    outcomeHref: str(item.outcome_href) ?? str(item.outcomeHref),
  }
}

/** Maps a projection row to one Processes-list row (subject-less rows degrade to workflowInstanceId/workflow name). */
export function mapProcessListRow(item: Record<string, unknown>): ProcessListRow | null {
  const projection = mapProcessProjection(item)
  if (!projection) return null
  return {
    id: projection.workflowInstanceId,
    subjectType: projection.subjectType ?? '—',
    subjectLabel: projection.subjectLabel ?? shortCaseId(projection.workflowInstanceId),
    subjectTitle: projection.subjectTitle ?? projection.workflowId ?? '',
    currentStage: projection.currentStage ?? '—',
    status: projection.status,
    agentIds: projection.agentIds,
    // Nulls stay nulls (data-honesty spec §3.7) — a 0-cost or epoch-1970 age
    // ("20000d") is a polite lie; cells render `—` instead.
    costMinor: projection.costMinor,
    costMicros: projection.costMicros ?? null,
    currency: projection.currency,
    openedAt: projection.openedAt,
    subjectValueMinor: projection.subjectValueMinor,
    subjectCurrency: projection.subjectCurrency ?? null,
    subjectFraud: projection.subjectFraud ?? false,
    outcome: projection.outcome ?? null,
    outcomeHref: projection.outcomeHref ?? null,
  }
}
