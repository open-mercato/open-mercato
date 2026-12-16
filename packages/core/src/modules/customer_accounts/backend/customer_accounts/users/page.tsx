import { cookies, headers } from 'next/headers'
import { getAuthFromCookies } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { resolvePortalRequestOrigin } from '../../../lib/portalUrl'
import { resolveCurrentOrgPortalSlug } from '../../../lib/portalOrgSlug'
import { PortalUsersPageClient } from './PortalUsersPageClient'

export default async function CustomerAccountsPage() {
  const portalOrigin = resolvePortalRequestOrigin(await headers())
  const portalOrgSlug = await resolveCurrentOrgPortalSlug()
  const auth = await getAuthFromCookies().catch(() => null)
  let activeOrganizationId: string | null = null
  if (auth) {
    const container = await createRequestContainer()
    activeOrganizationId = await resolveAuthorizedOrganizationIdForRequest({
      container,
      auth,
      request: { cookies: await cookies() },
    }).catch(() => null)
  }
  return (
    <Page>
      <PageBody className="space-y-4">
        <PortalUsersPageClient
          portalOrigin={portalOrigin}
          portalOrgSlug={portalOrgSlug}
          activeOrganizationId={activeOrganizationId}
        />
      </PageBody>
    </Page>
  )
}
