import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import type { AwilixContainer } from 'awilix'
import type { EntityManager } from '@mikro-orm/postgresql'
import { getCustomerAuthFromCookies } from '@open-mercato/core/modules/customer_accounts/lib/customerAuthServer'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getRequestScopeContainer } from '@open-mercato/shared/lib/di/request-scope'
import { tryResolve } from '@open-mercato/shared/lib/di/tryResolve'
import type { PrivacyRequestService } from '../../../../lib/requestService'
import { serializePortalReceipt, type PrivacyPortalReceiptView } from '../../../../lib/serialize'
import { sanitizePrivacyContactUrl } from '../../../../lib/uiHelpers'
import { PortalPrivacyRequestClient } from './components/PortalPrivacyRequestClient'

type PortalPageProps = {
  params: Promise<{ orgSlug: string }> | { orgSlug: string }
}

type ModuleConfigLike = {
  getValue<T = unknown>(moduleId: string, name: string, options?: { defaultValue?: T | null; scope?: { tenantId?: string | null } }): Promise<T | null>
}

export default async function PortalPrivacyRequestsPage(props: PortalPageProps) {
  const { orgSlug } = await props.params
  const customerAuth = hasEnabledModulesRegistry() && !isModuleEnabled('customer_accounts')
    ? null
    : await getCustomerAuthFromCookies()

  let initialReceipt: PrivacyPortalReceiptView | null = null
  let previousReceipts: PrivacyPortalReceiptView[] = []
  let organizationName = orgSlug
  let privacyContactEmail: string | null = process.env.OM_PRIVACY_CONTACT_EMAIL?.trim() || null
  let privacyContactUrl: string | null = '/privacy'

  if (customerAuth?.sub && customerAuth.tenantId && customerAuth.orgId) {
    const container = (getRequestScopeContainer() ?? (await createRequestContainer())) as AwilixContainer
    const service = container.resolve('privacyRequestService') as PrivacyRequestService
    const em = container.resolve('em') as EntityManager
    const configService = tryResolve<ModuleConfigLike>(container, 'moduleConfigService')

    const [requests, org, configuredEmail, configuredUrl] = await Promise.all([
      service.listPortalRequests({
        tenantId: customerAuth.tenantId,
        organizationId: customerAuth.orgId,
        customerUserId: customerAuth.sub,
      }),
      em.fork().findOne(Organization, { id: customerAuth.orgId, deletedAt: null }),
      configService
        ? configService.getValue<string>('privacy', 'contact_email', { defaultValue: null, scope: { tenantId: customerAuth.tenantId } }).catch(() => null)
        : Promise.resolve(null),
      configService
        ? configService.getValue<string>('privacy', 'contact_url', { defaultValue: null, scope: { tenantId: customerAuth.tenantId } }).catch(() => null)
        : Promise.resolve(null),
    ])

    const openRequest = requests.find((row) => row.state !== 'closed') ?? null
    if (openRequest) {
      initialReceipt = serializePortalReceipt(openRequest)
    }
    previousReceipts = requests
      .filter((row) => row.state === 'closed')
      .slice(0, 5)
      .map(serializePortalReceipt)

    if (org?.name) {
      organizationName = String(org.name)
    }
    if (typeof configuredEmail === 'string' && configuredEmail.trim()) {
      privacyContactEmail = configuredEmail.trim()
    }
    if (typeof configuredUrl === 'string' && configuredUrl.trim()) {
      privacyContactUrl = sanitizePrivacyContactUrl(configuredUrl, '/privacy')
    }
  }

  return (
    <PortalPrivacyRequestClient
      orgSlug={orgSlug}
      organizationName={organizationName}
      privacyContactEmail={privacyContactEmail}
      privacyContactUrl={privacyContactUrl}
      initialReceipt={initialReceipt}
      previousReceipts={previousReceipts}
    />
  )
}
