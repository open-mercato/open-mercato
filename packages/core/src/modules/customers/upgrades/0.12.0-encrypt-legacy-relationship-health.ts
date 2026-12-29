import type { EntityManager } from '@mikro-orm/postgresql'
import type { CacheStrategy } from '@open-mercato/cache'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import { defineUpgradeAction } from '@open-mercato/shared/modules/upgrade-actions'

type EventBusLike = {
  emitEvent: (event: string, payload: Record<string, unknown>, options?: Record<string, unknown>) => Promise<unknown>
}

export default defineUpgradeAction({
  id: 'customers.encrypt-legacy-relationship-health',
  version: '0.12.0',
  scope: 'tenant',
  requiredModules: ['entities'],
  messageKey: 'customers.config.upgradeActions.relationshipHealthEncryption.message',
  ctaKey: 'customers.config.upgradeActions.relationshipHealthEncryption.cta',
  successKey: 'customers.config.upgradeActions.relationshipHealthEncryption.success',
  loadingKey: 'customers.config.upgradeActions.relationshipHealthEncryption.loading',
  async run({ em, container, tenantId, deferAfterCommit }) {
    if (!deferAfterCommit) throw new Error('[internal] Legacy relationship health encryption needs a post-commit hook')
    const { encryptLegacyRelationshipHealth, prepareLegacyRelationshipHealthRefresh } = await import('../lib/relationshipHealthLegacyEncryption')
    const result = await encryptLegacyRelationshipHealth(em, tenantId)
    deferAfterCommit(prepareLegacyRelationshipHealthRefresh(result, {
      cache: tryResolve<CacheStrategy>(container, 'cache'),
      eventBus: tryResolve<EventBusLike>(container, 'eventBus'),
      em: tryResolve<EntityManager>(container, 'em'),
    }))
  },
})
