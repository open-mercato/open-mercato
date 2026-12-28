import { notFound } from 'next/navigation'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { AccessDeniedMessage } from '@open-mercato/ui/backend/detail'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { authorizeApmServerPage } from '../../../lib/authorization'
import ApmDashboardClient from '../../../components/ApmDashboardClient'

export default async function PerformanceMonitoringPage() {
  const authResult = await authorizeApmServerPage()

  if (!authResult.ok) {
    if (authResult.reason === 'disabled') {
      notFound()
    }
    const { translate } = await resolveTranslations()
    return (
      <Page>
        <PageBody>
          <AccessDeniedMessage
            label={translate(
              'apm.errors.forbidden',
              'Installation superadmin privileges are required to view performance monitoring.',
            )}
          />
        </PageBody>
      </Page>
    )
  }

  return (
    <Page>
      <PageBody>
        <ApmDashboardClient />
      </PageBody>
    </Page>
  )
}
