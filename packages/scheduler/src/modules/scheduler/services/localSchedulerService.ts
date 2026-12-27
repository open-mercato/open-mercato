import { organizationEventScope } from '@open-mercato/shared/lib/events/organization-scope'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { isDatabaseRuntimeEnabled, runWithFreshDatabaseExecutionContext } from '@open-mercato/shared/lib/db/runtime'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { assertScheduleEnvelope, resolveScheduleDatabaseContext, withSchedulerMaintenance } from '../lib/databaseContext.js'
import type { EntityManager } from '@mikro-orm/core'
import type { Queue } from '@open-mercato/queue'
import { CommandBus } from '@open-mercato/shared/lib/commands'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import { ScheduledJob } from '../data/entities.js'
import { LocalLockStrategy } from '../lib/localLockStrategy'
import { recalculateNextRun } from '../lib/nextRunCalculator'
import { clearScheduleNextRunAt, recordScheduleRuntimeTimestamps } from '../lib/nextRunSync.js'
import { emitSchedulerEvent } from '../events.js'
import { getGlobalEventBus } from '@open-mercato/shared/modules/events'
import { assertSchedulerSafeCommandAuthorized } from '../lib/scheduler-safe-commands.js'
import {
  buildScheduledCommandContextWithLiveAcl,
  resolveScheduledCommandActorUserId,
  type ScheduledCommandAclService,
} from '../lib/commandContext.js'
import { buildQueueTargetPayload, buildSchedulerIdempotencyKey } from '../lib/queueTargetPayload.js'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { beginWorkerJob, notifyWorkerRunnerStarted, shouldPauseWork } from '@open-mercato/shared/lib/runtime/worker-gate'
import {
  canDispatchScheduleQueueTarget,
  getSchedulerQueueRequiredFeatures,
  sanitizeSchedulerCommandPayload,
  sanitizeSchedulerTargetPayload,
  validateSchedulerTargetPayload,
} from '../lib/safeQueueTargets'
import { describeDisabledSourceModule, isScheduleSourceModuleDisabled } from '../lib/sourceModuleAvailability'

const logger = createLogger('scheduler').child({ component: 'local' })

export const DEFAULT_LOCAL_SCHEDULER_POLL_INTERVAL_MS = 30_000
export const MIN_LOCAL_SCHEDULER_POLL_INTERVAL_MS = 100
export const MAX_LOCAL_SCHEDULER_POLL_INTERVAL_MS = 3_600_000

export function resolveLocalSchedulerPollIntervalMs(raw: unknown): number {
  const parsed = typeof raw === 'number'
    ? raw
    : typeof raw === 'string' && /^\s*\d+\s*$/.test(raw)
      ? Number.parseInt(raw.trim(), 10)
      : Number.NaN
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_LOCAL_SCHEDULER_POLL_INTERVAL_MS
  }
  return Math.max(
    MIN_LOCAL_SCHEDULER_POLL_INTERVAL_MS,
    Math.min(MAX_LOCAL_SCHEDULER_POLL_INTERVAL_MS, Math.floor(parsed)),
  )
}

function reportLocalSchedulerError(
  error: unknown,
  code: string,
  attributes?: Record<string, string | number | boolean | undefined>,
): void {
  try {
    getTelemetryRuntime()?.reportError(error, { module: 'scheduler', code, attributes })
  } catch {
    logger.debug('Failed to report local scheduler error to telemetry', { code })
  }
}

export interface RbacServiceLike extends ScheduledCommandAclService {
  tenantHasFeature(tenantId: string | null | undefined, feature: string, opts?: { organizationId?: string | null }): Promise<boolean>
  userHasAllFeatures(userId: string, required: readonly string[], scope: { tenantId: string | null; organizationId: string | null }): Promise<boolean>
}

export interface LocalSchedulerConfig {
  pollIntervalMs: number
}

/**
 * Local scheduler service for development
 * 
 * This service polls the database for due schedules and executes them locally
 * without requiring Redis. Perfect for local development.
 * 
 * Features:
 * - PostgreSQL polling (configurable interval, default 30s)
 * - In-process duplicate prevention across overlapping poll ticks
 * - Supports both queue and command targets
 * - Emits the same events as async strategy
 * - Updates nextRunAt after execution
 *
 * Limitations:
 * - Polling delay (up to configured interval)
 * - Single instance only (no distributed locking across instances). Duplicate
 *   prevention is in-process only: the advisory lock serialises the claim, not
 *   the execution, and nextRunAt is advanced only after the target has run, so
 *   two processes polling the same database will both execute a due schedule.
 *   Run exactly one process with QUEUE_STRATEGY=local, or use the async
 *   strategy, which locks across instances.
 * - Higher database load than async strategy
 * 
 * Set QUEUE_STRATEGY=local to use this service.
 */
