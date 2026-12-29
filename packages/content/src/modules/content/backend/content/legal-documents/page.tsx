import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { LegalDocumentsTableClient } from '../../../components/LegalDocumentsTableClient'

export default function LegalDocumentsPage() {
  return (
    <Page>
      <PageBody>
        <LegalDocumentsTableClient />
      </PageBody>
    </Page>
  )
}
