import { cookies, headers } from 'next/headers'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { resolveFeatureCheckContext } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { getStaffAuthForServerRender } from '@open-mercato/shared/lib/auth/server-render'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { resolvePortalRequestOrigin } from '../../../../lib/portalUrl'
import { PortalUserDetailPageClient } from './PortalUserDetailPageClient'

export default async function CustomerUserDetailPage({ params }: { params?: { id?: string } }) {
  const portalOrigin = resolvePortalRequestOrigin(await headers())
  const auth = await getStaffAuthForServerRender()
  let canManage = false
  if (auth) {
    const container = await createRequestContainer()
    const requiredFeatures = ['customer_accounts.manage']
    const { organizationId, scope, allowedOrganizationIds, outsideScope } = await resolveFeatureCheckContext({
      container,
      auth,
      request: { cookies: await cookies(), method: 'GET' },
      requiredFeatures,
    })
    const rbac = container.resolve<RbacService>('rbacService')
    canManage = !outsideScope
      && !scope.selectionRejected
      && allowedOrganizationIds?.length !== 0
      && await rbac.userHasAllFeatures(auth.sub, requiredFeatures, {
        tenantId: scope.tenantId ?? auth.tenantId ?? null,
        organizationId,
      })
  }
  return (
    <Page>
      <PageBody className="space-y-6">
        <PortalUserDetailPageClient key={String(canManage)} params={params} portalOrigin={portalOrigin} canManage={canManage} />
      </PageBody>
    </Page>
  )
}
