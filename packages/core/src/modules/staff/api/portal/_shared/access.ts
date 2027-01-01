import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer, type AppContainer } from '@open-mercato/shared/lib/di/container'
import { getRequestScopeContainer } from '@open-mercato/shared/lib/di/request-scope'
import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import { authorizeStaffPortalAccess, unauthorized } from '../../../lib/portalAccess'
import { PORTAL_SUPPORT_NOT_LINKED_CODE } from '../../../lib/support-ui/portalSupport'
import type { SupportPortalScope } from '../../../lib/support/portalTickets'

/** Reuse the dispatcher-owned scope. Public portal routes can arrive without one. */
export async function resolveStaffPortalAccess(request: Request, feature: string, unlinkedCode?: string) {
  if (hasEnabledModulesRegistry() && !isModuleEnabled('customer_accounts')) return unauthorized()
  const owned = getRequestScopeContainer() as AppContainer | null
  const container = owned ?? await createRequestContainer()
  return authorizeStaffPortalAccess(container, request, feature, unlinkedCode)
}

export async function resolveSupportPortalScope(
  req: Request,
  requiredFeature: string,
): Promise<SupportPortalScope | Response> {
  const access = await resolveStaffPortalAccess(req, requiredFeature, PORTAL_SUPPORT_NOT_LINKED_CODE)
  if (access instanceof Response) return access
  const { auth, customerId, container, requireFeatures } = access
  const hasFeature = async (feature: string): Promise<boolean> => {
    try {
      await requireFeatures([feature])
      return true
    } catch {
      return false
    }
  }
  return {
    auth,
    customerId,
    tenantId: auth.tenantId,
    organizationId: auth.orgId,
    container,
    em: container.resolve<EntityManager>('em'),
    hasFeature,
  }
}
