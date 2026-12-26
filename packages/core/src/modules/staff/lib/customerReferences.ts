import type { EntityManager } from '@mikro-orm/postgresql'
import { tryResolve, type SoftResolver } from '@open-mercato/shared/lib/di/tryResolve'
import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import {
  customerDisplayReferencesKey,
  type CustomerDisplayQuery,
  type CustomerDisplayReference,
  type CustomerDisplayReferences,
} from '@open-mercato/core/helpers/customerReferences'

export async function readCustomerReferences(
  container: SoftResolver | undefined,
  em: EntityManager,
  scope: { tenantId: string; organizationId: string },
  query: CustomerDisplayQuery,
): Promise<CustomerDisplayReference[]> {
  if (!container || (hasEnabledModulesRegistry() && !isModuleEnabled('customers'))) return []
  const read = tryResolve<CustomerDisplayReferences>(container, customerDisplayReferencesKey)
  if (!read) return []
  return read(em, { tenantId: scope.tenantId, organizationId: scope.organizationId }, query)
}
