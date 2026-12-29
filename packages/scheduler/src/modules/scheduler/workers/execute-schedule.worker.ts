import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { createRoutedQueueProducer, getQueueRedisConnectionOptions, resolveQueueStrategySetting } from '@open-mercato/queue/factory'
import { isExternalQueueSelected } from '@open-mercato/queue/driver-runtime'
import { isDatabaseRuntimeEnabled } from '@open-mercato/shared/lib/db/runtime'
import { resolveScheduleDatabaseContext } from '../lib/databaseContext.js'
import type { QueuedJob, JobContext, WorkerMeta } from '@open-mercato/queue'
import { createQueue } from '@open-mercato/queue'
import type { EntityManager } from '@mikro-orm/core'
import { ScheduledJob } from '../data/entities.js'
import { CommandBus } from '@open-mercato/shared/lib/commands'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { emitSchedulerEvent } from '../events.js'
import {
  assertSchedulerSafeCommandAuthorized,
  SchedulerCommandAuthorizationError,
} from '../lib/scheduler-safe-commands.js'
import {
  buildScheduledCommandContextWithLiveAcl,
  resolveScheduledCommandActorUserId,
  type ScheduledCommandAclService,
} from '../lib/commandContext.js'
import { buildQueueTargetPayload, buildSchedulerIdempotencyKey } from '../lib/queueTargetPayload.js'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  canDispatchScheduleQueueTarget,
  getSchedulerQueueRequiredFeatures,
  sanitizeSchedulerCommandPayload,
  sanitizeSchedulerTargetPayload,
  validateSchedulerTargetPayload,
} from '../lib/safeQueueTargets'
import { describeDisabledSourceModule, isScheduleSourceModuleDisabled } from '../lib/sourceModuleAvailability'
import { recordScheduleLastRunAt, syncScheduleNextRunAt, type ScheduleTimingSnapshot } from '../lib/nextRunSync.js'
import {
  claimScheduledJobOccurrence,
  parseOccurrenceAuthority,
  renewScheduledJobOccurrence,
  settleScheduledJobOccurrence,
  skipObsoleteScheduledJobOccurrence,
  type OccurrenceAuthority,
} from '../lib/occurrenceClaim.js'

import { beginScheduleExecution, finishScheduleExecution, pruneScheduleExecutionHistory } from '../lib/executionHistory.js'

const logger = createLogger('scheduler').child({ component: 'worker' })

// Worker metadata for auto-discovery
export const metadata: WorkerMeta = {
  queue: 'scheduler-execution',
  concurrency: 5, // Process up to 5 schedules concurrently
}

export type ExecuteSchedulePayload = {
  scheduleId: string
  tenantId?: string | null
  organizationId?: string | null
  scopeType: 'system' | 'organization' | 'tenant'
  triggerType?: 'scheduled' | 'manual'
  triggeredByUserId?: string | null
  occurrenceId?: string
  triggerRevision?: number
  scheduledAt?: string
}

const OCCURRENCE_RENEWAL_MS = 1_000

type ScheduleOutcome =
  | { state: 'completed' | 'dispatched'; attentionReason?: never }
  | { state: 'failed' | 'skipped'; attentionReason: string }

function startOccurrenceRenewal(em: EntityManager, authority: OccurrenceAuthority, claimToken: string) {
  let timer: ReturnType<typeof setTimeout>
  let pending: Promise<void> | undefined
  let stopped = false

  const scheduleRenewal = () => {
    timer = setTimeout(() => {
      pending = renewScheduledJobOccurrence(em, authority, claimToken).catch(() => {
        const error = new Error('[internal] Scheduler occurrence lease renewal failed')
        logger.warn('Scheduler occurrence lease renewal failed', { occurrenceId: authority.occurrenceId })
        try {
          getTelemetryRuntime()?.reportError(error, {
            module: 'scheduler',
            code: 'scheduler.occurrence_lease_renewal_failed',
            attributes: { occurrenceId: authority.occurrenceId },
          })
        } catch {
          logger.debug('Failed to report scheduler occurrence lease renewal error')
        }
      }).finally(() => {
        if (!stopped) scheduleRenewal()
      })
    }, OCCURRENCE_RENEWAL_MS)
    timer.unref()
  }
  scheduleRenewal()

  return async () => {
    stopped = true
    clearTimeout(timer)
    await pending
  }
}

