import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  ProcessInstance,
  AgentProposal,
  AgentRun,
  type ProcessInstanceStatus,
} from '../../data/entities'
import { processSubjectSchema, type ProcessMilestoneReached, type ProcessSubject } from '../../data/validators'
import { emitAgentOrchestratorEvent } from '../../events'
import { declaredOutcomeOf, type ProcessOutcome } from '../tasks/outcome'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { moneyFromColumns, moneyToColumns, type MoneyColumns } from '@open-mercato/shared/lib/db/moneyColumns'
import { addMoney, currenciesEqual, type Money } from '@open-mercato/shared/lib/money'

const logger = createLogger('agent_orchestrator').child({ component: 'process-projection' })

/**
 * Idempotent recompute-from-source maintenance of the `process_instances`
 * read model.
 *
 * This is a PROJECTION and it decides nothing. The `WorkflowInstance` is the one
 * lifecycle owner of a business execution; every field here — `status` included —
 * is derived from that instance, this module's own proposal/run rows and the
 * milestone events, and the row is fully rebuildable (`rebuild-processes` CLI).
 *
 * Every relevant event triggers a FULL recompute of the affected row rather than
 * an increment — an execution has at most dozens of rows, so the recompute is
 * cheap, and it makes the projection inherently idempotent and tolerant of
 * replayed or out-of-order events.
 */

export type ProjectionScope = { tenantId: string; organizationId: string }

/** Workflow-lifecycle terminal resolution requested by a lifecycle subscriber. */
export type TerminalSignal = 'completed' | 'failed' | 'cancelled'

/** The only thing this module asks of the `workflows` peer: read one instance. */
type WorkflowInstanceReader = {
  getWorkflowInstance: (
    em: EntityManager,
    instanceId: string,
  ) => Promise<{ tenantId?: string; organizationId?: string; context?: unknown } | null>
}

export type Resolver = { resolve: <T = unknown>(name: string) => T }

export type RecomputeOptions = {
  /** Subject descriptor carried on the triggering event (re-stamped when present). */
  subject?: ProcessSubject | null
  /** Terminal workflow-instance signal; resolves the terminal status. */
  terminal?: TerminalSignal
  /** Failure text from a terminal `failed` signal. */
  failureReason?: string | null
  /** Stage hint from a workflow lifecycle event (`stepId`); used when newer than agent data. */
  stageHint?: string | null
  /** Workflow identity hints (available on lifecycle payloads). */
  workflowId?: string | null
  workflowVersion?: string | null
  /**
   * Optional DI resolver, used ONLY to read the finished instance's declared
   * outcome from the optional `workflows` peer. Absent peer ⇒ no outcome, which
   * is a valid completion.
   */
  resolver?: Resolver | null
  /**
   * When true (default), missing rows are created. Workflow-lifecycle
   * subscribers pass false: an execution row exists once its process started it
   * or once an INVOKE_AGENT step produced agent activity, so a workflow that
   * involves no agents and no process definition never gets one.
   */
  createIfMissing?: boolean
}

const TERMINAL_STATUSES: ReadonlySet<ProcessInstanceStatus> = new Set([
  'auto_completed', 'completed', 'failed', 'cancelled',
])

type SubjectStatusFlag = 'docsRequested' | 'questionOpen'

const SUBJECT_STATUS_FLAGS: readonly SubjectStatusFlag[] = ['docsRequested', 'questionOpen']

/**
 * The status flag a subject descriptor declares: its own typed field first, else
 * the same key inside `facets`. Null when the descriptor says nothing, so the
 * stored column survives a later subject that does not mention it.
 */
export function readSubjectStatusFlag(subject: ProcessSubject | null, key: SubjectStatusFlag): boolean | null {
  if (!subject) return null
  const declared = subject[key]
  if (typeof declared === 'boolean') return declared
  if (subject.facets) return subject.facets[key] === true
  return null
}

/** Display extras only: the status flags live on their own columns, never in `subject_facets`. */
function displayFacets(facets: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  if (!facets) return null
  const extras = Object.fromEntries(
    Object.entries(facets).filter(([key]) => !SUBJECT_STATUS_FLAGS.includes(key as SubjectStatusFlag)),
  )
  return Object.keys(extras).length > 0 ? extras : null
}

