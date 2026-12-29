import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/core'
import type { SchedulerExecutionRecord } from '../../../trigger-provider.js'
import type { ScheduledJob, ScheduledJobExecution } from '../data/entities.js'
import { readActiveSchedulerQueueJobs } from './triggerProviderOps.js'

export const SCHEDULER_EXECUTION_HISTORY_DAYS = 30

const queueName = 'scheduler-execution'
const historyWindow = `${SCHEDULER_EXECUTION_HISTORY_DAYS} days`

type ScheduleScope = Pick<ScheduledJob, 'id' | 'scopeType' | 'tenantId' | 'organizationId'>
type TerminalOutcome = NonNullable<ScheduledJobExecution['outcome']>
export type SchedulerExecutionHistoryRecord = SchedulerExecutionRecord & {
  outcome: TerminalOutcome | 'attention_required' | null
  reasonCode: string | null
}

type ExecutionWrite = { runId: string; token: string }

type ExecutionInput = {
  queueJobId: string
  occurrenceId?: string
  triggerType?: 'manual' | 'scheduled'
  triggeredByUserId?: string | null
  attemptNumber: number
}

function scopeParams(schedule: ScheduleScope) {
  return [schedule.id, schedule.scopeType, schedule.tenantId ?? null, schedule.organizationId ?? null] as const
}

export async function beginScheduleExecution(
  em: EntityManager,
  schedule: ScheduleScope,
  input: ExecutionInput,
): Promise<ExecutionWrite | null> {
  const runId = input.occurrenceId ? `occurrence:${input.occurrenceId}` : `queue:${input.queueJobId}`
  const token = randomUUID()
  const isManual = input.triggerType === 'manual'
  const conn = em.getConnection()
  const rows = await conn.execute<Array<{ run_id: string }>>(
    `insert into scheduled_job_executions as history (
       scheduled_job_id, scope_type, tenant_id, organization_id, run_id, queue_job_id, trigger_source,
       triggered_by_user_id, started_at, attempts_made, write_token
     ) values (?, ?, ?, ?, ?, ?, ?, ?, clock_timestamp(), ?, ?)
     on conflict (scheduled_job_id, run_id) do update
     set started_at = excluded.started_at, attempts_made = excluded.attempts_made, write_token = excluded.write_token,
         finished_at = null, outcome = null, reason = null, retryable = false
     where ? and history.scope_type = excluded.scope_type
       and history.tenant_id is not distinct from excluded.tenant_id
       and history.organization_id is not distinct from excluded.organization_id
       and history.outcome = 'failed'
       and history.retryable
       and history.attempts_made < excluded.attempts_made
     returning run_id`,
    [
      ...scopeParams(schedule), runId, input.queueJobId, isManual ? 'manual' : 'scheduled',
      isManual ? input.triggeredByUserId ?? null : null, input.attemptNumber, token, !input.occurrenceId,
    ],
  )
  if (rows.length) return { runId, token }
  if (!input.occurrenceId && input.attemptNumber > 1) {
    await conn.execute(
      `update scheduled_job_executions
       set reason = 'execution_result_unknown'
       where scheduled_job_id = ? and scope_type = ?
         and tenant_id is not distinct from ?::uuid and organization_id is not distinct from ?::uuid
         and run_id = ? and attempts_made < ? and outcome is null`,
      [...scopeParams(schedule), runId, input.attemptNumber],
      'run',
    )
  }
  return null
}

export async function finishScheduleExecution(
  em: EntityManager,
  schedule: ScheduleScope,
  execution: ExecutionWrite,
  outcome: TerminalOutcome,
  options: { reason?: string; retryable?: boolean } = {},
): Promise<void> {
  await em.getConnection().execute(
    `update scheduled_job_executions
     set finished_at = clock_timestamp(), outcome = ?, reason = ?, retryable = ?
     where scheduled_job_id = ? and scope_type = ?
       and tenant_id is not distinct from ?::uuid and organization_id is not distinct from ?::uuid
       and run_id = ? and write_token = ? and outcome is null`,
    [outcome, options.reason ?? null, options.retryable ?? false, ...scopeParams(schedule), execution.runId, execution.token],
    'run',
  )
}

export async function pruneScheduleExecutionHistory(em: EntityManager, schedule: ScheduleScope): Promise<void> {
  await em.getConnection().execute(
    `with expired as materialized (
       select scheduled_job_id, run_id from scheduled_job_executions
       where scheduled_job_id = ? and scope_type = ?
         and tenant_id is not distinct from ?::uuid and organization_id is not distinct from ?::uuid
         and started_at < now() - ?::interval
         and (finished_at is null or finished_at < now() - ?::interval)
       order by started_at, run_id limit 100 for update skip locked
     )
     delete from scheduled_job_executions as history using expired
     where history.scheduled_job_id = expired.scheduled_job_id and history.run_id = expired.run_id`,
    [...scopeParams(schedule), historyWindow, historyWindow],
    'run',
  )
}

type HistoryRow = {
  id: string
  started_at: string
  finished_at: string | null
  outcome: SchedulerExecutionHistoryRecord['outcome']
  reason: string | null
  queue_job_id: string
  trigger_source: SchedulerExecutionHistoryRecord['triggerType']
  triggered_by_user_id: string | null
  attempts_made: number
  has_started: boolean
  legacy_completed: boolean
  is_broker_run: boolean
}

