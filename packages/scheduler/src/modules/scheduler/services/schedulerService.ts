import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import type { EntityManager } from '@mikro-orm/core'
import { ScheduledJob } from '../data/entities.js'
import { calculateNextRunForWrite } from '../lib/nextRunCalculator.js'
import { withTenantActiveScheduleSlot } from '../lib/activeScheduleLimits.js'
import type { BullMQSchedulerService } from './bullmqSchedulerService.js'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { createInvalidScheduleValueError } from '@open-mercato/shared/lib/schedule/invalidScheduleValue'
import { clearScheduleSyncDeferred, markScheduleSyncDeferred } from '../lib/deferredScheduleSync.js'
import { emitScheduledJobWriteSideEffects, type ScheduledJobWriteAction } from '../lib/scheduledJobSideEffects.js'
import type { AwilixContainer } from 'awilix'

const logger = createLogger('scheduler')

function executionSettings(schedule: ScheduledJob): string {
  return JSON.stringify([
    schedule.scheduleType,
    schedule.scheduleValue,
    schedule.timezone,
    schedule.targetType,
    schedule.targetQueue ?? null,
    schedule.targetCommand ?? null,
    canonicalizeJsonValue(schedule.targetPayload ?? null),
    schedule.requireFeature ?? null,
    schedule.isEnabled,
  ])
}

export interface ScheduleLookupScope {
  tenantId?: string | null
  organizationId?: string | null
}

function applyLookupScope(
  where: Record<string, unknown>,
  scope?: ScheduleLookupScope,
): Record<string, unknown> {
  if (!scope) return where
  if (scope.tenantId !== undefined) where.tenantId = scope.tenantId
  if (scope.organizationId !== undefined) where.organizationId = scope.organizationId
  return where
}

export interface ScheduleRegistration {
  id: string
  name: string
  scopeType: 'system' | 'organization' | 'tenant'
  organizationId?: string
  tenantId?: string
  scheduleType: 'cron' | 'interval'
  scheduleValue: string
  timezone?: string
  targetType: 'queue' | 'command'
  targetQueue?: string
  targetCommand?: string
  targetPayload?: unknown
  requireFeature?: string
  sourceType?: 'user' | 'module'
  sourceModule?: string
  isEnabled?: boolean
  description?: string
}

/**
 * Joins a registration to a caller-owned transaction. With `em` the schedule row is
 * written through that manager (no fork, so it commits or rolls back with the caller).
 * With `afterCommit` the BullMQ sync is handed to the caller to run after its commit;
 * a failure of that deferred sync propagates to the caller, and committed schedules
 * are recovered by `BullMQSchedulerService.syncAll()`.
 */
export interface ScheduleRegistrationOptions {
  em?: EntityManager
  afterCommit?: (callback: () => Promise<void>) => void
}

export interface ModuleScheduleCadence {
  scheduleType: 'cron' | 'interval'
  scheduleValue: string
  timezone?: string
}

/**
 * Options for `SchedulerService.ensureModuleSchedule()`.
 *
 * On first creation, all declared fields (including `isEnabled`, cadence, and
 * initial `nextRunAt`) are applied. On subsequent seed calls:
 * - Module-owned fields (`name`, `description`, `scopeType`, `organizationId`,
 *   `tenantId`, `targetType`, `targetQueue`, `targetCommand`, `targetPayload`,
 *   `requireFeature`, `sourceType`, `sourceModule`) are reconciled.
 * - Operator-owned operational state (`isEnabled`, `scheduleType`, `scheduleValue`,
 *   `timezone`, and `nextRunAt`) is preserved.
 *
 * Intentional cadence upgrades: pass `previousCadences` listing prior
 * module-declared cadences so installations still on an old default migrate to
 * the new cadence (and recalculate `nextRunAt`) while installations with an
 * operator cadence override keep their override. Pass `forceCadenceUpdate: true`
 * only when a module must override even customized cadences.
 */
export interface EnsureModuleScheduleOptions extends ScheduleRegistrationOptions {
  previousCadences?: readonly ModuleScheduleCadence[]
  forceCadenceUpdate?: boolean
}

