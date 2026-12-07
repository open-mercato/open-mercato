import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { BackupsPageClient } from '../../../components/BackupsPageClient'

export default function BackupsSettingsPage() {
  return (
    <Page>
      <PageBody>
        <BackupsPageClient />
      </PageBody>
    </Page>
  )
}