export class LocalSchedulerService {
  private isRunning = false
  private pollTimer?: NodeJS.Timeout
  private activePolls = new Set<Promise<void>>()
  private lockStrategy: LocalLockStrategy

  constructor(
    private em: () => EntityManager,
    private queueFactory: (name: string) => Queue,
    private rbacService: RbacServiceLike,
    private config: LocalSchedulerConfig = { pollIntervalMs: DEFAULT_LOCAL_SCHEDULER_POLL_INTERVAL_MS },
  ) {
    this.config = {
      ...config,
      pollIntervalMs: resolveLocalSchedulerPollIntervalMs(config?.pollIntervalMs),
    }
    this.lockStrategy = new LocalLockStrategy(em)
  }

  /**
   * Start the local scheduler polling engine
   */
  async start({ externallyClocked = false }: { externallyClocked?: boolean } = {}): Promise<void> {
    if (this.isRunning) {
      logger.warn('Polling engine already running')
      return
    }

    this.isRunning = true
    logger.info('Starting polling engine', externallyClocked ? undefined : { pollIntervalMs: this.config.pollIntervalMs })
    logger.warn(
      'Local scheduler strategy provides no cross-process protection: duplicate prevention is in-process only, so a second process polling the same database will execute the same due schedule. Run exactly one process with QUEUE_STRATEGY=local, or use the async strategy for distributed locking.',
    )

    notifyWorkerRunnerStarted({ kind: 'scheduler' })
    if (externallyClocked) return

    // Run initial poll immediately
    await this.runPoll()
    if (!this.isRunning) return

    // Schedule recurring polls without overlapping an in-flight batch
    this.pollTimer = setInterval(() => {
      if (this.activePolls.size > 0) {
        logger.debug('Scheduler tick skipped: previous poll still active')
        return
      }
      this.runPoll().catch((error) => {
        logger.error('Poll error', { err: error })
        reportLocalSchedulerError(error, 'scheduler.local_poll_failed')
      })
    }, this.config.pollIntervalMs)

    logger.info('Polling engine started')
  }

  /**
   * Stop the local scheduler
   */
  async stop(): Promise<void> {
    logger.info('Stopping polling engine')
    this.isRunning = false
    
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = undefined
    }

