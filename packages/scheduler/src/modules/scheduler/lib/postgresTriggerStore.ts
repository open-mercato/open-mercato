import { randomUUID } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/core'
import { createQueue, type Queue } from '@open-mercato/queue'
import { createRoutedQueueProducer, getQueueRedisConnectionOptions } from '@open-mercato/queue/factory'
import { isExternalQueueSelected } from '@open-mercato/queue/driver-runtime'
import { isDatabaseRuntimeEnabled, runWithFreshDatabaseExecutionContext } from '@open-mercato/shared/lib/db/runtime'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import type {
  SchedulerActiveClockCallbacks,
  SchedulerExecutionRecord,
  SchedulerTriggerHealthSnapshot,
} from '../../../trigger-provider/types.js'
import { ScheduledJob } from '../data/entities.js'
import { emitSchedulerEvent } from '../events.js'
import { resolveScheduleDatabaseContext, withSchedulerMaintenance } from './databaseContext.js'
import { calculateNextRun } from './nextRunCalculator.js'
import { isScheduleSourceModuleDisabled } from './sourceModuleAvailability.js'

const logger = createLogger('scheduler').child({ component: 'postgres-trigger-store' })
const STALE_CLAIM_BATCH_SIZE = 100
const attentionErrorCodes = {
  publish_attempts_exhausted: 'scheduler.occurrence_publish_attempts_exhausted',
  publish_confirmation_unknown: 'scheduler.occurrence_publish_confirmation_unknown',
  worker_claim_stale: 'scheduler.occurrence_worker_claim_stale',
} as const

export type PostgresExecutionEnvelope = {
  scheduleId: string
  tenantId: string | null
  organizationId: string | null
  scopeType: 'system' | 'organization' | 'tenant'
  triggerType: 'scheduled' | 'manual'
  triggeredByUserId: string | null
  occurrenceId: string
  triggerRevision: number
  scheduledAt: string
}

export type PostgresOccurrencePublishSchedule = Parameters<typeof resolveScheduleDatabaseContext>[0]

export type PostgresOccurrencePublisher = (
  envelope: PostgresExecutionEnvelope,
  options: { jobId: string; schedule?: PostgresOccurrencePublishSchedule },
) => Promise<string>

function getSqlExecutor(em: EntityManager) {
  const connection = em.getConnection()
  const transaction = em.getTransactionContext()
  return {
    execute<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T> {
      return connection.execute(sql, params, 'all', transaction)
    },
  }
}

type DueScheduleRow = {
  id: string
  scope_type: 'system' | 'organization' | 'tenant'
  tenant_id: string | null
  organization_id: string | null
  schedule_type: 'cron' | 'interval'
  schedule_value: string
  timezone: string | null
  trigger_revision: number | string
  next_run_at: Date | string
  source_type?: 'user' | 'module' | null
  source_module?: string | null
}

type ClaimedOccurrenceRow = {
  id: string
  scheduled_job_id: string
  tenant_id: string | null
  organization_id: string | null
  scope_type: 'system' | 'organization' | 'tenant'
  trigger_revision: number | string
  scheduled_at: Date | string
  attempt_count: number | string
  trigger_source?: 'scheduled' | 'manual' | null
  triggered_by_user_id?: string | null
  live_is_enabled: boolean | null
  live_deleted_at: Date | string | null
  live_trigger_revision: number | string | null
  live_scope_type: string | null
  live_tenant_id: string | null
  live_organization_id: string | null
  live_source_type?: 'user' | 'module' | null
  live_source_module?: string | null
  live_created_by_user_id?: string | null
  live_updated_by_user_id?: string | null
  live_target_type?: 'queue' | 'command' | null
  live_target_queue?: string | null
  live_target_payload?: Record<string, unknown> | null
}

type OccurrenceHistoryRow = {
  id: string
  scheduled_job_id: string
  scheduled_at: Date | string
  claimed_at: Date | string | null
  settled_at: Date | string | null
  delivery_state: string
  execution_state: string
  trigger_source?: string | null
  triggered_by_user_id?: string | null
  attention_reason: string | null
  queue_job_id: string | null
  attempt_count: number | string
  created_at: Date | string
}

type HeartbeatRow = {
  db_now?: Date | string
  last_seen_at: Date | string
  oldest_pending_at: Date | string | null
  pending_count: number | string
  attention_required_count: number | string
  unclaimed_count: number | string | null
  oldest_unclaimed_at: Date | string | null
  last_error_code: string | null
}

type StaleClaimRow = {
  id: string
  scheduled_job_id: string
  tenant_id: string | null
  organization_id: string | null
  scope_type: 'system' | 'organization' | 'tenant'
}

function toDateOrNull(value: Date | string | null | undefined): Date | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

function toInt(value: number | string | null | undefined): number {
  const num = typeof value === 'number' ? value : Number.parseInt(String(value ?? '0'), 10)
  return Number.isFinite(num) ? num : 0
}

