import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { defineUpgradeAction } from '@open-mercato/shared/modules/upgrade-actions'

export default defineUpgradeAction({
  id: 'customers.seed-email-domain-hash-encryption-map',
  version: '0.11.0',
  messageKey: 'customers.config.upgradeActions.emailDomainHashEncryptionMap.message',
  ctaKey: 'customers.config.upgradeActions.emailDomainHashEncryptionMap.cta',
  successKey: 'customers.config.upgradeActions.emailDomainHashEncryptionMap.success',
  loadingKey: 'customers.config.upgradeActions.emailDomainHashEncryptionMap.loading',
  requiredModules: ['entities'],
  async run({ container, em, tenantId, organizationId, deferAfterCommit }) {
    const { reconcileLookupHashMaps } = await import('../lib/reconcileLookupHashMaps')
    const scopes = await reconcileLookupHashMaps(em, tenantId, organizationId)
    if (scopes.length === 0) return
    const invalidate = async () => {
      const service = container.resolve<Pick<TenantDataEncryptionService, 'invalidateMap'>>('tenantEncryptionService')
      for (const scope of scopes) {
        await service.invalidateMap(scope.entityId, scope.tenantId, scope.organizationId)
      }
    }
    if (deferAfterCommit) deferAfterCommit(invalidate)
    else await invalidate()
  },
})
