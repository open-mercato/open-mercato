import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getCustomerAuthFromCookies } from '@open-mercato/core/modules/customer_accounts/lib/customerAuthServer'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getRequestScopeContainer } from '@open-mercato/shared/lib/di/request-scope'
import type { PrivacyRequestService } from '../../../../lib/requestService'
import { serializePortalReceipt, type PrivacyPortalReceiptView } from '../../../../lib/serialize'
import { PortalPrivacyRequestClient } from './components/PortalPrivacyRequestClient'

type PortalPageProps = {
  params: Promise<{ orgSlug: string }> | { orgSlug: string }
}

export default async function PortalPrivacyRequestsPage(props: PortalPageProps) {
  const { orgSlug } = await props.params
  const customerAuth = hasEnabledModulesRegistry() && !isModuleEnabled('customer_accounts')
    ? null
    : await getCustomerAuthFromCookies()

  let initialReceipt: PrivacyPortalReceiptView | null = null
  let organizationName = orgSlug
  let privacyContactEmail: string | null = null

  if (customerAuth?.sub && customerAuth.tenantId && customerAuth.orgId) {
    const container = (getRequestScopeContainer() ?? (await createRequestContainer())) as AwilixContainer
    const service = container.resolve('privacyRequestService') as PrivacyRequestService
    const em = container.resolve('em') as EntityManager

    const [requests, org] = await Promise.all([
      service.listPortalRequests({
        tenantId: customerAuth.tenantId,
        organizationId: customerAuth.orgId,
        customerUserId: customerAuth.sub,
      }),
      em.fork().findOne(Organization, { id: customerAuth.orgId, deletedAt: null }),
    ])
    if (requests.length > 0) {
      initialReceipt = serializePortalReceipt(requests[0])
    }
    if (org) {
      organizationName = String(org.name || orgSlug)
      const orgRecord = org as unknown as Record<string, unknown>
      if (typeof orgRecord.contactEmail === 'string' && orgRecord.contactEmail.trim()) {
        privacyContactEmail = orgRecord.contactEmail.trim()
      }
    }
  }

  return (
    <PortalPrivacyRequestClient
      orgSlug={orgSlug}
      organizationName={organizationName}
      privacyContactEmail={privacyContactEmail}
      initialReceipt={initialReceipt}
    />
  )
}
