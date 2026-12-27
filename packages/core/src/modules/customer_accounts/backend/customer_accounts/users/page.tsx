import { cookies, headers } from 'next/headers'
import type { AwilixContainer } from 'awilix'
import { getStaffAuthForServerRender } from '@open-mercato/shared/lib/auth/server-render'
import { isCrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { getRequestScopeContainer } from '@open-mercato/shared/lib/di/request-scope'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { resolveAuthorizedOrganizationIdForRequest } from '@open-mercato/core/modules/directory/utils/organizationScope'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { resolvePortalRequestOrigin } from '../../../lib/portalUrl'
import { resolveCurrentOrgPortalSlug } from '../../../lib/portalOrgSlug'
import { PortalUsersPageClient } from './PortalUsersPageClient'

export default async function CustomerAccountsPage() {
  const portalOrigin = resolvePortalRequestOrigin(await headers())
  const portalOrgSlug = await resolveCurrentOrgPortalSlug()
  const auth = await getStaffAuthForServerRender()
  let activeOrganizationId: string | null = null
  if (auth) {
    try {
      const container = (getRequestScopeContainer() ?? await createRequestContainer()) as AwilixContainer
      activeOrganizationId = await resolveAuthorizedOrganizationIdForRequest({
        container,
        auth,
        request: { cookies: await cookies() },
      })
    } catch (error) {
      if (!isCrudHttpError(error)) {
        getTelemetryRuntime()?.reportError(error, {
          module: 'customer_accounts',
          code: 'customer_accounts.users_page_org_scope_failed',
        })
      }
      activeOrganizationId = null
    }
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
