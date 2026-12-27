import { z } from 'zod'
<<<<<<< HEAD
import { validateCron } from '../lib/cronParser'
=======
import { isValidTimezone, MAX_CRON_EXPRESSION_LENGTH, MAX_TIMEZONE_LENGTH, validateCron } from '../lib/cronParser'
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
import { validateInterval } from '../lib/intervalParser'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { parseBooleanToken } from '@open-mercato/shared/lib/boolean'
import { isSchedulerSafeCommandId } from '../lib/scheduler-safe-commands'
import { isSchedulerSafeQueue, validateSchedulerTargetPayload } from '../lib/safeQueueTargets'

/**
 * Validate that a command exists in the command registry
 */
function validateCommandExists(commandId: string): boolean {
  return commandRegistry.has(commandId)
}

function validateCommandIsSchedulable(commandId: string): boolean {
  return isSchedulerSafeCommandId(commandId)
}

/**
 * Validate that a queue was declared scheduler-safe by its owning worker.
 * Internal and system-only workers (webhook processors, indexers, …) stay
 * undiscoverable as schedule targets — see issue #5213.
 */
function validateSchedulerSafeQueue(queue: string | null | undefined): boolean {
  return isSchedulerSafeQueue(queue)
}

const timezoneLengthMessage = `Timezone must be at most ${MAX_TIMEZONE_LENGTH} characters`
const invalidTimezoneMessage = 'Invalid timezone. Provide a valid IANA timezone identifier (e.g., "UTC", "America/New_York").'
const timezoneSchema = z.string()
  .refine((tz) => tz.length <= MAX_TIMEZONE_LENGTH, {
    message: timezoneLengthMessage,
    params: { i18nKey: 'scheduler.error.timezone_too_long', i18nFallback: timezoneLengthMessage },
    abort: true,
  })
  .refine((tz) => isValidTimezone(tz), {
    message: invalidTimezoneMessage,
    params: { i18nKey: 'scheduler.error.invalid_timezone', i18nFallback: invalidTimezoneMessage },
  })

/**
 * Base schedule fields
 */
const scheduleBaseSchema = z.object({
  name: z.string().min(1, 'Name is required').max(200),
  description: z.string().max(500).optional().nullable(),
  
  scopeType: z.enum(['system', 'organization', 'tenant']),
  organizationId: z.uuid().optional().nullable(),
  tenantId: z.uuid().optional().nullable(),
  
  scheduleType: z.enum(['cron', 'interval']),
<<<<<<< HEAD
  scheduleValue: z.string().min(1, 'Schedule value is required'),
  timezone: z.string().default('UTC'),
=======
  scheduleValue: z
    .string()
    .min(1, 'Schedule value is required')
    .max(
      MAX_CRON_EXPRESSION_LENGTH,
      `Schedule value must be at most ${MAX_CRON_EXPRESSION_LENGTH} characters`
    ),
  timezone: timezoneSchema.default('UTC'),
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
  
  targetType: z.enum(['queue', 'command']),
  targetQueue: z.string().optional().nullable(),
  targetCommand: z.string().optional().nullable(),
  targetPayload: z.record(z.string(), z.unknown()).optional().nullable(),
  
  requireFeature: z.string().optional().nullable(),
  
  isEnabled: z.boolean().default(true),
})

/**
 * Create schedule schema
 */
export const scheduleCreateSchema = scheduleBaseSchema
  .refine(
    (data) => {
      if (data.scopeType === 'system') {
        return !data.organizationId && !data.tenantId
      }
      if (data.scopeType === 'organization') {
        return !!data.organizationId && !!data.tenantId
      }
      if (data.scopeType === 'tenant') {
        return !data.organizationId && !!data.tenantId
      }
      return false
    },
    {
      message: 'Invalid scope configuration',
      path: ['scopeType'],
    }
  )
  .refine(
    (data) => {
      if (data.targetType === 'queue') {
        return !!data.targetQueue
      }
      if (data.targetType === 'command') {
        return !!data.targetCommand
      }
      return false
    },
    {
      message: 'Target queue or command is required based on target type',
      path: ['targetType'],
    }
  )
  .refine(
    (data) => {
      if (data.scheduleType === 'cron') {
        return validateCron(data.scheduleValue, data.timezone)
      }
      if (data.scheduleType === 'interval') {
        return validateInterval(data.scheduleValue)
      }
      return false
    },
    {
      message: 'Invalid schedule value. For cron: use valid cron expression (e.g., "0 0 * * *"). For interval: use <number><unit> format (e.g., "15m", "2h", "1d")',
      path: ['scheduleValue'],
    }
  )
  .refine(
    (data) => {
      // Validate that command exists if targetType is 'command'
      if (data.targetType === 'command' && data.targetCommand) {
        return validateCommandExists(data.targetCommand)
      }
      return true
    },
    {
      message: 'Command does not exist. Please ensure the command is registered before creating a schedule.',
      path: ['targetCommand'],
    }
  )
  .refine(
    (data) => {
      if (data.targetType === 'command' && data.targetCommand) {
        return validateCommandIsSchedulable(data.targetCommand)
      }
      return true
    },
    {
      message: 'Command is not schedulable. Only scheduler-safe commands can be used as schedule targets.',
      path: ['targetCommand'],
    }
  )
  .refine(
    (data) => {
      if (data.targetType === 'queue' && data.targetQueue) {
        return validateSchedulerSafeQueue(data.targetQueue)
      }
      return true
    },
    {
      message: 'Target queue is not an approved scheduler target. Only workers that opted into scheduling can be selected.',
      path: ['targetQueue'],
    }
  )
  .refine(
    (data) => {
      if (data.targetType === 'queue' && data.targetQueue) {
        return validateSchedulerTargetPayload(data.targetQueue, data.targetPayload) === null
      }
      return true
    },
    {
      message: 'Invalid target payload for the selected scheduler queue.',
      path: ['targetPayload'],
    }
  )