function firstFutureSlot(row: DueScheduleRow, scheduledAt: Date, dbNow: Date): Date | null {
  const timezone = row.timezone || 'UTC'
  if (row.schedule_type === 'cron') {
    return calculateNextRun('cron', row.schedule_value, timezone, dbNow)
  }
  const followingSlot = calculateNextRun('interval', row.schedule_value, timezone, scheduledAt)
  if (!followingSlot) return null
  const intervalMs = followingSlot.getTime() - scheduledAt.getTime()
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return null
  const elapsedIntervals = Math.floor((dbNow.getTime() - scheduledAt.getTime()) / intervalMs)
  const nextSlot = new Date(scheduledAt.getTime() + (elapsedIntervals + 1) * intervalMs)
  return toDateOrNull(nextSlot)
}

export function buildOccurrenceQueueJobId(occurrenceId: string): string {
  return `occ-${occurrenceId}`
}

async function runMaintenanceEm<T>(
  emProvider: (() => EntityManager) | undefined,
  operation: string,
  fn: (em: EntityManager) => Promise<T>,
): Promise<T> {
  if (isDatabaseRuntimeEnabled()) {
    return withSchedulerMaintenance(operation, fn)
  }
  if (emProvider) {
    const em = emProvider().fork({ clear: true })
    try {
      return await fn(em)
    } finally {
      em.clear()
    }
  }
  const { getOrm } = await import('@open-mercato/shared/lib/db/mikro')
  const orm = await getOrm()
  const em = orm.em.fork({ clear: true })
  try {
    return await fn(em)
  } finally {
    em.clear()
  }
}

export async function reserveDueOccurrencesInEm(
  em: EntityManager,
  options: { batchSize: number; leaseOwner: string; signal?: AbortSignal },
): Promise<{ reservedCount: number; skippedCount: number }> {
  if (options.signal?.aborted) return { reservedCount: 0, skippedCount: 0 }

  let reservedCount = 0
  let skippedCount = 0

  await em.transactional(async (txEm) => {
    const conn = getSqlExecutor(txEm)
    const nowRows = await conn.execute<Array<{ db_now: Date | string }>>('select now() as db_now')
    const dbNow = toDateOrNull(nowRows?.[0]?.db_now) ?? new Date()

    const dueRows = await conn.execute<DueScheduleRow[]>(
      `select id, scope_type, tenant_id, organization_id, schedule_type, schedule_value, timezone, trigger_revision, next_run_at, source_type, source_module
       from scheduled_jobs
       where is_enabled = true
         and deleted_at is null
         and next_run_at is not null
         and next_run_at <= ?
       order by next_run_at asc, id asc
       limit ?
       for update skip locked`,
      [dbNow, options.batchSize],
    )

    for (const row of dueRows) {
      const scheduledAt = toDateOrNull(row.next_run_at)
      if (!scheduledAt) {
        skippedCount += 1
        await conn.execute('update scheduled_jobs set next_run_at = null where id = ?', [row.id])
        continue
      }

      const nextFutureRun = firstFutureSlot(row, scheduledAt, dbNow)
      if (!nextFutureRun) {
        skippedCount += 1
        // Quarantine uncalculatable rows by clearing next_run_at (without mutating updated_at)
        // so poison rows cannot cause head-of-line starvation of healthy due schedules (SCH-06).
        await conn.execute('update scheduled_jobs set next_run_at = null where id = ?', [row.id])
        logger.warn('Cleared next_run_at for due schedule because next future run could not be calculated', {
          scheduleId: row.id,
          scheduleType: row.schedule_type,
        })
        try {
          getTelemetryRuntime()?.reportError(
            new Error('[internal] Failed to calculate next future run for due schedule; cleared next_run_at'),
            {
              module: 'scheduler',
              code: 'scheduler.next_run_calculation_failed',
              attributes: { scheduleId: row.id, scheduleType: row.schedule_type },
            },
          )
        } catch {
          // ignore telemetry errors
        }
        continue
      }

      if (isScheduleSourceModuleDisabled({ sourceType: row.source_type, sourceModule: row.source_module })) {
        skippedCount += 1
        await conn.execute('update scheduled_jobs set next_run_at = ? where id = ?', [nextFutureRun, row.id])
        logger.debug('Skipping schedule reservation because source module is disabled', {
          scheduleId: row.id,
          sourceModule: row.source_module,
        })
        continue
      }

      const triggerRevision = Math.max(1, toInt(row.trigger_revision))
      const inserted = await conn.execute<Array<{ id: string }>>(
        `insert into scheduled_job_occurrences (
           scheduled_job_id,
           tenant_id,
           organization_id,
           scope_type,
           trigger_revision,
           scheduled_at,
           delivery_state,
           execution_state,
           attempt_count,
           created_at,
           updated_at
         ) values (?, ?, ?, ?, ?, ?, 'pending', 'pending', 0, ?, ?)
         on conflict (scheduled_job_id, trigger_revision, scheduled_at) do nothing
         returning id`,
        [
          row.id,
          row.tenant_id,
          row.organization_id,
          row.scope_type,
          triggerRevision,
          scheduledAt,
          dbNow,
          dbNow,
        ],
      )

      // Advance next_run_at without touching scheduled_jobs.updated_at.
      await conn.execute(
        'update scheduled_jobs set next_run_at = ? where id = ?',
        [nextFutureRun, row.id],
      )

      if (inserted.length > 0) {
        reservedCount += 1
      } else {
        skippedCount += 1
      }
    }
  })

  return { reservedCount, skippedCount }
}

