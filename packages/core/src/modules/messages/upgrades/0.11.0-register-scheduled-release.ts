import { defineUpgradeAction } from '@open-mercato/shared/modules/upgrade-actions'

export default defineUpgradeAction({
  id: 'messages.register-scheduled-release',
  version: '0.11.0',
  messageKey: 'messages.upgradeActions.scheduledRelease.message',
  ctaKey: 'messages.upgradeActions.scheduledRelease.cta',
  successKey: 'messages.upgradeActions.scheduledRelease.success',
  loadingKey: 'messages.upgradeActions.scheduledRelease.loading',
  requiredModules: ['scheduler'],
  async run({ container, em, tenantId, organizationId, deferAfterCommit }) {
    const { registerMessagesScheduledReleaseSchedule } = await import('../lib/scheduledSend')
    await registerMessagesScheduledReleaseSchedule(container, { tenantId, organizationId }, { em, afterCommit: deferAfterCommit })
  },
})