/**
 * Status derivation — first match wins. Tier-A branches derive from agent data
 * alone; the terminal branches (tier B) fire only when a workflow-lifecycle
 * signal marked the execution terminal. Nothing here transitions a lifecycle: it
 * only reads one that already happened.
 */
export function deriveProcessStatus(input: {
  terminal: TerminalSignal | null
  subjectFraud: boolean | null
  docsRequested: boolean
  questionOpen: boolean
  pendingProposalCount: number
  dispositions: string[]
  latestDisposition: string | null
}): ProcessInstanceStatus {
  if (input.terminal === 'failed') return 'failed'
  if (input.terminal === 'cancelled') return 'cancelled'
  const pending = input.pendingProposalCount > 0
  if (input.subjectFraud === true && pending) return 'fraud_hold'
  if (pending && input.docsRequested) return 'docs_requested'
  if (pending && input.questionOpen) return 'question_open'
  if (pending) return 'waiting_on_you'
  if (input.terminal === 'completed') {
    const disposed = input.dispositions.filter((d) => d !== 'pending')
    const allAuto = disposed.length > 0 && disposed.every((d) => d === 'auto_approved')
    return allAuto ? 'auto_completed' : 'completed'
  }
  if (input.latestDisposition === 'auto_approved') return 'auto_completing'
  return 'running'
}

function tryResolveWorkflowInstanceReader(resolver: Resolver | null | undefined): WorkflowInstanceReader | null {
  if (!resolver) return null
  try {
    const executor = resolver.resolve<WorkflowInstanceReader | null>('workflowExecutor')
    return executor && typeof executor.getWorkflowInstance === 'function' ? executor : null
  } catch {
    return null
  }
}

/**
 * What the finished instance DECLARED it produced, under its context `outcome`
 * key. Best-effort: an execution that produced nothing (research, monitoring)
 * declares none and the outcome columns stay null by design.
 *
 * `getWorkflowInstance` is deliberately unscoped upstream, so the instance's own
 * tenant/organization is re-checked against the execution's scope before its
 * context is read — a forged instance id can never pull another tenant's context in.
 */
async function readDeclaredOutcome(
  em: EntityManager,
  resolver: Resolver | null | undefined,
  instanceId: string,
  scope: ProjectionScope,
): Promise<ProcessOutcome | null> {
  const reader = tryResolveWorkflowInstanceReader(resolver)
  if (!reader) return null
  try {
    const instance = await reader.getWorkflowInstance(em, instanceId)
    if (!instance) return null
    if (instance.tenantId !== scope.tenantId || instance.organizationId !== scope.organizationId) return null
    return declaredOutcomeOf(instance.context)
  } catch {
    return null
  }
}

type RunCostSource = {
  id: string
  cost?: MoneyColumns | null
  costMinor?: number | null
  currency?: string | null
}

export type RunCostTotal = {
  /** Exact sum of the runs' Money costs; null when no run carries one. */
  total: Money | null
  /** Micros of every contributing run, legacy `cost_minor`-only runs included. */
  micros: number | null
  currency: string | null
}

function moneyToMicros(money: Money): number {
  return Number(money.amount.times(1_000_000).round(0).toFixed(0))
}

/**
 * Sums an execution's run costs. Runs with a Money cost are added exactly; all
 * of them are priced in one currency, so a run in another currency is skipped
 * (and logged once) rather than failing the projection. A legacy run carrying
 * only `cost_minor` has no Currency to build a Money from, so it contributes to
 * the derived micros / minor totals only, as it did before Money columns.
 */
export function sumRunCosts(runs: readonly RunCostSource[]): RunCostTotal {
  let total: Money | null = null
  let micros: number | null = null
  let currency: string | null = null
  let skippedRunId: string | null = null
  for (const run of runs) {
    if (run.cost && run.cost.amount != null && run.cost.currencyCode) {
      const runCost = moneyFromColumns(run.cost)
      if (total && !currenciesEqual(total.currency, runCost.currency)) {
        skippedRunId ??= run.id
        continue
      }
      total = total ? addMoney(total, runCost) : runCost
      micros = (micros ?? 0) + moneyToMicros(runCost)
      currency ??= runCost.currency.code
      continue
    }
    if (run.costMinor == null) continue
    micros = (micros ?? 0) + Number(run.costMinor) * 10_000
    if (!currency && run.currency) currency = run.currency
  }
  if (skippedRunId) {
    logger.warn('run cost in a different currency skipped from the execution total', {
      runId: skippedRunId,
      currency: total?.currency.code ?? null,
    })
  }
  return { total, micros, currency }
}

