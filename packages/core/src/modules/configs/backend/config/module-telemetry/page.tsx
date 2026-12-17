import type { EntityManager } from '@mikro-orm/postgresql'
import { isLiveInstallationSuperAdmin } from '@open-mercato/core/modules/auth/lib/installationSuperAdmin'
import { getAuthFromCookies } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { AccessDeniedMessage } from '@open-mercato/ui/backend/detail'
import ModuleTelemetryPanel from '../../../components/ModuleTelemetryPanel'

export default async function ModuleTelemetryPage() {
  const auth = await getAuthFromCookies()
  let allowed = false
  if (auth?.sub) {
    const container = await createRequestContainer()
    const em = container.resolve<EntityManager>('em')
    allowed = await isLiveInstallationSuperAdmin(em, auth)
  }

  if (!allowed) {
    const { translate } = await resolveTranslations()
    return (
      <Page>
        <PageBody>
          <AccessDeniedMessage
            label={translate(
              'configs.moduleTelemetry.forbidden',
              'Installation superadmin privileges are required to view module telemetry.',
            )}
          />
        </PageBody>
      </Page>
    )
  }

  return (
    <Page>
      <PageBody>
        <ModuleTelemetryPanel />
      </PageBody>
    </Page>
  )
}
