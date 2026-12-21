import { defineUpgradeAction } from '@open-mercato/shared/modules/upgrade-actions'

export default defineUpgradeAction({
  id: 'customer_groups.register-approval-expiry-schedule',
  version: '0.12.0',
  messageKey: 'customer_groups.upgradeActions.approvalExpiry.message',
  ctaKey: 'customer_groups.upgradeActions.approvalExpiry.cta',
  successKey: 'customer_groups.upgradeActions.approvalExpiry.success',
  loadingKey: 'customer_groups.upgradeActions.approvalExpiry.loading',
  requiredModules: ['scheduler'],
  scope: 'tenant',
  async run({ container, em, tenantId, deferAfterCommit }) {
    const { expireApprovalsScheduleId, registerCustomerGroupsSchedules } = await import('../lib/scheduling')
    const scheduler = container.resolve<{ exists: (scheduleId: string) => Promise<boolean> }>('schedulerService')
    if (await scheduler.exists(expireApprovalsScheduleId(tenantId))) return
    const options = deferAfterCommit ? { em, afterCommit: deferAfterCommit } : undefined
    await registerCustomerGroupsSchedules(container, { tenantId }, options)
  },
})