    if (isDatabaseRuntimeEnabled()) await Promise.allSettled([...this.activePolls])
    logger.info('Polling engine stopped')
  }

  /**
   * Poll for due schedules and execute them
   */
  async runPoll(options?: { batchSize: number; signal: AbortSignal }): Promise<void> {
    const polling = this.poll(options)
    this.activePolls.add(polling)
    try { await polling } finally { this.activePolls.delete(polling) }
  }

  private async poll(options?: { batchSize: number; signal: AbortSignal }): Promise<void> {
    if (!this.isRunning || options?.signal.aborted) {
      return
    }
    if (shouldPauseWork({ kind: 'scheduler' })) {
      logger.debug('Scheduler tick skipped: work is paused by a worker gate')
      return
    }
    const releaseTick = beginWorkerJob({ kind: 'scheduler' })
    try {
      await this.pollDueSchedules(options)
    } finally {
      releaseTick()
    }
  }

  private async pollDueSchedules(options?: { batchSize: number; signal: AbortSignal }): Promise<void> {
    const batchSize = options?.batchSize ?? 100

    if (isDatabaseRuntimeEnabled()) {
      const schedules = await withSchedulerMaintenance('scheduler.local-poll', async (em) => {
        const found = await em.find(ScheduledJob, {
          isEnabled: true, deletedAt: null, nextRunAt: { $lte: new Date() },
        }, { limit: batchSize, orderBy: { nextRunAt: 'ASC' } })
        return found.map((schedule) => ({
          id: schedule.id, scopeType: schedule.scopeType, tenantId: schedule.tenantId,
          organizationId: schedule.organizationId, sourceType: schedule.sourceType,
          sourceModule: schedule.sourceModule, createdByUserId: schedule.createdByUserId,
          updatedByUserId: schedule.updatedByUserId, targetType: schedule.targetType,
          targetQueue: schedule.targetQueue, targetPayload: schedule.targetPayload,
        }))
      })
      for (const schedule of schedules) {
        if (!this.isRunning || options?.signal.aborted) break
        try {
          const context = await resolveScheduleDatabaseContext(schedule)
          await runWithFreshDatabaseExecutionContext(context, async () => {
            const container = await createRequestContainer()
            try {
              const em = container.resolve<EntityManager>('em')
              const persisted = await em.findOne(ScheduledJob, { id: schedule.id, deletedAt: null, isEnabled: true })
              if (!persisted || !persisted.nextRunAt || persisted.nextRunAt.getTime() > Date.now()) return
              assertScheduleEnvelope(persisted, {
                scheduleId: schedule.id, scopeType: schedule.scopeType,
                tenantId: schedule.tenantId, organizationId: schedule.organizationId,
              })
              if (persisted.scopeType === 'system') await resolveScheduleDatabaseContext(persisted)
              const service = container.resolve<LocalSchedulerService>('localSchedulerService')
              await service.executeScheduleInContext(persisted, this.lockStrategy)
            } finally {
              try { container.resolve<EntityManager>('em').clear() } finally { await container.dispose() }
            }
          })
        } catch (error) {
          logger.error('Scoped schedule execution failed', { scheduleId: schedule.id, err: error })
          getTelemetryRuntime()?.reportError(error, { module: 'scheduler', code: 'scheduler.scoped_execution_failed' })
        }
      }
      return
    }
    const em = this.em().fork()

    try {
      // Find enabled schedules that are due (limited to avoid spikes after outages)
      const dueSchedules = await em.find(ScheduledJob, {
        isEnabled: true,
        deletedAt: null,
        nextRunAt: { $lte: new Date() },
      }, {
        limit: batchSize,
        orderBy: { nextRunAt: 'ASC' },
      })

      if (dueSchedules.length === 0) {
        logger.debug('No due schedules')
        return
      }

      logger.info('Found due schedules', { count: dueSchedules.length })

      // Execute each schedule
      for (const schedule of dueSchedules) {
        if (options?.signal.aborted) break
        await this.executeSchedule(schedule)
      }
    } catch (error: unknown) {
      if (options) throw error
      logger.error('Poll failed', { err: error })
      reportLocalSchedulerError(error, 'scheduler.local_poll_failed')
    }
  }

  /**
   * Execute a single schedule
   */
  private async executeSchedule(schedule: ScheduledJob): Promise<void> {
    return this.executeScheduleInContext(schedule, this.lockStrategy)
  }

  private async executeScheduleInContext(schedule: ScheduledJob, lockStrategy: LocalLockStrategy): Promise<void> {
    const lockKey = `schedule:${schedule.id}`
    const scheduleLogger = logger.child({ scheduleId: schedule.id, scheduleName: schedule.name })

    const { acquired } = await lockStrategy.runWithLock(lockKey, async () => {
      if (isScheduleSourceModuleDisabled(schedule)) {
        scheduleLogger.info('Schedule skipped: source module is not enabled', { sourceModule: schedule.sourceModule })
        await emitSchedulerEvent('scheduler.job.skipped', {
          id: schedule.id,
          tenantId: schedule.tenantId,
          organizationId: schedule.organizationId,
          scheduleName: schedule.name,
          scopeType: schedule.scopeType,
          reason: describeDisabledSourceModule(schedule),
          skippedAt: new Date(),
        }, organizationEventScope(schedule))
        await this.updateNextRun(schedule)
        return
      }

      scheduleLogger.info('Executing schedule')

      // Emit started event
      await emitSchedulerEvent('scheduler.job.started', {
        id: schedule.id,
        tenantId: schedule.tenantId,
        organizationId: schedule.organizationId,
        scheduleName: schedule.name,
        scopeType: schedule.scopeType,
        triggerType: 'scheduled',
        startedAt: new Date(),
      }, organizationEventScope(schedule))

      try {
        // Check feature flag if required
        if (schedule.requireFeature) {
          const hasFeature = await this.checkFeature(schedule)
          
          if (!hasFeature) {
            scheduleLogger.info('Schedule skipped: missing required feature', { requireFeature: schedule.requireFeature })
            
            await emitSchedulerEvent('scheduler.job.skipped', {
              id: schedule.id,
              tenantId: schedule.tenantId,
              organizationId: schedule.organizationId,
              scheduleName: schedule.name,
              scopeType: schedule.scopeType,
              reason: `Missing required feature: ${schedule.requireFeature}`,
              skippedAt: new Date(),
            }, organizationEventScope(schedule))

            // Still update next run time
            await this.updateNextRun(schedule)
            return
          }
        }

        // Execute based on target type
        if (schedule.targetType === 'queue') {
          await this.executeQueueTarget(schedule)
        } else if (schedule.targetType === 'command') {
          await this.executeCommandTarget(schedule)
        } else {
          throw new Error(`Unknown target type: ${schedule.targetType}`)
        }

        // Update last run and next run times via scoped SQL so updated_at stays untouched
        const em = this.em().fork()
        const freshSchedule = await em.findOne(ScheduledJob, { id: schedule.id })
        
        if (freshSchedule) {
          const lastRunAt = new Date()
          freshSchedule.lastRunAt = lastRunAt
          
          // Calculate next run time
          const nextRun = recalculateNextRun(
            freshSchedule.scheduleType,
            freshSchedule.scheduleValue,
            freshSchedule.timezone
          )
          
          if (nextRun) {
            freshSchedule.nextRunAt = nextRun
            await recordScheduleRuntimeTimestamps(em, freshSchedule, {
              lastRunAt,
              nextRunAt: nextRun,
            })
          } else {
            freshSchedule.nextRunAt = null
            await recordScheduleRuntimeTimestamps(em, freshSchedule, { lastRunAt })
            await clearScheduleNextRunAt(em, freshSchedule)
            scheduleLogger.warn('Cleared next_run_at because next run could not be calculated', {
              scheduleType: freshSchedule.scheduleType,
            })
            reportLocalSchedulerError(
              new Error('[internal] Failed to calculate next run time for local schedule; cleared next_run_at'),
              'scheduler.next_run_calculation_failed',
              { scheduleId: freshSchedule.id },
            )
          }
        }

        scheduleLogger.info('Schedule completed')

        // Emit completed event
        await emitSchedulerEvent('scheduler.job.completed', {
          id: schedule.id,
          tenantId: schedule.tenantId,
          organizationId: schedule.organizationId,
          scheduleName: schedule.name,
          scopeType: schedule.scopeType,
          completedAt: new Date(),
        }, organizationEventScope(schedule))
      } catch (error: unknown) {
        scheduleLogger.error('Schedule failed', { err: error })
        reportLocalSchedulerError(error, 'scheduler.local_execution_failed', { scheduleId: schedule.id })

        // Emit failed event
        await emitSchedulerEvent('scheduler.job.failed', {
          id: schedule.id,
          tenantId: schedule.tenantId,
          organizationId: schedule.organizationId,
          scheduleName: schedule.name,
          scopeType: schedule.scopeType,
          error: error instanceof Error ? error.message : String(error),
          failedAt: new Date(),
        }, organizationEventScope(schedule))

        // Still update next run time even on failure
        await this.updateNextRun(schedule)
      }
    }, this.em)

    if (!acquired) {
      scheduleLogger.debug('Schedule already locked, skipping')
      return
    }
  }

  /**
   * Execute a queue-based target
   */
  private async executeQueueTarget(schedule: ScheduledJob): Promise<void> {
    if (!schedule.targetQueue) {
      throw new Error('Target queue is required for queue target type')
    }

    // Dispatch-time reauthorization (#5213): provenance is verified against the
    // live registry (module rows must own their queue), API rows must target
    // opted-in queues.
    if (!canDispatchScheduleQueueTarget(schedule)) {
      throw new Error(`Queue is not an approved scheduler target: ${schedule.targetQueue}`)
    }

    const payloadIssue = validateSchedulerTargetPayload(schedule.targetQueue, schedule.targetPayload)
    if (payloadIssue) {
      throw new Error(`Invalid payload for scheduler queue ${schedule.targetQueue}: ${payloadIssue}`)
    }

    if (schedule.scopeType !== 'system') {
      for (const feature of getSchedulerQueueRequiredFeatures(schedule.targetQueue)) {
        const hasFeature = await this.checkFeature({ ...schedule, requireFeature: feature } as ScheduledJob)
        if (!hasFeature) {
          throw new Error(`Tenant lacks feature required by scheduler queue ${schedule.targetQueue}: ${feature}`)
        }
      }
    }

    const queue = this.queueFactory(schedule.targetQueue)

    // Deliver the same flat contract as the asynchronous execute-schedule
    // worker: targetPayload fields on the root, scheduler-owned scope and
    // idempotency fields applied last. Local mode runs each firing exactly
    // once, so the firing timestamp is a valid logical execution key.
    // Author-supplied scope/envelope keys never survive dispatch (#5213).
    const sanitizedPayload = sanitizeSchedulerTargetPayload(schedule.targetPayload, schedule)

    await queue.enqueue({
      ...buildQueueTargetPayload({
        targetPayload: sanitizedPayload,
        tenantId: schedule.tenantId,
        organizationId: schedule.organizationId,
        idempotencyKey: buildSchedulerIdempotencyKey(schedule.id, Date.now()),
      }),
      _jobOrigin: 'scheduler' as const,
    })

    logger.info('Enqueued job to target queue', { scheduleId: schedule.id, targetQueue: schedule.targetQueue })
  }

  /**
   * Execute a command-based target
   */
  private async executeCommandTarget(schedule: ScheduledJob): Promise<void> {
    if (!schedule.targetCommand) {
      throw new Error('Target command is required for command target type')
    }

    const commandBus = new CommandBus()
    const actorUserId = resolveScheduledCommandActorUserId(schedule)
    await assertSchedulerSafeCommandAuthorized({
      commandId: schedule.targetCommand,
      actorUserId,
      tenantId: schedule.tenantId,
      organizationId: schedule.organizationId,
      rbacService: this.rbacService,
    })
    
    const commandInput = sanitizeSchedulerCommandPayload(
      schedule.targetPayload as Record<string, unknown> | null | undefined,
      schedule,
    )
    
    // Build the schedule-scoped command context after the allowlist/RBAC gate,
    // resolving the actor's live allowedOrganizationIds for tenant-scoped schedules.
    const commandCtx = await buildScheduledCommandContextWithLiveAcl(
      schedule,
      {
        resolve: (name: string) => {
          // Simple resolver that forwards to our dependencies
          if (name === 'em') return this.em()
          if (name === 'eventBus') return getGlobalEventBus()
          if (name === 'rbacService') return this.rbacService
          throw new Error(`Service not available in scheduler context: ${name}`)
        },
      } as AppContainer,
      this.rbacService,
    )

    await commandBus.execute(schedule.targetCommand, {
      input: commandInput,
      ctx: commandCtx,
    })

    logger.info('Executed command', { scheduleId: schedule.id, targetCommand: schedule.targetCommand })
  }

  /**
   * Check if user/tenant has required feature
   */
  private async checkFeature(schedule: ScheduledJob): Promise<boolean> {
    if (!schedule.requireFeature) {
      return true
    }

    try {
      // For system-scoped schedules, no RBAC check needed
      if (schedule.scopeType === 'system') {
        return true
      }

      // For tenant/org scoped schedules, check if ANY admin user has the feature
      // This is a simplified check - in reality, scheduled jobs run without a user context
      // so we're just checking if the feature is enabled for the tenant
      const hasFeature = await this.rbacService.tenantHasFeature(
        schedule.tenantId,
        schedule.requireFeature,
        {
          organizationId: schedule.organizationId,
        }
      )

      return hasFeature
    } catch (error: unknown) {
      logger.error('Feature check failed', { scheduleId: schedule.id, err: error })
      reportLocalSchedulerError(error, 'scheduler.feature_check_failed', { scheduleId: schedule.id })
      return false
    }
  }

  /**
   * Update next run time for a schedule
   */
  private async updateNextRun(schedule: ScheduledJob): Promise<void> {
    const em = this.em().fork()
    const freshSchedule = await em.findOne(ScheduledJob, { id: schedule.id })
    
    if (freshSchedule) {
      const nextRun = recalculateNextRun(
        freshSchedule.scheduleType,
        freshSchedule.scheduleValue,
        freshSchedule.timezone
      )
      
      if (nextRun) {
        freshSchedule.nextRunAt = nextRun
        await recordScheduleRuntimeTimestamps(em, freshSchedule, { nextRunAt: nextRun })
      } else {
        freshSchedule.nextRunAt = null
        await clearScheduleNextRunAt(em, freshSchedule)
        logger.warn('Cleared next_run_at because next run could not be calculated', {
          scheduleId: freshSchedule.id,
          scheduleType: freshSchedule.scheduleType,
        })
        reportLocalSchedulerError(
          new Error('[internal] Failed to calculate next run time for local schedule; cleared next_run_at'),
          'scheduler.next_run_calculation_failed',
          { scheduleId: freshSchedule.id },
        )
      }
    }
  }
}
