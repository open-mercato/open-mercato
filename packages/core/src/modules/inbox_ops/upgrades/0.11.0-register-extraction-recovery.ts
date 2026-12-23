import { defineUpgradeAction } from '@open-mercato/shared/modules/upgrade-actions'

export default defineUpgradeAction({
  id: 'inbox_ops.register-extraction-recovery',
  version: '0.11.0',
  messageKey: 'inbox_ops.upgrades.recovery.message',
  ctaKey: 'inbox_ops.upgrades.recovery.cta',
  successKey: 'inbox_ops.upgrades.recovery.success',
  scope: 'tenant',
  requiredModules: ['scheduler'],
  async run({ container, em, deferAfterCommit }) {
    const { registerExtractionRecovery } = await import('../lib/extractionRecoverySchedule')
    const result = await registerExtractionRecovery(container, deferAfterCommit
      ? { em, afterCommit: deferAfterCommit }
      : undefined)
    if (!result.registered) throw new Error('[internal] Inbox recovery scheduler unavailable')
  },
})
