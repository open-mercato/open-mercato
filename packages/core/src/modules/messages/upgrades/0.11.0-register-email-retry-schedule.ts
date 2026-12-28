import { defineUpgradeAction } from '@open-mercato/shared/modules/upgrade-actions'

export default defineUpgradeAction({
  id: 'messages.register-email-retry-schedule',
  version: '0.11.0',
  messageKey: 'messages.upgradeActions.emailRetrySchedule.message',
  ctaKey: 'messages.upgradeActions.emailRetrySchedule.cta',
  successKey: 'messages.upgradeActions.emailRetrySchedule.success',
  loadingKey: 'messages.upgradeActions.emailRetrySchedule.loading',
  async run({ container, em, tenantId, organizationId, deferAfterCommit }) {
    const { registerMessagesEmailRetrySchedule } = await import('../lib/emailRetrySchedule')
    await registerMessagesEmailRetrySchedule(container, { tenantId, organizationId }, { em, afterCommit: deferAfterCommit })
  },
})
