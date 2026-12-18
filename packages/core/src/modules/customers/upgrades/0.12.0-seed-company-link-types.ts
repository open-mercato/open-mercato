import { defineUpgradeAction } from '@open-mercato/shared/modules/upgrade-actions'

export default defineUpgradeAction({
  id: 'customers.seed-company-link-types',
  version: '0.12.0',
  messageKey: 'customers.config.upgradeActions.companyLinkTypes.message',
  ctaKey: 'customers.config.upgradeActions.companyLinkTypes.cta',
  successKey: 'customers.config.upgradeActions.companyLinkTypes.success',
  loadingKey: 'customers.config.upgradeActions.companyLinkTypes.loading',
  async run({ em, tenantId, organizationId }) {
    const { seedDefaultCompanyLinkTypes } = await import('../lib/companyLinks')
    await seedDefaultCompanyLinkTypes(em, { tenantId, organizationId })
  },
})