/**
 * Update schedule schema (all fields optional except id)
 */
export const scheduleUpdateSchema = z.object({
  id: z.guid(),
  name: z.string().min(1).max(200).optional(),
  description: z.string().max(500).optional().nullable(),
  
  scheduleType: z.enum(['cron', 'interval']).optional(),
<<<<<<< HEAD
  scheduleValue: z.string().min(1).optional(),
  timezone: z.string().optional(),
=======
  scheduleValue: z
    .string()
    .min(1)
    .max(
      MAX_CRON_EXPRESSION_LENGTH,
      `Schedule value must be at most ${MAX_CRON_EXPRESSION_LENGTH} characters`
    )
    .optional(),
  timezone: timezoneSchema.optional(),
>>>>>>> 0789c404de (fix(automation): isolate organization data and preserve workflow and delivery state (#14401) (#14415))
  
  targetType: z.enum(['queue', 'command']).optional(),
  targetQueue: z.string().optional().nullable(),
  targetCommand: z.string().optional().nullable(),
  targetPayload: z.record(z.string(), z.unknown()).optional().nullable(),
  requireFeature: z.string().optional().nullable(),
  
  isEnabled: z.boolean().optional(),
})
  .refine(
    (data) => {
      // If scheduleValue is provided, scheduleType must also be provided
      // This ensures we can validate the value against its type
      if (data.scheduleValue !== undefined && data.scheduleType === undefined) {
        return false
      }
      return true
    },
    {
      message: 'scheduleType is required when updating scheduleValue',
      path: ['scheduleType'],
    }
  )
  .refine(
    (data) => {
      // If scheduleValue is provided, validate it based on scheduleType
      if (data.scheduleValue && data.scheduleType) {
        if (data.scheduleType === 'cron') {
          return validateCron(data.scheduleValue, data.timezone ?? 'UTC')
        }
        if (data.scheduleType === 'interval') {
          return validateInterval(data.scheduleValue)
        }
      }
      return true
    },
    {
      message: 'Invalid schedule value. For cron: use valid cron expression (e.g., "0 0 * * *"). For interval: use <number><unit> format (e.g., "15m", "2h", "1d")',
      path: ['scheduleValue'],
    }
  )
  .refine(
    (data) => {
      // If targetType is provided, ensure appropriate target is set
      if (data.targetType === 'queue') {
        return data.targetQueue !== undefined
      }
      if (data.targetType === 'command') {
        return data.targetCommand !== undefined
      }
      return true
    },
    {
      message: 'When changing target type, you must provide the corresponding targetQueue or targetCommand',
      path: ['targetType'],
    }
  )
  .refine(
    (data) => {
      // Validate that command exists if targetCommand is provided
      if (data.targetCommand) {
        return validateCommandExists(data.targetCommand)
      }
      return true
    },
    {
      message: 'Command does not exist. Please ensure the command is registered before updating.',
      path: ['targetCommand'],
    }
  )
  .refine(
    (data) => {
      if (data.targetCommand) {
        return validateCommandIsSchedulable(data.targetCommand)
      }
      return true
    },
    {
      message: 'Command is not schedulable. Only scheduler-safe commands can be used as schedule targets.',
      path: ['targetCommand'],
    }
  )
  // Queue-target safety and payload-shape rules for updates are enforced in the
  // scheduler.jobs.update command against the stored row, so unchanged targets
  // (always resent by the edit form) and legacy remediation stays possible (#5213).

/**
 * Delete schedule schema
 */
export const scheduleDeleteSchema = z.object({
  id: z.guid(),
})

/**
 * List schedules query schema
 */
export const scheduleListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  id: z.guid().optional(),
  search: z.string().optional(),
  scopeType: z.enum(['system', 'organization', 'tenant']).optional(),
  isEnabled: z.string().optional().transform((val) => {
    if (val === undefined) return undefined
    return parseBooleanToken(val) ?? undefined
  }),
  sourceType: z.enum(['user', 'module']).optional(),
  sourceModule: z.string().optional(),
  sort: z.string().optional(),
  order: z.enum(['asc', 'desc']).optional(),
})

/**
 * Trigger schedule schema (manual execution)
 */
export const scheduleTriggerSchema = z.object({
  id: z.guid(),
})

/**
 * Get schedule runs query schema
 */
export const scheduleRunsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  scheduledJobId: z.guid().optional(),
  status: z.enum(['running', 'completed', 'failed', 'skipped']).optional(),
  triggerType: z.enum(['scheduled', 'manual']).optional(),
  fromDate: z.string().datetime().optional(),
  toDate: z.string().datetime().optional(),
  sort: z.string().optional(),
  order: z.enum(['asc', 'desc']).optional(),
})

/**
 * Type exports
 */
export type ScheduleCreateInput = z.infer<typeof scheduleCreateSchema>
export type ScheduleUpdateInput = z.infer<typeof scheduleUpdateSchema>
export type ScheduleDeleteInput = z.infer<typeof scheduleDeleteSchema>
export type ScheduleListQuery = z.infer<typeof scheduleListQuerySchema>
export type ScheduleTriggerInput = z.infer<typeof scheduleTriggerSchema>
export type ScheduleRunsQuery = z.infer<typeof scheduleRunsQuerySchema>
