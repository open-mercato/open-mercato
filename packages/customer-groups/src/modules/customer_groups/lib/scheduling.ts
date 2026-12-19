import { createHash } from 'node:crypto'
import { CUSTOMER_GROUPS_CREDIT_EXPOSURE_AUDIT_QUEUE, CUSTOMER_GROUPS_EXPIRE_APPROVALS_QUEUE } from './queues'

// The schedules of this module, registered with `@open-mercato/scheduler` by one helper
// (spec §11). `expire-approvals` is tenant-scoped: the job filters every approval by its own
// tenant. `credit-exposure-audit` is organization-scoped: one daily job per organization.
// `setup.ts` `seedDefaults` registers both for a new tenant and `onOrganizationCreated` the
// audit for each organization added later; existing installations get them from the
// `customer_groups.register-approval-expiry-schedule` (per tenant) and
// `customer_groups.register-credit-exposure-audit-schedule` (per organization) upgrade
// actions. No-op when the scheduler module is not enabled.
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
export const CREDIT_EXPOSURE_AUDIT_CRON = '0 3 * * *'

export function stableScheduleUuid(stableKey: string): string {
  const hex = createHash('sha256').update(stableKey).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

export function expireApprovalsScheduleId(tenantId: string): string {
  return stableScheduleUuid(`customer_groups:expire-approvals:${tenantId}`)
}

export function creditExposureAuditScheduleId(tenantId: string, organizationId: string): string {
  return stableScheduleUuid(`customer_groups:credit-exposure-audit:${tenantId}:${organizationId}`)
}

function schedulerRegister(
  container: ContainerLike | undefined,
  options?: ScheduleTransactionOptions,
): ((registration: Record<string, unknown>) => Promise<void>) | null {
  if (!container) return null
  if (typeof container.hasRegistration !== 'function' || !container.hasRegistration('schedulerService')) return null
  const schedulerService = container.resolve('schedulerService') as SchedulerServiceLike
  return (registration) =>
    options ? schedulerService.register(registration, options) : schedulerService.register(registration)
}

export async function registerCreditExposureAuditSchedule(
  container: ContainerLike | undefined,
  scope: { tenantId: string; organizationId: string },
  options?: ScheduleTransactionOptions,
): Promise<void> {
  const register = schedulerRegister(container, options)
  if (!register) return
  const { tenantId, organizationId } = scope

  await register({
    id: creditExposureAuditScheduleId(tenantId, organizationId),
    name: 'Customer credit exposure audit',
    description: 'Daily, per organization: compares each credit ledger balance with its recomputed exposure.',
    scopeType: 'organization',
    organizationId,
    tenantId,
    scheduleType: 'cron',
    scheduleValue: CREDIT_EXPOSURE_AUDIT_CRON,
    timezone: 'UTC',
    targetType: 'queue',
    targetQueue: CUSTOMER_GROUPS_CREDIT_EXPOSURE_AUDIT_QUEUE,
    targetPayload: { scope: { tenantId, organizationId } },
    sourceType: 'module',
    sourceModule: 'customer_groups',
    isEnabled: true,
  })
}

export async function registerCustomerGroupsSchedules(
  container: ContainerLike | undefined,
  scope: { tenantId: string; organizationId?: string },
  options?: ScheduleTransactionOptions,
): Promise<void> {
  const register = schedulerRegister(container, options)
  if (!register) return
  const { tenantId, organizationId } = scope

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

  if (organizationId) await registerCreditExposureAuditSchedule(container, { tenantId, organizationId }, options)
}
