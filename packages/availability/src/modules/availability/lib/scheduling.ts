import { createHash } from 'node:crypto'
import { AVAILABILITY_EXPIRE_RESERVATIONS_QUEUE, AVAILABILITY_RECONCILE_RESERVATIONS_QUEUE } from './queues'

/**
 * The two §10 schedules of this module, registered per tenant with `@open-mercato/scheduler`:
 * `setup.ts` `seedDefaults` for a new tenant, and the `availability.register-reservation-sweep-schedules`
 * upgrade action for existing tenants. Both jobs filter every hold by its own tenant and organization,
 * so one schedule per tenant covers every organization. No-op when the scheduler module is not enabled.
 */
export type ScheduleTransactionOptions = {
  em?: unknown
  afterCommit?: (callback: () => Promise<void>) => void
}

type SchedulerServiceLike = {
  register: (registration: Record<string, unknown>, options?: ScheduleTransactionOptions) => Promise<void>
}

type ContainerLike = {
  hasRegistration?: (name: string) => boolean
  resolve: (name: string) => unknown
}

export type AvailabilitySweepScheduleKey = 'expire-reservations' | 'reconcile-reservations'

export type AvailabilitySweepSchedule = {
  key: AvailabilitySweepScheduleKey
  name: string
  description: string
  scheduleValue: string
  queue: string
}

export const AVAILABILITY_SWEEP_SCHEDULES: readonly AvailabilitySweepSchedule[] = [
  {
    key: 'expire-reservations',
    name: 'Availability checkout hold expiry sweep',
    description: 'Every minute, per tenant: expires active checkout stock holds past their TTL and releases their warehouse reservations.',
    scheduleValue: '60s',
    queue: AVAILABILITY_EXPIRE_RESERVATIONS_QUEUE,
  },
  {
    key: 'reconcile-reservations',
    name: 'Availability checkout hold drift check',
    description: 'Hourly, per tenant: compares checkout stock holds with their warehouse reservations and repairs what it can.',
    scheduleValue: '3600s',
    queue: AVAILABILITY_RECONCILE_RESERVATIONS_QUEUE,
  },
]

export function stableScheduleUuid(stableKey: string): string {
  const hex = createHash('sha256').update(stableKey).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

export function availabilityScheduleId(key: AvailabilitySweepScheduleKey, tenantId: string): string {
  return stableScheduleUuid(`availability:${key}:${tenantId}`)
}

function resolveScheduler(container: ContainerLike | undefined): SchedulerServiceLike | null {
  if (!container) return null
  if (typeof container.hasRegistration !== 'function' || !container.hasRegistration('schedulerService')) return null
  return container.resolve('schedulerService') as SchedulerServiceLike
}

export async function registerAvailabilitySweepSchedule(
  container: ContainerLike | undefined,
  schedule: AvailabilitySweepSchedule,
  scope: { tenantId: string },
  options?: ScheduleTransactionOptions,
): Promise<void> {
  const schedulerService = resolveScheduler(container)
  if (!schedulerService) return
  const registration = {
    id: availabilityScheduleId(schedule.key, scope.tenantId),
    name: schedule.name,
    description: schedule.description,
    scopeType: 'tenant',
    tenantId: scope.tenantId,
    scheduleType: 'interval',
    scheduleValue: schedule.scheduleValue,
    timezone: 'UTC',
    targetType: 'queue',
    targetQueue: schedule.queue,
    targetPayload: { scope: { tenantId: scope.tenantId } },
    sourceType: 'module',
    sourceModule: 'availability',
    isEnabled: true,
  }
  await (options ? schedulerService.register(registration, options) : schedulerService.register(registration))
}

export async function registerAvailabilityReservationSweeperSchedules(
  container: ContainerLike | undefined,
  scope: { tenantId: string; organizationId?: string | null },
  options?: ScheduleTransactionOptions,
): Promise<void> {
  if (!resolveScheduler(container)) return
  for (const schedule of AVAILABILITY_SWEEP_SCHEDULES) {
    await registerAvailabilitySweepSchedule(container, schedule, { tenantId: scope.tenantId }, options)
  }
}
