import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { PhoneCallDetailPageClient } from '../../../components/PhoneCallDetailPageClient'

export default function PhoneCallDetailPage({ params }: { params?: { id?: string } }) {
  return (
    <Page>
      <PageBody>
        <PhoneCallDetailPageClient phoneCallId={params?.id ?? ''} />
      </PageBody>
    </Page>
  )
}