export async function reserveManualOccurrenceInEm(
  em: EntityManager,
  options: {
    schedule: Pick<ScheduledJob, 'id' | 'scopeType' | 'tenantId' | 'organizationId' | 'triggerRevision'>
    triggeredByUserId: string | null
  },
): Promise<{ occurrenceId: string; queueJobId: string; scheduledAt: Date }> {
  const conn = getSqlExecutor(em)
  const triggerRevision = Math.max(1, toInt(options.schedule.triggerRevision ?? 1))
  const tenantId = options.schedule.tenantId ?? null
  const organizationId = options.schedule.organizationId ?? null

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const inserted = await conn.execute<Array<{ id: string; scheduled_at: Date | string }>>(
      `insert into scheduled_job_occurrences (
         scheduled_job_id,
         tenant_id,
         organization_id,
         scope_type,
         trigger_revision,
         scheduled_at,
         delivery_state,
         execution_state,
         attempt_count,
         trigger_source,
         triggered_by_user_id,
         created_at,
         updated_at
       ) values (
         ?, ?, ?, ?, ?,
         date_trunc('milliseconds', clock_timestamp()) + (? * interval '1 millisecond'),
         'pending', 'pending', 0, 'manual', ?,
         clock_timestamp(), clock_timestamp()
       )
       on conflict (scheduled_job_id, trigger_revision, scheduled_at) do nothing
       returning id, scheduled_at`,
      [
        options.schedule.id,
        tenantId,
        organizationId,
        options.schedule.scopeType,
        triggerRevision,
        attempt,
        options.triggeredByUserId ?? null,
      ],
    )
    const row = inserted?.[0]
    if (row?.id) {
      const scheduledAt = toDateOrNull(row.scheduled_at) ?? new Date()
      return {
        occurrenceId: row.id,
        queueJobId: buildOccurrenceQueueJobId(row.id),
        scheduledAt,
      }
    }
  }

  throw new Error('[internal] Could not reserve a unique manual scheduler occurrence')
}

export async function listPostgresScheduleExecutionsInEm(
  em: EntityManager,
  options: { scheduleId: string; limit: number },
): Promise<SchedulerExecutionRecord[]> {
  const limit = Math.max(1, Math.min(100, Math.floor(options.limit)))
  const conn = getSqlExecutor(em)
  const rows = await conn.execute<OccurrenceHistoryRow[]>(
    `select
       id,
       scheduled_job_id,
       scheduled_at,
       claimed_at,
       settled_at,
       delivery_state,
       execution_state,
       trigger_source,
       triggered_by_user_id,
       attention_reason,
       queue_job_id,
       attempt_count,
       created_at
     from scheduled_job_occurrences
     where scheduled_job_id = ?
     order by scheduled_at desc, created_at desc
     limit ?`,
    [options.scheduleId, limit],
  )

  return (rows ?? []).map((row): SchedulerExecutionRecord => {
    const claimedAt = toDateOrNull(row.claimed_at)
    const scheduledAt = toDateOrNull(row.scheduled_at) ?? toDateOrNull(row.created_at) ?? new Date()
    const settledAt = toDateOrNull(row.settled_at)
    const startedAt = claimedAt ?? scheduledAt

    let status: SchedulerExecutionRecord['status']
    if (row.execution_state === 'completed' || row.execution_state === 'skipped') {
      status = 'completed'
    } else if (
      row.execution_state === 'failed'
      || row.execution_state === 'attention_required'
      || row.delivery_state === 'failed'
    ) {
      status = 'failed'
    } else if (row.execution_state === 'claimed') {
      status = 'running'
    } else {
      status = 'waiting'
    }

    return {
      id: row.id,
      scheduleId: row.scheduled_job_id,
      startedAt: startedAt.toISOString(),
      finishedAt: settledAt ? settledAt.toISOString() : null,
      status,
      triggerType: row.trigger_source === 'manual' ? 'manual' : 'scheduled',
      triggeredByUserId: row.triggered_by_user_id ?? null,
      errorMessage: row.attention_reason ?? null,
      errorStack: null,
      durationMs: settledAt && claimedAt ? Math.max(0, settledAt.getTime() - claimedAt.getTime()) : null,
      queueJobId: row.queue_job_id ?? buildOccurrenceQueueJobId(row.id),
      queueName: 'scheduler-execution',
      attemptsMade: toInt(row.attempt_count),
      result: null,
    }
  })
}

