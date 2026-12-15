import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { LegalDocumentEditorClient } from '../../../../components/LegalDocumentEditorClient'

export default function CreateLegalDocumentPage() {
  return (
    <Page>
      <PageBody>
        <LegalDocumentEditorClient mode="create" />
      </PageBody>
    </Page>
  )
}
