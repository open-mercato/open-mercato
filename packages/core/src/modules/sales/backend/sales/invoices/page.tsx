"use client"

import { Page, PageBody } from '@open-mercato/ui/backend/Page'
import { BillingDocumentsTable } from '../../../components/billing/BillingDocumentsTable'

export default function SalesInvoicesPage() {
  return (
    <Page>
      <PageBody>
        <BillingDocumentsTable kind="invoice" />
      </PageBody>
    </Page>
  )
}
