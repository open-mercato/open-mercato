import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { AccessDeniedMessage } from '@open-mercato/ui/backend/detail'
import { authorizeDatabaseUsageServerPage } from '../../../lib/authorization'
import DatabaseUsageClient from '../../../components/DatabaseUsageClient'

export default async function DatabaseUsagePage() {
  const authResult = await authorizeDatabaseUsageServerPage()

  if (!authResult.ok) {
    return (
      <Page>
        <PageBody>
          <AccessDeniedMessage />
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
