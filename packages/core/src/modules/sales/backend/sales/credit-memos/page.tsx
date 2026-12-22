"use client"

import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { BillingDocumentsTable } from '../../../components/billing/BillingDocumentsTable'

export default function SalesCreditMemosPage() {
  return (
    <Page>
      <PageBody>
        <BillingDocumentsTable kind="credit_memo" />
      </PageBody>
    </Page>
  )
}
