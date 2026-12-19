import { defineUpgradeAction } from '@open-mercato/shared/modules/upgrade-actions'

export default defineUpgradeAction({
  id: 'assisted_selling.register-schedules',
  version: '0.12.0',
  messageKey: 'assisted_selling.upgradeActions.schedules.message',
  ctaKey: 'assisted_selling.upgradeActions.schedules.cta',
  successKey: 'assisted_selling.upgradeActions.schedules.success',
  loadingKey: 'assisted_selling.upgradeActions.schedules.loading',
  requiredModules: ['scheduler'],
  scope: 'organization',
  async run({ container, em, tenantId, organizationId, deferAfterCommit }) {
    const { registerAssistedSellingSchedules } = await import('../lib/scheduling')
    const options = deferAfterCommit ? { em, afterCommit: deferAfterCommit } : undefined
    const registered = await registerAssistedSellingSchedules(container, { tenantId, organizationId }, options)
    if (!registered) throw new Error('[internal] [assisted_selling] schedulerService is not registered; no schedules were registered')
  },
})