function createDefaultPublisher(emProvider?: () => EntityManager): {
  publish: PostgresOccurrencePublisher
  close: () => Promise<void>
} {
  let baselineQueue: Queue<PostgresExecutionEnvelope> | null = null

  const getProducer = (): Pick<Queue<PostgresExecutionEnvelope>, 'name' | 'enqueue'> => {
    if (isExternalQueueSelected('scheduler-execution')) {
      return createRoutedQueueProducer<PostgresExecutionEnvelope>('scheduler-execution')
    }
    if (!baselineQueue) {
      baselineQueue = createQueue<PostgresExecutionEnvelope>('scheduler-execution', 'async', {
        connection: getQueueRedisConnectionOptions(),
      })
    }
    return baselineQueue
  }

  return {
    async publish(envelope, { jobId, schedule }) {
      const targetQueue = getProducer()
      if (isDatabaseRuntimeEnabled()) {
        const databaseContext = schedule
          ? await resolveScheduleDatabaseContext(schedule)
          : await runMaintenanceEm(
            emProvider,
            'scheduler.postgres-publish-context',
            async (em) => {
              const scope = { tenantId: envelope.tenantId, organizationId: envelope.organizationId }
              const loaded = await findOneWithDecryption(em as Parameters<typeof findOneWithDecryption>[0], ScheduledJob, {
                id: envelope.scheduleId,
                scopeType: envelope.scopeType,
                ...scope,
                deletedAt: null,
              }, undefined, scope)
              if (!loaded) {
                throw new Error('[internal] Schedule disappeared before publication')
              }
              return resolveScheduleDatabaseContext(loaded)
            },
          )
        return runWithFreshDatabaseExecutionContext(databaseContext, () =>
          targetQueue.enqueue(envelope, { jobId }),
        )
      }
      return targetQueue.enqueue(envelope, { jobId })
    },
    async close() {
      if (baselineQueue) {
        const current = baselineQueue
        baselineQueue = null
        await current.close()
      }
    },
  }
}

async function emitAttentionRequiredNotification(params: {
  scheduleId: string
  occurrenceId: string
  tenantId: string | null
  organizationId: string | null
  reason: keyof typeof attentionErrorCodes
}): Promise<void> {
  logger.warn('Scheduler occurrence requires operator attention', {
    scheduleId: params.scheduleId,
    occurrenceId: params.occurrenceId,
    reason: params.reason,
  })
  try {
    getTelemetryRuntime()?.reportError(
      new Error(`[internal] Scheduler occurrence entered attention_required (${params.reason})`),
      {
        module: 'scheduler',
        code: attentionErrorCodes[params.reason],
        attributes: {
          scheduleId: params.scheduleId,
          occurrenceId: params.occurrenceId,
        },
      },
    )
  } catch {
    // ignore telemetry failures
  }
  try {
    await emitSchedulerEvent('scheduler.job.failed', {
      scheduleId: params.scheduleId,
      occurrenceId: params.occurrenceId,
      tenantId: params.tenantId,
      organizationId: params.organizationId,
      attentionRequired: true,
      reason: params.reason,
    }, { persistent: false })
  } catch {
    // event emission is best-effort
  }
}

async function markPublicationExhausted(
  conn: ReturnType<typeof getSqlExecutor>,
  occurrence: ClaimedOccurrenceRow,
  leaseOwner: string,
  reason: 'publish_attempts_exhausted' | 'publish_confirmation_unknown',
): Promise<void> {
  const marked = await conn.execute<Array<{ id: string }>>(
    `update scheduled_job_occurrences
     set delivery_state = 'failed',
         execution_state = 'attention_required',
         attention_reason = ?,
         queue_job_id = coalesce(queue_job_id, ?),
         lease_owner = null,
         lease_expires_at = null,
         updated_at = statement_timestamp()
     where id = ?
       and lease_owner = ?
       and delivery_state = 'pending'
       and execution_state = 'pending'
     returning id`,
    [reason, buildOccurrenceQueueJobId(occurrence.id), occurrence.id, leaseOwner],
  )
  if (marked.length > 0) {
    await emitAttentionRequiredNotification({
      scheduleId: occurrence.scheduled_job_id,
      occurrenceId: occurrence.id,
      tenantId: occurrence.tenant_id ?? null,
      organizationId: occurrence.organization_id ?? null,
      reason,
    })
  }
}

