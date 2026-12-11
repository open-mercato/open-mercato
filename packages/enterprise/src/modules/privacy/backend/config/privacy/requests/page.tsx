import type { AwilixContainer } from 'awilix'
import { getAuthFromCookies } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getRequestScopeContainer } from '@open-mercato/shared/lib/di/request-scope'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import type { DataExitSubjectActor, DataExitSubjectCapabilities } from '../../../../../../lib/data-exit-subject-contract'
import type { RbacLike } from '../../../../lib/access'
import type { PrivacyRequestService } from '../../../../lib/requestService'
import type { PrivacyRequestListRow } from '../../../../lib/serialize'
import { PrivacyRequestInboxClient } from './components/PrivacyRequestInboxClient'

const DEFAULT_PAGE_SIZE = 20

export default async function PrivacyRequestsInboxPage() {
  const auth = await getAuthFromCookies()
  let initialItems: PrivacyRequestListRow[] = []
  let initialTotal = 0
  let canIntake = false
  let capabilities: DataExitSubjectCapabilities = {
    available: false,
    actions: { export: false, anonymize: false, hard_delete: false },
    requireTwoPersonErasureApproval: false,
  }
  let scopeLabel: 'tenant' | 'organization' = 'organization'

  if (auth?.sub) {
    const container = (getRequestScopeContainer() ?? (await createRequestContainer())) as AwilixContainer
    const rbac = container.resolve('rbacService') as RbacLike
    const acl = await rbac.loadAcl(auth.sub, {
      tenantId: auth.tenantId ?? null,
      organizationId: auth.orgId ?? null,
    })
    const isSuperAdmin = acl.isSuperAdmin && !auth.isApiKey
    const actor: DataExitSubjectActor = {
      userId: auth.sub,
      tenantId: auth.tenantId ?? null,
      organizationId: auth.orgId ?? null,
      isSuperAdmin,
      features: acl.features,
      allowedOrganizationIds: isSuperAdmin ? null : acl.organizations,
      isApiKey: Boolean(auth.isApiKey),
    }
    canIntake = authorizeFeatures(['privacy.requests.intake'], { grantedFeatures: acl.features, unrestricted: isSuperAdmin })
    scopeLabel = auth.orgId ? 'organization' : 'tenant'

    const service = container.resolve('privacyRequestService') as PrivacyRequestService
    const [list, caps] = await Promise.all([
      service.listStaffRequests({ actor, page: 1, pageSize: DEFAULT_PAGE_SIZE }),
      service.getDataExitCapabilities({
        tenantId: auth.tenantId ?? '',
        organizationId: auth.orgId ?? null,
      }),
    ])
    initialItems = list.items
    initialTotal = list.total
    capabilities = caps
  }

  return (
    <PrivacyRequestInboxClient
      initialItems={initialItems}
      initialTotal={initialTotal}
      pageSize={DEFAULT_PAGE_SIZE}
      canIntake={canIntake}
      capabilities={capabilities}
      scopeLabel={scopeLabel}
    />
  )
}