function sameCadence(
  current: { scheduleType: string; scheduleValue: string; timezone?: string | null },
  candidate: ModuleScheduleCadence,
): boolean {
  return (
    current.scheduleType === candidate.scheduleType
    && current.scheduleValue === candidate.scheduleValue
    && (current.timezone || 'UTC') === (candidate.timezone || 'UTC')
  )
}

function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeJsonValue)
  }
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))) {
      const entry = (value as Record<string, unknown>)[key]
      if (entry !== undefined) {
        sorted[key] = canonicalizeJsonValue(entry)
      }
    }
    return sorted
  }
  return value
}

function stableJsonEqual(left: unknown, right: unknown): boolean {
  return JSON.stringify(canonicalizeJsonValue(left ?? null)) === JSON.stringify(canonicalizeJsonValue(right ?? null))
}

export class SchedulerService {
  constructor(
    private em: () => EntityManager,
    private bullmqService?: BullMQSchedulerService,
    private container?: AwilixContainer,
  ) {}

  private async emitWriteSideEffects(
    action: ScheduledJobWriteAction,
    schedule: ScheduledJob,
    reason: string,
  ): Promise<void> {
    await emitScheduledJobWriteSideEffects(this.container, action, schedule, reason)
  }

  /**
   * Register a new schedule (upsert)
   */
  async register(registration: ScheduleRegistration, options: ScheduleRegistrationOptions = {}): Promise<void> {
    if (options.em && !options.afterCommit) {
      throw new Error('[internal] schedulerService.register: a caller transaction (em) requires afterCommit so BullMQ sync waits for the commit')
    }
    const em = options.em ?? this.em().fork()
    
    // Validate scope consistency
    this.validateScope(registration)
    
    // Validate target consistency
    this.validateTarget(registration)
    
    // Calculate next run time
    const nextRunAt = calculateNextRunForWrite(
      registration.scheduleType,
      registration.scheduleValue,
      registration.timezone || 'UTC'
    )
    
    if (!nextRunAt) {
      throw createInvalidScheduleValueError(
        registration.scheduleType,
        registration.scheduleValue,
        `Failed to calculate next run time for schedule: ${registration.id}`,
      )
    }
    
    // Check if schedule already exists
    let schedule = await em.findOne(ScheduledJob, { id: registration.id })
    if (schedule?.deletedAt) {
      logger.debug('Skipping soft-deleted schedule during register', { scheduleId: schedule.id })
      return
    }
    const writeAction: ScheduledJobWriteAction = schedule ? 'updated' : 'created'
    const nextTenantId = registration.tenantId || null
    const nextSourceType = registration.sourceType ?? 'module'
    const nextIsEnabled = registration.isEnabled !== undefined ? registration.isEnabled : (schedule?.isEnabled ?? true)
    const tenantChanged = schedule ? (schedule.tenantId || null) !== nextTenantId : false
    const changedToUserSource = schedule?.sourceType !== 'user' && nextSourceType === 'user'
    const activatesSchedule = nextSourceType === 'user' && nextIsEnabled && (schedule?.isEnabled !== true || tenantChanged || changedToUserSource)

    const deferSync = Boolean(options.em && options.afterCommit)
    let deferredTemporarily = false
    try {
      await withTenantActiveScheduleSlot(em, nextTenantId, activatesSchedule, () => {
        if (schedule) {
          const nextOrgId = registration.organizationId || null
          const nextTimezone = registration.timezone || 'UTC'
          const nextQueue = registration.targetQueue || null
          const nextCommand = registration.targetCommand || null
          const nextPayload = (registration.targetPayload as Record<string, unknown>) || null
          const nextRequireFeature = registration.requireFeature || null
          const nextSourceModule = registration.sourceModule || null
          const nextEnabled = registration.isEnabled !== undefined ? registration.isEnabled : schedule.isEnabled
          const semanticChanged = (
            schedule.scopeType !== registration.scopeType
            || (schedule.organizationId || null) !== nextOrgId
            || (schedule.tenantId || null) !== nextTenantId
            || schedule.scheduleType !== registration.scheduleType
            || schedule.scheduleValue !== registration.scheduleValue
            || schedule.timezone !== nextTimezone
            || schedule.targetType !== registration.targetType
            || (schedule.targetQueue || null) !== nextQueue
            || (schedule.targetCommand || null) !== nextCommand
            || !stableJsonEqual(schedule.targetPayload, nextPayload)
            || (schedule.requireFeature || null) !== nextRequireFeature
            || schedule.sourceType !== nextSourceType
            || (schedule.sourceModule || null) !== nextSourceModule
            || schedule.isEnabled !== nextEnabled
          )
          // Update existing
          schedule.name = registration.name
          schedule.description = registration.description || null
          schedule.scopeType = registration.scopeType
          schedule.organizationId = nextOrgId
          schedule.tenantId = nextTenantId
          schedule.scheduleType = registration.scheduleType
          schedule.scheduleValue = registration.scheduleValue
          schedule.timezone = nextTimezone
          schedule.targetType = registration.targetType
          schedule.targetQueue = nextQueue
          schedule.targetCommand = nextCommand
          schedule.targetPayload = nextPayload
          schedule.requireFeature = nextRequireFeature
          schedule.sourceType = nextSourceType
          schedule.sourceModule = nextSourceModule
          schedule.isEnabled = nextEnabled
          if (semanticChanged) {
            schedule.triggerRevision = (schedule.triggerRevision ?? 1) + 1
          }
          schedule.nextRunAt = nextRunAt
          schedule.updatedAt = new Date()
        } else {
          // Create new
          schedule = em.create(ScheduledJob, {
            id: registration.id,
            name: registration.name,
            description: registration.description || null,
            scopeType: registration.scopeType,
            organizationId: registration.organizationId || null,
            tenantId: registration.tenantId || null,
            scheduleType: registration.scheduleType,
            scheduleValue: registration.scheduleValue,
            timezone: registration.timezone || 'UTC',
            targetType: registration.targetType,
            targetQueue: registration.targetQueue || null,
            targetCommand: registration.targetCommand || null,
            targetPayload: registration.targetPayload as Record<string, unknown> || null,
            requireFeature: registration.requireFeature || null,
            sourceType: nextSourceType,
            sourceModule: registration.sourceModule || null,
            isEnabled: registration.isEnabled !== undefined ? registration.isEnabled : true,
            nextRunAt,
            createdAt: new Date(),
            updatedAt: new Date(),
          })
          em.persist(schedule)
        }
        if (schedule) {
          markScheduleSyncDeferred(schedule)
          deferredTemporarily = !deferSync
        }
      })
    } finally {
      if (schedule && deferredTemporarily) {
        clearScheduleSyncDeferred(schedule)
      }
    }
    if (!schedule) return

    if (deferSync && options.afterCommit) {
      const committedSchedule = schedule
      options.afterCommit(async () => {
        try {
          await this.syncScheduleWithBullMQ(committedSchedule)
        } finally {
          clearScheduleSyncDeferred(committedSchedule)
          await this.emitWriteSideEffects(writeAction, committedSchedule, 'scheduler:register')
        }
      })
      return
    }

    try {
      await this.syncScheduleWithBullMQ(schedule)
    } catch (error: unknown) {
      reportTelemetryError(error, {
        module: 'scheduler',
        code: 'scheduler.bullmq_sync_failed',
        attributes: { scheduleId: schedule.id },
      })
      logger.error('Failed to sync with BullMQ', { scheduleId: schedule.id, err: error })
      // Don't throw - DB is source of truth, BullMQ sync is best-effort
    }
    await this.emitWriteSideEffects(writeAction, schedule, 'scheduler:register')
  }