type HandlerContext = { resolve: <T = unknown>(name: string) => T; container?: AppContainer }
type RbacServiceLike = ScheduledCommandAclService & {
  tenantHasFeature(
    tenantId: string | null | undefined,
    feature: string,
    opts?: { organizationId?: string | null },
  ): Promise<boolean>
  userHasAllFeatures(
    userId: string,
    required: readonly string[],
    scope: { tenantId: string | null; organizationId: string | null },
  ): Promise<boolean>
}

/**
 * Worker that executes scheduled jobs.
 * 
 * This worker is triggered by BullMQ repeatable jobs at the scheduled times.
 * It loads the fresh schedule configuration from the database, validates
 * conditions, and enqueues the target job or executes the command.
 * 
 * BullMQ handles:
 * - Timing (exact cron/interval execution)
 * - Distributed locking (prevents duplicate execution)
 * - Retries (if worker fails)
 * 
 * This worker handles:
 * - Loading fresh schedule config
 * - Checking feature flags and conditions
 * - Enqueuing target job or executing command
 * - Updating last run time
 * - Mirroring BullMQ's next fire time into nextRunAt once the run is over
 */
export default async function executeScheduleWorker(
  job: QueuedJob<ExecuteSchedulePayload>,
  ctx: JobContext & HandlerContext,
): Promise<void> {
  const execution: ScheduleExecution = { timing: null, skipNextRunSync: false, confirmedEffect: null }
  try {
    await executeSchedule(job, ctx, execution)
  } finally {
    // Runs on every outcome of a started execution — completed, skipped,
    // refused or thrown — because BullMQ has consumed the slot either way.
    // A job rejected before it started (unknown, mismatched or disabled
    // schedule) never sets the timing and is left alone. Active-clock
    // occurrence deliveries advance next_run_at atomically on reservation.
    const { timing, skipNextRunSync } = execution
    if (timing && !skipNextRunSync) {
      await syncScheduleNextRunAt(() => ctx.resolve<EntityManager>('em'), timing)
    }
  }
}

type ScheduleExecution = {
  timing: ScheduleTimingSnapshot | null
  skipNextRunSync: boolean
  confirmedEffect: 'completed' | 'dispatched' | null
}

