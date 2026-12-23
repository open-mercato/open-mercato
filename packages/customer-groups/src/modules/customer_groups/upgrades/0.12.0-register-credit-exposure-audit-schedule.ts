import { defineUpgradeAction } from '@open-mercato/shared/modules/upgrade-actions'

export default defineUpgradeAction({
  id: 'customer_groups.register-credit-exposure-audit-schedule',
  version: '0.12.0',
  messageKey: 'customer_groups.upgradeActions.creditExposureAudit.message',
  ctaKey: 'customer_groups.upgradeActions.creditExposureAudit.cta',
  successKey: 'customer_groups.upgradeActions.creditExposureAudit.success',
  loadingKey: 'customer_groups.upgradeActions.creditExposureAudit.loading',
  requiredModules: ['scheduler'],
  scope: 'organization',
  async run({ container, em, tenantId, organizationId, deferAfterCommit }) {
    const { creditExposureAuditScheduleId, registerCreditExposureAuditSchedule } = await import('../lib/scheduling')
    if (!container.hasRegistration('schedulerService')) return
    const scheduler = container.resolve<{ exists: (scheduleId: string) => Promise<boolean> }>('schedulerService')
    if (await scheduler.exists(creditExposureAuditScheduleId(tenantId, organizationId))) return
    const options = deferAfterCommit ? { em, afterCommit: deferAfterCommit } : undefined
    await registerCreditExposureAuditSchedule(container, { tenantId, organizationId }, options)
  },
})
