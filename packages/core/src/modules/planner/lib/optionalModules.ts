import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import { getEntityIds } from '@open-mercato/shared/lib/encryption/entityIds'

export function isDictionariesModuleEnabled(): boolean {
  if (hasEnabledModulesRegistry() && !isModuleEnabled('dictionaries')) return false
  return Boolean(getEntityIds(false).dictionaries?.dictionary)
}