export type RecomputeResult = { executionId: string; status: ProcessInstanceStatus } | null

async function projectInTransaction(
  em: EntityManager,
  scope: ProjectionScope,
  workflowInstanceId: string,
  opts: RecomputeOptions,
): Promise<ProcessInstance | null> {
  const where = { tenantId: scope.tenantId, organizationId: scope.organizationId }

  // The row is locked FOR UPDATE before anything is derived from it: the terminal
  // latch below reads `existing.status`, and ~8 persistent subscribers recompute
  // the same execution concurrently. Without the lock a recompute that read the
  // row before a terminal signal committed would write `running` over it.
  // Exclude `milestonesReached` so recompute's UPDATE never touches
  // `milestones_reached` and cannot clobber milestones concurrently appended
  // by `recordMilestoneReached`.
  const existing = await em.findOne(
    ProcessInstance,
    { ...where, workflowInstanceId, deletedAt: null },
    { exclude: ['milestonesReached'], lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
  )
  const [proposals, runs] = await Promise.all([
    em.find(
      AgentProposal,
      { ...where, workflowInstanceId, deletedAt: null },
      {
        orderBy: { createdAt: 'asc' },
        fields: ['id', 'agentId', 'disposition', 'stepId', 'createdAt', 'updatedAt'],
      },
    ),
    em.find(
      AgentRun,
      { ...where, workflowInstanceId, deletedAt: null },
      {
        orderBy: { createdAt: 'asc' },
        fields: ['id', 'agentId', 'costMinor', 'cost', 'currency', 'stepId', 'createdAt', 'updatedAt'],
      },
    ),
  ])

  const hasActivity = proposals.length > 0 || runs.length > 0
  if (!existing && !hasActivity) return null
  if (!existing && opts.createIfMissing === false) return null

  const pendingProposals = proposals.filter((p) => p.disposition === 'pending')
  const dispositions = proposals.map((p) => p.disposition)
  const latestProposal = proposals.length > 0 ? proposals[proposals.length - 1] : null

  const agentIds = Array.from(
    new Set([...runs.map((r) => r.agentId), ...proposals.map((p) => p.agentId)]),
  ).sort((a, b) => a.localeCompare(b))

  const cost = sumRunCosts(runs)
  const costMinor = cost.micros == null ? null : Math.round(cost.micros / 10_000)
  const currency = cost.currency

  const timestamps = [...runs, ...proposals]
  // A row started by its process definition already knows when the EXECUTION was
  // entered — earlier than any agent activity — so its own stamp wins.
  const openedAt =
    existing?.openedAt ??
    (timestamps.length ? new Date(Math.min(...timestamps.map((row) => row.createdAt.getTime()))) : new Date())
  const latestActivityMs = Math.max(
    existing?.lastActivityAt?.getTime() ?? 0,
    ...timestamps.map((row) => (row.updatedAt ?? row.createdAt).getTime()),
  )
  const lastActivityAt = latestActivityMs > 0 ? new Date(latestActivityMs) : new Date()

  // Latest known stage: an explicit lifecycle hint wins; otherwise the newest
  // agent-side stepId (proposals and runs both carry the workflow node id).
  const latestSteppedRow = [...proposals, ...runs]
    .filter((row) => !!row.stepId)
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
    .pop()
  const currentStage = opts.stageHint ?? latestSteppedRow?.stepId ?? existing?.currentStage ?? null

  // Subject: re-stamped whenever the triggering event carries one; a subject-less
  // later event never nulls out a previously stamped subject.
  const parsedSubject = opts.subject ? processSubjectSchema.safeParse(opts.subject) : null
  const subject = parsedSubject?.success ? parsedSubject.data : null

  // Terminal latch: once a row is terminal it can only change via an explicit
  // new terminal signal — a late agent event must not flip completed → running.
  // A `completed` signal that arrived while a proposal was still pending kept
  // `status` non-terminal (e.g. `waiting_on_you`) while stamping `completedAt`,
  // so `completedAt` latches completion until pending proposals clear.
  const priorTerminal: TerminalSignal | null =
    existing && TERMINAL_STATUSES.has(existing.status)
      ? existing.status === 'failed'
        ? 'failed'
        : existing.status === 'cancelled'
          ? 'cancelled'
          : 'completed'
      : existing?.completedAt
        ? 'completed'
        : null

  const subjectFraud = subject?.fraud ?? existing?.subjectFraud ?? null
  const docsRequested = readSubjectStatusFlag(subject, 'docsRequested') ?? existing?.docsRequested ?? false
  const questionOpen = readSubjectStatusFlag(subject, 'questionOpen') ?? existing?.questionOpen ?? false

  const status = deriveProcessStatus({
    terminal: opts.terminal ?? priorTerminal,
    subjectFraud,
    docsRequested,
    questionOpen,
    pendingProposalCount: pendingProposals.length,
    dispositions,
    latestDisposition: latestProposal?.disposition ?? null,
  })

  const waitingSince =
    pendingProposals.length > 0 ? pendingProposals[0].createdAt : null

  const row = existing ?? em.create(ProcessInstance, {
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    workflowInstanceId,
    openedAt,
  })
  row.workflowId = opts.workflowId ?? row.workflowId ?? null
  row.workflowVersion = opts.workflowVersion ?? row.workflowVersion ?? null
  if (subject) {
    const normalizedSubjectLabel = subject.subjectLabel?.trim() || null
    row.subjectType = subject.subjectType ?? row.subjectType ?? null
    row.subjectId = subject.subjectId ?? row.subjectId ?? null
    row.subjectLabel = normalizedSubjectLabel ?? (row.subjectLabel?.trim() || null)
    row.subjectTitle = subject.subjectTitle ?? row.subjectTitle ?? null
    row.subjectValueMinor = subject.valueMinor ?? row.subjectValueMinor ?? null
    row.subjectCurrency = subject.currency ?? row.subjectCurrency ?? null
    row.subjectFraud = subject.fraud ?? row.subjectFraud ?? null
    row.subjectFacets = subject.facets ? displayFacets(subject.facets) : row.subjectFacets ?? null
    if (subject.currency && !row.currency) row.currency = subject.currency
  }
  row.docsRequested = docsRequested
  row.questionOpen = questionOpen
  row.status = status
  row.currentStage = currentStage
  row.agentIds = agentIds
  row.costMinor = costMinor
  row.cost = cost.total ? moneyToColumns(cost.total) : null
  if (currency) row.currency = currency
  row.runCount = runs.length
  row.pendingProposalCount = pendingProposals.length
  row.waitingSince = waitingSince
  row.openedAt = openedAt
  row.lastActivityAt = lastActivityAt

  // Terminal bookkeeping. The outcome is stamped ONCE, on the transition into a
  // terminal state, from what the finished instance DECLARED — nothing derives
  // one, and an absent declaration is a normal completion, not a missing write.
  if (opts.terminal && !priorTerminal) {
    row.completedAt = new Date()
    if (opts.terminal === 'failed' && opts.failureReason) row.failureReason = opts.failureReason
    if (opts.terminal === 'completed') {
      const produced = await readDeclaredOutcome(em, opts.resolver, workflowInstanceId, scope)
      if (produced) {
        row.outcomeType = produced.type
        row.outcomeId = produced.id
        row.outcomeLabel = produced.label ?? null
      }
    }
  }

  em.persist(row)
  await em.flush()
  return row
}

/**
 * Recompute one execution row from proposals + runs and upsert it. Returns null
 * when there is no activity for the execution and `createIfMissing` is off (or
 * nothing to project at all). Emits `process.updated` (clientBroadcast,
 * best-effort) after a successful upsert.
 */
export async function recomputeProcessInstance(
  em: EntityManager,
  scope: ProjectionScope,
  workflowInstanceId: string,
  opts: RecomputeOptions = {},
): Promise<RecomputeResult> {
  const row = await em.transactional((tx) => projectInTransaction(tx, scope, workflowInstanceId, opts))
  if (!row) return null

  // Best-effort live-list echo — a bus failure never fails the projection write.
  try {
    await emitAgentOrchestratorEvent('agent_orchestrator.process.updated', {
      id: row.id,
      workflowInstanceId: row.workflowInstanceId,
      status: row.status,
      tenantId: row.tenantId,
      organizationId: row.organizationId,
    })
  } catch {
    // ignore
  }

  return { executionId: row.id, status: row.status }
}

/**
 * Records one business milestone a workflow emitted. Append-only, idempotent
 * per key, and atomic under concurrent workflow branches: a single conditional
 * PostgreSQL JSONB UPDATE acquires the row lock, checks key presence against
 * the latest committed tuple, and appends in place without a JS read-modify-write.
 *
 * Deliberately NOT part of the recompute: a milestone is an event that HAPPENED,
 * not a value derivable from the current row, so it is the one field the
 * projection accumulates rather than recomputes.
 */
export async function recordMilestoneReached(
  em: EntityManager,
  scope: ProjectionScope,
  workflowInstanceId: string,
  milestone: { key: string; at?: string; data?: Record<string, unknown> | null },
): Promise<RecomputeResult> {
  const entry: ProcessMilestoneReached = {
    key: milestone.key,
    at: milestone.at ?? new Date().toISOString(),
    data: milestone.data ?? null,
  }
  const now = new Date()
  const connection = em.getConnection()

  const updated = (await connection.execute(
    `update process_instances
     set
       milestones_reached = coalesce(milestones_reached, '[]'::jsonb) || ?::jsonb,
       last_activity_at = greatest(last_activity_at, ?::timestamptz),
       updated_at = ?::timestamptz
     where tenant_id = ?
       and organization_id = ?
       and workflow_instance_id = ?
       and deleted_at is null
       and not exists (
         select 1
         from jsonb_array_elements(coalesce(milestones_reached, '[]'::jsonb)) as elem
         where elem->>'key' = ?
       )
     returning id, status`,
    [
      JSON.stringify([entry]),
      now,
      now,
      scope.tenantId,
      scope.organizationId,
      workflowInstanceId,
      entry.key,
    ],
  )) as Array<{ id: string; status: ProcessInstanceStatus }>

  if (Array.isArray(updated) && updated.length > 0) {
    const row = updated[0]
    try {
      await emitAgentOrchestratorEvent('agent_orchestrator.process.updated', {
        id: row.id,
        workflowInstanceId,
        status: row.status,
        tenantId: scope.tenantId,
        organizationId: scope.organizationId,
      })
    } catch {
      // ignore
    }
    return { executionId: row.id, status: row.status }
  }

  const existing = (await connection.execute(
    `select id, status
     from process_instances
     where tenant_id = ?
       and organization_id = ?
       and workflow_instance_id = ?
       and deleted_at is null
     limit 1`,
    [scope.tenantId, scope.organizationId, workflowInstanceId],
  )) as Array<{ id: string; status: ProcessInstanceStatus }>

  if (!Array.isArray(existing) || existing.length === 0) return null
  return { executionId: existing[0].id, status: existing[0].status }
}

type ScopedEventPayload = {
  tenantId?: unknown
  organizationId?: unknown
  workflowInstanceId?: unknown
}

/**
 * Shared subscriber entry: validates the payload scope, resolves the workflow
 * instance id (loading the run row when the event carries only a run id), and
 * recomputes. Fail-soft: malformed payloads and instance-less (playground)
 * activity are silently skipped — the projection only tracks workflow-anchored
 * executions.
 */
export async function recomputeFromEvent(
  em: EntityManager,
  payload: ScopedEventPayload & Record<string, unknown>,
  opts: RecomputeOptions & { resolveInstanceIdFromRunId?: string | null } = {},
): Promise<RecomputeResult> {
  const tenantId = typeof payload.tenantId === 'string' ? payload.tenantId : null
  const organizationId = typeof payload.organizationId === 'string' ? payload.organizationId : null
  if (!tenantId || !organizationId) return null

  let workflowInstanceId =
    typeof payload.workflowInstanceId === 'string' && payload.workflowInstanceId ? payload.workflowInstanceId : null
  if (!workflowInstanceId && opts.resolveInstanceIdFromRunId) {
    const run = await em.findOne(
      AgentRun,
      { id: opts.resolveInstanceIdFromRunId, tenantId, organizationId },
      { fields: ['id', 'workflowInstanceId'] },
    )
    workflowInstanceId = run?.workflowInstanceId ?? null
  }
  if (!workflowInstanceId) return null

  return recomputeProcessInstance(em, { tenantId, organizationId }, workflowInstanceId, opts)
}
