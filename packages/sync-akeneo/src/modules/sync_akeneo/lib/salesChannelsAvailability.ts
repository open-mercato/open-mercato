import type { EntityManager } from '@mikro-orm/postgresql'
import { SalesChannel } from '@open-mercato/core/modules/sales/data/entities'
import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'

export function areSalesChannelsAvailable(em: EntityManager): boolean {
  if (hasEnabledModulesRegistry()) return isModuleEnabled('sales')
  return em.getMetadata().has(SalesChannel)
}
