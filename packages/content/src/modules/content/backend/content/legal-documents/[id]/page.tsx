import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { LegalDocumentEditorClient } from '../../../../components/LegalDocumentEditorClient'

export default async function EditLegalDocumentPage(props: {
  params: Promise<{ id: string }> | { id: string }
}) {
  const { id } = await props.params
  return (
    <Page>
      <PageBody>
        <LegalDocumentEditorClient mode="edit" documentId={id} />
      </PageBody>
    </Page>
  )
}
