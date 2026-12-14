import type { EntityManager, EntityName } from '@mikro-orm/core'
import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'

export function isSalesModuleAvailable(em: EntityManager, salesEntity: EntityName<object>): boolean {
  if (hasEnabledModulesRegistry()) return isModuleEnabled('sales')
  return em.getMetadata().has(salesEntity)
}
