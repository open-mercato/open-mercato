import { notFound } from 'next/navigation'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { AccessDeniedMessage } from '@open-mercato/ui/backend/detail'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { authorizeDatabaseUsageServerPage } from '../../../lib/authorization'
import DatabaseUsageClient from '../../../components/DatabaseUsageClient'

export default async function DatabaseUsagePage() {
  const authResult = await authorizeDatabaseUsageServerPage()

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
              'database_usage.errors.forbidden',
              'Installation superadmin privileges are required to view database usage.',
            )}
          />
        </PageBody>
      </Page>
    )
  }

  return (
    <Page>
      <PageBody>
        <DatabaseUsageClient />
      </PageBody>
    </Page>
  )
}
