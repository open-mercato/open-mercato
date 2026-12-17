import { NextResponse } from 'next/server'
import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer, type AppContainer } from '@open-mercato/shared/lib/di/container'
import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import type { CustomerAuthContext } from '@open-mercato/core/modules/customer_accounts/lib/customerAuth'
import type { CustomerRbacService } from '@open-mercato/core/modules/customer_accounts/services/customerRbacService'
import type { CustomerPurchaseApprovalService } from '../services/customerPurchaseApprovalService'
import { PORTAL_APPROVAL_DECIDE_FEATURE } from './approvalPortalAudience'
import type { PortalApprovalPrincipal } from './portalApprovalAccess'

type Translate = (key: string, fallback?: string) => string

export const PORTAL_APPROVAL_VIEW_FEATURE = 'customer_groups.portal.approvals.view'

export type PortalApprovalFeature = typeof PORTAL_APPROVAL_VIEW_FEATURE | typeof PORTAL_APPROVAL_DECIDE_FEATURE

export type PortalApprovalContext = {
  auth: CustomerAuthContext
  principal: PortalApprovalPrincipal
  em: EntityManager
  approvalService: CustomerPurchaseApprovalService
  container: AppContainer
}

// Portal API routes declare `requireAuth: false` and authenticate here (spec §9 "Portal
// routes"). Identity, tenant, organization and company come only from the customer session,
// which `getCustomerAuthFromRequest` re-derives from the database. `customer_accounts` is an
// optional dependency of this module: without it there is no customer session, so `401`.
export async function resolvePortalApprovalContext(
  req: Request,
  requiredFeature: PortalApprovalFeature,
  translate: Translate,
): Promise<PortalApprovalContext | Response> {
  const unauthorized = () =>
    NextResponse.json({ error: translate('customer_groups.errors.unauthorized', 'Unauthorized') }, { status: 401 })
  if (hasEnabledModulesRegistry() && !isModuleEnabled('customer_accounts')) return unauthorized()
  const { getCustomerAuthFromRequest } = await import('@open-mercato/core/modules/customer_accounts/lib/customerAuth')
  const auth = await getCustomerAuthFromRequest(req)
  if (!auth) return unauthorized()

  const container = await createRequestContainer()
  const rbac = container.resolve('customerRbacService') as CustomerRbacService
  const scope = { tenantId: auth.tenantId, organizationId: auth.orgId }
  if (!(await rbac.userHasAllFeatures(auth.sub, [requiredFeature], scope))) {
    return NextResponse.json(
      {
        error: translate(
          'customer_groups.errors.approvalAccessForbidden',
          'You do not have permission for this purchase-approval action.',
        ),
      },
      { status: 403 },
    )
  }
  if (!auth.customerEntityId) {
    return NextResponse.json(
      { error: translate('customer_groups.errors.noCompanyAssociation', 'Your account is not linked to a company.') },
      { status: 403 },
    )
  }

  const canDecide =
    requiredFeature === PORTAL_APPROVAL_DECIDE_FEATURE ||
    (await rbac.userHasAllFeatures(auth.sub, [PORTAL_APPROVAL_DECIDE_FEATURE], scope))
  const em = (container.resolve('em') as EntityManager).fork()
  const approvalService = container.resolve('customerPurchaseApprovalService') as CustomerPurchaseApprovalService

  return {
    auth,
    principal: {
      tenantId: auth.tenantId,
      organizationId: auth.orgId,
      customerEntityId: auth.customerEntityId,
      customerUserId: auth.sub,
      canDecide,
    },
    em,
    approvalService,
    container,
  }
}
