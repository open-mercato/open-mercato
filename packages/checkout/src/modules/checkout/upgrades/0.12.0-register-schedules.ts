import { defineUpgradeAction } from '@open-mercato/shared/modules/upgrade-actions'

export default defineUpgradeAction({
  id: 'checkout.register-schedules',
  version: '0.12.0',
  messageKey: 'checkout.upgradeActions.sessionSchedules.message',
  ctaKey: 'checkout.upgradeActions.sessionSchedules.cta',
  successKey: 'checkout.upgradeActions.sessionSchedules.success',
  loadingKey: 'checkout.upgradeActions.sessionSchedules.loading',
  scope: 'organization',
  async run({ container, em, tenantId, organizationId, deferAfterCommit }) {
    const { ensureCheckoutSessionSchedules } = await import('../lib/scheduling')
    await ensureCheckoutSessionSchedules(container, { tenantId, organizationId }, { em, afterCommit: deferAfterCommit })
  },
})
