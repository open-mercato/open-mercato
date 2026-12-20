import type { CacheStrategy } from '@open-mercato/cache'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { defineUpgradeAction } from '@open-mercato/shared/modules/upgrade-actions'

export default defineUpgradeAction({
  id: 'customers.seed-deal-types',
  version: '0.11.0',
  messageKey: 'customers.config.upgradeActions.dealTypes.message',
  ctaKey: 'customers.config.upgradeActions.dealTypes.cta',
  successKey: 'customers.config.upgradeActions.dealTypes.success',
  loadingKey: 'customers.config.upgradeActions.dealTypes.loading',
  async run({ em, container, tenantId, organizationId, deferAfterCommit }) {
    const { prepareDealTypeCacheInvalidation, seedDealTypes } = await import('../lib/dealTypes')
    const scope = { tenantId, organizationId }
    const { outcome } = await seedDealTypes(em, scope)
    if (deferAfterCommit && (outcome === 'seeded' || outcome === 'adopted')) {
      const cache = tryResolve<CacheStrategy>(container, 'cache')
      if (cache) deferAfterCommit(prepareDealTypeCacheInvalidation({ ...scope, cache }))
    }
  },
})