  /**
   * Ensure a module-owned schedule exists without clobbering live operator state.
   *
   * Unlike `register()` (which unconditionally overwrites `isEnabled`, cadence, and
   * `nextRunAt`), repeated calls during tenant/org seeding reconcile module-owned
   * metadata/targets while preserving an operator's pause/enable state, customized
   * cadence, and pending `nextRunAt` deadline when the effective cadence is unchanged.
   */
  async ensureModuleSchedule(
    registration: ScheduleRegistration,
    options: EnsureModuleScheduleOptions = {},
  ): Promise<void> {
    if (options.em && !options.afterCommit) {
      throw new Error('[internal] schedulerService.ensureModuleSchedule: a caller transaction (em) requires afterCommit so BullMQ sync waits for the commit')
    }
    const em = options.em ?? this.em().fork()

    this.validateScope(registration)
    this.validateTarget(registration)

    const declaredTimezone = registration.timezone || 'UTC'
    const declaredNextRunAt = calculateNextRunForWrite(
      registration.scheduleType,
      registration.scheduleValue,
      declaredTimezone,
    )
    if (!declaredNextRunAt) {
      throw createInvalidScheduleValueError(
        registration.scheduleType,
        registration.scheduleValue,
        `Failed to calculate next run time for schedule: ${registration.id}`,
      )
    }

    let schedule = await em.findOne(ScheduledJob, { id: registration.id })
    if (schedule?.deletedAt) {
      logger.debug('Skipping soft-deleted module schedule during ensureModuleSchedule', { scheduleId: schedule.id })
      return
    }
    const nextTenantId = registration.tenantId || null
    const nextOrgId = registration.organizationId || null
    const nextSourceType = registration.sourceType ?? 'module'
    const nextQueue = registration.targetQueue || null
    const nextCommand = registration.targetCommand || null
    const nextPayload = (registration.targetPayload as Record<string, unknown>) || null
    const nextRequireFeature = registration.requireFeature || null
    const nextSourceModule = registration.sourceModule || null
    const deferSync = Boolean(options.em && options.afterCommit)

    let created = false
    let cadenceChanged = false
    let syncRequired = false
    let deferredTemporarily = false

    const effectiveIsEnabled = schedule ? schedule.isEnabled : (registration.isEnabled ?? true)
    const tenantChanged = schedule ? (schedule.tenantId || null) !== nextTenantId : false
    const changedToUserSource = schedule ? schedule.sourceType !== 'user' && nextSourceType === 'user' : false
    const activatesSchedule =
      nextSourceType === 'user'
      && effectiveIsEnabled
      && (!schedule || tenantChanged || changedToUserSource)

    let existingChanges: {
      shouldApplyDeclaredCadence: boolean
      executionChanged: boolean
      needsInitialNextRun: boolean
    } | null = null

    if (schedule) {
      const declaredCadenceMatches = sameCadence(schedule, {
        scheduleType: registration.scheduleType,
        scheduleValue: registration.scheduleValue,
        timezone: declaredTimezone,
      })
      const matchesPreviousDefault = Boolean(
        options.previousCadences?.some((previous) => sameCadence(schedule!, previous)),
      )
      const shouldApplyDeclaredCadence = !declaredCadenceMatches && (
        options.forceCadenceUpdate === true || matchesPreviousDefault
      )
      const metadataChanged = (
        schedule.name !== registration.name
        || (schedule.description || null) !== (registration.description || null)
      )
      const executionChanged = (
        schedule.scopeType !== registration.scopeType
        || (schedule.organizationId || null) !== nextOrgId
        || (schedule.tenantId || null) !== nextTenantId
        || schedule.targetType !== registration.targetType
        || (schedule.targetQueue || null) !== nextQueue
        || (schedule.targetCommand || null) !== nextCommand
        || !stableJsonEqual(schedule.targetPayload, nextPayload)
        || (schedule.requireFeature || null) !== nextRequireFeature
        || schedule.sourceType !== nextSourceType
        || (schedule.sourceModule || null) !== nextSourceModule
        || shouldApplyDeclaredCadence
      )
      const needsInitialNextRun = schedule.isEnabled && !schedule.nextRunAt
      if (!metadataChanged && !executionChanged && !needsInitialNextRun) {
        return
      }
      existingChanges = { shouldApplyDeclaredCadence, executionChanged, needsInitialNextRun }
    }

    try {
      await withTenantActiveScheduleSlot(em, nextTenantId, activatesSchedule, () => {
        if (schedule && existingChanges) {
          const { shouldApplyDeclaredCadence, executionChanged, needsInitialNextRun } = existingChanges
          const effectiveScheduleType = shouldApplyDeclaredCadence ? registration.scheduleType : schedule.scheduleType
          const effectiveScheduleValue = shouldApplyDeclaredCadence ? registration.scheduleValue : schedule.scheduleValue
          const effectiveTimezone = shouldApplyDeclaredCadence ? declaredTimezone : (schedule.timezone || 'UTC')

          cadenceChanged = shouldApplyDeclaredCadence

          schedule.name = registration.name
          schedule.description = registration.description || null
          schedule.scopeType = registration.scopeType
          schedule.organizationId = nextOrgId
          schedule.tenantId = nextTenantId
          schedule.targetType = registration.targetType
          schedule.targetQueue = nextQueue
          schedule.targetCommand = nextCommand
          schedule.targetPayload = nextPayload
          schedule.requireFeature = nextRequireFeature
          schedule.sourceType = nextSourceType
          schedule.sourceModule = nextSourceModule
          if (cadenceChanged) {
            schedule.scheduleType = effectiveScheduleType
            schedule.scheduleValue = effectiveScheduleValue
            schedule.timezone = effectiveTimezone
            schedule.nextRunAt = declaredNextRunAt
          } else if (needsInitialNextRun) {
            schedule.nextRunAt = calculateNextRunForWrite(
              effectiveScheduleType,
              effectiveScheduleValue,
              effectiveTimezone,
            )
          }
          if (executionChanged) {
            schedule.triggerRevision = (schedule.triggerRevision ?? 1) + 1
            syncRequired = true
          }
          schedule.updatedAt = new Date()
        } else {
          created = true
          syncRequired = true
          schedule = em.create(ScheduledJob, {
            id: registration.id,
            name: registration.name,
            description: registration.description || null,
            scopeType: registration.scopeType,
            organizationId: nextOrgId,
            tenantId: nextTenantId,
            scheduleType: registration.scheduleType,
            scheduleValue: registration.scheduleValue,
            timezone: declaredTimezone,
            targetType: registration.targetType,
            targetQueue: nextQueue,
            targetCommand: nextCommand,
            targetPayload: nextPayload,
            requireFeature: nextRequireFeature,
            sourceType: nextSourceType,
            sourceModule: nextSourceModule,
            isEnabled: registration.isEnabled !== undefined ? registration.isEnabled : true,
            nextRunAt: declaredNextRunAt,
            createdAt: new Date(),
            updatedAt: new Date(),
          })
          em.persist(schedule)
        }
        // Suppress ScheduledJobSubscriber's automatic afterFlush BullMQ sync:
        // - metadata-only reseeds (syncRequired=false) must never trigger BullMQ churn
        // - execution/create reseeds sync explicitly below (or in options.afterCommit)
        if (schedule) {
          markScheduleSyncDeferred(schedule)
          deferredTemporarily = !(deferSync && (created || syncRequired))
        }
      })
    } finally {
      if (schedule && deferredTemporarily) {
        clearScheduleSyncDeferred(schedule)
      }
    }
    if (!schedule || (!syncRequired && !this.container)) return

    const writeAction: ScheduledJobWriteAction = created ? 'created' : 'updated'
    const syncOptions = { skipNextRunUpdate: !created && !cadenceChanged }
    if (deferSync && options.afterCommit) {
      const committedSchedule = schedule
      const deferredSyncRequired = syncRequired
      options.afterCommit(async () => {
        try {
          if (deferredSyncRequired) await this.syncScheduleWithBullMQ(committedSchedule, syncOptions)
        } finally {
          if (deferredSyncRequired) clearScheduleSyncDeferred(committedSchedule)
          await this.emitWriteSideEffects(writeAction, committedSchedule, 'scheduler:ensureModuleSchedule')
        }
      })
      return
    }

    if (syncRequired) {
      try {
        await this.syncScheduleWithBullMQ(schedule, syncOptions)
      } catch (error: unknown) {
        reportTelemetryError(error, { module: 'scheduler', code: 'scheduler.module_schedule_sync_failed' })
        logger.error('Failed to sync with BullMQ', { scheduleId: schedule.id, err: error })
      }
    }
    await this.emitWriteSideEffects(writeAction, schedule, 'scheduler:ensureModuleSchedule')
  }

