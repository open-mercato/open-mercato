import { notFound } from 'next/navigation'
import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { AccessDeniedMessage } from '@open-mercato/ui/backend/detail'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { authorizeBackupsServerPage } from '../../../lib/authorization'
import { BackupsPageClient } from '../../../components/BackupsPageClient'

export default async function BackupsSettingsPage() {
  const authResult = await authorizeBackupsServerPage()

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
              'backups.errors.forbidden',
              'You do not have permission to access instance backups.',
            )}
          />
        </PageBody>
      </Page>
    )
  }

  return (
    <Page>
      <PageBody>
        <BackupsPageClient initialPermissions={authResult.permissions} />
      </PageBody>
    </Page>
  )
}
