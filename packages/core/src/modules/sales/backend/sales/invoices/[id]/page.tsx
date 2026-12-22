"use client"

import { BillingDocumentDetailPage } from '../../../../components/billing/BillingDocumentDetail'

export default function SalesInvoiceDetailPage({ params }: { params?: { id?: string } }) {
  return <BillingDocumentDetailPage kind="invoice" id={params?.id} />
}