  private async syncScheduleWithBullMQ(
    schedule: ScheduledJob,
    options?: { skipNextRunUpdate?: boolean },
  ): Promise<void> {
    if (!this.bullmqService) return
    if (schedule.isEnabled && !schedule.deletedAt) {
      if (options) {
        await this.bullmqService.register(schedule, options)
      } else {
        await this.bullmqService.register(schedule)
      }
    } else {
      await this.bullmqService.unregister(schedule.id)
    }
  }

  /**
   * Unregister a schedule
   */
  async unregister(scheduleId: string, scope?: ScheduleLookupScope): Promise<void> {
    const em = this.em().fork()
    const schedule = await em.findOne(ScheduledJob, applyLookupScope({ id: scheduleId }, scope))
    
    if (schedule) {
      markScheduleSyncDeferred(schedule)
      try {
        await em.remove(schedule).flush()
      } finally {
        clearScheduleSyncDeferred(schedule)
      }
      
      // Unregister from BullMQ if available
      if (this.bullmqService) {
        try {
          await this.bullmqService.unregister(scheduleId)
        } catch (error: unknown) {
          reportTelemetryError(error, {
            module: 'scheduler',
            code: 'scheduler.bullmq_sync_failed',
            attributes: { scheduleId },
          })
          logger.error('Failed to unregister from BullMQ', { scheduleId, err: error })
        }
      }
      await this.emitWriteSideEffects('deleted', schedule, 'scheduler:unregister')
    }
  }

