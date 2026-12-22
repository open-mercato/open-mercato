import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import { createLogger } from '@open-mercato/shared/lib/logger'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { RECURRING_INVOICING_QUEUE } from './recurringInvoicing'

const logger = createLogger('sales').child({ component: 'recurring-schedule' })

/** Deterministic UUID (version 5 and RFC 4122 variant bits set) of the one system schedule. */
export const RECURRING_INVOICING_SCHEDULE_ID = '3f6c2a71-9d4e-5b8a-a1c3-7e5d9f0b2c48'

type SchedulerServiceLike = {
  register: (registration: {
    id: string
    name: string
    description?: string
    scopeType: 'system'
    scheduleType: 'interval'
    scheduleValue: string
    timezone?: string
    targetType: 'queue'
    targetQueue: string
    targetPayload?: Record<string, unknown>
    sourceType: 'module'
    sourceModule: string
    isEnabled?: boolean
  }) => Promise<void>
  isActive?: (id: string) => Promise<boolean>
}

export function resolveSchedulerService(container: SoftResolver): SchedulerServiceLike | undefined {
  return tryResolve<SchedulerServiceLike>(container, 'schedulerService')
}

/**
 * Registers the hourly system schedule that drives recurring invoicing (one row for the whole
 * deployment, not per tenant). Idempotent: the scheduler upserts by id. No-op without the
 * optional scheduler module.
 */
export async function registerRecurringInvoicingSchedule(container: SoftResolver): Promise<boolean> {
  const scheduler = resolveSchedulerService(container)
  if (!scheduler) return false
  await scheduler.register({
    id: RECURRING_INVOICING_SCHEDULE_ID,
    name: 'Sales — recurring order invoicing',
    description: 'Issues the invoice of every recurring order period whose anniversary has arrived.',
    scopeType: 'system',
    scheduleType: 'interval',
    scheduleValue: '3600s',
    timezone: 'UTC',
    targetType: 'queue',
    targetQueue: RECURRING_INVOICING_QUEUE,
    targetPayload: {},
    sourceType: 'module',
    sourceModule: 'sales',
    isEnabled: true,
  })
  return true
}

/** Registration that never throws: a scheduler failure must not stop setup or the worker process. */
export async function registerRecurringInvoicingScheduleSafely(container: SoftResolver): Promise<void> {
  try {
    await registerRecurringInvoicingSchedule(container)
  } catch (err) {
    logger.warn('Recurring invoicing schedule registration failed', { err })
    reportTelemetryError(err, { module: 'sales', code: 'sales.recurring_schedule_registration_failed' })
  }
}

export type RecurringSchedulerStatus = { schedulerAvailable: boolean; scheduleActive: boolean }

/** Whether invoices are issued automatically: the scheduler is installed and the schedule is enabled. */
export async function resolveRecurringSchedulerStatus(container: SoftResolver): Promise<RecurringSchedulerStatus> {
  const scheduler = resolveSchedulerService(container)
  if (!scheduler) return { schedulerAvailable: false, scheduleActive: false }
  if (typeof scheduler.isActive !== 'function') return { schedulerAvailable: true, scheduleActive: true }
  try {
    return { schedulerAvailable: true, scheduleActive: await scheduler.isActive(RECURRING_INVOICING_SCHEDULE_ID) }
  } catch (err) {
    logger.warn('Recurring invoicing schedule status unavailable', { err })
    return { schedulerAvailable: true, scheduleActive: false }
  }
}
