import type { AwilixContainer } from 'awilix'
import { notFound } from 'next/navigation'
import { getAuthFromCookies } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getRequestScopeContainer } from '@open-mercato/shared/lib/di/request-scope'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import type { DataExitSubjectActor } from '../../../../../../../lib/data-exit-subject-contract'
import { resolveScopedOrganizations, type RbacLike } from '../../../../../lib/access'
import { PrivacyRequestError } from '../../../../../lib/errors'
import type { PrivacyRequestService } from '../../../../../lib/requestService'
import { PrivacyRequestDetailClient } from './components/PrivacyRequestDetailClient'

type PageProps = {
  params: Promise<{ id: string }> | { id: string }
}

export default async function PrivacyRequestDetailPage(props: PageProps) {
  const { id } = await props.params
  const auth = await getAuthFromCookies()
  if (!auth?.sub) return notFound()

  const container = (getRequestScopeContainer() ?? (await createRequestContainer())) as AwilixContainer
  const rbac = container.resolve('rbacService') as RbacLike
  const acl = await rbac.loadAcl(auth.sub, {
    tenantId: auth.tenantId ?? null,
    organizationId: auth.orgId ?? null,
  })
  const isSuperAdmin = acl.isSuperAdmin && !auth.isApiKey
  const allowedOrganizationIds = await resolveScopedOrganizations(
    container,
    rbac,
    auth.sub,
    auth.tenantId ?? null,
    acl.organizations,
    ['privacy.requests.view'],
    isSuperAdmin,
  )
  const actor: DataExitSubjectActor = {
    userId: auth.sub,
    tenantId: auth.tenantId ?? null,
    organizationId: auth.orgId ?? null,
    isSuperAdmin,
    features: acl.features,
    allowedOrganizationIds,
    isApiKey: Boolean(auth.isApiKey),
  }

  const service = container.resolve('privacyRequestService') as PrivacyRequestService
  let detail
  try {
    detail = await service.getStaffRequestDetail(actor, id)
  } catch (error) {
    if (error instanceof PrivacyRequestError && (error.code === 'not_found' || error.code === 'scope_forbidden')) {
      return notFound()
    }
    throw error
  }
  const capabilities = await service.getDataExitCapabilities({
    tenantId: detail.tenantId,
    organizationId: detail.organizationId,
  })

  return (
    <PrivacyRequestDetailClient
      initialDetail={detail}
      capabilities={capabilities}
      permissions={{
        canReview: authorizeFeatures(['privacy.requests.review'], { grantedFeatures: acl.features, unrestricted: isSuperAdmin }),
        canViewEvidence: authorizeFeatures(['privacy.requests.evidence.view'], { grantedFeatures: acl.features, unrestricted: isSuperAdmin }),
        canExecute: authorizeFeatures(['privacy.requests.execute'], { grantedFeatures: acl.features, unrestricted: isSuperAdmin }),
      }}
    />
  )
}
