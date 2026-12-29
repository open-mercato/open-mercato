import { defineUpgradeAction } from '@open-mercato/shared/modules/upgrade-actions'

export default defineUpgradeAction({
  id: 'customers.seed-staff-role-types',
  version: '0.12.0',
  messageKey: 'customers.config.upgradeActions.staffRoleTypes.message',
  ctaKey: 'customers.config.upgradeActions.staffRoleTypes.cta',
  successKey: 'customers.config.upgradeActions.staffRoleTypes.success',
  loadingKey: 'customers.config.upgradeActions.staffRoleTypes.loading',
  async run({ em, tenantId, organizationId }) {
    const { seedStaffRoleTypes } = await import('../lib/staffRoleTypeSeed')
    await seedStaffRoleTypes(em, { tenantId, organizationId })
  },
})