async function executeSchedule(
  job: QueuedJob<ExecuteSchedulePayload>,
  ctx: JobContext & HandlerContext,
  execution: ScheduleExecution,
): Promise<void> {
  logger.debug('Processing job', {
    jobId: ctx.jobId,
    attemptNumber: ctx.attemptNumber,
  })
  
  // Defensive: handle both data and payload for BullMQ compatibility
  const payload = (job.payload || (job as unknown as { data?: ExecuteSchedulePayload }).data) as ExecuteSchedulePayload | undefined
  
  if (!payload || !payload.scheduleId) {
    logger.error('Invalid job payload: scheduleId missing', { jobId: ctx.jobId })
    throw new Error('scheduleId is required in job payload')
  }

  const { scheduleId } = payload
  const authority = parseOccurrenceAuthority(payload)
  execution.skipNextRunSync = authority !== null || isExternalQueueSelected('scheduler-execution')

  const em = ctx.resolve<EntityManager>('em')
  const rbacService = ctx.resolve<RbacServiceLike>('rbacService')

  // Load fresh schedule from database
  const schedule = await em.findOne(ScheduledJob, { 
    id: scheduleId,
    deletedAt: null,
  })

  if (!schedule) {
    if (authority) await skipObsoleteScheduledJobOccurrence(em, authority, 'schedule_missing')
    logger.info('Schedule not found or deleted', { scheduleId })
    return
  }

  // CRITICAL: Verify scope integrity - ensure payload scope matches database
  // This prevents scope tampering and ensures proper multi-tenant isolation
  if (payload.scopeType !== schedule.scopeType) {
    if (authority) await skipObsoleteScheduledJobOccurrence(em, authority, 'schedule_scope_changed')
    logger.error('Scope type mismatch for schedule', {
      scheduleId,
      payloadScope: payload.scopeType,
      dbScope: schedule.scopeType,
    })
    throw new Error('Schedule scope type mismatch - potential security issue')
  }

  if (payload.tenantId !== schedule.tenantId) {
    if (authority) await skipObsoleteScheduledJobOccurrence(em, authority, 'schedule_scope_changed')
    logger.error('Tenant ID mismatch for schedule', {
      scheduleId,
      payloadTenant: payload.tenantId,
      dbTenant: schedule.tenantId,
    })
    throw new Error('Schedule tenant ID mismatch - potential security issue')
  }

  if (payload.organizationId !== schedule.organizationId) {
    if (authority) await skipObsoleteScheduledJobOccurrence(em, authority, 'schedule_scope_changed')
    logger.error('Organization ID mismatch for schedule', {
      scheduleId,
      payloadOrg: payload.organizationId,
      dbOrg: schedule.organizationId,
    })
    throw new Error('Schedule organization ID mismatch - potential security issue')
  }

  if (isDatabaseRuntimeEnabled() && schedule.scopeType === 'system') {
    await resolveScheduleDatabaseContext(schedule)
  }

  if (authority && (schedule.triggerRevision ?? 1) !== authority.triggerRevision) {
    logger.debug('Schedule skipped: trigger revision mismatch', {
      scheduleId,
      occurrenceId: authority.occurrenceId,
      payloadRevision: authority.triggerRevision,
      dbRevision: schedule.triggerRevision ?? 1,
    })
    await skipObsoleteScheduledJobOccurrence(em, authority, 'stale_trigger_revision')
    await emitSchedulerEvent('scheduler.job.skipped', {
      id: schedule.id,
      tenantId: schedule.tenantId,
      organizationId: schedule.organizationId,
      reason: 'Stale trigger revision',
    }, organizationEventScope(schedule))
    return
  }

  if (authority && !schedule.isEnabled) {
    await skipObsoleteScheduledJobOccurrence(em, authority, 'schedule_disabled')
    logger.debug('Schedule is disabled', { scheduleId })
    await emitSchedulerEvent('scheduler.job.skipped', {
      id: schedule.id,
      tenantId: schedule.tenantId,
      organizationId: schedule.organizationId,
      reason: 'Schedule is disabled',
    }, organizationEventScope(schedule))
    return
  }

  if (!authority) {
    await runWithHistory(schedule, payload, ctx, em, rbacService, execution)
    return
  }

  const claimToken = await claimScheduledJobOccurrence(em, authority)
  if (!claimToken) {
    await skipObsoleteScheduledJobOccurrence(em, authority, 'stale_trigger_revision')
    logger.debug('Occurrence could not be claimed', { scheduleId, occurrenceId: authority.occurrenceId })
    return
  }

  const stopRenewal = startOccurrenceRenewal(em, authority, claimToken)
  try {
    let outcome: ScheduleOutcome
    try {
      outcome = await runWithHistory(schedule, payload, ctx, em, rbacService, execution)
    } catch (error) {
      await settleScheduledJobOccurrence(em, authority, execution.confirmedEffect ? 'completed' : 'failed', {
        claimToken,
        attentionReason: execution.confirmedEffect ? null : 'execution_error',
      })
      throw error
    }
    await settleScheduledJobOccurrence(em, authority, outcome.state === 'dispatched' ? 'completed' : outcome.state, {
      claimToken,
      attentionReason: outcome.attentionReason,
    })
  } finally {
    await stopRenewal()
  }
}

async function runWithHistory(
  schedule: ScheduledJob,
  payload: ExecuteSchedulePayload,
  ctx: JobContext & HandlerContext,
  em: EntityManager,
  rbacService: RbacServiceLike,
  execution: ScheduleExecution,
): Promise<ScheduleOutcome> {
  const write = await beginScheduleExecution(em, schedule, {
    queueJobId: ctx.jobId,
    occurrenceId: payload.occurrenceId,
    triggerType: payload.triggerType,
    triggeredByUserId: payload.triggeredByUserId,
    attemptNumber: ctx.attemptNumber || 1,
  })
  if (!write) return { state: 'skipped', attentionReason: 'already_recorded' }

  const recordOutcome = async (
    state: ScheduleOutcome['state'],
    options: { reason?: string; retryable?: boolean },
  ): Promise<void> => {
    try {
      await finishScheduleExecution(em, schedule, write, state, options)
    } catch {
      await finishScheduleExecution(em, schedule, write, state, options)
    }
  }

  const recordEffect = (state: 'completed' | 'dispatched') => { execution.confirmedEffect = state }
  let outcome: ScheduleOutcome
  try {
    outcome = await runSchedule(schedule, payload, ctx, em, rbacService, execution, recordEffect)
  } catch (error) {
    const effect = execution.confirmedEffect
    await recordOutcome(effect ?? 'failed', effect ? {} : {
      reason: 'execution_error', retryable: !payload.occurrenceId,
    })
    throw error
  }
  await recordOutcome(outcome.state, { reason: outcome.attentionReason })
  try {
    await pruneScheduleExecutionHistory(em, schedule)
  } catch (error) {
    logger.warn('Failed to prune scheduler execution history', { scheduleId: schedule.id, err: error })
    try {
      getTelemetryRuntime()?.reportError(error, { module: 'scheduler', code: 'scheduler.prune_execution_history_failed' })
    } catch (telemetryError) {
      logger.debug('Failed to report execution history cleanup error', { err: telemetryError })
    }
  }
  return outcome
}