  /**
   * Check if a schedule exists
   */
  async exists(scheduleId: string, scope?: ScheduleLookupScope): Promise<boolean> {
    const em = this.em()
    const count = await em.count(ScheduledJob, applyLookupScope({ id: scheduleId }, scope))
    return count > 0
  }

  /**
   * Check if a schedule exists and will run: not soft-deleted and enabled.
   * `exists()` counts any row, including ones an operator deleted or disabled.
   */
  async isActive(scheduleId: string, scope?: ScheduleLookupScope): Promise<boolean> {
    const em = this.em()
    const count = await em.count(ScheduledJob, applyLookupScope({ id: scheduleId, deletedAt: null, isEnabled: true }, scope))
    return count > 0
  }

  /**
   * Update an existing schedule
   */
  async update(
    scheduleId: string,
    changes: Partial<Omit<ScheduleRegistration, 'id'>>,
    scope?: ScheduleLookupScope,
  ): Promise<void> {
    const em = this.em().fork()
    const schedule = await em.findOne(ScheduledJob, applyLookupScope({ id: scheduleId, deletedAt: null }, scope))
    
    if (!schedule) {
      throw new Error(`Schedule not found: ${scheduleId}`)
    }

    const activatesSchedule = schedule.sourceType === 'user' && changes.isEnabled === true && schedule.isEnabled !== true

    const scheduleChanged = changes.scheduleType !== undefined || changes.scheduleValue !== undefined || changes.timezone !== undefined
    const nextRunAt = scheduleChanged
      ? calculateNextRunForWrite(
        changes.scheduleType ?? schedule.scheduleType,
        changes.scheduleValue ?? schedule.scheduleValue,
        changes.timezone ?? schedule.timezone,
      )
      : null
    if (scheduleChanged && !nextRunAt) {
      throw createInvalidScheduleValueError(
        changes.scheduleType ?? schedule.scheduleType,
        changes.scheduleValue ?? schedule.scheduleValue,
        `Failed to calculate next run time for schedule: ${scheduleId}`,
      )
    }
    
    try {
      await withTenantActiveScheduleSlot(em, schedule.tenantId, activatesSchedule, () => {
        const previousExecutionSettings = executionSettings(schedule)
        // Apply changes
        if (changes.name !== undefined) schedule.name = changes.name
        if (changes.description !== undefined) schedule.description = changes.description || null
        if (changes.scheduleType !== undefined) schedule.scheduleType = changes.scheduleType
        if (changes.scheduleValue !== undefined) schedule.scheduleValue = changes.scheduleValue
        if (changes.timezone !== undefined) schedule.timezone = changes.timezone
        if (changes.targetPayload !== undefined) {
          schedule.targetPayload = changes.targetPayload as Record<string, unknown> || null
        }
        if (changes.requireFeature !== undefined) schedule.requireFeature = changes.requireFeature || null
        if (changes.isEnabled !== undefined) schedule.isEnabled = changes.isEnabled

        // Handle target type changes - clear stale values when switching between queue and command
        if (changes.targetType !== undefined) {
          schedule.targetType = changes.targetType

          if (changes.targetType === 'queue') {
            // Switching to queue: set new queue and clear command
            if (changes.targetQueue !== undefined) schedule.targetQueue = changes.targetQueue || null
            schedule.targetCommand = null
          } else if (changes.targetType === 'command') {
            // Switching to command: set new command and clear queue
            if (changes.targetCommand !== undefined) schedule.targetCommand = changes.targetCommand || null
            schedule.targetQueue = null
          }
        } else {
          // targetType not changing, but allow updating individual target fields
          if (changes.targetQueue !== undefined) schedule.targetQueue = changes.targetQueue || null
          if (changes.targetCommand !== undefined) schedule.targetCommand = changes.targetCommand || null
        }

        if (executionSettings(schedule) !== previousExecutionSettings) {
          schedule.triggerRevision = (schedule.triggerRevision ?? 1) + 1
        }

        if (nextRunAt) {
          schedule.nextRunAt = nextRunAt
        }

        schedule.updatedAt = new Date()
        markScheduleSyncDeferred(schedule)
      })
    } finally {
      clearScheduleSyncDeferred(schedule)
    }

    // Sync with BullMQ if available
    if (this.bullmqService) {
      try {
        await this.syncScheduleWithBullMQ(schedule)
      } catch (error: unknown) {
        reportTelemetryError(error, {
          module: 'scheduler',
          code: 'scheduler.bullmq_sync_failed',
          attributes: { scheduleId },
        })
        logger.error('Failed to sync update with BullMQ', { scheduleId, err: error })
      }
    }
    await this.emitWriteSideEffects('updated', schedule, 'scheduler:update')
  }