export async function publishPendingOccurrencesInEm(
  em: EntityManager,
  publisher: PostgresOccurrencePublisher,
  options: {
    batchSize: number
    leaseOwner: string
    leaseMs: number
    maxAttempts: number
    signal?: AbortSignal
  },
): Promise<{
  publishedCount: number
  failedCount: number
  oldestPendingAt: Date | null
  pendingCount: number
  attentionRequiredCount: number
  unclaimedCount?: number
  oldestUnclaimedAt?: Date | null
  lastErrorCode?: string | null
}> {
  if (options.signal?.aborted) {
    return {
      publishedCount: 0,
      failedCount: 0,
      oldestPendingAt: null,
      pendingCount: 0,
      attentionRequiredCount: 0,
      lastErrorCode: null,
    }
  }

  const leaseOwner = `${options.leaseOwner}:${randomUUID()}`
  const claimed = await em.transactional(async (txEm) => {
    const conn = getSqlExecutor(txEm)
    const nowRows = await conn.execute<Array<{ db_now: Date | string }>>('select now() as db_now')
    const dbNow = toDateOrNull(nowRows?.[0]?.db_now) ?? new Date()
    const leaseUntil = new Date(dbNow.getTime() + options.leaseMs)

    const rows = await conn.execute<Array<{ id: string }>>(
      `select id
       from scheduled_job_occurrences
       where delivery_state = 'pending'
         and execution_state = 'pending'
         and (lease_expires_at is null or lease_expires_at <= ?)
         and (next_retry_at is null or next_retry_at <= ?)
       order by scheduled_at asc, id asc
       limit ?
       for update skip locked`,
      [dbNow, dbNow, options.batchSize],
    )
    if (rows.length === 0) return [] as ClaimedOccurrenceRow[]

    const ids = rows.map((row) => row.id)
    const placeholders = ids.map(() => '?').join(', ')
    await conn.execute(
      `update scheduled_job_occurrences
       set lease_owner = ?,
           lease_expires_at = ?,
           updated_at = ?
       where id in (${placeholders})`,
      [leaseOwner, leaseUntil, dbNow, ...ids],
    )

    return conn.execute<ClaimedOccurrenceRow[]>(
      `select
         o.id,
         o.scheduled_job_id,
         o.tenant_id,
         o.organization_id,
         o.scope_type,
         o.trigger_revision,
         o.scheduled_at,
         o.attempt_count,
         o.trigger_source,
         o.triggered_by_user_id,
         j.is_enabled as live_is_enabled,
         j.deleted_at as live_deleted_at,
         j.trigger_revision as live_trigger_revision,
         j.scope_type as live_scope_type,
         j.tenant_id as live_tenant_id,
         j.organization_id as live_organization_id,
         j.source_type as live_source_type,
         j.source_module as live_source_module,
         j.created_by_user_id as live_created_by_user_id,
         j.updated_by_user_id as live_updated_by_user_id,
         j.target_type as live_target_type,
         j.target_queue as live_target_queue,
         j.target_payload as live_target_payload
       from scheduled_job_occurrences o
       left join scheduled_jobs j on j.id = o.scheduled_job_id
       where o.id in (${placeholders})
       order by o.scheduled_at asc, o.id asc`,
      ids,
    )
  })

  // Step 2: Publish outside the transaction (zero DB locks held during queue I/O).
  const conn = getSqlExecutor(em)
  let publishedCount = 0
  let failedCount = 0
  let lastErrorCode: string | null = null

  for (const occ of claimed) {
    if (options.signal?.aborted) break

    const occRevision = toInt(occ.trigger_revision)
    const liveRevision = occ.live_trigger_revision !== null ? toInt(occ.live_trigger_revision) : null
    const scopeMatches =
      occ.live_scope_type === occ.scope_type
      && (occ.live_tenant_id ?? null) === (occ.tenant_id ?? null)
      && (occ.live_organization_id ?? null) === (occ.organization_id ?? null)

    const isSuperseded =
      occ.live_is_enabled !== true
      || occ.live_deleted_at !== null
      || liveRevision === null
      || liveRevision !== occRevision
      || !scopeMatches

    if (isSuperseded) {
      await conn.execute(
        `update scheduled_job_occurrences
         set delivery_state = 'superseded',
             execution_state = 'skipped',
             settled_at = now(),
             lease_owner = null,
             lease_expires_at = null,
             updated_at = now()
         where id = ?
           and lease_owner = ?
           and lease_expires_at > statement_timestamp()
           and delivery_state = 'pending'
           and execution_state = 'pending'`,
        [occ.id, leaseOwner],
      )
      continue
    }

    const scheduledAt = toDateOrNull(occ.scheduled_at) ?? new Date()
    const triggerType: 'scheduled' | 'manual' = occ.trigger_source === 'manual' ? 'manual' : 'scheduled'
    const envelope: PostgresExecutionEnvelope = {
      scheduleId: occ.scheduled_job_id,
      tenantId: occ.tenant_id ?? null,
      organizationId: occ.organization_id ?? null,
      scopeType: occ.scope_type,
      triggerType,
      triggeredByUserId: triggerType === 'manual' ? (occ.triggered_by_user_id ?? null) : null,
      occurrenceId: occ.id,
      triggerRevision: occRevision,
      scheduledAt: scheduledAt.toISOString(),
    }

    if (toInt(occ.attempt_count) >= options.maxAttempts) {
      await markPublicationExhausted(conn, occ, leaseOwner, 'publish_confirmation_unknown')
      continue
    }

    const [attempt] = await conn.execute<Array<{ attempt_count: number | string }>>(
      `update scheduled_job_occurrences
       set attempt_count = attempt_count + 1,
           lease_expires_at = statement_timestamp() + (? * interval '1 millisecond'),
           updated_at = statement_timestamp()
       where id = ?
         and lease_owner = ?
         and lease_expires_at > statement_timestamp()
         and delivery_state = 'pending'
         and execution_state = 'pending'
       returning attempt_count`,
      [options.leaseMs, occ.id, leaseOwner],
    )
    if (!attempt) continue

    const publishSchedule: PostgresOccurrencePublishSchedule | undefined = occ.live_source_type && occ.live_target_type
      ? {
          id: occ.scheduled_job_id,
          scopeType: occ.scope_type,
          tenantId: occ.tenant_id ?? null,
          organizationId: occ.organization_id ?? null,
          sourceType: occ.live_source_type,
          sourceModule: occ.live_source_module ?? null,
          createdByUserId: occ.live_created_by_user_id ?? null,
          updatedByUserId: occ.live_updated_by_user_id ?? null,
          targetType: occ.live_target_type,
          targetQueue: occ.live_target_queue ?? null,
          targetPayload: occ.live_target_payload ?? null,
        }
      : undefined

    let queueJobId: string
    try {
      queueJobId = await publisher(
        envelope,
        publishSchedule
          ? { jobId: buildOccurrenceQueueJobId(occ.id), schedule: publishSchedule }
          : { jobId: buildOccurrenceQueueJobId(occ.id) },
      )
    } catch {
      failedCount += 1
      lastErrorCode = 'publish_failed'
      const attempts = toInt(attempt.attempt_count)
      if (attempts >= options.maxAttempts) {
        await markPublicationExhausted(conn, occ, leaseOwner, 'publish_attempts_exhausted')
      } else {
        const backoffMs = Math.min(60_000, 1_000 * (2 ** Math.max(0, attempts - 1)))
        await conn.execute(
          `update scheduled_job_occurrences
           set next_retry_at = statement_timestamp() + (? * interval '1 millisecond'),
               lease_owner = null,
               lease_expires_at = null,
               updated_at = statement_timestamp()
           where id = ?
             and lease_owner = ?
             and delivery_state = 'pending'
             and execution_state = 'pending'`,
          [backoffMs, occ.id, leaseOwner],
        )
      }
      continue
    }

    const accepted = await conn.execute<Array<{ id: string }>>(
      `update scheduled_job_occurrences
       set delivery_state = 'accepted',
           queue_job_id = ?,
           lease_owner = null,
           lease_expires_at = null,
           updated_at = case when execution_state = 'pending' then now() else updated_at end
       where id = ?
         and lease_owner = ?
         and delivery_state in ('pending', 'accepted')
       returning id`,
      [queueJobId, occ.id, leaseOwner],
    )
    publishedCount += accepted.length
  }

  // Step 3: Aggregate sanitized pending/attention metrics for the heartbeat projection.
  const aggRows = await conn.execute<Array<{
    oldest_pending_at: Date | string | null
    pending_count: number | string
    attention_required_count: number | string
    unclaimed_count: number | string
    oldest_unclaimed_at: Date | string | null
  }>>(
    `select
       min(case when delivery_state = 'pending' and execution_state = 'pending' then scheduled_at else null end) as oldest_pending_at,
       count(*) filter (where delivery_state = 'pending' and execution_state = 'pending') as pending_count,
       count(*) filter (where execution_state = 'attention_required' and resolved_at is null) as attention_required_count,
       count(*) filter (where delivery_state = 'accepted' and execution_state = 'pending') as unclaimed_count,
       min(updated_at) filter (where delivery_state = 'accepted' and execution_state = 'pending') as oldest_unclaimed_at
     from scheduled_job_occurrences`,
  )
  const agg = aggRows?.[0]

  return {
    publishedCount,
    failedCount,
    oldestPendingAt: toDateOrNull(agg?.oldest_pending_at),
    pendingCount: toInt(agg?.pending_count),
    attentionRequiredCount: toInt(agg?.attention_required_count),
    unclaimedCount: toInt(agg?.unclaimed_count),
    oldestUnclaimedAt: toDateOrNull(agg?.oldest_unclaimed_at),
    lastErrorCode,
  }
}

