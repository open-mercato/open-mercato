import { stableScheduleUuidV5 } from '@open-mercato/shared/lib/retention/schedule'

export const TPAY_RECONCILIATION_QUEUE = 'gateway-tpay-status-poller'
export const TPAY_RECONCILIATION_INTERVAL = '5m'
export const TPAY_RECONCILIATION_LIMIT = 100
export const TPAY_SCHEDULE_SOURCE_MODULE = 'gateway_tpay'

export type TpayScheduleScope = {
  tenantId: string
  organizationId: string
}

export type TpayReconciliationScheduleRegistration = {
  id: string
  name: string
  description: string
  scopeType: 'organization'
  tenantId: string
  organizationId: string
  scheduleType: 'interval'
  scheduleValue: string
  timezone: string
  targetType: 'queue'
  targetQueue: string
  targetPayload: { limit: number }
  sourceType: 'module'
  sourceModule: string
  isEnabled: boolean
}

type SchedulerServiceLike = {
  register: (registration: TpayReconciliationScheduleRegistration) => Promise<void>
  exists?: (scheduleId: string) => Promise<boolean>
}

export type ScheduleContainer = {
  hasRegistration?: (name: string) => boolean
  resolve: <T = unknown>(name: string) => T
}

export { stableScheduleUuidV5 as stableScheduleUuid }

export function tpayReconciliationScheduleId(scope: TpayScheduleScope): string {
  return stableScheduleUuidV5(`gateway_tpay:status-poller:${scope.tenantId}:${scope.organizationId}`)
}

export function buildTpayReconciliationSchedule(
  scope: TpayScheduleScope,
  enabled: boolean,
): TpayReconciliationScheduleRegistration {
  return {
    id: tpayReconciliationScheduleId(scope),
    name: 'Tpay payment status reconciliation',
    description: 'Poll Tpay for the status of pending payments that did not receive a notification.',
    scopeType: 'organization',
    tenantId: scope.tenantId,
    organizationId: scope.organizationId,
    scheduleType: 'interval',
    scheduleValue: TPAY_RECONCILIATION_INTERVAL,
    timezone: 'UTC',
    targetType: 'queue',
    targetQueue: TPAY_RECONCILIATION_QUEUE,
    targetPayload: { limit: TPAY_RECONCILIATION_LIMIT },
    sourceType: 'module',
    sourceModule: TPAY_SCHEDULE_SOURCE_MODULE,
    isEnabled: enabled,
  }
}

function resolveSchedulerService(container: ScheduleContainer | undefined): SchedulerServiceLike | null {
  if (!container) return null
  if (typeof container.hasRegistration === 'function') {
    return container.hasRegistration('schedulerService')
      ? container.resolve<SchedulerServiceLike>('schedulerService')
      : null
  }
  try {
    return container.resolve<SchedulerServiceLike>('schedulerService') ?? null
  } catch {
    return null
  }
}

export async function syncTpayReconciliationSchedule(params: {
  container: ScheduleContainer | undefined
  scope: TpayScheduleScope
  enabled: boolean
  onlyIfMissing?: boolean
  onlyIfExists?: boolean
}): Promise<boolean> {
  const { container, scope, enabled, onlyIfMissing = false, onlyIfExists = false } = params
  const schedulerService = resolveSchedulerService(container)
  if (!schedulerService) return false
  if (onlyIfMissing && (await schedulerService.exists?.(tpayReconciliationScheduleId(scope)))) return false
  if (onlyIfExists && (await schedulerService.exists?.(tpayReconciliationScheduleId(scope))) !== true) return false
  await schedulerService.register(buildTpayReconciliationSchedule(scope, enabled))
  return true
}