async function runSchedule(
  schedule: ScheduledJob,
  payload: ExecuteSchedulePayload,
  ctx: JobContext & HandlerContext,
  em: EntityManager,
  rbacService: RbacServiceLike,
  execution: ScheduleExecution,
  recordEffect: (state: 'completed' | 'dispatched') => void,
): Promise<ScheduleOutcome> {
  const { scheduleId } = payload
  if (!schedule.isEnabled) {
    await emitSchedulerEvent('scheduler.job.skipped', {
      id: schedule.id,
      tenantId: schedule.tenantId,
      organizationId: schedule.organizationId,
      reason: 'Schedule is disabled',
    }, organizationEventScope(schedule))
    return { state: 'skipped', attentionReason: 'schedule_disabled' }
  }

  // Captured before the target runs: the sync that follows the run must compare
  // against the timing this execution loaded, not whatever the entity holds later.
  execution.timing = {
    scheduleId: schedule.id,
    tenantId: schedule.tenantId ?? null,
    organizationId: schedule.organizationId ?? null,
    scheduleType: schedule.scheduleType,
    scheduleValue: schedule.scheduleValue,
    timezone: schedule.timezone,
  }

  if (isScheduleSourceModuleDisabled(schedule)) {
    logger.info('Schedule skipped: source module is not enabled', { scheduleId, sourceModule: schedule.sourceModule })
    await emitSchedulerEvent('scheduler.job.skipped', {
      id: schedule.id,
      tenantId: schedule.tenantId,
      organizationId: schedule.organizationId,
      reason: describeDisabledSourceModule(schedule),
    }, organizationEventScope(schedule))
    return { state: 'skipped', attentionReason: 'source_module_disabled' }
  }

  // Emit started event
  await emitSchedulerEvent('scheduler.job.started', {
    id: schedule.id,
    tenantId: schedule.tenantId,
    organizationId: schedule.organizationId,
    scheduleName: schedule.name,
    attemptNumber: ctx.attemptNumber || 1,
  }, organizationEventScope(schedule))

  // Check feature flag if required
  if (schedule.requireFeature) {
    const hasFeature = await rbacService.tenantHasFeature(
      schedule.tenantId,
      schedule.requireFeature,
      { organizationId: schedule.organizationId },
    )
    
    if (!hasFeature) {
      await emitSchedulerEvent('scheduler.job.skipped', {
        id: schedule.id,
        tenantId: schedule.tenantId,
        organizationId: schedule.organizationId,
        reason: `Feature not enabled: ${schedule.requireFeature}`,
      }, organizationEventScope(schedule))

      logger.debug('Schedule skipped: feature not enabled', { scheduleId, requireFeature: schedule.requireFeature })
      return { state: 'skipped', attentionReason: 'missing_required_feature' }
    }
  }

  return dispatchScheduleTarget(schedule, payload, ctx, em, rbacService, recordEffect)
}

