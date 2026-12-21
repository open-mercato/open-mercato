import { stableScheduleUuidV5 } from '@open-mercato/shared/lib/retention/schedule'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'

export const ASSISTED_SELLING_IDLE_CLOSE_QUEUE = 'assisted_selling.idle_close'
export const ASSISTED_SELLING_RETENTION_QUEUE = 'assisted_selling.retention'

export const SCHEDULE_REGISTER_RETRY_DELAYS_MS = [250, 1000] as const

export type AssistedSellingScheduleScope = { tenantId: string; organizationId: string }

export type AssistedSellingScheduleTransactionOptions = {
  em: unknown
  afterCommit: (callback: () => Promise<void>) => void
}

export type AssistedSellingScheduleRegistration = {
  id: string
  name: string
  description: string
  scopeType: 'organization'
  organizationId: string
  tenantId: string
  scheduleType: 'cron' | 'interval'
  scheduleValue: string
  timezone: 'UTC'
  targetType: 'queue'
  targetQueue: string
  targetPayload: { scope: AssistedSellingScheduleScope }
  sourceType: 'module'
  sourceModule: 'assisted_selling'
  isEnabled: true
}

type SchedulerServiceLike = {
  ensureModuleSchedule: (registration: AssistedSellingScheduleRegistration, options?: AssistedSellingScheduleTransactionOptions) => Promise<void>
}

export function idleCloseScheduleId(organizationId: string): string {
  return stableScheduleUuidV5(`assisted_selling:idle-close:${organizationId}`)
}

export function retentionScheduleId(organizationId: string): string {
  return stableScheduleUuidV5(`assisted_selling:retention:${organizationId}`)
}

export function buildAssistedSellingScheduleRegistrations(scope: AssistedSellingScheduleScope): AssistedSellingScheduleRegistration[] {
  const shared = {
    scopeType: 'organization' as const,
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    timezone: 'UTC' as const,
    targetType: 'queue' as const,
    targetPayload: { scope: { tenantId: scope.tenantId, organizationId: scope.organizationId } },
    sourceType: 'module' as const,
    sourceModule: 'assisted_selling' as const,
    isEnabled: true as const,
  }
  return [
    {
      ...shared,
      id: idleCloseScheduleId(scope.organizationId),
      name: 'Assisted selling idle-close sweep',
      description: "Hourly, per organization: closes open conversations past their store's idle period.",
      scheduleType: 'interval',
      scheduleValue: '3600s',
      targetQueue: ASSISTED_SELLING_IDLE_CLOSE_QUEUE,
    },
    {
      ...shared,
      id: retentionScheduleId(scope.organizationId),
      name: 'Assisted selling retention sweep',
      description: "Daily, per organization: erases closed conversations past their store's retention period.",
      scheduleType: 'cron',
      scheduleValue: '0 4 * * *',
      targetQueue: ASSISTED_SELLING_RETENTION_QUEUE,
    },
  ]
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function registerOnce(
  scheduler: SchedulerServiceLike,
  registration: AssistedSellingScheduleRegistration,
  options: AssistedSellingScheduleTransactionOptions | undefined,
): Promise<unknown> {
  const delays = options ? [] : SCHEDULE_REGISTER_RETRY_DELAYS_MS
  let lastError: unknown = null
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    try {
      if (options) await scheduler.ensureModuleSchedule(registration, options)
      else await scheduler.ensureModuleSchedule(registration)
      return null
    } catch (error) {
      lastError = error
      const delay = delays[attempt]
      if (delay !== undefined) await wait(delay)
    }
  }
  return lastError ?? new Error('[internal] schedule registration failed')
}

/**
 * Registers the idle-close and retention schedules of one organization (spec §5.10, I5). Returns
 * false when the scheduler module is not enabled. Stable ids and `ensureModuleSchedule` make a
 * repeated call keep an operator's pause and cadence. Without a caller transaction each
 * registration is retried with a short backoff; inside one it is tried once. Every registration is attempted, then an AggregateError carries the failures.
 */
export async function registerAssistedSellingSchedules(
  container: AppContainer | undefined,
  scope: AssistedSellingScheduleScope,
  options?: AssistedSellingScheduleTransactionOptions,
): Promise<boolean> {
  if (!container || typeof container.hasRegistration !== 'function' || !container.hasRegistration('schedulerService')) return false
  const scheduler = container.resolve<SchedulerServiceLike>('schedulerService')
  const failures: unknown[] = []
  for (const registration of buildAssistedSellingScheduleRegistrations(scope)) {
    const failure = await registerOnce(scheduler, registration, options)
    if (failure) failures.push(failure)
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, `[internal] [assisted_selling] ${failures.length} schedule registration(s) failed`)
  }
  return true
}