  /**
   * Find schedules by module
   */
  async findByModule(moduleId: string, limit = 100, scope?: ScheduleLookupScope): Promise<ScheduledJob[]> {
    const em = this.em()
    const lookup = scope?.tenantId ? scope : { tenantId: null, organizationId: null }
    return em.find(ScheduledJob, applyLookupScope({ sourceModule: moduleId, deletedAt: null }, lookup), { limit })
  }

  /**
   * Enable a schedule
   */
  async enable(scheduleId: string, scope?: ScheduleLookupScope): Promise<void> {
    await this.update(scheduleId, { isEnabled: true }, scope)
  }

  /**
   * Disable a schedule
   */
  async disable(scheduleId: string, scope?: ScheduleLookupScope): Promise<void> {
    await this.update(scheduleId, { isEnabled: false }, scope)
  }

  private validateScope(registration: ScheduleRegistration): void {
    const { scopeType, organizationId, tenantId } = registration
    
    if (scopeType === 'system') {
      if (organizationId || tenantId) {
        throw new Error('System-scoped schedules cannot have organizationId or tenantId')
      }
    } else if (scopeType === 'organization') {
      if (!organizationId || !tenantId) {
        throw new Error('Organization-scoped schedules must have both organizationId and tenantId')
      }
    } else if (scopeType === 'tenant') {
      if (organizationId || !tenantId) {
        throw new Error('Tenant-scoped schedules must have tenantId and no organizationId')
      }
    }
  }

  private validateTarget(registration: ScheduleRegistration): void {
    const { targetType, targetQueue, targetCommand } = registration
    
    if (targetType === 'queue') {
      if (!targetQueue) {
        throw new Error('Queue target must have targetQueue')
      }
    } else if (targetType === 'command') {
      if (!targetCommand) {
        throw new Error('Command target must have targetCommand')
      }
    }
  }
}
