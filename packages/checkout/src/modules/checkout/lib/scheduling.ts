import { stableScheduleUuidV5 } from '@open-mercato/shared/lib/retention/schedule'
import { CHECKOUT_EXPIRE_SESSIONS_QUEUE } from '../workers/expire-checkout-sessions.worker'

export type CheckoutScheduleScope = { tenantId: string; organizationId: string }

export type CheckoutScheduleTransactionOptions = {
  em?: unknown
  afterCommit?: (callback: () => Promise<void>) => void
}

export type CheckoutScheduleRegistration = {
  id: string
  name: string
  description?: string
  scopeType: 'organization'
  organizationId: string
  tenantId: string
  scheduleType: 'cron' | 'interval'
  scheduleValue: string
  timezone?: string
  targetType: 'queue'
  targetQueue: string
  targetPayload?: Record<string, unknown>
  sourceType: 'module'
  sourceModule: string
  isEnabled?: boolean
}

type SchedulerServiceLike = {
  register: (registration: CheckoutScheduleRegistration, options?: CheckoutScheduleTransactionOptions) => Promise<void>
}

export { stableScheduleUuidV5 as stableUuidFromString }

/** The scheduler service, or null when the scheduler module is not enabled (schedules stay optional). */
export function resolveCheckoutScheduler(container: import('awilix').AwilixContainer | undefined): SchedulerServiceLike | null {
  if (!container) return null
  const cradle = container as { hasRegistration?: (name: string) => boolean }
  if (typeof cradle.hasRegistration !== 'function' || !cradle.hasRegistration('schedulerService')) return null
  return container.resolve('schedulerService') as SchedulerServiceLike
}

/**
 * §12: the per-organization session expiry sweep, every 5 minutes. Called by `setup.ts` for new
 * tenants and organizations and by the `checkout.register-schedules` upgrade action for existing ones;
 * the stable id makes every call an upsert.
 */
export async function ensureCheckoutSessionSchedules(
  container: import('awilix').AwilixContainer | undefined,
  scope: CheckoutScheduleScope,
  options?: CheckoutScheduleTransactionOptions,
): Promise<boolean> {
  const schedulerService = resolveCheckoutScheduler(container)
  if (!schedulerService) return false
  const registration: CheckoutScheduleRegistration = {
    id: stableScheduleUuidV5(`checkout:expire-checkout-sessions:${scope.tenantId}:${scope.organizationId}`),
    name: 'Checkout session expiry',
    description: 'Expires open and awaiting-approval checkout sessions past their expiry time.',
    scopeType: 'organization',
    organizationId: scope.organizationId,
    tenantId: scope.tenantId,
    scheduleType: 'interval',
    scheduleValue: '5m',
    timezone: 'UTC',
    targetType: 'queue',
    targetQueue: CHECKOUT_EXPIRE_SESSIONS_QUEUE,
    targetPayload: { tenantId: scope.tenantId, organizationId: scope.organizationId },
    sourceType: 'module',
    sourceModule: 'checkout',
    isEnabled: true,
  }
  if (options) await schedulerService.register(registration, options)
  else await schedulerService.register(registration)
  return true
}
