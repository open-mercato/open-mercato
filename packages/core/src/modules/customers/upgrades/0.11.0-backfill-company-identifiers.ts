import { defineUpgradeAction } from '@open-mercato/shared/modules/upgrade-actions'

export default defineUpgradeAction({
  id: 'customers.backfill-company-identifiers',
  version: '0.11.0',
  scope: 'organization',
  messageKey: 'customers.config.upgradeActions.companyIdentifiers.message',
  ctaKey: 'customers.config.upgradeActions.companyIdentifiers.cta',
  successKey: 'customers.config.upgradeActions.companyIdentifiers.success',
  loadingKey: 'customers.config.upgradeActions.companyIdentifiers.loading',
  async run(ctx) {
    const { backfillCompanyIdentifiers } = await import('../lib/backfillCompanyIdentifiers')
    await backfillCompanyIdentifiers(ctx)
  },
})
