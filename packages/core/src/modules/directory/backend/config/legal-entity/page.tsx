import { Page, PageBody, PageHeader } from '@open-mercato/ui/backend/Page'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { LegalEntityFormClient } from '../../../components/LegalEntityFormClient'

export default async function LegalEntitySettingsPage() {
  const { translate } = await resolveTranslations()
  return (
    <Page>
      <PageHeader
        title={translate('directory.legalEntity.title', 'Legal entity')}
        description={translate(
          'directory.legalEntity.description',
          'Configure the data-controller identity baked into published legal documents and shown on consent surfaces.',
        )}
      />
      <PageBody>
        <LegalEntityFormClient />
      </PageBody>
    </Page>
  )
}