export async function reconcileStaleClaimsInEm(
  em: EntityManager,
  options: { staleAfterMs: number; signal?: AbortSignal },
): Promise<{ attentionMarkedCount: number }> {
  if (options.signal?.aborted) return { attentionMarkedCount: 0 }
  const conn = getSqlExecutor(em)

  const staleRows = await conn.execute<StaleClaimRow[]>(
    `with stale_claims as (
       select id
       from scheduled_job_occurrences
       where execution_state = 'claimed'
         and claimed_at <= statement_timestamp() - (? * interval '1 millisecond')
         and updated_at <= statement_timestamp() - (? * interval '1 millisecond')
       order by claimed_at asc, id asc
       limit ?
       for update skip locked
     )
     update scheduled_job_occurrences
     set execution_state = 'attention_required',
         attention_reason = 'worker_claim_stale',
         updated_at = statement_timestamp()
     where id in (select id from stale_claims)
     returning id, scheduled_job_id, tenant_id, organization_id, scope_type`,
    [options.staleAfterMs, options.staleAfterMs, STALE_CLAIM_BATCH_SIZE],
  )

  for (const row of staleRows) {
    await emitAttentionRequiredNotification({
      scheduleId: row.scheduled_job_id,
      occurrenceId: row.id,
      tenantId: row.tenant_id ?? null,
      organizationId: row.organization_id ?? null,
      reason: 'worker_claim_stale',
    })
  }

  return { attentionMarkedCount: staleRows.length }
}