async function dispatchScheduleTarget(
  schedule: ScheduledJob,
  payload: ExecuteSchedulePayload,
  ctx: JobContext & HandlerContext,
  em: EntityManager,
  rbacService: RbacServiceLike,
  recordEffect: (state: 'completed' | 'dispatched') => void,
): Promise<ScheduleOutcome> {
  const { scheduleId, occurrenceId } = payload
  if (schedule.targetType === 'queue' && schedule.targetQueue) {
    // Dispatch-time reauthorization (#5213): provenance is verified, never
    // trusted — module-authored rows must still be owned by their recorded
    // sourceModule and carry no acting-user stamp; API-authored rows may only
    // target workers that opted into scheduling.
    if (!canDispatchScheduleQueueTarget(schedule)) {
      logger.error('Refusing non-safe queue target for schedule', {
        scheduleId,
        targetQueue: schedule.targetQueue,
        sourceType: schedule.sourceType,
        sourceModule: schedule.sourceType === 'module' ? schedule.sourceModule : undefined,
      })
      await emitSchedulerEvent('scheduler.job.skipped', {
        id: schedule.id,
        tenantId: schedule.tenantId,
        organizationId: schedule.organizationId,
        reason: `Queue is not an approved scheduler target: ${schedule.targetQueue}`,
      }, organizationEventScope(schedule))
      return { state: 'skipped', attentionReason: 'unsafe_queue_target' }
    }

    // Re-validate the stored payload against the target's registered schema and
    // the tenant-level features the target requires (#5213, defense in depth).
    const payloadIssue = validateSchedulerTargetPayload(schedule.targetQueue, schedule.targetPayload)
    if (payloadIssue) {
      logger.error('Refusing schedule with invalid payload for queue target', {
        scheduleId,
        targetQueue: schedule.targetQueue,
        issue: payloadIssue,
      })
      await emitSchedulerEvent('scheduler.job.skipped', {
        id: schedule.id,
        tenantId: schedule.tenantId,
        organizationId: schedule.organizationId,
        reason: `Invalid payload for scheduler queue ${schedule.targetQueue}`,
      }, organizationEventScope(schedule))
      return { state: 'skipped', attentionReason: 'invalid_target_payload' }
    }

    const requiredQueueFeatures = getSchedulerQueueRequiredFeatures(schedule.targetQueue)
    if (schedule.scopeType !== 'system' && requiredQueueFeatures.length > 0) {
      for (const feature of requiredQueueFeatures) {
        if (await rbacService.tenantHasFeature(schedule.tenantId, feature, { organizationId: schedule.organizationId })) continue
        logger.error('Refusing schedule whose tenant lacks a required feature of the queue target', {
          scheduleId,
          targetQueue: schedule.targetQueue,
          feature,
        })
        await emitSchedulerEvent('scheduler.job.skipped', {
          id: schedule.id,
          tenantId: schedule.tenantId,
          organizationId: schedule.organizationId,
          reason: `Tenant lacks feature required by scheduler queue ${schedule.targetQueue}: ${feature}`,
        }, organizationEventScope(schedule))
        return { state: 'skipped', attentionReason: 'missing_queue_feature' }
      }
    }

    const externalTarget = isExternalQueueSelected(schedule.targetQueue)
    const baselineTargetQueue = externalTarget
      ? null
      : (resolveQueueStrategySetting() === 'async'
        ? createQueue(schedule.targetQueue, 'async', { connection: getQueueRedisConnectionOptions() })
        : createQueue(schedule.targetQueue, 'local'))
    const targetProducer = externalTarget
      ? createRoutedQueueProducer(schedule.targetQueue)
      : baselineTargetQueue!

    let targetJobId: string | undefined
    try {
      // The execute-schedule job id (or occurrenceId) is stable across BullMQ retries,
      // so if this worker crashes between enqueue and DB flush the retried attempt
      // reuses the same idempotency key and downstream workers can dedupe.
      const idempotencyKey = buildSchedulerIdempotencyKey(schedule.id, occurrenceId ?? ctx.jobId ?? Date.now())

      // Rebuild tenant/org authority context and the trusted dispatch origin
      // server-side; author-supplied scope/envelope keys never survive (#5213).
      const sanitizedPayload = sanitizeSchedulerTargetPayload(schedule.targetPayload, schedule)
      targetJobId = await targetProducer.enqueue({
        ...buildQueueTargetPayload({
          targetPayload: sanitizedPayload,
          tenantId: schedule.tenantId,
          organizationId: schedule.organizationId,
          idempotencyKey,
        }),
        _jobOrigin: 'scheduler' as const,
      })
      recordEffect('dispatched')
    } finally {
      // Always close the baseline queue instance to free Redis connections.
      // External routed producers are owned by the shared driver-runtime host.
      if (baselineTargetQueue) {
        await baselineTargetQueue.close()
      }
    }
    
    // Update schedule's last run time without mutating updated_at (optimistic-lock safe)
    const completedAt = new Date()
    schedule.lastRunAt = completedAt
    await recordScheduleLastRunAt(em, schedule, completedAt)

    await emitSchedulerEvent('scheduler.job.completed', {
      id: schedule.id,
      tenantId: schedule.tenantId,
      organizationId: schedule.organizationId,
      queueJobId: targetJobId,
      queueName: schedule.targetQueue,
    }, organizationEventScope(schedule))

    logger.debug('Successfully enqueued job', {
      scheduleId: schedule.id,
      targetQueue: schedule.targetQueue,
      queueJobId: targetJobId,
    })
    return { state: 'dispatched' }

  } else if (schedule.targetType === 'command' && schedule.targetCommand) {
    const commandBus = new CommandBus()
    const manual = payload.triggerType === 'manual'
    const triggeredByUserId = manual ? payload.triggeredByUserId?.trim() || null : null
    const actorUserId = manual ? triggeredByUserId : resolveScheduledCommandActorUserId(schedule)
    try {
      await assertSchedulerSafeCommandAuthorized({
        commandId: schedule.targetCommand,
        actorUserId,
        tenantId: schedule.tenantId,
        organizationId: schedule.organizationId,
        rbacService,
      })
    } catch (error) {
      // A refusal is permanent, so it must not be thrown: throwing hands BullMQ an
      // error it cannot tell from an outage and it retries a decision that no
      // attempt can change, while the run leaves no trace beyond a log line. The
      // queue branch above already ends its equivalent conditions with an event and
      // a return; this does the same, and records the refusal as a failure rather
      // than a skip because a schedule whose actor may no longer run its command is
      // a state an operator has to act on.
      //
      // Only the authorization decision is swallowed. Anything else — an RBAC
      // lookup that fails because its store is down — is genuinely transient and
      // still propagates so BullMQ retries it.
      if (!(error instanceof SchedulerCommandAuthorizationError)) throw error

      const reason = error.message
      await emitSchedulerEvent('scheduler.job.failed', {
        id: schedule.id,
        tenantId: schedule.tenantId,
        organizationId: schedule.organizationId,
        scheduleName: schedule.name,
        scopeType: schedule.scopeType,
        error: reason,
        failedAt: new Date(),
      }, organizationEventScope(schedule))

      logger.warn('Schedule refused: scheduled command is not authorized', {
        scheduleId: schedule.id,
        commandId: schedule.targetCommand,
        triggerType: payload.triggerType ?? 'scheduled',
        reason,
      })
      return { state: 'failed', attentionReason: 'command_unauthorized' }
    }

    const commandInput = sanitizeSchedulerCommandPayload(
      schedule.targetPayload as Record<string, unknown> | null | undefined,
      schedule,
    )

    // Build the schedule-scoped command context after the allowlist/RBAC gate.
    // The gate authorized `actorUserId`; this must execute as that same identity
    // with the actor's live allowedOrganizationIds for tenant-scoped schedules.
    const commandCtx = await buildScheduledCommandContextWithLiveAcl(
      schedule,
      (ctx.container ?? ctx) as unknown as AppContainer,
      rbacService,
      { triggeredByUserId },
    )
    
    const commandResult = await commandBus.execute(schedule.targetCommand, {
      input: commandInput,
      ctx: commandCtx,
    })
    recordEffect('completed')
    
    // Update schedule's last run time without mutating updated_at (optimistic-lock safe)
    const completedAt = new Date()
    schedule.lastRunAt = completedAt
    await recordScheduleLastRunAt(em, schedule, completedAt)
    
    await emitSchedulerEvent('scheduler.job.completed', {
      id: schedule.id,
      tenantId: schedule.tenantId,
      organizationId: schedule.organizationId,
      commandId: schedule.targetCommand,
      commandResult: commandResult.result,
    }, organizationEventScope(schedule))
    
    logger.debug('Successfully executed command', {
      scheduleId: schedule.id,
      commandId: schedule.targetCommand,
    })

  } else {
    throw new Error('Invalid target configuration')
  }
  return { state: 'completed' }
}
