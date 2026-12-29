import type { CacheStrategy } from '@open-mercato/cache'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { defineUpgradeAction } from '@open-mercato/shared/modules/upgrade-actions'

export default defineUpgradeAction({
  id: 'customers.seed-relationship-health',
  version: '0.12.0',
  messageKey: 'customers.config.upgradeActions.relationshipHealth.message',
  ctaKey: 'customers.config.upgradeActions.relationshipHealth.cta',
  successKey: 'customers.config.upgradeActions.relationshipHealth.success',
  loadingKey: 'customers.config.upgradeActions.relationshipHealth.loading',
  async run({ em, container, tenantId, organizationId, deferAfterCommit }) {
    const { prepareRelationshipHealthCacheInvalidation, seedRelationshipHealth } = await import('../lib/relationshipHealthSeed')
    const scope = { tenantId, organizationId }
    const { outcome } = await seedRelationshipHealth(em, scope)
    if (deferAfterCommit && (outcome === 'seeded' || outcome === 'adopted')) {
      const cache = tryResolve<CacheStrategy>(container, 'cache')
      if (cache) deferAfterCommit(prepareRelationshipHealthCacheInvalidation({ ...scope, cache }))
    }
  },
})
