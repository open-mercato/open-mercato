import { createLogger } from '@open-mercato/shared/lib/logger'
import {
  registerDeclaredRetentionSchedules,
  type RegisterDeclaredRetentionSchedulesOptions,
  type RegisterDeclaredRetentionSchedulesResult,
  type RetentionScheduleContainer,
} from '@open-mercato/shared/lib/retention/schedule'

const logger = createLogger('configs').child({ component: 'retention-schedules' })

export type RegisterCoreRetentionSchedulesOptions = RegisterDeclaredRetentionSchedulesOptions
export type RegisterCoreRetentionSchedulesResult = RegisterDeclaredRetentionSchedulesResult

export async function registerCoreRetentionSchedules(
  container: RetentionScheduleContainer | null | undefined,
  options?: RegisterCoreRetentionSchedulesOptions,
): Promise<RegisterCoreRetentionSchedulesResult> {
  const summary = await registerDeclaredRetentionSchedules(container, options)
  logger.info('Operational retention schedule registration finished', {
    registeredCount: summary.registered.length,
    registeredKeys: summary.registered.map((item) => item.key),
    skippedModules: summary.skippedModules,
    unavailableCount: summary.unavailable.length,
  })
  return summary
}
