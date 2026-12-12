import type { EntityManager } from '@mikro-orm/core'
import { ScheduledJob } from '../data/entities.js'
import { calculateNextRunForWrite } from '../lib/nextRunCalculator.js'
import { withTenantActiveScheduleSlot } from '../lib/activeScheduleLimits.js'
import type { BullMQSchedulerService } from './bullmqSchedulerService.js'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { createInvalidScheduleValueError } from '@open-mercato/shared/lib/schedule/invalidScheduleValue'
import { clearScheduleSyncDeferred, markScheduleSyncDeferred } from '../lib/deferredScheduleSync.js'

const logger = createLogger('scheduler')

function executionSettings(schedule: ScheduledJob): string {
  return JSON.stringify([
    schedule.scheduleType,
    schedule.scheduleValue,
    schedule.timezone,
    schedule.targetType,
    schedule.targetQueue ?? null,
    schedule.targetCommand ?? null,
    schedule.targetPayload ?? null,
    schedule.requireFeature ?? null,
    schedule.isEnabled,
  ])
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

export class SchedulerService {
  constructor(
    private em: () => EntityManager,
    private bullmqService?: BullMQSchedulerService,
  ) {}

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
    const nextTenantId = registration.tenantId || null
    const nextSourceType = registration.sourceType ?? 'module'
    const nextIsEnabled = registration.isEnabled !== undefined ? registration.isEnabled : (schedule?.isEnabled ?? true)
    const tenantChanged = schedule ? (schedule.tenantId || null) !== nextTenantId : false
    const changedToUserSource = schedule?.sourceType !== 'user' && nextSourceType === 'user'
    const activatesSchedule = nextSourceType === 'user' && nextIsEnabled && (schedule?.isEnabled !== true || tenantChanged || changedToUserSource)

    const deferSync = Boolean(options.em && options.afterCommit)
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
          || JSON.stringify(schedule.targetPayload ?? null) !== JSON.stringify(nextPayload)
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
      if (deferSync) markScheduleSyncDeferred(schedule)
    })
    if (!schedule) return

    if (deferSync && options.afterCommit) {
      const committedSchedule = schedule
      options.afterCommit(async () => {
        try {
          await this.syncScheduleWithBullMQ(committedSchedule)
        } finally {
          clearScheduleSyncDeferred(committedSchedule)
        }
      })
      return
    }

    try {
      await this.syncScheduleWithBullMQ(schedule)
    } catch (error: unknown) {
      logger.error('Failed to sync with BullMQ', { scheduleId: schedule.id, err: error })
      // Don't throw - DB is source of truth, BullMQ sync is best-effort
    }
  }

  private async syncScheduleWithBullMQ(schedule: ScheduledJob): Promise<void> {
    if (!this.bullmqService) return
    if (schedule.isEnabled) {
      await this.bullmqService.register(schedule)
    } else {
      await this.bullmqService.unregister(schedule.id)
    }
  }

  /**
   * Unregister a schedule
   */
  async unregister(scheduleId: string): Promise<void> {
    const em = this.em().fork()
    const schedule = await em.findOne(ScheduledJob, { id: scheduleId })
    
    if (schedule) {
      await em.remove(schedule).flush()
      
      // Unregister from BullMQ if available
      if (this.bullmqService) {
        try {
          await this.bullmqService.unregister(scheduleId)
        } catch (error: unknown) {
          logger.error('Failed to unregister from BullMQ', { scheduleId, err: error })
        }
      }
    }
  }

  /**
   * Check if a schedule exists
   */
  async exists(scheduleId: string): Promise<boolean> {
    const em = this.em()
    const count = await em.count(ScheduledJob, { id: scheduleId })
    return count > 0
  }

  /**
   * Check if a schedule exists and will run: not soft-deleted and enabled.
   * `exists()` counts any row, including ones an operator deleted or disabled.
   */
  async isActive(scheduleId: string): Promise<boolean> {
    const em = this.em()
    const count = await em.count(ScheduledJob, { id: scheduleId, deletedAt: null, isEnabled: true })
    return count > 0
  }

  /**
   * Update an existing schedule
   */
  async update(
    scheduleId: string,
    changes: Partial<Omit<ScheduleRegistration, 'id'>>
  ): Promise<void> {
    const em = this.em().fork()
    const schedule = await em.findOne(ScheduledJob, { id: scheduleId })
    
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
    })

    // Sync with BullMQ if available
    if (this.bullmqService) {
      try {
        if (schedule.isEnabled) {
          await this.bullmqService.register(schedule)
        } else {
          await this.bullmqService.unregister(scheduleId)
        }
      } catch (error: unknown) {
        logger.error('Failed to sync update with BullMQ', { scheduleId, err: error })
      }
    }
  }

  /**
   * Find schedules by module
   */
  async findByModule(moduleId: string, limit = 100): Promise<ScheduledJob[]> {
    const em = this.em()
    return em.find(ScheduledJob, { sourceModule: moduleId, deletedAt: null }, { limit })
  }

  /**
   * Enable a schedule
   */
  async enable(scheduleId: string): Promise<void> {
    await this.update(scheduleId, { isEnabled: true })
  }

  /**
   * Disable a schedule
   */
  async disable(scheduleId: string): Promise<void> {
    await this.update(scheduleId, { isEnabled: false })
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
