import { getStaffAuthForServerRender } from '@open-mercato/shared/lib/auth/server-render'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { getTelemetryRuntime } from '@open-mercato/shared/lib/telemetry/runtime'
import { authorizeFeatures } from '@open-mercato/shared/security/featurePolicy'
import { AccessDeniedMessage } from '@open-mercato/ui/backend/detail'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { BrandingEditor } from '../../components/BrandingEditor'

type RbacServiceLike = {
  loadAcl: (
    userId: string,
    scope: { tenantId: string | null; organizationId: string | null },
  ) => Promise<{ features: string[]; isSuperAdmin: boolean }>
}

export default async function BrandingSettingsPage() {
  const container = await createRequestContainer()
  const auth = await getStaffAuthForServerRender(container)
  const { translate } = await resolveTranslations()

  if (!auth?.sub || !auth.tenantId) {
    return (
      <Page>
        <PageBody>
          <AccessDeniedMessage
            label={translate(
              'branding_profiles.errors.forbidden',
              'Forbidden',
            )}
          />
        </PageBody>
      </Page>
    )
  }

  let canView = false
  let canManage = false
  try {
    const rbacService = container.resolve('rbacService') as RbacServiceLike
    const acl = await rbacService.loadAcl(auth.sub, {
      tenantId: auth.tenantId,
      organizationId: auth.orgId ?? null,
    })
    const policy = { grantedFeatures: acl.features, unrestricted: acl.isSuperAdmin }
    canView = authorizeFeatures(['branding_profiles.view'], policy)
    canManage = authorizeFeatures(['branding_profiles.manage'], policy)
  } catch (error) {
    try {
      getTelemetryRuntime()?.reportError(error, {
        module: 'branding_profiles',
        code: 'branding_profiles.page_acl_failed',
      })
    } catch {
      // Non-fatal telemetry failure
    }
    canView = false
    canManage = false
  }

  if (!canView) {
    return (
      <Page>
        <PageBody>
          <AccessDeniedMessage
            label={translate(
              'branding_profiles.errors.forbidden',
              'Forbidden',
            )}
          />
        </PageBody>
      </Page>
    )
  }

  return (
    <Page>
      <PageBody>
        <BrandingEditor canManage={canManage} />
      </PageBody>
    </Page>
  )
}
