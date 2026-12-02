import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { Page, PageBody, PageHeader } from '@open-mercato/ui/backend/Page'
import { ModulesTable } from '../../../components/ModulesTable'

export default async function ModulesPage() {
  const { translate } = await resolveTranslations()
  return (
    <Page>
      <PageHeader title={translate('configs.modules.title')} />
      <PageBody>
        <ModulesTable />
      </PageBody>
    </Page>
  )
}
