import { createHash } from 'node:crypto'
import { CUSTOMER_GROUPS_EXPIRE_APPROVALS_QUEUE } from './queues'

// The schedules of this module, registered per tenant with `@open-mercato/scheduler` by one
// helper (spec §11): `setup.ts` `seedDefaults` calls it for a new tenant, and the
// `customer_groups.register-approval-expiry-schedule` upgrade action for existing tenants.
// `expire-approvals` is tenant-scoped: the job filters every approval by its own tenant.
// No-op when the scheduler module is not enabled.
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

export const EXPIRE_APPROVALS_SCHEDULE_VALUE = '3600s'

export function stableScheduleUuid(stableKey: string): string {
  const hex = createHash('sha256').update(stableKey).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

export function expireApprovalsScheduleId(tenantId: string): string {
  return stableScheduleUuid(`customer_groups:expire-approvals:${tenantId}`)
}

export async function registerCustomerGroupsSchedules(
  container: ContainerLike | undefined,
  scope: { tenantId: string; organizationId?: string },
  options?: ScheduleTransactionOptions,
): Promise<void> {
  if (!container) return
  if (typeof container.hasRegistration !== 'function' || !container.hasRegistration('schedulerService')) return

  const schedulerService = container.resolve('schedulerService') as SchedulerServiceLike
  const register = (registration: Record<string, unknown>) =>
    options ? schedulerService.register(registration, options) : schedulerService.register(registration)
  const { tenantId } = scope

  await register({
    id: expireApprovalsScheduleId(tenantId),
    name: 'Customer purchase approval expiry sweep',
    description: 'Hourly, per tenant: expires pending purchase approvals past their expiry time.',
    scopeType: 'tenant',
    tenantId,
    scheduleType: 'interval',
    scheduleValue: EXPIRE_APPROVALS_SCHEDULE_VALUE,
    timezone: 'UTC',
    targetType: 'queue',
    targetQueue: CUSTOMER_GROUPS_EXPIRE_APPROVALS_QUEUE,
    targetPayload: { scope: { tenantId } },
    sourceType: 'module',
    sourceModule: 'customer_groups',
    isEnabled: true,
  })
}
