import type { RetentionScheduleContainer } from '@open-mercato/shared/lib/retention/schedule'
import { defineUpgradeAction } from '@open-mercato/shared/modules/upgrade-actions'

export default defineUpgradeAction({
  id: 'configs.register-retention-schedules',
  version: '0.11.0',
  messageKey: 'configs.upgrades.retentionSchedules.message',
  ctaKey: 'configs.upgrades.retentionSchedules.cta',
  successKey: 'configs.upgrades.retentionSchedules.success',
  loadingKey: 'configs.upgrades.retentionSchedules.loading',
  scope: 'tenant',
  async run({ container, em, deferAfterCommit }) {
    const { registerCoreRetentionSchedules } = await import('../lib/retention-schedules')
    const txOptions = em && deferAfterCommit
      ? { em, afterCommit: deferAfterCommit }
      : undefined
    await registerCoreRetentionSchedules(
      container as unknown as RetentionScheduleContainer,
      txOptions,
    )
  },
})
