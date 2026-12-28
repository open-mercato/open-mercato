import {
  registerRetentionSchedule,
  type RetentionScheduleContainer,
  type RetentionScheduleTransactionOptions,
} from '@open-mercato/shared/lib/retention/schedule'

export function registerExtractionRecovery(
  container: RetentionScheduleContainer,
  transaction?: RetentionScheduleTransactionOptions,
) {
  // Reuse the shared idempotent system cron registration. It preserves any
  // administrator disable toggle and defers queue sync until upgrade commit.
  return registerRetentionSchedule(container, {
    moduleId: 'inbox_ops',
    name: 'Recover interrupted inbox extraction',
    queue: 'inbox-ops-recover-extraction',
    cron: '*/5 * * * *',
  }, transaction)
}