function needsBrokerState(row: HistoryRow): boolean {
  return row.is_broker_run && row.outcome === null && row.finished_at === null
}

export async function listScheduleExecutionHistory(
  em: EntityManager,
  schedule: ScheduleScope,
  page: number,
  pageSize: number,
): Promise<{ items: SchedulerExecutionHistoryRecord[]; total: number }> {
  const [result]: Array<{ total: string; items: HistoryRow[] }> = await em.getConnection().execute(
    `with occurrences as (
       select id, scheduled_job_id, scope_type, tenant_id, organization_id, execution_state, delivery_state,
              claimed_at, settled_at, updated_at, attention_reason, queue_job_id, trigger_source,
              triggered_by_user_id, attempt_count
       from scheduled_job_occurrences
       where scheduled_job_id = ? and scope_type = ?
         and tenant_id is not distinct from ?::uuid and organization_id is not distinct from ?::uuid
         and (execution_state <> 'pending' or delivery_state = 'failed')
     ), history as materialized (
       select case when history.run_id like 'occurrence:%' then split_part(history.run_id, ':', 2)
                   else history.queue_job_id end as id,
              history.started_at, coalesce(history.finished_at, occ.settled_at) as finished_at,
              coalesce(history.outcome,
                case when occ.execution_state in ('attention_required', 'failed', 'skipped') then occ.execution_state end,
                case when history.reason = 'execution_result_unknown' then 'attention_required' end) as outcome,
              coalesce(history.reason, case when history.outcome is null then occ.attention_reason end) as reason,
              history.queue_job_id, history.trigger_source, history.triggered_by_user_id,
              case when history.outcome is null then greatest(history.attempts_made - 1, 0) else history.attempts_made end as attempts_made,
              true as has_started,
              coalesce(occ.execution_state = 'completed', false) as legacy_completed,
              history.run_id like 'queue:%' as is_broker_run,
              history.run_id as sort_id
       from scheduled_job_executions as history
       left join occurrences as occ on history.run_id = 'occurrence:' || occ.id::text
       where history.scheduled_job_id = ? and history.scope_type = ?
         and history.tenant_id is not distinct from ?::uuid and history.organization_id is not distinct from ?::uuid
       union all
       select occ.id::text, coalesce(occ.claimed_at, occ.settled_at, occ.updated_at), occ.settled_at,
              case when occ.execution_state in ('skipped', 'failed', 'attention_required') then occ.execution_state
                   when occ.execution_state <> 'completed' and occ.delivery_state = 'failed' then 'failed' end,
              occ.attention_reason, coalesce(occ.queue_job_id, 'occ-' || occ.id::text), occ.trigger_source,
              occ.triggered_by_user_id, occ.attempt_count, occ.claimed_at is not null,
              occ.execution_state = 'completed', false, 'occurrence:' || occ.id::text
       from occurrences as occ
       where not exists (
         select 1 from scheduled_job_executions as recorded
         where recorded.scheduled_job_id = occ.scheduled_job_id and recorded.run_id = 'occurrence:' || occ.id::text
           and recorded.scope_type = occ.scope_type
           and recorded.tenant_id is not distinct from occ.tenant_id
           and recorded.organization_id is not distinct from occ.organization_id
       )
     ), retained as materialized (
       select * from history where greatest(started_at, finished_at) >= now() - ?::interval
     ), page as (
       select * from retained order by started_at desc, sort_id desc limit ? offset ?
     )
     select (select count(*) from retained) as total,
            coalesce(jsonb_agg(page order by started_at desc, sort_id desc), '[]'::jsonb) as items
     from page`,
    [...scopeParams(schedule), ...scopeParams(schedule), historyWindow, pageSize, (page - 1) * pageSize],
  )

  const pendingBrokerIds = result.items.filter(needsBrokerState).map((row) => row.queue_job_id)
  const activeBrokerIds = pendingBrokerIds.length > 0
    ? await readActiveSchedulerQueueJobs(pendingBrokerIds)
    : new Set<string>()
  return {
    total: Number(result.total),
    items: result.items.map((row) => {
      const startedAt = new Date(row.started_at)
      const finishedAt = row.finished_at ? new Date(row.finished_at) : null
      const brokerOutcomeUnknown =
        needsBrokerState(row) && activeBrokerIds !== null && !activeBrokerIds.has(row.queue_job_id)
      const outcome = brokerOutcomeUnknown ? 'attention_required' : row.outcome
      const reason = brokerOutcomeUnknown ? 'execution_result_unknown' : row.reason
      const status = outcome === 'attention_required' || outcome === 'failed'
        ? 'failed'
        : outcome || row.legacy_completed ? 'completed' : 'running'
      return {
        id: row.id,
        scheduleId: schedule.id,
        startedAt: startedAt.toISOString(),
        finishedAt: finishedAt?.toISOString() ?? null,
        status,
        outcome,
        reasonCode: reason,
        triggerType: row.trigger_source,
        triggeredByUserId: row.triggered_by_user_id,
        errorMessage: reason,
        errorStack: null,
        durationMs: finishedAt && row.has_started ? Math.max(0, finishedAt.getTime() - startedAt.getTime()) : null,
        queueJobId: row.queue_job_id,
        queueName,
        attemptsMade: row.attempts_made,
        result: null,
      }
    }),
  }
}
