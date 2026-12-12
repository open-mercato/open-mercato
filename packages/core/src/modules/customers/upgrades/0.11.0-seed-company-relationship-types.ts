import { defineUpgradeAction } from '@open-mercato/shared/modules/upgrade-actions'

export default defineUpgradeAction({
  id: 'customers.seed-company-relationship-types',
  version: '0.11.0',
  messageKey: 'customers.config.upgradeActions.companyRelationshipTypes.message',
  ctaKey: 'customers.config.upgradeActions.companyRelationshipTypes.cta',
  successKey: 'customers.config.upgradeActions.companyRelationshipTypes.success',
  loadingKey: 'customers.config.upgradeActions.companyRelationshipTypes.loading',
  async run({ em, container, tenantId, organizationId, deferAfterCommit }) {
    const { prepareCompanyRelationshipTypeCacheInvalidation, seedCompanyRelationshipTypes } = await import('../lib/companyRelationshipTypes')
    const scope = { tenantId, organizationId }
    const result = await seedCompanyRelationshipTypes(em, container, scope)
    if (result === 'present' || !deferAfterCommit) return
    const invalidate = await prepareCompanyRelationshipTypeCacheInvalidation(container, scope)
    if (invalidate) deferAfterCommit(invalidate)
  },
})