export async function recordHeartbeatInEm(
  em: EntityManager,
  options: {
    deploymentId: string
    providerId: string
    processInstanceId: string
    oldestPendingAt: Date | null
    pendingCount: number
    attentionRequiredCount: number
    unclaimedCount?: number
    oldestUnclaimedAt?: Date | null
    lastErrorCode?: string | null
  },
): Promise<void> {
  const conn = getSqlExecutor(em)
  await conn.execute(
    `insert into scheduler_trigger_heartbeats (
       deployment_id,
       provider_id,
       process_instance_id,
       last_seen_at,
       oldest_pending_at,
       pending_count,
       attention_required_count,
       unclaimed_count,
       oldest_unclaimed_at,
       last_error_code,
       updated_at
     ) values (?, ?, ?, now(), ?, ?, ?, ?, ?, ?, now())
     on conflict (deployment_id, provider_id, process_instance_id)
     do update set
       last_seen_at = now(),
       oldest_pending_at = excluded.oldest_pending_at,
       pending_count = excluded.pending_count,
       attention_required_count = excluded.attention_required_count,
       unclaimed_count = excluded.unclaimed_count,
       oldest_unclaimed_at = excluded.oldest_unclaimed_at,
       last_error_code = excluded.last_error_code,
       updated_at = now()`,
    [
      options.deploymentId,
      options.providerId,
      options.processInstanceId,
      options.oldestPendingAt,
      options.pendingCount,
      options.attentionRequiredCount,
      options.unclaimedCount ?? null,
      options.oldestUnclaimedAt ?? null,
      options.lastErrorCode ?? null,
    ],
  )
}

export async function pruneOperationalStateInEm(
  em: EntityManager,
  options: { settledRetentionMs: number; heartbeatExpiryMs: number; batchSize: number },
): Promise<{ prunedOccurrences: number; prunedHeartbeats: number }> {
  const conn = getSqlExecutor(em)

  const deletedOccurrences = await conn.execute<Array<{ id: string }>>(
    `delete from scheduled_job_occurrences
     where id in (
       select id
       from scheduled_job_occurrences
       where (execution_state in ('completed', 'failed', 'skipped') or resolved_at is not null)
         and greatest(settled_at, resolved_at) <= now() - (? * interval '1 millisecond')
       order by greatest(settled_at, resolved_at) asc, id asc
       limit ?
     )
     returning id`,
    [options.settledRetentionMs, options.batchSize],
  )

  const deletedHeartbeats = await conn.execute<Array<{ id: string }>>(
    `delete from scheduler_trigger_heartbeats
     where id in (
       select id
       from scheduler_trigger_heartbeats
       where last_seen_at <= now() - (? * interval '1 millisecond')
       order by last_seen_at asc
       limit ?
     )
     returning id`,
    [options.heartbeatExpiryMs, options.batchSize],
  )

  return {
    prunedOccurrences: deletedOccurrences.length,
    prunedHeartbeats: deletedHeartbeats.length,
  }
}

/**
 * Reads deployment-level PostgreSQL trigger health strictly from the `global`
 * `scheduler_trigger_heartbeats` table — never touching `scheduled_job_occurrences`
 * across tenants and requiring zero web maintenance credentials.
 */
export async function readPostgresDeploymentHealthFromEm(
  em: EntityManager,
  options: {
    deploymentId: string
    providerId: string
    maxHeartbeatAgeMs: number
    maxPendingAgeMs: number
    now?: Date
  },
): Promise<SchedulerTriggerHealthSnapshot> {
  const conn = getSqlExecutor(em)
  const rows = await conn.execute<HeartbeatRow[]>(
    `select now() as db_now, last_seen_at, oldest_pending_at, pending_count, attention_required_count,
       unclaimed_count, oldest_unclaimed_at, last_error_code
     from scheduler_trigger_heartbeats
     where deployment_id = ?
       and provider_id = ?
     order by last_seen_at desc
     limit 50`,
    [options.deploymentId, options.providerId],
  )

  if (!rows || rows.length === 0) {
    return {
      state: 'unknown',
      observedAt: null,
      reasonCode: 'no_active_controller',
      attentionRequiredCount: 0,
    }
  }

  const now = options.now ?? toDateOrNull(rows[0]?.db_now) ?? new Date()

  let latestSeen: Date | null = null
  const freshCutoffMs = now.getTime() - options.maxHeartbeatAgeMs
  let freshCount = 0
  let maxAttention = 0
  let oldestPending: Date | null = null
  let firstErrorCode: string | null = null
  let executionBacklog: SchedulerTriggerHealthSnapshot['executionBacklog']

  for (const row of rows) {
    const seen = toDateOrNull(row.last_seen_at)
    if (!seen) continue
    if (!latestSeen || seen.getTime() > latestSeen.getTime()) {
      latestSeen = seen
    }
    if (seen.getTime() >= freshCutoffMs) {
      freshCount += 1
      const attention = toInt(row.attention_required_count)
      if (attention > maxAttention) maxAttention = attention
      const rowOldestPending = toDateOrNull(row.oldest_pending_at)
      if (rowOldestPending && (!oldestPending || rowOldestPending.getTime() < oldestPending.getTime())) {
        oldestPending = rowOldestPending
      }
      if (!firstErrorCode && typeof row.last_error_code === 'string' && row.last_error_code.trim()) {
        firstErrorCode = row.last_error_code.trim()
      }
      if (!executionBacklog && row.unclaimed_count != null) {
        const oldestAt = toDateOrNull(row.oldest_unclaimed_at)
        const oldestAgeMs = oldestAt ? Math.max(0, now.getTime() - oldestAt.getTime()) : null
        executionBacklog = {
          count: toInt(row.unclaimed_count),
          oldestAgeMs,
          stalled: oldestAgeMs !== null && oldestAgeMs > options.maxPendingAgeMs,
        }
      }
    }
  }

  if (!latestSeen || freshCount === 0) {
    return {
      state: 'unknown',
      observedAt: latestSeen ? latestSeen.toISOString() : null,
      reasonCode: 'heartbeat_stale',
      attentionRequiredCount: 0,
    }
  }

  const deliveryDelayed = oldestPending && now.getTime() - oldestPending.getTime() > options.maxPendingAgeMs
  const reasonCode = maxAttention > 0 ? 'attention_required' : deliveryDelayed ? 'delivery_delayed' : firstErrorCode
  return {
    state: reasonCode ? 'degraded' : 'healthy',
    observedAt: latestSeen.toISOString(),
    attentionRequiredCount: maxAttention,
    ...(reasonCode ? { reasonCode } : {}),
    ...(executionBacklog ? { executionBacklog } : {}),
  }
}

export { claimScheduledJobOccurrence, settleScheduledJobOccurrence } from './occurrenceClaim.js'

export function createPostgresActiveClockCallbacks(options: {
  emProvider?: () => EntityManager
  publisher?: PostgresOccurrencePublisher
} = {}): {
  callbacks: SchedulerActiveClockCallbacks
  close: () => Promise<void>
} {
  const defaultPublisher = options.publisher ? null : createDefaultPublisher(options.emProvider)
  const publishFn = options.publisher ?? defaultPublisher!.publish

  const callbacks: SchedulerActiveClockCallbacks = {
    reserveDueOccurrences(params) {
      return runMaintenanceEm(options.emProvider, 'scheduler.postgres-reserve', (em) =>
        reserveDueOccurrencesInEm(em, params),
      )
    },
    publishPendingOccurrences(params) {
      return runMaintenanceEm(options.emProvider, 'scheduler.postgres-publish', (em) =>
        publishPendingOccurrencesInEm(em, publishFn, params),
      )
    },
    reconcileStaleClaims(params) {
      return runMaintenanceEm(options.emProvider, 'scheduler.postgres-reconcile', (em) =>
        reconcileStaleClaimsInEm(em, params),
      )
    },
    recordHeartbeat(params) {
      return runMaintenanceEm(options.emProvider, 'scheduler.postgres-heartbeat', (em) =>
        recordHeartbeatInEm(em, params),
      )
    },
    pruneOperationalState(params) {
      return runMaintenanceEm(options.emProvider, 'scheduler.postgres-prune', (em) =>
        pruneOperationalStateInEm(em, params),
      )
    },
    readDeploymentHealth(params) {
      return runMaintenanceEm(options.emProvider, 'scheduler.postgres-health', (em) =>
        readPostgresDeploymentHealthFromEm(em, params),
      )
    },
  }

  return {
    callbacks,
    async close() {
      await defaultPublisher?.close()
    },
  }
}
